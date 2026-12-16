import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  inferItemDucats,
  analyzeWarehousePrimeParts,
  formatAdvisorCopyText,
  DUCAT_PRESETS
} from '../js/lib/ducat-advisor.js';
import { buildPrimeSetsCatalog } from '../js/lib/prime-planner.js';
import { createEmptySnapshot, setEntryQuantity } from '../js/lib/inventory.js';

function makeItemSnapshot(qtyMap = {}) {
  let snap = createEmptySnapshot('test-dev');
  for (const [id, qty] of Object.entries(qtyMap)) {
    snap = setEntryQuantity(snap, { kind: 'item', id, variant: '', qty });
  }
  return snap;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

describe('仓库 Prime 部件卖白金 vs 换金币 & 成套分析 (ducat-advisor)', () => {
  it('真实 data/relics.json 与 data/prices.json 具备官方杜卡德值与 Prime 整套价格', () => {
    const relicsData = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'data', 'relics.json'), 'utf8'));
    const pricesData = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'data', 'prices.json'), 'utf8'));

    const items = Object.values(relicsData.items || {});
    const primeItems = items.filter(it => /prime/i.test(it.name || ''));
    const withExactDucats = primeItems.filter(it => typeof it.ducats === 'number' && it.ducats > 0);
    assert.ok(primeItems.length >= 500, `应有至少 500 个 Prime 部件，实际 ${primeItems.length}`);
    assert.strictEqual(withExactDucats.length, primeItems.length, '所有 Prime 部件都应已回填官方 ducats');

    // 验证经典杜卡德数值（15/25/45/65/100）
    const validSet = new Set([15, 25, 45, 65, 100]);
    for (const it of withExactDucats) {
      assert.ok(validSet.has(it.ducats), `${it.name} 的 ducats=${it.ducats} 应属于标准官方档位`);
    }

    // 验证 prices.json 中已有大量 *_prime_set 价格
    const setPriceKeys = Object.keys(pricesData.items || {}).filter(k => k.endsWith('_prime_set'));
    assert.ok(setPriceKeys.length >= 150, `prices.json 应包含至少 150 个 *_prime_set，实际 ${setPriceKeys.length}`);
  });

  it('inferItemDucats：优先取精确 ducats，无 ducats 时按遗物稀有度兜底，非 Prime 返回 0', () => {
    assert.strictEqual(inferItemDucats({ name: 'Frost Prime Blueprint', ducats: 65 }), 65);
    assert.strictEqual(inferItemDucats({ name: 'Forma Blueprint', relics: [{ rarity: 'Common' }] }), 0);
    assert.strictEqual(inferItemDucats({ name: 'Test Prime Barrel', relics: [{ rarity: 'Common' }] }), 15);
    assert.strictEqual(inferItemDucats({ name: 'Test Prime Barrel', relics: [{ rarity: 'Common' }, { rarity: 'Uncommon' }] }), 25);
    assert.strictEqual(inferItemDucats({ name: 'Test Prime Barrel', relics: [{ rarity: 'Uncommon' }] }), 45);
    assert.strictEqual(inferItemDucats({ name: 'Test Prime Barrel', relics: [{ rarity: 'Uncommon' }, { rarity: 'Rare' }] }), 65);
    assert.strictEqual(inferItemDucats({ name: 'Test Prime Barrel', relics: [{ rarity: 'Rare' }] }), 100);
  });

  it('双部件 ×2 保护与溢出拆分：收集中保护 2 件，溢出 3 件进入推荐分析；已制作则全部释放', () => {
    const items = {
      nami_skyla_prime_blueprint: { name: 'Nami Skyla Prime Blueprint', zhName: '海波斯库拉对剑 Prime 蓝图', marketSlug: 'nami_skyla_prime_blueprint', ducats: 15, relics: [] },
      nami_skyla_prime_blade: { name: 'Nami Skyla Prime Blade', zhName: '海波斯库拉对剑 Prime 刀刃', marketSlug: 'nami_skyla_prime_blade', ducats: 100, relics: [] },
      nami_skyla_prime_handle: { name: 'Nami Skyla Prime Handle', zhName: '海波斯库拉对剑 Prime 握柄', marketSlug: 'nami_skyla_prime_handle', ducats: 45, relics: [] }
    };
    const prices = {
      nami_skyla_prime_blueprint: { sellMin: 2, buyMax: 1 },
      nami_skyla_prime_blade: { sellMin: 22, buyMax: 15 }, // 100/22 = 4.5 d/p -> 卖白金
      nami_skyla_prime_handle: { sellMin: 3, buyMax: 1 },  // 45/3 = 15 d/p -> 换金币
      nami_skyla_prime_set: { sellMin: 55, buyMax: 40 }
    };
    const snapshot = makeItemSnapshot({
      nami_skyla_prime_blade: 5,
      nami_skyla_prime_handle: 3
    });
    const catalog = buildPrimeSetsCatalog(items);

    // 场景 A：收集中 + 开启保护 → 刀刃需要 2 件，保护 2 件，剩 3 件推荐卖白金；握柄需要 2 件，保护 2 件，剩 1 件换金币
    const resProtected = analyzeWarehousePrimeParts({
      inventorySnapshot: snapshot,
      items,
      prices,
      setsCatalog: catalog,
      targetSetIds: ['nami_skyla_prime'],
      craftedStates: {},
      protectPlanParts: true,
      ducatPerPlatThreshold: 10,
      minSellPlat: 10
    });

    assert.strictEqual(resProtected.summary.protectedPieces, 4, '应保护 2 刀刃 + 2 握柄 = 4 件');
    assert.strictEqual(resProtected.sellPlat.length, 1);
    assert.strictEqual(resProtected.sellPlat[0].availableQty, 3, '刀刃溢出 3 件可卖');
    assert.strictEqual(resProtected.sellPlat[0].totalPlat, 66);
    assert.strictEqual(resProtected.dissolveDucats.length, 1);
    assert.strictEqual(resProtected.dissolveDucats[0].availableQty, 1, '握柄溢出 1 件换金币');
    assert.strictEqual(resProtected.dissolveDucats[0].totalDucats, 45);

    // 场景 B：标记「已制作」→ 0 件保护，全部 5 刀刃 + 3 握柄释放
    const resCrafted = analyzeWarehousePrimeParts({
      inventorySnapshot: snapshot,
      items,
      prices,
      setsCatalog: catalog,
      targetSetIds: ['nami_skyla_prime'],
      craftedStates: { nami_skyla_prime: 'crafted' },
      protectPlanParts: true,
      ducatPerPlatThreshold: 10,
      minSellPlat: 10
    });

    assert.strictEqual(resCrafted.summary.protectedPieces, 0, '已制作后不应再占用保护名额');
    assert.strictEqual(resCrafted.sellPlat[0].availableQty, 5);
    assert.strictEqual(resCrafted.dissolveDucats[0].availableQty, 3);
  });

  it('成套 / 差 1 件分析：准确区分「成套卖」「补1件凑套卖更赚」「便宜套换金币」「拆卖散件」', () => {
    const items = {
      // 套装 1：Alpha Prime（已成套，高套价，适合成套卖）
      alpha_prime_blueprint: { name: 'Alpha Prime Blueprint', zhName: '阿尔法 Prime 蓝图', marketSlug: 'alpha_prime_blueprint', ducats: 15, relics: [] },
      alpha_prime_chassis: { name: 'Alpha Prime Chassis', zhName: '阿尔法 Prime 机体', marketSlug: 'alpha_prime_chassis', ducats: 45, relics: [] },
      alpha_prime_systems: { name: 'Alpha Prime Systems', zhName: '阿尔法 Prime 系统', marketSlug: 'alpha_prime_systems', ducats: 100, relics: [] },
      // 套装 2：Beta Prime（差 1 件，补 8p 凑套卖 60p，比散卖 35p 多赚 +17p -> complete_and_sell）
      beta_prime_blueprint: { name: 'Beta Prime Blueprint', zhName: '贝塔 Prime 蓝图', marketSlug: 'beta_prime_blueprint', ducats: 15, relics: [] },
      beta_prime_barrel: { name: 'Beta Prime Barrel', zhName: '贝塔 Prime 枪管', marketSlug: 'beta_prime_barrel', ducats: 45, relics: [] },
      beta_prime_receiver: { name: 'Beta Prime Receiver', zhName: '贝塔 Prime 枪机', marketSlug: 'beta_prime_receiver', ducats: 100, relics: [] },
      // 套装 3：Gamma Prime（已成套，套价仅 12p，但 160 金币 = 13.3 d/p -> ducats_set）
      gamma_prime_blueprint: { name: 'Gamma Prime Blueprint', zhName: '伽马 Prime 蓝图', marketSlug: 'gamma_prime_blueprint', ducats: 15, relics: [] },
      gamma_prime_barrel: { name: 'Gamma Prime Barrel', zhName: '伽马 Prime 枪管', marketSlug: 'gamma_prime_barrel', ducats: 45, relics: [] },
      gamma_prime_stock: { name: 'Gamma Prime Stock', zhName: '伽马 Prime 枪托', marketSlug: 'gamma_prime_stock', ducats: 100, relics: [] }
    };

    const prices = {
      alpha_prime_blueprint: { sellMin: 5 },
      alpha_prime_chassis: { sellMin: 15 },
      alpha_prime_systems: { sellMin: 35 },
      alpha_prime_set: { sellMin: 68 }, // > 55 sum, 160/68 = 2.35 d/p -> sell_set

      beta_prime_blueprint: { sellMin: 8 }, // 缺失的 1 件，买来只要 8p
      beta_prime_barrel: { sellMin: 10 },
      beta_prime_receiver: { sellMin: 25 },
      beta_prime_set: { sellMin: 60 }, // 60 - 8 = 52 净入 > 35 散卖 (+17p) -> complete_and_sell

      gamma_prime_blueprint: { sellMin: 2 },
      gamma_prime_barrel: { sellMin: 3 },
      gamma_prime_stock: { sellMin: 6 },
      gamma_prime_set: { sellMin: 12 } // 160/12 = 13.3 d/p >= 10 且套价 < 20 -> ducats_set
    };

    const snapshot = makeItemSnapshot({
      alpha_prime_blueprint: 1,
      alpha_prime_chassis: 1,
      alpha_prime_systems: 1,
      beta_prime_barrel: 1,
      beta_prime_receiver: 1,
      gamma_prime_blueprint: 1,
      gamma_prime_barrel: 1,
      gamma_prime_stock: 1
    });

    const res = analyzeWarehousePrimeParts({
      inventorySnapshot: snapshot,
      items,
      prices,
      protectPlanParts: false,
      ducatPerPlatThreshold: 10,
      minSellPlat: 10
    });

    const byId = Object.fromEntries(res.setAdvice.map(s => [s.setId, s]));
    assert.strictEqual(byId.alpha_prime.verdict, 'sell_set');
    assert.strictEqual(byId.beta_prime.verdict, 'complete_and_sell');
    assert.strictEqual(byId.beta_prime.missingCost, 8);
    assert.strictEqual(byId.beta_prime.netFlipTotal, 52);
    assert.strictEqual(byId.beta_prime.netFlipGain, 17);
    assert.strictEqual(byId.gamma_prime.verdict, 'ducats_set');

    // 验证一键复制文本包含关键条目
    const sellTxt = formatAdvisorCopyText(res, 'sell');
    const ducatTxt = formatAdvisorCopyText(res, 'ducats');
    const setTxt = formatAdvisorCopyText(res, 'sets');
    assert.ok(sellTxt.includes('阿尔法 Prime 系统'));
    assert.ok(ducatTxt.includes('伽马 Prime 枪托'));
    assert.ok(setTxt.includes('补 1 件凑套卖更赚'));
  });

  it('价格倒挂 (crossedMarket) 被安全隔离进观望缺价区，不污染白金/金币建议；预设参数合法', () => {
    const items = {
      frost_prime_blueprint: { name: 'Frost Prime Blueprint', zhName: 'Frost Prime 蓝图', marketSlug: 'frost_prime_blueprint', ducats: 15, relics: [] },
      frost_prime_systems: { name: 'Frost Prime Systems', zhName: 'Frost Prime 系统', marketSlug: 'frost_prime_systems', ducats: 45, relics: [] }
    };
    const prices = {
      frost_prime_blueprint: { sellMin: null, buyMax: null, crossedMarket: true, rawSellMin: 10, rawBuyMax: 15 },
      frost_prime_systems: { sellMin: 7, buyMax: 5 } // 45/7 = 6.43 d/p (< 10) 且 7p < minSellPlat 10 -> 观望打包区
    };
    const snapshot = makeItemSnapshot({
      frost_prime_blueprint: 2,
      frost_prime_systems: 1
    });

    const res = analyzeWarehousePrimeParts({
      inventorySnapshot: snapshot,
      items,
      prices,
      protectPlanParts: false,
      ...DUCAT_PRESETS.balanced
    });

    assert.strictEqual(res.sellPlat.length, 0);
    assert.strictEqual(res.dissolveDucats.length, 0);
    assert.strictEqual(res.watchList.length, 2);
    assert.ok(res.watchList.some(r => r.itemKey === 'frost_prime_blueprint' && r.category === 'unpriced'));
    assert.ok(res.watchList.some(r => r.itemKey === 'frost_prime_systems' && r.category === 'middle'));

    // 切到「急缺金币」(threshold=7) 依然 6.43 < 7，手动调到 6 则进入换金币
    const resRush = analyzeWarehousePrimeParts({
      inventorySnapshot: snapshot,
      items,
      prices,
      protectPlanParts: false,
      ducatPerPlatThreshold: 6,
      minSellPlat: 10
    });
    assert.strictEqual(resRush.dissolveDucats.length, 1);
    assert.strictEqual(resRush.dissolveDucats[0].itemKey, 'frost_prime_systems');
  });

  it('防误拆破套保护：高价值可卖整套中的便宜散件会被拦截出「换金币」，仅超出整套的溢出件可融；便宜套全部可融', () => {
    const items = {
      volt_prime_blueprint: { name: 'Volt Prime Blueprint', zhName: 'Volt Prime 蓝图', marketSlug: 'volt_prime_blueprint', ducats: 15, relics: [] },
      volt_prime_systems_blueprint: { name: 'Volt Prime Systems Blueprint', zhName: 'Volt Prime 系统 蓝图', marketSlug: 'volt_prime_systems_blueprint', ducats: 45, relics: [] },
      volt_prime_neuroptics_blueprint: { name: 'Volt Prime Neuroptics Blueprint', zhName: 'Volt Prime 头部神经光元 蓝图', marketSlug: 'volt_prime_neuroptics_blueprint', ducats: 65, relics: [] }
    };
    const prices = {
      volt_prime_blueprint: { sellMin: 3 },        // 便宜件
      volt_prime_systems_blueprint: { sellMin: 3 }, // 45/3 = 15 d/p，若单看会进换金币
      volt_prime_neuroptics_blueprint: { sellMin: 18 },
      volt_prime_set: { sellMin: 45 }               // 高价值整套 -> sell_set
    };
    const snapshot = makeItemSnapshot({
      volt_prime_blueprint: 1,
      volt_prime_systems_blueprint: 3, // 1 件留着凑套，2 件溢出可融金币
      volt_prime_neuroptics_blueprint: 1
    });

    const res = analyzeWarehousePrimeParts({
      inventorySnapshot: snapshot,
      items,
      prices,
      protectPlanParts: false,
      ducatPerPlatThreshold: 10,
      minSellPlat: 10
    });

    const meltSys = res.dissolveDucats.find(r => r.itemKey === 'volt_prime_systems_blueprint');
    const holdSys = res.watchList.find(r => r.itemKey === 'volt_prime_systems_blueprint' && r.category === 'set_hold');
    const meltBp = res.dissolveDucats.find(r => r.itemKey === 'volt_prime_blueprint');

    assert.ok(holdSys, '应保留 1 件系统防破套');
    assert.strictEqual(holdSys.availableQty, 1);
    assert.ok(meltSys, '溢出 2 件系统应进入换金币');
    assert.strictEqual(meltSys.availableQty, 2);
    assert.strictEqual(meltBp, undefined, '仅有的 1 件蓝图绝不应进换金币拆散整套');
  });
});
