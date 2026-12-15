/**
 * test/audit_round2_fixes.test.mjs
 * 独立二次审计发现的 P1 / P2 / P3 问题回归测试
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

import { onRequest as liveOnRequest } from '../functions/api/live.js';
import { onRequest as valenceOnRequest } from '../functions/api/valence.js';
import { parseTenetCodaFromHtml } from '../scripts/fetch-valence.mjs';
import { onRequest as supabaseProxyOnRequest } from '../functions/api/supabase/[[path]].js';
import { onRequest as imgOnRequest, resolveAllowedImageUrl } from '../functions/api/img.js';
import { decodeQuickSyncToken } from '../js/lib/quick-share.js';
import {
  InventoryLocalStore,
  createEmptySnapshot,
  normalizeSnapshot,
  setEntryQuantity,
  mergeInventorySnapshots
} from '../js/lib/inventory.js';
import { SupabaseInventoryClient } from '../js/lib/supabase-client.js';
import { generateRecoveryCode } from '../js/lib/sync-client.js';
import {
  isBaroActive,
  createVendorStoreState,
  applyLiveSourceResult,
  getActiveVendorRelicsMap
} from '../js/lib/vendor-store.js';
import { filterSources, renderDropSourcesGrouped } from '../js/lib/sources.js';
import workerHandler from '../workers/inventory-sync/src/worker.mjs';

const ROOT = process.cwd();

function createMemoryStorage() {
  const map = new Map();
  return {
    get length() { return map.size; },
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(String(k), String(v)); },
    removeItem(k) { map.delete(k); },
    clear() { map.clear(); },
    key(i) { return [...map.keys()][i] ?? null; }
  };
}

function withFakeLocalStorage(fn) {
  const prev = globalThis.localStorage;
  const ls = createMemoryStorage();
  globalThis.localStorage = ls;
  return Promise.resolve().then(() => fn(ls)).finally(() => {
    if (prev === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prev;
  });
}

describe('P1-A: 快捷同步口令解压上限与 #sync= 确认保护', () => {
  it('decodeQuickSyncToken 拒绝超过 512KB 的 deflate-raw 解压炸弹', async () => {
    const huge = Buffer.alloc(700 * 1024, 0x41); // 700KB 'A's, compresses tiny
    const rawDeflate = zlib.deflateRawSync(huge);
    const b64url = rawDeflate.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    await assert.rejects(
      () => decodeQuickSyncToken(`WFS1.${b64url}`),
      /上限|过大/
    );
  });

  it('app.js 对 #sync= 深链接先清地址栏并弹出确认，不静默合并', () => {
    const appJs = fs.readFileSync(path.join(ROOT, 'js/app.js'), 'utf8');
    const idx = appJs.indexOf("const syncToken = params.get('sync')");
    assert.ok(idx > 0);
    const snippet = appJs.slice(idx, idx + 1200);
    assert.match(snippet, /history\.replaceState/);
    assert.match(snippet, /window\.confirm/);
    assert.ok(snippet.indexOf('window.confirm') < snippet.indexOf('applyQuickSyncInput'));
  });
});

describe('P1-B: /api/live 代理拒绝重定向、非 JSON（防同源 HTML XSS）与错误信息泄露', () => {
  it('上游返回 text/html、302 或抛异常时返回 502 且带安全响应头、不泄露底层错误', async () => {
    const prevFetch = globalThis.fetch;
    try {
      // 1. HTML 响应被拒
      globalThis.fetch = async () => new Response('<html><script>alert(1)</script></html>', {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' }
      });
      const rHtml = await liveOnRequest({ request: new Request('https://wfrelic.xyz/api/live?target=pc') });
      assert.equal(rHtml.status, 502);
      assert.equal(rHtml.headers.get('X-Content-Type-Options'), 'nosniff');
      assert.match(rHtml.headers.get('Content-Security-Policy') || '', /sandbox/);

      // 2. 302 重定向被拒
      globalThis.fetch = async () => new Response('', {
        status: 302,
        headers: { location: 'https://evil.example/' }
      });
      const rRedir = await liveOnRequest({ request: new Request('https://wfrelic.xyz/api/live?target=pc') });
      assert.equal(rRedir.status, 502);

      // 3. 网络异常不回传内部 err.message
      globalThis.fetch = async () => { throw new Error('internal-secret-host:8443 ECONNREFUSED'); };
      const rErr = await liveOnRequest({ request: new Request('https://wfrelic.xyz/api/live?target=pc') });
      assert.equal(rErr.status, 502);
      const body = await rErr.text();
      assert.doesNotMatch(body, /internal-secret-host/);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});

describe('P1-C & P2-B: 仅含墓碑/制作状态的绑定冲突检测 + replace 失败保护', () => {
  it('本机仅有墓碑（qty=0）或制作状态时切换同步码仍触发绑定冲突询问', async () => {
    await withFakeLocalStorage(async () => {
      let localSnap = createEmptySnapshot({ deviceId: 'dev_a', now: 1000 });
      localSnap = setEntryQuantity(localSnap, { kind: 'relic', id: 'lith_a1', variant: 'intact', qty: 1, now: 1000 });
      localSnap = setEntryQuantity(localSnap, { kind: 'relic', id: 'lith_a1', variant: 'intact', qty: 0, now: 2000 });
      assert.equal(Object.values(localSnap.entries).filter(e => e.qty > 0).length, 0);

      let conflictAsked = false;
      const client = new SupabaseInventoryClient({
        defaultUrl: 'https://mock.supabase.co',
        defaultAnonKey: 'anon-key',
        fetchImpl: async () => new Response(JSON.stringify({}), { status: 200 }),
        getLocalSnapshot: () => localSnap,
        getLocalPrimeTargets: () => [],
        getLocalCraftedStates: () => ({}),
        getLocalRemovedTargets: () => [],
        resolveBindingConflict: async () => {
          conflictAsked = true;
          return 'cancel';
        }
      });

      await assert.rejects(
        () => client.connectWithCode(generateRecoveryCode(), { fromLink: true }),
        (err) => err?.code === 'binding_cancelled'
      );
      assert.equal(conflictAsked, true, '仅有墓碑数据时也必须询问绑定冲突');
    });
  });

  it('replace 分支在远端拉取 500 失败时不清空本机、不改写旧绑定记录', async () => {
    await withFakeLocalStorage(async (ls) => {
      let localSnap = createEmptySnapshot({ deviceId: 'dev_a', now: 1000 });
      localSnap = setEntryQuantity(localSnap, { kind: 'relic', id: 'axi_a1', variant: 'intact', qty: 3, now: 1000 });
      let resetCalled = 0;

      // 预置旧绑定归属
      ls.setItem('wf_supabase_bound_target_v1', JSON.stringify({
        mode: 'code',
        id: 'old_vault',
        label: 'WF-OLD1-****-****-OLD9',
        boundAt: 500
      }));

      const client = new SupabaseInventoryClient({
        defaultUrl: 'https://mock.supabase.co',
        defaultAnonKey: 'anon-key',
        fetchImpl: async () => new Response(JSON.stringify({ message: 'upstream down' }), { status: 500 }),
        getLocalSnapshot: () => localSnap,
        getLocalPrimeTargets: () => [],
        getLocalCraftedStates: () => ({}),
        getLocalRemovedTargets: () => [],
        resetLocalState: async () => { resetCalled += 1; },
        resolveBindingConflict: async () => 'replace'
      });

      await assert.rejects(() => client.connectWithCode(generateRecoveryCode()), /500|失败|upstream/);
      assert.equal(resetCalled, 0, '远端失败时绝不能先清空本机库存');
      assert.equal(client.codeVault, null, '远端失败时不应残留新同步码');
      const boundAfter = JSON.parse(ls.getItem('wf_supabase_bound_target_v1'));
      assert.equal(boundAfter.id, 'old_vault', '旧绑定记录必须完好保留');
    });
  });
});

describe('P1-D & P2-J: 虚空商人省略 active 字段判定 + 瓦奇娅/奸商重叠标注 + 入侵字段', () => {
  it('isBaroActive 在缺少 active 布尔字段时依据 inventory 或时间窗正确判定', () => {
    const now = Date.parse('2026-12-15T12:00:00Z');
    assert.equal(isBaroActive({ inventory: [{ item: 'Axi A2 Relic' }] }, now), true);
    assert.equal(isBaroActive({
      activation: '2026-12-14T13:00:00Z',
      expiry: '2026-12-16T13:00:00Z',
      inventory: []
    }, now), true);
    assert.equal(isBaroActive({
      activation: '2026-12-18T13:00:00Z',
      expiry: '2026-12-20T13:00:00Z',
      inventory: []
    }, now), false);
    assert.equal(isBaroActive({ active: true, inventory: [] }, now), true);
  });

  it('同一遗物同时在瓦奇娅与虚空商人在售时保留双来源合并标注', () => {
    const now = Date.parse('2026-12-15T12:00:00Z');
    const store = createVendorStoreState();
    applyLiveSourceResult(store, 'varzia', {
      ok: true,
      data: {
        expiry: '2026-12-25T00:00:00Z',
        inventory: [{ item: 'Axi A2 Relic', credits: 1 }]
      }
    }, {}, { now, seq: 1 });
    applyLiveSourceResult(store, 'baro', {
      ok: true,
      data: {
        activation: '2026-12-14T13:00:00Z',
        expiry: '2026-12-17T00:00:00Z',
        inventory: [{ item: 'Axi A2 Relic', ducats: 50 }]
      }
    }, {}, { now, seq: 2 });
    const map = getActiveVendorRelicsMap(store, now);
    const info = map.get('axi_a2');
    assert.ok(info);
    assert.equal(info.source, 'both');
    assert.match(info.label, /瓦奇娅/);
    assert.match(info.label, /虚空商人/);
  });

  it('live.js 读取 attacker.faction / defender.faction 与 countedItems（不出现 undefined）', () => {
    const liveJs = fs.readFileSync(path.join(ROOT, 'js/live.js'), 'utf8');
    assert.match(liveJs, /attacker\?\.faction/);
    assert.match(liveJs, /defender\?\.faction/);
    assert.doesNotMatch(liveJs, /onerror="/);
  });
});

describe('P1-E: 刷取来源「遗物」分类非空', () => {
  it('data/sources.json 中 category="relic" 的遗物掉落来源数量 > 100', () => {
    const sources = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/sources.json'), 'utf8'));
    const relicSources = filterSources(sources, { category: 'relic' });
    assert.ok(relicSources.length > 100, `期望遗物来源 > 100，实际为 ${relicSources.length}`);
  });
});

describe('P2-A & P2-E: IndexedDB 跨 epoch 防复活 + 缺 updatedAt 不回退为 now', () => {
  it('normalizeSnapshot 对缺失 updatedAt 的条目赋值 0，避免复活更新的墓碑', () => {
    const corrupted = normalizeSnapshot({
      deviceId: 'dev_old',
      entries: {
        'relic:axi_a1:intact': { kind: 'relic', id: 'axi_a1', variant: 'intact', qty: 2 }
      }
    }, { now: 9_999_999 });
    assert.equal(corrupted.entries['relic:axi_a1:intact'].updatedAt, 0);

    let newer = createEmptySnapshot({ deviceId: 'dev_new', now: 5000 });
    newer = setEntryQuantity(newer, { kind: 'relic', id: 'axi_a1', variant: 'intact', qty: 1, now: 4000 });
    newer = setEntryQuantity(newer, { kind: 'relic', id: 'axi_a1', variant: 'intact', qty: 0, now: 5000 });

    const merged = mergeInventorySnapshots(newer, corrupted, { now: 10_000 });
    assert.equal(merged.snapshot.entries['relic:axi_a1:intact'].qty, 0, '缺时间戳条目不得压过已有墓碑');
  });

  it('InventoryLocalStore.load() 拒绝 epoch 不匹配的过期 IndexedDB 快照', async () => {
    await withFakeLocalStorage(async () => {
      const store = new InventoryLocalStore();
      let snap = createEmptySnapshot({ deviceId: 'dev1', now: 1000 });
      snap = setEntryQuantity(snap, { kind: 'relic', id: 'lith_a1', variant: 'intact', qty: 5, now: 1000 });

      // 模拟 IDB 里残留了旧 epoch (epoch_old) 的老数据
      let idbRecord = { epoch: 'epoch_old', snapshot: snap };
      store._idbGet = async () => idbRecord;
      store._idbSet = async (val) => { idbRecord = val; };

      // 执行 replaceAll 清空本机（写入新 epoch 到 localStorage）
      const empty = createEmptySnapshot({ deviceId: 'dev1', now: 2000 });
      await store.replaceAll(empty);
      // 人为模拟 IDB 写失败、保留旧 epoch 记录
      idbRecord = { epoch: 'epoch_old', snapshot: snap };

      const loaded = await store.load();
      assert.equal(loaded.entries['relic:lith_a1:intact']?.qty || 0, 0, '旧 epoch IDB 数据不得复活');
    });
  });
});

describe('P2-D & P2-F: 跨标签页登出同步 + 墓碑超 400KB 自动压缩', () => {
  it('syncAuthFromStorage 在另一标签页清掉 localStorage 会话后立即登出本页', async () => {
    await withFakeLocalStorage(async (ls) => {
      const client = new SupabaseInventoryClient({
        defaultUrl: 'https://mock.supabase.co',
        defaultAnonKey: 'anon-key',
        fetchImpl: async () => new Response('{}', { status: 200 }),
        getLocalSnapshot: () => createEmptySnapshot()
      });
      const sess = {
        accessToken: 'tok_a',
        refreshToken: 'ref_a',
        expiresAt: Date.now() + 600_000,
        user: { id: 'user_a', email: 'a@example.com' }
      };
      ls.setItem('wf_supabase_session_v1', JSON.stringify(sess));
      client.session = sess;

      // Tab A 退出登录，移除 localStorage 会话
      ls.removeItem('wf_supabase_session_v1');
      const changed = client.syncAuthFromStorage();
      assert.equal(changed, true);
      assert.equal(client.session, null);
    });
  });

  it('超过 400KB 的旧墓碑在云端上传前自动触发渐进压缩，避免 512KB 死锁', () => {
    const now = Date.now();
    const oldTs = now - 120 * 24 * 60 * 60 * 1000;
    const entries = {};
    for (let i = 0; i < 3200; i += 1) {
      entries[`item:tombstone_item_${String(i).padStart(5, '0')}:`] = {
        kind: 'item',
        id: `tombstone_item_${String(i).padStart(5, '0')}`,
        variant: '',
        qty: 0,
        rev: 2,
        updatedAt: oldTs,
        deviceId: 'dev_old'
      };
    }
    entries['relic:axi_a1:intact'] = {
      kind: 'relic',
      id: 'axi_a1',
      variant: 'intact',
      qty: 3,
      rev: 1,
      updatedAt: now,
      deviceId: 'dev_now'
    };
    const bigSnap = normalizeSnapshot({ deviceId: 'dev_now', updatedAt: now, entries }, { now });
    const rawSize = new TextEncoder().encode(JSON.stringify(bigSnap)).length;
    assert.ok(rawSize > 400 * 1024, `测试前置条件：原始大小应 > 400KB，实际 ${rawSize}`);

    const client = new SupabaseInventoryClient({
      defaultUrl: 'https://mock.supabase.co',
      defaultAnonKey: 'anon-key',
      fetchImpl: async () => new Response('{}', { status: 200 }),
      getLocalSnapshot: () => bigSnap
    });

    const merged = client._captureAndMergeWithRemote({
      remoteExists: false,
      remoteSnapshotRaw: null,
      remotePrimeTargets: []
    });
    const compacted = merged.mergedSnap;
    const newSize = new TextEncoder().encode(JSON.stringify(merged.snapWithMeta)).length;
    assert.ok(newSize < 400 * 1024, `压缩后应 < 400KB，实际 ${newSize}`);
    assert.equal(compacted.entries['relic:axi_a1:intact'].qty, 3, '有效库存不得被压缩丢失');
    assert.ok(compacted.compactedBefore > 0, '必须推进 compactedBefore 水位线');
  });
});

describe('P2-G & P3-A: Supabase 精确白名单代理 + 图片代理编码/流清理加固', () => {
  it('Supabase 边缘代理拒绝白名单外路径与编码穿越', async () => {
    const rAdmin = await supabaseProxyOnRequest({
      request: new Request('https://wfrelic.xyz/api/supabase/auth/v1/admin/users', { method: 'GET' }),
      params: { path: ['auth', 'v1', 'admin', 'users'] }
    });
    assert.equal(rAdmin.status, 403);

    const rTrav = await supabaseProxyOnRequest({
      request: new Request('https://wfrelic.xyz/api/supabase/rest/v1/%2e%2e/auth/v1/admin', { method: 'GET' }),
      params: { path: ['rest', 'v1', '%2e%2e', 'auth', 'v1', 'admin'] }
    });
    assert.equal(rTrav.status, 403);
  });

  it('图片代理拒绝双重编码 %25 与控制字符，保留正常 %20 并在 HEAD 时取消响应流', async () => {
    assert.equal(resolveAllowedImageUrl('https://cdn.warframestat.us/img/%252e%252e/secret.png'), null);
    assert.equal(resolveAllowedImageUrl('https://cdn.warframestat.us/img/a%00b.png'), null);
    assert.ok(resolveAllowedImageUrl('https://cdn.warframestat.us/img/Venka%20Prime.png'));

    const prevFetch = globalThis.fetch;
    let cancelled = false;
    try {
      const stream = new ReadableStream({
        cancel() { cancelled = true; }
      });
      globalThis.fetch = async () => new Response(stream, {
        status: 200,
        headers: { 'content-type': 'image/png', 'content-length': '128' }
      });
      const res = await imgOnRequest({
        request: new Request('https://wfrelic.xyz/api/img?u=https%3A%2F%2Fcdn.warframestat.us%2Fimg%2Ftest.png', { method: 'HEAD' })
      });
      assert.equal(res.status, 200);
      assert.equal(cancelled, true, 'HEAD 请求必须取消上游响应体避免流泄漏');
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it('图片代理仅允许 cdn.warframestat.us 单跳 301 到 WFCD 官方图床，仍拒绝其他 GitHub 仓库或任意外链跳转', async () => {
    const prevFetch = globalThis.fetch;
    try {
      globalThis.fetch = async (url) => {
        if (url === 'https://cdn.warframestat.us/img/RelicAxiD.png') {
          return new Response(null, {
            status: 301,
            headers: { location: 'https://raw.githubusercontent.com/wfcd/warframe-items/master/data/img/RelicAxiD.png' }
          });
        }
        if (url === 'https://raw.githubusercontent.com/wfcd/warframe-items/master/data/img/RelicAxiD.png') {
          return new Response(new Uint8Array([137, 80, 78, 71]), {
            status: 200,
            headers: { 'content-type': 'image/png' }
          });
        }
        if (url === 'https://cdn.warframestat.us/img/EvilRepo.png') {
          return new Response(null, {
            status: 301,
            headers: { location: 'https://raw.githubusercontent.com/evil/repo/main/x.png' }
          });
        }
        return new Response('unexpected', { status: 500 });
      };

      const okRes = await imgOnRequest({
        request: new Request(`https://wfrelic.xyz/api/img?u=${encodeURIComponent('https://cdn.warframestat.us/img/RelicAxiD.png')}`)
      });
      assert.equal(okRes.status, 200);
      assert.equal(okRes.headers.get('content-type'), 'image/png');

      const badRes = await imgOnRequest({
        request: new Request(`https://wfrelic.xyz/api/img?u=${encodeURIComponent('https://cdn.warframestat.us/img/EvilRepo.png')}`)
      });
      assert.equal(badRes.status, 502);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});

describe('P2-L & P2-M: CI 工作流最小权限与测试门禁 + Worker 同步语义对齐', () => {
  it('三个数据更新工作流将 contents: write 限定在 job 级，且 update-valence 运行 npm test', () => {
    for (const file of ['update-data.yml', 'update-prices.yml', 'update-valence.yml']) {
      const yml = fs.readFileSync(path.join(ROOT, '.github/workflows', file), 'utf8');
      assert.match(yml, /^permissions:\s*\{\}/m, `${file} 顶层权限应为 {}`);
      assert.match(yml, /npm test/, `${file} 提交前必须运行 npm test`);
      assert.match(yml, /git ls-files --others --exclude-standard/, `${file} 必须检查未跟踪的新文件`);
    }
  });

  it('Worker 后端保留 rev/compactedBefore、不静默丢弃 95 天墓碑、同毫秒按 rev 决胜并支持 expectedRevision 409', async () => {
    const kvMap = new Map();
    const env = {
      INVENTORY_KV: {
        get: async (k) => kvMap.get(k) ?? null,
        put: async (k, v) => { kvMap.set(k, v); }
      }
    };
    const vaultId = 'a'.repeat(32);
    const token = 'b'.repeat(64);
    const oldTombstoneTs = Date.now() - 95 * 24 * 60 * 60 * 1000;

    // 首次写入含 95 天墓碑与 rev=3
    const r1 = await workerHandler.fetch(new Request(`https://sync.example/api/v1/vault/${vaultId}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        snapshot: {
          version: 1,
          deviceId: 'dev_a',
          updatedAt: 5000,
          compactedBefore: 100,
          entries: {
            'relic:lith_a1:intact': { kind: 'relic', id: 'lith_a1', variant: 'intact', qty: 0, rev: 3, updatedAt: oldTombstoneTs, deviceId: 'dev_a' },
            'relic:axi_a1:intact': { kind: 'relic', id: 'axi_a1', variant: 'intact', qty: 1, rev: 5, updatedAt: 5000, deviceId: 'dev_a' }
          }
        }
      })
    }), env);
    assert.equal(r1.status, 200);
    const d1 = await r1.json();
    assert.equal(d1.revision, 1);
    assert.equal(d1.snapshot.compactedBefore, 100);
    assert.equal(d1.snapshot.entries['relic:lith_a1:intact'].qty, 0, '95 天墓碑不得被静默丢弃');

    // 同毫秒低 rev (rev=2, qty=99) 不得覆盖高 rev (rev=5, qty=1)
    const r2 = await workerHandler.fetch(new Request(`https://sync.example/api/v1/vault/${vaultId}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedRevision: 1,
        snapshot: {
          version: 1,
          deviceId: 'dev_b',
          updatedAt: 5000,
          entries: {
            'relic:axi_a1:intact': { kind: 'relic', id: 'axi_a1', variant: 'intact', qty: 99, rev: 2, updatedAt: 5000, deviceId: 'dev_b' }
          }
        }
      })
    }), env);
    assert.equal(r2.status, 200);
    const d2 = await r2.json();
    assert.equal(d2.revision, 2);
    assert.equal(d2.snapshot.entries['relic:axi_a1:intact'].qty, 1, '同毫秒应按 rev 决胜而非偏向较大数量');

    // 过期 expectedRevision 返回 409
    const r3 = await workerHandler.fetch(new Request(`https://sync.example/api/v1/vault/${vaultId}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedRevision: 1,
        snapshot: { version: 1, deviceId: 'dev_c', updatedAt: 6000, entries: {} }
      })
    }), env);
    assert.equal(r3.status, 409);
  });
});

describe('终幕武器与信条武器效价实时解析 (/api/valence + fetch-valence)', () => {
  it('能正确从 RSC HTML 解析终幕武器与信条武器及到期时间，坏响应返回 502', async () => {
    const sampleHtml = 'prefix \\"tenetCoda\\":{\\"expiry\\":1797465600000,\\"tenet\\":[{\\"name\\":\\"信条·格里高利\\",\\"element\\":\\"冲击\\",\\"bonus\\":38.1}],\\"codaBatch\\":\\"B\\",\\"codaExpiry\\":1797552000000,\\"coda\\":[{\\"name\\":\\"终幕·低音爆囊\\",\\"element\\":\\"冲击\\",\\"bonus\\":29.3}]} suffix';
    const parsed = parseTenetCodaFromHtml(sampleHtml);
    assert.ok(parsed);
    assert.equal(parsed.groups.length, 2);
    assert.equal(parsed.groups[0].title, '终幕武器（B 批）');
    assert.equal(parsed.groups[0].rows[0], '终幕·低音爆囊 · 冲击 29.3%');
    assert.equal(parsed.groups[0].expires, '2026-12-18T00:00:00.000Z');
    assert.equal(parsed.groups[1].rows[0], '信条·格里高利 · 冲击 38.1%');

    const prevFetch = globalThis.fetch;
    try {
      globalThis.fetch = async () => new Response(sampleHtml, { status: 200, headers: { 'content-type': 'text/html' } });
      const ok = await valenceOnRequest({ request: new Request('https://wfrelic.xyz/api/valence') });
      assert.equal(ok.status, 200);
      assert.equal(ok.headers.get('X-Content-Type-Options'), 'nosniff');
      const body = await ok.json();
      assert.equal(body.groups[0].rows[0], '终幕·低音爆囊 · 冲击 29.3%');

      globalThis.fetch = async () => new Response('<html>no data</html>', { status: 200 });
      const bad = await valenceOnRequest({ request: new Request('https://wfrelic.xyz/api/valence') });
      assert.equal(bad.status, 502);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});

describe('敌人掉落中文名与出没地点展示 (Summoner\'s Wrath 等)', () => {
  it('Summoner\'s Wrath 掉落敌人显示官方中文名（炽蛇军根除者/守卫者）与出没地点（霍瓦尼亚 1999）', () => {
    const sources = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/sources.json'), 'utf8'));
    const mods = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/mods.json'), 'utf8'));
    const sw = mods.find(m => m.slug === 'summoners_wrath');
    assert.ok(sw && Array.isArray(sw.dropSources) && sw.dropSources.length >= 2);

    const html = renderDropSourcesGrouped(sw.dropSources, {
      itemType: 'mod',
      showRotation: true,
      sources
    });
    assert.match(html, /炽蛇军根除者/);
    assert.match(html, /炽蛇军守卫者/);
    assert.match(html, /Scaldra Eradicator/);
    assert.match(html, /霍瓦尼亚 \(1999\)/);

    const enemies = sources.filter(s => s.type === 'enemy');
    const withZh = enemies.filter(e => /[\u4e00-\u9fff]/.test(e.enemyNameZh || ''));
    const withLoc = enemies.filter(e => Boolean(e.enemyLocationZh));
    assert.ok(withZh.length > 850, `敌人中文覆盖数应 > 850，实际 ${withZh.length}/${enemies.length}`);
    assert.equal(withLoc.length, enemies.length, '所有敌人来源均需有出没地点提示');
  });
});

describe('Prime 收集计划保存解构回归（防止已制作/目标被重置为收集中）', () => {
  it('app.js 的 savePrimePlanTargets 与 savePrimeCraftedStates 正确读取 merged.targetMeta / merged.craftedStates', () => {
    const appJs = fs.readFileSync(path.join(ROOT, 'js/app.js'), 'utf8');
    const fnTargets = appJs.slice(appJs.indexOf('function savePrimePlanTargets()'), appJs.indexOf('function populatePlannerSelect()'));
    assert.match(fnTargets, /state\.primeTargetMeta\s*=\s*merged\.targetMeta/);
    assert.match(fnTargets, /state\.primePlanTargets\s*=\s*merged\.primeTargets/);
    assert.match(fnTargets, /state\.primeRemovedTargets\s*=\s*merged\.removedTargets/);

    const fnCrafted = appJs.slice(appJs.indexOf('function savePrimeCraftedStates()'), appJs.indexOf('function renderPrimePlanner()'));
    assert.match(fnCrafted, /state\.primeCraftedMeta\s*=\s*merged\.craftedMeta/);
    assert.match(fnCrafted, /state\.primeCraftedStates\s*=\s*merged\.craftedStates/);
  });
});
