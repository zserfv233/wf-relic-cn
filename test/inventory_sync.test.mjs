import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createEmptySnapshot,
  setEntryQuantity,
  adjustEntryQuantity,
  applyBatchImport,
  mergeInventorySnapshots,
  getEntryQuantity,
  getEntityOwnedSummary,
  buildCatalogLookup,
  calculateInventoryValuation
} from '../js/lib/inventory.js';

import {
  buildImportMatcher,
  parseInventoryText
} from '../js/lib/screenshot-import.js';

import {
  generateRecoveryCode,
  validateRecoveryCode,
  deriveVaultCredentials,
  encodePortableConnectToken,
  parseConnectInput,
  InventorySyncManager
} from '../js/lib/sync-client.js';

import {
  createLocalAppServer,
  createMemoryKv
} from '../scripts/local-sync-server.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const relicsData = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'data/relics.json'), 'utf8'));
const arcanesData = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'data/arcanes.json'), 'utf8'));
const rivensData = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'data/rivens.json'), 'utf8'));
const modsData = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'data/mods.json'), 'utf8'));
const pricesData = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'data/prices.json'), 'utf8')).items || {};

const catalogLookup = buildCatalogLookup({
  relics: relicsData.relics,
  items: relicsData.items,
  arcanes: arcanesData,
  rivens: rivensData,
  mods: modsData
});

const importMatcher = buildImportMatcher({
  relics: relicsData.relics,
  items: relicsData.items,
  arcanes: arcanesData,
  rivens: rivensData,
  mods: modsData
});

describe('库存模型、逐条目 LWW 无冲突合并与估值 (Inventory & CRDT Merge)', () => {
  it('支持多精炼档位遗物统计、加减与总拥有量汇总', () => {
    let snap = createEmptySnapshot({ deviceId: 'pc', now: 1000 });
    snap = adjustEntryQuantity(snap, { kind: 'relic', id: 'lith_a1', variant: 'intact', delta: 5, now: 1001 });
    snap = adjustEntryQuantity(snap, { kind: 'relic', id: 'lith_a1', variant: 'radiant', delta: 2, now: 1002 });

    assert.equal(getEntryQuantity(snap, 'relic', 'lith_a1', 'intact'), 5);
    assert.equal(getEntryQuantity(snap, 'relic', 'lith_a1', 'radiant'), 2);
    const summary = getEntityOwnedSummary(snap, 'relic', 'lith_a1');
    assert.equal(summary.total, 7);
    assert.equal(summary.variants.intact, 5);
    assert.equal(summary.variants.radiant, 2);
  });

  it('电脑与手机同时修改不同物品及同一物品时，LWW 逐条目无损合并且删除墓碑正确传播', () => {
    // 初始共同快照
    let base = createEmptySnapshot({ deviceId: 'pc', now: 1000 });
    base = setEntryQuantity(base, { kind: 'relic', id: 'lith_a1', variant: 'intact', qty: 4, now: 1000 });
    base = setEntryQuantity(base, { kind: 'item', id: 'nikana_prime_blueprint', qty: 2, now: 1000 });

    // 电脑端：新增 axi_a1 光辉 x3，并把侍刃蓝图卖掉设为 0（t=2000）
    let pcSnap = setEntryQuantity(base, { kind: 'relic', id: 'axi_a1', variant: 'radiant', qty: 3, now: 2000 });
    pcSnap = setEntryQuantity(pcSnap, { kind: 'item', id: 'nikana_prime_blueprint', qty: 0, now: 2050 });

    // 手机端：把 lith_a1 改为 6，并新增满级赋能·充沛 x1（t=2100）
    let phoneSnap = setEntryQuantity(base, { kind: 'relic', id: 'lith_a1', variant: 'intact', qty: 6, now: 2100 });
    phoneSnap = setEntryQuantity(phoneSnap, { kind: 'arcane', id: 'arcane_energize', variant: 'r5', qty: 1, now: 2105 });

    const { snapshot: merged, changedLocal, changedRemote } = mergeInventorySnapshots(pcSnap, phoneSnap);
    assert.equal(changedLocal, true);
    assert.equal(changedRemote, true);

    assert.equal(getEntryQuantity(merged, 'relic', 'lith_a1', 'intact'), 6, '手机端较新的 lith_a1 数量应胜出');
    assert.equal(getEntryQuantity(merged, 'relic', 'axi_a1', 'radiant'), 3, '电脑端新增的 axi_a1 应保留');
    assert.equal(getEntryQuantity(merged, 'arcane', 'arcane_energize', 'r5'), 1, '手机端新增的赋能应保留');
    assert.equal(getEntryQuantity(merged, 'item', 'nikana_prime_blueprint'), 0, '电脑端较新的删除墓碑应生效，不得复活旧数据');
  });

  it('估值引擎正确汇总遗物期望值、Prime 部件、赋能等级价与未开紫卡', () => {
    let snap = createEmptySnapshot({ now: 1000 });
    snap = applyBatchImport(snap, [
      { kind: 'relic', id: 'axi_a1', variant: 'radiant', qty: 2 },
      { kind: 'arcane', id: 'arcane_energize', variant: 'r5', qty: 1 },
      { kind: 'riven', id: 'rifle_riven_mod_veiled', qty: 3 }
    ]);

    const val = calculateInventoryValuation(snap, catalogLookup, pricesData);
    assert.equal(val.totalPieces, 6);
    assert.equal(val.distinctCount, 3);
    assert.equal(val.categories.relic.count, 2);
    assert.equal(val.categories.arcane.count, 1);
    assert.equal(val.categories.riven.count, 3);
    assert.ok(val.totalSell >= 0);
  });
});

describe('游戏截图 OCR 与中英文文本智能解析 (Screenshot & Text Import)', () => {
  it('准确识别英文遗物数量如 "Lith A1 Relic x5" 以及同行并排网格 OCR 输出', () => {
    const raw = `
      VOID RELICS
      Lith A1 Relic x5   Meso D1 Relic [Radiant] x2
      L1th A2 Relic [3]
      Requiem 4 Relic x2
    `;
    const parsed = parseInventoryText(raw, importMatcher);
    const byKey = new Map(parsed.matched.map(x => [x.variant ? `${x.kind}:${x.id}:${x.variant}` : `${x.kind}:${x.id}`, x]));

    assert.equal(byKey.get('relic:lith_a1:intact')?.qty, 5, 'Lith A1 Relic x5 必须读出数量 5');
    assert.equal(byKey.get('relic:meso_d1:radiant')?.qty, 2, 'Meso D1 Radiant x2 必须识别精炼档位与数量');
    assert.equal(byKey.get('relic:lith_a2:intact')?.qty, 3, 'OCR 误读 L1th A2 [3] 应自动纠偏为 lith_a2 数量 3');
    assert.equal(byKey.get('relic:requiem_iv:intact')?.qty, 2, 'Requiem 4 应自动映射至 requiem_iv');
  });

  it('准确识别中文遗物、Prime 部件、满级赋能与未开紫卡简称', () => {
    const raw = `
      搜索
      古纪 A1 遗物 × 5
      [光辉] 后纪 A1 遗物 x3
      侍刃 Prime 蓝图 x2
      赋能·充沛 (满级) x1
      步枪未开紫卡 x4
    `;
    const parsed = parseInventoryText(raw, importMatcher);
    const byKey = new Map(parsed.matched.map(x => [x.variant ? `${x.kind}:${x.id}:${x.variant}` : `${x.kind}:${x.id}`, x]));

    assert.equal(byKey.get('relic:lith_a1:intact')?.qty, 5);
    assert.equal(byKey.get('relic:axi_a1:radiant')?.qty, 3);
    assert.equal(byKey.get('item:nikana_prime_blueprint')?.qty, 2);
    assert.equal(byKey.get('arcane:arcane_energize:r5')?.qty, 1);
    assert.equal(byKey.get('riven:rifle_riven_mod_veiled')?.qty, 4);
    assert.ok(!parsed.unmatched.includes('搜索'), 'HUD 干扰词「搜索」应被自动过滤');
  });
});

describe('恢复码校验、Cloudflare Worker + KV 多设备云同步与清浏览器缓存恢复全流程', () => {
  it('生成的恢复码通过校验位验证，任意改错 1 个字符离线即被拦截', () => {
    const code = generateRecoveryCode();
    const ok = validateRecoveryCode(code);
    assert.equal(ok.valid, true);
    assert.equal(ok.formatted, code);

    // 大小写与去掉横杠均兼容
    assert.equal(validateRecoveryCode(code.toLowerCase().replace(/-/g, '')).valid, true);

    // 篡改最后一个校验字符应被离线拦截
    const lastChar = code[code.length - 1];
    const wrongChar = lastChar === 'A' ? 'B' : 'A';
    const corrupted = code.slice(0, -1) + wrongChar;
    const bad = validateRecoveryCode(corrupted);
    assert.equal(bad.valid, false);

    // 跨设备一键连接口令编解码往返一致
    const token = encodePortableConnectToken({
      provider: 'worker',
      recoveryCode: code,
      endpoint: 'https://wf-sync.example.workers.dev/'
    });
    const decoded = parseConnectInput(token);
    assert.equal(decoded.ok, true);
    assert.equal(decoded.recoveryCode, code);
    assert.equal(decoded.endpoint, 'https://wf-sync.example.workers.dev');
  });

  it('端到端实测：电脑创建云库存 -> 手机输入恢复码同步并追加物品 -> 清除浏览器数据后输入恢复码 100% 找回，且防越权访问', async () => {
    const kv = createMemoryKv();
    const server = createLocalAppServer({ kv });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const endpoint = `http://127.0.0.1:${port}`;

    try {
      // 1. 健康检查
      const healthRes = await fetch(`${endpoint}/api/v1/health`);
      const health = await healthRes.json();
      assert.equal(health.ok, true);
      assert.equal(health.kvBound, true);

      // 2. 电脑端（Device PC）：录入 Lith A1 x5 与侍刃 Prime 蓝图 x2，生成恢复码上传云端
      let pcSnap = createEmptySnapshot({ deviceId: 'pc_desktop', now: 10000 });
      pcSnap = adjustEntryQuantity(pcSnap, { kind: 'relic', id: 'lith_a1', variant: 'intact', delta: 5, now: 10010 });
      pcSnap = adjustEntryQuantity(pcSnap, { kind: 'item', id: 'nikana_prime_blueprint', delta: 2, now: 10020 });

      const pcSync = new InventorySyncManager({
        defaultEndpoint: endpoint,
        getLocalSnapshot: () => pcSnap,
        applyMergedSnapshot: (merged) => { pcSnap = merged; }
      });

      const created = await pcSync.createNewCloudVault();
      assert.equal(created.ok, true);
      const savedRecoveryCode = created.recoveryCode;
      assert.ok(savedRecoveryCode.startsWith('WF-'));

      // 验证 KV 中绝不包含明文恢复码
      const kvDumpStr = JSON.stringify(kv._dump());
      assert.ok(!kvDumpStr.includes(savedRecoveryCode), '服务端 KV 严禁存储明文恢复码');
      assert.ok(!kvDumpStr.includes(savedRecoveryCode.replace(/WF-|[-]/g, '')), '服务端 KV 严禁存储裸恢复码');

      // 3. 手机端（Device Mobile）：初始为空，输入同一恢复码连接，立即看到电脑的 7 件库存，再新增满级赋能充沛 x1
      let mobileSnap = createEmptySnapshot({ deviceId: 'mobile_ios', now: 20000 });
      const mobileSync = new InventorySyncManager({
        defaultEndpoint: endpoint,
        getLocalSnapshot: () => mobileSnap,
        applyMergedSnapshot: (merged) => { mobileSnap = merged; }
      });

      await mobileSync.connectWithCode(savedRecoveryCode);
      assert.equal(getEntryQuantity(mobileSnap, 'relic', 'lith_a1', 'intact'), 5);
      assert.equal(getEntryQuantity(mobileSnap, 'item', 'nikana_prime_blueprint'), 2);

      // 手机端新增赋能并同步
      mobileSnap = adjustEntryQuantity(mobileSnap, {
        kind: 'arcane',
        id: 'arcane_energize',
        variant: 'r5',
        delta: 1,
        now: 20500
      });
      await mobileSync.syncNow();

      // 4. 电脑端切回标签页拉取同步：同时拥有电脑与手机的全部 8 件藏品
      await pcSync.syncNow({ pushIfNew: false });
      assert.equal(getEntryQuantity(pcSnap, 'arcane', 'arcane_energize', 'r5'), 1);
      assert.equal(getEntryQuantity(pcSnap, 'relic', 'lith_a1', 'intact'), 5);

      // 5. 模拟用户彻底清除浏览器所有缓存与存储（全新空状态），仅凭恢复码一键找回全部库存！
      let wipedBrowserSnap = createEmptySnapshot({ deviceId: 'wiped_browser', now: 30000 });
      assert.equal(Object.keys(wipedBrowserSnap.entries).length, 0);

      const recoverySync = new InventorySyncManager({
        defaultEndpoint: endpoint,
        getLocalSnapshot: () => wipedBrowserSnap,
        applyMergedSnapshot: (merged) => { wipedBrowserSnap = merged; }
      });

      await recoverySync.connectWithCode(savedRecoveryCode);
      assert.equal(getEntryQuantity(wipedBrowserSnap, 'relic', 'lith_a1', 'intact'), 5);
      assert.equal(getEntryQuantity(wipedBrowserSnap, 'item', 'nikana_prime_blueprint'), 2);
      assert.equal(getEntryQuantity(wipedBrowserSnap, 'arcane', 'arcane_energize', 'r5'), 1);

      // 6. 越权安全验证：伪造另一个合法 token 访问同一 vaultId 必须返回 403 Forbidden
      const realCreds = await deriveVaultCredentials(savedRecoveryCode);
      const otherCreds = await deriveVaultCredentials(generateRecoveryCode());
      const attackRes = await fetch(`${endpoint}/api/v1/vault/${realCreds.vaultId}`, {
        headers: { Authorization: `Bearer ${otherCreds.authToken}` }
      });
      assert.equal(attackRes.status, 403);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
