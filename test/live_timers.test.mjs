import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DAY_MS,
  HOUR_MS,
  MINUTE_MS,
  resolveWorldCycleMeta,
  parseRowDeadline,
  computeDialState,
  formatCountdown,
  parseValenceRow,
  parseFissureRow,
  parseInvasionRow,
  resolveBaroState,
  localizeWorldNode,
  localizeMissionType,
  localizeRewardText
} from '../js/lib/live-timers.js';
import { getExtraPrimeItems, buildPrimeSetsCatalog, computePrimePlanSummary, convertLegacyChatgptBackup, DOUBLE_PARTS } from '../js/lib/prime-planner.js';
import { createEmptySnapshot, setEntryQuantity } from '../js/lib/inventory.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

describe('今日情报转盘进度条与 UI 融合验证 (Live Timers & Merged Rivens)', () => {
  it('resolveWorldCycleMeta 准确返回六大开放区域周期时长与下一阶段', () => {
    const cetusDay = resolveWorldCycleMeta('希图斯（平原）', '白昼');
    assert.strictEqual(cetusDay.durationMs, 100 * MINUTE_MS);
    assert.strictEqual(cetusDay.nextLabel, '夜晚');

    const cetusNight = resolveWorldCycleMeta('希图斯（平原）', '夜晚');
    assert.strictEqual(cetusNight.durationMs, 50 * MINUTE_MS);
    assert.strictEqual(cetusNight.nextLabel, '白昼');

    const vallisWarm = resolveWorldCycleMeta('奥布山谷', '温暖');
    assert.strictEqual(vallisWarm.durationMs, 400_000);
    assert.strictEqual(vallisWarm.nextLabel, '寒冷');

    const duviriFear = resolveWorldCycleMeta('双衍王境', '恐惧');
    assert.strictEqual(duviriFear.durationMs, 2 * HOUR_MS);
    assert.strictEqual(duviriFear.nextLabel, '喜悦');

    const zariman = resolveWorldCycleMeta('扎里曼', 'Grineer');
    assert.strictEqual(zariman.durationMs, 150 * MINUTE_MS);
    assert.strictEqual(zariman.nextLabel, 'Corpus');
  });

  it('computeDialState 正确计算“还有多久走(leave)”与“还有多久来(arrive)”进度占比', () => {
    const now = Date.UTC(2026, 11, 14, 0, 0, 0);
    // 还有多久走：2 小时周期剩 30 分钟 -> 25% 剩余
    const leave = computeDialState({
      targetMs: now + 30 * MINUTE_MS,
      durationMs: 2 * HOUR_MS,
      mode: 'leave',
      nowMs: now
    });
    assert.strictEqual(leave.expired, false);
    assert.strictEqual(leave.percent, 25);
    assert.strictEqual(leave.urgent, false);

    // 紧急预警：仅剩 3 分钟 -> urgent === true
    const urgentLeave = computeDialState({
      targetMs: now + 3 * MINUTE_MS,
      durationMs: 2 * HOUR_MS,
      mode: 'leave',
      nowMs: now
    });
    assert.strictEqual(urgentLeave.urgent, true);

    // 还有多久来：12 天航程还剩 3 天 -> 已推进 75%
    const arrive = computeDialState({
      targetMs: now + 3 * DAY_MS,
      durationMs: 12 * DAY_MS,
      mode: 'arrive',
      nowMs: now
    });
    assert.strictEqual(arrive.expired, false);
    assert.strictEqual(arrive.percent, 75);
  });

  it('resolveBaroState 准确区分虚空商人未到站（抵达转盘）与已到站（离站转盘）', () => {
    const arriving = resolveBaroState({
      title: '虚空商人 · Baro Ki’Teer',
      rows: ['Kronia 中继站 · 抵达 12/25 22:00（北京时间）', '商人尚未到站，本次货单待公布'],
      expires: '2026-12-25T14:00:00.000Z'
    });
    assert.strictEqual(arriving.isArriving, true);
    assert.strictEqual(arriving.mode, 'arrive');
    assert.strictEqual(arriving.durationMs, 12 * DAY_MS);
    assert.strictEqual(arriving.relay, 'Kronia 中继站');

    const here = resolveBaroState({
      title: '虚空商人 · Baro Ki’Teer',
      rows: ['Orcus 中继站 · 离开 12/27 22:00（北京时间）', '川流不息 Prime · 350 杜卡德金币 / 110,000 现金'],
      expires: '2026-12-27T14:00:00.000Z'
    });
    assert.strictEqual(here.isArriving, false);
    assert.strictEqual(here.mode, 'leave');
    assert.strictEqual(here.durationMs, 48 * HOUR_MS);
    assert.strictEqual(here.goods.length, 1);
  });

  it('parseRowDeadline 与 parseFissureRow 正确解析北京时间截止与裂缝模式', () => {
    const nowMs = Date.UTC(2026, 11, 13, 23, 55, 0); // 2026-12-14 07:55 BJT
    const dl = parseRowDeadline('前纪 · 钢铁之路 · 谷神星 · Casta · 防御 · 截止 12/14 07:58（北京时间）', nowMs);
    assert.ok(dl);
    assert.strictEqual(dl.timestampMs, Date.UTC(2026, 11, 13, 23, 58, 0));

    const fiss = parseFissureRow('前纪 · 钢铁之路 · 谷神星 · Casta · 防御 · 截止 12/14 07:58（北京时间）', nowMs);
    assert.strictEqual(fiss.era, '前纪');
    assert.strictEqual(fiss.isSteelPath, true);
    assert.strictEqual(fiss.isVoidStorm, false);
    assert.strictEqual(fiss.location, '谷神星 · Casta');
    assert.strictEqual(fiss.mission, '防御');
  });

  it('parseValenceRow 与 parseInvasionRow 正确解析效价与阵营对抗', () => {
    const val = parseValenceRow('终幕·孢丝感染枪 · 毒素 55.6%');
    assert.strictEqual(val.weapon, '终幕·孢丝感染枪');
    assert.strictEqual(val.element, '毒素');
    assert.strictEqual(val.elementKey, 'toxin');
    assert.strictEqual(val.isHighRoll, true);

    const inv = parseInvasionRow('冥王星 · Cerberus ｜ Grineer：斯特朗·亡魂 枪机 ｜ Corpus：狙击特昂·破坏者 枪管');
    assert.strictEqual(inv.location, '冥王星 · Cerberus');
    assert.strictEqual(inv.left.cls, 'faction-grineer');
    assert.strictEqual(inv.right.cls, 'faction-corpus');
  });

  it('formatCountdown 正确输出天/时/分/秒格式', () => {
    assert.strictEqual(formatCountdown(90_000), '01:30');
    assert.strictEqual(formatCountdown(2 * HOUR_MS + 5 * MINUTE_MS + 9_000), '2:05:09');
    assert.strictEqual(formatCountdown(3 * DAY_MS + 4 * HOUR_MS, { compact: true }), '3天4时');
  });

  it('index.html 已将未开紫卡融合到 Mod 视图，并将今日情报整合为同页主站视图', () => {
    const indexHtml = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');
    const liveHtml = fs.readFileSync(path.join(ROOT_DIR, 'live.html'), 'utf8');

    assert.ok(!indexHtml.includes('data-view="rivens"'), '主导航不应再保留独立的未开紫卡整页标签');
    assert.ok(indexHtml.includes('data-mrarity="riven"'), 'Mod 视图内必须包含未开紫卡子筛选标签');
    assert.ok(indexHtml.includes('id="riven-merged-strip"'), 'Mod 视图必须包含融合紫卡实时行情区');
    assert.ok(indexHtml.includes('data-view="live"'), 'index.html 顶部导航必须包含今日情报同页切换标签');
    assert.ok(indexHtml.includes('id="live-panel"') && indexHtml.includes('id="world-cycles"') && indexHtml.includes('id="world-baro"'), 'index.html 必须内嵌今日情报实时转盘视图');
    assert.ok(liveHtml.includes('./index.html#view=live'), '旧链接 live.html 必须自动跳转回统一主站 #view=live');
    for (const key of ['query-toolbar', 'inv-kpi', 'inv-prime-plan', 'inv-sync', 'inv-import', 'inv-list', 'live-cycles', 'live-baro', 'live-valence', 'live-fissures', 'live-alerts', 'live-invasions', 'site-footer']) {
      assert.ok(indexHtml.includes(`data-collapse-key="${key}"`), `模块 ${key} 必须支持独立折叠`);
    }
  });

  it('公开英文 Worldstate 中文化函数正确翻译星球、任务类型与常见奖励', () => {
    assert.strictEqual(localizeWorldNode('Rotuma (Kuva Fortress)'), '赤毒要塞 · Rotuma');
    assert.strictEqual(localizeMissionType('Mobile Defense'), '移动防御');
    assert.strictEqual(localizeMissionType('Void Cascade'), '虚空覆涌');
    assert.strictEqual(localizeRewardText('Orokin Catalyst Blueprint + 10,000cr'), 'Orokin 催化剂蓝图、10,000 现金');
  });

  it('Prime 收集计划能够聚合全量 Prime 套装并准确联动库存计算缺件与推荐遗物', () => {
    const relicsJson = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'data/relics.json'), 'utf8'));
    const sets = buildPrimeSetsCatalog(relicsJson.items);
    assert.ok(sets.length >= 100, `应聚合出至少 100 套 Prime 装备，实际为 ${sets.length}`);

    const nikana = sets.find(s => s.id === 'nikana_prime');
    assert.ok(nikana && nikana.parts.length >= 3, '侍刃 Prime 应包含至少 3 个部件');

    let snap = createEmptySnapshot();
    snap = setEntryQuantity(snap, { kind: 'item', id: nikana.parts[0].itemKey, variant: '', qty: 1 });

    const summary = computePrimePlanSummary({
      targetSetIds: ['nikana_prime'],
      setsCatalog: sets,
      inventorySnapshot: snap,
      prices: {}
    });
    assert.strictEqual(summary.targets.length, 1);
    assert.strictEqual(summary.targets[0].ownedCount, 1);
    assert.strictEqual(summary.missingParts.length, nikana.parts.length - 1);
    assert.ok(summary.recommendedRelics.length > 0, '缺件应自动推荐对应遗物');
    assert.strictEqual(summary.recommendedRelics[0].drops[0].setId, 'nikana_prime', '推荐遗物掉落项必须携带 setId 以支持搜索联动过滤');

    // 验证战刃 Prime 49 项双部件规则：3 个蓝图 + 1 个圆盘 + 1 个刀刃 -> 3/4 缺 1 件（多余蓝图不抵消缺刀刃）
    assert.strictEqual(DOUBLE_PARTS.size, 49, '应收录全部 49 项双部件配方');
    let glaiveSnap = createEmptySnapshot();
    glaiveSnap = setEntryQuantity(glaiveSnap, { kind: 'item', id: 'glaive_prime_blueprint', variant: '', qty: 3 });
    glaiveSnap = setEntryQuantity(glaiveSnap, { kind: 'item', id: 'glaive_prime_disc', variant: '', qty: 1 });
    glaiveSnap = setEntryQuantity(glaiveSnap, { kind: 'item', id: 'glaive_prime_blade', variant: '', qty: 1 });

    const glaiveRes = computePrimePlanSummary({
      targetSetIds: ['glaive_prime'],
      setsCatalog: sets,
      inventorySnapshot: glaiveSnap
    });
    assert.strictEqual(glaiveRes.targets[0].ownedCount, 3);
    assert.strictEqual(glaiveRes.targets[0].totalCount, 4);
    assert.strictEqual(glaiveRes.targets[0].missingPieces, 1);
    assert.strictEqual(glaiveRes.targets[0].nearComplete, true);

    // 验证标记“已制作”与“已获得段位”后均不再计入缺件
    const craftedRes = computePrimePlanSummary({
      targetSetIds: ['glaive_prime'],
      setsCatalog: sets,
      inventorySnapshot: glaiveSnap,
      craftedStates: { glaive_prime: 'crafted' }
    });
    assert.strictEqual(craftedRes.missingParts.length, 0);
    assert.strictEqual(craftedRes.targets[0].completed, true);

    const xpDoneRes = computePrimePlanSummary({
      targetSetIds: ['glaive_prime'],
      setsCatalog: sets,
      inventorySnapshot: glaiveSnap,
      craftedStates: { glaive_prime: 'xp_done' }
    });
    assert.strictEqual(xpDoneRes.missingParts.length, 0);
    assert.strictEqual(xpDoneRes.targets[0].completed, true);
    assert.strictEqual(xpDoneRes.targets[0].craftedStatus, 'xp_done');

    // 验证旧版 chatgpt.site 备份 JSON（wf-relic-cn-inventory）无损导入转换
    const legacyJson = {
      format: 'wf-relic-cn-inventory',
      version: 1,
      inventory: {
        targets: ['Glaive Prime', 'Nikana Prime'],
        parts: ['glaive_prime_blade', 'glaive_prime_disc'],
        relics: ['lith_a1'],
        counts: { glaive_prime_blade: 1, glaive_prime_disc: 1, lith_a1: 4 }
      }
    };
    const converted = convertLegacyChatgptBackup(legacyJson, createEmptySnapshot(), sets);
    assert.ok(converted);
    assert.deepStrictEqual(converted.targetIds, ['glaive_prime', 'nikana_prime']);
    assert.strictEqual(converted.snapshot.entries['item:glaive_prime_blade'].qty, 1);
    assert.strictEqual(converted.snapshot.entries['relic:lith_a1:intact'].qty, 4);
  });

  it('details.json 包含游戏原版插图、MOD卡面与中文描述，且主程序正确接入', () => {
    const detailsPath = path.join(ROOT_DIR, 'data/details.json');
    assert.ok(fs.existsSync(detailsPath), 'data/details.json 必须存在');
    const details = JSON.parse(fs.readFileSync(detailsPath, 'utf8'));
    assert.ok(Object.keys(details).length >= 2000, 'details.json 应收录至少 2000 条物品描述与插图');
    assert.ok(details.lith_a1?.art && details.lith_a1?.description, '遗物应包含插图与说明');
    assert.ok(details.nikana_prime_blueprint?.art && details.nikana_prime_blueprint?.description, 'Prime 装备应包含成品插图与中文说明');
    assert.ok(details.serration?.art && Array.isArray(details.serration?.levels) && details.serration.levels.length > 1, 'MOD 应包含卡面与各等级属性');
    assert.ok(details.arcane_energize?.art && Array.isArray(details.arcane_energize?.levels), '赋能应包含插图与等级效果');
    assert.ok(details.rifle_riven_mod_veiled?.thumb && details.rifle_riven_mod_veiled?.description, '未开紫卡应包含卡面与说明');

    const appJs = fs.readFileSync(path.join(ROOT_DIR, 'js/app.js'), 'utf8');
    assert.ok(appJs.includes('renderGameInfoHtml('), '详情弹窗应接入游戏原版插图与描述卡片');
    assert.ok(appJs.includes('getEquipmentArtworkHtml('), 'Prime 收集计划应接入每件装备单张成品插图');
    assert.ok(appJs.includes("xp_done: '已获得段位'"), 'Prime 收集计划应支持已获得段位状态');
  });

  it('遗物状态以 DE 官方为准并接入瓦奇娅/奸商核验，且全部定时更新工作流具备防撞车与插图自动构建', () => {
    const appJs = fs.readFileSync(path.join(ROOT_DIR, 'js/app.js'), 'utf8');
    assert.ok(!appJs.includes('>存疑<'), '卡片主状态不应被“存疑”掩盖，应直接显示 DE 官方可获取/已入库状态');
    assert.ok(appJs.includes('fetchLiveVendorRelics'), '应后台核验瓦奇娅/虚空商人实时在售遗物');
    assert.ok(appJs.includes('formatFreshnessNote'), '页脚应展示数据与价格鲜度提示');

    assert.ok(fs.existsSync(path.join(ROOT_DIR, 'scripts/build-details.mjs')), '应提供 details.json 自动增量更新脚本');
    for (const wf of ['update-data.yml', 'update-prices.yml', 'update-valence.yml']) {
      const yml = fs.readFileSync(path.join(ROOT_DIR, '.github/workflows', wf), 'utf8');
      assert.ok(yml.includes('git rebase origin/main') && yml.includes('git rebase --abort'), `${wf} 必须包含 rebase 防推送撞车与冲突中止保护`);
      assert.ok(yml.includes('group: data-update'), `${wf} 必须共用 data-update 并发锁避免并行撞车`);
    }
    const updateDataYml = fs.readFileSync(path.join(ROOT_DIR, '.github/workflows/update-data.yml'), 'utf8');
    assert.ok(updateDataYml.includes('scripts/build-details.mjs'), 'update-data.yml 应每日自动更新 details.json');
  });

  it('瓦奇娅 Prime 重生投影映射与可换状态正确联动 Prime 收集计划与“仅可获取”筛选', () => {
    const projPath = path.join(ROOT_DIR, 'data/relic-projections.json');
    const resPath = path.join(ROOT_DIR, 'data/resurgence.json');
    assert.ok(fs.existsSync(projPath), 'data/relic-projections.json 必须存在');
    assert.ok(fs.existsSync(resPath), 'data/resurgence.json 必须存在');

    const proj = JSON.parse(fs.readFileSync(projPath, 'utf8'));
    assert.ok(Object.keys(proj).length >= 700, '投影映射表应覆盖全部遗物');
    assert.strictEqual(proj.t3voidprojectionsevagothhydroidvaulta, 'neo_n25');

    const relicsJson = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'data/relics.json'), 'utf8'));
    const sets = buildPrimeSetsCatalog(relicsJson.items);
    let snap = createEmptySnapshot();
    snap = setEntryQuantity(snap, { kind: 'item', id: 'nautilus_prime_carapace', variant: '', qty: 1 });
    snap = setEntryQuantity(snap, { kind: 'item', id: 'nautilus_prime_cerebrum', variant: '', qty: 1 });
    snap = setEntryQuantity(snap, { kind: 'item', id: 'nautilus_prime_systems', variant: '', qty: 1 });

    const vendorMap = new Map([['neo_n25', { label: '瓦奇娅重生可换', source: 'varzia', costText: '1 阿耶精华' }]]);
    const summary = computePrimePlanSummary({
      targetSetIds: ['nautilus_prime'],
      setsCatalog: sets,
      inventorySnapshot: snap,
      obtainableOnly: true,
      vendorRelics: vendorMap
    });
    assert.strictEqual(summary.recommendedRelics.length, 1);
    assert.strictEqual(summary.recommendedRelics[0].relicId, 'neo_n25');
    assert.strictEqual(summary.recommendedRelics[0].vendorLabel, '瓦奇娅重生可换');
  });

  it('全站回归检查：所有 Prime 装备均有原版插图、额外配方部件均有中文名、DOM 与静态资源零缺失', () => {
    const relicsJson = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'data/relics.json'), 'utf8'));
    const details = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'data/details.json'), 'utf8'));
    const mergedItems = { ...getExtraPrimeItems(), ...relicsJson.items };
    const sets = buildPrimeSetsCatalog(mergedItems);

    for (const s of sets) {
      for (const p of s.parts) {
        assert.ok(mergedItems[p.itemKey], `Prime 部件 ${p.itemKey} 必须存在于 mergedItems 以便点击打开详情弹窗`);
      }
      const hasArt = [`${s.id}_blueprint`, ...s.parts.map(p => p.marketSlug || p.itemKey)]
        .some(k => details[k] && (details[k].art || details[k].icon || details[k].thumb));
      assert.ok(hasArt, `Prime 套装 ${s.id} (${s.nameZh}) 必须在 details.json 中具备成品插图`);
    }

    const html = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');
    const appJs = fs.readFileSync(path.join(ROOT_DIR, 'js/app.js'), 'utf8');
    const liveJs = fs.readFileSync(path.join(ROOT_DIR, 'js/live.js'), 'utf8');
    const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]));
    for (const code of [appJs, liveJs]) {
      for (const m of code.matchAll(/getElementById\(['"]([^'"]+)['"]\)/g)) {
        assert.ok(htmlIds.has(m[1]), `JS 引用的 DOM ID #${m[1]} 必须存在于 index.html`);
      }
    }
  });
});
