#!/usr/bin/env node
/**
 * scripts/fetch-resurgence.mjs
 * 1. 从 WFCD Relics.json 维护所有遗物内部 uniqueName -> relicId 映射表 (data/relic-projections.json)
 * 2. 抓取当前瓦奇娅（Prime 重生）与虚空商人（奸商）在售遗物，写入 data/resurgence.json 供前端零延迟展示
 * 3. P2-04 故障容错：严格区分 HTTP 错误 / 超时 / 坏 JSON 与合法空表；单个或全部来源失败时保留该来源最后成功货单与时间并告警
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const DEFAULT_DATA_DIR = path.join(ROOT_DIR, 'data');

const RELICS_WFCD_URL = 'https://raw.githubusercontent.com/WFCD/warframe-items/master/data/json/Relics.json';
const VAULT_TRADER_URL = 'https://api.warframestat.us/pc/vaultTrader';
const VOID_TRADER_URL = 'https://api.warframestat.us/pc/voidTrader';

export function extractProjectionKey(uniqueName = '') {
  const s = String(uniqueName || '').trim();
  if (!s) return '';
  const tail = s.split('/').pop() || '';
  if (!/VoidProjection|Projection/i.test(tail)) return '';
  return tail.replace(/(Bronze|Silver|Gold|Platinum)$/i, '').toLowerCase();
}

export function parseRelicIdFromName(rawName = '') {
  const m = String(rawName || '').match(/\b(Lith|Meso|Neo|Axi|Requiem|Vanguard)\s+([A-Z0-9]+)\b/i);
  if (!m) return '';
  return `${m[1].toLowerCase()}_${m[2].toLowerCase()}`;
}

export async function fetchJsonDetailed(url, { fetchImpl = globalThis.fetch, timeoutMs = 20000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'wf-relic-cn/resurgence-fetcher' },
      signal: ctrl.signal
    });
    if (!res || !res.ok) {
      return {
        ok: false,
        reason: `http_${res?.status || 'error'}`,
        status: res?.status || 0,
        message: `HTTP ${res?.status || 'unknown'}`
      };
    }
    const rawText = typeof res.text === 'function' ? await res.text() : JSON.stringify(await res.json());
    try {
      const data = JSON.parse(rawText);
      return { ok: true, data, status: res.status || 200 };
    } catch (parseErr) {
      return { ok: false, reason: 'invalid_json', status: res.status || 200, message: parseErr?.message || 'JSON 解析失败' };
    }
  } catch (err) {
    const isTimeout = err?.name === 'AbortError' || /abort|timeout/i.test(String(err?.message || ''));
    return {
      ok: false,
      reason: isTimeout ? 'timeout' : 'network_error',
      status: 0,
      message: err?.message || '网络请求失败'
    };
  } finally {
    clearTimeout(timer);
  }
}

function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

export function isBaroActive(vt, nowMs = Date.now()) {
  if (!vt || typeof vt !== 'object') return false;
  if (typeof vt.active === 'boolean') return vt.active;
  if (Array.isArray(vt.inventory) && vt.inventory.length > 0) return true;
  const act = Date.parse(vt.activation);
  const exp = Date.parse(vt.expiry);
  return Number.isFinite(act) && Number.isFinite(exp) && nowMs >= act && nowMs < exp;
}

export async function updateResurgenceData({
  refreshProjections = true,
  dataDir = DEFAULT_DATA_DIR,
  fetchImpl = globalThis.fetch,
  now = new Date(),
  timeoutMs = 20000
} = {}) {
  const nowIso = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
  const projPath = path.join(dataDir, 'relic-projections.json');
  const resPath = path.join(dataDir, 'resurgence.json');

  let projectionMap = readJsonSafe(projPath, {}) || {};
  if (refreshProjections || Object.keys(projectionMap).length < 500) {
    const wfcdRes = await fetchJsonDetailed(RELICS_WFCD_URL, { fetchImpl, timeoutMs: Math.max(timeoutMs, 30000) });
    if (wfcdRes.ok && Array.isArray(wfcdRes.data)) {
      for (const r of wfcdRes.data) {
        const key = extractProjectionKey(r?.uniqueName);
        const id = parseRelicIdFromName(r?.name);
        if (key && id) projectionMap[key] = id;
      }
      const sortedProj = {};
      for (const k of Object.keys(projectionMap).sort()) sortedProj[k] = projectionMap[k];
      fs.writeFileSync(projPath, JSON.stringify(sortedProj));
    }
  }

  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  const prev = readJsonSafe(resPath, {}) || {};
  const prevRelics = prev?.relics && typeof prev.relics === 'object' ? prev.relics : {};
  const prevVarziaRelics = {};
  const prevBaroRelics = {};
  if (prev?.sources?.varzia?.relics && typeof prev.sources.varzia.relics === 'object') {
    Object.assign(prevVarziaRelics, prev.sources.varzia.relics);
  }
  if (prev?.sources?.baro?.relics && typeof prev.sources.baro.relics === 'object') {
    Object.assign(prevBaroRelics, prev.sources.baro.relics);
  }
  if (Object.keys(prevVarziaRelics).length === 0 && Object.keys(prevBaroRelics).length === 0) {
    for (const [id, info] of Object.entries(prevRelics)) {
      if (!id || !info || typeof info !== 'object') continue;
      if (info.source === 'baro') prevBaroRelics[id] = { ...info };
      else prevVarziaRelics[id] = { ...info };
    }
  }

  const [varziaRes, baroRes] = await Promise.all([
    fetchJsonDetailed(VAULT_TRADER_URL, { fetchImpl, timeoutMs }),
    fetchJsonDetailed(VOID_TRADER_URL, { fetchImpl, timeoutMs })
  ]);

  const resolveRelicId = (item) => {
    const byName = parseRelicIdFromName(item?.item || '');
    if (byName) return byName;
    const pKey = extractProjectionKey(item?.uniqueName || '');
    return pKey ? (projectionMap[pKey] || '') : '';
  };

  const warnings = [];
  const nextVarziaRelics = {};
  let varziaMeta;
  const varziaValidPayload = varziaRes.ok && varziaRes.data && typeof varziaRes.data === 'object' && Array.isArray(varziaRes.data.inventory);

  if (varziaValidPayload) {
    for (const item of varziaRes.data.inventory) {
      const id = resolveRelicId(item);
      if (!id) continue;
      const aya = Number(item?.credits || 1);
      nextVarziaRelics[id] = {
        label: '瓦奇娅重生可换',
        source: 'varzia',
        costText: `${aya} 阿耶精华`
      };
    }
    varziaMeta = {
      status: 'ok',
      updatedAt: nowIso,
      expiry: varziaRes.data.expiry || null,
      count: Object.keys(nextVarziaRelics).length,
      relics: nextVarziaRelics
    };
  } else {
    const errReason = varziaRes.ok ? 'invalid_payload' : varziaRes.reason;
    warnings.push(`varzia 抓取失败 (${errReason})，保留上次成功货单 (${Object.keys(prevVarziaRelics).length} 条)`);
    Object.assign(nextVarziaRelics, prevVarziaRelics);
    varziaMeta = {
      status: 'error',
      updatedAt: prev?.sources?.varzia?.updatedAt || prev?.updatedAt || null,
      expiry: prev?.sources?.varzia?.expiry ?? prev?.varziaExpiry ?? null,
      count: Object.keys(nextVarziaRelics).length,
      lastError: errReason,
      relics: nextVarziaRelics
    };
  }

  const nextBaroRelics = {};
  let baroMeta;
  const baroValidPayload = baroRes.ok && baroRes.data && typeof baroRes.data === 'object'
    && (typeof baroRes.data.active === 'boolean' || Array.isArray(baroRes.data.inventory));

  if (baroValidPayload) {
    const active = isBaroActive(baroRes.data, nowMs);
    if (active) {
      for (const item of (baroRes.data.inventory || [])) {
        const id = resolveRelicId(item);
        if (!id) continue;
        nextBaroRelics[id] = {
          label: '虚空商人在售',
          source: 'baro',
          costText: item?.ducats ? `${item.ducats} 杜卡德金币` : '限时出售'
        };
      }
    }
    baroMeta = {
      status: 'ok',
      active,
      updatedAt: nowIso,
      expiry: baroRes.data.expiry || null,
      count: Object.keys(nextBaroRelics).length,
      relics: nextBaroRelics
    };
  } else {
    const errReason = baroRes.ok ? 'invalid_payload' : baroRes.reason;
    warnings.push(`baro 抓取失败 (${errReason})，保留上次成功货单 (${Object.keys(prevBaroRelics).length} 条)`);
    Object.assign(nextBaroRelics, prevBaroRelics);
    baroMeta = {
      status: 'error',
      active: prev?.sources?.baro?.active ?? Boolean(prev?.baroActive),
      updatedAt: prev?.sources?.baro?.updatedAt || prev?.updatedAt || null,
      expiry: prev?.sources?.baro?.expiry ?? null,
      count: Object.keys(nextBaroRelics).length,
      lastError: errReason,
      relics: nextBaroRelics
    };
  }

  const mergedRelics = {};
  for (const [id, info] of Object.entries(nextVarziaRelics)) {
    mergedRelics[id] = { ...info };
  }
  for (const [id, info] of Object.entries(nextBaroRelics)) {
    if (mergedRelics[id]) {
      mergedRelics[id] = {
        label: '瓦奇娅 / 虚空商人均在售',
        source: 'both',
        sources: ['varzia', 'baro'],
        costText: [mergedRelics[id].costText, info.costText].filter(Boolean).join(' / ')
      };
    } else {
      mergedRelics[id] = { ...info };
    }
  }
  const anySucceeded = varziaMeta.status === 'ok' || baroMeta.status === 'ok';
  const payload = {
    updatedAt: anySucceeded ? nowIso : (prev?.updatedAt || nowIso),
    varziaExpiry: varziaMeta.expiry || null,
    baroExpiry: baroMeta.expiry || null,
    baroActive: Boolean(baroMeta.active),
    sources: {
      varzia: varziaMeta,
      baro: baroMeta
    },
    relics: mergedRelics
  };

  fs.writeFileSync(resPath, JSON.stringify(payload, null, 2));
  return {
    projectionCount: Object.keys(projectionMap).length,
    activeRelics: Object.keys(mergedRelics),
    sources: payload.sources,
    warnings,
    allFailed: !anySucceeded
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const res = await updateResurgenceData({ refreshProjections: true });
  for (const w of res.warnings) {
    console.warn(`[fetch-resurgence] ⚠️ ${w}`);
  }
  console.log(`[fetch-resurgence] 映射 ${res.projectionCount} 条遗物投影，当前在售复刻/商人遗物 (${res.activeRelics.length}):`, res.activeRelics.join(', '));
  if (res.allFailed) {
    console.error('[fetch-resurgence] 两个商店接口均失败，已保留最后成功货单与时间（未清空数据）');
  }
}
