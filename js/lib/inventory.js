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
export const BACKUP_FORMAT_ID = 'wf-relic-cn-backup';
export const BACKUP_VERSION = 2;
export const VALID_KINDS = new Set(['relic', 'item', 'arcane', 'riven', 'mod']);
export const VALID_CRAFTED_STATES = new Set(['', 'crafted', 'mastered', 'xp_done']);
export const RELIC_REFINEMENTS = ['intact', 'exceptional', 'flawless', 'radiant'];
export const REFINEMENT_LABELS_ZH = {
  intact: '完整',
  exceptional: '优良',
  flawless: '无暇',
  radiant: '光辉'
};

export const TOMBSTONE_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 仅用于显式带水位线的墓碑压缩，默认不自动静默丢弃墓碑
const MAX_QTY = 999999;

/**
 * 确定性比较两个带时间戳、逻辑版本和设备标识的记录，返回值 > 0 表示 a 胜出，< 0 表示 b 胜出，0 表示完全一致
 * 严格满足交换律与幂等性，不依赖数量大小判断新旧
 */
function compareMetaOrder(a, b) {
  const aTs = Number(a?.updatedAt) || 0;
  const bTs = Number(b?.updatedAt) || 0;
  if (aTs !== bTs) return aTs - bTs;

  const aRev = Number(a?.rev) || 0;
  const bRev = Number(b?.rev) || 0;
  if (aRev !== bRev) return aRev - bRev;

  const aDev = String(a?.deviceId || '');
  const bDev = String(b?.deviceId || '');
  if (aDev !== bDev) return aDev > bDev ? 1 : -1;

  return 0;
}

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
export function createEmptySnapshot({ deviceId = '', deviceLabel = '', now = Date.now(), compactedBefore = 0 } = {}) {
  return {
    schemaVersion: INVENTORY_SCHEMA_VERSION,
    updatedAt: now,
    deviceId: deviceId || generateDeviceId(),
    deviceLabel: deviceLabel || '',
    compactedBefore: Number.isFinite(Number(compactedBefore)) && Number(compactedBefore) > 0 ? Math.floor(Number(compactedBefore)) : 0,
    entries: {}
  };
}

/**
 * 校验并规范化任意快照数据（防御脏数据与旧格式）
 * 注意：默认完整保留删除墓碑（不按 90 天静默丢弃），避免长期离线设备复活已清零物品；
 * 如需显式压缩墓碑，请使用 compactTombstones() 推进 compactedBefore 水位线。
 */
export function normalizeSnapshot(raw, { now = Date.now() } = {}) {
  if (!raw || typeof raw !== 'object') {
    return createEmptySnapshot({ now });
  }

  const snapDeviceId = typeof raw.deviceId === 'string' && raw.deviceId ? raw.deviceId : generateDeviceId();
  const compactedBefore = Number.isFinite(Number(raw.compactedBefore)) && Number(raw.compactedBefore) > 0
    ? Math.floor(Number(raw.compactedBefore))
    : 0;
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
      : 0;
    const rev = Number.isFinite(Number(entry.rev)) && Number(entry.rev) >= 0
      ? Math.floor(Number(entry.rev))
      : 1;
    const entryDeviceId = typeof entry.deviceId === 'string' ? entry.deviceId : snapDeviceId;

    const candidate = {
      key,
      kind,
      id,
      variant,
      qty: deleted ? 0 : qty,
      deleted,
      updatedAt,
      rev,
      deviceId: entryDeviceId
    };

    const existing = entries[key];
    if (!existing || compareMetaOrder(candidate, existing) > 0) {
      entries[key] = candidate;
    }
  }

  const snapUpdatedAt = Number.isFinite(Number(raw.updatedAt)) && Number(raw.updatedAt) > 0
    ? Math.floor(Number(raw.updatedAt))
    : now;

  return {
    schemaVersion: INVENTORY_SCHEMA_VERSION,
    updatedAt: snapUpdatedAt,
    deviceId: snapDeviceId,
    deviceLabel: typeof raw.deviceLabel === 'string' ? raw.deviceLabel.slice(0, 64) : '',
    compactedBefore,
    entries
  };
}

/**
 * 显式按确认水位线清理过旧墓碑，同时推进 compactedBefore，防止过旧离线设备在合并时复活旧条目
 */
export function compactTombstones(snapshot, { now = Date.now(), maxAgeMs = TOMBSTONE_TTL_MS } = {}) {
  const base = normalizeSnapshot(snapshot, { now });
  const cutoff = Math.max(0, Math.floor(now) - Math.max(0, Math.floor(maxAgeMs)));
  if (cutoff <= 0) return base;

  const nextEntries = {};
  let removedAny = false;
  for (const [key, entry] of Object.entries(base.entries)) {
    if (entry.deleted && entry.updatedAt <= cutoff) {
      removedAny = true;
      continue;
    }
    nextEntries[key] = { ...entry };
  }

  return {
    ...base,
    compactedBefore: removedAny ? Math.max(base.compactedBefore || 0, cutoff) : (base.compactedBefore || 0),
    entries: nextEntries
  };
}

/**
 * 设置单个库存条目的数量（不可变更新，自动单调递增时间戳与逻辑版本确保新编辑胜出）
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
  const nextRev = Math.max(1, (Number(prev?.rev) || 0) + 1);
  const effDeviceId = deviceId || base.deviceId;
  const nextEntries = {
    ...base.entries,
    [key]: {
      key,
      kind,
      id: String(id).trim(),
      variant: normVar,
      qty: cleanQty,
      deleted: cleanQty === 0,
      updatedAt: nextTs,
      rev: nextRev,
      deviceId: effDeviceId
    }
  };

  return {
    ...base,
    updatedAt: Math.max(base.updatedAt, nextTs),
    deviceId: effDeviceId,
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
  const mergedCompactedBefore = Math.max(local.compactedBefore || 0, remote.compactedBefore || 0);

  const allKeys = new Set([
    ...Object.keys(local.entries),
    ...Object.keys(remote.entries)
  ]);

  const mergedEntries = {};
  let changedLocal = (local.compactedBefore || 0) !== mergedCompactedBefore;
  let changedRemote = (remote.compactedBefore || 0) !== mergedCompactedBefore;
  let conflictsResolved = 0;

  const entryEquals = (a, b) => {
    if (!a || !b) return false;
    return a.qty === b.qty
      && a.deleted === b.deleted
      && a.updatedAt === b.updatedAt
      && (Number(a.rev) || 0) === (Number(b.rev) || 0)
      && String(a.deviceId || '') === String(b.deviceId || '');
  };

  for (const key of allKeys) {
    const l = local.entries[key];
    const r = remote.entries[key];
    let winner;

    if (l && !r) {
      if (!l.deleted && (remote.compactedBefore || 0) > 0 && l.updatedAt <= remote.compactedBefore) {
        // 远端已在水位线前完成墓碑压缩，旧设备早于水位线的旧库存不得复活
        winner = {
          ...l,
          qty: 0,
          deleted: true,
          updatedAt: remote.compactedBefore,
          rev: Math.max(1, (Number(l.rev) || 0) + 1),
          deviceId: remote.deviceId || l.deviceId || ''
        };
        conflictsResolved++;
      } else {
        winner = l;
      }
    } else if (!l && r) {
      if (!r.deleted && (local.compactedBefore || 0) > 0 && r.updatedAt <= local.compactedBefore) {
        winner = {
          ...r,
          qty: 0,
          deleted: true,
          updatedAt: local.compactedBefore,
          rev: Math.max(1, (Number(r.rev) || 0) + 1),
          deviceId: local.deviceId || r.deviceId || ''
        };
        conflictsResolved++;
      } else {
        winner = r;
      }
    } else {
      if (l.qty !== r.qty || l.deleted !== r.deleted) {
        conflictsResolved++;
      }
      const cmp = compareMetaOrder(l, r);
      if (cmp > 0) {
        winner = l;
      } else if (cmp < 0) {
        winner = r;
      } else {
        // updatedAt、rev、deviceId 完全相同时确定性决胜（严格交换律，不盲目偏向较大数量）
        if (l.deleted !== r.deleted) {
          winner = l.deleted ? l : r;
        } else {
          winner = l.qty <= r.qty ? l : r;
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
      compactedBefore: mergedCompactedBefore,
      entries: mergedEntries
    },
    changedLocal,
    changedRemote,
    conflictsResolved
  };
}

/* ==========================================================================
   Prime 收集目标与制作状态的逐条目 LWW 元数据合并 (P1-02 / P1-03)
   ========================================================================== */

export function normalizeTargetMeta(rawMeta = {}, {
  fallbackTargets = [],
  fallbackRemoved = [],
  fallbackUpdatedAt = 0,
  fallbackDeviceId = ''
} = {}) {
  const out = {};
  if (rawMeta && typeof rawMeta === 'object' && !Array.isArray(rawMeta)) {
    for (const [id, rec] of Object.entries(rawMeta)) {
      if (typeof id !== 'string' || !id || !rec || typeof rec !== 'object') continue;
      out[id] = {
        active: Boolean(rec.active),
        updatedAt: Number.isFinite(Number(rec.updatedAt)) && Number(rec.updatedAt) >= 0 ? Math.floor(Number(rec.updatedAt)) : 0,
        rev: Number.isFinite(Number(rec.rev)) && Number(rec.rev) >= 0 ? Math.floor(Number(rec.rev)) : 1,
        deviceId: typeof rec.deviceId === 'string' ? rec.deviceId : fallbackDeviceId
      };
    }
  }
  const removedSet = new Set(Array.isArray(fallbackRemoved) ? fallbackRemoved.filter(x => typeof x === 'string' && x) : []);
  for (const id of removedSet) {
    if (!out[id]) {
      out[id] = { active: false, updatedAt: fallbackUpdatedAt, rev: 1, deviceId: fallbackDeviceId };
    }
  }
  if (Array.isArray(fallbackTargets)) {
    for (const id of fallbackTargets) {
      if (typeof id !== 'string' || !id) continue;
      if (!out[id]) {
        out[id] = { active: !removedSet.has(id), updatedAt: fallbackUpdatedAt, rev: 1, deviceId: fallbackDeviceId };
      }
    }
  }
  return out;
}

export function setTargetMetaState(targetMeta = {}, id, active, { now = Date.now(), deviceId = '' } = {}) {
  if (typeof id !== 'string' || !id) return { ...targetMeta };
  const prev = targetMeta[id];
  const nextTs = Math.max(Math.floor(now), (Number(prev?.updatedAt) || 0) + 1);
  const nextRev = Math.max(1, (Number(prev?.rev) || 0) + 1);
  return {
    ...targetMeta,
    [id]: {
      active: Boolean(active),
      updatedAt: nextTs,
      rev: nextRev,
      deviceId: deviceId || prev?.deviceId || ''
    }
  };
}

export function targetMetaToLists(targetMeta = {}, preferredOrder = []) {
  const activeSet = new Set();
  const removed = [];
  for (const [id, rec] of Object.entries(targetMeta || {})) {
    if (rec?.active) activeSet.add(id);
    else removed.push(id);
  }
  const targets = [];
  const seen = new Set();
  for (const id of preferredOrder) {
    if (activeSet.has(id) && !seen.has(id)) {
      seen.add(id);
      targets.push(id);
    }
  }
  const remaining = [...activeSet].filter(id => !seen.has(id)).sort();
  targets.push(...remaining);
  removed.sort();
  return { primeTargets: targets, removedTargets: removed };
}

export function mergeTargetMeta(localMetaRaw = {}, remoteMetaRaw = {}, {
  localTargets = [],
  remoteTargets = [],
  localRemoved = [],
  remoteRemoved = [],
  localFallbackUpdatedAt = 0,
  remoteFallbackUpdatedAt = 0,
  localDeviceId = '',
  remoteDeviceId = ''
} = {}) {
  const localMeta = normalizeTargetMeta(localMetaRaw, {
    fallbackTargets: localTargets,
    fallbackRemoved: localRemoved,
    fallbackUpdatedAt: localFallbackUpdatedAt,
    fallbackDeviceId: localDeviceId
  });
  const remoteMeta = normalizeTargetMeta(remoteMetaRaw, {
    fallbackTargets: remoteTargets,
    fallbackRemoved: remoteRemoved,
    fallbackUpdatedAt: remoteFallbackUpdatedAt,
    fallbackDeviceId: remoteDeviceId
  });

  const allIds = new Set([...Object.keys(localMeta), ...Object.keys(remoteMeta)]);
  const mergedMeta = {};
  let changedLocal = false;
  let changedRemote = false;

  const recEq = (a, b) => Boolean(a && b
    && a.active === b.active
    && a.updatedAt === b.updatedAt
    && a.rev === b.rev
    && a.deviceId === b.deviceId);

  for (const id of allIds) {
    const l = localMeta[id];
    const r = remoteMeta[id];
    let winner;
    if (l && !r) {
      winner = l;
    } else if (!l && r) {
      winner = r;
    } else {
      const cmp = compareMetaOrder(l, r);
      if (cmp > 0) winner = l;
      else if (cmp < 0) winner = r;
      else winner = l.active === r.active ? l : (l.active ? r : l); // 完全相同时以移除为准（满足交换律）
    }
    mergedMeta[id] = { ...winner };
    if (!recEq(winner, l)) changedLocal = true;
    if (!recEq(winner, r)) changedRemote = true;
  }

  const preferredOrder = [...(Array.isArray(localTargets) ? localTargets : []), ...(Array.isArray(remoteTargets) ? remoteTargets : [])];
  const { primeTargets, removedTargets } = targetMetaToLists(mergedMeta, preferredOrder);
  return { targetMeta: mergedMeta, primeTargets, removedTargets, changedLocal, changedRemote };
}

export function normalizeCraftedMeta(rawMeta = {}, {
  fallbackStates = {},
  fallbackUpdatedAt = 0,
  fallbackDeviceId = ''
} = {}) {
  const out = {};
  const cleanStatus = (v) => (VALID_CRAFTED_STATES.has(String(v ?? '')) ? String(v ?? '') : '');
  if (rawMeta && typeof rawMeta === 'object' && !Array.isArray(rawMeta)) {
    for (const [id, rec] of Object.entries(rawMeta)) {
      if (typeof id !== 'string' || !id || !rec || typeof rec !== 'object') continue;
      out[id] = {
        status: cleanStatus(rec.status),
        updatedAt: Number.isFinite(Number(rec.updatedAt)) && Number(rec.updatedAt) >= 0 ? Math.floor(Number(rec.updatedAt)) : 0,
        rev: Number.isFinite(Number(rec.rev)) && Number(rec.rev) >= 0 ? Math.floor(Number(rec.rev)) : 1,
        deviceId: typeof rec.deviceId === 'string' ? rec.deviceId : fallbackDeviceId
      };
    }
  }
  if (fallbackStates && typeof fallbackStates === 'object') {
    for (const [id, val] of Object.entries(fallbackStates)) {
      if (typeof id !== 'string' || !id) continue;
      if (!out[id]) {
        out[id] = {
          status: cleanStatus(val),
          updatedAt: fallbackUpdatedAt,
          rev: 1,
          deviceId: fallbackDeviceId
        };
      }
    }
  }
  return out;
}

export function setCraftedMetaState(craftedMeta = {}, id, status, { now = Date.now(), deviceId = '' } = {}) {
  if (typeof id !== 'string' || !id) return { ...craftedMeta };
  const clean = VALID_CRAFTED_STATES.has(String(status ?? '')) ? String(status ?? '') : '';
  const prev = craftedMeta[id];
  const nextTs = Math.max(Math.floor(now), (Number(prev?.updatedAt) || 0) + 1);
  const nextRev = Math.max(1, (Number(prev?.rev) || 0) + 1);
  return {
    ...craftedMeta,
    [id]: {
      status: clean,
      updatedAt: nextTs,
      rev: nextRev,
      deviceId: deviceId || prev?.deviceId || ''
    }
  };
}

export function craftedMetaToStates(craftedMeta = {}) {
  const states = {};
  for (const [id, rec] of Object.entries(craftedMeta || {})) {
    if (typeof id !== 'string' || !id || !rec) continue;
    states[id] = VALID_CRAFTED_STATES.has(String(rec.status ?? '')) ? String(rec.status ?? '') : '';
  }
  return states;
}

export function mergeCraftedMeta(localMetaRaw = {}, remoteMetaRaw = {}, {
  localStates = {},
  remoteStates = {},
  localFallbackUpdatedAt = 0,
  remoteFallbackUpdatedAt = 0,
  localDeviceId = '',
  remoteDeviceId = ''
} = {}) {
  const localMeta = normalizeCraftedMeta(localMetaRaw, {
    fallbackStates: localStates,
    fallbackUpdatedAt: localFallbackUpdatedAt,
    fallbackDeviceId: localDeviceId
  });
  const remoteMeta = normalizeCraftedMeta(remoteMetaRaw, {
    fallbackStates: remoteStates,
    fallbackUpdatedAt: remoteFallbackUpdatedAt,
    fallbackDeviceId: remoteDeviceId
  });

  const allIds = new Set([...Object.keys(localMeta), ...Object.keys(remoteMeta)]);
  const mergedMeta = {};
  let changedLocal = false;
  let changedRemote = false;

  const recEq = (a, b) => Boolean(a && b
    && a.status === b.status
    && a.updatedAt === b.updatedAt
    && a.rev === b.rev
    && a.deviceId === b.deviceId);

  for (const id of allIds) {
    const l = localMeta[id];
    const r = remoteMeta[id];
    let winner;
    if (l && !r) {
      winner = l;
    } else if (!l && r) {
      winner = r;
    } else {
      const cmp = compareMetaOrder(l, r);
      if (cmp > 0) winner = l;
      else if (cmp < 0) winner = r;
      else winner = l.status <= r.status ? l : r; // 字典序最小确定性决胜（'' 最优先，满足交换律）
    }
    mergedMeta[id] = { ...winner };
    if (!recEq(winner, l)) changedLocal = true;
    if (!recEq(winner, r)) changedRemote = true;
  }

  return {
    craftedMeta: mergedMeta,
    craftedStates: craftedMetaToStates(mergedMeta),
    changedLocal,
    changedRemote
  };
}

/* ==========================================================================
   完整 JSON 备份导出、校验、完整恢复与合并导入 (P2-01)
   ========================================================================== */

export function createBackupPayload({
  snapshot,
  primeTargets = [],
  targetMeta = {},
  craftedStates = {},
  craftedMeta = {},
  now = Date.now()
} = {}) {
  const normSnap = normalizeSnapshot(snapshot, { now });
  const normTargetMeta = normalizeTargetMeta(targetMeta, {
    fallbackTargets: primeTargets,
    fallbackUpdatedAt: normSnap.updatedAt,
    fallbackDeviceId: normSnap.deviceId
  });
  const normCraftedMeta = normalizeCraftedMeta(craftedMeta, {
    fallbackStates: craftedStates,
    fallbackUpdatedAt: normSnap.updatedAt,
    fallbackDeviceId: normSnap.deviceId
  });
  const { primeTargets: activeTargets, removedTargets } = targetMetaToLists(normTargetMeta, primeTargets);
  const flatCrafted = craftedMetaToStates(normCraftedMeta);

  return {
    format: BACKUP_FORMAT_ID,
    version: BACKUP_VERSION,
    exportedAt: Math.floor(now),
    schemaVersion: normSnap.schemaVersion,
    updatedAt: normSnap.updatedAt,
    deviceId: normSnap.deviceId,
    deviceLabel: normSnap.deviceLabel,
    compactedBefore: normSnap.compactedBefore || 0,
    entries: normSnap.entries,
    primeTargets: activeTargets,
    removedTargets,
    targetMeta: normTargetMeta,
    craftedStates: flatCrafted,
    craftedMeta: normCraftedMeta
  };
}

export function validateBackupPayload(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('备份文件不是有效的 JSON 对象');
  }
  const hasEntries = raw.entries && typeof raw.entries === 'object' && !Array.isArray(raw.entries);
  const hasBackupHeader = raw.format === BACKUP_FORMAT_ID;
  if (!hasEntries) {
    throw new Error('备份文件缺少有效的 entries 库存字段，已中止导入以避免部分写入');
  }
  if (hasBackupHeader && (!Number.isFinite(Number(raw.version)) || Number(raw.version) < 1)) {
    throw new Error('备份文件版本号无效');
  }
  for (const [k, v] of Object.entries(raw.entries)) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) {
      throw new Error(`备份文件条目损坏: ${k}`);
    }
    const parsed = parseEntryKey(v.key || k);
    const kind = VALID_KINDS.has(v.kind) ? v.kind : parsed?.kind;
    if (!kind) {
      throw new Error(`备份文件包含未知物品分类: ${k}`);
    }
    if (v.qty !== undefined && !Number.isFinite(Number(v.qty))) {
      throw new Error(`备份文件条目数量无效: ${k}`);
    }
  }
  if (raw.primeTargets !== undefined && !Array.isArray(raw.primeTargets)) {
    throw new Error('备份文件 primeTargets 格式无效');
  }
  if (raw.craftedStates !== undefined && (typeof raw.craftedStates !== 'object' || raw.craftedStates === null || Array.isArray(raw.craftedStates))) {
    throw new Error('备份文件 craftedStates 格式无效');
  }
  return true;
}

export function summarizeBackupPayload(raw) {
  validateBackupPayload(raw);
  const normSnap = normalizeSnapshot(raw);
  const activeEntries = getActiveEntries(normSnap);
  const tombstoneCount = Object.values(normSnap.entries).filter(e => e.deleted).length;
  const targetMeta = normalizeTargetMeta(raw.targetMeta, {
    fallbackTargets: raw.primeTargets || [],
    fallbackRemoved: raw.removedTargets || [],
    fallbackUpdatedAt: normSnap.updatedAt,
    fallbackDeviceId: normSnap.deviceId
  });
  const { primeTargets } = targetMetaToLists(targetMeta, raw.primeTargets || []);
  const craftedStates = raw.craftedMeta
    ? craftedMetaToStates(normalizeCraftedMeta(raw.craftedMeta, { fallbackStates: raw.craftedStates || {} }))
    : (raw.craftedStates || {});
  const craftedCount = Object.values(craftedStates).filter(v => v && v !== '').length;
  return {
    version: raw.version || 1,
    activeEntryCount: activeEntries.length,
    totalPieces: activeEntries.reduce((s, e) => s + e.qty, 0),
    tombstoneCount,
    targetCount: primeTargets.length,
    craftedCount
  };
}

export function applyBackupPayload(raw, currentState = {}, {
  mode = 'restore',
  now = Date.now(),
  deviceId = '',
  deviceLabel = ''
} = {}) {
  validateBackupPayload(raw);

  const curSnap = normalizeSnapshot(currentState.snapshot, { now });
  const effDeviceId = deviceId || curSnap.deviceId;
  const effLabel = deviceLabel || curSnap.deviceLabel;
  const backupSnap = normalizeSnapshot(raw, { now });

  const curTargetMeta = normalizeTargetMeta(currentState.targetMeta, {
    fallbackTargets: currentState.primeTargets || [],
    fallbackRemoved: currentState.removedTargets || [],
    fallbackUpdatedAt: curSnap.updatedAt,
    fallbackDeviceId: curSnap.deviceId
  });
  const backupTargetMeta = normalizeTargetMeta(raw.targetMeta, {
    fallbackTargets: raw.primeTargets || [],
    fallbackRemoved: raw.removedTargets || [],
    fallbackUpdatedAt: backupSnap.updatedAt,
    fallbackDeviceId: backupSnap.deviceId
  });

  const curCraftedMeta = normalizeCraftedMeta(currentState.craftedMeta, {
    fallbackStates: currentState.craftedStates || {},
    fallbackUpdatedAt: curSnap.updatedAt,
    fallbackDeviceId: curSnap.deviceId
  });
  const backupCraftedMeta = normalizeCraftedMeta(raw.craftedMeta, {
    fallbackStates: raw.craftedStates || {},
    fallbackUpdatedAt: backupSnap.updatedAt,
    fallbackDeviceId: backupSnap.deviceId
  });

  if (mode === 'merge') {
    const { snapshot: mergedSnap } = mergeInventorySnapshots(curSnap, backupSnap, { now });
    const mergedT = mergeTargetMeta(curTargetMeta, backupTargetMeta, {
      localTargets: currentState.primeTargets || [],
      remoteTargets: raw.primeTargets || []
    });
    const mergedC = mergeCraftedMeta(curCraftedMeta, backupCraftedMeta);
    return {
      mode: 'merge',
      snapshot: mergedSnap,
      primeTargets: mergedT.primeTargets,
      removedTargets: mergedT.removedTargets,
      targetMeta: mergedT.targetMeta,
      craftedStates: mergedC.craftedStates,
      craftedMeta: mergedC.craftedMeta
    };
  }

  // 完整恢复模式 (restore)：严格以备份为准，并为缺失/已清零条目写入高于当前与备份的墓碑时间戳，确保后续云同步不复活旧数据
  let nextEntries = {};
  const allEntryKeys = new Set([...Object.keys(curSnap.entries), ...Object.keys(backupSnap.entries)]);
  let step = 0;
  for (const key of allEntryKeys) {
    const curE = curSnap.entries[key];
    const bakE = backupSnap.entries[key];
    const baseTs = Math.max(Math.floor(now) + (step++), (curE?.updatedAt || 0) + 1, (bakE?.updatedAt || 0) + 1);
    const baseRev = Math.max((curE?.rev || 0), (bakE?.rev || 0)) + 1;

    if (bakE && !bakE.deleted && bakE.qty > 0) {
      nextEntries[key] = {
        ...bakE,
        qty: bakE.qty,
        deleted: false,
        updatedAt: baseTs,
        rev: baseRev,
        deviceId: effDeviceId
      };
    } else {
      const ref = bakE || curE;
      nextEntries[key] = {
        key,
        kind: ref.kind,
        id: ref.id,
        variant: ref.variant,
        qty: 0,
        deleted: true,
        updatedAt: baseTs,
        rev: baseRev,
        deviceId: effDeviceId
      };
    }
  }

  const nextSnap = {
    schemaVersion: INVENTORY_SCHEMA_VERSION,
    updatedAt: Math.max(Math.floor(now) + step, curSnap.updatedAt + 1, backupSnap.updatedAt + 1),
    deviceId: effDeviceId,
    deviceLabel: effLabel,
    compactedBefore: Math.max(curSnap.compactedBefore || 0, backupSnap.compactedBefore || 0),
    entries: nextEntries
  };

  // 目标列表完整恢复（备份 primeTargets 为 [] 时必须将所有旧目标标记 active: false）
  const nextTargetMeta = {};
  const allTargetIds = new Set([...Object.keys(curTargetMeta), ...Object.keys(backupTargetMeta)]);
  for (const id of allTargetIds) {
    const curT = curTargetMeta[id];
    const bakT = backupTargetMeta[id];
    const active = Boolean(bakT?.active);
    const baseTs = Math.max(Math.floor(now) + (step++), (curT?.updatedAt || 0) + 1, (bakT?.updatedAt || 0) + 1);
    const baseRev = Math.max((curT?.rev || 0), (bakT?.rev || 0)) + 1;
    nextTargetMeta[id] = { active, updatedAt: baseTs, rev: baseRev, deviceId: effDeviceId };
  }
  const { primeTargets, removedTargets } = targetMetaToLists(nextTargetMeta, raw.primeTargets || []);

  // 制作状态完整恢复
  const nextCraftedMeta = {};
  const allCraftIds = new Set([...Object.keys(curCraftedMeta), ...Object.keys(backupCraftedMeta)]);
  for (const id of allCraftIds) {
    const curC = curCraftedMeta[id];
    const bakC = backupCraftedMeta[id];
    const status = bakC ? bakC.status : '';
    const baseTs = Math.max(Math.floor(now) + (step++), (curC?.updatedAt || 0) + 1, (bakC?.updatedAt || 0) + 1);
    const baseRev = Math.max((curC?.rev || 0), (bakC?.rev || 0)) + 1;
    nextCraftedMeta[id] = { status, updatedAt: baseTs, rev: baseRev, deviceId: effDeviceId };
  }

  return {
    mode: 'restore',
    snapshot: nextSnap,
    primeTargets,
    removedTargets,
    targetMeta: nextTargetMeta,
    craftedStates: craftedMetaToStates(nextCraftedMeta),
    craftedMeta: nextCraftedMeta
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
    this.epochKey = `${storageKey}:epoch`;
    // P2-02：记录本标签页认识的「本机存储代」，整体替换（如改用云端覆盖本机）时推进代号，其他标签页据此放弃旧内存而非合并复活
    this.knownEpoch = this.readEpoch();
  }

  readEpoch() {
    try {
      if (typeof localStorage === 'undefined') return '';
      return localStorage.getItem(this.epochKey) || '';
    } catch {
      return '';
    }
  }

  /**
   * 把本标签页内存中的快照与磁盘上（可能被其他标签页更新过）的快照对齐（P2-02）
   * - 同一存储代：逐条目 LWW 合并，两个标签页的修改都保留
   * - 存储代已变（另一标签页执行了整体替换）：直接采用磁盘内容，丢弃本页旧内存
   * @returns {{ snapshot: Object, changed: boolean }}
   */
  reconcileSync(memorySnapshot) {
    const diskEpoch = this.readEpoch();
    const disk = this.loadSync();
    if (diskEpoch !== this.knownEpoch) {
      this.knownEpoch = diskEpoch;
      return { snapshot: disk, changed: true };
    }
    if (!memorySnapshot) return { snapshot: disk, changed: true };
    const { snapshot, changedLocal } = mergeInventorySnapshots(memorySnapshot, disk);
    return { snapshot, changed: changedLocal };
  }

  /**
   * 整体替换本机库存（不产生墓碑、不向云端传播删除），并推进存储代使其他标签页放弃旧内存
   */
  async replaceAll(snapshot) {
    const nextEpoch = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem(this.epochKey, nextEpoch);
    } catch {
      // ignore
    }
    this.knownEpoch = nextEpoch;
    return this.save(snapshot);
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
    const lsEpoch = this.readEpoch();
    this.knownEpoch = lsEpoch;
    const lsSnap = this.loadSync();
    const idbRaw = await idbGet(this.storageKey);
    if (!idbRaw) return lsSnap;

    // P2-A：IndexedDB 携带存储代 epoch；若与 localStorage 当前代不一致（例如 replaceAll 后 IDB 写入失败/未落盘），绝不合并旧 IDB 复活已清空数据
    const isWrapped = Boolean(idbRaw && typeof idbRaw === 'object' && Object.prototype.hasOwnProperty.call(idbRaw, 'epoch') && idbRaw.snapshot);
    const idbEpoch = isWrapped ? String(idbRaw.epoch || '') : '';
    const idbSnap = isWrapped ? idbRaw.snapshot : idbRaw;

    if (lsEpoch && idbEpoch !== lsEpoch) {
      await idbSet(this.storageKey, { epoch: lsEpoch, snapshot: lsSnap });
      return lsSnap;
    }

    const { snapshot } = mergeInventorySnapshots(lsSnap, idbSnap);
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
    await idbSet(this.storageKey, { epoch: this.knownEpoch || this.readEpoch(), snapshot: norm });
    return norm;
  }
}
