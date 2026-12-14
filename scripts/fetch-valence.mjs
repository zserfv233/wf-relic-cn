#!/usr/bin/env node
/**
 * scripts/fetch-valence.mjs
 * 抓取国际服武器效价轮换数据（终幕武器 & 信条近战）并写入 data/valence.json，
 * 供 GitHub Pages 纯静态部署时在「今日情报」中直接展示。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const OUT_FILE = path.join(ROOT_DIR, 'data', 'valence.json');

const SOURCES = [
  'https://wf-relic-cn-live.zserfv233.chatgpt.site/api/valence'
];

async function fetchValence() {
  let lastErr = null;
  for (const url of SOURCES) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20_000);
    try {
      const res = await fetch(url, {
        signal: controller.signal,
        headers: {
          Accept: 'application/json',
          'User-Agent': 'wf-relic-cn-valence-updater/1.0'
        }
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
      const data = await res.json();
      if (!Array.isArray(data?.groups) || data.groups.length === 0) {
        throw new Error(`Invalid valence payload from ${url}`);
      }
      return {
        source: data.source || 'https://worldstate.wf.wiki/',
        groups: data.groups,
        updatedAt: data.updatedAt || new Date().toISOString(),
        stale: Boolean(data.stale)
      };
    } catch (err) {
      lastErr = err;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr || new Error('Failed to fetch valence data');
}

async function main() {
  try {
    const payload = await fetchValence();
    fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
    fs.writeFileSync(OUT_FILE, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    console.log(`✅ 已更新 ${OUT_FILE}（${payload.groups.length} 组，更新于 ${payload.updatedAt}）`);
  } catch (err) {
    console.error('⚠️ 抓取武器效价失败:', err.message);
    if (fs.existsSync(OUT_FILE)) {
      console.log('ℹ️ 保留已有 data/valence.json，避免中断构建。');
      process.exit(0);
    }
    process.exit(1);
  }
}

main();
