import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SupabaseInventoryClient } from '../js/lib/supabase-client.js';
import { createEmptySnapshot, setEntryQuantity } from '../js/lib/inventory.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function createMockFetch() {
  const userRows = new Map();
  const codeRows = new Map();

  return async (url, opts = {}) => {
    const u = String(url);
    const method = (opts.method || 'GET').toUpperCase();
    const body = opts.body ? JSON.parse(opts.body) : {};

    const jsonRes = (data, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      async text() { return JSON.stringify(data); }
    });

    if (u.endsWith('/auth/v1/signup') && method === 'POST') {
      return jsonRes({
        access_token: 'tok-signup-1',
        refresh_token: 'ref-1',
        expires_in: 3600,
        user: { id: 'user-uuid-1', email: body.email }
      });
    }

    if (u.includes('/auth/v1/token?grant_type=password') && method === 'POST') {
      if (body.password !== 'secret123') {
        return jsonRes({ error_description: 'Invalid login credentials' }, 400);
      }
      return jsonRes({
        access_token: 'tok-login-1',
        refresh_token: 'ref-1',
        expires_in: 3600,
        user: { id: 'user-uuid-1', email: body.email }
      });
    }

    if (u.endsWith('/auth/v1/logout')) {
      return jsonRes({});
    }

    if (u.includes('/rest/v1/user_inventories') && method === 'GET') {
      const row = userRows.get('user-uuid-1');
      return jsonRes(row ? [row] : []);
    }

    if (u.includes('/rest/v1/user_inventories') && method === 'POST') {
      userRows.set(body.user_id, {
        snapshot: body.snapshot,
        prime_targets: body.prime_targets,
        updated_at: body.updated_at
      });
      return jsonRes({});
    }

    if (u.endsWith('/rest/v1/rpc/get_code_inventory') && method === 'POST') {
      const rec = codeRows.get(body.p_vault_id);
      if (!rec) return jsonRes({ exists: false });
      if (rec.auth_hash !== body.p_auth_hash) return jsonRes({ message: 'unauthorized' }, 401);
      return jsonRes({
        exists: true,
        snapshot: rec.snapshot,
        primeTargets: rec.primeTargets
      });
    }

    if (u.endsWith('/rest/v1/rpc/upsert_code_inventory') && method === 'POST') {
      const existing = codeRows.get(body.p_vault_id);
      if (existing && existing.auth_hash !== body.p_auth_hash) {
        return jsonRes({ message: 'unauthorized' }, 401);
      }
      codeRows.set(body.p_vault_id, {
        auth_hash: body.p_auth_hash,
        snapshot: body.p_snapshot,
        primeTargets: body.p_prime_targets || []
      });
      return jsonRes({ ok: true });
    }

    return jsonRes({ message: 'not_found' }, 404);
  };
}

describe('Supabase 账号密码登录与同步码云库存 (Supabase Auth & Code Vault)', () => {
  it('邮箱密码注册登录后可跨设备拉取并 LWW 无损合并库存与 Prime 收集计划', async () => {
    const mockFetch = createMockFetch();

    // 设备 A：注册并写入 1 个遗物 + 1 个 Prime 目标
    let snapA = setEntryQuantity(createEmptySnapshot(), { kind: 'relic', id: 'lith_a1', variant: 'intact', qty: 3 });
    let targetsA = ['nikana_prime'];

    const clientA = new SupabaseInventoryClient({
      defaultUrl: 'https://demo.supabase.co',
      defaultAnonKey: 'anon-demo-key',
      fetchImpl: mockFetch,
      getLocalSnapshot: () => snapA,
      getLocalPrimeTargets: () => targetsA,
      applyMergedState: async ({ snapshot, primeTargets }) => {
        snapA = snapshot;
        targetsA = primeTargets;
      }
    });

    const reg = await clientA.signUp('tenno@example.com', 'secret123');
    assert.strictEqual(reg.signedIn, true);
    assert.strictEqual(clientA.getMode(), 'account');

    // 设备 B：本地为空，用同一邮箱密码登录后立即拿到设备 A 的库存与目标
    let snapB = createEmptySnapshot();
    let targetsB = [];
    const clientB = new SupabaseInventoryClient({
      defaultUrl: 'https://demo.supabase.co',
      defaultAnonKey: 'anon-demo-key',
      fetchImpl: mockFetch,
      getLocalSnapshot: () => snapB,
      getLocalPrimeTargets: () => targetsB,
      applyMergedState: async ({ snapshot, primeTargets }) => {
        snapB = snapshot;
        targetsB = primeTargets;
      }
    });

    await assert.rejects(() => clientB.signIn('tenno@example.com', 'wrongpass'), /邮箱或密码不正确/);
    await clientB.signIn('tenno@example.com', 'secret123');
    assert.strictEqual(snapB.entries['relic:lith_a1:intact'].qty, 3);
    assert.deepStrictEqual(targetsB, ['nikana_prime']);
  });

  it('免注册同步码创建后，另一台设备仅输入同步码即可查看并同步库存', async () => {
    const mockFetch = createMockFetch();

    let snapA = setEntryQuantity(createEmptySnapshot(), { kind: 'arcane', id: 'arcane_energize', variant: 'r5', qty: 1 });
    let targetsA = ['wukong_prime'];

    const clientA = new SupabaseInventoryClient({
      defaultUrl: 'https://demo.supabase.co',
      defaultAnonKey: 'anon-demo-key',
      fetchImpl: mockFetch,
      getLocalSnapshot: () => snapA,
      getLocalPrimeTargets: () => targetsA,
      applyMergedState: async ({ snapshot, primeTargets }) => {
        snapA = snapshot;
        targetsA = primeTargets;
      }
    });

    const { recoveryCode } = await clientA.createCodeVault();
    assert.match(recoveryCode, /^WF-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);

    // 新设备仅输入该同步码
    let snapB = createEmptySnapshot();
    let targetsB = [];
    const clientB = new SupabaseInventoryClient({
      defaultUrl: 'https://demo.supabase.co',
      defaultAnonKey: 'anon-demo-key',
      fetchImpl: mockFetch,
      getLocalSnapshot: () => snapB,
      getLocalPrimeTargets: () => targetsB,
      applyMergedState: async ({ snapshot, primeTargets }) => {
        snapB = snapshot;
        targetsB = primeTargets;
      }
    });

    await clientB.connectWithCode(recoveryCode);
    assert.strictEqual(clientB.getMode(), 'code');
    assert.strictEqual(snapB.entries['arcane:arcane_energize:r5'].qty, 1);
    assert.deepStrictEqual(targetsB, ['wukong_prime']);

    // 回归测试：移除 Prime 目标（removedTargets 墓碑）与改回“收集中”（craftedStates: ''）不会在同步后死灰复燃
    let craftedB = { wukong_prime: 'crafted' };
    let removedB = [];
    const clientC = new SupabaseInventoryClient({
      defaultUrl: 'https://demo.supabase.co',
      defaultAnonKey: 'anon-demo-key',
      fetchImpl: mockFetch,
      getLocalSnapshot: () => snapB,
      getLocalPrimeTargets: () => targetsB,
      getLocalCraftedStates: () => craftedB,
      getLocalRemovedTargets: () => removedB,
      applyMergedState: async ({ snapshot, primeTargets, craftedStates, removedTargets }) => {
        snapB = snapshot;
        targetsB = primeTargets;
        craftedB = craftedStates;
        removedB = removedTargets;
      }
    });
    await clientC.connectWithCode(recoveryCode);
    // 先把 wukong_prime 设为 crafted 同步上云，再改回 '' 并移出目标
    craftedB = { wukong_prime: '' };
    targetsB = [];
    removedB = ['wukong_prime'];
    await clientC.syncNow({ pushIfNew: true });
    assert.strictEqual(craftedB.wukong_prime, '', '改回“收集中”后不得被云端旧状态覆写');
    assert.deepStrictEqual(targetsB, [], '移除 Prime 目标后不得被云端旧列表复活');
  });

  it('index.html 与 supabase/schema.sql 具备完整登录/输码弹窗及 RLS 安全策略', () => {
    const indexHtml = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');
    const schemaSql = fs.readFileSync(path.join(ROOT_DIR, 'supabase/schema.sql'), 'utf8');

    assert.ok(indexHtml.includes('id="auth-modal"'), 'index.html 必须包含登录/输码弹窗');
    assert.ok(indexHtml.includes('id="auth-account-form"') && indexHtml.includes('id="auth-code-input"'), '弹窗必须同时支持邮箱密码登录与同步码直连');
    assert.ok(schemaSql.includes('enable row level security'), 'schema.sql 必须开启 RLS 保护');
    assert.ok(schemaSql.includes('get_code_inventory') && schemaSql.includes('upsert_code_inventory'), 'schema.sql 必须定义同步码安全 RPC');
  });
});
