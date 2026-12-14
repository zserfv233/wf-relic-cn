import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { updateResurgenceData } from '../scripts/fetch-resurgence.mjs';
import { buildDetails } from '../scripts/build-details.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('P2 & P3 业务数据、界面排序与自动化构建回归测试', () => {
  it('P2-04: fetch-resurgence 在 HTTP 503 / 超时 / 坏 JSON 时必须保留最后成功货单与时间，合法空表仅清对应来源', async () => {
    const tmpDir = makeTempDir('wf-resurgence-');
    try {
      const seed = {
        updatedAt: '2026-12-10T00:00:00.000Z',
        varziaExpiry: '2026-12-20T00:00:00.000Z',
        baroActive: true,
        sources: {
          varzia: { updatedAt: '2026-12-10T00:00:00.000Z', expiry: '2026-12-20T00:00:00.000Z', status: 'ok' },
          baro: { updatedAt: '2026-12-10T00:00:00.000Z', expiry: '2026-12-12T00:00:00.000Z', active: true, status: 'ok' }
        },
        relics: {
          neo_h5: { label: '瓦奇娅重生可换', source: 'varzia', costText: '1 阿耶精华' },
          axi_a2: { label: '虚空商人在售', source: 'baro', costText: '50 杜卡德金币' }
        }
      };
      fs.writeFileSync(path.join(tmpDir, 'resurgence.json'), JSON.stringify(seed, null, 2));
      fs.writeFileSync(path.join(tmpDir, 'relic-projections.json'), JSON.stringify({}));

      // 1) 双方均返回 HTTP 503：必须保留原有 2 条遗物且不刷新 updatedAt
      const fetch503 = async () => ({ ok: false, status: 503, async text() { return 'Service Unavailable'; } });
      await updateResurgenceData({ refreshProjections: false, dataDir: tmpDir, fetchImpl: fetch503, now: new Date('2026-12-15T00:00:00.000Z') });
      const after503 = JSON.parse(fs.readFileSync(path.join(tmpDir, 'resurgence.json'), 'utf8'));
      assert.strictEqual(Object.keys(after503.relics).length, 2, '503 不得清空原有货单');
      assert.strictEqual(after503.updatedAt, '2026-12-10T00:00:00.000Z', '全失败时不得刷新顶层 updatedAt');
      assert.strictEqual(after503.sources?.varzia?.status, 'error');
      assert.strictEqual(after503.sources?.baro?.status, 'error');

      // 2) 瓦奇娅超时/坏 JSON，奸商合法返回 active: false（合法空表）：
      //    瓦奇娅原有 neo_h5 必须保留，奸商 axi_a2 应被合法清空！
      const fetchPartial = async (url) => {
        if (String(url).includes('vaultTrader')) {
          return { ok: true, status: 200, async text() { return '{bad json'; } };
        }
        return {
          ok: true,
          status: 200,
          async text() { return JSON.stringify({ active: false, inventory: [], expiry: '2026-12-26T14:00:00.000Z' }); }
        };
      };
      await updateResurgenceData({ refreshProjections: false, dataDir: tmpDir, fetchImpl: fetchPartial, now: new Date('2026-12-15T01:00:00.000Z') });
      const afterPartial = JSON.parse(fs.readFileSync(path.join(tmpDir, 'resurgence.json'), 'utf8'));
      assert.ok(afterPartial.relics.neo_h5, '瓦奇娅坏 JSON 时必须保留原有瓦奇娅遗物');
      assert.strictEqual(afterPartial.relics.axi_a2, undefined, '奸商合法 active=false 时应只清空奸商遗物');
      assert.strictEqual(afterPartial.sources?.varzia?.status, 'error');
      assert.strictEqual(afterPartial.sources?.baro?.status, 'ok');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('P2-05 & P3-03: 分来源商店状态机防相互覆盖、防过期无提示显示、防旧响应覆盖新响应', async () => {
    const mod = await import('../js/lib/vendor-store.js');
    const now = Date.UTC(2026, 11, 15, 12, 0, 0);
    const futureIso = new Date(now + 3600_000).toISOString();
    const pastIso = new Date(now - 3600_000).toISOString();

    const store = mod.createVendorStoreState();
    mod.applyCachedResurgence(store, {
      updatedAt: new Date(now - 60_000).toISOString(),
      varziaExpiry: futureIso,
      baroActive: false,
      relics: {
        neo_h5: { label: '瓦奇娅重生可换', source: 'varzia', costText: '1 阿耶精华' }
      }
    }, { now });

    // 1) 实时瓦奇娅失败，奸商成功非空 -> 瓦奇娅缓存不得被清空，奸商正常加入
    mod.applyLiveSourceResult(store, 'varzia', { ok: false, reason: 'http_503' }, {}, { now, seq: 1 });
    mod.applyLiveSourceResult(store, 'baro', {
      ok: true,
      data: { active: true, expiry: futureIso, inventory: [{ item: 'Axi A2 Relic', ducats: 50 }] }
    }, {}, { now, seq: 1 });

    let activeMap = mod.getActiveVendorRelicsMap(store, { now });
    assert.ok(activeMap.has('neo_h5'), '瓦奇娅失败时不得清空已有瓦奇娅缓存');
    assert.ok(activeMap.has('axi_a2'), '奸商成功结果应合并显示');

    // 2) 旧请求 (seq=0) 晚于新请求 (seq=1) 返回，不得覆盖 seq=1 的状态
    mod.applyLiveSourceResult(store, 'baro', {
      ok: true,
      data: { active: false, expiry: futureIso, inventory: [] }
    }, {}, { now: now + 1000, seq: 0 });
    activeMap = mod.getActiveVendorRelicsMap(store, { now: now + 1000 });
    assert.ok(activeMap.has('axi_a2'), '旧响应不得覆盖新响应');

    // 3) 双方成功返回空 -> 合法清空，不得沿用旧货单
    mod.applyLiveSourceResult(store, 'varzia', { ok: true, data: { expiry: futureIso, inventory: [] } }, {}, { now: now + 2000, seq: 2 });
    mod.applyLiveSourceResult(store, 'baro', { ok: true, data: { active: false, expiry: futureIso, inventory: [] } }, {}, { now: now + 2000, seq: 2 });
    activeMap = mod.getActiveVendorRelicsMap(store, { now: now + 2000 });
    assert.strictEqual(activeMap.size, 0, '双方成功返回空表时必须清空在售映射');

    // 4) 已过期数据不得无提示显示为在售
    const expiredStore = mod.createVendorStoreState();
    mod.applyCachedResurgence(expiredStore, {
      updatedAt: pastIso,
      varziaExpiry: pastIso,
      relics: { neo_h5: { label: '瓦奇娅重生可换', source: 'varzia', costText: '1 阿耶精华' } }
    }, { now });
    assert.strictEqual(mod.getActiveVendorRelicsMap(expiredStore, { now }).has('neo_h5'), false, '已过期重生遗物不得显示为当前在售');
  });

  it('P2-06: 物品详情遗物排序应按 持有 -> 可兑换 -> 可刷 -> 特殊来源 -> 已入库，且 Burston Prime Receiver 中 neo_h5 排在 axi_a11 前', async () => {
    const mod = await import('../js/lib/vendor-store.js');
    const relicsJson = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'data/relics.json'), 'utf8'));
    const burstonRec = relicsJson.items['burston_prime_receiver'];
    assert.ok(burstonRec && Array.isArray(burstonRec.relics));

    const vendorMap = new Map([
      ['neo_h5', { label: '瓦奇娅重生可换', source: 'varzia', costText: '1 阿耶精华' }]
    ]);
    const emptySnap = { entries: {} };
    const sorted = mod.sortItemRelics(burstonRec.relics, {
      inventorySnapshot: emptySnap,
      liveVendorRelics: vendorMap,
      sortMode: 'recommended'
    });

    const idxNeoH5 = sorted.findIndex(r => r.relicId === 'neo_h5');
    const idxAxiA11 = sorted.findIndex(r => r.relicId === 'axi_a11');
    assert.ok(idxNeoH5 >= 0 && idxAxiA11 >= 0);
    assert.strictEqual(idxNeoH5, 0, '未持有任何遗物时，可兑换的 neo_h5 应排在最前面');
    assert.ok(idxNeoH5 < idxAxiA11, '可兑换的 neo_h5 必须排在已入库的 axi_a11 之前');

    // 若玩家持有 axi_a11，则持有的应排最前，紧接着可兑换 neo_h5
    const ownedSnap = {
      entries: {
        'relic:axi_a11:intact': { key: 'relic:axi_a11:intact', kind: 'relic', id: 'axi_a11', variant: 'intact', qty: 2, deleted: false, updatedAt: 1000 }
      }
    };
    const sortedOwned = mod.sortItemRelics(burstonRec.relics, {
      inventorySnapshot: ownedSnap,
      liveVendorRelics: vendorMap,
      sortMode: 'recommended'
    });
    assert.strictEqual(sortedOwned[0].relicId, 'axi_a11', '用户已持有的遗物应排第 1');
    assert.strictEqual(sortedOwned[1].relicId, 'neo_h5', '可兑换遗物应紧随其后排第 2');
  });

  it('P2-08 & P2-09: build-details 必须更新同长度 MOD 等级/描述、保留人工覆盖，并分来源输出健康覆盖率报告', async () => {
    const tmpData = makeTempDir('wf-details-data-');
    const tmpRaw = makeTempDir('wf-details-raw-');
    try {
      // 准备最小数据夹具
      fs.writeFileSync(path.join(tmpData, 'relics.json'), JSON.stringify({ relics: [], items: {} }));
      fs.writeFileSync(path.join(tmpData, 'arcanes.json'), JSON.stringify([]));
      fs.writeFileSync(path.join(tmpData, 'rivens.json'), JSON.stringify([]));
      fs.writeFileSync(path.join(tmpData, 'mods.json'), JSON.stringify([
        { slug: 'vitality', name: 'Vitality' },
        { slug: 'custom_mod', name: 'Custom Mod' }
      ]));

      // 旧基线 details.json：6 级 MOD，旧数值 +20%..+120%
      fs.writeFileSync(path.join(tmpData, 'details.json'), JSON.stringify({
        vitality: {
          levels: ['+20% 生命值', '+40% 生命值', '+60% 生命值', '+80% 生命值', '+100% 生命值', '+120% 生命值'],
          description: '旧描述',
          compat: '旧类型',
          art: 'old.png'
        },
        custom_mod: {
          description: '人工精校描述'
        }
      }));

      // 人工覆盖文件（需独立保留）
      const overridesPath = path.join(tmpData, 'details-overrides.json');
      fs.writeFileSync(overridesPath, JSON.stringify({
        custom_mod: { description: '人工精校描述' }
      }));

      // 新上游 WFCD Mods.json：同样 6 级，但数值改为 +25%..+150%，描述/插图也更新
      fs.writeFileSync(path.join(tmpRaw, 'Mods.json'), JSON.stringify([
        {
          name: 'Vitality',
          uniqueName: '/Lotus/Upgrades/Mods/Warframe/AvatarHealthMaxMod',
          compatName: 'WARFRAME',
          imageName: 'vitality-new.png',
          description: 'New EN desc',
          levelStats: [
            { stats: ['+25% Health'] }, { stats: ['+50% Health'] }, { stats: ['+75% Health'] },
            { stats: ['+100% Health'] }, { stats: ['+125% Health'] }, { stats: ['+150% Health'] }
          ]
        },
        {
          name: 'Custom Mod',
          uniqueName: '/Lotus/CustomMod',
          description: 'Upstream raw desc'
        }
      ]));
      fs.writeFileSync(path.join(tmpRaw, 'zh.json'), JSON.stringify({
        '/Lotus/Upgrades/Mods/Warframe/AvatarHealthMaxMod': {
          description: '新中文描述',
          levelStats: [
            { stats: ['+25% 生命值'] }, { stats: ['+50% 生命值'] }, { stats: ['+75% 生命值'] },
            { stats: ['+100% 生命值'] }, { stats: ['+125% 生命值'] }, { stats: ['+150% 生命值'] }
          ]
        }
      }));

      const res = await buildDetails({ rawDir: tmpRaw, dataDir: tmpData, overridesPath, download: false });
      const out = JSON.parse(fs.readFileSync(path.join(tmpData, 'details.json'), 'utf8'));

      // P2-08：同长度 6 级 MOD 更新必须生效
      assert.strictEqual(out.vitality.levels[5], '+150% 生命值', '同长度 MOD 等级变动必须更新');
      assert.strictEqual(out.vitality.description, '新中文描述', '描述应随上游更新');
      assert.strictEqual(out.vitality.compat, '战甲', '兼容类型应随上游更新');
      assert.strictEqual(out.vitality.art, 'vitality-new.png', '插图应随上游更新');
      // 人工覆盖必须保留
      assert.strictEqual(out.custom_mod.description, '人工精校描述', '人工覆盖翻译必须独立保留');

      // P2-09：分来源报告与覆盖率指标必须存在，且缺失分类（如 Arcanes.json）必须明确标出
      assert.ok(res.sourceReport && typeof res.sourceReport === 'object', '必须输出分来源 sourceReport');
      assert.strictEqual(res.sourceReport['Mods.json']?.status, 'ok');
      assert.strictEqual(res.sourceReport['Arcanes.json']?.status, 'missing', '缺失的 WFCD 分类必须显式标记而非静默跳过');
      assert.ok(res.coverage && typeof res.coverage.withLevels === 'number' && typeof res.coverage.withZhDesc === 'number');

      // 重复构建幂等
      const beforeSecond = fs.readFileSync(path.join(tmpData, 'details.json'), 'utf8');
      await buildDetails({ rawDir: tmpRaw, dataDir: tmpData, overridesPath, download: false });
      const afterSecond = fs.readFileSync(path.join(tmpData, 'details.json'), 'utf8');
      assert.strictEqual(afterSecond, beforeSecond, '重复构建必须幂等');
    } finally {
      fs.rmSync(tmpData, { recursive: true, force: true });
      fs.rmSync(tmpRaw, { recursive: true, force: true });
    }
  });

  it('P3-02: Pages 构建脚本使用检出提交号注入版本、断言命中、排除个人文件并通过 JS 语法校验', async () => {
    const mod = await import('../scripts/assemble-pages.mjs');
    const tmpOut = makeTempDir('wf-pages-site-');
    try {
      const report = mod.assemblePagesSite({ rootDir: ROOT_DIR, outDir: tmpOut, versionTag: 'deadbeef' });
      assert.ok(report.htmlReplacements >= 2, 'index.html 必须命中 CSS 与 JS 版本注入');
      assert.ok(report.jsImportReplacements >= 15, 'JS 模块导入必须命中版本注入');
      assert.ok(report.checkedJsFiles >= 10, '必须对产出目录内所有 JS 执行语法检查');
      assert.strictEqual(fs.existsSync(path.join(tmpOut, 'data/owner-inventory.json')), false, '发布产物绝不得包含 owner-inventory.json');

      const builtHtml = fs.readFileSync(path.join(tmpOut, 'index.html'), 'utf8');
      assert.ok(builtHtml.includes('./css/style.css?v=deadbeef'));
      assert.ok(builtHtml.includes('./js/app.js?v=deadbeef'));

      // 注入漏匹配时必须主动抛错阻断发布
      assert.throws(() => mod.stampHtmlEntry('<html><body>no assets</body></html>', 'deadbeef'), /版本注入缺失/);

      // 动态 import('./foo.js') 与不同引号格式也必须命中版本注入
      const dynRes = mod.stampJsModuleImports("import x from './a.js';\nconst m = await import(\"./lib/b.js\");", 'deadbeef');
      assert.strictEqual(dynRes.replacements, 2);
      assert.ok(dynRes.code.includes("./a.js?v=deadbeef"));
      assert.ok(dynRes.code.includes("./lib/b.js?v=deadbeef"));
    } finally {
      fs.rmSync(tmpOut, { recursive: true, force: true });
    }
  });

  it('P3-01: 数据自动更新工作流区分 rebase 冲突与网络重试，遇冲突必须 git rebase --abort 并明确失败', () => {
    for (const wf of ['update-data.yml', 'update-prices.yml', 'update-valence.yml']) {
      const text = fs.readFileSync(path.join(ROOT_DIR, '.github/workflows', wf), 'utf8');
      assert.ok(text.includes('group: data-update'), `${wf} 必须保留 data-update 并发组`);
      assert.ok(!text.includes('--force'), `${wf} 禁止强推`);
      assert.ok(text.includes('git rebase --abort'), `${wf} 遇 rebase 冲突必须执行 git rebase --abort 并退出`);
      assert.ok(!text.includes('git pull --rebase origin main && git push && exit 0'), `${wf} 不得在冲突状态下盲目重试 pull --rebase`);
    }
  });
});
