/**
 * js/lib/prime-planner.js
 * Prime 收集计划与裂缝结算缺件小抄纯函数核心模块
 * 支持：49 项双部件配方 + 4 种双持单枪配方、已有/需求数量精确计算、已制作/已满级状态、旧版 chatgpt.site 备份无损导入
 */

import { getEntryQuantity, getEntityOwnedSummary, setEntryQuantity } from './inventory.js';
import { getItemPrice } from './calculations.js';

// WFCD Prime 官方配方中需要 2 个相同部件的 49 项清单
export const DOUBLE_PARTS = new Set([
  'afuris_prime_barrel',
  'afuris_prime_receiver',
  'akarius_prime_barrel',
  'akarius_prime_receiver',
  'akbolto_prime_barrel',
  'akbolto_prime_receiver',
  'akjagara_prime_barrel',
  'akjagara_prime_receiver',
  'aksomati_prime_barrel',
  'aksomati_prime_receiver',
  'akstiletto_prime_barrel',
  'akstiletto_prime_receiver',
  'ankyros_prime_blade',
  'ankyros_prime_gauntlet',
  'bo_prime_ornament',
  'dual_kamas_prime_blade',
  'dual_kamas_prime_handle',
  'dual_keres_prime_blade',
  'dual_keres_prime_handle',
  'dual_zoren_prime_blade',
  'dual_zoren_prime_handle',
  'fang_prime_blade',
  'fang_prime_handle',
  'glaive_prime_blade',
  'guandao_prime_blade',
  'gunsen_prime_blade',
  'gunsen_prime_handle',
  'hikou_prime_pouch',
  'hikou_prime_stars',
  'kestrel_prime_blade',
  'kogake_prime_boot',
  'kogake_prime_gauntlet',
  'kronen_prime_blade',
  'kronen_prime_handle',
  'nami_skyla_prime_blade',
  'nami_skyla_prime_handle',
  'ninkondi_prime_handle',
  'okina_prime_blade',
  'okina_prime_handle',
  'orthos_prime_blade',
  'quassus_prime_blade',
  'quassus_prime_handle',
  'spira_prime_blade',
  'spira_prime_pouch',
  'tekko_prime_blade',
  'tekko_prime_gauntlet',
  'tipedo_prime_ornament',
  'venka_prime_blades',
  'venka_prime_gauntlet'
]);

// 4 种需要两把单枪成品的双持 Prime 武器额外组件
const DUAL_PISTOL_RECIPES = [
  ['Bronco', '野马'],
  ['Lex', '雷克斯'],
  ['Magnus', '麦格努斯'],
  ['Vasto', '瓦斯托']
];

const PART_LABEL_ZH = {
  blueprint: '蓝图',
  chassis: '机体',
  'chassis blueprint': '机体',
  systems: '系统',
  'systems blueprint': '系统',
  neuroptics: '头部神经光元',
  'neuroptics blueprint': '头部神经光元',
  barrel: '枪管',
  receiver: '枪机',
  stock: '枪托',
  link: '连接器',
  blade: '刀刃',
  blades: '刀刃',
  handle: '握柄',
  hilt: '握柄',
  head: '锤头',
  gauntlet: '拳套',
  ornament: '饰物',
  grip: '弓身',
  string: '弓弦',
  'lower limb': '下弓臂',
  'upper limb': '上弓臂',
  pouch: '镖袋',
  stars: '飞镖',
  disc: '圆盘',
  boot: '靴子',
  chain: '链条',
  guard: '护手',
  subcortex: '下皮层',
  cerebrum: '头部',
  carapace: '外壳',
  harness: '外甲',
  wings: '机翼',
  band: '项圈带',
  buckle: '项圈扣',
  collar: '项圈'
};

function formatPartLabel(partEn = '', fullZh = '', setNameZh = '') {
  const key = String(partEn).trim().toLowerCase();
  if (PART_LABEL_ZH[key]) return PART_LABEL_ZH[key];
  if (setNameZh && fullZh && fullZh.startsWith(setNameZh)) {
    const tail = fullZh.slice(setNameZh.length).trim();
    if (tail) return tail;
  }
  return partEn || fullZh;
}

export function getRequiredPartCount(itemKey = '', explicitRequired = null) {
  if (Number.isFinite(explicitRequired) && explicitRequired >= 0) return explicitRequired;
  return DOUBLE_PARTS.has(itemKey) ? 2 : 1;
}

/**
 * 返回非遗物直接掉落的额外 Prime 装备与双持手枪成品条目（用于补齐库存清单中文名、弹窗反查与图鉴覆盖）
 */
export function getExtraPrimeItems() {
  const extra = {};
  const EXTRA_PRIME_RECIPES = [
    ['Galariak', '加拉亚', [['blade', 'Blade', '刀刃'], ['handle', 'Handle', '握柄']]],
    ['Sagek', '杀格', [['receiver', 'Receiver', '枪机'], ['barrel', 'Barrel', '枪管']]]
  ];
  for (const [base, zh, comps] of EXTRA_PRIME_RECIPES) {
    const bpKey = `${base.toLowerCase()}_prime_blueprint`;
    extra[bpKey] = {
      name: `${base} Prime Blueprint`,
      zhName: `${zh} Prime 蓝图`,
      zhSource: '内置配方补齐',
      marketSlug: bpKey,
      relics: []
    };
    for (const [ck, cEn, cZh] of comps) {
      const k = `${base.toLowerCase()}_prime_${ck}`;
      extra[k] = {
        name: `${base} Prime ${cEn}`,
        zhName: `${zh} Prime ${cZh}`,
        zhSource: '内置配方补齐',
        marketSlug: k,
        relics: []
      };
      const subBpKey = `${k}_blueprint`;
      extra[subBpKey] = {
        name: `${base} Prime ${cEn} Blueprint`,
        zhName: `${zh} Prime ${cZh} 蓝图`,
        zhSource: '内置配方补齐',
        marketSlug: subBpKey,
        optional: true,
        relics: []
      };
    }
  }

  for (const [base, zh] of DUAL_PISTOL_RECIPES) {
    const dualEn = `Ak${base.toLowerCase()} Prime`;
    const itemKey = `ak${base.toLowerCase()}_prime_pistol`;
    extra[itemKey] = {
      name: `${dualEn} ${base} Prime`,
      zhName: `${dualEn} ${zh} Prime 成品`,
      zhSource: '双持配方补齐',
      shortLabel: `${zh} Prime 成品`,
      requiredCount: 2,
      marketSlug: '',
      relics: []
    };
  }
  return extra;
}

/**
 * 从 relics.json 的 items 字典自动聚合全量 Prime 装备套装目录（含 49 项双部件与 4 种双持武器配方）
 */
export function buildPrimeSetsCatalog(items = {}) {
  const mergedItems = { ...getExtraPrimeItems(), ...(items || {}) };

  const map = new Map();

  for (const [itemKey, item] of Object.entries(mergedItems)) {
    if (!item || typeof item.name !== 'string' || item.optional) continue;
    const match = item.name.match(/^(.+?\s+Prime)\s+(.+)$/i);
    if (!match) continue;

    const setNameEn = match[1].trim();
    const partEn = match[2].trim();
    const setId = setNameEn.toLowerCase().replace(/[^a-z0-9]+/g, '_');

    let extractedZhPrefix = '';
    if (!item.shortLabel && typeof item.zhName === 'string' && /Prime/i.test(item.zhName)) {
      const mZh = item.zhName.match(/^(.+?Prime)/i);
      if (mZh) extractedZhPrefix = mZh[1].trim();
    }

    if (!map.has(setId)) {
      map.set(setId, {
        id: setId,
        nameEn: setNameEn,
        nameZh: extractedZhPrefix || setNameEn,
        parts: []
      });
    }

    const entry = map.get(setId);
    if (extractedZhPrefix && entry.nameZh === entry.nameEn) {
      entry.nameZh = extractedZhPrefix;
    }

    entry.parts.push({
      itemKey,
      nameEn: item.name,
      zhName: item.zhName || item.name,
      partEn,
      partLabel: item.shortLabel || formatPartLabel(partEn, item.zhName, entry.nameZh),
      requiredCount: getRequiredPartCount(itemKey, item.requiredCount),
      marketSlug: item.marketSlug || (item.shortLabel ? '' : itemKey),
      relics: Array.isArray(item.relics) ? item.relics : []
    });
  }

  const sets = [];
  for (const set of map.values()) {
    set.parts.forEach(p => {
      if (!p.partLabel || p.partLabel === p.partEn) {
        p.partLabel = formatPartLabel(p.partEn, p.zhName, set.nameZh);
      }
    });
    set.parts.sort((a, b) => {
      const aBp = a.partEn.toLowerCase() === 'blueprint' ? 0 : 1;
      const bBp = b.partEn.toLowerCase() === 'blueprint' ? 0 : 1;
      if (aBp !== bBp) return aBp - bBp;
      return a.partEn.localeCompare(b.partEn);
    });
    sets.push(set);
  }

  sets.sort((a, b) => a.nameZh.localeCompare(b.nameZh, 'zh-Hans-CN'));
  return sets;
}

/**
 * 汇总 Prime 收集计划：支持按“实际需求件数”精确计算（多余蓝图不抵消缺刀刃）、自动识别已有部件的装备、排除已制作/已满级装备
 */
export function computePrimePlanSummary({
  targetSetIds = [],
  setsCatalog = [],
  inventorySnapshot,
  craftedStates = {}, // { [setId]: 'crafted' | 'mastered' }
  showOwnedAuto = false,
  prices = {},
  priceType = 'sellMin',
  onlyOwnedRelics = false,
  obtainableOnly = false,
  vendorRelics = null
}) {
  const byId = new Map(setsCatalog.map(s => [s.id, s]));
  const idSet = new Set(targetSetIds);

  // 自动收集所有“库存中已有至少 1 个部件”的 Prime 套装
  if (showOwnedAuto) {
    for (const set of setsCatalog) {
      if (set.parts.some(p => getEntryQuantity(inventorySnapshot, 'item', p.itemKey, '') > 0)) {
        idSet.add(set.id);
      }
    }
  }

  const targets = [];
  const missingParts = [];
  const relicHits = new Map();

  for (const id of idSet) {
    const set = byId.get(id);
    if (!set) continue;

    const craftedStatus = craftedStates?.[id] || '';
    const isCraftedOrMastered = craftedStatus === 'crafted' || craftedStatus === 'mastered' || craftedStatus === 'xp_done';

    let requiredTotalPieces = 0;
    let ownedEffectivePieces = 0;

    const partsWithOwned = set.parts.map(part => {
      const qty = getEntryQuantity(inventorySnapshot, 'item', part.itemKey, '');
      const req = part.requiredCount ?? 1;
      const effectiveOwned = Math.min(qty, req); // 多余部件绝不抵消其他缺件
      const missingQty = isCraftedOrMastered ? 0 : Math.max(0, req - qty);
      const owned = isCraftedOrMastered || qty >= req;
      const price = part.marketSlug ? getItemPrice(part.marketSlug, null, prices, priceType) : null;

      requiredTotalPieces += req;
      ownedEffectivePieces += isCraftedOrMastered ? req : effectiveOwned;

      return { ...part, qty, requiredCount: req, missingQty, owned, price };
    });

    const missingTotalPieces = isCraftedOrMastered ? 0 : Math.max(0, requiredTotalPieces - ownedEffectivePieces);

    targets.push({
      ...set,
      parts: partsWithOwned,
      ownedCount: ownedEffectivePieces,
      totalCount: requiredTotalPieces,
      missingPieces: missingTotalPieces,
      craftedStatus,
      isExplicitTarget: targetSetIds.includes(id),
      completed: isCraftedOrMastered || (requiredTotalPieces > 0 && missingTotalPieces === 0),
      nearComplete: !isCraftedOrMastered && missingTotalPieces === 1
    });

    if (isCraftedOrMastered) continue;

    for (const part of partsWithOwned) {
      if (part.missingQty <= 0) continue;
      missingParts.push({
        setId: set.id,
        setNameZh: set.nameZh,
        setNameEn: set.nameEn,
        itemKey: part.itemKey,
        partLabel: part.partLabel,
        zhName: part.zhName,
        nameEn: part.nameEn,
        qty: part.qty,
        requiredCount: part.requiredCount,
        missingQty: part.missingQty,
        price: part.price
      });

      for (const rel of part.relics) {
        const ownedSummary = getEntityOwnedSummary(inventorySnapshot, 'relic', rel.relicId);
        const vendorInfo = vendorRelics instanceof Map
          ? vendorRelics.get(rel.relicId)
          : (vendorRelics && typeof vendorRelics === 'object' ? vendorRelics[rel.relicId] : null);
        const isVendorAvailable = Boolean(vendorInfo?.label);
        if (onlyOwnedRelics && ownedSummary.total <= 0) continue;
        if (obtainableOnly && rel.vaulted && !rel.unlisted && !isVendorAvailable) continue;

        if (!relicHits.has(rel.relicId)) {
          relicHits.set(rel.relicId, {
            relicId: rel.relicId,
            relicZhName: rel.relicZhName,
            relicName: rel.relicName,
            tier: rel.tier,
            vaulted: Boolean(rel.vaulted),
            unlisted: Boolean(rel.unlisted),
            vendorLabel: vendorInfo?.label || '',
            vendorCost: vendorInfo?.costText || '',
            ownedTotal: ownedSummary.total,
            drops: []
          });
        }
        relicHits.get(rel.relicId).drops.push({
          setId: set.id,
          itemKey: part.itemKey,
          setNameZh: set.nameZh,
          partLabel: part.partLabel,
          rarity: rel.rarity,
          missingQty: part.missingQty,
          intact: rel.chances?.intact ?? null,
          radiant: rel.chances?.radiant ?? null
        });
      }
    }
  }

  // 排序：未齐套且缺件最少的排最前（如“缺 1 件”置顶），其次按已拥有进度降序，已齐套/已制作排后
  targets.sort((a, b) => {
    const aRank = a.completed ? 2 : (a.ownedCount > 0 ? 0 : 1);
    const bRank = b.completed ? 2 : (b.ownedCount > 0 ? 0 : 1);
    if (aRank !== bRank) return aRank - bRank;
    if (!a.completed && !b.completed) {
      if (a.missingPieces !== b.missingPieces) return a.missingPieces - b.missingPieces;
      if (b.ownedCount !== a.ownedCount) return b.ownedCount - a.ownedCount;
    }
    return a.nameZh.localeCompare(b.nameZh, 'zh-Hans-CN');
  });

  const recommendedRelics = [...relicHits.values()].sort((a, b) => {
    if (b.drops.length !== a.drops.length) return b.drops.length - a.drops.length;
    if ((b.ownedTotal > 0 ? 1 : 0) !== (a.ownedTotal > 0 ? 1 : 0)) return b.ownedTotal - a.ownedTotal;
    const aAvail = !a.vaulted || a.unlisted || Boolean(a.vendorLabel);
    const bAvail = !b.vaulted || b.unlisted || Boolean(b.vendorLabel);
    if (aAvail !== bAvail) return aAvail ? -1 : 1;
    return a.relicName.localeCompare(b.relicName, undefined, { numeric: true });
  });

  missingParts.sort((a, b) => (b.price ?? -1) - (a.price ?? -1));

  return {
    targets,
    nearCount: targets.filter(t => t.nearComplete).length,
    missingParts,
    recommendedRelics
  };
}

/**
 * 兼容导入旧版 chatgpt.site 导出的备份 JSON（format: "wf-relic-cn-inventory"）
 * 将 { targets, parts, relics, counts } 转换为新版统一库存快照 + primePlanTargets
 */
export function convertLegacyChatgptBackup(parsedJson, baseSnapshot, setsCatalog = []) {
  const inv = parsedJson?.format === 'wf-relic-cn-inventory' ? parsedJson.inventory : parsedJson;
  if (!inv || typeof inv !== 'object' || (!Array.isArray(inv.targets) && !Array.isArray(inv.parts) && !Array.isArray(inv.relics))) {
    return null;
  }

  const byEnLower = new Map(setsCatalog.map(s => [s.nameEn.toLowerCase(), s.id]));
  const byId = new Set(setsCatalog.map(s => s.id));
  const counts = inv.counts && typeof inv.counts === 'object' ? inv.counts : {};

  let snap = baseSnapshot;
  let importedParts = 0;
  let importedRelics = 0;

  // 1. 导入部件数量（parts + counts）
  const partIds = new Set([...(Array.isArray(inv.parts) ? inv.parts : [])]);
  for (const [id, qty] of Object.entries(counts)) {
    if (Number.isFinite(Number(qty)) && Number(qty) > 0 && !(Array.isArray(inv.relics) && inv.relics.includes(id))) {
      partIds.add(id);
    }
  }
  for (const partId of partIds) {
    const qty = Math.max(1, Math.floor(Number(counts[partId]) || 1));
    snap = setEntryQuantity(snap, {
      kind: 'item',
      id: partId,
      variant: '',
      qty,
      deviceLabel: '旧版备份导入'
    });
    importedParts++;
  }

  // 2. 导入遗物数量
  for (const relicId of (Array.isArray(inv.relics) ? inv.relics : [])) {
    const qty = Math.max(1, Math.floor(Number(counts[relicId]) || 1));
    snap = setEntryQuantity(snap, {
      kind: 'relic',
      id: relicId,
      variant: 'intact',
      qty,
      deviceLabel: '旧版备份导入'
    });
    importedRelics++;
  }

  // 3. 转换收集目标名称 ("Glaive Prime" -> "glaive_prime")
  const targetIds = [];
  for (const rawTarget of (Array.isArray(inv.targets) ? inv.targets : [])) {
    const clean = String(rawTarget || '').trim();
    const mapped = byId.has(clean)
      ? clean
      : (byEnLower.get(clean.toLowerCase()) || clean.toLowerCase().replace(/[^a-z0-9]+/g, '_'));
    if (mapped && !targetIds.includes(mapped)) {
      targetIds.push(mapped);
    }
  }

  return {
    snapshot: snap,
    targetIds,
    stats: {
      targets: targetIds.length,
      parts: importedParts,
      relics: importedRelics
    }
  };
}
