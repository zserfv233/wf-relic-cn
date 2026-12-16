/**
 * js/lib/ducat-advisor.js
 * Prime 部件「卖白金 vs 换杜卡德金币 & 成套/差1件凑套决策」纯函数分析引擎
 */

import { getEntryQuantity } from './inventory.js';
import { buildPrimeSetsCatalog } from './prime-planner.js';

function isSetDoneState(raw) {
  return raw === 'crafted' || raw === 'mastered' || raw === 'xp_done';
}

export const DUCAT_PRESETS = Object.freeze({
  plat_first: {
    id: 'plat_first',
    label: '偏卖白金',
    desc: '只分解高性价比金币垃圾，尽量挂单换白金',
    ducatPerPlatThreshold: 15,
    minSellPlat: 8
  },
  balanced: {
    id: 'balanced',
    label: '均衡推荐',
    desc: '日常通用：≥10 金币/白金融金币，≥10p 挂卖',
    ducatPerPlatThreshold: 10,
    minSellPlat: 10
  },
  ducat_rush: {
    id: 'ducat_rush',
    label: '急缺金币',
    desc: '奸商来了急需杜卡德，≥7 金币/白金直接融',
    ducatPerPlatThreshold: 7,
    minSellPlat: 15
  }
});

/**
 * 获取部件的官方杜卡德金币价值。
 * 优先使用 data/relics.json 中从官方/WFM 同步的精确 ducats；
 * 若缺失（如极新装备或最小测试夹具），则按遗物掉落稀有度规则兜底推算。
 */
export function inferItemDucats(item) {
  if (!item || typeof item !== 'object') return 0;
  if (typeof item.ducats === 'number' && Number.isFinite(item.ducats) && item.ducats > 0) {
    return item.ducats;
  }
  const name = String(item.name || '');
  if (!/prime/i.test(name)) return 0;

  const rarities = new Set();
  for (const rel of item.relics || []) {
    const r = String(rel?.rarity || '').trim().toLowerCase();
    if (r === 'common' || r === 'uncommon' || r === 'rare') {
      rarities.add(r);
    }
  }
  if (rarities.size === 0) return 0;

  const hasC = rarities.has('common');
  const hasU = rarities.has('uncommon');
  const hasR = rarities.has('rare');

  if (hasR && hasU && !hasC) return 65;
  if (hasR && !hasU && !hasC) return 100;
  if (hasU && hasC && !hasR) return 25;
  if (hasU && !hasC && !hasR) return 45;
  if (hasC && !hasU && !hasR) return 15;
  if (hasR && hasC) return 45;
  return 15;
}

/**
 * 读取安全单价（隔离价格倒挂 crossedMarket，返回正数或 null）
 */
export function getSafeUnitPrice(prices = {}, slug = '', priceType = 'sellMin') {
  if (!slug || !prices || typeof prices !== 'object') return null;
  const entry = prices[slug];
  if (!entry || entry.crossedMarket) return null;
  const val = priceType === 'buyMax' ? entry.buyMax : entry.sellMin;
  return (typeof val === 'number' && Number.isFinite(val) && val > 0) ? val : null;
}

/**
 * 查找 Prime 整套在 prices.json 中的价格条目
 */
export function getSetPriceSlug(setId, prices = {}) {
  const base = `${setId}_set`;
  if (prices && Object.prototype.hasOwnProperty.call(prices, base)) return base;
  const wings = `${setId}_wings_set`;
  if (prices && Object.prototype.hasOwnProperty.call(prices, wings)) return wings;
  return base;
}

/**
 * 一键扫描仓库 Prime 部件：
 * 1. 计算收集计划防误拆保护数量（尊重 ×2 双部件配方，已制作/已满级装备自动释放）
 * 2. 分析所有已成套 / 差 1 件快成套装备的整套价 vs 拆卖价 vs 补件成本 vs 杜卡德金币
 * 3. 对所有可处置 Prime 部件按「推荐挂白金 / 推荐换金币 / 观望打包 / 已保护自用」分类排序
 */
export function analyzeWarehousePrimeParts({
  inventorySnapshot,
  items = {},
  prices = {},
  setsCatalog = null,
  targetSetIds = [],
  removedTargets = [],
  craftedStates = {},
  showOwnedAuto = true,
  priceType = 'sellMin',
  ducatPerPlatThreshold = 10,
  minSellPlat = 10,
  protectPlanParts = true
} = {}) {
  const catalog = Array.isArray(setsCatalog) && setsCatalog.length > 0
    ? setsCatalog
    : buildPrimeSetsCatalog(items);

  const threshold = Math.max(1, Number(ducatPerPlatThreshold) || 10);
  const minPlat = Math.max(1, Number(minSellPlat) || 10);

  // 1. 建立 itemKey -> item 映射与 itemKey -> 所属套装映射
  const itemLookup = items || {};
  const itemToSets = new Map();
  for (const set of catalog) {
    for (const part of set.parts) {
      if (!part.marketSlug) continue;
      if (!itemToSets.has(part.itemKey)) itemToSets.set(part.itemKey, []);
      itemToSets.get(part.itemKey).push(set);
    }
  }

  // 2. 计算正在「收集中」的套装集合（与 prime-planner 口径一致）
  const removedSet = new Set(Array.isArray(removedTargets) ? removedTargets : []);
  const explicitTargets = new Set(Array.isArray(targetSetIds) ? targetSetIds : []);
  const activeCollectingSetIds = new Set();

  for (const set of catalog) {
    const cState = craftedStates?.[set.id] || '';
    if (isSetDoneState(cState)) continue;

    let isTracked = explicitTargets.has(set.id);
    if (!isTracked && showOwnedAuto && !removedSet.has(set.id)) {
      const hasAnyPart = set.parts.some(p => {
        if (!p.marketSlug) return false;
        return getEntryQuantity(inventorySnapshot, 'item', p.itemKey) > 0;
      });
      if (hasAnyPart) isTracked = true;
    }

    if (isTracked) {
      activeCollectingSetIds.add(set.id);
    }
  }

  // 3. 计算受「收集中」计划保护的部件数量（保护 1 套所需件数，含双部件 ×2）
  const reservedByItemKey = new Map(); // itemKey -> { qty, setNames: [] }
  if (protectPlanParts) {
    for (const set of catalog) {
      if (!activeCollectingSetIds.has(set.id)) continue;
      for (const part of set.parts) {
        if (!part.marketSlug) continue;
        const owned = getEntryQuantity(inventorySnapshot, 'item', part.itemKey);
        if (owned <= 0) continue;
        const need = part.requiredCount || 1;
        const prev = reservedByItemKey.get(part.itemKey);
        if (!prev) {
          reservedByItemKey.set(part.itemKey, { qty: need, setNames: [set.nameZh] });
        } else {
          prev.qty = Math.max(prev.qty, need);
          if (!prev.setNames.includes(set.nameZh)) prev.setNames.push(set.nameZh);
        }
      }
    }
  }

  // 4. 成套 & 差 1 件快成套分析
  const setAdvice = [];
  const sellSetItemBadges = new Map(); // itemKey -> Set(setNameZh)
  const sellSetHoldQty = new Map(); // itemKey -> { qty, setNames: [] }（防止换金币误拆破掉高价值可卖整套）

  for (const set of catalog) {
    const tradableParts = set.parts.filter(p => Boolean(p.marketSlug));
    if (tradableParts.length < 2) continue;

    const cState = craftedStates?.[set.id] || '';
    const isCraftedOrMastered = isSetDoneState(cState);
    const isCollectingSelfUse = protectPlanParts && activeCollectingSetIds.has(set.id) && !isCraftedOrMastered;

    // 统计原始库存与扣除保护后的可处置库存
    let rawOwnedCapped = 0;
    let rawRequiredTotal = 0;
    let rawCompleteSets = Infinity;

    let availOwnedCapped = 0;
    let availCompleteSets = Infinity;

    const partDetails = [];
    for (const part of tradableParts) {
      const req = part.requiredCount || 1;
      const rawOwned = getEntryQuantity(inventorySnapshot, 'item', part.itemKey);
      const reserved = reservedByItemKey.get(part.itemKey)?.qty || 0;
      const availOwned = Math.max(0, rawOwned - reserved);

      rawRequiredTotal += req;
      rawOwnedCapped += Math.min(rawOwned, req);
      rawCompleteSets = Math.min(rawCompleteSets, Math.floor(rawOwned / req));

      availOwnedCapped += Math.min(availOwned, req);
      availCompleteSets = Math.min(availCompleteSets, Math.floor(availOwned / req));

      const rawItem = itemLookup[part.itemKey];
      const unitDucats = inferItemDucats(rawItem);
      const unitSell = getSafeUnitPrice(prices, part.marketSlug, priceType);
      const unitBuyToComplete = getSafeUnitPrice(prices, part.marketSlug, 'sellMin');

      partDetails.push({
        itemKey: part.itemKey,
        marketSlug: part.marketSlug,
        zhName: part.zhName,
        partLabel: part.partLabel,
        requiredCount: req,
        rawOwned,
        availOwned,
        unitDucats,
        unitPrice: unitSell,
        buyToCompletePrice: unitBuyToComplete
      });
    }

    if (!Number.isFinite(rawCompleteSets)) rawCompleteSets = 0;
    if (!Number.isFinite(availCompleteSets)) availCompleteSets = 0;

    // 如果开启自用保护且该套正在收集中：
    // - 若有溢出可卖的整套（availCompleteSets >= 1）或溢出差 1 件，按溢出可卖套评估；
    // - 否则若原始库存已成套或差 1 件，展示为「🛡️ 收集计划自用」并附带整套估值参考。
    const useAvailForDisposition = !isCollectingSelfUse || availCompleteSets >= 1;
    const effectiveOwnedCapped = useAvailForDisposition ? availOwnedCapped : rawOwnedCapped;
    const effectiveMissing = rawRequiredTotal - effectiveOwnedCapped;
    const effectiveCompleteSets = useAvailForDisposition ? availCompleteSets : rawCompleteSets;

    // 只纳入：已成套 (effectiveMissing === 0) 或 差 1 件快成套 (effectiveMissing === 1 且已拥有至少 2 件)
    if (effectiveMissing > 1) continue;
    if (effectiveMissing === 1 && effectiveOwnedCapped < 2) continue;

    const setPriceSlug = getSetPriceSlug(set.id, prices);
    const setSellPrice = getSafeUnitPrice(prices, setPriceSlug, priceType);
    const setBuyPrice = getSafeUnitPrice(prices, setPriceSlug, 'buyMax');

    let partsSellSum = 0;
    let allOwnedPartsPriced = true;
    let ownedDucats = 0;
    let fullSetDucats = 0;
    const missingParts = [];

    for (const pd of partDetails) {
      const qty = useAvailForDisposition ? pd.availOwned : pd.rawOwned;
      const usedQty = Math.min(qty, pd.requiredCount);
      const missQty = Math.max(0, pd.requiredCount - usedQty);

      fullSetDucats += pd.unitDucats * pd.requiredCount;
      ownedDucats += pd.unitDucats * usedQty;

      if (usedQty > 0) {
        if (pd.unitPrice !== null) {
          partsSellSum += pd.unitPrice * usedQty;
        } else {
          allOwnedPartsPriced = false;
        }
      }

      if (missQty > 0) {
        missingParts.push({
          itemKey: pd.itemKey,
          marketSlug: pd.marketSlug,
          zhName: pd.zhName,
          partLabel: pd.partLabel,
          missingQty: missQty,
          buyCost: pd.buyToCompletePrice !== null ? pd.buyToCompletePrice * missQty : null,
          unitPrice: pd.buyToCompletePrice,
          unitDucats: pd.unitDucats
        });
      }
    }

    const partsSellTotal = allOwnedPartsPriced ? partsSellSum : (partsSellSum > 0 ? partsSellSum : null);
    const missingCost = missingParts.length > 0 && missingParts.every(m => m.buyCost !== null)
      ? missingParts.reduce((acc, m) => acc + m.buyCost, 0)
      : (missingParts.length === 0 ? 0 : null);

    const setDucatsPerPlat = (setSellPrice !== null && setSellPrice > 0 && fullSetDucats > 0)
      ? fullSetDucats / setSellPrice
      : null;

    const netFlipTotal = (effectiveMissing === 1 && setSellPrice !== null && missingCost !== null)
      ? setSellPrice - missingCost
      : null;
    const netFlipGain = (netFlipTotal !== null && partsSellTotal !== null)
      ? netFlipTotal - partsSellTotal
      : null;
    const netFlipDucatPerPlat = (netFlipTotal !== null && netFlipTotal > 0 && ownedDucats > 0)
      ? ownedDucats / netFlipTotal
      : null;

    // 判定操作建议
    let verdict = 'sell_parts';
    let verdictLabel = '✂️ 拆卖散件';
    let verdictTone = 'cyan';
    let reason = '';
    let sortPriority = 3;

    if (isCollectingSelfUse && availCompleteSets === 0) {
      verdict = 'hold_for_self';
      verdictLabel = '🛡️ 收集计划自用';
      verdictTone = 'muted';
      sortPriority = 5;
      reason = effectiveMissing === 0
        ? `你正在收集此套（已齐件），暂已保护防误卖/误拆；参考整套价 ${setSellPrice != null ? setSellPrice + 'p' : '暂无'} / ${fullSetDucats} 金币。若已做出，可在收集计划切「已制作」。`
        : `你正在收集此套（仅差 ${missingParts[0]?.partLabel || '1件'}），已自动保护；参考整套价 ${setSellPrice != null ? setSellPrice + 'p' : '暂无'}。`;
    } else if (effectiveMissing === 0) {
      // 可处置的已成套
      const setSuffix = effectiveCompleteSets > 1 ? `（你有 ${effectiveCompleteSets} 整套可处置）` : '';
      if (setSellPrice !== null && setDucatsPerPlat !== null && setDucatsPerPlat >= threshold && setSellPrice < Math.max(minPlat * 2, 20)) {
        verdict = 'ducats_set';
        verdictLabel = '🪙 便宜套 · 直接换金币';
        verdictTone = 'gold';
        sortPriority = 4;
        reason = `整套仅 ${setSellPrice}p，但含 ${fullSetDucats} 金币（${setDucatsPerPlat.toFixed(1)} 金币/白金 ≥ 阈值 ${threshold}），挂单太费事不如直接换金币${setSuffix}`;
      } else if (setSellPrice !== null && partsSellTotal !== null && partsSellTotal >= setSellPrice + 5 && partsSellTotal >= minPlat) {
        verdict = 'sell_parts';
        verdictLabel = '✂️ 拆卖散件更赚';
        verdictTone = 'cyan';
        sortPriority = 2;
        reason = `散件合计 ${partsSellTotal}p 比整套 ${setSellPrice}p 多赚 +${partsSellTotal - setSellPrice}p，拆开单卖高价件更划算${setSuffix}`;
      } else if (setSellPrice !== null && setSellPrice >= minPlat && (setDucatsPerPlat === null || setDucatsPerPlat < threshold)) {
        verdict = 'sell_set';
        verdictLabel = '💎 推荐成套挂卖';
        verdictTone = 'plat';
        sortPriority = 1;
        const bonus = (partsSellTotal !== null && setSellPrice > partsSellTotal)
          ? `（比散卖多赚 +${setSellPrice - partsSellTotal}p）`
          : '';
        reason = `整套 ${setSellPrice}p${bonus}，${setDucatsPerPlat != null ? setDucatsPerPlat.toFixed(1) + ' 金币/白金，' : ''}打包一次出货省交易次数${setSuffix}`;
      } else if (setSellPrice !== null && setSellPrice < minPlat) {
        verdict = 'ducats_set';
        verdictLabel = '🪙 套价偏低 · 换金币省心';
        verdictTone = 'gold';
        sortPriority = 4;
        reason = `整套仅 ${setSellPrice}p（低于设定的最低挂卖 ${minPlat}p），含 ${fullSetDucats} 金币，直接融金币更省心${setSuffix}`;
      } else if (partsSellTotal !== null && partsSellTotal >= minPlat) {
        verdict = 'sell_parts';
        verdictLabel = '✂️ 拆卖散件（暂无套价）';
        verdictTone = 'cyan';
        sortPriority = 2;
        reason = `暂无整套 WFM 挂单价，按散件合计约 ${partsSellTotal}p，建议单独挂卖高价部件${setSuffix}`;
      } else {
        verdict = 'ducats_set';
        verdictLabel = '🪙 建议换金币';
        verdictTone = 'gold';
        sortPriority = 4;
        reason = `整套与散件白金价值较低，含 ${fullSetDucats} 金币，适合直接换杜卡德${setSuffix}`;
      }
    } else {
      // 可处置的差 1 件快成套
      const miss = missingParts[0];
      const missLabel = miss ? miss.partLabel : '1 件';
      if (
        setSellPrice !== null &&
        missingCost !== null &&
        netFlipTotal !== null &&
        netFlipTotal >= minPlat &&
        netFlipGain !== null &&
        netFlipGain >= 5 &&
        (netFlipDucatPerPlat === null || netFlipDucatPerPlat < threshold)
      ) {
        verdict = 'complete_and_sell';
        verdictLabel = '🔥 补 1 件凑套卖更赚';
        verdictTone = 'emerald';
        sortPriority = 1.5;
        reason = `花 ${missingCost}p 补「${missLabel}」凑套卖 ${setSellPrice}p，净入 ${netFlipTotal}p（比散卖多赚 +${netFlipGain}p）`;
      } else if (
        (setSellPrice !== null && setDucatsPerPlat !== null && setDucatsPerPlat >= threshold && (partsSellTotal === null || partsSellTotal < minPlat)) ||
        (netFlipTotal !== null && netFlipTotal < minPlat && (partsSellTotal === null || partsSellTotal < minPlat))
      ) {
        verdict = 'ducats_set';
        verdictLabel = '🪙 不值补件 · 换金币';
        verdictTone = 'gold';
        sortPriority = 4;
        reason = `补齐整套仅卖 ${setSellPrice != null ? setSellPrice + 'p' : '暂无'}（扣补件 ${missingCost != null ? missingCost + 'p' : '?'} 净入 ${netFlipTotal != null ? netFlipTotal + 'p' : '?'}），已有部件值 ${ownedDucats} 金币，别折腾直接融金币`;
      } else {
        verdict = 'sell_parts';
        verdictLabel = '✂️ 不必补件 · 拆卖高价件';
        verdictTone = 'cyan';
        sortPriority = 2.5;
        const diffNote = (netFlipGain !== null && netFlipGain < 0)
          ? `凑套反而少赚 ${Math.abs(netFlipGain)}p`
          : (netFlipGain !== null ? `凑套仅多赚 ${netFlipGain}p` : '补件性价比一般');
        reason = `补「${missLabel}」约需 ${missingCost != null ? missingCost + 'p' : '暂无报价'}，${diffNote}；高价散件单挂、便宜件换金币即可`;
      }
    }

    if (verdict === 'sell_set' || verdict === 'complete_and_sell') {
      const setsToHold = Math.max(1, effectiveCompleteSets);
      for (const pd of partDetails) {
        if (pd.availOwned > 0) {
          if (!sellSetItemBadges.has(pd.itemKey)) sellSetItemBadges.set(pd.itemKey, new Set());
          sellSetItemBadges.get(pd.itemKey).add(set.nameZh);
          const holdNeed = Math.min(pd.availOwned, (pd.requiredCount || 1) * setsToHold);
          const prevHold = sellSetHoldQty.get(pd.itemKey);
          if (!prevHold) {
            sellSetHoldQty.set(pd.itemKey, { qty: holdNeed, setNames: [set.nameZh] });
          } else {
            prevHold.qty = Math.max(prevHold.qty, holdNeed);
            if (!prevHold.setNames.includes(set.nameZh)) prevHold.setNames.push(set.nameZh);
          }
        }
      }
    }

    setAdvice.push({
      setId: set.id,
      setPriceSlug,
      nameZh: set.nameZh,
      nameEn: set.nameEn,
      status: effectiveMissing === 0 ? 'complete' : 'near_complete',
      craftedState: cState,
      isCollectingSelfUse: isCollectingSelfUse && availCompleteSets === 0,
      completeSetsCount: effectiveCompleteSets,
      ownedPieces: effectiveOwnedCapped,
      requiredPieces: rawRequiredTotal,
      missingCount: effectiveMissing,
      missingParts,
      setSellPrice,
      setBuyPrice,
      partsSellSum: partsSellTotal,
      missingCost,
      netFlipTotal,
      netFlipGain,
      ownedDucats,
      fullSetDucats,
      setDucatsPerPlat,
      verdict,
      verdictLabel,
      verdictTone,
      reason,
      sortPriority,
      parts: partDetails
    });
  }

  setAdvice.sort((a, b) => {
    if (a.sortPriority !== b.sortPriority) return a.sortPriority - b.sortPriority;
    const valA = a.setSellPrice ?? a.partsSellSum ?? 0;
    const valB = b.setSellPrice ?? b.partsSellSum ?? 0;
    if (valB !== valA) return valB - valA;
    return b.fullSetDucats - a.fullSetDucats;
  });

  // 5. 逐件扫描仓库中的所有 Prime 部件
  const sellPlat = [];
  const dissolveDucats = [];
  const watchList = [];
  const protectedList = [];

  const invEntries = inventorySnapshot?.entries || {};
  for (const [entryKey, entry] of Object.entries(invEntries)) {
    if (!entry || entry.kind !== 'item' || entry.deleted) continue;
    const ownedQty = Number(entry.qty) || 0;
    if (ownedQty <= 0) continue;

    const itemKey = entry.id || entryKey.replace(/^item:/, '');
    const item = itemLookup[itemKey];
    if (!item) continue;

    const unitDucats = inferItemDucats(item);
    // 跳过非 Prime 物品（如 Forma 蓝图、安魂 Mod 等杜卡德为 0 且不含 Prime 的物品）
    if (unitDucats <= 0 && !/prime/i.test(item.name || '')) continue;

    const slug = item.marketSlug || itemKey;
    const unitPlat = getSafeUnitPrice(prices, slug, priceType);
    const unitBuyMax = getSafeUnitPrice(prices, slug, 'buyMax');
    const reservedInfo = reservedByItemKey.get(itemKey);
    const protectedQty = reservedInfo ? Math.min(ownedQty, reservedInfo.qty) : 0;
    const availableQty = Math.max(0, ownedQty - protectedQty);

    const ducatsPerPlat = (unitPlat !== null && unitPlat > 0 && unitDucats > 0)
      ? unitDucats / unitPlat
      : null;

    const belongsToSets = (itemToSets.get(itemKey) || []).map(s => s.nameZh);
    const setSellHintNames = Array.from(sellSetItemBadges.get(itemKey) || []);

    if (protectedQty > 0) {
      protectedList.push({
        itemKey,
        marketSlug: slug,
        nameEn: item.name,
        zhName: item.zhName || item.name,
        ownedQty,
        protectedQty,
        availableQty,
        unitPlat,
        unitDucats,
        protectedDucats: unitDucats * protectedQty,
        protectedPlat: unitPlat !== null ? unitPlat * protectedQty : null,
        setNames: reservedInfo?.setNames || belongsToSets
      });
    }

    if (availableQty <= 0) continue;

    const baseRow = {
      itemKey,
      marketSlug: slug,
      nameEn: item.name,
      zhName: item.zhName || item.name,
      ownedQty,
      protectedQty,
      availableQty,
      unitPlat,
      unitBuyMax,
      totalPlat: unitPlat !== null ? unitPlat * availableQty : null,
      unitDucats,
      totalDucats: unitDucats * availableQty,
      ducatsPerPlat,
      setNames: belongsToSets,
      inSellSetNames: setSellHintNames
    };

    if (unitPlat === null) {
      watchList.push({
        ...baseRow,
        category: 'unpriced',
        note: '暂无 WFM 挂单价（或市场倒挂），建议点开核价后再处理'
      });
    } else if (
      (ducatsPerPlat !== null && ducatsPerPlat >= threshold) ||
      (unitPlat <= Math.min(4, minPlat - 1) && unitDucats >= 15)
    ) {
      // 防破套保护：如果该低价件属于推荐「成套卖 / 补1件凑套卖」的高价值套装，
      // 保留凑套所需件数到观望区提醒，仅把超出整套的溢出件放进「推荐换金币」！
      const holdInfo = sellSetHoldQty.get(itemKey);
      const holdQty = holdInfo ? Math.min(availableQty, holdInfo.qty) : 0;
      const safeMeltQty = availableQty - holdQty;

      if (holdQty > 0) {
        watchList.push({
          ...baseRow,
          availableQty: holdQty,
          totalPlat: unitPlat * holdQty,
          totalDucats: unitDucats * holdQty,
          category: 'set_hold',
          note: `虽单件便宜(${unitPlat}p)，但属于可高价卖出的「${holdInfo.setNames.join('/')}」整套，已拦截防换金币误拆破套`
        });
      }
      if (safeMeltQty > 0) {
        dissolveDucats.push({
          ...baseRow,
          availableQty: safeMeltQty,
          totalPlat: unitPlat * safeMeltQty,
          totalDucats: unitDucats * safeMeltQty,
          category: 'ducats',
          note: ducatsPerPlat !== null
            ? `${ducatsPerPlat.toFixed(1)} 金币/白金（${unitDucats} 金币仅值 ${unitPlat}p），高性价比金币料`
            : `低价件，适合换金币`
        });
      }
    } else if (unitPlat >= minPlat && (ducatsPerPlat === null || ducatsPerPlat < threshold)) {
      sellPlat.push({
        ...baseRow,
        category: 'sell_plat',
        note: ducatsPerPlat !== null
          ? `仅 ${ducatsPerPlat.toFixed(1)} 金币/白金，挂 WFM 卖白金远比融金币划算`
          : `高价部件，建议挂 WFM 卖白金`
      });
    } else {
      watchList.push({
        ...baseRow,
        category: 'middle',
        note: `单价 ${unitPlat}p 低于挂卖门槛(${minPlat}p)，但仅 ${unitDucats} 金币(${ducatsPerPlat != null ? ducatsPerPlat.toFixed(1) : '-'} d/p)，可留着凑套或打包当垃圾卖`
      });
    }
  }

  // 排序：
  // 卖白金：单价高的在前，再按总白金
  sellPlat.sort((a, b) => (b.unitPlat - a.unitPlat) || ((b.totalPlat || 0) - (a.totalPlat || 0)) || a.zhName.localeCompare(b.zhName, 'zh-Hans-CN'));
  // 换金币：金币/白金比最高的在前（最值得融的排第一），再按单件金币
  dissolveDucats.sort((a, b) => ((b.ducatsPerPlat ?? 0) - (a.ducatsPerPlat ?? 0)) || (b.unitDucats - a.unitDucats) || (b.totalDucats - a.totalDucats));
  // 观望：有价高到低，缺价放后面
  watchList.sort((a, b) => ((b.unitPlat ?? -1) - (a.unitPlat ?? -1)) || (b.unitDucats - a.unitDucats));
  // 保护清单：按保护件数与单价排序
  protectedList.sort((a, b) => ((b.unitPlat ?? 0) - (a.unitPlat ?? 0)) || a.zhName.localeCompare(b.zhName, 'zh-Hans-CN'));

  // 6. 汇总 KPI
  const totalSellPlat = sellPlat.reduce((s, r) => s + (r.totalPlat || 0), 0);
  const sellPartPieces = sellPlat.reduce((s, r) => s + r.availableQty, 0);
  const totalDissolveDucats = dissolveDucats.reduce((s, r) => s + r.totalDucats, 0);
  const dissolvePartPieces = dissolveDucats.reduce((s, r) => s + r.availableQty, 0);
  const dissolveForgonePlat = dissolveDucats.reduce((s, r) => s + (r.totalPlat || 0), 0);
  const avgDissolveDucatPerPlat = dissolveForgonePlat > 0 ? totalDissolveDucats / dissolveForgonePlat : 0;

  const watchPieces = watchList.reduce((s, r) => s + r.availableQty, 0);
  const watchDucats = watchList.reduce((s, r) => s + r.totalDucats, 0);
  const watchPlat = watchList.reduce((s, r) => s + (r.totalPlat || 0), 0);

  const protectedPieces = protectedList.reduce((s, r) => s + r.protectedQty, 0);
  const totalPrimePiecesScanned = sellPartPieces + dissolvePartPieces + watchPieces + protectedPieces;

  const completeSetsCount = setAdvice.filter(s => s.status === 'complete' && !s.isCollectingSelfUse).length;
  const nearSetsCount = setAdvice.filter(s => s.status === 'near_complete' && !s.isCollectingSelfUse).length;
  const actionSetsCount = setAdvice.filter(s => s.verdict === 'sell_set' || s.verdict === 'complete_and_sell').length;

  return {
    config: {
      priceType,
      ducatPerPlatThreshold: threshold,
      minSellPlat: minPlat,
      protectPlanParts
    },
    summary: {
      totalPrimePiecesScanned,
      sellPartTypes: sellPlat.length,
      sellPartPieces,
      totalSellPlat,
      dissolvePartTypes: dissolveDucats.length,
      dissolvePartPieces,
      totalDissolveDucats,
      dissolveForgonePlat,
      avgDissolveDucatPerPlat,
      watchPartTypes: watchList.length,
      watchPieces,
      watchDucats,
      watchPlat,
      protectedPartTypes: protectedList.length,
      protectedPieces,
      completeSetsCount,
      nearSetsCount,
      actionSetsCount,
      totalSetAdviceCount: setAdvice.length
    },
    setAdvice,
    sellPlat,
    dissolveDucats,
    watchList,
    protectedList
  };
}

/**
 * 格式化一键复制的纯文本清单（用于 WFM 挂单或中继站奸商终端对着拆金币）
 */
export function formatAdvisorCopyText(analysis, mode = 'sell') {
  if (!analysis) return '';
  if (mode === 'sell') {
    const rows = analysis.sellPlat || [];
    if (rows.length === 0) return '当前没有推荐挂卖白金的 Prime 部件。';
    const lines = [
      `【WFM 推荐挂卖清单 · 共 ${analysis.summary.sellPartPieces} 件，约 ${analysis.summary.totalSellPlat} 白金】`,
      ...rows.map(r => `- ${r.zhName} (${r.nameEn}) ×${r.availableQty} | 单价 ${r.unitPlat}p（共 ${r.totalPlat}p · ${r.unitDucats}金币）${r.inSellSetNames.length ? ` [可凑套: ${r.inSellSetNames.join('/')}]` : ''}`)
    ];
    return lines.join('\n');
  }
  if (mode === 'ducats') {
    const rows = analysis.dissolveDucats || [];
    if (rows.length === 0) return '当前没有推荐分解换金币的 Prime 部件。';
    const lines = [
      `【中继站推荐换金币清单 · 共 ${analysis.summary.dissolvePartPieces} 件，可换 ${analysis.summary.totalDissolveDucats} 杜卡德金币】`,
      ...rows.map(r => `- ${r.zhName} (${r.nameEn}) ×${r.availableQty} | ${r.unitDucats}金币/件（共 ${r.totalDucats}金币 · 参考 ${r.unitPlat}p · ${r.ducatsPerPlat != null ? r.ducatsPerPlat.toFixed(1) : '-'} d/p）`)
    ];
    return lines.join('\n');
  }
  if (mode === 'sets') {
    const rows = analysis.setAdvice || [];
    if (rows.length === 0) return '当前仓库暂无已成套或差 1 件快成套的 Prime 装备。';
    const lines = [
      `【Prime 成套 / 差1件处置建议 · 共 ${rows.length} 套】`,
      ...rows.map(s => `- [${s.verdictLabel}] ${s.nameZh} (${s.nameEn}) | 套价 ${s.setSellPrice != null ? s.setSellPrice + 'p' : '暂无'} / 散卖 ${s.partsSellSum != null ? s.partsSellSum + 'p' : '暂无'} / ${s.fullSetDucats}金币 — ${s.reason}`)
    ];
    return lines.join('\n');
  }
  return '';
}
