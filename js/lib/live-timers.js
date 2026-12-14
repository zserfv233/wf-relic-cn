/**
 * js/lib/live-timers.js
 * 今日情报实时计时器、世界周期与转盘进度条纯函数模块（同时供前端与 Node 单元测试使用）
 */

export const MINUTE_MS = 60_000;
export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;

const DUVIRI_ORDER = ['悲伤', '恐惧', '喜悦', '愤怒', '嫉妒'];

/**
 * 各开放世界 / 地区周期精确时长与下一状态映射
 */
export function resolveWorldCycleMeta(title = '', currentState = '') {
  const t = String(title);
  const s = String(currentState).trim();

  if (t.includes('地球')) {
    const isDay = s.includes('白昼') || s.toLowerCase() === 'day';
    return {
      id: 'earth',
      currentLabel: isDay ? '白昼' : '黑夜',
      nextLabel: isDay ? '黑夜' : '白昼',
      durationMs: 4 * HOUR_MS,
      themeClass: isDay ? 'dial-mode-day' : 'dial-mode-night'
    };
  }

  if (t.includes('希图斯') || t.includes('平原')) {
    const isDay = s.includes('白昼') || s.toLowerCase() === 'day';
    return {
      id: 'cetus',
      currentLabel: isDay ? '白昼' : '夜晚',
      nextLabel: isDay ? '夜晚' : '白昼',
      durationMs: (isDay ? 100 : 50) * MINUTE_MS,
      themeClass: isDay ? 'dial-mode-day' : 'dial-mode-night'
    };
  }

  if (t.includes('魔胎')) {
    const isFass = s.toLowerCase().includes('fass');
    return {
      id: 'cambion',
      currentLabel: isFass ? 'Fass' : 'Vome',
      nextLabel: isFass ? 'Vome' : 'Fass',
      durationMs: (isFass ? 100 : 50) * MINUTE_MS,
      themeClass: isFass ? 'dial-mode-fass' : 'dial-mode-vome'
    };
  }

  if (t.includes('奥布')) {
    const isWarm = s.includes('温暖') || s.toLowerCase() === 'warm';
    return {
      id: 'vallis',
      currentLabel: isWarm ? '温暖' : '寒冷',
      nextLabel: isWarm ? '寒冷' : '温暖',
      durationMs: isWarm ? 400_000 : 1_200_000, // 6m40s warm / 20m cold
      themeClass: isWarm ? 'dial-mode-warm' : 'dial-mode-cold'
    };
  }

  if (t.includes('双衍')) {
    const idx = DUVIRI_ORDER.findIndex(name => s.includes(name));
    const currentLabel = idx >= 0 ? DUVIRI_ORDER[idx] : (s || '未知');
    const nextLabel = idx >= 0 ? DUVIRI_ORDER[(idx + 1) % DUVIRI_ORDER.length] : '下一心境';
    return {
      id: 'duviri',
      currentLabel,
      nextLabel,
      durationMs: 2 * HOUR_MS,
      themeClass: 'dial-mode-duviri'
    };
  }

  if (t.includes('扎里曼')) {
    const isGrineer = s.toLowerCase().includes('grineer');
    return {
      id: 'zariman',
      currentLabel: isGrineer ? 'Grineer' : 'Corpus',
      nextLabel: isGrineer ? 'Corpus' : 'Grineer',
      durationMs: 150 * MINUTE_MS, // 2.5h
      themeClass: 'dial-mode-zariman'
    };
  }

  return null;
}

/**
 * 解析中文行内北京时间（如 "截止 12/14 07:58（北京时间）" 或 "抵达 12/25 22:00（北京时间）"）
 * 返回 UTC 毫秒时间戳，解析失败返回 null
 */
export function parseRowDeadline(text = '', nowMs = Date.now()) {
  const str = String(text);
  const match = str.match(/(截止|抵达|离开)\s*(\d{1,2})\/(\d{1,2})\s+(\d{1,2}):(\d{2})/);
  if (!match) return null;

  const kind = match[1]; // '截止' | '抵达' | '离开'
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);

  // 以北京时间（UTC+8）推算参考年份，并处理跨年边界（如 12 月底查看 1 月初）
  const bjtNow = new Date(nowMs + 8 * HOUR_MS);
  const refYear = bjtNow.getUTCFullYear();
  const buildUtcMs = (year) => Date.UTC(year, month - 1, day, hour - 8, minute, 0, 0);

  let targetMs = buildUtcMs(refYear);
  const halfYear = 180 * DAY_MS;
  if (targetMs - nowMs < -halfYear) {
    targetMs = buildUtcMs(refYear + 1);
  } else if (targetMs - nowMs > halfYear) {
    targetMs = buildUtcMs(refYear - 1);
  }

  return {
    kind,
    timestampMs: targetMs,
    mode: kind === '抵达' ? 'arrive' : 'leave'
  };
}

/**
 * 计算转盘进度条状态（同时支持“还有多久走”与“还有多久来”）
 * - mode === 'leave': 转盘代表“剩余时间占比”（从 100% 递减至 0%），越接近结束越短
 * - mode === 'arrive': 转盘代表“抵达进度占比”（从 0% 递增至 100%），越接近到来越满
 */
export function computeDialState({
  targetMs,
  durationMs,
  mode = 'leave',
  nowMs = Date.now(),
  urgentThresholdMs = 5 * MINUTE_MS
}) {
  if (!Number.isFinite(targetMs)) {
    return {
      expired: true,
      remainingMs: 0,
      ratio: 0,
      percent: 0,
      urgent: false,
      mode
    };
  }

  const remainingMs = Math.max(0, targetMs - nowMs);
  const expired = remainingMs <= 0;
  const safeDuration = Math.max(1, Number.isFinite(durationMs) && durationMs > 0 ? durationMs : HOUR_MS);
  const effectiveDuration = Math.max(safeDuration, remainingMs);

  let ratio;
  if (expired) {
    ratio = mode === 'arrive' ? 1 : 0;
  } else if (mode === 'arrive') {
    ratio = Math.min(1, Math.max(0, 1 - remainingMs / effectiveDuration));
  } else {
    ratio = Math.min(1, Math.max(0, remainingMs / effectiveDuration));
  }

  const urgent = !expired && mode === 'leave' && (remainingMs <= urgentThresholdMs || ratio <= 0.12);

  return {
    expired,
    remainingMs,
    ratio,
    percent: Math.round(ratio * 100),
    urgent,
    mode
  };
}

/**
 * 格式化实时倒计时文本
 */
export function formatCountdown(ms, { compact = false, ultraCompact = false } = {}) {
  if (!Number.isFinite(ms) || ms <= 0) return '00:00';
  const totalSec = Math.floor(ms / 1000);
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const pad = (n) => String(n).padStart(2, '0');

  if (days > 0) {
    if (ultraCompact) return `${days}天`;
    return compact ? `${days}天${hours}时` : `${days}天 ${pad(hours)}:${pad(mins)}:${pad(secs)}`;
  }
  if (hours > 0) {
    if (ultraCompact) return `${hours}h${pad(mins)}`;
    return compact ? `${hours}时${pad(mins)}分` : `${hours}:${pad(mins)}:${pad(secs)}`;
  }
  return `${pad(mins)}:${pad(secs)}`;
}

/**
 * 解析武器效价行（如 "终幕·孢丝感染枪 · 毒素 45.6%"）
 */
export function parseValenceRow(row = '') {
  const m = String(row).match(/^(.+?)\s*[·・]\s*(毒素|冰冻|火焰|电击|磁力|辐射|冲击)\s+(\d+(?:\.\d+)?)%/);
  if (!m) return null;
  const elemMap = {
    '毒素': 'toxin',
    '冰冻': 'cold',
    '火焰': 'heat',
    '电击': 'electric',
    '磁力': 'magnetic',
    '辐射': 'radiation',
    '冲击': 'impact'
  };
  const pct = Number(m[3]);
  // 效价区间为 25% ~ 60%
  const normalizedBar = Math.min(100, Math.max(8, ((pct - 25) / 35) * 100));
  return {
    weapon: m[1].trim(),
    element: m[2],
    elementKey: elemMap[m[2]] || 'impact',
    percent: pct,
    barWidth: Number(normalizedBar.toFixed(1)),
    isHighRoll: pct >= 50
  };
}

/**
 * 解析虚空裂缝行（如 "前纪 · 钢铁之路 · 谷神星 · Casta · 防御 · 截止 12/14 07:58（北京时间）"）
 */
export function parseFissureRow(row = '', nowMs = Date.now()) {
  const raw = String(row);
  const deadline = parseRowDeadline(raw, nowMs);
  const cleaned = raw.replace(/\s*[·・]\s*截止\s*\d{1,2}\/\d{1,2}\s+\d{1,2}:\d{2}[^]*$/, '');
  const parts = cleaned.split(/\s*[·・]\s*/).filter(Boolean);

  const era = parts[0] || '未知';
  let idx = 1;
  let isSteelPath = false;
  let isVoidStorm = false;

  while (idx < parts.length) {
    if (parts[idx] === '钢铁之路') {
      isSteelPath = true;
      idx++;
    } else if (parts[idx] === '虚空风暴') {
      isVoidStorm = true;
      idx++;
    } else {
      break;
    }
  }

  const remaining = parts.slice(idx);
  const mission = remaining.length >= 2 ? remaining[remaining.length - 1] : '';
  const location = remaining.length >= 2 ? remaining.slice(0, -1).join(' · ') : remaining.join(' · ');

  return {
    raw,
    era,
    isSteelPath,
    isVoidStorm,
    location: location || cleaned,
    mission,
    deadlineMs: deadline?.timestampMs ?? null,
    durationMs: isVoidStorm ? 90 * MINUTE_MS : 120 * MINUTE_MS
  };
}

/**
 * 解析入侵任务行（如 "冥王星 · Cerberus ｜ Grineer：斯特朗·亡魂 枪机 ｜ Corpus：狙击特昂·破坏者 枪管"）
 */
export function parseInvasionRow(row = '') {
  const parts = String(row).split(/\s*[｜|]\s*/).filter(Boolean);
  if (parts.length < 3) return null;
  const parseSide = (str) => {
    const idx = str.indexOf('：');
    if (idx === -1) return { faction: '未知', reward: str.trim(), cls: '' };
    const faction = str.slice(0, idx).trim();
    const reward = str.slice(idx + 1).trim();
    const low = faction.toLowerCase();
    const cls = low.includes('grineer') ? 'faction-grineer'
      : low.includes('corpus') ? 'faction-corpus'
      : low.includes('infest') ? 'faction-infestation' : '';
    return { faction, reward, cls };
  };
  return {
    location: parts[0].trim(),
    left: parseSide(parts[1]),
    right: parseSide(parts[2])
  };
}

/**
 * 判断 Baro Ki'Teer 当前处于“还有多久来(arriving)”还是“还有多久走(leaving)”
 */
export function resolveBaroState(group) {
  const rows = Array.isArray(group?.rows) ? group.rows : [];
  const joined = rows.join(' ');
  const isArriving = joined.includes('尚未到站') || joined.includes('抵达');
  const relayMatch = joined.match(/([A-Za-z0-9\u4e00-\u9fa5\s]+中继站)/);
  const targetMs = group?.expires ? Date.parse(group.expires) : NaN;
  const parsedFromRow = rows.map(r => parseRowDeadline(r)).find(Boolean);
  const resolvedTargetMs = Number.isFinite(targetMs) ? targetMs : (parsedFromRow?.timestampMs ?? NaN);

  return {
    isArriving,
    mode: isArriving ? 'arrive' : 'leave',
    durationMs: isArriving ? 12 * DAY_MS : 48 * HOUR_MS,
    targetMs: resolvedTargetMs,
    relay: relayMatch ? relayMatch[1].trim() : '中继站',
    goods: isArriving ? [] : rows.filter(r => !r.includes('中继站') && !r.includes('离开'))
  };
}

const PLANET_ZH = {
  Mercury: '水星',
  Venus: '金星',
  Earth: '地球',
  Mars: '火星',
  Phobos: '火卫一',
  Deimos: '火卫二',
  Ceres: '谷神星',
  Jupiter: '木星',
  Europa: '木卫二',
  Saturn: '土星',
  Uranus: '天王星',
  Neptune: '海王星',
  Pluto: '冥王星',
  Sedna: '赛德娜',
  Eris: '阋神星',
  Void: '虚空',
  Lua: '月球',
  'Kuva Fortress': '赤毒要塞',
  Zariman: '扎里曼',
  'Sanctum Anatomica': '解剖圣所',
  'Earth Proxima': '地球比邻星域',
  'Venus Proxima': '金星比邻星域',
  'Saturn Proxima': '土星比邻星域',
  'Neptune Proxima': '海王星比邻星域',
  'Pluto Proxima': '冥王星比邻星域',
  'Veil Proxima': '面纱比邻星域',
  'Relay': '中继站'
};

const MISSION_ZH = {
  Defense: '防御',
  'Mobile Defense': '移动防御',
  'Mirror Defense': '镜像防御',
  Exterminate: '歼灭',
  Extermination: '歼灭',
  Capture: '捕获',
  Survival: '生存',
  'Conjunction Survival': '合相生存',
  Spy: '间谍',
  Interception: '拦截',
  Excavation: '挖掘',
  Sabotage: '破坏',
  Rescue: '救援',
  Disruption: '中断',
  Assassination: '刺杀',
  Assault: '强袭',
  Hive: '清巢',
  Defection: '叛逃',
  Hijack: '劫持',
  'Void Cascade': '虚空覆涌',
  'Void Flood': '虚空洪流',
  'Void Armageddon': '虚空末日',
  Alchemy: '炼金',
  Skirmish: '前哨战',
  Volatile: '爆发',
  Orphix: '奥影',
  'Legacyte Harvest': '遗骸收割',
  'Hell-Scrub': '地狱肃清',
  'Shrine Defense': '神龛防御'
};

const REWARD_PHRASES_ZH = [
  [/\bOrokin Catalyst Blueprint\b/gi, 'Orokin 催化剂蓝图'],
  [/\bOrokin Reactor Blueprint\b/gi, 'Orokin 反应堆蓝图'],
  [/\bOrokin Catalyst\b/gi, 'Orokin 催化剂'],
  [/\bOrokin Reactor\b/gi, 'Orokin 反应堆'],
  [/\bForma Blueprint\b/gi, 'Forma 蓝图'],
  [/\bExilus Warframe Adapter\b/gi, '战甲特殊功能槽连接器'],
  [/\bExilus Weapon Adapter\b/gi, '武器特殊功能槽连接器'],
  [/\bFieldron\b/gi, '电磁力场装置'],
  [/\bDetonite Injector\b/gi, '爆燃喷射器'],
  [/\bMutagen Mass\b/gi, '突变原聚合物'],
  [/\bMutalist Alad V Nav Coordinate\b/gi, '异融 Alad V 导航坐标'],
  [/\bSnipetron Vandal\b/gi, '狙击特昂·破坏者'],
  [/\bStrun Wraith\b/gi, '斯特朗·亡魂'],
  [/\bDera Vandal\b/gi, '德拉·破坏者'],
  [/\bKarak Wraith\b/gi, '卡拉克·亡魂'],
  [/\bLatron Wraith\b/gi, '拉特昂·亡魂'],
  [/\bTwin Vipers Wraith\b/gi, '双子蝰蛇·亡魂'],
  [/\bSheev\b/gi, '希芙'],
  [/\bBlueprint\b/gi, '蓝图'],
  [/\bReceiver\b/gi, '枪机'],
  [/\bBarrel\b/gi, '枪管'],
  [/\bStock\b/gi, '枪托'],
  [/\bChassis\b/gi, '机体'],
  [/\bSystems\b/gi, '系统'],
  [/\bNeuroptics\b/gi, '头部神经光元'],
  [/\bBlade\b/gi, '刀刃'],
  [/\bHilt\b/gi, '握柄'],
  [/\bHeatsink\b/gi, '散热器'],
  [/\bRelay\b/gi, '中继站'],
  [/(\d[\d,]*)\s*cr\b/gi, '$1 现金'],
  [/(\d[\d,]*)\s*Credits\b/gi, '$1 现金'],
  [/\bEndo\b/gi, '内融核心']
];

/**
 * 将公开英文 Worldstate 节点 "Casta (Ceres)" 转为中文 "谷神星 · Casta"
 */
export function localizeWorldNode(node = '') {
  const s = String(node || '').trim();
  const m = s.match(/^(.+?)\s*\(([^)]+)\)$/);
  if (!m) {
    return PLANET_ZH[s] || s;
  }
  const nodeName = m[1].trim();
  const planetEn = m[2].trim();
  const planetZh = PLANET_ZH[planetEn] || planetEn;
  return `${planetZh} · ${nodeName}`;
}

export function localizeMissionType(type = '') {
  const key = String(type || '').trim();
  return MISSION_ZH[key] || key;
}

export function localizeRewardText(text = '') {
  let out = String(text || '').trim();
  if (!out) return '无奖励';
  for (const [re, rep] of REWARD_PHRASES_ZH) {
    out = out.replace(re, rep);
  }
  return out.replace(/\s*\+\s*/g, '、');
}
