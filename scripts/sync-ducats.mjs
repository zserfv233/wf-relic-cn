#!/usr/bin/env node
/**
 * scripts/sync-ducats.mjs
 * 从 warframe.market v2 /items 同步官方杜卡德金币值（15/25/45/65/100 等）
 * 与真实可交易的 Prime 整套 slug 列表（*_prime_set），写入 config/ducats.json。
 * 传入 --apply 时同时回填 data/relics.json 中每个物品的 ducats 字段。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const CONFIG_PATH = path.join(ROOT_DIR, 'config', 'ducats.json');
const RELICS_PATH = path.join(ROOT_DIR, 'data', 'relics.json');
const WFM_ITEMS_URL = 'https://api.warframe.market/v2/items';
const USER_AGENT = 'wf-relic-cn (personal, non-commercial)';

export function extractDucatsAndSets(wfmPayload) {
  const list = Array.isArray(wfmPayload?.data)
    ? wfmPayload.data
    : (Array.isArray(wfmPayload) ? wfmPayload : []);

  const ducats = {};
  const primeSets = new Set();

  for (const item of list) {
    const slug = String(item?.slug || '').trim().toLowerCase();
    if (!slug) continue;

    if (typeof item.ducats === 'number' && Number.isFinite(item.ducats) && item.ducats > 0) {
      ducats[slug] = item.ducats;
    }

    if (slug.endsWith('_prime_set') || slug.endsWith('_prime_wings_set')) {
      primeSets.add(slug);
    } else if (slug.includes('_prime_') && slug.endsWith('_set')) {
      primeSets.add(slug);
    }
  }

  // 按 key 排序保持 diff 稳定
  const sortedDucats = {};
  for (const k of Object.keys(ducats).sort()) {
    sortedDucats[k] = ducats[k];
  }

  return {
    ducats: sortedDucats,
    primeSets: Array.from(primeSets).sort()
  };
}

export function applyDucatsToRelicsData(relicsData, ducatsMap = {}) {
  const items = relicsData?.items || {};
  let matched = 0;
  let totalPrime = 0;

  for (const [key, item] of Object.entries(items)) {
    if (!item || typeof item !== 'object') continue;
    const slug = String(item.marketSlug || key || '').trim().toLowerCase();
    const val = ducatsMap[slug] ?? ducatsMap[`${slug}_blueprint`] ?? null;
    if (/prime/i.test(item.name || '')) totalPrime++;
    if (typeof val === 'number' && val > 0) {
      item.ducats = val;
      matched++;
    }
  }

  return { matched, totalPrime, totalItems: Object.keys(items).length };
}

async function main() {
  const apply = process.argv.includes('--apply');
  console.log(`[ducats] 正在拉取 ${WFM_ITEMS_URL} ...`);
  const res = await fetch(WFM_ITEMS_URL, {
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'application/json'
    }
  });
  if (!res.ok) {
    throw new Error(`拉取 WFM v2 /items 失败: HTTP ${res.status}`);
  }
  const payload = await res.json();
  const { ducats, primeSets } = extractDucatsAndSets(payload);

  const output = {
    updatedAt: new Date().toISOString(),
    source: WFM_ITEMS_URL,
    ducatsCount: Object.keys(ducats).length,
    primeSetsCount: primeSets.length,
    ducats,
    primeSets
  };

  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(output, null, 2) + '\n', 'utf8');
  console.log(`[ducats] 已写入 ${CONFIG_PATH}（杜卡德条目: ${output.ducatsCount}, Prime 整套: ${output.primeSetsCount}）`);

  if (apply && fs.existsSync(RELICS_PATH)) {
    const relicsData = JSON.parse(fs.readFileSync(RELICS_PATH, 'utf8'));
    const stats = applyDucatsToRelicsData(relicsData, ducats);
    fs.writeFileSync(RELICS_PATH, JSON.stringify(relicsData, null, 2), 'utf8');
    console.log(`[ducats] 已回填 data/relics.json（命中 ${stats.matched} / ${stats.totalItems} 项，Prime 物品 ${stats.totalPrime} 项）`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch(err => {
    console.error('[ducats] 执行失败:', err);
    process.exit(1);
  });
}
