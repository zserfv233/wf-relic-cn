/**
 * js/lib/inventory.js
 * 库存数据模型、逐条目 LWW 无冲突合并 (CRDT)、组合估值计算与双重本地持久化 (LocalStorage + IndexedDB)
 * 纯函数可同时运行于浏览器与 Cloudflare Worker / Node.js 测试环境
 */

import {
  calculateExpectedValue,
  getPriceEntry,
  isUntradeableItem
} from './calculations.js';

export const INVENTORY_SCHEMA_VERSION = 1;
export const VALID_KINDS = new Set(['relic', 'item', 'arcane', 'riven', 'mod']);
export const RELIC_REFINEMENTS = ['intact', 'exceptional', 'flawless', 'radiant'];
export const REFINEMENT_LABELS_ZH = {
  intact: '完整',
  exceptional: '优良',
  flawless: '无暇',
  radiant: '光辉'
};

const TOMBSTONE_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90 天墓碑自动清理
const MAX_QTY = 999999;

/**
 * 规范化条目变体标识（遗物精炼档位 / 赋能与Mod等级）
 */
export function normalizeVariant(kind, variant = '') {
  const v = String(variant || '').trim().toLowerCase();
  if (kind === 'relic') {
    return RELIC_REFINEMENTS.includes(v) ? v : 'intact';
  }
  if (kind === 'arcane' || kind === 'mod') {
    if (/^r\d+$/.test(v)) return v;
    if (/^\d+$/.test(v)) return `r${v}`;
    return 'r0';
  }
  return '';
}

/**
 * 生成唯一库存键
 * 例如：relic:lith_a1:intact / item:nikana_prime_blueprint / arcane:arcane_energize:r5
 */
export function makeEntryKey(kind, id, variant = '') {
  const k = String(kind || '').trim().toLowerCase();
  const cleanId = String(id || '').trim();
  const normVar = normalizeVariant(k, variant);
  return normVar ? `${k}:${cleanId}:${normVar}` : `${k}:${cleanId}`;
}

/**
 * 解析库存键
 */
export function parseEntryKey(key) {
  if (!key || typeof key !== 'string') return null;
  const parts = key.split(':');
  if (parts.length < 2) return null;
  const kind = parts[0];
  if (!VALID_KINDS.has(kind)) return null;
  if (kind === 'relic' || kind === 'arcane' || kind === 'mod') {
    const variant = parts.length >= 3 ? parts[parts.length - 1] : '';
    const id = parts.length >= 3 ? parts.slice(1, -1).join(':') : parts[1];
    return { kind, id, variant: normalizeVariant(kind, variant) };
  }
  return { kind, id: parts.slice(1).join(':'), variant: '' };
}

/**
 * 生成随机设备标识
 */
export function generateDeviceId() {
  const bytes = new Uint8Array(6);
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  return 'dev_' + Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * 创建空库存快照
 */
export function createEmptySnapshot({ deviceId = '', deviceLabel = '', now = Date.now() } = {}) {
  return {
    schemaVersion: INVENTORY_SCHEMA_VERSION,
    updatedAt: now,
    deviceId: deviceId || generateDeviceId(),
    deviceLabel: deviceLabel || '',
    entries: {}
  };
}

/**
 * 校验并规范化任意快照数据（防御脏数据与旧格式）
 */
export function normalizeSnapshot(raw, { now = Date.now() } = {}) {
  if (!raw || typeof raw !== 'object') {
    return createEmptySnapshot({ now });
  }

  const entries = {};
  const rawEntries = raw.entries && typeof raw.entries === 'object' ? raw.entries : {};

  for (const [rawKey, entry] of Object.entries(rawEntries)) {
    if (!entry || typeof entry !== 'object') continue;
    const parsed = parseEntryKey(entry.key || rawKey);
    const kind = VALID_KINDS.has(entry.kind) ? entry.kind : parsed?.kind;
    const id = String(entry.id || parsed?.id || '').trim();
    if (!kind || !id) continue;

    const variant = normalizeVariant(kind, entry.variant ?? parsed?.variant ?? '');
    const key = makeEntryKey(kind, id, variant);
    const rawQty = Number(entry.qty);
    const qty = Number.isFinite(rawQty) && rawQty > 0
      ? Math.min(MAX_QTY, Math.floor(rawQty))
      : 0;
    const deleted = Boolean(entry.deleted) || qty === 0;
    const updatedAt = Number.isFinite(Number(entry.updatedAt)) && Number(entry.updatedAt) > 0
      ? Math.floor(Number(entry.updatedAt))
      : now;

    // 清理超过 90 天的真实时间戳删除墓碑（忽略单元测试合成的小整数时间戳）
    if (deleted && updatedAt > TOMBSTONE_TTL_MS && now - updatedAt > TOMBSTONE_TTL_MS) {
      continue;
    }

    const existing = entries[key];
    if (!existing || updatedAt > existing.updatedAt) {
      entries[key] = {
        key,
        kind,
        id,
        variant,
        qty: deleted ? 0 : qty,
        deleted,
        updatedAt
      };
    }
  }

  const snapUpdatedAt = Number.isFinite(Number(raw.updatedAt)) && Number(raw.updatedAt) > 0
    ? Math.floor(Number(raw.updatedAt))
    : now;

  return {
    schemaVersion: INVENTORY_SCHEMA_VERSION,
    updatedAt: snapUpdatedAt,
    deviceId: typeof raw.deviceId === 'string' && raw.deviceId ? raw.deviceId : generateDeviceId(),
    deviceLabel: typeof raw.deviceLabel === 'string' ? raw.deviceLabel.slice(0, 64) : '',
    entries
  };
}

/**
 * 设置单个库存条目的数量（不可变更新，自动单调递增时间戳确保新编辑胜出）
 */
export function setEntryQuantity(snapshot, { kind, id, variant = '', qty, now = Date.now(), deviceId, deviceLabel } = {}) {
  const base = normalizeSnapshot(snapshot, { now });
  if (!VALID_KINDS.has(kind) || !id) return base;

  const normVar = normalizeVariant(kind, variant);
  const key = makeEntryKey(kind, id, normVar);
  const cleanQty = Number.isFinite(Number(qty)) && Number(qty) > 0
    ? Math.min(MAX_QTY, Math.floor(Number(qty)))
    : 0;
  const prev = base.entries[key];

  // 若之前不存在且设 0，直接返回无需造墓碑
  if (!prev && cleanQty === 0) return base;
  // 若数量未发生变化且删除态一致，无需产生无意义版本变更
  if (prev && prev.qty === cleanQty && prev.deleted === (cleanQty === 0)) {
    return base;
  }

  const nextTs = Math.max(Math.floor(now), (prev?.updatedAt || 0) + 1);
  const nextEntries = {
    ...base.entries,
    [key]: {
      key,
      kind,
      id: String(id).trim(),
      variant: normVar,
      qty: cleanQty,
      deleted: cleanQty === 0,
      updatedAt: nextTs
    }
  };

  return {
    ...base,
    updatedAt: Math.max(base.updatedAt, nextTs),
    deviceId: deviceId || base.deviceId,
    deviceLabel: deviceLabel !== undefined ? deviceLabel : base.deviceLabel,
    entries: nextEntries
  };
}

/**
 * 增减单个库存条目的数量
 */
export function adjustEntryQuantity(snapshot, { kind, id, variant = '', delta = 1, now = Date.now(), deviceId, deviceLabel } = {}) {
  const base = normalizeSnapshot(snapshot, { now });
  const normVar = normalizeVariant(kind, variant);
  const key = makeEntryKey(kind, id, normVar);
  const currentQty = base.entries[key] && !base.entries[key].deleted ? base.entries[key].qty : 0;
  const nextQty = Math.max(0, Math.min(MAX_QTY, currentQty + Math.trunc(Number(delta) || 0)));
  return setEntryQuantity(base, { kind, id, variant: normVar, qty: nextQty, now, deviceId, deviceLabel });
}

/**
 * 清空全部有效库存（写入墓碑以便同步清空跨设备数据）
 */
export function clearAllInventory(snapshot, { now = Date.now(), deviceId, deviceLabel } = {}) {
  let next = normalizeSnapshot(snapshot, { now });
  let offset = 0;
  for (const entry of Object.values(next.entries)) {
    if (!entry.deleted && entry.qty > 0) {
      next = setEntryQuantity(next, {
        kind: entry.kind,
        id: entry.id,
        variant: entry.variant,
        qty: 0,
        now: now + (offset++),
        deviceId,
        deviceLabel
      });
    }
  }
  return next;
}

/**
 * 批量应用导入条目（截图识别 / 文本识别 / JSON 导入）
 * @param {Object} snapshot
 * @param {Array} items [{ kind, id, variant, qty }]
 * @param {Object} options { mode: 'add' | 'set' }
 */
export function applyBatchImport(snapshot, items = [], { mode = 'add', now = Date.now(), deviceId, deviceLabel } = {}) {
  let next = normalizeSnapshot(snapshot, { now });
  if (!Array.isArray(items) || items.length === 0) return next;

  // 先按同一 key 合并本次导入批次内部重复项
  const aggregated = new Map();
  for (const item of items) {
    if (!item || !VALID_KINDS.has(item.kind) || !item.id) continue;
    const qty = Math.floor(Number(item.qty) || 0);
    if (qty <= 0) continue;
    const variant = normalizeVariant(item.kind, item.variant);
    const key = makeEntryKey(item.kind, item.id, variant);
    const prev = aggregated.get(key);
    if (prev) {
      prev.qty = Math.min(MAX_QTY, prev.qty + qty);
    } else {
      aggregated.set(key, { kind: item.kind, id: String(item.id).trim(), variant, qty });
    }
  }

  let step = 0;
  for (const row of aggregated.values()) {
    const tick = now + (step++);
    if (mode === 'set') {
      next = setEntryQuantity(next, { ...row, now: tick, deviceId, deviceLabel });
    } else {
      next = adjustEntryQuantity(next, {
        kind: row.kind,
        id: row.id,
        variant: row.variant,
        delta: row.qty,
        now: tick,
        deviceId,
        deviceLabel
      });
    }
  }
  return next;
}

/**
 * 逐条目 LWW (Last-Write-Wins) 无冲突合并两份快照
 * 手机改了古纪 A1、电脑改了后纪 S3，合并后两边改动完整保留；删除墓碑按时间戳精确传播
 */
export function mergeInventorySnapshots(localRaw, remoteRaw, { now = Date.now() } = {}) {
  const local = normalizeSnapshot(localRaw, { now });
  const remote = normalizeSnapshot(remoteRaw, { now });

  const allKeys = new Set([
    ...Object.keys(local.entries),
    ...Object.keys(remote.entries)
  ]);

  const mergedEntries = {};
  let changedLocal = false;   // 合并结果相比 local 是否有变化
  let changedRemote = false;  // 合并结果相比 remote 是否有变化
  let conflictsResolved = 0;

  const entryEquals = (a, b) => {
    if (!a || !b) return false;
    return a.qty === b.qty && a.deleted === b.deleted && a.updatedAt === b.updatedAt;
  };

  for (const key of allKeys) {
    const l = local.entries[key];
    const r = remote.entries[key];
    let winner;

    if (l && !r) {
      winner = l;
    } else if (!l && r) {
      winner = r;
    } else {
      if (l.qty !== r.qty || l.deleted !== r.deleted) {
        conflictsResolved++;
      }
      if (l.updatedAt > r.updatedAt) {
        winner = l;
      } else if (r.updatedAt > l.updatedAt) {
        winner = r;
      } else {
        // 极端同毫秒冲突确定性决胜：非删除优先，再取较大数量
        if (l.deleted !== r.deleted) {
          winner = l.deleted ? r : l;
        } else {
          winner = l.qty >= r.qty ? l : r;
        }
      }
    }

    mergedEntries[key] = { ...winner };
    if (!entryEquals(winner, l)) changedLocal = true;
    if (!entryEquals(winner, r)) changedRemote = true;
  }

  const mergedUpdatedAt = Math.max(local.updatedAt || 0, remote.updatedAt || 0);

  return {
    snapshot: {
      schemaVersion: INVENTORY_SCHEMA_VERSION,
      updatedAt: mergedUpdatedAt || now,
      deviceId: local.deviceId || remote.deviceId,
      deviceLabel: local.deviceLabel || remote.deviceLabel,
      entries: mergedEntries
    },
    changedLocal,
    changedRemote,
    conflictsResolved
  };
}

/**
 * 获取当前有效库存条目列表（过滤掉已删除或数量为 0 的墓碑）
 */
export function getActiveEntries(snapshot) {
  if (!snapshot?.entries) return [];
  return Object.values(snapshot.entries).filter(e => !e.deleted && e.qty > 0);
}

/**
 * 获取某个具体键的当前数量
 */
export function getEntryQuantity(snapshot, kind, id, variant = '') {
  if (!snapshot?.entries) return 0;
  const key = makeEntryKey(kind, id, variant);
  const entry = snapshot.entries[key];
  return entry && !entry.deleted ? entry.qty : 0;
}

/**
 * 获取同一实体（跨所有精炼档位/等级）的总拥有量与明细
 */
export function getEntityOwnedSummary(snapshot, kind, id) {
  if (!snapshot?.entries || !id) {
    return { total: 0, variants: {} };
  }
  const prefix = `${kind}:${id}`;
  let total = 0;
  const variants = {};
  for (const entry of Object.values(snapshot.entries)) {
    if (entry.deleted || entry.qty <= 0) continue;
    if (entry.kind === kind && entry.id === id) {
      total += entry.qty;
      variants[entry.variant || 'default'] = entry.qty;
    } else if (entry.key === prefix) {
      total += entry.qty;
      variants.default = entry.qty;
    }
  }
  return { total, variants };
}

/**
 * 构建用于估值与元数据查询的字典目录
 */
export function buildCatalogLookup({ relics = [], items = {}, arcanes = [], rivens = [], mods = [] } = {}) {
  const relicsMap = new Map(relics.map(r => [r.id, r]));
  const itemsMap = new Map(Object.entries(items));
  const arcanesMap = new Map(arcanes.map(a => [a.slug || a.id, a]));
  const rivensMap = new Map(rivens.map(r => [r.slug || r.id, r]));
  const modsMap = new Map(mods.map(m => [m.slug || m.id, m]));
  return { relicsMap, itemsMap, arcanesMap, rivensMap, modsMap };
}

/**
 * 计算全量库存的白金估值、分类汇总与条目详情
 */
export function calculateInventoryValuation(snapshot, catalog, prices = {}) {
  const active = getActiveEntries(snapshot);
  const categories = {
    relic: { count: 0, distinct: 0, sellTotal: 0, buyTotal: 0 },
    item: { count: 0, distinct: 0, sellTotal: 0, buyTotal: 0 },
    arcane: { count: 0, distinct: 0, sellTotal: 0, buyTotal: 0 },
    riven: { count: 0, distinct: 0, sellTotal: 0, buyTotal: 0 },
    mod: { count: 0, distinct: 0, sellTotal: 0, buyTotal: 0 }
  };

  let totalPieces = 0;
  let totalSell = 0;
  let totalBuy = 0;
  let unpricedEntries = 0;

  const detailedItems = active.map(entry => {
    const { kind, id, variant, qty } = entry;
    let zhName = id;
    let enName = id;
    let variantLabel = '';
    let unitSell = null;
    let unitBuy = null;
    let priceEntry = null;
    let meta = null;
    let isExpectedVal = false;
    let vaulted = false;

    if (kind === 'relic') {
      meta = catalog?.relicsMap?.get(id) || null;
      const ref = RELIC_REFINEMENTS.includes(variant) ? variant : 'intact';
      variantLabel = REFINEMENT_LABELS_ZH[ref] || '完整';
      isExpectedVal = true;
      if (meta) {
        zhName = meta.zhName || meta.name;
        enName = meta.name;
        vaulted = Boolean(meta.vaulted && !meta.unlisted);
        const evSell = calculateExpectedValue(meta.rewards, prices, { priceType: 'sellMin', refinement: ref });
        const evBuy = calculateExpectedValue(meta.rewards, prices, { priceType: 'buyMax', refinement: ref });
        unitSell = evSell.expectedValueRaw !== null ? Number(evSell.expectedValueRaw.toFixed(2)) : null;
        unitBuy = evBuy.expectedValueRaw !== null ? Number(evBuy.expectedValueRaw.toFixed(2)) : null;
      }
    } else if (kind === 'item') {
      meta = catalog?.itemsMap?.get(id) || null;
      if (meta) {
        zhName = meta.zhName || meta.name;
        enName = meta.name;
      }
      const slug = meta?.marketSlug || id;
      if (isUntradeableItem(meta || { slug })) {
        unitSell = 0;
        unitBuy = 0;
      } else {
        priceEntry = getPriceEntry(slug, null, prices);
        unitSell = priceEntry?.sellMin ?? null;
        unitBuy = priceEntry?.buyMax ?? null;
      }
    } else if (kind === 'arcane') {
      meta = catalog?.arcanesMap?.get(id) || null;
      const rankNum = /^r(\d+)$/.test(variant) ? Number(variant.slice(1)) : 0;
      variantLabel = rankNum > 0 ? `满级 (R${rankNum})` : '0 级 (R0)';
      if (meta) {
        zhName = meta.zhName || meta.name;
        enName = meta.name;
      }
      priceEntry = getPriceEntry(id, rankNum, prices);
      unitSell = priceEntry?.sellMin ?? null;
      unitBuy = priceEntry?.buyMax ?? null;
    } else if (kind === 'riven') {
      meta = catalog?.rivensMap?.get(id) || null;
      variantLabel = '未揭开';
      if (meta) {
        zhName = meta.zhName || meta.name;
        enName = meta.name;
      }
      priceEntry = getPriceEntry(id, null, prices);
      unitSell = priceEntry?.sellMin ?? null;
      unitBuy = priceEntry?.buyMax ?? null;
    } else if (kind === 'mod') {
      meta = catalog?.modsMap?.get(id) || null;
      const rankNum = /^r(\d+)$/.test(variant) ? Number(variant.slice(1)) : 0;
      variantLabel = rankNum > 0 ? `满级 (R${rankNum})` : '0 级 (R0)';
      if (meta) {
        zhName = meta.zhName || meta.name;
        enName = meta.name;
      }
      priceEntry = getPriceEntry(id, rankNum, prices);
      unitSell = priceEntry?.sellMin ?? null;
      unitBuy = priceEntry?.buyMax ?? null;
    }

    const subtotalSell = typeof unitSell === 'number' ? Number((unitSell * qty).toFixed(2)) : null;
    const subtotalBuy = typeof unitBuy === 'number' ? Number((unitBuy * qty).toFixed(2)) : null;

    totalPieces += qty;
    if (categories[kind]) {
      categories[kind].count += qty;
      categories[kind].distinct += 1;
      if (subtotalSell !== null) categories[kind].sellTotal += subtotalSell;
      if (subtotalBuy !== null) categories[kind].buyTotal += subtotalBuy;
    }
    if (subtotalSell !== null) totalSell += subtotalSell;
    if (subtotalBuy !== null) totalBuy += subtotalBuy;
    if (unitSell === null && unitBuy === null) unpricedEntries += 1;

    return {
      ...entry,
      zhName,
      enName,
      variantLabel,
      vaulted,
      isExpectedVal,
      priceEntry,
      unitSell,
      unitBuy,
      subtotalSell,
      subtotalBuy,
      maxRank: meta?.maxRank ?? null
    };
  });

  for (const cat of Object.values(categories)) {
    cat.sellTotal = Number(cat.sellTotal.toFixed(2));
    cat.buyTotal = Number(cat.buyTotal.toFixed(2));
  }

  return {
    totalPieces,
    distinctCount: active.length,
    totalSell: Number(totalSell.toFixed(2)),
    totalBuy: Number(totalBuy.toFixed(2)),
    unpricedEntries,
    categories,
    items: detailedItems
  };
}

/* ==========================================================================
   浏览器双重本地存储引擎 (LocalStorage + IndexedDB)
   ========================================================================== */

const LS_INVENTORY_KEY = 'wf_relic_cn_inventory_v1';
const IDB_NAME = 'wf_relic_cn_storage';
const IDB_STORE = 'kv';

function openIdb() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbGet(key) {
  const db = await openIdb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbSet(key, val) {
  const db = await openIdb();
  if (!db) return false;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(val, key);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

export class InventoryLocalStore {
  constructor({ storageKey = LS_INVENTORY_KEY } = {}) {
    this.storageKey = storageKey;
  }

  loadSync() {
    try {
      if (typeof localStorage === 'undefined') return createEmptySnapshot();
      const raw = localStorage.getItem(this.storageKey);
      if (!raw) return createEmptySnapshot();
      return normalizeSnapshot(JSON.parse(raw));
    } catch {
      return createEmptySnapshot();
    }
  }

  async load() {
    const lsSnap = this.loadSync();
    const idbRaw = await idbGet(this.storageKey);
    if (!idbRaw) return lsSnap;
    const { snapshot } = mergeInventorySnapshots(lsSnap, idbRaw);
    this.saveSync(snapshot);
    return snapshot;
  }

  saveSync(snapshot) {
    const norm = normalizeSnapshot(snapshot);
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(this.storageKey, JSON.stringify(norm));
      }
    } catch {
      // 忽略配额或隐私模式异常
    }
    return norm;
  }

  async save(snapshot) {
    const norm = this.saveSync(snapshot);
    await idbSet(this.storageKey, norm);
    return norm;
  }
}
