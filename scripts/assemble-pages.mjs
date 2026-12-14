#!/usr/bin/env node
/**
 * scripts/assemble-pages.mjs
 * P3-02 & P1-06：构建 GitHub Pages 静态产物目录（默认 _site）
 * - 使用实际检出提交号 (git rev-parse --short=8 HEAD) 注入版本，不受 workflow_run 旧 GITHUB_SHA 干扰
 * - 注入 index.html / live.html 入口、所有静态/动态 ES Module JS 导入以及数据版本号
 * - 断言每一项关键版本注入必须命中，缺失即构建失败
 * - 排除个人隐私预置文件 (owner-inventory.json)
 * - 对全部输出 JS 执行 node --check 语法校验，对全部输出 JSON 执行解析压缩校验
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const EXCLUDED_DATA_FILES = new Set(['owner-inventory.json']);

export function resolveCheckedOutSha(rootDir = ROOT_DIR) {
  try {
    const out = execFileSync('git', ['rev-parse', '--short=8', 'HEAD'], {
      cwd: rootDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
    if (/^[0-9a-f]{7,12}$/i.test(out)) return out;
  } catch {
    // fallback below
  }
  const envSha = String(process.env.GITHUB_SHA || '').trim();
  if (/^[0-9a-f]{7,40}$/i.test(envSha)) return envSha.slice(0, 8);
  throw new Error('无法解析检出提交号 (HEAD / GITHUB_SHA)');
}

export function stampHtmlEntry(html, versionTag, { requiredAssets = ['./css/style.css', './js/app.js'] } = {}) {
  let out = String(html || '');
  let replacements = 0;

  for (const asset of requiredAssets) {
    const escaped = asset.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(["'])${escaped}(\\?v=[^"']+)?(["'])`, 'g');
    let hits = 0;
    out = out.replace(re, (_m, q1, _oldV, q2) => {
      hits++;
      return `${q1}${asset}?v=${versionTag}${q2}`;
    });
    if (hits === 0) {
      throw new Error(`Pages 版本注入缺失：未在入口 HTML 中匹配到 ${asset}`);
    }
    replacements += hits;
  }

  return { html: out, replacements };
}

export function stampJsModuleImports(code, versionTag) {
  let out = String(code || '');
  let replacements = 0;

  // 1. 静态 import/export ... from './xxx.js'
  out = out.replace(
    /(\bfrom\s+["'])(\.\.?\/[A-Za-z0-9_./-]+\.js)(?:\?v=[^"']+)?(["'])/g,
    (_m, p1, spec, p3) => {
      replacements++;
      return `${p1}${spec}?v=${versionTag}${p3}`;
    }
  );

  // 2. 动态 import('./xxx.js')
  out = out.replace(
    /(\bimport\s*\(\s*["'])(\.\.?\/[A-Za-z0-9_./-]+\.js)(?:\?v=[^"']+)?(["']\s*\))/g,
    (_m, p1, spec, p3) => {
      replacements++;
      return `${p1}${spec}?v=${versionTag}${p3}`;
    }
  );

  return { code: out, replacements };
}

function copyRecursive(src, dst, { excludeBasenames = new Set() } = {}) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
      if (excludeBasenames.has(ent.name)) continue;
      copyRecursive(path.join(src, ent.name), path.join(dst, ent.name), { excludeBasenames });
    }
  } else {
    if (excludeBasenames.has(path.basename(src))) return;
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
}

export function assemblePagesSite({
  rootDir = ROOT_DIR,
  outDir = path.join(rootDir, '_site'),
  versionTag = ''
} = {}) {
  const sha = versionTag || resolveCheckedOutSha(rootDir);

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  const copyEntries = ['index.html', 'live.html', 'css', 'js', 'data', 'config'];
  for (const rel of copyEntries) {
    const src = path.join(rootDir, rel);
    if (!fs.existsSync(src)) {
      throw new Error(`Pages 构建缺少必需资源: ${rel}`);
    }
    copyRecursive(src, path.join(outDir, rel), {
      excludeBasenames: rel === 'data' ? EXCLUDED_DATA_FILES : new Set()
    });
  }

  // 双重保险：确认产物中绝不含个人库存文件
  for (const forbidden of EXCLUDED_DATA_FILES) {
    const forbiddenPath = path.join(outDir, 'data', forbidden);
    if (fs.existsSync(forbiddenPath)) {
      fs.rmSync(forbiddenPath, { force: true });
    }
  }

  // 1. index.html 版本注入 + 断言
  const idxPath = path.join(outDir, 'index.html');
  const idxStamped = stampHtmlEntry(fs.readFileSync(idxPath, 'utf8'), sha, {
    requiredAssets: ['./css/style.css', './js/app.js']
  });
  fs.writeFileSync(idxPath, idxStamped.html);

  // 2. live.html（若存在 CSS/JS 引用也同步注入）
  const livePath = path.join(outDir, 'live.html');
  let liveReplacements = 0;
  if (fs.existsSync(livePath)) {
    const liveHtml = fs.readFileSync(livePath, 'utf8');
    if (liveHtml.includes('./css/style.css') && liveHtml.includes('./js/live.js')) {
      const liveStamped = stampHtmlEntry(liveHtml, sha, {
        requiredAssets: ['./css/style.css', './js/live.js']
      });
      fs.writeFileSync(livePath, liveStamped.html);
      liveReplacements = liveStamped.replacements;
    }
  }

  // 3. JS 静态与动态导入版本注入 + 全量语法校验
  let jsImportReplacements = 0;
  let checkedJsFiles = 0;
  const walkJs = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walkJs(full);
        continue;
      }
      if (!ent.name.endsWith('.js')) continue;
      const stamped = stampJsModuleImports(fs.readFileSync(full, 'utf8'), sha);
      fs.writeFileSync(full, stamped.code);
      jsImportReplacements += stamped.replacements;

      // 语法校验，防止版本替换误伤字符串/模板字面量
      execFileSync(process.execPath, ['--check', full], { stdio: 'pipe' });
      checkedJsFiles++;
    }
  };
  walkJs(path.join(outDir, 'js'));

  if (jsImportReplacements < 10) {
    throw new Error(`Pages 版本注入异常：仅命中 ${jsImportReplacements} 处 JS 模块导入，预期 >= 10`);
  }

  // 4. 校验并压缩 data/*.json，写入数据构建版本清单
  const dataOutDir = path.join(outDir, 'data');
  let jsonFiles = 0;
  for (const f of fs.readdirSync(dataOutDir)) {
    if (!f.endsWith('.json')) continue;
    const p = path.join(dataOutDir, f);
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    fs.writeFileSync(p, JSON.stringify(parsed));
    jsonFiles++;
  }

  fs.writeFileSync(path.join(outDir, '.nojekyll'), '');

  return {
    versionTag: sha,
    htmlReplacements: idxStamped.replacements + liveReplacements,
    jsImportReplacements,
    checkedJsFiles,
    jsonFiles
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const outArgIdx = process.argv.indexOf('--out');
  const outDir = outArgIdx >= 0 && process.argv[outArgIdx + 1]
    ? path.resolve(process.argv[outArgIdx + 1])
    : path.join(ROOT_DIR, '_site');
  const report = assemblePagesSite({ rootDir: ROOT_DIR, outDir });
  console.log(
    `[assemble-pages] OK sha=${report.versionTag} htmlHits=${report.htmlReplacements} jsImports=${report.jsImportReplacements} checkedJs=${report.checkedJsFiles} jsonFiles=${report.jsonFiles}`
  );
}
