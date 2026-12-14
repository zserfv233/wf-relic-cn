#!/usr/bin/env node
/**
 * scripts/build-details.mjs
 * 自动增量构建与更新 data/details.json（游戏原版插图、MOD 卡面、中文说明与各等级属性）
 * 策略：以现有 data/details.json 为安全基线，合并最新 WFCD + Warframe.Market v2 元数据，
 * 新增 Prime 战甲/武器/遗物/MOD/赋能自动补图补文，永不因单个源波动丢失已有数据。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getExtraPrimeItems } from '../js/lib/prime-planner.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT_DIR, 'data');

const WFCD_BASE = 'https://raw.githubusercontent.com/WFCD/warframe-items/master/data/json';
const EXTRA_WFCD_FILES = [
  'Mods.json',
  'Arcanes.json',
  'Warframes.json',
  'Primary.json',
  'Secondary.json',
  'Melee.json',
  'Sentinels.json',
  'Archwing.json'
];

const RELIC_TIER_ART = {
  Lith: 'RelicLithD.png',
  Meso: 'RelicMesoD.png',
  Neo: 'RelicNeoD.png',
  Axi: 'RelicAxiD.png',
  Requiem: 'RelicRequiem.png',
  Vanguard: 'RelicAxiD.png'
};

const RELIC_DESC_STANDARD = '在对应时代的虚空裂缝中收集 10 个反应物来开启遗物。使用虚空光体精炼可提高稀有奖励的概率。';
const RELIC_DESC_REQUIEM = '在赤毒要塞对应的安魂虚空裂缝中开启，用于获取灭骸之刃所需的安魂 Mod 与赤毒等奖励。';

const COMPAT_ZH = {
  WARFRAME: '战甲',
  PRIMARY: '主武器',
  RIFLE: '步枪',
  SHOTGUN: '霰弹枪',
  SNIPER: '狙击枪',
  BOW: '弓箭',
  SECONDARY: '副武器',
  PISTOL: '手枪',
  MELEE: '近战',
  ARCHWING: '曲翼',
  ARCHGUN: '曲翼枪械',
  ARCHMELEE: '曲翼近战',
  COMPANION: '同伴',
  SENTINEL: '守护',
  BEAST: '野兽',
  KUBROW: '库狛',
  KAVAT: '库娃',
  MOA: '恐鸟',
  NECRAMECH: '殁世机甲',
  PARAZON: '灭骸之刃',
  RAILJACK: '航道星舰',
  AURA: '光环',
  STANCE: '架势',
  EXILUS: '特殊功能槽'
};

function parseArgs(argv) {
  const opts = { rawDir: path.join(ROOT_DIR, '.tmp-raw-details'), download: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--raw' && argv[i + 1]) {
      opts.rawDir = path.resolve(argv[++i]);
    } else if (argv[i] === '--download') {
      opts.download = true;
    }
  }
  return opts;
}

function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

async function fetchJsonWithTimeout(url, headers = {}, timeoutMs = 25000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'wf-relic-cn/details-builder', ...headers },
      signal: controller.signal
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function loadOrFetchRaw(rawDir, fileName, url, headers = {}, allowDownload = false) {
  const filePath = path.join(rawDir, fileName);
  const cached = readJsonSafe(filePath, null);
  if (cached !== null) return cached;
  if (!allowDownload) return null;

  const data = await fetchJsonWithTimeout(url, headers);
  if (data !== null) {
    fs.mkdirSync(rawDir, { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(data));
  }
  return data;
}

function normalizeNameKey(name = '') {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '');
}

function formatLevels(levelStats = [], zhLevelStats = null) {
  const src = Array.isArray(zhLevelStats) && zhLevelStats.length > 0 ? zhLevelStats : levelStats;
  if (!Array.isArray(src) || src.length === 0) return null;
  const out = src
    .map(lvl => {
      if (typeof lvl === 'string') return lvl.trim();
      if (Array.isArray(lvl?.stats)) return lvl.stats.map(s => String(s || '').trim()).filter(Boolean).join('\n');
      return '';
    })
    .filter(Boolean);
  return out.length > 0 ? out : null;
}

function translateCompat(rawCompat = '') {
  const clean = String(rawCompat || '').trim();
  if (!clean) return '';
  const upper = clean.toUpperCase();
  return COMPAT_ZH[upper] || clean;
}

export async function buildDetails({ rawDir, download = false } = {}) {
  const detailsPath = path.join(DATA_DIR, 'details.json');
  const existing = readJsonSafe(detailsPath, {}) || {};
  const details = {};
  for (const [k, v] of Object.entries(existing)) {
    if (v && typeof v === 'object') details[k] = { ...v };
  }

  const relicsJson = readJsonSafe(path.join(DATA_DIR, 'relics.json'), { relics: [], items: {} });
  const arcanes = readJsonSafe(path.join(DATA_DIR, 'arcanes.json'), []);
  const mods = readJsonSafe(path.join(DATA_DIR, 'mods.json'), []);
  const rivens = readJsonSafe(path.join(DATA_DIR, 'rivens.json'), []);

  // 1. 加载共享原始数据（WFM v2 图标 + WFCD 中文翻译表）
  const wfmRaw = await loadOrFetchRaw(
    rawDir,
    'wfm_items_v2.json',
    'https://api.warframe.market/v2/items',
    { Language: 'zh-hans' },
    download
  );
  const zhMap = await loadOrFetchRaw(rawDir, 'zh.json', `${WFCD_BASE}/i18n/zh.json`, {}, download) || {};

  // 索引 WFM v2 物品的 icon 与 thumb
  const wfmBySlug = new Map();
  const wfmItems = Array.isArray(wfmRaw?.data) ? wfmRaw.data : (Array.isArray(wfmRaw) ? wfmRaw : []);
  for (const it of wfmItems) {
    const slug = String(it?.slug || '').trim();
    if (!slug) continue;
    const zhI18n = it?.i18n?.['zh-hans'] || it?.i18n?.en || {};
    const icon = zhI18n.icon || it?.icon || '';
    const thumb = zhI18n.thumb || it?.thumb || '';
    if (icon || thumb) {
      wfmBySlug.set(slug, { icon, thumb });
    }
  }

  // 2. 加载 WFCD 装备 / MOD / 赋能元数据（取原版插图 art、中文描述与等级属性）
  const wfcdByName = new Map();
  const wfcdSetBySlug = new Map();
  for (const fileName of EXTRA_WFCD_FILES) {
    const list = await loadOrFetchRaw(rawDir, fileName, `${WFCD_BASE}/${fileName}`, {}, download);
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const name = String(item?.name || '').trim();
      if (!name) continue;
      const key = normalizeNameKey(name);
      const zhRec = item.uniqueName ? zhMap[item.uniqueName] : null;
      const art = item.imageName || '';
      const description = String(zhRec?.description || item.description || '').trim();
      const levels = formatLevels(item.levelStats, zhRec?.levelStats);
      const compat = translateCompat(item.compatName || '');
      const record = { name, art, description, levels, compat };
      if (!wfcdByName.has(key) || (record.levels && !wfcdByName.get(key).levels)) {
        wfcdByName.set(key, record);
      }
      if (/prime$/i.test(name)) {
        wfcdSetBySlug.set(key, record);
      }
    }
  }

  const upsert = (key, patch = {}) => {
    if (!key) return;
    const cur = details[key] ? { ...details[key] } : {};
    if (patch.description && !cur.description) cur.description = patch.description;
    if (patch.levels && (!Array.isArray(cur.levels) || cur.levels.length < patch.levels.length)) {
      cur.levels = patch.levels;
    }
    if (patch.compat && !cur.compat) cur.compat = patch.compat;
    if (patch.art && !cur.art) cur.art = patch.art;
    if (patch.icon) cur.icon = patch.icon;
    if (patch.thumb) cur.thumb = patch.thumb;
    if (Object.keys(cur).length > 0) {
      details[key] = cur;
    }
  };

  // 3. 补全遗物插图与基础说明
  for (const r of (relicsJson.relics || [])) {
    if (!r?.id) continue;
    const art = RELIC_TIER_ART[r.tier] || 'RelicLithD.png';
    const description = r.tier === 'Requiem' ? RELIC_DESC_REQUIEM : RELIC_DESC_STANDARD;
    upsert(r.id, { art, description });
  }

  // 4. 补全 Prime 部件与成品插图/中文背景说明（含加拉亚/杀格等非遗物配方装备）
  const allPrimeItems = { ...getExtraPrimeItems(), ...(relicsJson.items || {}) };
  for (const [slug, item] of Object.entries(allPrimeItems)) {
    const key = item?.marketSlug || slug;
    const wfm = wfmBySlug.get(key) || {};
    const mPrime = String(item?.name || '').match(/^(.+?\s+Prime)\s+(.+)$/i);
    let art = '';
    let description = '';
    if (mPrime) {
      const setKey = normalizeNameKey(mPrime[1]);
      const setRec = wfcdSetBySlug.get(setKey);
      if (setRec) {
        art = setRec.art || '';
        const setZh = String(item?.zhName || '').match(/^(.+?Prime)/i)?.[1] || mPrime[1];
        const prefix = /blueprint$/i.test(mPrime[2]) && mPrime[2].toLowerCase() === 'blueprint'
          ? `用于铸造${setZh}`
          : `制作所需部件 · ${setZh}`;
        if (setRec.description) {
          description = `${prefix}\n${setRec.description}`;
        }
      }
    }
    upsert(key, { ...wfm, art, description });
  }

  // 5. 补全赋能、MOD、未开紫卡
  for (const arc of arcanes) {
    const key = arc?.slug;
    if (!key) continue;
    const wfm = wfmBySlug.get(key) || {};
    const wfcd = wfcdByName.get(normalizeNameKey(arc.name)) || {};
    upsert(key, {
      ...wfm,
      art: wfcd.art,
      description: wfcd.description,
      levels: wfcd.levels
    });
  }

  for (const mod of mods) {
    const key = mod?.slug;
    if (!key) continue;
    const wfm = wfmBySlug.get(key) || {};
    const wfcd = wfcdByName.get(normalizeNameKey(mod.name)) || {};
    upsert(key, {
      ...wfm,
      art: wfcd.art,
      description: wfcd.description,
      levels: wfcd.levels,
      compat: wfcd.compat
    });
  }

  for (const riv of rivens) {
    const key = riv?.slug;
    if (!key) continue;
    const wfm = wfmBySlug.get(key) || {};
    upsert(key, {
      ...wfm,
      description: '装备后完成卡面指定的挑战即可揭开。对应武器与随机属性在揭开后确定。'
    });
  }

  // 6. 排序写回（严格保护：条目数不得少于更新前基线）
  const prevCount = Object.keys(existing).length;
  const nextCount = Object.keys(details).length;
  if (nextCount < prevCount) {
    throw new Error(`details.json 安全保护触发：新条目数 (${nextCount}) 少于原有条目数 (${prevCount})`);
  }

  const sorted = {};
  for (const k of Object.keys(details).sort()) {
    sorted[k] = details[k];
  }
  fs.writeFileSync(detailsPath, JSON.stringify(sorted));
  return { prevCount, nextCount, added: nextCount - prevCount };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  const res = await buildDetails(opts);
  console.log(`[build-details] 完成：${res.prevCount} -> ${res.nextCount} 条（新增 ${res.added} 条）`);
}
