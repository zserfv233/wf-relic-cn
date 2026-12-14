-- ============================================================================
-- wf-relic-cn Supabase 云库存与账号登录初始化脚本
-- 用法：在 Supabase 控制台 -> SQL Editor 中新建查询，粘贴全部内容点击 Run 即可。
-- ============================================================================

-- 1. 邮箱账号登录用户的专属云库存表（受严格 RLS 保护，仅本人可读写）
create table if not exists public.user_inventories (
  user_id uuid primary key references auth.users (id) on delete cascade,
  snapshot jsonb not null default '{"schemaVersion":1,"updatedAt":0,"entries":{}}'::jsonb,
  prime_targets jsonb not null default '[]'::jsonb,
  revision bigint not null default 1,
  updated_at timestamptz not null default now()
);

alter table public.user_inventories add column if not exists revision bigint not null default 1;

-- P2-05：账号库存大小上限（NOT VALID：不回溯校验存量行，但对之后每次写入强制生效）
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'user_inventories_payload_size') then
    alter table public.user_inventories
      add constraint user_inventories_payload_size
      check (pg_column_size(snapshot) <= 524288 and pg_column_size(prime_targets) <= 65536) not valid;
  end if;
end;
$$;

alter table public.user_inventories enable row level security;

drop policy if exists "users_select_own_inventory" on public.user_inventories;
create policy "users_select_own_inventory"
  on public.user_inventories
  for select
  using (auth.uid() = user_id);

drop policy if exists "users_insert_own_inventory" on public.user_inventories;
create policy "users_insert_own_inventory"
  on public.user_inventories
  for insert
  with check (auth.uid() = user_id);

drop policy if exists "users_update_own_inventory" on public.user_inventories;
create policy "users_update_own_inventory"
  on public.user_inventories
  for update
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- 2. 免注册「同步码」云库存表（不开放任何直接表查询，仅允许通过校验哈希后的 RPC 访问）
create table if not exists public.code_inventories (
  vault_id text primary key,
  auth_hash text not null,
  snapshot jsonb not null default '{"schemaVersion":1,"updatedAt":0,"entries":{}}'::jsonb,
  prime_targets jsonb not null default '[]'::jsonb,
  revision bigint not null default 1,
  updated_at timestamptz not null default now()
);

alter table public.code_inventories add column if not exists revision bigint not null default 1;

alter table public.code_inventories enable row level security;
-- 刻意不为 anon/authenticated 创建 SELECT/INSERT/UPDATE policy，防止遍历或窃取他人库

-- P2-05：新建同步码库的全局速率记录（仅供 security definer RPC 内部使用，不开放任何 policy）
create table if not exists public.code_vault_creation_log (
  id bigserial primary key,
  created_at timestamptz not null default now()
);
create index if not exists code_vault_creation_log_created_at_idx on public.code_vault_creation_log (created_at);
alter table public.code_vault_creation_log enable row level security;
revoke all on table public.code_vault_creation_log from anon, authenticated;

-- 3. 同步码读取函数：需同时匹配客户端派生的 vault_id 与 auth_hash（原始恢复码永不上传）
create or replace function public.get_code_inventory(
  p_vault_id text,
  p_auth_hash text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  rec public.code_inventories%rowtype;
begin
  if p_vault_id is null or length(p_vault_id) <> 32 or p_auth_hash is null or length(p_auth_hash) <> 64 then
    raise exception 'invalid_credentials';
  end if;

  select * into rec from public.code_inventories where vault_id = p_vault_id;
  if not found then
    return jsonb_build_object('exists', false, 'revision', 0);
  end if;

  if rec.auth_hash <> p_auth_hash then
    raise exception 'unauthorized';
  end if;

  return jsonb_build_object(
    'exists', true,
    'revision', coalesce(rec.revision, 1),
    'snapshot', rec.snapshot,
    'primeTargets', rec.prime_targets,
    'updatedAt', extract(epoch from rec.updated_at) * 1000
  );
end;
$$;

-- 4. 同步码写入函数：行级锁 + 原子修订号 CAS（p_expected_revision 为 NULL 时向下兼容旧客户端）
drop function if exists public.upsert_code_inventory(text, text, jsonb, jsonb);

create or replace function public.upsert_code_inventory(
  p_vault_id text,
  p_auth_hash text,
  p_snapshot jsonb,
  p_prime_targets jsonb default '[]'::jsonb,
  p_expected_revision bigint default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  rec public.code_inventories%rowtype;
  next_rev bigint;
  recent_creations bigint;
begin
  if p_vault_id is null or length(p_vault_id) <> 32 or p_auth_hash is null or length(p_auth_hash) <> 64 then
    raise exception 'invalid_credentials';
  end if;

  if pg_column_size(p_snapshot) > 524288 or pg_column_size(p_prime_targets) > 65536 then
    raise exception 'payload_too_large';
  end if;

  select * into rec from public.code_inventories where vault_id = p_vault_id for update;

  if not found then
    if p_expected_revision is not null and p_expected_revision <> 0 then
      return jsonb_build_object(
        'ok', false,
        'conflict', true,
        'revision', 0,
        'snapshot', null,
        'primeTargets', '[]'::jsonb
      );
    end if;

    -- P2-05：限制每小时新建同步码库的总量，阻止匿名脚本无限灌库（已有库的读写不受影响）
    -- 注：边缘代理后所有中国大陆用户共享同一出口 IP，故不按 IP 限流，只做全局上限
    perform pg_advisory_xact_lock(hashtext('wf-relic-cn:code-vault-create'));
    delete from public.code_vault_creation_log where created_at < now() - interval '1 day';
    select count(*) into recent_creations
      from public.code_vault_creation_log
      where created_at > now() - interval '1 hour';
    if recent_creations >= 300 then
      raise exception 'rate_limited';
    end if;

    next_rev := 1;
    begin
      insert into public.code_vault_creation_log default values;
      insert into public.code_inventories (vault_id, auth_hash, snapshot, prime_targets, revision, updated_at)
      values (p_vault_id, p_auth_hash, coalesce(p_snapshot, '{}'::jsonb), coalesce(p_prime_targets, '[]'::jsonb), next_rev, now());
    exception when unique_violation then
      select * into rec from public.code_inventories where vault_id = p_vault_id;
      if rec.auth_hash <> p_auth_hash then
        raise exception 'unauthorized';
      end if;
      return jsonb_build_object(
        'ok', false,
        'conflict', true,
        'revision', coalesce(rec.revision, 1),
        'snapshot', rec.snapshot,
        'primeTargets', rec.prime_targets
      );
    end;
  else
    if rec.auth_hash <> p_auth_hash then
      raise exception 'unauthorized';
    end if;

    if p_expected_revision is not null and coalesce(rec.revision, 1) <> p_expected_revision then
      return jsonb_build_object(
        'ok', false,
        'conflict', true,
        'revision', coalesce(rec.revision, 1),
        'snapshot', rec.snapshot,
        'primeTargets', rec.prime_targets
      );
    end if;

    next_rev := coalesce(rec.revision, 1) + 1;
    update public.code_inventories
    set snapshot = coalesce(p_snapshot, snapshot),
        prime_targets = coalesce(p_prime_targets, prime_targets),
        revision = next_rev,
        updated_at = now()
    where vault_id = p_vault_id;
  end if;

  return jsonb_build_object(
    'ok', true,
    'revision', next_rev,
    'updatedAt', extract(epoch from now()) * 1000
  );
end;
$$;

-- 仅授予前端 anon 与 authenticated 调用上述两个 RPC 的权限
revoke all on function public.get_code_inventory(text, text) from public;
revoke all on function public.upsert_code_inventory(text, text, jsonb, jsonb, bigint) from public;
grant execute on function public.get_code_inventory(text, text) to anon, authenticated;
grant execute on function public.upsert_code_inventory(text, text, jsonb, jsonb, bigint) to anon, authenticated;
