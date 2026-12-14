/**
 * js/live.js - 今日情报实时转盘监控控制器
 * 兼容 ./api/valence 与 ./api/world（ChatGPT Sites 后端），并在无同源后端时自动降级至公开 Worldstate API
 */

import {
  DAY_MS,
  HOUR_MS,
  MINUTE_MS,
  resolveWorldCycleMeta,
  parseRowDeadline,
  computeDialState,
  formatCountdown,
  parseValenceRow,
  parseFissureRow,
  parseInvasionRow,
  resolveBaroState,
  localizeWorldNode,
  localizeMissionType,
  localizeRewardText
} from './lib/live-timers.js';

import { isBaroActive } from './lib/vendor-store.js';

const LIVE_ASSET_VERSION = (() => {
  try {
    return new URL(import.meta.url).searchParams.get('v') || '';
  } catch {
    return '';
  }
})();

function liveVersionedUrl(url) {
  if (!LIVE_ASSET_VERSION || typeof url !== 'string' || !url.startsWith('./')) return url;
  return `${url}${url.includes('?') ? '&' : '?'}v=${encodeURIComponent(LIVE_ASSET_VERSION)}`;
}

function isStaticOnlyHost() {
  if (typeof window === 'undefined' || !window.location?.hostname) return false;
  return /(^|\.)github\.io$|^localhost$|^127\.0\.0\.1$/i.test(window.location.hostname);
}

const REFRESH_INTERVAL_MS = 180_000;
const DIAL_RADIUS = 41;
const DIAL_CIRCUMFERENCE = 2 * Math.PI * DIAL_RADIUS;
const FEEDS = ['valence', 'world'];

const snapshots = new Map();
const failures = new Set();
const uiState = {
  fissureEra: 'all',
  fissureMode: 'all' // 'all' | 'normal' | 'sp' | 'storm'
};

let dom = {};
let mounted = false;
let tickTimer = null;
let pollTimer = null;

function queryLiveDom() {
  return {
    panel: document.getElementById('live-panel'),
    clock: document.getElementById('live-local-clock'),
    refreshBtn: document.getElementById('live-refresh'),
    valenceStatus: document.getElementById('valence-status'),
    valenceGroups: document.getElementById('valence-groups'),
    worldStatus: document.getElementById('world-status'),
    worldCycles: document.getElementById('world-cycles'),
    worldBaro: document.getElementById('world-baro'),
    worldFissures: document.getElementById('world-fissures'),
    worldFissuresCount: document.getElementById('live-fissures-count'),
    worldAlerts: document.getElementById('world-alerts'),
    worldAlertsCount: document.getElementById('live-alerts-count'),
    worldInvasions: document.getElementById('world-invasions'),
    worldInvasionsCount: document.getElementById('live-invasions-count'),
    worldExtra: document.getElementById('world-extra')
  };
}

const dateFormatter = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium' });
const shortTimeFormatter = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
const clockFormatter = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatTime(value) {
  const t = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(t) ? dateFormatter.format(t) : '未知';
}

function formatShortTime(value) {
  const t = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(t) ? shortTimeFormatter.format(t) : '未知';
}

/**
 * 将文本中的 杜卡德金币 / 现金 / 白金 渲染为带图标样式
 */
function formatCurrencyHtml(text) {
  const currencies = { '杜卡德金币': 'Ducat', '现金': 'Credits', '白金': 'Platinum' };
  const escaped = escapeHtml(text);
  return escaped.replace(/(\d[\d,]*)\s*(杜卡德金币|现金|白金)/g, (_, num, unit) => {
    const file = currencies[unit];
    return `<span class="currency-amount">${num}<img class="coin" src="./css/${file}.png" alt="${unit}" title="${unit}"></span>`;
  });
}

/**
 * 构建单个 SVG 圆形转盘进度条 HTML
 */
function createDialHtml({
  targetMs,
  durationMs,
  mode = 'leave',
  sizeClass = 'dial-md',
  themeClass = '',
  centerTag = '',
  showPercent = true,
  compactTime = false
}) {
  const now = Date.now();
  const st = computeDialState({ targetMs, durationMs, mode, nowMs: now });
  const offset = DIAL_CIRCUMFERENCE * (1 - st.ratio);
  const effectiveTheme = st.expired
    ? 'dial-mode-expired'
    : (st.urgent ? 'dial-mode-urgent' : (themeClass || (mode === 'arrive' ? 'dial-mode-arrive' : 'dial-mode-leave')));
  const ultraCompact = sizeClass === 'dial-xs';
  const timeText = st.expired ? (mode === 'arrive' ? '已到站' : '已结束') : formatCountdown(st.remainingMs, { compact: compactTime, ultraCompact });

  return `
    <div class="dial-widget ${sizeClass} ${effectiveTheme}"
         data-dial-target="${Number.isFinite(targetMs) ? targetMs : ''}"
         data-dial-duration="${durationMs}"
         data-dial-mode="${mode}"
         data-dial-theme="${escapeHtml(themeClass)}"
         data-dial-compact="${compactTime ? '1' : '0'}"
         data-dial-ultra="${ultraCompact ? '1' : '0'}"
         data-dial-show-pct="${showPercent ? '1' : '0'}">
      <svg class="dial-svg" viewBox="0 0 100 100" aria-hidden="true">
        <circle class="dial-ticks" cx="50" cy="50" r="47.5"></circle>
        <circle class="dial-track" cx="50" cy="50" r="${DIAL_RADIUS}"></circle>
        <circle class="dial-progress" cx="50" cy="50" r="${DIAL_RADIUS}"
                stroke-dasharray="${DIAL_CIRCUMFERENCE.toFixed(2)}"
                stroke-dashoffset="${offset.toFixed(2)}"></circle>
      </svg>
      <div class="dial-center">
        ${centerTag ? `<span class="dial-tag">${escapeHtml(centerTag)}</span>` : ''}
        <span class="dial-time" data-dial-time>${escapeHtml(timeText)}</span>
        ${showPercent ? `<span class="dial-pct" data-dial-pct>${st.percent}%</span>` : ''}
      </div>
    </div>
  `;
}

/**
 * 每秒平滑更新页面上所有转盘进度条与倒计时文本（无整树重绘）
 */
function tickAllDials() {
  const now = Date.now();
  if (dom.clock) {
    dom.clock.textContent = `本地时间 ${clockFormatter.format(now)}`;
  }

  document.querySelectorAll('[data-dial-target]').forEach(el => {
    const targetMs = Number(el.getAttribute('data-dial-target'));
    const durationMs = Number(el.getAttribute('data-dial-duration')) || HOUR_MS;
    const mode = el.getAttribute('data-dial-mode') || 'leave';
    const baseTheme = el.getAttribute('data-dial-theme') || '';
    const compact = el.getAttribute('data-dial-compact') === '1';
    const ultraCompact = el.getAttribute('data-dial-ultra') === '1';

    if (!Number.isFinite(targetMs)) return;
    const st = computeDialState({ targetMs, durationMs, mode, nowMs: now });
    const offset = DIAL_CIRCUMFERENCE * (1 - st.ratio);

    const progressCircle = el.querySelector('.dial-progress');
    if (progressCircle) {
      progressCircle.setAttribute('stroke-dashoffset', offset.toFixed(2));
    }

    const timeEl = el.querySelector('[data-dial-time]');
    if (timeEl) {
      timeEl.textContent = st.expired ? (mode === 'arrive' ? '已到站' : '已结束') : formatCountdown(st.remainingMs, { compact, ultraCompact });
    }

    const pctEl = el.querySelector('[data-dial-pct]');
    if (pctEl) {
      pctEl.textContent = `${st.percent}%`;
    }

    el.classList.remove('dial-mode-urgent', 'dial-mode-expired');
    if (st.expired) {
      el.classList.add('dial-mode-expired');
    } else if (st.urgent) {
      el.classList.add('dial-mode-urgent');
    } else if (baseTheme) {
      el.classList.add(baseTheme);
    }
  });

  // 同步更新双态线性进度条（还有多久走 / 还有多久来）
  document.querySelectorAll('[data-dual-target]').forEach(el => {
    const targetMs = Number(el.getAttribute('data-dual-target'));
    const durationMs = Number(el.getAttribute('data-dual-duration')) || HOUR_MS;
    const mode = el.getAttribute('data-dual-mode') || 'leave';
    const leavePrefix = el.getAttribute('data-leave-prefix') || '还有';
    const leaveSuffix = el.getAttribute('data-leave-suffix') || '离开';
    const arrivePrefix = el.getAttribute('data-arrive-prefix') || '下一阶段';
    const arriveSuffix = el.getAttribute('data-arrive-suffix') || '后来';

    if (!Number.isFinite(targetMs)) return;
    const st = computeDialState({ targetMs, durationMs, mode, nowMs: now });
    const cd = formatCountdown(st.remainingMs);

    const fillEl = el.querySelector('[data-dual-fill]');
    if (fillEl) {
      // 线性进度条展示本周期已推进百分比（越接近切换越满）
      const elapsedPct = mode === 'arrive' ? st.percent : (100 - st.percent);
      fillEl.style.width = `${Math.min(100, Math.max(0, elapsedPct))}%`;
    }

    const leaveEl = el.querySelector('[data-dual-leave]');
    if (leaveEl) {
      leaveEl.textContent = st.expired ? '本轮已结束，等待刷新' : `${leavePrefix} ${cd} ${leaveSuffix}`;
    }

    const arriveEl = el.querySelector('[data-dual-arrive]');
    if (arriveEl) {
      arriveEl.textContent = st.expired ? '即将切换' : `${arrivePrefix} · ${cd} ${arriveSuffix}`;
    }
  });

  // 同步更新裂缝 / 警报条目的独立倒计时文字
  document.querySelectorAll('[data-item-deadline]').forEach(el => {
    const targetMs = Number(el.getAttribute('data-item-deadline'));
    if (!Number.isFinite(targetMs)) return;
    const rem = Math.max(0, targetMs - now);
    const cdEl = el.querySelector('[data-item-countdown]');
    if (cdEl) {
      cdEl.textContent = rem > 0 ? `剩余 ${formatCountdown(rem)}` : '已结束';
    }
    el.classList.toggle('is-expired', rem <= 0);
  });
}

/**
 * 渲染状态栏时间戳与数据来源链接
 */
function renderStatusMeta(statusEl, feed, data) {
  if (!statusEl) return;
  if (!data) {
    statusEl.textContent = '暂未取得数据，请稍后刷新。';
    return;
  }
  const prefix = failures.has(feed) ? '刷新失败，以下为上次缓存 · ' : '';
  statusEl.innerHTML = `${escapeHtml(prefix)}更新于 ${escapeHtml(formatTime(data.updatedAt))}`;
  if (typeof data.source === 'string') {
    try {
      const url = new URL(data.source);
      if (url.protocol === 'https:') {
        statusEl.insertAdjacentHTML('beforeend', ` · <a href="${escapeHtml(url.href)}" target="_blank" rel="noopener noreferrer">数据来源</a>`);
      }
    } catch {
      statusEl.insertAdjacentText('beforeend', ` · ${data.source}`);
    }
  }
}

/**
 * 渲染 武器效价 (Valence) 区域
 */
function renderValence(data) {
  if (!data) {
    if (dom.valenceStatus) {
      dom.valenceStatus.textContent = '纯静态托管（如 GitHub Pages）无内置效价抓取后端，其余世界状态已自动切换公开实时源';
    }
    if (dom.valenceGroups) {
      dom.valenceGroups.innerHTML = `<div class="live-panel-card"><p class="live-status">当前站点运行在纯静态模式，未检测到同域 <code>/api/valence</code> 接口；世界周期、虚空商人、虚空裂缝、警报与入侵已通过公开 Worldstate 接口实时更新。</p></div>`;
    }
    return;
  }
  renderStatusMeta(dom.valenceStatus, 'valence', data);
  if (!dom.valenceGroups) return;

  const groups = data.groups || [];
  if (groups.length === 0) {
    dom.valenceGroups.innerHTML = `<div class="live-panel-card"><p class="live-status">本次更新暂无武器效价轮换数据。</p></div>`;
    return;
  }

  dom.valenceGroups.innerHTML = groups.map(group => {
    const targetMs = group.expires ? Date.parse(group.expires) : NaN;
    const durationMs = 4 * DAY_MS; // 终幕武器 / 信条近战每 4 天轮换
    const expired = Number.isFinite(targetMs) && targetMs <= Date.now();

    const dialHtml = Number.isFinite(targetMs)
      ? createDialHtml({
          targetMs,
          durationMs,
          mode: 'leave',
          sizeClass: 'dial-md',
          themeClass: 'dial-mode-leave',
          centerTag: '距离换池',
          compactTime: true
        })
      : '';

    const rowsHtml = (group.rows || []).map(row => {
      const parsed = parseValenceRow(row);
      if (!parsed) {
        return `<div class="valence-row"><span class="valence-weapon" style="grid-column: 1 / -1;">${formatCurrencyHtml(row)}</span></div>`;
      }
      return `
        <div class="valence-row ${parsed.isHighRoll ? 'is-high-roll' : ''}">
          <span class="valence-weapon" title="${escapeHtml(parsed.weapon)}">${escapeHtml(parsed.weapon)}</span>
          <span class="elem-pill elem-${parsed.elementKey}">${escapeHtml(parsed.element)}</span>
          <div class="valence-meter" title="效价强度 ${parsed.percent}%（范围 25%~60%）">
            <div class="valence-meter-fill" style="width: ${parsed.barWidth}%"></div>
          </div>
          <span class="valence-pct">${parsed.percent}%</span>
        </div>
      `;
    }).join('');

    const dualHtml = Number.isFinite(targetMs) ? `
      <div class="dual-timeline" data-dual-target="${targetMs}" data-dual-duration="${durationMs}" data-dual-mode="leave"
           data-leave-prefix="本批还有" data-leave-suffix="下架"
           data-arrive-prefix="下批新池" data-arrive-suffix="后到来">
        <div class="dual-timeline-labels">
          <span class="dual-leave-label" data-dual-leave></span>
          <span class="dual-arrive-label" data-dual-arrive></span>
        </div>
        <div class="dual-bar-track"><div class="dual-bar-fill" data-dual-fill></div></div>
      </div>
    ` : '';

    return `
      <article class="live-panel-card">
        <div class="live-panel-header">
          <div class="live-panel-header-text">
            <h3>${escapeHtml(group.title)}</h3>
            <p>${Number.isFinite(targetMs) ? `轮换截止 ${escapeHtml(formatShortTime(targetMs))}（本地时间）` : '轮换周期 4 天'}</p>
            ${dualHtml}
          </div>
          ${dialHtml}
        </div>
        ${expired
          ? `<p class="live-status">本轮已结束，等待新一期武器效价数据。</p>`
          : `<div class="valence-list">${rowsHtml || '<p class="live-status">本次更新未列出条目。</p>'}</div>`}
      </article>
    `;
  }).join('');
}

/**
 * 渲染 世界周期 6 大转盘卡片
 */
function renderCycles(cycleGroups) {
  if (!dom.worldCycles) return;
  if (!cycleGroups.length) {
    dom.worldCycles.innerHTML = `<div class="live-panel-card"><p class="live-status">暂未获取到开放世界周期数据。</p></div>`;
    return;
  }

  dom.worldCycles.innerHTML = cycleGroups.map(group => {
    const stateText = (group.rows && group.rows[0]) || '未知';
    const meta = resolveWorldCycleMeta(group.title, stateText);
    const targetMs = group.expires ? Date.parse(group.expires) : NaN;
    const durationMs = meta?.durationMs || HOUR_MS;
    const currentLabel = meta?.currentLabel || stateText;
    const nextLabel = meta?.nextLabel || '下一阶段';
    const themeClass = meta?.themeClass || 'dial-mode-leave';

    const dialHtml = createDialHtml({
      targetMs,
      durationMs,
      mode: 'leave',
      sizeClass: 'dial-md',
      themeClass,
      centerTag: `距${nextLabel}`
    });

    return `
      <article class="cycle-card">
        ${dialHtml}
        <div class="cycle-info">
          <div class="cycle-header">
            <span class="cycle-title">${escapeHtml(group.title)}</span>
            <span class="cycle-state-pill">${escapeHtml(currentLabel)}</span>
          </div>
          <div class="dual-timeline"
               data-dual-target="${Number.isFinite(targetMs) ? targetMs : ''}"
               data-dual-duration="${durationMs}"
               data-dual-mode="leave"
               data-leave-prefix="${escapeHtml(currentLabel)}还有"
               data-leave-suffix="结束"
               data-arrive-prefix="${escapeHtml(nextLabel)}"
               data-arrive-suffix="后到来">
            <div class="cycle-sub-row">
              <span class="dual-leave-label" data-dual-leave>--</span>
              <span class="dual-arrive-label" data-dual-arrive>--</span>
            </div>
            <div class="dual-bar-track"><div class="dual-bar-fill" data-dual-fill></div></div>
          </div>
          <div class="cycle-deadline">切换时间：${escapeHtml(formatShortTime(targetMs))}</div>
        </div>
      </article>
    `;
  }).join('');
}

/**
 * 渲染 虚空商人 Baro Ki'Teer 大转盘英雄卡
 */
function renderBaro(baroGroup) {
  if (!dom.worldBaro) return;
  if (!baroGroup) {
    dom.worldBaro.innerHTML = `<div class="live-panel-card"><p class="live-status">暂未获取到虚空商人数据。</p></div>`;
    return;
  }

  const baro = resolveBaroState(baroGroup);
  const dialHtml = createDialHtml({
    targetMs: baro.targetMs,
    durationMs: baro.durationMs,
    mode: baro.mode,
    sizeClass: 'dial-lg',
    themeClass: baro.isArriving ? 'dial-mode-arrive' : 'dial-mode-leave',
    centerTag: baro.isArriving ? '距抵达' : '距离开',
    compactTime: true
  });

  const statusBadge = baro.isArriving
    ? `<span class="baro-status-badge is-arriving">航行中 · 尚未到站</span>`
    : `<span class="baro-status-badge is-here">已到站 · 营业中</span>`;

  const dualTimeline = Number.isFinite(baro.targetMs) ? `
    <div class="dual-timeline"
         data-dual-target="${baro.targetMs}"
         data-dual-duration="${baro.durationMs}"
         data-dual-mode="${baro.mode}"
         data-leave-prefix="${baro.isArriving ? '距到站还剩' : '距离开还剩'}"
         data-leave-suffix="${baro.isArriving ? '抵达' : '离站'}"
         data-arrive-prefix="${baro.isArriving ? '到站停留 48 小时' : '下次回归'}"
         data-arrive-suffix="${baro.isArriving ? '后开启' : '后开始 12 天倒计时'}">
      <div class="dual-timeline-labels">
        <span class="${baro.isArriving ? 'dual-arrive-label' : 'dual-leave-label'}" data-dual-leave>--</span>
        <span class="live-status">${baro.isArriving ? '抵达时间' : '离开时间'}：${escapeHtml(formatTime(baro.targetMs))}</span>
      </div>
      <div class="dual-bar-track"><div class="dual-bar-fill" data-dual-fill></div></div>
    </div>
  ` : '';

  let goodsHtml = '';
  if (baro.goods.length > 0) {
    const visible = baro.goods.slice(0, 8);
    const hidden = baro.goods.slice(8);
    goodsHtml = `
      <div class="baro-goods-grid">
        ${visible.map(row => `<div class="baro-good-item">${formatCurrencyHtml(row)}</div>`).join('')}
      </div>
      ${hidden.length > 0 ? `
        <details class="live-more-details">
          <summary>展开查看其余 ${hidden.length} 件商品</summary>
          <div class="baro-goods-grid">
            ${hidden.map(row => `<div class="baro-good-item">${formatCurrencyHtml(row)}</div>`).join('')}
          </div>
        </details>
      ` : ''}
    `;
  } else {
    goodsHtml = `<p class="baro-meta-line">${escapeHtml(baro.relay)} · 商人尚未到站，抵达后将自动展示本次携带货单与杜卡德金币价格。</p>`;
  }

  dom.worldBaro.innerHTML = `
    <article class="baro-hero-card">
      ${dialHtml}
      <div class="baro-body">
        <div class="baro-head">
          <h3>${escapeHtml(baroGroup.title)} · ${escapeHtml(baro.relay)}</h3>
          ${statusBadge}
        </div>
        ${dualTimeline}
        ${goodsHtml}
      </div>
    </article>
  `;
}

/**
 * 渲染 虚空裂缝（带纪元/模式筛选与每条裂缝独立转盘进度条）
 */
function renderFissures(fissureGroup) {
  if (!dom.worldFissures) return;
  if (!fissureGroup) {
    if (dom.worldFissuresCount) dom.worldFissuresCount.textContent = '0 条';
    dom.worldFissures.innerHTML = `<p class="live-status">暂未获取到虚空裂缝数据。</p>`;
    return;
  }

  const now = Date.now();
  const parsed = (fissureGroup.rows || []).map(r => parseFissureRow(r, now));
  const eras = ['all', '古纪', '前纪', '中纪', '后纪', '安魂', '全能'];

  const filtered = parsed.filter(item => {
    if (uiState.fissureEra !== 'all' && item.era !== uiState.fissureEra) return false;
    if (uiState.fissureMode === 'normal' && (item.isSteelPath || item.isVoidStorm)) return false;
    if (uiState.fissureMode === 'sp' && !item.isSteelPath) return false;
    if (uiState.fissureMode === 'storm' && !item.isVoidStorm) return false;
    return true;
  });

  if (dom.worldFissuresCount) {
    dom.worldFissuresCount.textContent = `${filtered.length} / ${parsed.length}`;
  }

  const renderItem = (item) => {
    const dialHtml = Number.isFinite(item.deadlineMs)
      ? createDialHtml({
          targetMs: item.deadlineMs,
          durationMs: item.durationMs,
          mode: 'leave',
          sizeClass: 'dial-xs',
          themeClass: item.isSteelPath ? 'dial-mode-duviri' : 'dial-mode-leave',
          showPercent: false,
          compactTime: true
        })
      : '';

    return `
      <div class="fissure-item" data-item-deadline="${Number.isFinite(item.deadlineMs) ? item.deadlineMs : ''}">
        <div class="fissure-main">
          <div class="fissure-badges">
            <span class="era-tag era-${escapeHtml(item.era)}">${escapeHtml(item.era)}</span>
            ${item.isSteelPath ? '<span class="mode-tag-sp">钢铁之路</span>' : ''}
            ${item.isVoidStorm ? '<span class="mode-tag-storm">虚空风暴</span>' : ''}
            <span class="fissure-node">${escapeHtml(item.location)}</span>
          </div>
          ${item.mission ? `<div class="fissure-mission">任务模式：${escapeHtml(item.mission)}</div>` : ''}
        </div>
        <div class="fissure-timer-wrap">
          <div class="fissure-timer-text">
            <div class="fissure-timer-countdown" data-item-countdown>${Number.isFinite(item.deadlineMs) ? `剩余 ${formatCountdown(Math.max(0, item.deadlineMs - now))}` : '进行中'}</div>
            <div class="fissure-timer-sub">${Number.isFinite(item.deadlineMs) ? `截止 ${escapeHtml(formatShortTime(item.deadlineMs))}` : ''}</div>
          </div>
          ${dialHtml}
        </div>
      </div>
    `;
  };

  const limit = 10;
  const visible = filtered.slice(0, limit);
  const rest = filtered.slice(limit);

  dom.worldFissures.innerHTML = `
    <div class="fissure-filters">
      <div class="fissure-pill-group" data-filter-group="era">
        ${eras.map(era => `
          <button type="button" class="fissure-pill ${uiState.fissureEra === era ? 'active' : ''}" data-era="${era}">
            ${era === 'all' ? '全部纪元' : era}
          </button>
        `).join('')}
      </div>
      <div class="fissure-pill-group" data-filter-group="mode">
        <button type="button" class="fissure-pill ${uiState.fissureMode === 'all' ? 'active' : ''}" data-fmode="all">全部模式</button>
        <button type="button" class="fissure-pill ${uiState.fissureMode === 'normal' ? 'active' : ''}" data-fmode="normal">普通</button>
        <button type="button" class="fissure-pill ${uiState.fissureMode === 'sp' ? 'active' : ''}" data-fmode="sp">钢铁之路</button>
        <button type="button" class="fissure-pill ${uiState.fissureMode === 'storm' ? 'active' : ''}" data-fmode="storm">虚空风暴</button>
      </div>
    </div>
    ${filtered.length === 0
      ? `<p class="live-status">当前筛选条件下暂无开放的虚空裂缝。</p>`
      : `<div class="fissure-list">${visible.map(renderItem).join('')}</div>
         ${rest.length > 0 ? `
           <details class="live-more-details">
             <summary>展开其余 ${rest.length} 条虚空裂缝</summary>
             <div class="fissure-list">${rest.map(renderItem).join('')}</div>
           </details>
         ` : ''}`}
  `;

  dom.worldFissures.querySelectorAll('[data-era]').forEach(btn => {
    btn.addEventListener('click', () => {
      uiState.fissureEra = btn.getAttribute('data-era');
      renderFissures(fissureGroup);
      tickAllDials();
    });
  });

  dom.worldFissures.querySelectorAll('[data-fmode]').forEach(btn => {
    btn.addEventListener('click', () => {
      uiState.fissureMode = btn.getAttribute('data-fmode');
      renderFissures(fissureGroup);
      tickAllDials();
    });
  });
}

/**
 * 渲染 警报任务（每条警报附带独立转盘进度条）
 */
function renderAlerts(alertGroup) {
  if (!dom.worldAlerts) return;
  const rows = alertGroup?.rows || [];
  const now = Date.now();
  if (dom.worldAlertsCount) dom.worldAlertsCount.textContent = `${rows.length} 项`;

  if (!rows.length) {
    dom.worldAlerts.innerHTML = `<p class="live-status">当前暂无开放中的警报任务。</p>`;
    return;
  }

  dom.worldAlerts.innerHTML = `
    <div class="alert-list">
      ${rows.map(row => {
        const dl = parseRowDeadline(row, now);
        const mainText = row.replace(/\s*[·・]\s*截止\s*\d{1,2}\/\d{1,2}\s+\d{1,2}:\d{2}[^]*$/, '');
        const durationMs = dl ? Math.max(7 * DAY_MS, dl.timestampMs - now) : 7 * DAY_MS;
        const dialHtml = dl
          ? createDialHtml({
              targetMs: dl.timestampMs,
              durationMs,
              mode: 'leave',
              sizeClass: 'dial-xs',
              themeClass: 'dial-mode-leave',
              showPercent: false,
              compactTime: true
            })
          : '';
        return `
          <div class="alert-item" data-item-deadline="${dl ? dl.timestampMs : ''}">
            <div class="fissure-main">
              <div class="fissure-node">${formatCurrencyHtml(mainText)}</div>
              ${dl ? `<div class="fissure-mission" data-item-countdown>剩余 ${formatCountdown(Math.max(0, dl.timestampMs - now))}</div>` : ''}
            </div>
            ${dialHtml}
          </div>
        `;
      }).join('')}
    </div>
  `;
}

/**
 * 渲染 入侵任务（阵营对抗双栏卡片）
 */
function renderInvasions(invasionGroup) {
  if (!dom.worldInvasions) return;
  const rows = invasionGroup?.rows || [];
  if (dom.worldInvasionsCount) dom.worldInvasionsCount.textContent = `${rows.length} 项`;

  if (!rows.length) {
    dom.worldInvasions.innerHTML = `<p class="live-status">当前暂无进行中的入侵任务。</p>`;
    return;
  }

  dom.worldInvasions.innerHTML = `
    <div class="invasion-list">
      ${rows.map(row => {
        const parsed = parseInvasionRow(row);
        if (!parsed) {
          return `<div class="invasion-item">${formatCurrencyHtml(row)}</div>`;
        }
        return `
          <div class="invasion-item">
            <div class="invasion-loc">${escapeHtml(parsed.location)}</div>
            <div class="invasion-sides">
              <div class="invasion-side ${parsed.left.cls}">
                <span class="invasion-faction-name">${escapeHtml(parsed.left.faction)}</span>
                <span class="invasion-reward">${formatCurrencyHtml(parsed.left.reward)}</span>
              </div>
              <span class="invasion-vs">VS</span>
              <div class="invasion-side ${parsed.right.cls}">
                <span class="invasion-faction-name">${escapeHtml(parsed.right.faction)}</span>
                <span class="invasion-reward">${formatCurrencyHtml(parsed.right.reward)}</span>
              </div>
            </div>
          </div>
        `;
      }).join('')}
    </div>
  `;
}

/**
 * 渲染 世界状态全部区块
 */
function renderWorld(data) {
  renderStatusMeta(dom.worldStatus, 'world', data);
  if (!data) return;

  const groups = data.groups || [];
  const baroGroup = groups.find(g => g.title.includes('虚空商人') || g.title.includes('Baro'));
  const fissureGroup = groups.find(g => g.title.includes('虚空裂缝'));
  const alertGroup = groups.find(g => g.title.includes('警报'));
  const invasionGroup = groups.find(g => g.title.includes('入侵'));

  const cycleGroups = groups.filter(g => resolveWorldCycleMeta(g.title, g.rows?.[0]) !== null);
  const handled = new Set([baroGroup, fissureGroup, alertGroup, invasionGroup, ...cycleGroups].filter(Boolean));
  const extraGroups = groups.filter(g => !handled.has(g));

  renderCycles(cycleGroups);
  renderBaro(baroGroup);
  renderFissures(fissureGroup);
  renderAlerts(alertGroup);
  renderInvasions(invasionGroup);

  if (dom.worldExtra) {
    dom.worldExtra.innerHTML = extraGroups.map(g => {
      const targetMs = g.expires ? Date.parse(g.expires) : NaN;
      return `
        <article class="live-panel-card" style="margin-top: 0.95rem;">
          <div class="live-panel-header">
            <div class="live-panel-header-text">
              <h3>${escapeHtml(g.title)}</h3>
              ${Number.isFinite(targetMs) ? `<p>截至 ${escapeHtml(formatTime(targetMs))}</p>` : ''}
            </div>
            ${Number.isFinite(targetMs) ? createDialHtml({ targetMs, durationMs: DAY_MS, mode: 'leave', sizeClass: 'dial-sm', compactTime: true }) : ''}
          </div>
          <div class="alert-list">
            ${(g.rows || []).map(r => `<div class="alert-item">${formatCurrencyHtml(r)}</div>`).join('')}
          </div>
        </article>
      `;
    }).join('');
  }
}

/**
 * 当站点无同源 /api/world 后端（如纯静态 GitHub Pages）时，降级至公开 CORS Worldstate 接口
 */
async function fetchFallbackWorld(signal) {
  const canUseEdge = typeof window !== 'undefined' && window.location?.hostname &&
    !/(^|\.)github\.io$|^localhost$|^127\.0\.0\.1$/i.test(window.location.hostname);
  let res = null;
  if (canUseEdge) {
    try {
      const edgeRes = await fetch('./api/live?target=pc', { signal, cache: 'no-store' });
      if (edgeRes.ok) res = edgeRes;
    } catch {
      // ignore and fall back to direct API
    }
  }
  if (!res) {
    res = await fetch('https://api.warframestat.us/pc/', { signal, cache: 'no-store' });
  }
  if (!res.ok) throw new Error('fallback worldstate failed');
  const raw = await res.json();

  const tierMap = { Lith: '古纪', Meso: '前纪', Neo: '中纪', Axi: '后纪', Requiem: '安魂', Omnia: '全能' };
  const duviriMap = { sorrow: '悲伤', fear: '恐惧', joy: '喜悦', anger: '愤怒', envy: '嫉妒' };
  const toBjtTag = (iso) => {
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return '';
    const d = new Date(ms + 8 * HOUR_MS);
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}（北京时间）`;
  };

  const groups = [];
  if (raw.voidTrader) {
    const vt = raw.voidTrader;
    const loc = localizeRewardText(vt.location || '中继站');
    const baroHere = isBaroActive(vt);
    const rows = baroHere
      ? [`${loc} · 离开 ${toBjtTag(vt.expiry)}`, ...(vt.inventory || []).map(i => `${localizeRewardText(i.item)} · ${i.ducats} 杜卡德金币 / ${i.credits} 现金`)]
      : [`${loc} · 抵达 ${toBjtTag(vt.activation)}`, '商人尚未到站，本次货单待公布'];
    groups.push({
      title: '虚空商人 · Baro Ki’Teer',
      rows,
      expires: baroHere ? vt.expiry : vt.activation
    });
  }

  if (Array.isArray(raw.invasions)) {
    const formatInvReward = (rew) => {
      if (!rew) return '无奖励';
      if (rew.asString) return localizeRewardText(rew.asString);
      const parts = [
        ...(Array.isArray(rew.items) ? rew.items : []),
        ...(Array.isArray(rew.countedItems)
          ? rew.countedItems.map(c => `${c.count > 1 ? `${c.count}x ` : ''}${c.type || c.key || ''}`.trim())
          : [])
      ].filter(Boolean);
      return parts.length ? localizeRewardText(parts.join(' + ')) : '无奖励';
    };
    const activeInv = raw.invasions.filter(i => !i.completed);
    groups.push({
      title: '入侵任务',
      rows: activeInv.map(i => {
        const atkFaction = i.attacker?.faction || i.attackingFaction || '进攻方';
        const defFaction = i.defender?.faction || i.defendingFaction || '防守方';
        const atkRew = formatInvReward(i.attacker?.reward || i.attackerReward);
        const defRew = formatInvReward(i.defender?.reward || i.defenderReward);
        return `${localizeWorldNode(i.node)} ｜ ${atkFaction}：${atkRew} ｜ ${defFaction}：${defRew}`;
      })
    });
  }

  if (Array.isArray(raw.alerts)) {
    groups.push({
      title: '警报任务',
      rows: raw.alerts.filter(a => !a.expired).map(a => `${localizeWorldNode(a.mission?.node || '')} · ${localizeMissionType(a.mission?.type || '')} · ${localizeRewardText(a.mission?.reward?.asString || '')} · 截止 ${toBjtTag(a.expiry)}`)
    });
  }

  if (Array.isArray(raw.fissures)) {
    groups.push({
      title: '虚空裂缝',
      rows: raw.fissures.filter(f => !f.expired).map(f => {
        const era = tierMap[f.tier] || f.tier;
        const mods = [f.isHard ? '钢铁之路' : null, f.isStorm ? '虚空风暴' : null].filter(Boolean);
        return [era, ...mods, localizeWorldNode(f.node), localizeMissionType(f.missionType), `截止 ${toBjtTag(f.expiry)}`].filter(Boolean).join(' · ');
      })
    });
  }

  if (raw.earthCycle) groups.push({ title: '地球', rows: [raw.earthCycle.isDay ? '白昼' : '黑夜'], expires: raw.earthCycle.expiry });
  if (raw.cetusCycle) groups.push({ title: '希图斯（平原）', rows: [raw.cetusCycle.isDay ? '白昼' : '夜晚'], expires: raw.cetusCycle.expiry });
  if (raw.cambionCycle) groups.push({ title: '魔胎之境', rows: [raw.cambionCycle.active === 'fass' ? 'Fass' : 'Vome'], expires: raw.cambionCycle.expiry });
  if (raw.vallisCycle) groups.push({ title: '奥布山谷', rows: [raw.vallisCycle.isWarm ? '温暖' : '寒冷'], expires: raw.vallisCycle.expiry });
  if (raw.duviriCycle) groups.push({ title: '双衍王境', rows: [duviriMap[String(raw.duviriCycle.state || '').toLowerCase()] || raw.duviriCycle.state || '未知'], expires: raw.duviriCycle.expiry });
  if (raw.zarimanCycle) groups.push({ title: '扎里曼', rows: [raw.zarimanCycle.isCorpus ? 'Corpus' : 'Grineer'], expires: raw.zarimanCycle.expiry });

  return {
    source: 'https://api.warframestat.us/pc/',
    groups,
    updatedAt: raw.timestamp || new Date().toISOString(),
    stale: false
  };
}

function render(feed) {
  const data = snapshots.get(feed);
  if (feed === 'valence') renderValence(data);
  if (feed === 'world') renderWorld(data);
  tickAllDials();
}

async function fetchJsonWithTimeout(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal, cache: 'no-store' });
    if (!res.ok) return null;
    const ct = String(res.headers.get('content-type') || '').toLowerCase();
    if (ct && !ct.includes('json')) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function refreshFeed(feed) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 18_000);
  try {
    let data = null;

    if (feed === 'valence') {
      // 并发预读静态 data/valence.json（Edge CDN ~50ms 瞬出），避免实时 /api/valence 冷缓存时界面干等 6 秒
      const staticPromise = fetchJsonWithTimeout(liveVersionedUrl('./data/valence.json'), 8_000);
      const apiPromise = isStaticOnlyHost()
        ? Promise.resolve(null)
        : fetchJsonWithTimeout('./api/valence', 8_000);

      if (!snapshots.has('valence')) {
        const fastStatic = await staticPromise;
        if (fastStatic && Array.isArray(fastStatic.groups) && Number.isFinite(Date.parse(fastStatic.updatedAt))) {
          snapshots.set('valence', { ...fastStatic, stale: false });
          render('valence');
        }
      }

      const [apiJson, staticJson] = await Promise.all([apiPromise, staticPromise]);
      if (apiJson && Array.isArray(apiJson.groups) && Number.isFinite(Date.parse(apiJson.updatedAt))) {
        data = apiJson;
      } else if (staticJson && Array.isArray(staticJson.groups) && Number.isFinite(Date.parse(staticJson.updatedAt))) {
        data = { ...staticJson, stale: false };
      }
    } else if (feed === 'world') {
      if (!isStaticOnlyHost()) {
        const apiJson = await fetchJsonWithTimeout('./api/world', 6_000);
        if (apiJson && Array.isArray(apiJson.groups) && Number.isFinite(Date.parse(apiJson.updatedAt))) {
          data = apiJson;
        }
      }
      if (!data) {
        data = await fetchFallbackWorld(controller.signal);
      }
    }

    if (!data) throw new Error('feed unavailable');

    let previous = snapshots.get(feed);
    if (!previous) {
      try { previous = JSON.parse(localStorage.getItem('wf-live-' + feed)); } catch {}
    }
    const older = Array.isArray(previous?.groups) && Date.parse(data.updatedAt) < Date.parse(previous.updatedAt);

    if (data.stale || older) {
      failures.add(feed);
      snapshots.set(feed, Array.isArray(previous?.groups) && (!previous.stale || older) ? previous : data);
    } else {
      failures.delete(feed);
      snapshots.set(feed, data);
      try { localStorage.setItem('wf-live-' + feed, JSON.stringify(data)); } catch {}
    }
  } catch {
    failures.add(feed);
    if (!snapshots.has(feed)) {
      try {
        const old = JSON.parse(localStorage.getItem('wf-live-' + feed));
        if (Array.isArray(old?.groups)) snapshots.set(feed, old);
      } catch {}
    }
  } finally {
    clearTimeout(timer);
  }
  render(feed);
}

let expiryTimer;
function scheduleExpiry() {
  clearTimeout(expiryTimer);
  const now = Date.now();
  const times = [...snapshots.values()].flatMap(data =>
    [data.nextExpiry, ...(data.groups || []).map(group => group.expires)]
  ).map(Date.parse).filter(t => t > now);
  if (times.length) {
    expiryTimer = setTimeout(() => {
      if (!document.hidden) refresh();
    }, Math.min(2147483647, Math.min(...times) - now + 350));
  }
}

async function refresh(reason = 'manual') {
  if (dom.refreshBtn?.disabled) return;
  if (dom.refreshBtn) {
    dom.refreshBtn.disabled = true;
    dom.refreshBtn.textContent = '刷新中…';
  }
  try {
    await Promise.all(FEEDS.map(refreshFeed));
    if (typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') {
      window.dispatchEvent(new CustomEvent('wf:vendor-sync-needed', { detail: { reason } }));
    }
  } finally {
    if (dom.refreshBtn) {
      dom.refreshBtn.disabled = false;
      dom.refreshBtn.textContent = '刷新情报';
    }
    scheduleExpiry();
  }
}

export function mountLiveIntel() {
  dom = queryLiveDom();
  if (!dom.worldCycles) return;

  if (!mounted) {
    mounted = true;
    // 立即回填本地上次缓存，避免弱网/冷缓存时卡片停留在「读取中…」
    for (const feed of FEEDS) {
      try {
        const cached = JSON.parse(localStorage.getItem('wf-live-' + feed));
        if (Array.isArray(cached?.groups) && cached.groups.length > 0) {
          snapshots.set(feed, cached);
          render(feed);
        }
      } catch {}
    }
    document.addEventListener('error', (event) => {
      const img = event.target;
      if (img && img.tagName === 'IMG' && img.classList?.contains('coin')) {
        img.style.display = 'none';
      }
    }, true);
    dom.refreshBtn?.addEventListener('click', () => refresh('live_manual'));
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && isLivePanelVisible()) {
        tickAllDials();
        refresh('live_visibility');
      }
    });
    tickTimer = setInterval(() => {
      if (isLivePanelVisible()) tickAllDials();
    }, 1000);
    pollTimer = setInterval(() => {
      if (!document.hidden && isLivePanelVisible()) refresh('live_poll');
    }, REFRESH_INTERVAL_MS);
    tickAllDials();
    refresh('live_init');
  } else {
    tickAllDials();
    if (!snapshots.has('world') || !snapshots.has('valence')) {
      refresh('live_remount');
    }
  }
}

function isLivePanelVisible() {
  if (!dom.panel) return true; // 独立页面兜底
  return dom.panel.style.display !== 'none';
}

export { refresh as refreshLiveIntel, tickAllDials };

// 若页面本身为独立 live-page，自动挂载
if (document.body?.classList.contains('live-page')) {
  mountLiveIntel();
}
