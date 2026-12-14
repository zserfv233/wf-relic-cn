/**
 * js/lib/prime-planner.js
 * Prime 收集计划与裂缝结算缺件小抄纯函数核心模块
 * 直接复用 data/relics.json 的 items 与统一库存快照，实现部件持有联动
 */

import { getEntryQuantity, getEntityOwnedSummary } from './inventory.js';
import { getItemPrice } from './calculations.js';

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

/**
 * 从 relics.json 的 items 字典自动聚合全量 Prime 装备套装目录
 */
export function buildPrimeSetsCatalog(items = {}) {
  const map = new Map();

  for (const [itemKey, item] of Object.entries(items || {})) {
    if (!item || typeof item.name !== 'string') continue;
    const match = item.name.match(/^(.+?\s+Prime)\s+(.+)$/i);
    if (!match) continue;

    const setNameEn = match[1].trim();
    const partEn = match[2].trim();
    const setId = setNameEn.toLowerCase().replace(/[^a-z0-9]+/g, '_');

    // 从该套装的中文名中提取中文前缀（排除像“连接器”这类缺失前缀的条目）
    let extractedZhPrefix = '';
    if (typeof item.zhName === 'string' && /Prime/i.test(item.zhName)) {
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
      partLabel: formatPartLabel(partEn, item.zhName, entry.nameZh),
      marketSlug: item.marketSlug || itemKey,
      relics: Array.isArray(item.relics) ? item.relics : []
    });
  }

  // 二次修正所有部件中文简标并排序（蓝图优先，其次按名称）
  const sets = [];
  for (const set of map.values()) {
    set.parts.forEach(p => {
      p.partLabel = formatPartLabel(p.partEn, p.zhName, set.nameZh);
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
 * 汇总目标 Prime 套装的缺件清单、对应推荐遗物与裂缝结算小抄
 */
export function computePrimePlanSummary({
  targetSetIds = [],
  setsCatalog = [],
  inventorySnapshot,
  prices = {},
  priceType = 'sellMin',
  onlyOwnedRelics = false,
  obtainableOnly = false
}) {
  const byId = new Map(setsCatalog.map(s => [s.id, s]));
  const targets = [];
  const missingParts = [];
  const relicHits = new Map();

  for (const id of targetSetIds) {
    const set = byId.get(id);
    if (!set) continue;

    const partsWithOwned = set.parts.map(part => {
      const qty = getEntryQuantity(inventorySnapshot, 'item', part.itemKey, '');
      const owned = qty > 0;
      const price = part.marketSlug ? getItemPrice(part.marketSlug, null, prices, priceType) : null;
      return { ...part, qty, owned, price };
    });

    const ownedCount = partsWithOwned.filter(p => p.owned).length;
    const totalCount = partsWithOwned.length;
    targets.push({
      ...set,
      parts: partsWithOwned,
      ownedCount,
      totalCount,
      completed: totalCount > 0 && ownedCount === totalCount,
      nearComplete: totalCount > 0 && totalCount - ownedCount === 1
    });

    for (const part of partsWithOwned) {
      if (part.owned) continue;
      missingParts.push({
        setId: set.id,
        setNameZh: set.nameZh,
        setNameEn: set.nameEn,
        itemKey: part.itemKey,
        partLabel: part.partLabel,
        zhName: part.zhName,
        nameEn: part.nameEn,
        price: part.price
      });

      for (const rel of part.relics) {
        const ownedSummary = getEntityOwnedSummary(inventorySnapshot, 'relic', rel.relicId);
        if (onlyOwnedRelics && ownedSummary.total <= 0) continue;
        if (obtainableOnly && rel.vaulted && !rel.unlisted) continue;

        if (!relicHits.has(rel.relicId)) {
          relicHits.set(rel.relicId, {
            relicId: rel.relicId,
            relicZhName: rel.relicZhName,
            relicName: rel.relicName,
            tier: rel.tier,
            vaulted: Boolean(rel.vaulted),
            unlisted: Boolean(rel.unlisted),
            ownedTotal: ownedSummary.total,
            drops: []
          });
        }
        relicHits.get(rel.relicId).drops.push({
          setNameZh: set.nameZh,
          partLabel: part.partLabel,
          rarity: rel.rarity,
          intact: rel.chances?.intact ?? null,
          radiant: rel.chances?.radiant ?? null
        });
      }
    }
  }

  const recommendedRelics = [...relicHits.values()].sort((a, b) => {
    if (b.drops.length !== a.drops.length) return b.drops.length - a.drops.length;
    if ((b.ownedTotal > 0 ? 1 : 0) !== (a.ownedTotal > 0 ? 1 : 0)) return b.ownedTotal - a.ownedTotal;
    if (a.vaulted !== b.vaulted) return a.vaulted ? 1 : -1;
    return a.relicName.localeCompare(b.relicName, undefined, { numeric: true });
  });

  // 裂缝结算小抄按白金价值降序（方便结算 15 秒内优先选高价缺件）
  missingParts.sort((a, b) => (b.price ?? -1) - (a.price ?? -1));

  return {
    targets,
    missingParts,
    recommendedRelics
  };
}
