/**
 * js/lib/quick-share.js
 * 零配置、免注册的跨设备库存同步编码/解码模块
 * 将库存、Prime 收集目标与已制作/已满级/已获得段位状态压缩为紧凑 URL/口令（WFS1 / WFS0）
 */

import { createEmptySnapshot, setEntryQuantity, mergeInventorySnapshots } from './inventory.js';

const KIND_TO_CODE = {
  relic: 0,
  item: 1,
  arcane: 2,
  riven: 3,
  mod: 4
};
const CODE_TO_KIND = ['relic', 'item', 'arcane', 'riven', 'mod'];

const CRAFT_TO_CODE = {
  crafted: 1,
  mastered: 2,
  xp_done: 3
};
const CODE_TO_CRAFT = ['', 'crafted', 'mastered', 'xp_done'];

function bytesToBase64Url(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  const b64 = typeof btoa === 'function'
    ? btoa(binary)
    : Buffer.from(bytes).toString('base64');
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToBytes(str) {
  const clean = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
  const pad = clean.length % 4 === 0 ? '' : '='.repeat(4 - (clean.length % 4));
  const b64 = clean + pad;
  if (typeof atob === 'function') {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  return new Uint8Array(Buffer.from(b64, 'base64'));
}

async function compressDeflateRaw(bytes) {
  if (typeof CompressionStream !== 'function') return null;
  try {
    const cs = new CompressionStream('deflate-raw');
    const writer = cs.writable.getWriter();
    writer.write(bytes);
    writer.close();
    const buf = await new Response(cs.readable).arrayBuffer();
    return new Uint8Array(buf);
  } catch {
    return null;
  }
}

const MAX_DECOMPRESSED_BYTES = 512 * 1024; // 512KB 解压上限，防压缩炸弹

async function decompressDeflateRaw(bytes, { maxBytes = MAX_DECOMPRESSED_BYTES } = {}) {
  if (typeof DecompressionStream !== 'function') {
    throw new Error('当前浏览器版本过旧，暂不支持解压同步口令，请改用「导入/导出 JSON」备份');
  }
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  const writePromise = writer.write(bytes).then(() => writer.close()).catch(() => {});
  const reader = ds.readable.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error('同步口令数据过大（超过 512KB 上限），已拒绝解压');
      }
      chunks.push(value);
    }
  } finally {
    await writePromise;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

/**
 * 将本地库存、收集目标与装备制作状态打包为极简结构
 */
export function buildCompactSharePayload({
  snapshot,
  primeTargets = [],
  craftedStates = {}
} = {}) {
  const rows = [];
  for (const entry of Object.values(snapshot?.entries || {})) {
    if (!entry || entry.deleted || !(Number(entry.qty) > 0)) continue;
    const kCode = KIND_TO_CODE[entry.kind];
    if (kCode === undefined) continue;
    const row = [kCode, entry.id, Math.floor(Number(entry.qty))];
    if (entry.variant) row.push(entry.variant);
    rows.push(row);
  }

  const targets = Array.from(new Set(
    (Array.isArray(primeTargets) ? primeTargets : []).filter(x => typeof x === 'string' && x)
  ));

  const crafted = {};
  for (const [setId, st] of Object.entries(craftedStates || {})) {
    const c = CRAFT_TO_CODE[st];
    if (c) crafted[setId] = c;
  }

  const payload = { v: 1, e: rows };
  if (targets.length) payload.t = targets;
  if (Object.keys(crafted).length) payload.c = crafted;
  return payload;
}

/**
 * 编码为紧凑同步口令（优先 deflate-raw 压缩 -> WFS1.xxx，否则降级 WFS0.xxx）
 */
export async function encodeQuickSyncToken({
  snapshot,
  primeTargets = [],
  craftedStates = {}
} = {}) {
  const payload = buildCompactSharePayload({ snapshot, primeTargets, craftedStates });
  const jsonBytes = new TextEncoder().encode(JSON.stringify(payload));
  const compressed = await compressDeflateRaw(jsonBytes);
  if (compressed && compressed.length < jsonBytes.length) {
    return `WFS1.${bytesToBase64Url(compressed)}`;
  }
  return `WFS0.${bytesToBase64Url(jsonBytes)}`;
}

/**
 * 从任意文本/链接中提取 WFS1 / WFS0 同步口令
 */
export function extractQuickSyncToken(rawInput = '') {
  const text = String(rawInput || '').trim();
  if (!text) return '';
  const match = text.match(/\b(WFS[01]\.[A-Za-z0-9_-]{4,})\b/);
  return match ? match[1] : '';
}

/**
 * 解码同步口令或同步链接，还原为标准库存快照、收集目标与制作状态
 */
export async function decodeQuickSyncToken(rawInput, { now = Date.now(), deviceLabel = '同步链接', maxBytes = MAX_DECOMPRESSED_BYTES } = {}) {
  const token = extractQuickSyncToken(rawInput);
  if (!token) {
    throw new Error('未识别到有效的同步链接或同步口令（应包含 WFS1. 或 WFS0.）');
  }

  const prefix = token.slice(0, 4);
  const body = token.slice(5);
  const rawBytes = base64UrlToBytes(body);
  if (rawBytes.byteLength > maxBytes) {
    throw new Error('同步口令数据过大（超过 512KB 上限），已拒绝解析');
  }
  const jsonBytes = prefix === 'WFS1' ? await decompressDeflateRaw(rawBytes, { maxBytes }) : rawBytes;
  const parsed = JSON.parse(new TextDecoder().decode(jsonBytes));

  if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.e)) {
    throw new Error('同步口令格式损坏或不兼容');
  }

  let snapshot = createEmptySnapshot();
  let itemCount = 0;
  let totalPieces = 0;

  for (const row of parsed.e) {
    if (!Array.isArray(row) || row.length < 3) continue;
    const kind = CODE_TO_KIND[row[0]];
    const id = String(row[1] || '').trim();
    const qty = Math.max(0, Math.floor(Number(row[2]) || 0));
    const variant = row[3] ? String(row[3]) : '';
    if (!kind || !id || qty <= 0) continue;
    snapshot = setEntryQuantity(snapshot, { kind, id, variant, qty, now, deviceLabel });
    itemCount++;
    totalPieces += qty;
  }

  const primeTargets = Array.isArray(parsed.t)
    ? parsed.t.filter(x => typeof x === 'string' && x)
    : [];

  const craftedStates = {};
  if (parsed.c && typeof parsed.c === 'object') {
    for (const [setId, code] of Object.entries(parsed.c)) {
      const label = CODE_TO_CRAFT[code];
      if (label) craftedStates[setId] = label;
    }
  }

  return {
    snapshot,
    primeTargets,
    craftedStates,
    itemCount,
    totalPieces
  };
}

/**
 * 生成可直接分享的同步链接（发微信/QQ 给自己，手机点开自动同步）
 */
export async function buildQuickSyncUrl(baseUrl, data) {
  const token = await encodeQuickSyncToken(data);
  const cleanBase = String(baseUrl || '').split('#')[0].split('?')[0];
  return {
    token,
    url: `${cleanBase}#sync=${token}`
  };
}

/**
 * 将解码后的远端快照与本机快照安全合并（不丢失本机其他条目，数量按最新覆盖）
 */
export function mergeQuickSyncIntoLocal({
  localSnapshot,
  localPrimeTargets = [],
  localCraftedStates = {},
  decoded
}) {
  const { snapshot: mergedSnapshot } = mergeInventorySnapshots(localSnapshot, decoded.snapshot);
  const mergedTargets = Array.from(new Set([...(decoded.primeTargets || []), ...(localPrimeTargets || [])]));
  const mergedCrafted = { ...(localCraftedStates || {}), ...(decoded.craftedStates || {}) };
  return {
    snapshot: mergedSnapshot,
    primeTargets: mergedTargets,
    craftedStates: mergedCrafted
  };
}
