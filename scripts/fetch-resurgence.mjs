#!/usr/bin/env node
/**
 * scripts/fetch-resurgence.mjs
 * 1. 从 WFCD Relics.json 维护所有遗物内部 uniqueName -> relicId 映射表 (data/relic-projections.json)
 * 2. 抓取当前瓦奇娅（Prime 重生）与虚空商人（奸商）在售遗物，写入 data/resurgence.json 供前端零延迟展示
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT_DIR, 'data');

const RELICS_WFCD_URL = 'https://raw.githubusercontent.com/WFCD/warframe-items/master/data/json/Relics.json';
const VAULT_TRADER_URL = 'https://api.warframestat.us/pc/vaultTrader';
const VOID_TRADER_URL = 'https://api.warframestat.us/pc/voidTrader';

function extractProjectionKey(uniqueName = '') {
  const s = String(uniqueName || '').trim();
  if (!s) return '';
  const tail = s.split('/').pop() || '';
  if (!/VoidProjection|Projection/i.test(tail)) return '';
  return tail.replace(/(Bronze|Silver|Gold|Platinum)$/i, '').toLowerCase();
}

function parseRelicIdFromName(rawName = '') {
  const m = String(rawName || '').match(/\b(Lith|Meso|Neo|Axi|Requiem|Vanguard)\s+([A-Z0-9]+)\b/i);
  if (!m) return '';
  return `${m[1].toLowerCase()}_${m[2].toLowerCase()}`;
}

async function fetchJson(url, timeoutMs = 20000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'wf-relic-cn/resurgence-fetcher' },
      signal: ctrl.signal
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function updateResurgenceData({ refreshProjections = true } = {}) {
  const projPath = path.join(DATA_DIR, 'relic-projections.json');
  const resPath = path.join(DATA_DIR, 'resurgence.json');

  let projectionMap = {};
  try {
    if (fs.existsSync(projPath)) {
      projectionMap = JSON.parse(fs.readFileSync(projPath, 'utf8')) || {};
    }
  } catch {
    projectionMap = {};
  }

  if (refreshProjections || Object.keys(projectionMap).length < 500) {
    const wfcdRelics = await fetchJson(RELICS_WFCD_URL, 30000);
    if (Array.isArray(wfcdRelics)) {
      for (const r of wfcdRelics) {
        const key = extractProjectionKey(r?.uniqueName);
        const id = parseRelicIdFromName(r?.name);
        if (key && id) projectionMap[key] = id;
      }
      const sortedProj = {};
      for (const k of Object.keys(projectionMap).sort()) sortedProj[k] = projectionMap[k];
      fs.writeFileSync(projPath, JSON.stringify(sortedProj));
    }
  }

  const [varzia, baro] = await Promise.all([
    fetchJson(VAULT_TRADER_URL),
    fetchJson(VOID_TRADER_URL)
  ]);

  const relics = {}; // relicId -> { label, source, aya, ducats }
  const resolveRelicId = (item) => {
    const byName = parseRelicIdFromName(item?.item || '');
    if (byName) return byName;
    const pKey = extractProjectionKey(item?.uniqueName || '');
    return pKey ? (projectionMap[pKey] || '') : '';
  };

  for (const item of (varzia?.inventory || [])) {
    const id = resolveRelicId(item);
    if (!id) continue;
    const aya = Number(item?.credits || 1);
    relics[id] = {
      label: '瓦奇娅重生可换',
      source: 'varzia',
      costText: `${aya} 阿耶精华`
    };
  }

  if (baro?.active) {
    for (const item of (baro?.inventory || [])) {
      const id = resolveRelicId(item);
      if (!id) continue;
      relics[id] = {
        label: '虚空商人在售',
        source: 'baro',
        costText: item?.ducats ? `${item.ducats} 杜卡德金币` : '限时出售'
      };
    }
  }

  const payload = {
    updatedAt: new Date().toISOString(),
    varziaExpiry: varzia?.expiry || null,
    baroActive: Boolean(baro?.active),
    relics
  };
  fs.writeFileSync(resPath, JSON.stringify(payload, null, 2));
  return { projectionCount: Object.keys(projectionMap).length, activeRelics: Object.keys(relics) };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const res = await updateResurgenceData({ refreshProjections: true });
  console.log(`[fetch-resurgence] 映射 ${res.projectionCount} 条遗物投影，当前在售复刻/商人遗物 (${res.activeRelics.length}):`, res.activeRelics.join(', '));
}
