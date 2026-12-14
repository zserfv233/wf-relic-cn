/**
 * workers/inventory-sync/src/worker.mjs
 * Cloudflare Worker + KV 恢复码云库存同步后端服务
 * - 零明文恢复码：仅接收客户端单向派生的 32 位 vaultId 与 64 位 Bearer authToken，服务端存储 authToken 的 SHA-256 哈希
 * - 并发无损合并：服务端在写入 KV 前对已有快照执行逐条目 LWW (Last-Write-Wins) 合并，防止手机与电脑同时编辑互相覆盖
 */

const MAX_BODY_BYTES = 512 * 1024; // 512 KB 上限保护（UTF-8 字节）
const VALID_KINDS = new Set(['relic', 'item', 'arcane', 'riven', 'mod']);
const RELIC_REFINEMENTS = new Set(['intact', 'exceptional', 'flawless', 'radiant']);

function compareEntryOrder(a, b) {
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

function corsHeaders(origin = '*') {
  return {
    'Access-Control-Allow-Origin': origin || '*',
    'Access-Control-Allow-Methods': 'GET, PUT, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Max-Age': '86400',
    'Cache-Control': 'no-store'
  };
}

function jsonResponse(body, status = 200, origin = '*') {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders(origin)
    }
  });
}

async function sha256Hex(str) {
  const bytes = new TextEncoder().encode(str);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

function timingSafeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function normalizeVariant(kind, variant = '') {
  const v = String(variant || '').trim().toLowerCase();
  if (kind === 'relic') return RELIC_REFINEMENTS.has(v) ? v : 'intact';
  if (kind === 'arcane' || kind === 'mod') {
    if (/^r\d+$/.test(v)) return v;
    if (/^\d+$/.test(v)) return `r${v}`;
    return 'r0';
  }
  return '';
}

function makeEntryKey(kind, id, variant) {
  return variant ? `${kind}:${id}:${variant}` : `${kind}:${id}`;
}

function sanitizeSnapshot(raw, now = Date.now()) {
  const entries = {};
  const rawEntries = raw?.entries && typeof raw.entries === 'object' ? raw.entries : {};
  const snapDeviceId = typeof raw?.deviceId === 'string' ? raw.deviceId.slice(0, 48) : '';
  const compactedBefore = Number.isFinite(Number(raw?.compactedBefore)) && Number(raw.compactedBefore) > 0
    ? Math.floor(Number(raw.compactedBefore))
    : 0;
  let count = 0;

  for (const [rawKey, entry] of Object.entries(rawEntries)) {
    if (count >= 10000) break; // 防滥用条目数上限
    if (!entry || typeof entry !== 'object') continue;
    const parts = String(entry.key || rawKey).split(':');
    const kind = VALID_KINDS.has(entry.kind) ? entry.kind : parts[0];
    if (!VALID_KINDS.has(kind)) continue;

    const id = String(entry.id || (parts.length >= 3 && (kind === 'relic' || kind === 'arcane' || kind === 'mod')
      ? parts.slice(1, -1).join(':')
      : parts.slice(1).join(':')) || '').trim().slice(0, 128);
    if (!id) continue;

    const variant = normalizeVariant(kind, entry.variant ?? (parts.length >= 3 ? parts[parts.length - 1] : ''));
    const key = makeEntryKey(kind, id, variant);
    const rawQty = Number(entry.qty);
    const qty = Number.isFinite(rawQty) && rawQty > 0 ? Math.min(999999, Math.floor(rawQty)) : 0;
    const deleted = Boolean(entry.deleted) || qty === 0;
    const updatedAt = Number.isFinite(Number(entry.updatedAt)) && Number(entry.updatedAt) > 0
      ? Math.floor(Number(entry.updatedAt))
      : 0;
    const rev = Number.isFinite(Number(entry.rev)) && Number(entry.rev) >= 0 ? Math.floor(Number(entry.rev)) : 1;
    const deviceId = typeof entry.deviceId === 'string' ? entry.deviceId.slice(0, 48) : snapDeviceId;

    entries[key] = {
      key,
      kind,
      id,
      variant,
      qty: deleted ? 0 : qty,
      deleted,
      updatedAt,
      rev,
      deviceId
    };
    count++;
  }

  return {
    schemaVersion: 1,
    updatedAt: Number.isFinite(Number(raw?.updatedAt)) && Number(raw.updatedAt) > 0
      ? Math.floor(Number(raw.updatedAt))
      : now,
    deviceId: snapDeviceId,
    deviceLabel: typeof raw?.deviceLabel === 'string' ? raw.deviceLabel.slice(0, 64) : '',
    compactedBefore,
    entries
  };
}

function mergeSnapshotsLww(existingRaw, incomingRaw, now = Date.now()) {
  const a = sanitizeSnapshot(existingRaw, now);
  const b = sanitizeSnapshot(incomingRaw, now);
  const mergedCompactedBefore = Math.max(a.compactedBefore || 0, b.compactedBefore || 0);
  const keys = new Set([...Object.keys(a.entries), ...Object.keys(b.entries)]);
  const entries = {};

  for (const k of keys) {
    const ea = a.entries[k];
    const eb = b.entries[k];
    if (ea && !eb) {
      entries[k] = (!ea.deleted && (b.compactedBefore || 0) > 0 && ea.updatedAt <= b.compactedBefore)
        ? { ...ea, qty: 0, deleted: true, updatedAt: b.compactedBefore, rev: (ea.rev || 1) + 1 }
        : ea;
    } else if (!ea && eb) {
      entries[k] = (!eb.deleted && (a.compactedBefore || 0) > 0 && eb.updatedAt <= a.compactedBefore)
        ? { ...eb, qty: 0, deleted: true, updatedAt: a.compactedBefore, rev: (eb.rev || 1) + 1 }
        : eb;
    } else {
      const cmp = compareEntryOrder(ea, eb);
      if (cmp > 0) entries[k] = ea;
      else if (cmp < 0) entries[k] = eb;
      else entries[k] = ea.deleted !== eb.deleted ? (ea.deleted ? ea : eb) : (ea.qty <= eb.qty ? ea : eb);
    }
  }

  return {
    schemaVersion: 1,
    updatedAt: Math.max(a.updatedAt || 0, b.updatedAt || 0, now),
    deviceId: b.deviceId || a.deviceId,
    deviceLabel: b.deviceLabel || a.deviceLabel,
    compactedBefore: mergedCompactedBefore,
    entries
  };
}

function extractBearerToken(request) {
  const header = request.headers.get('Authorization') || '';
  const m = header.match(/^Bearer\s+([0-9a-f]{64})$/i);
  return m ? m[1].toLowerCase() : null;
}

export default {
  async fetch(request, env = {}) {
    const origin = env.ALLOWED_ORIGIN || request.headers.get('Origin') || '*';
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    if (url.pathname === '/api/v1/health' && request.method === 'GET') {
      return jsonResponse({
        ok: true,
        service: 'wf-relic-cn-inventory-sync',
        version: 1,
        kvBound: Boolean(env.INVENTORY_KV)
      }, 200, origin);
    }

    const vaultMatch = url.pathname.match(/^\/api\/v1\/vault\/([0-9a-f]{32})$/i);
    if (!vaultMatch) {
      return jsonResponse({ ok: false, error: '未知接口路径' }, 404, origin);
    }

    if (!env.INVENTORY_KV) {
      return jsonResponse({ ok: false, error: '服务端未绑定 INVENTORY_KV 存储命名空间' }, 500, origin);
    }

    const vaultId = vaultMatch[1].toLowerCase();
    const authToken = extractBearerToken(request);
    if (!authToken) {
      return jsonResponse({ ok: false, error: '缺少有效同步鉴权凭证' }, 401, origin);
    }

    const authTokenHash = await sha256Hex(`vault-auth:${vaultId}:${authToken}`);
    const kvKey = `vault:${vaultId}`;

    const existingStr = await env.INVENTORY_KV.get(kvKey);
    const existingRecord = existingStr ? JSON.parse(existingStr) : null;

    if (existingRecord && !timingSafeEqualHex(existingRecord.authTokenHash, authTokenHash)) {
      return jsonResponse({ ok: false, error: '恢复码凭证校验不匹配，拒绝访问该云库存' }, 403, origin);
    }

    if (request.method === 'GET') {
      if (!existingRecord) {
        return jsonResponse({ ok: false, error: '云端尚无此恢复码的库存记录' }, 404, origin);
      }
      return jsonResponse({
        ok: true,
        vaultId,
        revision: existingRecord.revision || 1,
        updatedAt: existingRecord.updatedAt,
        snapshot: existingRecord.snapshot
      }, 200, origin);
    }

    if (request.method === 'PUT') {
      const rawBody = await request.text();
      if (new TextEncoder().encode(rawBody).byteLength > MAX_BODY_BYTES) {
        return jsonResponse({ ok: false, error: '库存数据超过 512KB 大小限制' }, 413, origin);
      }

      let payload;
      try {
        payload = JSON.parse(rawBody);
      } catch {
        return jsonResponse({ ok: false, error: '请求 JSON 格式无效' }, 400, origin);
      }

      const curRev = existingRecord?.revision || 0;
      if (payload?.expectedRevision !== undefined && payload.expectedRevision !== null
        && Number(payload.expectedRevision) !== curRev) {
        return jsonResponse({
          ok: false,
          conflict: true,
          revision: curRev,
          snapshot: existingRecord?.snapshot || null
        }, 409, origin);
      }

      const now = Date.now();
      const incomingSnap = sanitizeSnapshot(payload?.snapshot, now);
      const mergedSnapshot = existingRecord
        ? mergeSnapshotsLww(existingRecord.snapshot, incomingSnap, now)
        : incomingSnap;

      const nextRevision = (existingRecord?.revision || 0) + 1;
      const nextRecord = {
        vaultId,
        authTokenHash,
        revision: nextRevision,
        createdAt: existingRecord?.createdAt || now,
        updatedAt: now,
        snapshot: mergedSnapshot
      };

      await env.INVENTORY_KV.put(kvKey, JSON.stringify(nextRecord));

      return jsonResponse({
        ok: true,
        vaultId,
        revision: nextRevision,
        updatedAt: now,
        snapshot: mergedSnapshot
      }, 200, origin);
    }

    return jsonResponse({ ok: false, error: '不支持的 HTTP 方法' }, 405, origin);
  }
};
