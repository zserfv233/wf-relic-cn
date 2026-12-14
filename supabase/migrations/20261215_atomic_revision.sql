-- ============================================================================
-- Migration: 20261215_atomic_revision.sql (P1-04 服务端原子修订号 CAS 升级)
-- 兼容说明：
--   1. 新增 revision 列带默认值 1，不破坏已有 user_inventories / code_inventories 数据。
--   2. upsert_code_inventory 第 5 个参数 p_expected_revision 默认值为 null，
--      未升级的旧前端仅传 4 个参数时仍可正常读写，不中断线上服务。
--   3. 新前端对未迁移的旧库也会自动降级为兼容模式，直到执行本迁移后自动激活原子 CAS。
-- 执行方式：Supabase 控制台 -> SQL Editor -> 粘贴 Upgrade 段点击 Run。
-- ============================================================================

-- --------------------------- UPGRADE SQL ---------------------------
begin;

alter table public.user_inventories
  add column if not exists revision bigint not null default 1;

alter table public.code_inventories
  add column if not exists revision bigint not null default 1;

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
begin
  if p_vault_id is null or length(p_vault_id) <> 32 or p_auth_hash is null or length(p_auth_hash) <> 64 then
    raise exception 'invalid_credentials';
  end if;

  if pg_column_size(p_snapshot) > 524288 then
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

    next_rev := 1;
    begin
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

revoke all on function public.get_code_inventory(text, text) from public;
revoke all on function public.upsert_code_inventory(text, text, jsonb, jsonb, bigint) from public;
grant execute on function public.get_code_inventory(text, text) to anon, authenticated;
grant execute on function public.upsert_code_inventory(text, text, jsonb, jsonb, bigint) to anon, authenticated;

commit;

-- --------------------------- ROLLBACK SQL (如需回滚请单独执行) ---------------------------
-- begin;
-- drop function if exists public.upsert_code_inventory(text, text, jsonb, jsonb, bigint);
-- create or replace function public.upsert_code_inventory(
--   p_vault_id text,
--   p_auth_hash text,
--   p_snapshot jsonb,
--   p_prime_targets jsonb default '[]'::jsonb
-- )
-- returns jsonb
-- language plpgsql
-- security definer
-- set search_path = public
-- as $$
-- declare existing_hash text;
-- begin
--   if p_vault_id is null or length(p_vault_id) <> 32 or p_auth_hash is null or length(p_auth_hash) <> 64 then
--     raise exception 'invalid_credentials';
--   end if;
--   if pg_column_size(p_snapshot) > 524288 then
--     raise exception 'payload_too_large';
--   end if;
--   select auth_hash into existing_hash from public.code_inventories where vault_id = p_vault_id;
--   if not found then
--     insert into public.code_inventories (vault_id, auth_hash, snapshot, prime_targets, updated_at)
--     values (p_vault_id, p_auth_hash, coalesce(p_snapshot, '{}'::jsonb), coalesce(p_prime_targets, '[]'::jsonb), now());
--   else
--     if existing_hash <> p_auth_hash then raise exception 'unauthorized'; end if;
--     update public.code_inventories
--     set snapshot = coalesce(p_snapshot, snapshot),
--         prime_targets = coalesce(p_prime_targets, prime_targets),
--         updated_at = now()
--     where vault_id = p_vault_id;
--   end if;
--   return jsonb_build_object('ok', true, 'updatedAt', extract(epoch from now()) * 1000);
-- end;
-- $$;
-- revoke all on function public.upsert_code_inventory(text, text, jsonb, jsonb) from public;
-- grant execute on function public.upsert_code_inventory(text, text, jsonb, jsonb) to anon, authenticated;
-- alter table public.user_inventories drop column if exists revision;
-- alter table public.code_inventories drop column if exists revision;
-- commit;
