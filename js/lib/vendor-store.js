/**
 * js/lib/vendor-store.js
 * P2-05 & P3-03：瓦奇娅（Prime 重生）与虚空商人分来源状态管理（防相互覆盖、防过期无提示显示、防旧响应覆盖新响应）
 * P2-06：物品详情弹窗遗物排序（持有 -> 可兑换 -> 可刷 -> 特殊来源 -> 已入库，支持用户切换排序模式）
 */

import { getEntityOwnedSummary } from './inventory.js';

export function parseRelicIdFromName(rawName = '') {
  const m = String(rawName || '').match(/\b(Lith|Meso|Neo|Axi|Requiem|Vanguard)\s+([A-Z0-9]+)\b/i);
  return m ? `${m[1].toLowerCase()}_${m[2].toLowerCase()}` : '';
}

export function extractProjectionKey(uniqueName = '') {
  const tail = String(uniqueName || '').split('/').pop() || '';
  if (!/VoidProjection|Projection/i.test(tail)) return '';
  return tail.replace(/(Bronze|Silver|Gold|Platinum)$/i, '').toLowerCase();
}

function parseExpiryMs(isoOrMs) {
  if (!isoOrMs) return null;
  const ms = typeof isoOrMs === 'number' ? isoOrMs : new Date(isoOrMs).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/**
 * 兼容 api.warframestat.us/pc/voidTrader 取消 active 布尔字段后的真实到站判定
 */
export function isBaroActive(vt, now = Date.now()) {
  if (!vt || typeof vt !== 'object') return false;
  if (typeof vt.active === 'boolean') return vt.active;
  if (Array.isArray(vt.inventory) && vt.inventory.length > 0) return true;
  const actMs = parseExpiryMs(vt.activation);
  const expMs = parseExpiryMs(vt.expiry);
  return Boolean(actMs !== null && expMs !== null && now >= actMs && now < expMs);
}

export function createVendorStoreState() {
  return {
    sources: {
      varzia: { relics: {}, updatedAt: 0, expiryMs: null, status: 'idle', seq: -1, lastError: '' },
      baro: { relics: {}, updatedAt: 0, expiryMs: null, active: false, status: 'idle', seq: -1, lastError: '' }
    }
  };
}

/**
 * 从站内 data/resurgence.json 初始化分来源缓存
 */
export function applyCachedResurgence(store, localData, { now = Date.now() } = {}) {
  if (!store?.sources || !localData || typeof localData !== 'object') return false;

  const varziaRelics = {};
  const baroRelics = {};
  if (localData.sources?.varzia?.relics && typeof localData.sources.varzia.relics === 'object') {
    for (const [relicId, info] of Object.entries(localData.sources.varzia.relics)) {
      if (relicId && info?.label) varziaRelics[relicId] = { ...info, source: 'varzia' };
    }
  }
  if (localData.sources?.baro?.relics && typeof localData.sources.baro.relics === 'object') {
    for (const [relicId, info] of Object.entries(localData.sources.baro.relics)) {
      if (relicId && info?.label) baroRelics[relicId] = { ...info, source: 'baro' };
    }
  }
  if (Object.keys(varziaRelics).length === 0 && Object.keys(baroRelics).length === 0) {
    for (const [relicId, info] of Object.entries(localData.relics || {})) {
      if (!relicId || !info?.label) continue;
      if (info.source === 'baro') baroRelics[relicId] = { ...info };
      else varziaRelics[relicId] = { ...info, source: info.source || 'varzia' };
    }
  }

  const varziaExpiryMs = parseExpiryMs(localData.sources?.varzia?.expiry ?? localData.varziaExpiry);
  const baroExpiryMs = parseExpiryMs(localData.sources?.baro?.expiry ?? localData.baroExpiry);
  const baseUpdatedMs = parseExpiryMs(localData.updatedAt) || now;

  if (store.sources.varzia.seq < 0) {
    store.sources.varzia.relics = varziaRelics;
    store.sources.varzia.updatedAt = parseExpiryMs(localData.sources?.varzia?.updatedAt) || baseUpdatedMs;
    store.sources.varzia.expiryMs = varziaExpiryMs;
    store.sources.varzia.status = varziaExpiryMs && varziaExpiryMs <= now ? 'expired' : 'ok';
  }
  if (store.sources.baro.seq < 0) {
    store.sources.baro.relics = baroRelics;
    store.sources.baro.active = Boolean(localData.sources?.baro?.active ?? localData.baroActive);
    store.sources.baro.updatedAt = parseExpiryMs(localData.sources?.baro?.updatedAt) || baseUpdatedMs;
    store.sources.baro.expiryMs = baroExpiryMs;
    store.sources.baro.status = baroExpiryMs && baroExpiryMs <= now ? 'expired' : 'ok';
  }
  return true;
}

/**
 * 分来源应用实时接口结果：
 * - 旧 seq 响应直接丢弃，防止慢响应覆盖新响应
 * - 单来源失败不清空自身未过期缓存，且绝不影响另一来源
 * - 单来源成功返回空表时仅清空该来源
 */
export function applyLiveSourceResult(store, sourceKey, result, projMap = {}, { now = Date.now(), seq = 0 } = {}) {
  const slot = store?.sources?.[sourceKey];
  if (!slot) return false;
  if (seq < slot.seq) return false; // 旧响应不得覆盖新响应

  slot.seq = seq;

  const resolveId = (item) => {
    const byName = parseRelicIdFromName(item?.item || '');
    if (byName) return byName;
    const pk = extractProjectionKey(item?.uniqueName || '');
    return pk ? (projMap?.[pk] || '') : '';
  };

  if (!result || !result.ok || !result.data || typeof result.data !== 'object') {
    slot.status = 'error';
    slot.lastError = result?.reason || 'fetch_failed';
    return false;
  }

  const data = result.data;
  if (sourceKey === 'varzia') {
    if (!Array.isArray(data.inventory)) {
      slot.status = 'error';
      slot.lastError = 'invalid_payload';
      return false;
    }
    const nextRelics = {};
    for (const item of data.inventory) {
      const id = resolveId(item);
      if (!id) continue;
      const aya = Number(item?.credits || 1);
      nextRelics[id] = {
        label: '瓦奇娅重生可换',
        source: 'varzia',
        costText: `${aya} 阿耶精华`
      };
    }
    const expMs = parseExpiryMs(data.expiry);
    slot.relics = nextRelics;
    slot.updatedAt = now;
    slot.expiryMs = expMs;
    slot.lastError = '';
    slot.status = expMs && expMs <= now ? 'expired' : 'ok';
    return true;
  }

  if (sourceKey === 'baro') {
    if (typeof data.active !== 'boolean' && !Array.isArray(data.inventory)) {
      slot.status = 'error';
      slot.lastError = 'invalid_payload';
      return false;
    }
    const nextRelics = {};
    const active = isBaroActive(data, now);
    if (active) {
      for (const item of (data.inventory || [])) {
        const id = resolveId(item);
        if (!id) continue;
        nextRelics[id] = {
          label: '虚空商人在售',
          source: 'baro',
          costText: item?.ducats ? `${item.ducats} 杜卡德金币` : '限时出售'
        };
      }
    }
    const expMs = parseExpiryMs(data.expiry);
    slot.relics = nextRelics;
    slot.active = active;
    slot.updatedAt = now;
    slot.expiryMs = expMs;
    slot.lastError = '';
    slot.status = expMs && expMs <= now ? 'expired' : 'ok';
    return true;
  }

  return false;
}

/**
 * 汇总当前有效（未过期）的在售遗物 Map
 */
export function getActiveVendorRelicsMap(store, { now = Date.now() } = {}) {
  const out = new Map();
  if (!store?.sources) return out;

  for (const sourceKey of ['varzia', 'baro']) {
    const slot = store.sources[sourceKey];
    if (!slot) continue;
    const isExpired = Boolean(slot.expiryMs && slot.expiryMs <= now);
    if (isExpired) {
      slot.status = 'expired';
      continue;
    }
    for (const [relicId, info] of Object.entries(slot.relics || {})) {
      if (!relicId || !info?.label) continue;
      const existing = out.get(relicId);
      if (existing && existing.source !== sourceKey) {
        const combinedCost = [existing.costText, info.costText].filter(Boolean).join(' / ');
        out.set(relicId, {
          ...existing,
          label: '瓦奇娅 / 虚空商人均在售',
          source: 'both',
          sources: [existing.source, sourceKey],
          costText: combinedCost,
          expiryMs: Math.min(existing.expiryMs || Infinity, slot.expiryMs || Infinity) === Infinity
            ? null
            : Math.min(existing.expiryMs || Infinity, slot.expiryMs || Infinity),
          stale: Boolean(existing.stale || slot.status === 'error')
        });
      } else {
        out.set(relicId, {
          ...info,
          source: sourceKey,
          sources: [sourceKey],
          expiryMs: slot.expiryMs || null,
          stale: slot.status === 'error'
        });
      }
    }
  }
  return out;
}

/**
 * 计算下一次商店到期的时间戳（用于单一定时器去重刷新）
 */
export function getNextVendorExpiryMs(store, { now = Date.now() } = {}) {
  const times = [];
  for (const key of ['varzia', 'baro']) {
    const exp = store?.sources?.[key]?.expiryMs;
    if (exp && exp > now) times.push(exp);
  }
  return times.length > 0 ? Math.min(...times) : null;
}

/**
 * P2-06：物品详情弹窗的遗物列表排序
 * 默认推荐排序优先级：0 已持有 -> 1 可兑换（瓦奇娅/奸商）-> 2 可刷取 -> 3 特殊来源 -> 4 已入库，同组按遗物自然名称升序
 * 也支持用户切换 'name' / 'rarity' 排序
 */
export function sortItemRelics(relics = [], {
  inventorySnapshot = null,
  liveVendorRelics = new Map(),
  sortMode = 'recommended'
} = {}) {
  const list = Array.isArray(relics) ? [...relics] : [];

  const rarityOrder = { Common: 0, Uncommon: 1, Rare: 2 };
  const getTier = (r) => {
    const owned = inventorySnapshot ? getEntityOwnedSummary(inventorySnapshot, 'relic', r.relicId).total : 0;
    if (owned > 0) return 0;
    const vendor = liveVendorRelics?.get?.(r.relicId);
    if (vendor?.label) return 1;
    if (!r.vaulted && !r.unlisted) return 2;
    if (r.unlisted) return 3;
    return 4;
  };

  return list.sort((a, b) => {
    if (sortMode === 'name') {
      return String(a.relicName || a.relicId || '').localeCompare(String(b.relicName || b.relicId || ''), undefined, { numeric: true });
    }
    if (sortMode === 'rarity') {
      const ra = rarityOrder[a.rarity] ?? 9;
      const rb = rarityOrder[b.rarity] ?? 9;
      if (ra !== rb) return ra - rb;
      return String(a.relicName || a.relicId || '').localeCompare(String(b.relicName || b.relicId || ''), undefined, { numeric: true });
    }

    // 默认推荐排序：持有 -> 可兑换 -> 可刷 -> 特殊来源 -> 已入库
    const ta = getTier(a);
    const tb = getTier(b);
    if (ta !== tb) return ta - tb;

    if (ta === 0) {
      const oa = getEntityOwnedSummary(inventorySnapshot, 'relic', a.relicId).total;
      const ob = getEntityOwnedSummary(inventorySnapshot, 'relic', b.relicId).total;
      if (ob !== oa) return ob - oa;
    }

    return String(a.relicName || a.relicId || '').localeCompare(String(b.relicName || b.relicId || ''), undefined, { numeric: true });
  });
}
