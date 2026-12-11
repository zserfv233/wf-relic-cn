/**
 * js/lib/screenshot-import.js
 * Warframe 截图 OCR 预处理 + 游戏内中英文库存文本智能解析引擎
 * 纯解析函数可在 Node.js 单元测试中离线确定性验证，浏览器端按需懒加载 Tesseract.js
 */

import { normalizeVariant, makeEntryKey } from './inventory.js';

// 游戏 HUD 常见干扰词（防止误匹配物品名）
const UI_NOISE_WORDS = new Set([
  'search', 'filter', 'sort', 'sell', 'refine', 'equip', 'exit', 'back', 'owned', 'all',
  'void traces', 'ducats', 'credits', 'platinum', 'inventory', 'relics', 'mods', 'arcanes',
  '搜索', '筛选', '排序', '出售', '精炼', '虚空光体', '杜卡德金币', '现金', '白金', '仓库', '库存',
  '全部', '已拥有', '返回', '退出', '装备', '选择遗物', '虚空遗物'
]);

const TIER_ALIASES = [
  { canonical: 'Lith', tierId: 'lith', patterns: ['lith', 'l1th', 'iith', '古纪'] },
  { canonical: 'Meso', tierId: 'meso', patterns: ['meso', 'mes0', '前纪'] },
  { canonical: 'Neo', tierId: 'neo', patterns: ['neo', 'ne0', '中纪'] },
  { canonical: 'Axi', tierId: 'axi', patterns: ['axi', 'ax1', '后纪'] },
  { canonical: 'Requiem', tierId: 'requiem', patterns: ['requiem', '安魂'] },
  { canonical: 'Vanguard', tierId: 'vanguard', patterns: ['vanguard', '先锋'] }
];

const REFINEMENT_KEYWORDS = [
  { variant: 'radiant', words: ['radiant', '光辉', 'rad'] },
  { variant: 'flawless', words: ['flawless', '无暇', 'flaw'] },
  { variant: 'exceptional', words: ['exceptional', '优良', 'exc'] },
  { variant: 'intact', words: ['intact', '完整', 'int'] }
];

/**
 * 从文本片段中检测遗物精炼等级
 */
export function detectRefinement(text, fallback = 'intact') {
  if (!text) return fallback;
  const lower = String(text).toLowerCase();
  for (const item of REFINEMENT_KEYWORDS) {
    for (const w of item.words) {
      if (/^[a-z]+$/.test(w)) {
        const re = new RegExp(`\\b${w}\\b`, 'i');
        if (re.test(lower)) return item.variant;
      } else if (lower.includes(w)) {
        return item.variant;
      }
    }
  }
  return fallback;
}

/**
 * 从文本片段中检测赋能/Mod 等级提示
 */
export function detectRankVariant(text, maxRank = 5) {
  if (!text) return 'r0';
  const s = String(text).toLowerCase();
  if (s.includes('满级') || s.includes('max rank') || s.includes('maxed')) {
    return `r${maxRank || 5}`;
  }
  const m = s.match(/(?:\brank\s*|\br)(\d{1,2})\b/i) || s.match(/(\d{1,2})\s*级/);
  if (m) {
    const num = Number(m[1]);
    if (Number.isInteger(num) && num > 0) {
      return `r${Math.min(num, maxRank || num)}`;
    }
  }
  return 'r0';
}

/**
 * 提取行首或行尾数量（如 "x5", "× 12", "[5]", "(3)", "5x", "Lith A1 Relic 5"）
 * 返回 { qty, cleanedText, explicitQty }
 */
export function extractQuantityFromSegment(segment) {
  let s = String(segment || '').trim();
  if (!s) return { qty: 1, cleanedText: '', explicitQty: false };

  // 1. 前缀数量： "5x ...", "x5 ...", "×5 ...", "[5] ..."
  const prefixMatch = s.match(/^(?:[x×*]\s*(\d{1,5})|(\d{1,5})\s*[x×*]|\[(\d{1,5})\]|\((\d{1,5})\))\s+(.+)$/i);
  if (prefixMatch) {
    const num = Number(prefixMatch[1] || prefixMatch[2] || prefixMatch[3] || prefixMatch[4]);
    if (num >= 1 && num <= 99999) {
      return { qty: num, cleanedText: prefixMatch[5].trim(), explicitQty: true };
    }
  }

  // 2. 后缀明确数量标记： "... x5", "... × 5", "... *5", "... [5]", "... (5)", "... 5个", "... 数量:5"
  const suffixExplicit = s.match(/^(.+?)\s*(?:[x×*]\s*(\d{1,5})|\[(\d{1,5})\]|\((\d{1,5})\)|(\d{1,5})\s*(?:个|件|张|把|套)|(?:数量|qty|count)\s*[:：]?\s*(\d{1,5}))$/i);
  if (suffixExplicit) {
    const num = Number(
      suffixExplicit[2] || suffixExplicit[3] || suffixExplicit[4] || suffixExplicit[5] || suffixExplicit[6]
    );
    if (num >= 1 && num <= 99999) {
      return { qty: num, cleanedText: suffixExplicit[1].trim(), explicitQty: true };
    }
  }

  // 3. 后缀纯数字（注意不要吞掉 "Lith A1" 里的 "A1" 或 "Rank 5"）：
  // 只有前面是空格且不紧跟在 "Rank"/"R" 后面时才视为数量
  const trailingNum = s.match(/^(.+?)\s+(\d{1,4})$/);
  if (trailingNum) {
    const head = trailingNum[1].trim();
    const num = Number(trailingNum[2]);
    if (!/\b(?:rank|tier|level|mk)\s*$/i.test(head) && num >= 1 && num <= 9999) {
      return { qty: num, cleanedText: head, explicitQty: true };
    }
  }

  return { qty: 1, cleanedText: s, explicitQty: false };
}

/**
 * 构建 OCR 专用快速匹配字典
 */
export function buildImportMatcher({ relics = [], items = {}, arcanes = [], rivens = [], mods = [] } = {}) {
  const relicsById = new Map();
  const relicCodeLookup = new Map(); // `${tierId}_${normalizedCode}` -> relic

  for (const r of relics) {
    relicsById.set(r.id, r);
    const parts = r.id.split('_');
    if (parts.length >= 2) {
      const tierId = parts[0].toLowerCase();
      const code = parts.slice(1).join('_').toLowerCase();
      relicCodeLookup.set(`${tierId}_${code}`, r);
    }
  }

  // 构建通用名称规范化索引（遗物奖励物品、赋能、紫卡、Mod）
  const exactNameMap = new Map();
  const normalizedList = [];

  const normStr = (str) => String(str || '')
    .toLowerCase()
    .replace(/[·•・\-_—()（）[\]【】'’"“”]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const registerEntity = (kind, id, zhName, enName, meta = {}) => {
    const record = { kind, id, zhName: zhName || enName, enName: enName || zhName, maxRank: meta.maxRank ?? null };
    const nZh = normStr(zhName);
    const nEn = normStr(enName);
    const nZhCompact = nZh.replace(/\s+/g, '');
    const nEnCompact = nEn.replace(/\s+/g, '');

    if (nZh) exactNameMap.set(nZh, record);
    if (nEn) exactNameMap.set(nEn, record);
    if (nZhCompact) exactNameMap.set(nZhCompact, record);
    if (nEnCompact) exactNameMap.set(nEnCompact, record);

    normalizedList.push({
      ...record,
      nZh,
      nEn,
      nZhCompact,
      nEnCompact
    });
  };

  for (const [slug, item] of Object.entries(items)) {
    registerEntity('item', slug, item.zhName, item.name, item);
  }
  for (const arc of arcanes) {
    registerEntity('arcane', arc.slug || arc.id, arc.zhName, arc.name, arc);
  }
  for (const riv of rivens) {
    registerEntity('riven', riv.slug || riv.id, riv.zhName, riv.name, riv);
  }
  for (const m of mods) {
    registerEntity('mod', m.slug || m.id, m.zhName, m.name, m);
  }

  return {
    relicsById,
    relicCodeLookup,
    exactNameMap,
    normalizedList,
    normStr
  };
}

/**
 * 修正 OCR 常见遗物编号误读并在真实遗物目录中校验
 * 例如：Al -> a1, A1 -> a1, S0 -> s8/s9 不乱猜，仅修复 1/I/l 与 0/O
 */
function resolveRelicFromTierAndCode(tierId, rawCode, relicCodeLookup) {
  const clean = String(rawCode || '').trim().toLowerCase();
  if (!clean) return null;

  // 1. 直接命中
  const direct = relicCodeLookup.get(`${tierId}_${clean}`);
  if (direct) return direct;

  // 2. 安魂遗物阿拉伯数字转罗马数字 (1->i, 2->ii, 3->iii, 4->iv)
  if (tierId === 'requiem') {
    const romanMap = { '1': 'i', '2': 'ii', '3': 'iii', '4': 'iv', 'l': 'i', 'll': 'ii', 'lll': 'iii', 'lv': 'iv' };
    if (romanMap[clean] && relicCodeLookup.has(`requiem_${romanMap[clean]}`)) {
      return relicCodeLookup.get(`requiem_${romanMap[clean]}`);
    }
  }

  // 3. 标准遗物：首字符是字母，后面数字里 OCR 常把 1 读成 l/i，把 0 读成 o
  if (clean.length >= 2) {
    const firstChar = clean[0] === '0' ? 'o' : (clean[0] === '1' ? 'i' : clean[0]);
    const tailFixed = clean.slice(1)
      .replace(/[li|]/g, '1')
      .replace(/o/g, '0');
    const candidate = `${tierId}_${firstChar}${tailFixed}`;
    if (relicCodeLookup.has(candidate)) {
      return relicCodeLookup.get(candidate);
    }
  }

  return null;
}

/**
 * 在单行文本中扫描所有遗物匹配项（支持一行并排多个遗物网格 OCR 输出！）
 * 例如："Lith A1 Relic x5   Meso D1 Relic [Radiant] x2" 或 "古纪 A1 遗物 x5"
 */
function scanRelicsInLine(line, matcher) {
  const tierPattern = TIER_ALIASES.flatMap(t => t.patterns).join('|');
  // 匹配：可选前置精炼标签 + 纪元名 + 编号 + 可选 "Relic/遗物" + 可选后置精炼标签 + 可选数量
  const relicRegex = new RegExp(
    `(?:[[(【（]\\s*(光辉|无暇|优良|完整|radiant|flawless|exceptional|intact)\\s*[\\])】）]\\s*)?` +
    `(?:(\\d{1,4})\\s*[x×*]\\s*)?` +
    `(${tierPattern})\\s*[-·]?\\s*([a-z0-9|]{1,7})` +
    `(?:\\s*(?:relic|遗物))?` +
    `(?:\\s*[[(【（]?\\s*(光辉|无暇|优良|完整|radiant|flawless|exceptional|intact)\\s*[\\])】）]?)?` +
    `(?:\\s*(?:[x×*]\\s*(\\d{1,4})|\\[(\\d{1,4})\\]|\\((\\d{1,4})\\)|(\\d{1,4})\\s*(?:个|件)|(?<=\\s)(\\d{1,4})(?=\\s|$)))?`,
    'gi'
  );

  const results = [];
  let match;
  while ((match = relicRegex.exec(line)) !== null) {
    const [fullMatch, preRef, preQty, rawTier, rawCode, postRef, qX, qBracket, qParen, qUnit, qBare] = match;
    const tierLower = rawTier.toLowerCase();
    const tierObj = TIER_ALIASES.find(t => t.patterns.includes(tierLower));
    if (!tierObj) continue;

    const relic = resolveRelicFromTierAndCode(tierObj.tierId, rawCode, matcher.relicCodeLookup);
    if (!relic) continue;

    const refinement = detectRefinement(preRef || postRef || '', 'intact');
    const rawQtyStr = preQty || qX || qBracket || qParen || qUnit || qBare;
    const qty = rawQtyStr ? Math.max(1, Math.min(99999, Number(rawQtyStr))) : 1;

    results.push({
      kind: 'relic',
      id: relic.id,
      zhName: relic.zhName,
      enName: relic.name,
      variant: refinement,
      qty,
      confidence: rawCode.toLowerCase() === relic.id.split('_').slice(1).join('_') ? 'high' : 'medium',
      rawText: fullMatch.trim()
    });
  }

  return results;
}

/**
 * 解析截图 OCR 文本或用户粘贴的库存文本清单
 * @param {string} rawText OCR 识别结果或粘贴的多行文本
 * @param {Object} catalogData { relics, items, arcanes, rivens, mods } 或已构建的 matcher
 * @returns {{ matched: Array, unmatched: Array }}
 */
export function parseInventoryText(rawText, catalogData = {}) {
  if (!rawText || typeof rawText !== 'string') {
    return { matched: [], unmatched: [] };
  }

  const matcher = catalogData.relicCodeLookup
    ? catalogData
    : buildImportMatcher(catalogData);

  // 支持换行、分号、中文分号切分
  const rawLines = rawText
    .split(/[\r\n;；]+/)
    .map(l => l.trim())
    .filter(Boolean);

  const aggregated = new Map();
  const unmatched = [];

  const pushMatched = (item) => {
    const variant = normalizeVariant(item.kind, item.variant);
    const aggKey = makeEntryKey(item.kind, item.id, variant);
    const existing = aggregated.get(aggKey);
    if (existing) {
      existing.qty += item.qty;
      if (existing.rawText.length < 120) {
        existing.rawText += ` | ${item.rawText}`;
      }
    } else {
      aggregated.set(aggKey, {
        ...item,
        variant
      });
    }
  };

  for (const line of rawLines) {
    const cleanLine = line.replace(/^[•·\-*>\s]+/, '').trim();
    if (!cleanLine || cleanLine.length < 2) continue;
    if (/^\d+$/.test(cleanLine)) continue;

    const lowerLine = cleanLine.toLowerCase();
    if (UI_NOISE_WORDS.has(lowerLine)) continue;

    // 1. 优先尝试遗物扫描（支持同行多遗物卡片）
    const relicHits = scanRelicsInLine(cleanLine, matcher);
    if (relicHits.length > 0) {
      for (const hit of relicHits) pushMatched(hit);
      continue;
    }

    // 2. 提取数量、等级与精炼修饰词后匹配物品 / 赋能 / 紫卡 / Mod
    const { qty, cleanedText } = extractQuantityFromSegment(cleanLine);
    if (!cleanedText || UI_NOISE_WORDS.has(cleanedText.toLowerCase())) continue;

    // 剥离括号中的等级或状态描述，如 "赋能·充沛 (满级)" / "Arcane Energize [Rank 5]" / "(已拥有)"
    const strippedName = cleanedText
      .replace(/[[(【（]\s*(?:满级|max\s*rank|maxed|rank\s*\d+|r\d+|\d+\s*级|已拥有|owned|蓝图)?\s*[\])】）]/gi, (m) => {
        // 保留未开紫卡原名中的 "(Veiled)" / "（尚未揭开）"
        if (/veiled|尚未揭开/i.test(m)) return m;
        return ' ';
      })
      .replace(/\b(?:rank\s*\d+|r\d+|max\s*rank)\b/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    const nQuery = matcher.normStr(strippedName);
    const nCompact = nQuery.replace(/\s+/g, '');
    if (!nCompact || nCompact.length < 2) continue;

    // 2a. 精确名称命中
    let record = matcher.exactNameMap.get(nQuery) || matcher.exactNameMap.get(nCompact) || null;
    let confidence = 'high';

    // 2b. 若未精确命中，尝试高置信子串包含匹配（兼容如 "步枪未开紫卡" -> "步枪裂罅 Mod （尚未揭开）" 或缺少 "Prime 蓝图" 空格）
    if (!record) {
      // 常见口语别名映射（未开紫卡简称等）
      const rivenAliasMap = [
        { pattern: /(?:步枪|rifle).*(?:未开|裂罅|紫卡|riven)/i, id: 'rifle_riven_mod_veiled' },
        { pattern: /(?:手枪|次要|pistol|secondary).*(?:未开|裂罅|紫卡|riven)/i, id: 'pistol_riven_mod_veiled' },
        { pattern: /(?:霰弹|shotgun).*(?:未开|裂罅|紫卡|riven)/i, id: 'shotgun_riven_mod_veiled' },
        { pattern: /(?:近战|melee).*(?:未开|裂罅|紫卡|riven)/i, id: 'melee_riven_mod_veiled' },
        { pattern: /(?:zaw).*(?:未开|裂罅|紫卡|riven)/i, id: 'zaw_riven_mod_veiled' },
        { pattern: /(?:kitgun|组合枪).*(?:未开|裂罅|紫卡|riven)/i, id: 'kitgun_riven_mod_veiled' },
        { pattern: /(?:同伴|守护|companion).*(?:未开|裂罅|紫卡|riven)/i, id: 'companion_weapon_riven_mod_veiled' },
        { pattern: /(?:archgun|空战|曲翼枪械).*(?:未开|裂罅|紫卡|riven)/i, id: 'archgun_riven_mod_veiled' }
      ];
      for (const alias of rivenAliasMap) {
        if (alias.pattern.test(strippedName)) {
          record = matcher.normalizedList.find(x => x.kind === 'riven' && x.id === alias.id) || null;
          confidence = 'medium';
          break;
        }
      }
    }

    if (!record && nCompact.length >= 3) {
      let best = null;
      let bestScore = 0;
      for (const cand of matcher.normalizedList) {
        let score = 0;
        if (cand.nZhCompact && (cand.nZhCompact === nCompact)) {
          score = 100;
        } else if (cand.nEnCompact && (cand.nEnCompact === nCompact)) {
          score = 100;
        } else if (cand.nZhCompact && cand.nZhCompact.length >= 3 && (nCompact.includes(cand.nZhCompact) || cand.nZhCompact.includes(nCompact))) {
          const ratio = Math.min(nCompact.length, cand.nZhCompact.length) / Math.max(nCompact.length, cand.nZhCompact.length);
          if (ratio >= 0.72) score = Math.round(ratio * 85);
        } else if (cand.nEnCompact && cand.nEnCompact.length >= 5 && (nCompact.includes(cand.nEnCompact) || cand.nEnCompact.includes(nCompact))) {
          const ratio = Math.min(nCompact.length, cand.nEnCompact.length) / Math.max(nCompact.length, cand.nEnCompact.length);
          if (ratio >= 0.78) score = Math.round(ratio * 85);
        }
        if (score > bestScore) {
          bestScore = score;
          best = cand;
        }
      }
      if (best && bestScore >= 65) {
        record = best;
        confidence = bestScore >= 90 ? 'high' : 'medium';
      }
    }

    if (record) {
      let variant = '';
      if (record.kind === 'arcane' || record.kind === 'mod') {
        variant = detectRankVariant(cleanedText, record.maxRank || 5);
      }
      pushMatched({
        kind: record.kind,
        id: record.id,
        zhName: record.zhName,
        enName: record.enName,
        variant,
        maxRank: record.maxRank,
        qty,
        confidence,
        rawText: cleanLine
      });
    } else if (cleanLine.length >= 3) {
      unmatched.push(cleanLine);
    }
  }

  return {
    matched: Array.from(aggregated.values()),
    unmatched
  };
}

/* ==========================================================================
   浏览器端图像高对比度预处理与按需懒加载 Tesseract.js OCR
   ========================================================================== */

let tesseractModulePromise = null;

/**
 * 针对 Warframe 深色界面金/白色文字对截图进行放大与高对比度灰度增强
 */
export async function preprocessImageForOcr(fileOrBlob) {
  if (typeof document === 'undefined' || typeof createImageBitmap === 'undefined') {
    return fileOrBlob;
  }
  try {
    const bitmap = await createImageBitmap(fileOrBlob);
    const scale = bitmap.width < 1100 ? 1.75 : 1;
    const width = Math.min(3600, Math.round(bitmap.width * scale));
    const height = Math.min(3600, Math.round(bitmap.height * scale));

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0, width, height);

    const imgData = ctx.getImageData(0, 0, width, height);
    const d = imgData.data;
    // 增强深色 UI 下的亮色文字对比度，并反相为白底黑字（Tesseract 对白底黑字识别率显著更高）
    for (let i = 0; i < d.length; i += 4) {
      const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      // Warframe 文字普遍偏亮 (>115)，深色背景 (<85)
      const boosted = Math.max(0, Math.min(255, (lum - 85) * 1.9));
      const inverted = 255 - boosted;
      d[i] = inverted;
      d[i + 1] = inverted;
      d[i + 2] = inverted;
    }
    ctx.putImageData(imgData, 0, 0);

    return await new Promise((resolve) => {
      canvas.toBlob((blob) => resolve(blob || fileOrBlob), 'image/png');
    });
  } catch {
    return fileOrBlob;
  }
}

/**
 * 在浏览器中对一张或多张截图运行本地 OCR 识别
 */
export async function recognizeInventoryScreenshots(files, { onProgress } = {}) {
  const fileList = Array.from(files || []);
  if (fileList.length === 0) return '';

  if (onProgress) onProgress({ phase: 'loading', progress: 0.05, message: '正在加载浏览器端 OCR 识别引擎...' });

  if (!tesseractModulePromise) {
    tesseractModulePromise = import('https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.esm.min.js');
  }

  let Tesseract;
  try {
    const mod = await tesseractModulePromise;
    Tesseract = mod.default || mod;
  } catch (err) {
    tesseractModulePromise = null;
    throw new Error(`无法加载在线 OCR 引擎，请检查网络或改用下方「文本清单粘贴导入」（${err.message}）`);
  }

  const worker = await Tesseract.createWorker('chi_sim+eng', 1, {
    logger: (m) => {
      if (onProgress && m.status === 'recognizing text' && typeof m.progress === 'number') {
        onProgress({
          phase: 'recognizing',
          progress: 0.15 + m.progress * 0.8,
          message: `正在识别游戏截图文字 (${Math.round(m.progress * 100)}%)...`
        });
      }
    }
  });

  try {
    const texts = [];
    for (let idx = 0; idx < fileList.length; idx++) {
      const file = fileList[idx];
      if (onProgress) {
        onProgress({
          phase: 'preprocessing',
          progress: 0.1 + (idx / fileList.length) * 0.8,
          message: `正在处理第 ${idx + 1} / ${fileList.length} 张截图...`
        });
      }
      // 同时跑高对比度反相图与原图，合并识别结果避免漏读角落角标数字
      const processed = await preprocessImageForOcr(file);
      const resProcessed = await worker.recognize(processed);
      const resRaw = await worker.recognize(file);
      texts.push(resProcessed?.data?.text || '');
      texts.push(resRaw?.data?.text || '');
    }
    if (onProgress) onProgress({ phase: 'done', progress: 1, message: '截图文字识别完成' });
    return texts.join('\n');
  } finally {
    await worker.terminate();
  }
}
