import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import imgProxy, { resolveAllowedImageUrl } from '../functions/api/img.js';
import {
  InventoryLocalStore,
  createEmptySnapshot,
  setEntryQuantity,
  getEntryQuantity
} from '../js/lib/inventory.js';
import { SupabaseInventoryClient, evaluateCodeDeepLink } from '../js/lib/supabase-client.js';
import { generateRecoveryCode } from '../js/lib/sync-client.js';

/* ------------------------------------------------------------------ */
/* 共享工具：内存版 localStorage（node --test 每个文件独立进程，互不影响） */
/* ------------------------------------------------------------------ */
function installMemoryLocalStorage() {
  const map = new Map();
  globalThis.localStorage = {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: k => { map.delete(k); },
    clear: () => map.clear(),
    _map: map
  };
}

const jsonRes = (data, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  async text() { return JSON.stringify(data); }
});

/**
 * 最小化 Supabase 模拟：账号登录/刷新/登出、user_inventories（含 revision CAS）、同步码 RPC
 */
function createSupabaseMock() {
  const users = { 'a@x.com': 'user-a', 'b@x.com': 'user-b' };
  const userRows = new Map();
  const codeRows = new Map();
  const calls = [];
  let tokenSeq = 0;
  const mock = {
    calls,
    userRows,
    codeRows,
    refreshHandler: null,
    async fetch(url, opts = {}) {
      const u = String(url);
      const method = (opts.method || 'GET').toUpperCase();
      const body = opts.body ? JSON.parse(opts.body) : {};
      calls.push({ url: u, method, body });

      if (u.includes('/auth/v1/token?grant_type=password')) {
        const id = users[body.email];
        if (!id || body.password !== 'pw123456') return jsonRes({ error_description: 'Invalid login credentials' }, 400);
        tokenSeq++;
        return jsonRes({ access_token: `at-${id}-${tokenSeq}`, refresh_token: `rt-${id}-${tokenSeq}`, expires_in: 3600, user: { id, email: body.email } });
      }
      if (u.includes('/auth/v1/token?grant_type=refresh_token')) {
        if (mock.refreshHandler) return mock.refreshHandler(body);
        tokenSeq++;
        return jsonRes({ access_token: `at-r-${tokenSeq}`, refresh_token: `rt-r-${tokenSeq}`, expires_in: 3600 });
      }
      if (u.includes('/auth/v1/logout')) return jsonRes({});

      const userMatch = u.match(/user_inventories\?user_id=eq\.([^&]+)/);
      if (u.includes('/rest/v1/user_inventories') && method === 'GET') {
        const row = userRows.get(decodeURIComponent(userMatch[1]));
        return jsonRes(row ? [row] : []);
      }
      if (u.includes('/rest/v1/user_inventories') && method === 'POST') {
        if (userRows.has(body.user_id)) return jsonRes({ message: 'duplicate' }, 409);
        userRows.set(body.user_id, { snapshot: body.snapshot, prime_targets: body.prime_targets, revision: 1, updated_at: body.updated_at });
        return jsonRes([userRows.get(body.user_id)], 201);
      }
      if (u.includes('/rest/v1/user_inventories') && method === 'PATCH') {
        const uid = decodeURIComponent(userMatch[1]);
        const rev = Number(u.match(/revision=eq\.(\d+)/)[1]);
        const row = userRows.get(uid);
        if (!row || row.revision !== rev) return jsonRes([]);
        Object.assign(row, { snapshot: body.snapshot, prime_targets: body.prime_targets, revision: body.revision });
        return jsonRes([row]);
      }
      if (u.endsWith('/rest/v1/rpc/get_code_inventory')) {
        const row = codeRows.get(body.p_vault_id);
        if (!row) return jsonRes({ exists: false, revision: 0 });
        if (row.authHash !== body.p_auth_hash) return jsonRes({ message: 'unauthorized' }, 400);
        return jsonRes({ exists: true, revision: row.revision, snapshot: row.snapshot, primeTargets: row.primeTargets });
      }
      if (u.endsWith('/rest/v1/rpc/upsert_code_inventory')) {
        const row = codeRows.get(body.p_vault_id);
        const expected = body.p_expected_revision;
        if (!row) {
          codeRows.set(body.p_vault_id, { authHash: body.p_auth_hash, snapshot: body.p_snapshot, primeTargets: body.p_prime_targets, revision: 1 });
          return jsonRes({ ok: true, revision: 1 });
        }
        if (expected !== undefined && expected !== row.revision) {
          return jsonRes({ ok: false, conflict: true, revision: row.revision, snapshot: row.snapshot, primeTargets: row.primeTargets });
        }
        Object.assign(row, { snapshot: body.p_snapshot, primeTargets: body.p_prime_targets, revision: row.revision + 1 });
        return jsonRes({ ok: true, revision: row.revision });
      }
      return jsonRes({ message: `unmocked ${method} ${u}` }, 404);
    }
  };
  return mock;
}

/** 模拟一台设备上的页面：本机库存状态 + Supabase 客户端 */
function createDevice(mock, { decision = 'merge', locks = null } = {}) {
  const dev = {
    snapshot: createEmptySnapshot({ deviceId: 'dev-1' }),
    targets: [],
    decisions: [],
    resetCount: 0
  };
  dev.client = new SupabaseInventoryClient({
    defaultUrl: 'https://proj.supabase.co',
    defaultAnonKey: 'sb_publishable_test',
    fetchImpl: (...a) => mock.fetch(...a),
    locks,
    getLocalSnapshot: () => dev.snapshot,
    getLocalPrimeTargets: () => dev.targets,
    applyMergedState: async ({ snapshot, primeTargets }) => {
      dev.snapshot = snapshot;
      dev.targets = primeTargets;
    },
    resolveBindingConflict: async (info) => {
      dev.decisions.push(info);
      return typeof decision === 'function' ? decision(info) : decision;
    },
    resetLocalState: async () => {
      dev.resetCount++;
      dev.snapshot = createEmptySnapshot({ deviceId: 'dev-1' });
      dev.targets = [];
    }
  });
  return dev;
}

const addRelic = (dev, id, qty = 1) => {
  dev.snapshot = setEntryQuantity(dev.snapshot, { kind: 'relic', id, variant: 'intact', qty });
};

/* ------------------------------------------------------------------ */
describe('P2-01 图片边缘代理：规范化路径校验 / 拒绝重定向 / 仅放行图片', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });

  it('拒绝路径穿越、编码斜杠、查询串、凭据与其他域名', () => {
    const bad = [
      'https://warframe.market/static/assets/../../v1/items',
      'https://warframe.market/static/assets/%2e%2e/%2e%2e/auth',
      'https://warframe.market/static/assets/..%2f..%2fv1',
      'https://warframe.market/static/assets/a.png?x=1',
      'https://user:pw@warframe.market/static/assets/a.png',
      'https://warframe.market.evil.com/static/assets/a.png',
      'https://cdn.warframestat.us/img/../index.html',
      'https://cdn.warframestat.us/img/',
      'http://warframe.market/static/assets/a.png'
    ];
    for (const u of bad) assert.equal(resolveAllowedImageUrl(u), null, u);
    assert.equal(
      resolveAllowedImageUrl('https://warframe.market/static/assets/items/images/en/thumbs/a.128x128.png'),
      'https://warframe.market/static/assets/items/images/en/thumbs/a.128x128.png'
    );
    assert.ok(resolveAllowedImageUrl('https://cdn.warframestat.us/img/Venka%20Prime.png'));
  });

  it('上游 3xx 重定向与非图片内容一律 502，不以本站同源透传 HTML', async () => {
    const seen = [];
    globalThis.fetch = async (url, init) => {
      seen.push(init?.redirect);
      if (url.endsWith('redir.png')) return new Response(null, { status: 302, headers: { Location: 'http://169.254.169.254/' } });
      if (url.endsWith('page.png')) return new Response('<script>alert(1)</script>', { status: 200, headers: { 'Content-Type': 'text/html' } });
      if (url.endsWith('vector.png')) return new Response('<svg/>', { status: 200, headers: { 'Content-Type': 'image/svg+xml' } });
      return new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { 'Content-Type': 'image/png' } });
    };
    const call = (file) => imgProxy({
      request: new Request(`https://edge.example/api/img?u=${encodeURIComponent(`https://warframe.market/static/assets/${file}`)}`)
    });

    assert.equal((await call('redir.png')).status, 502);
    assert.equal((await call('page.png')).status, 502);
    assert.equal((await call('vector.png')).status, 502);
    const ok = await call('real.png');
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('content-type'), 'image/png');
    assert.equal(ok.headers.get('x-content-type-options'), 'nosniff');
    assert.match(ok.headers.get('content-security-policy'), /sandbox/);
    assert.ok(seen.every(r => r === 'manual'), '上游请求必须使用 redirect: manual');
  });
});

/* ------------------------------------------------------------------ */
describe('P2-02 多标签页本机库存：合并而非整份覆盖，整体替换不复活', () => {
  beforeEach(() => installMemoryLocalStorage());

  it('标签页 B 用旧内存写入时保留标签页 A 的修改', () => {
    const tabA = new InventoryLocalStore();
    const tabB = new InventoryLocalStore();
    let memA = tabA.loadSync();
    let memB = tabB.loadSync(); // B 打开后一直持有旧内存

    memA = setEntryQuantity(memA, { kind: 'relic', id: 'lith_a1', variant: 'intact', qty: 3, now: 1000 });
    tabA.saveSync(memA);

    // B 按 app.js 的流程：修改前先对齐磁盘，再写回前再次合并
    memB = tabB.reconcileSync(memB).snapshot;
    memB = setEntryQuantity(memB, { kind: 'relic', id: 'neo_s3', variant: 'intact', qty: 2, now: 2000 });
    tabB.saveSync(tabB.reconcileSync(memB).snapshot);

    const disk = tabA.loadSync();
    assert.equal(getEntryQuantity(disk, 'relic', 'lith_a1', 'intact'), 3);
    assert.equal(getEntryQuantity(disk, 'relic', 'neo_s3', 'intact'), 2);
  });

  it('即使 B 跳过修改前对齐，写回前的合并也不会丢失 A 的修改', () => {
    const tabA = new InventoryLocalStore();
    const tabB = new InventoryLocalStore();
    const stale = tabB.loadSync();
    tabA.saveSync(setEntryQuantity(tabA.loadSync(), { kind: 'relic', id: 'lith_a1', variant: 'intact', qty: 1, now: 1000 }));
    const next = setEntryQuantity(stale, { kind: 'relic', id: 'axi_b10', variant: 'intact', qty: 1, now: 2000 });
    tabB.saveSync(tabB.reconcileSync(next).snapshot);
    const disk = tabA.loadSync();
    assert.equal(getEntryQuantity(disk, 'relic', 'lith_a1', 'intact'), 1);
    assert.equal(getEntryQuantity(disk, 'relic', 'axi_b10', 'intact'), 1);
  });

  it('A 执行 replaceAll（用云端覆盖本机）后，B 的旧内存被丢弃而不是合并复活', async () => {
    const tabA = new InventoryLocalStore();
    const tabB = new InventoryLocalStore();
    const seeded = setEntryQuantity(createEmptySnapshot(), { kind: 'relic', id: 'old_relic', variant: 'intact', qty: 5, now: 1000 });
    tabA.saveSync(seeded);
    const memB = tabB.reconcileSync(tabB.loadSync()).snapshot;
    assert.equal(getEntryQuantity(memB, 'relic', 'old_relic', 'intact'), 5);

    await tabA.replaceAll(createEmptySnapshot());

    const { snapshot, changed } = tabB.reconcileSync(memB);
    assert.equal(changed, true);
    assert.equal(getEntryQuantity(snapshot, 'relic', 'old_relic', 'intact'), 0);
    assert.equal(snapshot.entries['relic:old_relic:intact'], undefined, '不应产生会同步到云端的墓碑');
  });
});

/* ------------------------------------------------------------------ */
describe('P2-03 登录令牌刷新：暂时性错误不登出，登出仅限本设备，跨标签页复用刷新结果', () => {
  beforeEach(() => installMemoryLocalStorage());

  async function signedInDevice(mock, opts) {
    const dev = createDevice(mock, opts);
    await dev.client.signIn('a@x.com', 'pw123456');
    dev.client.session.expiresAt = Date.now() - 1000; // 令牌已过期（内存与 localStorage 一致）
    localStorage.setItem('wf_supabase_session_v1', JSON.stringify(dev.client.session));
    return dev;
  }

  it('刷新接口 503 / 429 时保留会话并报错，不调用 logout', async () => {
    const mock = createSupabaseMock();
    const dev = await signedInDevice(mock);
    for (const status of [503, 429, 502]) {
      mock.refreshHandler = () => jsonRes({ message: 'busy' }, status);
      await assert.rejects(dev.client._ensureFreshAccessToken(), /暂时不可用/);
      assert.equal(dev.client.getMode(), 'account', `status ${status} 不应登出`);
    }
    assert.equal(mock.calls.filter(c => c.url.includes('/auth/v1/logout')).length, 0);
  });

  it('刷新令牌确实失效 (400) 时才登出，且只注销本设备 (scope=local)', async () => {
    const mock = createSupabaseMock();
    const dev = await signedInDevice(mock);
    mock.refreshHandler = () => jsonRes({ error: 'invalid_grant', error_description: 'Invalid Refresh Token: Already Used' }, 400);
    await assert.rejects(dev.client._ensureFreshAccessToken(), /过期/);
    assert.equal(dev.client.getMode(), 'none');
    const logout = mock.calls.filter(c => c.url.includes('/auth/v1/logout'));
    assert.equal(logout.length, 1);
    assert.match(logout[0].url, /scope=local$/);
  });

  it('主动退出登录默认 scope=local，不影响其他已登录设备', async () => {
    const mock = createSupabaseMock();
    const dev = createDevice(mock);
    await dev.client.signIn('a@x.com', 'pw123456');
    await dev.client.signOut();
    assert.match(mock.calls.find(c => c.url.includes('/auth/v1/logout')).url, /scope=local$/);
  });

  it('另一标签页已刷新并写回 localStorage 时，直接复用新令牌，不再用已轮换的旧 refresh token', async () => {
    const mock = createSupabaseMock();
    const dev = await signedInDevice(mock);
    const fresh = { ...dev.client.session, accessToken: 'at-from-other-tab', refreshToken: 'rt-from-other-tab', expiresAt: Date.now() + 3600_000 };
    localStorage.setItem('wf_supabase_session_v1', JSON.stringify(fresh));
    const before = mock.calls.length;
    assert.equal(await dev.client._ensureFreshAccessToken(), 'at-from-other-tab');
    assert.equal(mock.calls.slice(before).filter(c => c.url.includes('refresh_token')).length, 0);
  });

  it('刷新在 navigator.locks 互斥锁内执行', async () => {
    const mock = createSupabaseMock();
    const lockNames = [];
    const locks = { request: async (name, fn) => { lockNames.push(name); return fn(); } };
    const dev = await signedInDevice(mock, { locks });
    await dev.client._ensureFreshAccessToken();
    assert.deepEqual(lockNames, ['wf-relic-cn:supabase-token-refresh']);
  });
});

/* ------------------------------------------------------------------ */
describe('P2-04 本机库存归属：切换账号 / 同步码时必须由用户选择', () => {
  beforeEach(() => installMemoryLocalStorage());

  it('首次登录（本机未绑定）沿用原有合并行为，不打扰用户', async () => {
    const mock = createSupabaseMock();
    const dev = createDevice(mock);
    addRelic(dev, 'lith_a1');
    await dev.client.signIn('a@x.com', 'pw123456');
    assert.equal(dev.decisions.length, 0);
    assert.ok(mock.userRows.get('user-a').snapshot.entries['relic:lith_a1:intact']);
  });

  it('A 退出后 B 登录：选择「取消」时 B 云端零写入、本机不切换到 B、并注销 B 的本次会话', async () => {
    const mock = createSupabaseMock();
    const dev = createDevice(mock, { decision: 'cancel' });
    addRelic(dev, 'lith_a1');
    await dev.client.signIn('a@x.com', 'pw123456');
    await dev.client.signOut();

    await assert.rejects(dev.client.signIn('b@x.com', 'pw123456'), err => err.code === 'binding_cancelled');
    assert.equal(dev.decisions.length, 1);
    assert.equal(dev.decisions[0].from.id, 'user-a');
    assert.equal(dev.decisions[0].to.id, 'user-b');
    assert.equal(mock.userRows.has('user-b'), false, 'B 的云端不得被写入 A 的库存');
    assert.equal(dev.client.getMode(), 'none');
    assert.ok(mock.calls.some(c => c.url.includes('/auth/v1/logout?scope=local')));
  });

  it('选择「用云端覆盖本机」时先清空本机，B 的云端不会混入 A 的库存', async () => {
    const mock = createSupabaseMock();
    mock.userRows.set('user-b', {
      snapshot: setEntryQuantity(createEmptySnapshot({ deviceId: 'dev-b' }), { kind: 'relic', id: 'neo_b2', variant: 'intact', qty: 4, now: 500 }),
      prime_targets: [],
      revision: 1
    });
    const dev = createDevice(mock, { decision: 'replace' });
    addRelic(dev, 'lith_a1');
    await dev.client.signIn('a@x.com', 'pw123456');
    await dev.client.signOut();
    await dev.client.signIn('b@x.com', 'pw123456');

    assert.equal(dev.resetCount, 1);
    assert.equal(getEntryQuantity(dev.snapshot, 'relic', 'lith_a1', 'intact'), 0);
    assert.equal(getEntryQuantity(dev.snapshot, 'relic', 'neo_b2', 'intact'), 4);
    assert.equal(mock.userRows.get('user-b').snapshot.entries['relic:lith_a1:intact'], undefined);
  });

  it('选择「合并」时按原逻辑并入 B 的云端', async () => {
    const mock = createSupabaseMock();
    const dev = createDevice(mock, { decision: 'merge' });
    addRelic(dev, 'lith_a1');
    await dev.client.signIn('a@x.com', 'pw123456');
    await dev.client.signOut();
    await dev.client.signIn('b@x.com', 'pw123456');
    assert.ok(mock.userRows.get('user-b').snapshot.entries['relic:lith_a1:intact']);
  });

  it('本机为空时切换目标不询问', async () => {
    const mock = createSupabaseMock();
    const dev = createDevice(mock, { decision: 'cancel' });
    await dev.client.signIn('a@x.com', 'pw123456');
    await dev.client.signOut();
    await dev.client.signIn('b@x.com', 'pw123456');
    assert.equal(dev.decisions.length, 0);
    assert.equal(dev.client.getMode(), 'account');
  });

  it('已连接但没有绑定记录的旧客户端，首次同步时补记归属', async () => {
    const mock = createSupabaseMock();
    const dev = createDevice(mock);
    await dev.client.signIn('a@x.com', 'pw123456');
    localStorage.removeItem('wf_supabase_bound_target_v1');
    await dev.client.syncNow({ pushIfNew: false });
    assert.equal(dev.client.getBoundTarget().id, 'user-a');
  });

  it('绑定记录不保存完整同步码（仅掩码）', async () => {
    const mock = createSupabaseMock();
    const dev = createDevice(mock);
    const { recoveryCode } = await dev.client.createCodeVault();
    const bound = dev.client.getBoundTarget();
    assert.equal(bound.mode, 'code');
    assert.ok(!localStorage.getItem('wf_supabase_bound_target_v1').includes(recoveryCode.replace(/-/g, '').slice(2, 14)));
  });
});

/* ------------------------------------------------------------------ */
describe('P1-01 #code= 外部链接：不可静默连接', () => {
  beforeEach(() => installMemoryLocalStorage());

  it('evaluateCodeDeepLink：非法码忽略、账号模式拒绝、同码免操作、其余必须确认', () => {
    const code = generateRecoveryCode();
    const other = generateRecoveryCode();
    assert.equal(evaluateCodeDeepLink({ mode: 'none', linkCode: 'not-a-code' }).action, 'invalid');
    assert.equal(evaluateCodeDeepLink({ mode: 'account', linkCode: code }).action, 'refuse_account');
    assert.equal(evaluateCodeDeepLink({ mode: 'code', currentCode: code, linkCode: code.toLowerCase().replace(/-/g, '') }).action, 'already_connected');
    assert.equal(evaluateCodeDeepLink({ mode: 'code', currentCode: other, linkCode: code }).action, 'confirm');
    assert.equal(evaluateCodeDeepLink({ mode: 'none', linkCode: code }).action, 'confirm');
  });

  it('已登录账号时 connectWithCode(fromLink) 直接拒绝，会话保持不变', async () => {
    const mock = createSupabaseMock();
    const dev = createDevice(mock);
    await dev.client.signIn('a@x.com', 'pw123456');
    await assert.rejects(dev.client.connectWithCode(generateRecoveryCode(), { fromLink: true }), /拒绝/);
    assert.equal(dev.client.getMode(), 'account');
  });

  it('来自链接且本机有数据（即使从未绑定）也必须询问；取消则攻击者的库零写入', async () => {
    const mock = createSupabaseMock();
    const attackerCode = generateRecoveryCode();
    const attacker = createDevice(mock);
    await attacker.client.connectWithCode(attackerCode);
    const writesBefore = mock.calls.filter(c => c.url.endsWith('upsert_code_inventory')).length;
    localStorage.clear(); // 受害者是另一台设备，本机存储与攻击者无关

    const victim = createDevice(mock, { decision: 'cancel' });
    addRelic(victim, 'axi_secret', 7);
    await assert.rejects(victim.client.connectWithCode(attackerCode, { fromLink: true }), err => err.code === 'binding_cancelled');

    assert.equal(victim.decisions.length, 1);
    assert.equal(victim.client.getMode(), 'none');
    assert.equal(mock.calls.filter(c => c.url.endsWith('upsert_code_inventory')).length, writesBefore);
    const [row] = [...mock.codeRows.values()];
    assert.equal(row.snapshot.entries?.['relic:axi_secret:intact'], undefined);
  });
});
