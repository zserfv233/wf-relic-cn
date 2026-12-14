import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  createEmptySnapshot,
  setEntryQuantity,
  mergeInventorySnapshots,
  normalizeSnapshot
} from '../js/lib/inventory.js';
import { SupabaseInventoryClient } from '../js/lib/supabase-client.js';

function createCasMockSupabase({ delayGet = null } = {}) {
  const userRows = new Map();
  const codeRows = new Map();
  const writeLog = [];

  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    const method = (opts.method || 'GET').toUpperCase();
    const body = opts.body ? JSON.parse(opts.body) : {};

    const jsonRes = (data, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      async text() { return JSON.stringify(data); }
    });

    if (u.includes('/auth/v1/token?grant_type=password')) {
      return jsonRes({
        access_token: 'tok-1',
        refresh_token: 'ref-1',
        expires_in: 3600,
        user: { id: 'u-1', email: body.email }
      });
    }

    if (u.includes('/rest/v1/user_inventories') && method === 'GET') {
      if (delayGet) await delayGet();
      const row = userRows.get('u-1');
      return jsonRes(row ? [row] : []);
    }

    if (u.includes('/rest/v1/user_inventories') && (method === 'POST' || method === 'PATCH')) {
      writeLog.push({ kind: 'account', method, url: u, body });
      const existing = userRows.get('u-1');
      const revMatch = u.match(/revision=eq\.(\d+)/);
      if (method === 'PATCH' && revMatch) {
        const expected = Number(revMatch[1]);
        if (!existing || existing.revision !== expected) {
          return jsonRes([], 200); // PostgREST returns empty array when CAS filter doesn't match
        }
        const nextRow = {
          user_id: 'u-1',
          snapshot: body.snapshot,
          prime_targets: body.prime_targets,
          revision: existing.revision + 1,
          updated_at: body.updated_at
        };
        userRows.set('u-1', nextRow);
        return jsonRes([nextRow], 200);
      }
      if (method === 'POST' && existing && u.includes('insert_only')) {
        return jsonRes({ message: 'duplicate key' }, 409);
      }
      const nextRev = existing ? existing.revision + 1 : 1;
      const nextRow = {
        user_id: body.user_id || 'u-1',
        snapshot: body.snapshot,
        prime_targets: body.prime_targets,
        revision: nextRev,
        updated_at: body.updated_at
      };
      userRows.set('u-1', nextRow);
      return jsonRes([nextRow], 201);
    }

    if (u.endsWith('/rest/v1/rpc/get_code_inventory') && method === 'POST') {
      if (delayGet) await delayGet();
      const rec = codeRows.get(body.p_vault_id);
      if (!rec) return jsonRes({ exists: false, revision: 0 });
      if (rec.auth_hash !== body.p_auth_hash) return jsonRes({ message: 'unauthorized' }, 401);
      return jsonRes({
        exists: true,
        revision: rec.revision,
        snapshot: rec.snapshot,
        primeTargets: rec.primeTargets
      });
    }

    if (u.endsWith('/rest/v1/rpc/upsert_code_inventory') && method === 'POST') {
      writeLog.push({ kind: 'code', method, url: u, body });
      const existing = codeRows.get(body.p_vault_id);
      if (existing && existing.auth_hash !== body.p_auth_hash) {
        return jsonRes({ message: 'unauthorized' }, 401);
      }
      const curRev = existing ? existing.revision : 0;
      if (body.p_expected_revision !== undefined && body.p_expected_revision !== null) {
        if (Number(body.p_expected_revision) !== curRev) {
          return jsonRes({
            ok: false,
            conflict: true,
            revision: curRev,
            snapshot: existing?.snapshot || null,
            primeTargets: existing?.primeTargets || []
          }, 200);
        }
      }
      const nextRev = curRev + 1;
      codeRows.set(body.p_vault_id, {
        auth_hash: body.p_auth_hash,
        snapshot: body.p_snapshot,
        primeTargets: body.p_prime_targets || [],
        revision: nextRev
      });
      return jsonRes({ ok: true, revision: nextRev });
    }

    return jsonRes({ message: 'not_found' }, 404);
  };

  return { fetchImpl, userRows, codeRows, writeLog };
}

describe('P1 & P2 核心云同步一致性回归套件', () => {
  it('P1-01: 同步读取挂起期间本地清零，响应返回旧值 1 后必须保留最终清零状态（账号与同步码双路径）', async () => {
    for (const mode of ['code', 'account']) {
      let releaseGet = null;
      let shouldHold = false;
      const mock = createCasMockSupabase({
        delayGet: () => (shouldHold ? new Promise(r => { releaseGet = r; }) : Promise.resolve())
      });

      let snap = setEntryQuantity(createEmptySnapshot({ deviceId: 'dev_a', now: 1000 }), {
        kind: 'item', id: 'nikana_prime_blueprint', variant: '', qty: 1, now: 1000
      });
      let targets = [];
      let targetMeta = {};
      let craftedMeta = {};

      const client = new SupabaseInventoryClient({
        defaultUrl: 'https://demo.supabase.co',
        defaultAnonKey: 'anon-key',
        fetchImpl: mock.fetchImpl,
        getLocalSnapshot: () => snap,
        getLocalPrimeTargets: () => targets,
        getLocalTargetMeta: () => targetMeta,
        getLocalCraftedMeta: () => craftedMeta,
        applyMergedState: async ({ snapshot, primeTargets, targetMeta: tm, craftedMeta: cm }) => {
          snap = snapshot;
          if (primeTargets) targets = primeTargets;
          if (tm) targetMeta = tm;
          if (cm) craftedMeta = cm;
        }
      });

      let code = '';
      if (mode === 'code') {
        code = (await client.createCodeVault()).recoveryCode;
      } else {
        await client.signIn('tenno@example.com', 'pw1234');
      }

      // 挂起云端读取（云端仍为 qty=1）
      shouldHold = true;
      const pendingSync = client.syncNow({ pushIfNew: false });
      await new Promise(r => setTimeout(r, 15));

      // 在读响应回来之前，用户连续编辑：1 -> 3 -> 2 -> 0
      snap = setEntryQuantity(snap, { kind: 'item', id: 'nikana_prime_blueprint', variant: '', qty: 3, now: 2000 });
      client.notifyLocalMutation?.();
      snap = setEntryQuantity(snap, { kind: 'item', id: 'nikana_prime_blueprint', variant: '', qty: 2, now: 2001 });
      client.notifyLocalMutation?.();
      snap = setEntryQuantity(snap, { kind: 'item', id: 'nikana_prime_blueprint', variant: '', qty: 0, now: 2002 });
      client.notifyLocalMutation?.();

      // 放行返回旧值 1 的读取
      shouldHold = false;
      releaseGet();
      await pendingSync;

      assert.strictEqual(snap.entries['item:nikana_prime_blueprint'].qty, 0, `${mode} 本地应保持清零`);
      assert.strictEqual(snap.entries['item:nikana_prime_blueprint'].deleted, true, `${mode} 本地应保持删除标记`);

      // 新设备拉取也必须是 0
      let snap2 = createEmptySnapshot({ deviceId: 'dev_b', now: 3000 });
      const client2 = new SupabaseInventoryClient({
        defaultUrl: 'https://demo.supabase.co',
        defaultAnonKey: 'anon-key',
        fetchImpl: mock.fetchImpl,
        getLocalSnapshot: () => snap2,
        applyMergedState: async ({ snapshot }) => { snap2 = snapshot; }
      });
      if (mode === 'code') await client2.connectWithCode(code);
      else await client2.signIn('tenno@example.com', 'pw1234');

      assert.strictEqual(snap2.entries['item:nikana_prime_blueprint']?.qty || 0, 0, `${mode} 另一端拉取也应为 0`);
    }
  });

  it('P1-02: 手机移除目标 A 后，保留旧 A 的电脑再同步不得复活 A，随后主动重加应成功', async () => {
    const mock = createCasMockSupabase();
    let snapPhone = createEmptySnapshot({ deviceId: 'dev_phone', now: 1000 });
    let targetsPhone = ['nikana_prime'];
    let targetMetaPhone = { nikana_prime: { active: true, updatedAt: 1000, rev: 1, deviceId: 'dev_phone' } };

    let snapPc = createEmptySnapshot({ deviceId: 'dev_pc', now: 1000 });
    let targetsPc = ['nikana_prime'];
    let targetMetaPc = { nikana_prime: { active: true, updatedAt: 1000, rev: 1, deviceId: 'dev_phone' } };

    const phone = new SupabaseInventoryClient({
      defaultUrl: 'https://demo.supabase.co',
      defaultAnonKey: 'anon-key',
      fetchImpl: mock.fetchImpl,
      getLocalSnapshot: () => snapPhone,
      getLocalPrimeTargets: () => targetsPhone,
      getLocalTargetMeta: () => targetMetaPhone,
      applyMergedState: async ({ snapshot, primeTargets, targetMeta }) => {
        snapPhone = snapshot; targetsPhone = primeTargets; if (targetMeta) targetMetaPhone = targetMeta;
      }
    });
    const { recoveryCode } = await phone.createCodeVault();

    // 手机移除 nikana_prime 并上传
    targetsPhone = [];
    targetMetaPhone = { nikana_prime: { active: false, updatedAt: 2000, rev: 2, deviceId: 'dev_phone' } };
    phone.notifyLocalMutation?.();
    await phone.syncNow({ pushIfNew: true });

    // 旧电脑仍持有旧 A，连接同步后不得复活 A
    const pc = new SupabaseInventoryClient({
      defaultUrl: 'https://demo.supabase.co',
      defaultAnonKey: 'anon-key',
      fetchImpl: mock.fetchImpl,
      getLocalSnapshot: () => snapPc,
      getLocalPrimeTargets: () => targetsPc,
      getLocalTargetMeta: () => targetMetaPc,
      applyMergedState: async ({ snapshot, primeTargets, targetMeta }) => {
        snapPc = snapshot; targetsPc = primeTargets; if (targetMeta) targetMetaPc = targetMeta;
      }
    });
    await pc.connectWithCode(recoveryCode);
    assert.deepStrictEqual(targetsPc, [], '旧电脑同步后不得复活已移除的目标 A');

    // 主动重新添加 A 应成功
    targetsPc = ['nikana_prime'];
    targetMetaPc = { nikana_prime: { active: true, updatedAt: 3000, rev: 3, deviceId: 'dev_pc' } };
    pc.notifyLocalMutation?.();
    await pc.syncNow({ pushIfNew: true });
    assert.deepStrictEqual(targetsPc, ['nikana_prime']);
  });

  it('P1-03: crafted / mastered / xp_done 退回收集中及反向修改，双端状态与缺件计算保持一致', async () => {
    const { computePrimePlanSummary } = await import('../js/lib/prime-planner.js');
    const setsCatalog = [{
      id: 'glaive_prime',
      nameZh: '战刃 Prime',
      nameEn: 'Glaive Prime',
      parts: [{ itemKey: 'glaive_prime_blueprint', label: '蓝图', requiredCount: 1, relics: [] }]
    }];

    for (const prevState of ['crafted', 'mastered', 'xp_done']) {
      const mock = createCasMockSupabase();
      let snapA = createEmptySnapshot({ deviceId: 'dev_a', now: 1000 });
      let craftedA = { glaive_prime: prevState };
      let craftedMetaA = { glaive_prime: { status: prevState, updatedAt: 1000, rev: 1, deviceId: 'dev_a' } };

      const clientA = new SupabaseInventoryClient({
        defaultUrl: 'https://demo.supabase.co',
        defaultAnonKey: 'anon-key',
        fetchImpl: mock.fetchImpl,
        getLocalSnapshot: () => snapA,
        getLocalCraftedStates: () => craftedA,
        getLocalCraftedMeta: () => craftedMetaA,
        applyMergedState: async ({ snapshot, craftedStates, craftedMeta }) => {
          snapA = snapshot; if (craftedStates) craftedA = craftedStates; if (craftedMeta) craftedMetaA = craftedMeta;
        }
      });
      const { recoveryCode } = await clientA.createCodeVault();

      // 另一端把 prevState 退回收集中 ('')
      let snapB = createEmptySnapshot({ deviceId: 'dev_b', now: 2000 });
      let craftedB = { glaive_prime: '' };
      let craftedMetaB = { glaive_prime: { status: '', updatedAt: 2000, rev: 2, deviceId: 'dev_b' } };
      const clientB = new SupabaseInventoryClient({
        defaultUrl: 'https://demo.supabase.co',
        defaultAnonKey: 'anon-key',
        fetchImpl: mock.fetchImpl,
        getLocalSnapshot: () => snapB,
        getLocalCraftedStates: () => craftedB,
        getLocalCraftedMeta: () => craftedMetaB,
        applyMergedState: async ({ snapshot, craftedStates, craftedMeta }) => {
          snapB = snapshot; if (craftedStates) craftedB = craftedStates; if (craftedMeta) craftedMetaB = craftedMeta;
        }
      });
      await clientB.connectWithCode(recoveryCode);
      assert.strictEqual(craftedB.glaive_prime, '');

      // 原设备 A 保留旧 prevState (t=1000)，同步后必须退回 ''
      await clientA.syncNow({ pushIfNew: false });
      assert.strictEqual(craftedA.glaive_prime, '', `本地旧 ${prevState} 必须被远端更新的收集中状态覆盖`);

      const sumA = computePrimePlanSummary({ targetSetIds: ['glaive_prime'], setsCatalog, inventorySnapshot: snapA, craftedStates: craftedA });
      const sumB = computePrimePlanSummary({ targetSetIds: ['glaive_prime'], setsCatalog, inventorySnapshot: snapB, craftedStates: craftedB });
      assert.strictEqual(sumA.missingParts.length, 1);
      assert.strictEqual(sumB.missingParts.length, 1);

      // 反向修改：A 再次改为 xp_done，B 同步后也应一致
      craftedA = { glaive_prime: 'xp_done' };
      craftedMetaA = { glaive_prime: { status: 'xp_done', updatedAt: 3000, rev: 3, deviceId: 'dev_a' } };
      clientA.notifyLocalMutation();
      await clientA.syncNow({ pushIfNew: true });
      await clientB.syncNow({ pushIfNew: false });
      assert.strictEqual(craftedB.glaive_prime, 'xp_done');
    }
  });

  it('P1-04: 双端并发改不同物品时，原子修订号冲突触发重读重合并，两种顺序均保留两项修改，耗尽重试必为 error', async () => {
    for (const mode of ['code', 'account']) {
      const baseMock = createCasMockSupabase();

      let snapInit = setEntryQuantity(createEmptySnapshot({ deviceId: 'dev_init', now: 1000 }), {
        kind: 'item', id: 'item_a', variant: '', qty: 1, now: 1000
      });
      snapInit = setEntryQuantity(snapInit, { kind: 'item', id: 'item_b', variant: '', qty: 1, now: 1001 });

      const cInit = new SupabaseInventoryClient({
        defaultUrl: 'https://demo.supabase.co',
        defaultAnonKey: 'anon-key',
        fetchImpl: baseMock.fetchImpl,
        getLocalSnapshot: () => snapInit,
        applyMergedState: async ({ snapshot }) => { snapInit = snapshot; }
      });
      let code = '';
      if (mode === 'code') code = (await cInit.createCodeVault()).recoveryCode;
      else await cInit.signIn('tenno@example.com', 'pw1234');

      // 拦截设备 A 的第一次写回，让设备 B 先读同一修订号并先写回，制造真实 CAS 冲突
      let holdFirstWrite = true;
      let releaseFirstWrite = null;
      const racingFetch = async (url, opts = {}) => {
        const u = String(url);
        const method = (opts.method || 'GET').toUpperCase();
        const isWrite = u.endsWith('/rest/v1/rpc/upsert_code_inventory')
          || (u.includes('/rest/v1/user_inventories') && (method === 'PATCH' || method === 'POST'));
        if (isWrite && holdFirstWrite) {
          holdFirstWrite = false;
          await new Promise(r => { releaseFirstWrite = r; });
        }
        return baseMock.fetchImpl(url, opts);
      };

      let snapA = setEntryQuantity(snapInit, { kind: 'item', id: 'item_a', variant: '', qty: 2, now: 2000, deviceId: 'dev_a' });
      let snapB = setEntryQuantity(snapInit, { kind: 'item', id: 'item_b', variant: '', qty: 2, now: 2001, deviceId: 'dev_b' });

      const clientA = new SupabaseInventoryClient({
        defaultUrl: 'https://demo.supabase.co',
        defaultAnonKey: 'anon-key',
        fetchImpl: racingFetch,
        getLocalSnapshot: () => snapA,
        applyMergedState: async ({ snapshot }) => { snapA = snapshot; }
      });
      const clientB = new SupabaseInventoryClient({
        defaultUrl: 'https://demo.supabase.co',
        defaultAnonKey: 'anon-key',
        fetchImpl: baseMock.fetchImpl,
        getLocalSnapshot: () => snapB,
        applyMergedState: async ({ snapshot }) => { snapB = snapshot; }
      });

      const pA = mode === 'code' ? clientA.connectWithCode(code) : clientA.signIn('tenno@example.com', 'pw1234');
      await new Promise(r => setTimeout(r, 20));
      if (mode === 'code') await clientB.connectWithCode(code);
      else await clientB.signIn('tenno@example.com', 'pw1234');
      assert.ok(releaseFirstWrite, `${mode} 应拦截到 A 的首次并发写回`);
      releaseFirstWrite();
      await pA;

      assert.strictEqual(snapA.entries['item:item_a'].qty, 2, `${mode} item_a 修改应保留`);
      assert.strictEqual(snapA.entries['item:item_b'].qty, 2, `${mode} item_b 修改应保留`);
      assert.strictEqual(clientA.status, 'synced');
    }

    // 持续冲突耗尽重试时必须报错且状态为 error，绝不可显示 synced
    const alwaysConflictFetch = async (url) => {
      const u = String(url);
      if (u.endsWith('/rest/v1/rpc/get_code_inventory')) {
        return { ok: true, status: 200, async text() { return JSON.stringify({ exists: true, revision: 5, snapshot: createEmptySnapshot({ now: 1000 }), primeTargets: [] }); } };
      }
      if (u.endsWith('/rest/v1/rpc/upsert_code_inventory')) {
        return { ok: true, status: 200, async text() { return JSON.stringify({ ok: false, conflict: true, revision: 6, snapshot: createEmptySnapshot({ now: 1000 }), primeTargets: [] }); } };
      }
      return { ok: false, status: 404, async text() { return '{}'; } };
    };
    let snapFail = setEntryQuantity(createEmptySnapshot({ deviceId: 'dev_fail', now: 2000 }), { kind: 'item', id: 'item_x', variant: '', qty: 1, now: 2000 });
    const clientFail = new SupabaseInventoryClient({
      defaultUrl: 'https://demo.supabase.co',
      defaultAnonKey: 'anon-key',
      maxCasRetries: 2,
      fetchImpl: alwaysConflictFetch,
      getLocalSnapshot: () => snapFail,
      applyMergedState: async ({ snapshot }) => { snapFail = snapshot; }
    });
    await assert.rejects(() => clientFail.createCodeVault(), /冲突/);
    assert.strictEqual(clientFail.status, 'error', '重试耗尽后状态必须为 error，绝不能显示 synced');
  });

  it('P1-05: 89/90/92 天前清零物品（含显式墓碑压缩水位线）与长期离线旧设备合并不得复活，随后主动新入库正常生效', async () => {
    const { compactTombstones } = await import('../js/lib/inventory.js');
    const dayMs = 24 * 60 * 60 * 1000;
    const now = Date.UTC(2026, 11, 15);
    const oldTime = now - 100 * dayMs;

    for (const daysAgo of [89, 90, 92]) {
      const delTime = now - daysAgo * dayMs;
      const oldDevice = setEntryQuantity(createEmptySnapshot({ deviceId: 'dev_old', now: oldTime }), {
        kind: 'relic', id: 'lith_a1', variant: 'intact', qty: 4, now: oldTime
      });
      let activeDevice = setEntryQuantity(createEmptySnapshot({ deviceId: 'dev_new', now: oldTime }), {
        kind: 'relic', id: 'lith_a1', variant: 'intact', qty: 4, now: oldTime
      });
      activeDevice = setEntryQuantity(activeDevice, {
        kind: 'relic', id: 'lith_a1', variant: 'intact', qty: 0, now: delTime
      });

      // 1) 默认规范化保留墓碑，旧设备不复活
      const normActive = normalizeSnapshot(activeDevice, { now });
      const { snapshot: merged } = mergeInventorySnapshots(oldDevice, normActive, { now });
      assert.strictEqual(merged.entries['relic:lith_a1:intact']?.qty || 0, 0, `${daysAgo} 天前清零不得复活`);
      assert.strictEqual(merged.entries['relic:lith_a1:intact']?.deleted, true);

      // 2) 即使显式执行墓碑压缩，compactedBefore 水位线仍阻止旧设备复活，且后续新入库生效
      const compacted = compactTombstones(normActive, { now });
      const { snapshot: mergedCompacted } = mergeInventorySnapshots(oldDevice, compacted, { now });
      assert.strictEqual(mergedCompacted.entries['relic:lith_a1:intact']?.qty || 0, 0, `${daysAgo} 天压缩后旧设备仍不得复活`);

      const reAdded = setEntryQuantity(mergedCompacted, { kind: 'relic', id: 'lith_a1', variant: 'intact', qty: 2, now: now + 1000 });
      assert.strictEqual(reAdded.entries['relic:lith_a1:intact'].qty, 2);
      assert.strictEqual(reAdded.entries['relic:lith_a1:intact'].deleted, false);
    }
  });

  it('P2-02: 同毫秒冲突必须满足交换律、幂等性，且不盲目偏向较大数量', () => {
    const t = 1700000000000;
    // 1) 不同设备在同一毫秒发生冲突（一条 qty=2 未删除，一条 qty=0 已删除）
    const snapA = {
      schemaVersion: 1,
      updatedAt: t,
      deviceId: 'dev_a',
      deviceLabel: 'PC',
      entries: {
        'item:volt_prime_blueprint': {
          key: 'item:volt_prime_blueprint',
          kind: 'item',
          id: 'volt_prime_blueprint',
          variant: '',
          qty: 2,
          deleted: false,
          updatedAt: t,
          rev: 1,
          deviceId: 'dev_a'
        }
      }
    };
    const snapB = {
      schemaVersion: 1,
      updatedAt: t,
      deviceId: 'dev_b',
      deviceLabel: 'Phone',
      entries: {
        'item:volt_prime_blueprint': {
          key: 'item:volt_prime_blueprint',
          kind: 'item',
          id: 'volt_prime_blueprint',
          variant: '',
          qty: 0,
          deleted: true,
          updatedAt: t,
          rev: 1,
          deviceId: 'dev_b'
        }
      }
    };

    // dev_b > dev_a（逻辑版本相同时按设备标识确定性决胜，而不是按数量偏向 2）
    const mAB = mergeInventorySnapshots(snapA, snapB, { now: t }).snapshot;
    const mBA = mergeInventorySnapshots(snapB, snapA, { now: t }).snapshot;
    assert.strictEqual(mAB.entries['item:volt_prime_blueprint'].qty, mBA.entries['item:volt_prime_blueprint'].qty, '合并必须满足交换律');
    assert.strictEqual(mAB.entries['item:volt_prime_blueprint'].qty, 0, '同毫秒同版本时应按 deviceId 决胜 (dev_b 胜出)，而非盲目偏向较大数量 2');
    assert.strictEqual(mAB.entries['item:volt_prime_blueprint'].deleted, true);

    // 2) 同毫秒较高逻辑版本 rev=2 的清零必须胜过 rev=1 的 qty=5
    const snapLowRev = {
      ...snapA,
      entries: {
        'item:volt_prime_blueprint': {
          ...snapA.entries['item:volt_prime_blueprint'],
          qty: 5,
          deleted: false,
          rev: 1,
          deviceId: 'dev_z'
        }
      }
    };
    const snapHighRev = {
      ...snapB,
      entries: {
        'item:volt_prime_blueprint': {
          ...snapB.entries['item:volt_prime_blueprint'],
          qty: 0,
          deleted: true,
          rev: 2,
          deviceId: 'dev_a'
        }
      }
    };
    const mRev1 = mergeInventorySnapshots(snapLowRev, snapHighRev, { now: t }).snapshot;
    const mRev2 = mergeInventorySnapshots(snapHighRev, snapLowRev, { now: t }).snapshot;
    assert.strictEqual(mRev1.entries['item:volt_prime_blueprint'].qty, 0, '高 rev 清零必须胜出');
    assert.strictEqual(mRev2.entries['item:volt_prime_blueprint'].qty, 0, '交换顺序后结果必须一致');

    // 3) 重复合并幂等性
    const mIdem = mergeInventorySnapshots(mAB, snapB, { now: t }).snapshot;
    assert.deepStrictEqual(mIdem.entries, mAB.entries);
  });

  it('P2-01: JSON 完整恢复必须保留清零状态与空目标列表，损坏文件不得部分写入', async () => {
    const invMod = await import('../js/lib/inventory.js');
    assert.strictEqual(typeof invMod.createBackupPayload, 'function', 'inventory.js 应导出 createBackupPayload');
    assert.strictEqual(typeof invMod.applyBackupPayload, 'function', 'inventory.js 应导出 applyBackupPayload');

    // 构造“已清零 A 且目标为空”的备份
    let clearedSnap = setEntryQuantity(createEmptySnapshot({ deviceId: 'dev_a', now: 1000 }), {
      kind: 'item', id: 'nikana_prime_blueprint', variant: '', qty: 1, now: 1000
    });
    clearedSnap = setEntryQuantity(clearedSnap, {
      kind: 'item', id: 'nikana_prime_blueprint', variant: '', qty: 0, now: 2000
    });
    const backup = invMod.createBackupPayload({
      snapshot: clearedSnap,
      primeTargets: [],
      targetMeta: { nikana_prime: { active: false, updatedAt: 2000, rev: 2, deviceId: 'dev_a' } },
      craftedStates: { nikana_prime: '' },
      craftedMeta: { nikana_prime: { status: '', updatedAt: 2000, rev: 2, deviceId: 'dev_a' } },
      now: 2500
    });

    // 当前设备仍持有 A=1、目标 ['nikana_prime']、crafted='mastered'
    const currentSnap = setEntryQuantity(createEmptySnapshot({ deviceId: 'dev_b', now: 1500 }), {
      kind: 'item', id: 'nikana_prime_blueprint', variant: '', qty: 1, now: 1500
    });
    const restored = invMod.applyBackupPayload(backup, {
      snapshot: currentSnap,
      primeTargets: ['nikana_prime'],
      targetMeta: { nikana_prime: { active: true, updatedAt: 1500, rev: 1, deviceId: 'dev_b' } },
      craftedStates: { nikana_prime: 'mastered' },
      craftedMeta: { nikana_prime: { status: 'mastered', updatedAt: 1500, rev: 1, deviceId: 'dev_b' } }
    }, { mode: 'restore', now: 3000, deviceId: 'dev_b' });

    assert.strictEqual(restored.snapshot.entries['item:nikana_prime_blueprint'].qty, 0, '完整恢复后 A 必须为 0');
    assert.strictEqual(restored.snapshot.entries['item:nikana_prime_blueprint'].deleted, true, '必须带墓碑防止同步复活');
    assert.deepStrictEqual(restored.primeTargets, [], '空目标列表必须覆盖当前目标');
    assert.strictEqual(restored.craftedStates.nikana_prime, '', '制作状态必须同步恢复');

    // 完整恢复后再与仍持有旧数据的云端同步，旧数据不得复活
    const mock = createCasMockSupabase();
    let cloudSnap = currentSnap;
    const uploader = new SupabaseInventoryClient({
      defaultUrl: 'https://demo.supabase.co',
      defaultAnonKey: 'anon-key',
      fetchImpl: mock.fetchImpl,
      getLocalSnapshot: () => cloudSnap,
      getLocalPrimeTargets: () => ['nikana_prime'],
      getLocalCraftedStates: () => ({ nikana_prime: 'mastered' }),
      applyMergedState: async ({ snapshot }) => { cloudSnap = snapshot; }
    });
    const { recoveryCode } = await uploader.createCodeVault();

    let restoredSnap = restored.snapshot;
    let restoredTargets = restored.primeTargets;
    let restoredTargetMeta = restored.targetMeta;
    let restoredCrafted = restored.craftedStates;
    let restoredCraftedMeta = restored.craftedMeta;
    const syncer = new SupabaseInventoryClient({
      defaultUrl: 'https://demo.supabase.co',
      defaultAnonKey: 'anon-key',
      fetchImpl: mock.fetchImpl,
      getLocalSnapshot: () => restoredSnap,
      getLocalPrimeTargets: () => restoredTargets,
      getLocalTargetMeta: () => restoredTargetMeta,
      getLocalCraftedStates: () => restoredCrafted,
      getLocalCraftedMeta: () => restoredCraftedMeta,
      applyMergedState: async ({ snapshot, primeTargets, targetMeta, craftedStates, craftedMeta }) => {
        restoredSnap = snapshot;
        if (primeTargets) restoredTargets = primeTargets;
        if (targetMeta) restoredTargetMeta = targetMeta;
        if (craftedStates) restoredCrafted = craftedStates;
        if (craftedMeta) restoredCraftedMeta = craftedMeta;
      }
    });
    await syncer.connectWithCode(recoveryCode);
    assert.strictEqual(restoredSnap.entries['item:nikana_prime_blueprint'].qty, 0, '完整恢复后云同步不得复活旧物品');
    assert.deepStrictEqual(restoredTargets, [], '完整恢复后云同步不得复活旧目标');
    assert.strictEqual(restoredCrafted.nikana_prime, '', '完整恢复后云同步不得复活旧制作状态');

    // 损坏 JSON 必须直接抛错且不产生部分写入
    assert.throws(() => invMod.applyBackupPayload({ broken: true }, { snapshot: currentSnap, primeTargets: ['nikana_prime'] }));
    assert.throws(() => invMod.applyBackupPayload(null, { snapshot: currentSnap, primeTargets: ['nikana_prime'] }));
  });

  it('P2-03: 切回页面只拉取 (pushIfNew: false) 且无本地改动时必须零写入', async () => {
    for (const mode of ['code', 'account']) {
      const mock = createCasMockSupabase();
      let snap = setEntryQuantity(createEmptySnapshot({ deviceId: 'dev_a', now: 1000 }), {
        kind: 'item', id: 'volt_prime_blueprint', variant: '', qty: 1, now: 1000
      });
      const client = new SupabaseInventoryClient({
        defaultUrl: 'https://demo.supabase.co',
        defaultAnonKey: 'anon-key',
        fetchImpl: mock.fetchImpl,
        getLocalSnapshot: () => snap,
        applyMergedState: async ({ snapshot }) => { snap = snapshot; }
      });

      if (mode === 'code') await client.createCodeVault();
      else await client.signIn('tenno@example.com', 'pw1234');

      const writesBefore = mock.writeLog.length;
      await client.syncNow({ pushIfNew: false });
      assert.strictEqual(mock.writeLog.length, writesBefore, `${mode} 无改动拉取不应触发任何远端写入`);
    }
  });
});
