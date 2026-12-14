#!/usr/bin/env node
/**
 * scripts/build-details.mjs
 * 自动增量构建与更新 data/details.json（游戏原版插图、MOD 卡面、中文说明与各等级属性）
 * - P2-08：按来源有效性更新同长度 MOD 等级/描述/兼容类型/插图，人工覆盖翻译独立保留（config/details-overrides.json）
 * - P2-09：分来源输出成功状态、时间与各字段覆盖率报告；关键来源失败保留旧内容并显式告警
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getExtraPrimeItems } from '../js/lib/prime-planner.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const DEFAULT_DATA_DIR = path.join(ROOT_DIR, 'data');
const DEFAULT_OVERRIDES_PATH = path.join(ROOT_DIR, 'config', 'details-overrides.json');

const WFCD_BASE = 'https://raw.githubusercontent.com/WFCD/warframe-items/master/data/json';
export const EXTRA_WFCD_FILES = [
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
  const opts = {
    rawDir: path.join(ROOT_DIR, '.tmp-raw-details'),
    download: false,
    strict: false
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--raw' && argv[i + 1]) {
      opts.rawDir = path.resolve(argv[++i]);
    } else if (argv[i] === '--download') {
      opts.download = true;
    } else if (argv[i] === '--strict') {
      opts.strict = true;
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

async function fetchJsonWithTimeout(url, headers = {}, { fetchImpl = globalThis.fetch, timeoutMs = 25000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      headers: { 'User-Agent': 'wf-relic-cn/details-builder', ...headers },
      signal: controller.signal
    });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const data = await res.json();
    return { ok: true, data };
  } catch (err) {
    return { ok: false, error: err?.message || 'network_error' };
  } finally {
    clearTimeout(timer);
  }
}

async function loadOrFetchRaw(rawDir, fileName, url, headers = {}, { allowDownload = false, fetchImpl = globalThis.fetch } = {}) {
  const filePath = path.join(rawDir, fileName);
  if (fs.existsSync(filePath)) {
    try {
      const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const stat = fs.statSync(filePath);
      return { status: 'ok', data, updatedAt: stat.mtime.toISOString(), source: 'cache' };
    } catch (err) {
      if (!allowDownload) {
        return { status: 'error', data: null, error: `corrupted_cache: ${err?.message || 'parse error'}` };
      }
    }
  }
  if (!allowDownload) {
    return { status: 'missing', data: null, error: 'not_downloaded' };
  }

  const fetched = await fetchJsonWithTimeout(url, headers, { fetchImpl });
  if (fetched.ok && fetched.data !== null) {
    fs.mkdirSync(rawDir, { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(fetched.data));
    return { status: 'ok', data: fetched.data, updatedAt: new Date().toISOString(), source: 'download' };
  }
  return { status: 'error', data: null, error: fetched.error || 'fetch_failed' };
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

function hasCjk(text = '') {
  return /[\u4e00-\u9fff]/.test(String(text || ''));
}

export async function buildDetails({
  rawDir,
  dataDir = DEFAULT_DATA_DIR,
  overridesPath = DEFAULT_OVERRIDES_PATH,
  download = false,
  fetchImpl = globalThis.fetch
} = {}) {
  const detailsPath = path.join(dataDir, 'details.json');
  const existing = readJsonSafe(detailsPath, {}) || {};
  const manualOverrides = readJsonSafe(overridesPath, {}) || {};
  const details = {};
  for (const [k, v] of Object.entries(existing)) {
    if (v && typeof v === 'object') details[k] = { ...v };
  }

  const relicsJson = readJsonSafe(path.join(dataDir, 'relics.json'), { relics: [], items: {} });
  const arcanes = readJsonSafe(path.join(dataDir, 'arcanes.json'), []);
  const mods = readJsonSafe(path.join(dataDir, 'mods.json'), []);
  const rivens = readJsonSafe(path.join(dataDir, 'rivens.json'), []);

  const sourceReport = {};

  // 1. 加载共享原始数据（WFM v2 图标 + WFCD 中文翻译表）
  const wfmLoaded = await loadOrFetchRaw(
    rawDir,
    'wfm_items_v2.json',
    'https://api.warframe.market/v2/items',
    { Language: 'zh-hans' },
    { allowDownload: download, fetchImpl }
  );
  const wfmItems = Array.isArray(wfmLoaded.data?.data)
    ? wfmLoaded.data.data
    : (Array.isArray(wfmLoaded.data) ? wfmLoaded.data : []);
  sourceReport['wfm_items_v2.json'] = {
    status: wfmLoaded.status === 'ok' && wfmItems.length > 0 ? 'ok' : (wfmLoaded.status === 'ok' ? 'error' : wfmLoaded.status),
    count: wfmItems.length,
    updatedAt: wfmLoaded.updatedAt || null,
    error: wfmLoaded.error || (wfmLoaded.status === 'ok' && wfmItems.length === 0 ? 'empty_payload' : null)
  };

  const zhLoaded = await loadOrFetchRaw(
    rawDir,
    'zh.json',
    `${WFCD_BASE}/i18n/zh.json`,
    {},
    { allowDownload: download, fetchImpl }
  );
  const zhMap = zhLoaded.data && typeof zhLoaded.data === 'object' && !Array.isArray(zhLoaded.data) ? zhLoaded.data : {};
  sourceReport['zh.json'] = {
    status: zhLoaded.status === 'ok' && Object.keys(zhMap).length > 0 ? 'ok' : (zhLoaded.status === 'ok' ? 'error' : zhLoaded.status),
    count: Object.keys(zhMap).length,
    updatedAt: zhLoaded.updatedAt || null,
    error: zhLoaded.error || null
  };

  // 索引 WFM v2 物品的 icon 与 thumb
  const wfmBySlug = new Map();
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

  // 2. 加载 WFCD 装备 / MOD / 赋能元数据（分来源记录状态，任一失败保留已有条目并告警）
  const wfcdByName = new Map();
  const wfcdSetBySlug = new Map();
  for (const fileName of EXTRA_WFCD_FILES) {
    const loaded = await loadOrFetchRaw(rawDir, fileName, `${WFCD_BASE}/${fileName}`, {}, { allowDownload: download, fetchImpl });
    const list = Array.isArray(loaded.data) ? loaded.data : null;
    sourceReport[fileName] = {
      status: loaded.status === 'ok' && list ? 'ok' : (loaded.status === 'ok' ? 'error' : loaded.status),
      count: list ? list.length : 0,
      updatedAt: loaded.updatedAt || null,
      error: loaded.error || (loaded.status === 'ok' && !list ? 'invalid_array' : null)
    };
    if (!list) continue;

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

  // P2-08：按上游有效性更新已有字段（包括同长度 MOD 等级变动、描述、兼容类型与插图），
  // 若上游缺失则保留旧值不清空；人工覆盖字段在最后统一独立保留。
  const upsert = (key, patch = {}) => {
    if (!key) return;
    const cur = details[key] ? { ...details[key] } : {};
    if (patch.description && String(patch.description).trim()) {
      // 若现有是中文描述而新上游因缺 zh.json 退化成了纯英文，则保留中文；否则正常更新
      const nextDesc = String(patch.description).trim();
      if (!cur.description || hasCjk(nextDesc) || !hasCjk(cur.description)) {
        cur.description = nextDesc;
      }
    }
    if (Array.isArray(patch.levels) && patch.levels.length > 0) {
      const nextHasZh = patch.levels.some(hasCjk);
      const curHasZh = Array.isArray(cur.levels) && cur.levels.some(hasCjk);
      if (!Array.isArray(cur.levels) || nextHasZh || !curHasZh) {
        cur.levels = patch.levels;
      }
    }
    if (patch.compat && String(patch.compat).trim()) {
      cur.compat = String(patch.compat).trim();
    }
    if (patch.art && String(patch.art).trim()) {
      cur.art = String(patch.art).trim();
    }
    if (patch.icon && String(patch.icon).trim()) cur.icon = String(patch.icon).trim();
    if (patch.thumb && String(patch.thumb).trim()) cur.thumb = String(patch.thumb).trim();

    // 独立应用人工覆盖（高优先级，永不被上游覆盖）
    const ov = manualOverrides[key];
    if (ov && typeof ov === 'object') {
      for (const [fk, fv] of Object.entries(ov)) {
        if (fv !== undefined && fv !== null && fv !== '') cur[fk] = fv;
      }
    }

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

  // 确保纯人工覆盖条目也得到保留
  for (const [k, ov] of Object.entries(manualOverrides)) {
    if (ov && typeof ov === 'object' && details[k]) {
      details[k] = { ...details[k], ...ov };
    }
  }

  // 6. 排序写回与分维度覆盖率统计（P2-09）
  const prevCount = Object.keys(existing).length;
  const nextCount = Object.keys(details).length;
  if (nextCount < prevCount) {
    throw new Error(`details.json 安全保护触发：新条目数 (${nextCount}) 少于原有条目数 (${prevCount})`);
  }

  const coverage = {
    total: nextCount,
    withArt: 0,
    withIcon: 0,
    withLevels: 0,
    withZhDesc: 0
  };
  for (const rec of Object.values(details)) {
    if (rec?.art) coverage.withArt++;
    if (rec?.icon || rec?.thumb) coverage.withIcon++;
    if (Array.isArray(rec?.levels) && rec.levels.length > 0) coverage.withLevels++;
    if (rec?.description && hasCjk(rec.description)) coverage.withZhDesc++;
  }

  const failedSources = Object.entries(sourceReport)
    .filter(([, info]) => info.status !== 'ok')
    .map(([name, info]) => ({ name, status: info.status, error: info.error }));

  const sorted = {};
  for (const k of Object.keys(details).sort()) {
    sorted[k] = details[k];
  }
  fs.writeFileSync(detailsPath, JSON.stringify(sorted));
  return {
    prevCount,
    nextCount,
    added: nextCount - prevCount,
    sourceReport,
    failedSources,
    coverage
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  const res = await buildDetails(opts);
  console.log(`[build-details] 完成：${res.prevCount} -> ${res.nextCount} 条（新增 ${res.added} 条）`);
  console.log(`[build-details] 覆盖率：插图 ${res.coverage.withArt}/${res.coverage.total} · 图标 ${res.coverage.withIcon}/${res.coverage.total} · 等级 ${res.coverage.withLevels} · 中文描述 ${res.coverage.withZhDesc}`);
  for (const [name, info] of Object.entries(res.sourceReport)) {
    const tag = info.status === 'ok' ? 'OK' : `WARN(${info.status})`;
    console.log(`  - ${name}: ${tag} count=${info.count}${info.updatedAt ? ` updated=${info.updatedAt}` : ''}${info.error ? ` err=${info.error}` : ''}`);
  }
  if (res.failedSources.length > 0) {
    console.warn(`::warning title=build-details partial source failure::部分上游来源未就绪（已保留旧内容）: ${res.failedSources.map(s => `${s.name}:${s.status}`).join(', ')}`);
    if (opts.strict) {
      process.exit(1);
    }
  }
}
