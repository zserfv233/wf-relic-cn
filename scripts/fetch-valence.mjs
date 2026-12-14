#!/usr/bin/env node
/**
 * scripts/fetch-valence.mjs
 * 直接从 worldstate.wf.wiki 实时解析国际服武器效价轮换（终幕武器 & 信条武器）
 * 并写入 data/valence.json，供纯静态站点与降级兜底使用。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const OUT_FILE = path.join(ROOT_DIR, 'data', 'valence.json');

const SOURCE_URL = 'https://worldstate.wf.wiki/';

const ELEMENT_ZH = {
  Impact: '冲击',
  Heat: '火焰',
  Cold: '冰冻',
  Electricity: '电击',
  Toxin: '毒素',
  Magnetic: '磁力',
  Radiation: '辐射'
};

function extractBalancedObject(str, openBraceIdx) {
  let depth = 0;
  let inStr = false;
  let escaped = false;
  for (let i = openBraceIdx; i < str.length; i += 1) {
    const ch = str[i];
    if (inStr) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return str.slice(openBraceIdx, i + 1);
    }
  }
  return null;
}

export function parseTenetCodaFromHtml(html) {
  if (typeof html !== 'string' || !html) return null;

  // 1) 优先匹配 Next.js RSC 转义串中的 \"tenetCoda\":{...}
  let rawObj = null;
  const escapedMarker = '\\"tenetCoda\\":{';
  const escIdx = html.indexOf(escapedMarker);
  if (escIdx !== -1) {
    const slice = html.slice(escIdx + '\\"tenetCoda\\":'.length, escIdx + 30_000);
    // 把 RSC 单层字符串转义还原为标准 JSON
    const unescaped = slice.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    rawObj = extractBalancedObject(unescaped, 0);
  }

  // 2) 回退匹配未转义的 "tenetCoda":{...}
  if (!rawObj) {
    const plainMarker = '"tenetCoda":{';
    const plainIdx = html.indexOf(plainMarker);
    if (plainIdx !== -1) {
      rawObj = extractBalancedObject(html, plainIdx + '"tenetCoda":'.length);
    }
  }

  if (!rawObj) return null;
  let parsed;
  try {
    parsed = JSON.parse(rawObj);
  } catch {
    return null;
  }

  const fmtRows = (list) => (Array.isArray(list) ? list : [])
    .filter(w => w && typeof w.name === 'string' && Number.isFinite(Number(w.bonus)))
    .map(w => {
      const elem = (typeof w.element === 'string' && w.element.trim())
        || ELEMENT_ZH[w.elementKey]
        || String(w.elementKey || '');
      const bonus = Number(w.bonus);
      const bonusStr = Number.isInteger(bonus) ? String(bonus) : String(Number(bonus.toFixed(1)));
      return `${w.name.trim()} · ${elem} ${bonusStr}%`;
    });

  const toIso = (ms) => {
    const n = Number(ms);
    return Number.isFinite(n) && n > 1e12 ? new Date(n).toISOString() : undefined;
  };

  const groups = [];
  const codaRows = fmtRows(parsed.coda);
  if (codaRows.length > 0) {
    const batch = typeof parsed.codaBatch === 'string' && /^[A-Z0-9]{1,4}$/i.test(parsed.codaBatch.trim())
      ? `（${parsed.codaBatch.trim().toUpperCase()} 批）`
      : '';
    const g = { title: `终幕武器${batch}`, rows: codaRows };
    const exp = toIso(parsed.codaExpiry);
    if (exp) g.expires = exp;
    groups.push(g);
  }

  const tenetRows = fmtRows(parsed.tenet);
  if (tenetRows.length > 0) {
    const g = { title: '信条近战 / 佩兰商店', rows: tenetRows };
    const exp = toIso(parsed.expiry);
    if (exp) g.expires = exp;
    groups.push(g);
  }

  if (groups.length === 0) return null;
  return {
    source: SOURCE_URL,
    groups,
    updatedAt: new Date().toISOString(),
    stale: false
  };
}

export async function fetchValence() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const res = await fetch(SOURCE_URL, {
      signal: controller.signal,
      redirect: 'manual',
      headers: {
        Accept: 'text/html,application/xhtml+xml',
        'User-Agent': 'wf-relic-cn-valence-updater/2.0'
      }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${SOURCE_URL}`);
    const html = await res.text();
    const parsed = parseTenetCodaFromHtml(html);
    if (!parsed) throw new Error(`Failed to extract tenetCoda payload from ${SOURCE_URL}`);
    return parsed;
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  try {
    const payload = await fetchValence();
    fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
    fs.writeFileSync(OUT_FILE, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    console.log(`✅ 已更新 ${OUT_FILE}（${payload.groups.map(g => `${g.title}:${g.rows.length}件`).join(' / ')}，更新于 ${payload.updatedAt}）`);
  } catch (err) {
    console.error('⚠️ 抓取武器效价失败:', err.message);
    if (fs.existsSync(OUT_FILE)) {
      console.log('ℹ️ 保留已有 data/valence.json，避免中断构建。');
      process.exit(0);
    }
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main();
}
