/**
 * js/app.js - 前端全功能交互主控制器
 * 包含：遗物 / 赋能 / 紫卡 / Mod / 刷取来源 / 我的库存（恢复码跨设备云同步 + 游戏截图 OCR 导入）
 * 原生 ES Module，零构建框架依赖
 */

import {
  calculateExpectedValue,
  calculateAllRefinementValues,
  calculateSourceExpectedValue,
  calculateEnemyExpectedValue,
  getItemPrice,
  getPriceEntry,
  arcaneCopiesForRank,
  isUntradeableItem,
  arbitrationFirst8,
  arbitrationFirst8PricedPortion,
  formatPriceDisplay
} from './lib/calculations.js';
import { searchIndex } from './lib/search.js';
import { filterSources, toggleHistoricalFilter, togglePvpFilter, renderDropSourcesGrouped } from './lib/sources.js';
import {
  RELIC_REFINEMENTS,
  REFINEMENT_LABELS_ZH,
  createEmptySnapshot,
  normalizeSnapshot,
  setEntryQuantity,
  adjustEntryQuantity,
  clearAllInventory,
  applyBatchImport,
  getEntryQuantity,
  getEntityOwnedSummary,
  buildCatalogLookup,
  calculateInventoryValuation,
  normalizeTargetMeta,
  setTargetMetaState,
  targetMetaToLists,
  mergeTargetMeta,
  normalizeCraftedMeta,
  setCraftedMetaState,
  craftedMetaToStates,
  mergeCraftedMeta,
  createBackupPayload,
  summarizeBackupPayload,
  applyBackupPayload,
  InventoryLocalStore
} from './lib/inventory.js';
import {
  buildImportMatcher,
  parseInventoryText,
  recognizeInventoryScreenshots
} from './lib/screenshot-import.js';
import {
  InventorySyncManager
} from './lib/sync-client.js';
import {
  SupabaseInventoryClient,
  evaluateCodeDeepLink
} from './lib/supabase-client.js';
import {
  getExtraPrimeItems,
  buildPrimeSetsCatalog,
  computePrimePlanSummary,
  convertLegacyChatgptBackup
} from './lib/prime-planner.js';
import {
  DUCAT_PRESETS,
  analyzeWarehousePrimeParts,
  formatAdvisorCopyText
} from './lib/ducat-advisor.js';
import {
  buildQuickSyncUrl,
  encodeQuickSyncToken,
  decodeQuickSyncToken,
  extractQuickSyncToken,
  mergeQuickSyncIntoLocal
} from './lib/quick-share.js';
import { mountLiveIntel } from './live.js';
import {
  createVendorStoreState,
  applyCachedResurgence,
  applyLiveSourceResult,
  getActiveVendorRelicsMap,
  getNextVendorExpiryMs,
  sortItemRelics
} from './lib/vendor-store.js';

const PAGE_STEP_MODS = 100;
const PAGE_STEP_SOURCES = 80;
const ASSET_VERSION = (() => {
  try {
    return new URL(import.meta.url).searchParams.get('v') || '';
  } catch {
    return '';
  }
})();

function versionedUrl(url) {
  if (!ASSET_VERSION || typeof url !== 'string' || !url.startsWith('./')) return url;
  return `${url}${url.includes('?') ? '&' : '?'}v=${encodeURIComponent(ASSET_VERSION)}`;
}

// 应用全局状态
const state = {
  meta: null,
  relics: [],
  items: {},
  arcanes: [],
  rivens: [],
  mods: [],
  sources: [],
  prices: {},
  details: {},
  searchIndexData: [],
  catalogLookup: null,
  importMatcher: null,

  // 当前活动视图
  activeView: 'relics', // 'relics' | 'arcanes' | 'rivens' | 'mods' | 'sources' | 'inventory'

  // 遗物视图参数
  currentMode: 'obtainable',
  includeUnlisted: true, // A3: 默认在可获取中包含特殊来源安魂遗物
  currentTier: 'all',
  currentRelicSort: 'radiant_desc',

  // 赋能与 Mod 视图参数
  currentArcaneSort: 'max_desc',
  currentModSort: 'max_desc',
  currentModRarity: 'all',
  modsDisplayLimit: PAGE_STEP_MODS,

  // 来源视图参数
  currentSourceCat: 'all',
  currentSourceType: 'all',
  currentSourceSort: 'exp_desc',
  sourcePvpOnly: false,
  sourceHistoricalOnly: false,
  sourcesDisplayLimit: PAGE_STEP_SOURCES,

  // 全局只看已拥有过滤
  ownedOnly: false,

  // 价格基准模式
  currentPriceType: 'sellMin', // 'sellMin' | 'buyMax'

  // 视图展示模式 (卡片网格 / Warframe.Market 风格紧凑列表) 与当前列表快筛
  viewLayout: (() => {
    try { return localStorage.getItem('wf_view_layout') === 'list' ? 'list' : 'grid'; } catch { return 'grid'; }
  })(),
  inlineQuery: '',
  rivenStripCollapsed: false,

  // 搜索键盘高亮索引
  searchSelectedIdx: -1,

  // 库存与云同步状态
  inventorySnapshot: createEmptySnapshot(),
  invCategory: 'all',
  invFilterQuery: '',
  invSort: 'total_desc',
  showFullRecoveryCode: false,
  stagedImports: [],
  stagedUnmatched: [],

  // Prime 收集计划与裂缝缺件小抄状态
  primeSetsCatalog: [],
  primePlanTargets: (() => {
    try {
      const raw = JSON.parse(localStorage.getItem('wf_prime_plan_v1') || '[]');
      return Array.isArray(raw) ? raw.filter(x => typeof x === 'string') : [];
    } catch { return []; }
  })(),
  primeCraftedStates: (() => {
    try {
      const raw = JSON.parse(localStorage.getItem('wf_prime_crafted_v1') || '{}');
      return raw && typeof raw === 'object' ? raw : {};
    } catch { return {}; }
  })(),
  primeRemovedTargets: (() => {
    try {
      const raw = JSON.parse(localStorage.getItem('wf_prime_removed_v1') || '[]');
      return Array.isArray(raw) ? raw.filter(x => typeof x === 'string') : [];
    } catch { return []; }
  })(),
  primeTargetMeta: (() => {
    try {
      const raw = JSON.parse(localStorage.getItem('wf_prime_target_meta_v1') || '{}');
      return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    } catch { return {}; }
  })(),
  primeCraftedMeta: (() => {
    try {
      const raw = JSON.parse(localStorage.getItem('wf_prime_crafted_meta_v1') || '{}');
      return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    } catch { return {}; }
  })(),
  plannerShowOwnedAuto: (() => {
    try {
      const v = localStorage.getItem('wf_planner_auto_owned_v1');
      return v === null ? true : v !== 'false';
    } catch { return true; }
  })(),
  plannerQuery: '',
  plannerOnlyOwnedRelics: false,
  plannerObtainableOnly: false,

  // 仓库 Prime 部件卖白金 vs 换金币 & 成套决策助手状态
  advisorActiveTab: 'sell', // 'sell' | 'ducats' | 'sets' | 'watch'
  advisorFilterQuery: '',
  advisorConfig: (() => {
    const defaults = {
      preset: 'balanced',
      ducatPerPlatThreshold: 10,
      minSellPlat: 10,
      priceType: 'sellMin',
      protectPlanParts: true
    };
    try {
      const saved = JSON.parse(localStorage.getItem('wf_ducat_advisor_cfg_v1') || 'null');
      if (saved && typeof saved === 'object') {
        return {
          preset: typeof saved.preset === 'string' ? saved.preset : defaults.preset,
          ducatPerPlatThreshold: Math.max(1, Math.min(50, Number(saved.ducatPerPlatThreshold) || 10)),
          minSellPlat: Math.max(1, Math.min(200, Number(saved.minSellPlat) || 10)),
          priceType: saved.priceType === 'buyMax' ? 'buyMax' : 'sellMin',
          protectPlanParts: saved.protectPlanParts !== false
        };
      }
    } catch {}
    return defaults;
  })(),
  lastAdvisorAnalysis: null,

  // 活动弹窗
  activeModal: null, // { type: 'relic'|'item'|'arcane'|'riven'|'mod'|'source', id: string }

  // 实时瓦奇娅/奸商在售遗物映射（分来源状态管理，防互相覆盖与过期误显）
  vendorStore: createVendorStoreState(),
  liveVendorRelics: new Map(),
  itemModalRelicSort: 'recommended',

  // 懒加载完成标记（首屏只拉遗物/价格/紫卡，大幅减少首屏体积）
  loadedSets: {
    arcanes: false,
    mods: false,
    sources: false,
    searchIndex: false,
    details: false
  }
};

const lazyLoadPromises = {};

function rebuildCatalogIndexes() {
  state.catalogLookup = buildCatalogLookup({
    relics: state.relics,
    items: state.items,
    arcanes: state.arcanes,
    rivens: state.rivens,
    mods: state.mods
  });
  state.importMatcher = buildImportMatcher({
    relics: state.relics,
    items: state.items,
    arcanes: state.arcanes,
    rivens: state.rivens,
    mods: state.mods
  });
}

async function ensureDatasetLoaded(key) {
  if (state.loadedSets[key]) return;
  if (lazyLoadPromises[key]) return lazyLoadPromises[key];

  const fileMap = {
    arcanes: { url: './data/arcanes.json', field: 'arcanes', fallback: [] },
    mods: { url: './data/mods.json', field: 'mods', fallback: [] },
    sources: { url: './data/sources.json', field: 'sources', fallback: [] },
    searchIndex: { url: './data/search-index.json', field: 'searchIndexData', fallback: [] },
    details: { url: './data/details.json', field: 'details', fallback: {} }
  };
  const cfg = fileMap[key];
  if (!cfg) return;

  lazyLoadPromises[key] = fetch(versionedUrl(cfg.url))
    .then(r => (r.ok ? r.json() : cfg.fallback))
    .catch(() => cfg.fallback)
    .then(data => {
      if (key === 'details') {
        state.details = data && typeof data === 'object' ? data : {};
      } else {
        state[cfg.field] = Array.isArray(data) ? data : cfg.fallback;
      }
      state.loadedSets[key] = true;
      if (key === 'arcanes' || key === 'mods') {
        rebuildCatalogIndexes();
      }
      updateStatsBar();
    })
    .finally(() => {
      delete lazyLoadPromises[key];
    });

  return lazyLoadPromises[key];
}

async function ensureAllCatalogsLoaded() {
  await Promise.all([
    ensureDatasetLoaded('arcanes'),
    ensureDatasetLoaded('mods')
  ]);
}

const localStore = new InventoryLocalStore();

/**
 * P2-02：多标签页一致性。先把内存快照与磁盘（可能被其他标签页写过）对齐，再在其上做修改。
 * @returns {boolean} 本页内存是否因此发生变化
 */
function refreshInventoryFromDisk() {
  const { snapshot, changed } = localStore.reconcileSync(state.inventorySnapshot);
  state.inventorySnapshot = snapshot;
  return changed;
}

/**
 * P2-02：写入前与磁盘再合并一次，保证其他标签页在本次计算期间写入的条目不被整份覆盖
 */
function commitInventory(next) {
  const { snapshot } = localStore.reconcileSync(next);
  state.inventorySnapshot = localStore.saveSync(snapshot);
  localStore.save(state.inventorySnapshot).catch(() => {});
  return state.inventorySnapshot;
}
let syncManager = null;
let supabaseClient = null;
let lastFocusedBeforeModal = null;

function captureModalOpener(modalEl) {
  if (!modalEl || modalEl.classList.contains('active')) return;
  const active = document.activeElement;
  if (active && active !== document.body && !modalEl.contains(active)) {
    lastFocusedBeforeModal = active;
  }
}

function restoreModalFocus() {
  const target = lastFocusedBeforeModal;
  lastFocusedBeforeModal = null;
  if (target && target.isConnected && typeof target.focus === 'function') {
    try { target.focus({ preventScroll: true }); } catch {}
  }
}

function activateDetailModal() {
  if (!elements.detailModal) return;
  const wasActive = elements.detailModal.classList.contains('active');
  if (!wasActive) captureModalOpener(elements.detailModal);
  elements.detailModal.classList.add('active');
  if (!wasActive && elements.modalCloseBtn) {
    try { elements.modalCloseBtn.focus({ preventScroll: true }); } catch {}
  }
}

function reloadPrimePlanFromDisk() {
  try {
    const rawPlan = JSON.parse(localStorage.getItem('wf_prime_plan_v1') || '[]');
    state.primePlanTargets = Array.isArray(rawPlan) ? rawPlan.filter(x => typeof x === 'string') : [];
  } catch { state.primePlanTargets = []; }
  try {
    const rawCrafted = JSON.parse(localStorage.getItem('wf_prime_crafted_v1') || '{}');
    state.primeCraftedStates = rawCrafted && typeof rawCrafted === 'object' && !Array.isArray(rawCrafted) ? rawCrafted : {};
  } catch { state.primeCraftedStates = {}; }
  try {
    const rawRemoved = JSON.parse(localStorage.getItem('wf_prime_removed_v1') || '[]');
    state.primeRemovedTargets = Array.isArray(rawRemoved) ? rawRemoved.filter(x => typeof x === 'string') : [];
  } catch { state.primeRemovedTargets = []; }
  try {
    const rawTargetMeta = JSON.parse(localStorage.getItem('wf_prime_target_meta_v1') || '{}');
    state.primeTargetMeta = rawTargetMeta && typeof rawTargetMeta === 'object' && !Array.isArray(rawTargetMeta) ? rawTargetMeta : {};
  } catch { state.primeTargetMeta = {}; }
  try {
    const rawCraftedMeta = JSON.parse(localStorage.getItem('wf_prime_crafted_meta_v1') || '{}');
    state.primeCraftedMeta = rawCraftedMeta && typeof rawCraftedMeta === 'object' && !Array.isArray(rawCraftedMeta) ? rawCraftedMeta : {};
  } catch { state.primeCraftedMeta = {}; }
}

// DOM 元素缓存
const elements = {
  // Brand & Header Sync
  siteBrandHome: document.getElementById('site-brand-home'),
  headerSyncBtn: document.getElementById('header-sync-btn'),
  headerSyncText: document.getElementById('header-sync-text'),
  navInventoryBadge: document.getElementById('nav-inventory-badge'),

  // Stats
  statTotalRelics: document.getElementById('stat-total-relics'),
  statTotalArcanes: document.getElementById('stat-total-arcanes'),
  statTotalRivens: document.getElementById('stat-total-rivens'),
  statTotalMods: document.getElementById('stat-total-mods'),
  statTotalSources: document.getElementById('stat-total-sources'),
  statPriceCoverage: document.getElementById('stat-price-coverage'),

  // Nav
  mainNav: document.getElementById('main-nav'),

  // Search
  searchInput: document.getElementById('search-input'),
  searchShortcutHint: document.getElementById('search-shortcut-hint'),
  searchClearBtn: document.getElementById('search-clear-btn'),
  searchDropdown: document.getElementById('search-dropdown'),

  // Controls
  toolbarContainer: document.getElementById('toolbar-container'),
  modeTabs: document.getElementById('mode-tabs'),
  sourceCatTabs: document.getElementById('source-cat-tabs'),
  tierFilters: document.getElementById('tier-filters'),
  sourceTypeFilters: document.getElementById('source-type-filters'),
  modRarityFilters: document.getElementById('mod-rarity-filters'),
  rivenPillCount: document.getElementById('riven-pill-count'),
  inlineFilterInput: document.getElementById('inline-filter-input'),
  layoutToggle: document.getElementById('layout-toggle'),
  sortSelect: document.getElementById('sort-select'),
  priceModeToggle: document.getElementById('price-mode-toggle'),
  priceModeLabel: document.getElementById('price-mode-label'),
  unlistedToggle: document.getElementById('unlisted-toggle'),
  ownedOnlyToggle: document.getElementById('owned-only-toggle'),
  filterResultCount: document.getElementById('filter-result-count'),
  formulaCallout: document.getElementById('formula-callout'),
  sourcePvpCallout: document.getElementById('source-pvp-callout'),
  sourcePvpCalloutText: document.getElementById('source-pvp-callout-text'),
  pvpFilterBtn: document.getElementById('pvp-filter-btn'),
  sourceHistoricalCallout: document.getElementById('source-historical-callout'),
  sourceHistoricalCalloutText: document.getElementById('source-historical-callout-text'),
  historicalFilterBtn: document.getElementById('historical-filter-btn'),

  // Merged Riven Strip inside Mod View
  rivenMergedStrip: document.getElementById('riven-merged-strip'),
  rivenStripGrid: document.getElementById('riven-strip-grid'),
  rivenStripSub: document.getElementById('riven-strip-sub'),
  rivenStripFocusBtn: document.getElementById('riven-strip-focus-btn'),
  rivenStripToggleBtn: document.getElementById('riven-strip-toggle-btn'),

  // Content Grid & Load More
  contentContainer: document.getElementById('content-container'),
  gridView: document.getElementById('grid-view'),
  loadMoreContainer: document.getElementById('load-more-container'),
  loadMoreBtn: document.getElementById('load-more-btn'),

  // Inventory & Live Intel Workspaces
  inventoryPanel: document.getElementById('inventory-panel'),
  livePanel: document.getElementById('live-panel'),
  telemetryLiveBtn: document.getElementById('telemetry-live-btn'),

  // Prime Collection Planner
  plannerSearchInput: document.getElementById('planner-search-input'),
  plannerSelect: document.getElementById('planner-select'),
  plannerAddBtn: document.getElementById('planner-add-btn'),
  plannerAutoOwnedToggle: document.getElementById('planner-auto-owned-toggle'),
  plannerSummaryPill: document.getElementById('planner-summary-pill'),
  plannerTargetsGrid: document.getElementById('planner-targets-grid'),
  plannerOnlyOwnedRelics: document.getElementById('planner-only-owned-relics'),
  plannerObtainableOnly: document.getElementById('planner-obtainable-only'),
  plannerRelicsList: document.getElementById('planner-relics-list'),
  plannerCheatsheetList: document.getElementById('planner-cheatsheet-list'),
  plannerCopyBtn: document.getElementById('planner-copy-btn'),
  plannerPopoutBtn: document.getElementById('planner-popout-btn'),
  invKpiPieces: document.getElementById('inv-kpi-pieces'),
  invKpiBreakdown: document.getElementById('inv-kpi-breakdown'),
  invKpiSell: document.getElementById('inv-kpi-sell'),
  invKpiBuy: document.getElementById('inv-kpi-buy'),
  invKpiUnpriced: document.getElementById('inv-kpi-unpriced'),
  invKpiSyncStatus: document.getElementById('inv-kpi-sync-status'),
  invKpiSyncTime: document.getElementById('inv-kpi-sync-time'),
  invQuickSyncBtn: document.getElementById('inv-quick-sync-btn'),

  // Cloud Sync Hub
  syncSetupView: document.getElementById('sync-setup-view'),
  syncConnectedView: document.getElementById('sync-connected-view'),
  btnCreateVault: document.getElementById('btn-create-vault'),
  inputConnectCode: document.getElementById('input-connect-code'),
  btnConnectVault: document.getElementById('btn-connect-vault'),
  btnToggleCodeMask: document.getElementById('btn-toggle-code-mask'),
  displayRecoveryCode: document.getElementById('display-recovery-code'),
  btnCopyCode: document.getElementById('btn-copy-code'),
  btnCopyPortableToken: document.getElementById('btn-copy-portable-token'),
  btnSyncNow: document.getElementById('btn-sync-now'),
  btnDisconnectSync: document.getElementById('btn-disconnect-sync'),
  syncEndpointWarning: document.getElementById('sync-endpoint-warning'),
  syncAdvancedDetails: document.getElementById('sync-advanced-details'),
  inputWorkerEndpoint: document.getElementById('input-worker-endpoint'),
  btnSaveEndpoint: document.getElementById('btn-save-endpoint'),
  inputGistToken: document.getElementById('input-gist-token'),
  btnConnectGist: document.getElementById('btn-connect-gist'),
  btnExportJson: document.getElementById('btn-export-json'),
  inputImportJson: document.getElementById('input-import-json'),

  // Screenshot OCR & Text Import Hub
  ocrDropzone: document.getElementById('ocr-dropzone'),
  inputOcrFiles: document.getElementById('input-ocr-files'),
  ocrProgressBox: document.getElementById('ocr-progress-box'),
  ocrProgressText: document.getElementById('ocr-progress-text'),
  ocrProgressFill: document.getElementById('ocr-progress-fill'),
  textareaImportRaw: document.getElementById('textarea-import-raw'),
  btnParseText: document.getElementById('btn-parse-text'),
  importStagingBox: document.getElementById('import-staging-box'),
  stagingSummaryTitle: document.getElementById('staging-summary-title'),
  btnClearStaging: document.getElementById('btn-clear-staging'),
  stagingTbody: document.getElementById('staging-tbody'),
  stagingUnmatchedNote: document.getElementById('staging-unmatched-note'),
  btnConfirmImportAdd: document.getElementById('btn-confirm-import-add'),
  btnConfirmImportSet: document.getElementById('btn-confirm-import-set'),

  // Inventory List Management
  invCatFilters: document.getElementById('inv-cat-filters'),
  invFilterInput: document.getElementById('inv-filter-input'),
  invSortSelect: document.getElementById('inv-sort-select'),
  btnClearAllInventory: document.getElementById('btn-clear-all-inventory'),
  inventoryListContainer: document.getElementById('inventory-list-container'),

  // Ducat vs Platinum & Set Advisor
  ducatAdvisorModule: document.getElementById('ducat-advisor-module'),
  advisorSummaryPill: document.getElementById('advisor-summary-pill'),
  advisorScanBtn: document.getElementById('advisor-scan-btn'),
  advisorPresetGroup: document.getElementById('advisor-preset-group'),
  advisorThresholdInput: document.getElementById('advisor-threshold-input'),
  advisorMinPlatInput: document.getElementById('advisor-min-plat-input'),
  advisorPriceTypeSelect: document.getElementById('advisor-price-type-select'),
  advisorProtectToggle: document.getElementById('advisor-protect-toggle'),
  advisorKpiGrid: document.getElementById('advisor-kpi-grid'),
  advisorKpiSellVal: document.getElementById('advisor-kpi-sell-val'),
  advisorKpiSellSub: document.getElementById('advisor-kpi-sell-sub'),
  advisorKpiDucatVal: document.getElementById('advisor-kpi-ducat-val'),
  advisorKpiDucatSub: document.getElementById('advisor-kpi-ducat-sub'),
  advisorKpiSetsVal: document.getElementById('advisor-kpi-sets-val'),
  advisorKpiSetsSub: document.getElementById('advisor-kpi-sets-sub'),
  advisorKpiWatchVal: document.getElementById('advisor-kpi-watch-val'),
  advisorKpiWatchSub: document.getElementById('advisor-kpi-watch-sub'),
  advisorTabs: document.getElementById('advisor-tabs'),
  advisorTabCountSell: document.getElementById('advisor-tab-count-sell'),
  advisorTabCountDucats: document.getElementById('advisor-tab-count-ducats'),
  advisorTabCountSets: document.getElementById('advisor-tab-count-sets'),
  advisorTabCountWatch: document.getElementById('advisor-tab-count-watch'),
  advisorFilterInput: document.getElementById('advisor-filter-input'),
  advisorCopyBtn: document.getElementById('advisor-copy-btn'),
  advisorListContainer: document.getElementById('advisor-list-container'),

  // Modal & Toast
  detailModal: document.getElementById('detail-modal'),
  modalHeaderContent: document.getElementById('modal-header-content'),
  modalBodyContent: document.getElementById('modal-body-content'),
  modalCloseBtn: document.getElementById('modal-close-btn'),
  toastContainer: document.getElementById('toast-container'),

  // Unified Login & Sync-Code Modal (Simple Quick-Share + Optional Cloud)
  btnOpenAuthModal: document.getElementById('btn-open-auth-modal'),
  inputInvCodeDirect: document.getElementById('input-inv-code-direct'),
  btnInvCodeConnect: document.getElementById('btn-inv-code-connect'),
  btnInvCodeCreate: document.getElementById('btn-inv-code-create'),
  btnInvCopySyncLink: document.getElementById('btn-inv-copy-sync-link'),
  btnInvCopySyncToken: document.getElementById('btn-inv-copy-sync-token'),
  inputInvQuickSync: document.getElementById('input-inv-quick-sync'),
  btnInvApplyQuickSync: document.getElementById('btn-inv-apply-quick-sync'),
  btnModalCopySyncLink: document.getElementById('btn-modal-copy-sync-link'),
  btnModalCopySyncToken: document.getElementById('btn-modal-copy-sync-token'),
  inputModalQuickSync: document.getElementById('input-modal-quick-sync'),
  btnModalApplyQuickSync: document.getElementById('btn-modal-apply-quick-sync'),
  btnModalExportJson: document.getElementById('btn-modal-export-json'),
  btnModalImportJson: document.getElementById('btn-modal-import-json'),
  authCloudAdvancedDetails: document.getElementById('auth-cloud-advanced-details'),
  invAccountSummaryTitle: document.getElementById('inv-account-summary-title'),
  invAccountSummaryDesc: document.getElementById('inv-account-summary-desc'),
  authModal: document.getElementById('auth-modal'),
  authModalCloseBtn: document.getElementById('auth-modal-close-btn'),
  authActiveView: document.getElementById('auth-active-view'),
  authActiveBadge: document.getElementById('auth-active-badge'),
  authActiveIdentity: document.getElementById('auth-active-identity'),
  authActiveMeta: document.getElementById('auth-active-meta'),
  authActiveCodeRow: document.getElementById('auth-active-code-row'),
  authActiveCodeVal: document.getElementById('auth-active-code-val'),
  btnAuthCopyCode: document.getElementById('btn-auth-copy-code'),
  btnAuthGotoInventory: document.getElementById('btn-auth-goto-inventory'),
  btnAuthSyncNow: document.getElementById('btn-auth-sync-now'),
  btnAuthSignout: document.getElementById('btn-auth-signout'),
  authGuestView: document.getElementById('auth-guest-view'),
  authAccountForm: document.getElementById('auth-account-form'),
  authEmail: document.getElementById('auth-email'),
  authPassword: document.getElementById('auth-password'),
  btnAuthSignin: document.getElementById('btn-auth-signin'),
  btnAuthSignup: document.getElementById('btn-auth-signup'),
  authCodePane: document.getElementById('auth-code-pane'),
  authCodeInput: document.getElementById('auth-code-input'),
  btnAuthCodeConnect: document.getElementById('btn-auth-code-connect'),
  btnAuthCodeCreate: document.getElementById('btn-auth-code-create'),
  authModalFeedback: document.getElementById('auth-modal-feedback'),
  authSbConfigDetails: document.getElementById('auth-sb-config-details'),
  authSbUrl: document.getElementById('auth-sb-url'),
  authSbKey: document.getElementById('auth-sb-key'),
  btnAuthSaveSb: document.getElementById('btn-auth-save-sb'),
  btnAuthClearSb: document.getElementById('btn-auth-clear-sb'),

  // Beginner Guide Modal
  btnOpenGuideModal: document.getElementById('btn-open-guide-modal'),
  guideModal: document.getElementById('guide-modal'),
  guideModalCloseBtn: document.getElementById('guide-modal-close-btn'),
  btnGuideGotoInventory: document.getElementById('btn-guide-goto-inventory'),
  btnGuideOpenSync: document.getElementById('btn-guide-open-sync'),

  // Footer
  footerDataTime: document.getElementById('footer-data-time'),
  footerPriceTime: document.getElementById('footer-price-time'),
  footerPriceCoverage: document.getElementById('footer-price-coverage')
};

/**
 * 轻提示通知
 */
function showToast(message, type = 'info', durationMs = 3000) {
  if (!elements.toastContainer) return;
  const el = document.createElement('div');
  el.className = `toast-item ${type === 'success' ? 'toast-success' : (type === 'gold' ? 'toast-gold' : (type === 'error' ? 'toast-error' : ''))}`;
  el.textContent = message;
  elements.toastContainer.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transform = 'translateY(6px)';
    el.style.transition = 'all 0.2s ease';
    setTimeout(() => el.remove(), 220);
  }, durationMs);
}

/**
 * 格式化 ISO 日期时间
 */
function formatDateTime(isoOrTs) {
  if (!isoOrTs) return '暂无数据';
  try {
    const d = new Date(isoOrTs);
    if (Number.isNaN(d.getTime())) return String(isoOrTs);
    return d.toLocaleString('zh-CN', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    });
  } catch {
    return String(isoOrTs);
  }
}

/**
 * 格式化白金价格展示（无价格显示“暂无挂单”，倒挂隔离显示警告）
 */
const PLAT_ICON_HTML = '<img class="coin coin-plat" src="./css/Platinum.png" alt="白金" title="白金">';

function formatPlat(price, suffix = PLAT_ICON_HTML, priceEntry = null) {
  return formatPriceDisplay(price, priceEntry, suffix);
}

/**
 * 格式化来源类型展示
 */
export function formatSourceType(type, isPvp = false) {
  if (isPvp) return 'PvP';
  switch (type) {
    case 'mission': return '星图任务';
    case 'enemy': return '敌人击杀';
    case 'bounty': return '平原赏金';
    case 'transient': return '特殊来源';
    case 'sortie': return '突击任务';
    default: return type || '未知';
  }
}

/**
 * 格式化稀有度展示
 */
export function formatRarity(rarity) {
  switch (rarity) {
    case 'Common': return '常见';
    case 'Uncommon': return '罕见';
    case 'Rare': return '稀有';
    case 'Legendary': return '传说';
    default: return rarity || '未知';
  }
}

/**
 * 获取当前设备友好名称
 */
function detectDeviceLabel() {
  if (typeof navigator === 'undefined') return 'Web';
  const ua = navigator.userAgent || '';
  if (/iPhone|iPad|iPod/i.test(ua)) return 'iOS 设备';
  if (/Android/i.test(ua)) return 'Android 手机';
  if (/Macintosh/i.test(ua)) return 'Mac 电脑';
  if (/Windows/i.test(ua)) return 'Windows 电脑';
  return '浏览器设备';
}

/**
 * 初始化数据加载与库存/云同步引擎
 */
async function init() {
  try {
    // 先加载同步本地库存缓存（0 延迟展示角标）
    state.inventorySnapshot = localStore.loadSync();

    // 首屏仅加载遗物、价格、紫卡与元数据（约减少 60%+ 首屏流量），赋能/Mod/来源/搜索索引按需懒加载
    const [
      metaRes,
      pricesRes,
      relicsRes,
      rivensRes,
      syncConfigRes,
      persistedSnap
    ] = await Promise.all([
      fetch(versionedUrl('./data/meta.json')).then(r => r.json()),
      fetch(versionedUrl('./data/prices.json')).then(r => r.json()).catch(() => ({ items: {} })),
      fetch(versionedUrl('./data/relics.json')).then(r => r.json()),
      fetch(versionedUrl('./data/rivens.json')).then(r => r.json()).catch(() => []),
      fetch(versionedUrl('./config/sync-config.json')).then(r => r.json()).catch(() => ({})),
      localStore.load()
    ]);

    state.meta = metaRes;
    state.prices = pricesRes.items || {};
    state.relics = relicsRes.relics || [];
    state.items = { ...getExtraPrimeItems(), ...(relicsRes.items || {}) };
    state.rivens = rivensRes;
    state.primeSetsCatalog = buildPrimeSetsCatalog(state.items);
    state.inventorySnapshot = persistedSnap;

    rebuildCatalogIndexes();

    // 初始化云同步管理器（Worker / Gist）
    syncManager = new InventorySyncManager({
      defaultEndpoint: syncConfigRes.workerEndpoint || '',
      debounceMs: syncConfigRes.autoSyncDebounceMs || 1000,
      getLocalSnapshot: () => { refreshInventoryFromDisk(); return state.inventorySnapshot; },
      applyMergedSnapshot: async (merged, info) => {
        state.inventorySnapshot = await localStore.save(localStore.reconcileSync(merged).snapshot);
        refreshInventoryBadgesAndActiveUI();
        if (info?.source === 'cloud_pull') {
          showToast('☁️ 已同步最新跨设备库存', 'success', 2200);
        }
      },
      onStatusChange: (syncState) => {
        renderSyncStatusUI(syncState);
      }
    });

    // 初始化 Supabase 账号登录 & 同步码云库存客户端
    supabaseClient = new SupabaseInventoryClient({
      defaultUrl: syncConfigRes.supabaseUrl || '',
      defaultAnonKey: syncConfigRes.supabaseAnonKey || '',
      debounceMs: syncConfigRes.autoSyncDebounceMs || 1000,
      getLocalSnapshot: () => { refreshInventoryFromDisk(); return state.inventorySnapshot; },
      getLocalPrimeTargets: () => state.primePlanTargets,
      getLocalCraftedStates: () => state.primeCraftedStates,
      getLocalRemovedTargets: () => state.primeRemovedTargets,
      getLocalTargetMeta: () => normalizeTargetMeta(state.primeTargetMeta, {
        fallbackTargets: state.primePlanTargets,
        fallbackRemoved: state.primeRemovedTargets,
        fallbackUpdatedAt: state.inventorySnapshot?.updatedAt || 0,
        fallbackDeviceId: state.inventorySnapshot?.deviceId || ''
      }),
      getLocalCraftedMeta: () => normalizeCraftedMeta(state.primeCraftedMeta, {
        fallbackStates: state.primeCraftedStates,
        fallbackUpdatedAt: state.inventorySnapshot?.updatedAt || 0,
        fallbackDeviceId: state.inventorySnapshot?.deviceId || ''
      }),
      applyMergedState: async ({ snapshot, primeTargets, craftedStates, removedTargets, targetMeta, craftedMeta, source }) => {
        state.inventorySnapshot = await localStore.save(localStore.reconcileSync(snapshot).snapshot);
        if (Array.isArray(primeTargets)) {
          state.primePlanTargets = primeTargets;
          try { localStorage.setItem('wf_prime_plan_v1', JSON.stringify(primeTargets)); } catch {}
        }
        if (craftedStates && typeof craftedStates === 'object') {
          state.primeCraftedStates = craftedStates;
          try { localStorage.setItem('wf_prime_crafted_v1', JSON.stringify(craftedStates)); } catch {}
        }
        if (Array.isArray(removedTargets)) {
          state.primeRemovedTargets = removedTargets;
          try { localStorage.setItem('wf_prime_removed_v1', JSON.stringify(removedTargets)); } catch {}
        }
        if (targetMeta && typeof targetMeta === 'object') {
          state.primeTargetMeta = targetMeta;
          try { localStorage.setItem('wf_prime_target_meta_v1', JSON.stringify(targetMeta)); } catch {}
        }
        if (craftedMeta && typeof craftedMeta === 'object') {
          state.primeCraftedMeta = craftedMeta;
          try { localStorage.setItem('wf_prime_crafted_meta_v1', JSON.stringify(craftedMeta)); } catch {}
        }
        refreshInventoryBadgesAndActiveUI();
        if (source === 'cloud_pull') {
          showToast('☁️ 已从云端拉取并同步你的库存与收集计划', 'success', 2400);
        }
      },
      // P2-04：本机库存属于另一个账号 / 同步码（或来自外部链接）时，让用户明确选择处理方式
      resolveBindingConflict: async ({ from, to, local }) => askBindingConflictDecision({ from, to, local }),
      resetLocalState: async () => resetLocalInventoryAndPlan(),
      onStateChange: () => {
        renderAuthUI();
      }
    });

    updateStatsBar();
    updateFooterInfo();
    setupEventListeners();
    updateSortDropdownOptions();
    refreshInventoryBadgesAndActiveUI({ skipViewRender: true });
    renderSyncStatusUI(syncManager.getState());
    renderAuthUI();
    handleHashRouting();
    renderCurrentView();

    // 首屏渲染完成后在后台静默加载游戏插图与物品/MOD描述，避免阻塞首屏
    ensureDatasetLoaded('details').then(() => {
      if (state.activeView !== 'live') renderCurrentView();
      if (state.activeModal) reopenActiveModal();
    });

    // 后台静默加载瓦奇娅 Prime 重生与虚空商人在售遗物，实时点亮可换遗物并自动在到期/切回前台/手动刷新时更新
    refreshLiveVendorRelics({ reason: 'init' });

    // 若已登录或已连接同步码，启动后静默拉取合并一次远端最新库存
    if (supabaseClient.isConnected()) {
      supabaseClient.syncNow({ pushIfNew: true }).catch(() => {});
    } else if (syncManager.isConfigured()) {
      syncManager.syncNow({ pushIfNew: true }).catch(() => {});
    }
  } catch (err) {
    console.error('加载数据失败:', err);
    elements.gridView.innerHTML = `
      <div class="empty-state">
        <h3 style="color: #ef4444;">数据加载失败</h3>
        <p>未能成功获取数据，请检查网络连接或确认数据构建已完成。</p>
        <p style="font-size: 0.8rem; margin-top: 0.5rem; color: #94a3b8;">错误详情: ${escapeHtml(err.message)}</p>
      </div>
    `;
  }
}

/**
 * 统一更新本地库存并触发保存 + 防抖云同步 + 局部/当前视图刷新
 */
function mutateInventory(mutatorFn, { rerenderModal = false, rerenderGrid = true } = {}) {
  refreshInventoryFromDisk();
  const next = mutatorFn(state.inventorySnapshot);
  commitInventory(next);
  if (supabaseClient) supabaseClient.notifyLocalMutation();
  if (supabaseClient?.isConnected()) supabaseClient.scheduleSync();
  if (syncManager) syncManager.schedulePush();

  updateNavInventoryBadge();
  if (state.activeView === 'inventory') {
    renderInventoryView();
  } else if (rerenderGrid) {
    renderCurrentView();
  }

  if (rerenderModal && state.activeModal) {
    reopenActiveModal();
  }
}

function reopenActiveModal() {
  if (!state.activeModal) return;
  const { type, id } = state.activeModal;
  if (type === 'relic') openRelicModal(id);
  else if (type === 'item') openItemModal(id);
  else if (type === 'arcane') openArcaneModal(id);
  else if (type === 'riven') openRivenModal(id);
  else if (type === 'mod') openModModal(id);
  else if (type === 'source') openSourceModal(id);
}

function updateNavInventoryBadge() {
  if (!elements.navInventoryBadge) return;
  let total = 0;
  for (const entry of Object.values(state.inventorySnapshot?.entries || {})) {
    if (!entry.deleted && entry.qty > 0) total += entry.qty;
  }
  if (total > 0) {
    elements.navInventoryBadge.textContent = total > 9999 ? '9999+' : String(total);
    elements.navInventoryBadge.style.display = 'inline-flex';
  } else {
    elements.navInventoryBadge.style.display = 'none';
  }
}

function refreshInventoryBadgesAndActiveUI({ skipViewRender = false } = {}) {
  updateNavInventoryBadge();
  if (!skipViewRender) {
    renderCurrentView();
    if (state.activeModal) reopenActiveModal();
  }
}

/**
 * 渲染顶栏与库存页内的云同步状态指示器
 */
function renderSyncStatusUI(syncState) {
  if (!syncState) return;
  const { status, provider, recoveryCode, endpoint, gistId, lastSyncedAt, lastError } = syncState;
  const sbActive = Boolean(supabaseClient?.isConnected());

  // 1. 顶栏状态胶囊（若 Supabase 已登录/连码，由 renderAuthUI 接管显示）
  if (!sbActive && elements.headerSyncBtn && elements.headerSyncText) {
    elements.headerSyncBtn.className = `sync-status-pill status-${status}`;
    const statusTextMap = {
      disconnected: '同步库存',
      needs_endpoint: '同步库存',
      pending: '云同步: 准备上传...',
      syncing: '云同步: 同步中...',
      synced: provider === 'gist' ? 'Gist 已同步' : '云库存已同步',
      offline_queued: '离线待传',
      error: '同步异常'
    };
    elements.headerSyncText.textContent = statusTextMap[status] || '同步库存';
  }

  // 2. 库存页 KPI 卡片（若 Supabase 已登录/连码，由 renderAuthUI 接管显示）
  if (!sbActive && elements.invKpiSyncStatus) {
    const badgeMap = {
      disconnected: { text: '✓ 本机已自动保存', cls: 'synced' },
      needs_endpoint: { text: '✓ 本机已自动保存', cls: 'synced' },
      pending: { text: '变更待上传...', cls: 'syncing' },
      syncing: { text: '正在与云端同步...', cls: 'syncing' },
      synced: { text: provider === 'gist' ? '✓ Gist 云端实时同步' : '✓ 多端实时云同步已就绪', cls: 'synced' },
      offline_queued: { text: '离线队列保护中', cls: 'warning' },
      error: { text: '同步连接受阻', cls: 'error' }
    };
    const b = badgeMap[status] || { text: status, cls: '' };
    elements.invKpiSyncStatus.className = `inv-sync-badge ${b.cls}`;
    elements.invKpiSyncStatus.textContent = b.text;

    if (elements.invQuickSyncBtn) {
      elements.invQuickSyncBtn.style.display = syncState.isConfigured ? 'inline-flex' : 'none';
    }

    if (elements.invKpiSyncTime) {
      if (lastError) {
        elements.invKpiSyncTime.textContent = `提示: ${lastError}`;
      } else if (lastSyncedAt) {
        elements.invKpiSyncTime.textContent = `上次云端同步: ${formatDateTime(lastSyncedAt)}`;
      } else {
        elements.invKpiSyncTime.textContent = '免注册直接用；点「一键复制同步链接」发微信即可在手机查看';
      }
    }
  }

  // 3. 切换未连接 / 已连接面板视图
  const hasBinding = Boolean(recoveryCode) || (provider === 'gist' && Boolean(gistId));
  if (elements.syncSetupView && elements.syncConnectedView) {
    elements.syncSetupView.style.display = hasBinding ? 'none' : 'flex';
    elements.syncConnectedView.style.display = hasBinding ? 'flex' : 'none';
  }

  if (hasBinding && elements.displayRecoveryCode) {
    const codeToShow = provider === 'gist'
      ? `GIST-${gistId.slice(0, 12)}`
      : recoveryCode;
    if (state.showFullRecoveryCode || provider === 'gist') {
      elements.displayRecoveryCode.textContent = codeToShow;
      if (elements.btnToggleCodeMask) elements.btnToggleCodeMask.textContent = '隐藏恢复码';
    } else {
      const tail = recoveryCode.slice(-4);
      elements.displayRecoveryCode.textContent = `WF-••••-••••-••••-${tail}`;
      if (elements.btnToggleCodeMask) elements.btnToggleCodeMask.textContent = '显示完整';
    }
  }

  if (elements.inputWorkerEndpoint && document.activeElement !== elements.inputWorkerEndpoint) {
    elements.inputWorkerEndpoint.value = endpoint || '';
  }

  if (elements.syncEndpointWarning) {
    if (status === 'needs_endpoint') {
      elements.syncEndpointWarning.style.display = 'block';
      elements.syncEndpointWarning.innerHTML =
        '⚡ <strong>还差最后一步激活跨端云存储：</strong>你的专属恢复码已在本地生成！请展开下方「⚙️ 云端服务节点设置」，填入 Cloudflare Worker 地址，或粘贴 GitHub Gist Token 免部署立即同步。';
      if (elements.syncAdvancedDetails) elements.syncAdvancedDetails.open = true;
    } else if (status === 'error' && lastError) {
      elements.syncEndpointWarning.style.display = 'block';
      elements.syncEndpointWarning.textContent = `⚠️ 云同步异常：${lastError}（本地改动已安全保存，网络恢复后将自动合并）`;
    } else {
      elements.syncEndpointWarning.style.display = 'none';
    }
  }
}

function setAuthFeedback(message = '', type = 'info') {
  if (!elements.authModalFeedback) return;
  if (!message) {
    elements.authModalFeedback.style.display = 'none';
    elements.authModalFeedback.textContent = '';
    return;
  }
  elements.authModalFeedback.style.display = 'block';
  elements.authModalFeedback.className = `auth-feedback is-${type}`;
  elements.authModalFeedback.textContent = message;
}

function openAuthModal(defaultTab = 'code') {
  if (!elements.authModal) return;
  setAuthFeedback('');
  renderAuthUI();
  if (defaultTab === 'code' || defaultTab === 'account') {
    elements.authModal.querySelectorAll('.auth-tab-btn').forEach(btn => {
      const active = btn.getAttribute('data-auth-tab') === defaultTab;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    });
    if (elements.authAccountForm) elements.authAccountForm.style.display = defaultTab === 'account' ? 'flex' : 'none';
    if (elements.authCodePane) elements.authCodePane.style.display = defaultTab === 'code' ? 'flex' : 'none';
  }
  captureModalOpener(elements.authModal);
  elements.authModal.classList.add('active');
  if (elements.authModalCloseBtn) {
    try { elements.authModalCloseBtn.focus({ preventScroll: true }); } catch {}
  }
}

function closeAuthModal() {
  if (!elements.authModal) return;
  elements.authModal.classList.remove('active');
  restoreModalFocus();
}

function renderAuthUI() {
  if (!supabaseClient) return;
  const st = supabaseClient.getState();

  // 回填 Supabase 配置输入框（默认不向普通新人自动展开，保持界面极简）
  if (elements.authSbUrl && document.activeElement !== elements.authSbUrl) {
    elements.authSbUrl.value = st.url || '';
  }

  const isConnected = st.configured && st.mode !== 'none';

  // 更新弹窗内部视图
  if (elements.authActiveView && elements.authGuestView) {
    elements.authActiveView.style.display = isConnected ? 'flex' : 'none';
    elements.authGuestView.style.display = isConnected ? 'none' : 'block';
  }

  if (isConnected) {
    const isAccount = st.mode === 'account';
    const shortIdentity = isAccount
      ? (st.email.length > 18 ? `${st.email.split('@')[0].slice(0, 12)}@…` : st.email)
      : `同步码 · ${st.recoveryCode.slice(-4)}`;

    if (elements.authActiveBadge) {
      elements.authActiveBadge.textContent = isAccount ? '邮箱账号已登录' : '同步码已连接';
    }
    if (elements.authActiveIdentity) {
      elements.authActiveIdentity.textContent = isAccount ? st.email : '免注册同步码云库存';
    }
    if (elements.authActiveCodeRow && elements.authActiveCodeVal) {
      if (!isAccount && st.recoveryCode) {
        elements.authActiveCodeRow.style.display = 'flex';
        elements.authActiveCodeVal.textContent = st.recoveryCode;
      } else {
        elements.authActiveCodeRow.style.display = 'none';
      }
    }
    if (elements.authActiveMeta) {
      if (st.status === 'syncing') elements.authActiveMeta.textContent = '正在与 Supabase 云端同步…';
      else if (st.status === 'error') elements.authActiveMeta.textContent = `同步提示：${st.lastError}`;
      else if (st.lastSyncedAt) elements.authActiveMeta.textContent = `上次云端同步：${formatDateTime(st.lastSyncedAt)}`;
      else elements.authActiveMeta.textContent = '跨设备云同步已就绪（库存 + Prime 收集计划）';
    }

    // 同步更新顶栏胶囊按钮
    if (elements.headerSyncBtn && elements.headerSyncText) {
      const pillStatus = st.status === 'error' ? 'error' : (st.status === 'syncing' ? 'syncing' : 'synced');
      elements.headerSyncBtn.className = `sync-status-pill status-${pillStatus}`;
      elements.headerSyncText.textContent = st.status === 'syncing' ? '同步中...' : shortIdentity;
    }

    // 同步更新库存页 KPI 与简介区
    if (elements.invKpiSyncStatus) {
      elements.invKpiSyncStatus.className = `inv-sync-badge ${st.status === 'error' ? 'error' : (st.status === 'syncing' ? 'syncing' : 'synced')}`;
      elements.invKpiSyncStatus.textContent = isAccount ? `✓ 已登录 ${shortIdentity}` : `✓ 同步码云库存已就绪`;
    }
    if (elements.invKpiSyncTime) {
      elements.invKpiSyncTime.textContent = st.lastError
        ? `提示：${st.lastError}`
        : (st.lastSyncedAt ? `上次 Supabase 云同步：${formatDateTime(st.lastSyncedAt)}` : '库存与 Prime 收集计划已开启云端自动合并');
    }
    if (elements.invQuickSyncBtn) {
      elements.invQuickSyncBtn.style.display = 'inline-flex';
    }
    if (elements.invAccountSummaryTitle && elements.invAccountSummaryDesc) {
      elements.invAccountSummaryTitle.textContent = isAccount ? `已登录账号：${st.email}` : `已连接同步码：${st.recoveryCode}`;
      elements.invAccountSummaryDesc.textContent = '在任意设备登录同一账号或输入同一同步码，即可立即看到并同步你的库存。';
    }
  } else {
    if (elements.invAccountSummaryTitle && elements.invAccountSummaryDesc) {
      elements.invAccountSummaryTitle.textContent = '本机已自动保存，开启 16 位同步码可实时云同步';
      elements.invAccountSummaryDesc.textContent = '在下方输入同一个 16 位同步码（WF-XXXX-...）或点「生成新码」，电脑与手机自动同步，清浏览器也不丢。';
    }
    if (syncManager) {
      renderSyncStatusUI(syncManager.getState());
    }
  }
}

/**
 * 一键生成并复制跨设备同步链接或口令（零配置、免注册）
 */
async function copyQuickSyncShare(mode = 'link') {
  try {
    const payloadData = {
      snapshot: state.inventorySnapshot,
      primeTargets: state.primePlanTargets,
      craftedStates: state.primeCraftedStates
    };
    if (mode === 'link') {
      const { url } = await buildQuickSyncUrl(window.location.href, payloadData);
      await copyToClipboard(url, '🔗 已复制同步链接！发到微信/QQ，手机点开即可自动同步');
      setAuthFeedback('已复制同步链接！发到微信/QQ 给自己，在手机上点开即可直接同步全部库存。', 'success');
    } else {
      const token = await encodeQuickSyncToken(payloadData);
      await copyToClipboard(token, '📋 已复制同步口令！在另一台设备粘贴即可导入');
      setAuthFeedback('已复制同步口令！在另一台设备的「同步库存」里粘贴即可合并。', 'success');
    }
  } catch (err) {
    const msg = err?.message || '生成同步链接失败';
    showToast(msg, 'error', 3200);
    setAuthFeedback(msg, 'error');
  }
}

/**
 * 从粘贴的同步链接/口令中恢复并合并库存
 */
async function applyQuickSyncInput(rawInput, { closeModalAfter = false, silentEmpty = false } = {}) {
  const raw = String(rawInput || '').trim();
  if (!raw) {
    if (!silentEmpty) {
      showToast('请先粘贴同步链接或同步口令', 'error');
      setAuthFeedback('请先粘贴同步链接或 WFS1... 同步口令', 'error');
    }
    return false;
  }
  try {
    const decoded = await decodeQuickSyncToken(raw, { deviceLabel: detectDeviceLabel() });
    refreshInventoryFromDisk();
    const merged = mergeQuickSyncIntoLocal({
      localSnapshot: state.inventorySnapshot,
      localPrimeTargets: state.primePlanTargets,
      localCraftedStates: state.primeCraftedStates,
      decoded
    });

    commitInventory(merged.snapshot);
    const devId = state.inventorySnapshot?.deviceId || '';
    const nowTs = Date.now();
    for (const tid of decoded.primeTargets) {
      state.primeTargetMeta = setTargetMetaState(state.primeTargetMeta, tid, true, { now: nowTs, deviceId: devId });
    }
    state.primeRemovedTargets = state.primeRemovedTargets.filter(id => !decoded.primeTargets.includes(id));
    state.primePlanTargets = merged.primeTargets;
    savePrimePlanTargets();
    for (const [cid, cval] of Object.entries(decoded.craftedStates || {})) {
      state.primeCraftedMeta = setCraftedMetaState(state.primeCraftedMeta, cid, cval, { now: nowTs, deviceId: devId });
    }
    state.primeCraftedStates = merged.craftedStates;
    savePrimeCraftedStates();

    if (supabaseClient?.isConnected()) supabaseClient.scheduleSync();
    if (syncManager) syncManager.schedulePush();

    refreshInventoryBadgesAndActiveUI();
    switchView('inventory');
    if (closeModalAfter) closeAuthModal();

    const summaryNote = `已同步 ${decoded.itemCount} 种物品（共 ${decoded.totalPieces} 件）` +
      (decoded.primeTargets.length > 0 ? ` 与 ${decoded.primeTargets.length} 套收集目标` : '');
    showToast(`✅ ${summaryNote}`, 'success', 3600);
    setAuthFeedback(`✅ ${summaryNote}`, 'success');
    return true;
  } catch (err) {
    const msg = err?.message || '同步口令无效或已截断，请重新复制完整链接/口令';
    showToast(msg, 'error', 3600);
    setAuthFeedback(msg, 'error');
    return false;
  }
}

/**
 * 更新统计信息栏
 */
function updateStatsBar() {
  if (!state.meta) return;
  const s = state.meta.stats || {};
  if (elements.statTotalRelics) elements.statTotalRelics.textContent = s.totalRelics || state.relics.length;
  if (elements.statTotalArcanes) elements.statTotalArcanes.textContent = s.totalArcanes || state.arcanes.length;
  if (elements.statTotalRivens) elements.statTotalRivens.textContent = s.totalRivens || state.rivens.length;
  if (elements.statTotalMods) elements.statTotalMods.textContent = s.totalMods || state.mods.length;
  if (elements.statTotalSources) elements.statTotalSources.textContent = s.totalSources || state.sources.length;
  if (elements.statPriceCoverage) elements.statPriceCoverage.textContent = state.meta.prices?.coverage || '0.0%';
  if (elements.rivenPillCount) elements.rivenPillCount.textContent = state.rivens.length;
}

function isEdgeProxyHost() {
  if (typeof window === 'undefined' || !window.location?.hostname) return false;
  return !/(^|\.)github\.io$|^localhost$|^127\.0\.0\.1$/i.test(window.location.hostname);
}

let vendorFetchSeq = 0;
let vendorExpiryTimer = null;
let cachedProjMap = null;

function vendorMapsEqual(a, b) {
  if (a.size !== b.size) return false;
  for (const [k, v] of a.entries()) {
    const bv = b.get(k);
    if (!bv || bv.label !== v.label || bv.source !== v.source || bv.costText !== v.costText) {
      return false;
    }
  }
  return true;
}

function rerenderVendorDependentViews() {
  if (state.activeView === 'relics') renderRelicsView();
  else if (state.activeView === 'inventory') renderPrimePlanner();
  if (state.activeModal?.type === 'relic' || state.activeModal?.type === 'item') {
    reopenActiveModal();
  }
}

function scheduleVendorExpiryRefresh() {
  if (vendorExpiryTimer) {
    clearTimeout(vendorExpiryTimer);
    vendorExpiryTimer = null;
  }
  const now = Date.now();
  const nextExp = getNextVendorExpiryMs(state.vendorStore, { now });
  if (!nextExp) return;
  const delay = Math.min(2147483647, Math.max(1000, nextExp - now + 500));
  vendorExpiryTimer = setTimeout(() => {
    vendorExpiryTimer = null;
    // 到期瞬间先剔除过期条目标记并立即触发一次实时刷新，防止过期货单无提示滞留
    const afterExpire = getActiveVendorRelicsMap(state.vendorStore, { now: Date.now() });
    if (!vendorMapsEqual(state.liveVendorRelics, afterExpire)) {
      state.liveVendorRelics = afterExpire;
      rerenderVendorDependentViews();
    }
    refreshLiveVendorRelics({ reason: 'expiry' });
  }, delay);
}

/**
 * 后台分来源拉取瓦奇娅（Prime 重生）与虚空商人当前在售遗物：
 * - 单来源失败不清空另一来源
 * - 双方返回合法空表时正确清空
 * - 单调序号防止旧响应覆盖新响应
 * - 统一挂接前台恢复、到期定时器与今日情报手动刷新
 */
async function fetchLiveVendorRelics({ skipLocalCache = false } = {}) {
  const seq = ++vendorFetchSeq;
  const now = Date.now();

  // 第一步：首次读取站内每 6 小时自动更新的 data/resurgence.json（国内零延迟、按来源初始化）
  if (!skipLocalCache) {
    try {
      const localRes = await fetch(versionedUrl('./data/resurgence.json'));
      if (localRes.ok) {
        const localData = await localRes.json();
        applyCachedResurgence(state.vendorStore, localData, { now });
      }
    } catch {}
  }

  const fetchJsonStatus = async (edgeTarget, directUrl) => {
    const urls = [];
    if (isEdgeProxyHost()) {
      urls.push(`./api/live?target=${encodeURIComponent(edgeTarget)}`);
    }
    urls.push(directUrl);
    let lastReason = 'network_error';
    for (const u of urls) {
      try {
        const res = await fetch(u);
        if (!res.ok) {
          lastReason = `http_${res.status}`;
          continue;
        }
        const data = await res.json();
        return { ok: true, data };
      } catch {
        lastReason = 'network_error';
      }
    }
    return { ok: false, reason: lastReason };
  };

  if (!cachedProjMap) {
    try {
      const pRes = await fetch(versionedUrl('./data/relic-projections.json'));
      if (pRes.ok) cachedProjMap = await pRes.json();
    } catch {}
  }
  const projMap = cachedProjMap || {};

  // 第二步：分来源并发请求瓦奇娅与虚空商人实时接口
  const [varziaRes, baroRes] = await Promise.all([
    fetchJsonStatus('vaultTrader', 'https://api.warframestat.us/pc/vaultTrader'),
    fetchJsonStatus('voidTrader', 'https://api.warframestat.us/pc/voidTrader')
  ]);

  const applyNow = Date.now();
  applyLiveSourceResult(state.vendorStore, 'varzia', varziaRes, projMap, { now: applyNow, seq });
  applyLiveSourceResult(state.vendorStore, 'baro', baroRes, projMap, { now: applyNow, seq });

  const nextMap = getActiveVendorRelicsMap(state.vendorStore, { now: applyNow });
  scheduleVendorExpiryRefresh();

  const changed = !vendorMapsEqual(state.liveVendorRelics, nextMap);
  state.liveVendorRelics = nextMap;
  return changed;
}

function refreshLiveVendorRelics({ reason = 'manual' } = {}) {
  return fetchLiveVendorRelics({ skipLocalCache: reason !== 'init' })
    .then((changed) => {
      if (changed) rerenderVendorDependentViews();
      return changed;
    })
    .catch(() => false);
}

function formatFreshnessNote(isoOrTs, staleHours = 24) {
  if (!isoOrTs) return { text: '', stale: false };
  const ms = new Date(isoOrTs).getTime();
  if (!Number.isFinite(ms)) return { text: '', stale: false };
  const diffHours = Math.max(0, (Date.now() - ms) / 3600000);
  const label = diffHours < 1
    ? '（刚刚更新）'
    : (diffHours < 24 ? `（约 ${Math.round(diffHours)} 小时前）` : `（约 ${Math.floor(diffHours / 24)} 天前 · 建议检查自动更新）`);
  return { text: label, stale: diffHours >= staleHours };
}

/**
 * 更新页脚元数据
 */
function updateFooterInfo() {
  if (!state.meta) return;
  const dataFresh = formatFreshnessNote(state.meta.builtAt, 48);
  const priceFresh = formatFreshnessNote(state.meta.prices?.updatedAt, 24);
  elements.footerDataTime.textContent = `${formatDateTime(state.meta.builtAt)}${dataFresh.text}`;
  elements.footerPriceTime.textContent = `${formatDateTime(state.meta.prices?.updatedAt)}${priceFresh.text}`;
  if (elements.footerDataTime) elements.footerDataTime.style.color = dataFresh.stale ? '#fbbf24' : '';
  if (elements.footerPriceTime) elements.footerPriceTime.style.color = priceFresh.stale ? '#fbbf24' : '';
  const p = state.meta.prices || {};
  elements.footerPriceCoverage.textContent = `${p.pricedCount || 0} / ${p.totalCount || 0} 项已抓取 (${p.coverage || '0.0%'})`;

  const catsEl = document.getElementById('footer-price-categories');
  if (catsEl && p.categories) {
    const c = p.categories;
    const catList = [
      c.relics ? `遗物奖励: ${c.relics.pricedCount}/${c.relics.totalCount} (${c.relics.coverage})` : null,
      c.rivens ? `未开紫卡: ${c.rivens.pricedCount}/${c.rivens.totalCount} (${c.rivens.coverage})` : null,
      c.arcanes ? `赋能: ${c.arcanes.pricedCount}/${c.arcanes.totalCount} (${c.arcanes.coverage})` : null,
      c.mods ? `掉落Mod: ${c.mods.pricedCount}/${c.mods.totalCount} (${c.mods.coverage})` : null
    ].filter(Boolean);
    catsEl.innerHTML = catList.map(item => `<div>• ${item}</div>`).join('');
  }
}

/**
 * 切换主导航视图
 */
function switchView(viewName) {
  // 紫卡视图已融合到 Mod · 紫卡视图，旧链接 #view=rivens 自动定位到“未开紫卡”子筛选
  if (viewName === 'rivens') {
    viewName = 'mods';
    state.currentModRarity = 'riven';
    if (elements.modRarityFilters) {
      elements.modRarityFilters.querySelectorAll('.tier-btn').forEach(btn => {
        btn.classList.toggle('active', btn.getAttribute('data-mrarity') === 'riven');
      });
    }
  }

  const validViews = new Set(['relics', 'arcanes', 'mods', 'sources', 'inventory', 'live']);
  if (!validViews.has(viewName)) viewName = 'relics';
  state.activeView = viewName;

  // 切换主视图时清空当前列表快筛，避免用户切页看到空表
  state.inlineQuery = '';
  if (elements.inlineFilterInput) {
    elements.inlineFilterInput.value = '';
    const placeholders = {
      relics: '筛选当前遗物或奖励部件...',
      arcanes: '筛选当前赋能名称...',
      mods: '筛选当前 Mod 或未开紫卡...',
      sources: '筛选当前星球、节点或掉落物...'
    };
    elements.inlineFilterInput.placeholder = placeholders[viewName] || '当前列表快速筛选...';
  }

  // 更新导航按钮激活状态（仅匹配带 data-view 的站内视图按钮）
  elements.mainNav.querySelectorAll('.nav-tab-btn[data-view]').forEach(btn => {
    btn.classList.toggle('active', btn.getAttribute('data-view') === viewName);
  });

  if (elements.telemetryLiveBtn) {
    if (viewName === 'live') {
      elements.telemetryLiveBtn.innerHTML = '← 返回遗物与市场图鉴';
    } else {
      elements.telemetryLiveBtn.innerHTML = '<span class="live-pulse-dot" aria-hidden="true"></span>查看世界周期 / 虚空商人 / 裂缝倒计时转盘 →';
    }
  }

  if (viewName === 'inventory') {
    if (elements.toolbarContainer) elements.toolbarContainer.style.display = 'none';
    if (elements.contentContainer) elements.contentContainer.style.display = 'none';
    if (elements.livePanel) elements.livePanel.style.display = 'none';
    if (elements.inventoryPanel) elements.inventoryPanel.style.display = 'flex';
    renderInventoryView();
    return;
  }

  if (viewName === 'live') {
    if (elements.toolbarContainer) elements.toolbarContainer.style.display = 'none';
    if (elements.contentContainer) elements.contentContainer.style.display = 'none';
    if (elements.inventoryPanel) elements.inventoryPanel.style.display = 'none';
    if (elements.livePanel) elements.livePanel.style.display = 'block';
    mountLiveIntel();
    return;
  }

  if (elements.toolbarContainer) elements.toolbarContainer.style.display = 'block';
  if (elements.contentContainer) elements.contentContainer.style.display = 'block';
  if (elements.inventoryPanel) elements.inventoryPanel.style.display = 'none';
  if (elements.livePanel) elements.livePanel.style.display = 'none';

  // 控制各视图专属过滤工具栏的显隐
  document.querySelectorAll('.view-control').forEach(el => {
    el.style.display = 'none';
  });

  document.querySelectorAll(`.view-${viewName}`).forEach(el => {
    el.style.display = '';
  });

  updateSortDropdownOptions();
  renderCurrentView();
}

/**
 * 同步网格 / 列表切换按钮状态
 */
function syncLayoutToggleUI() {
  if (!elements.layoutToggle) return;
  elements.layoutToggle.querySelectorAll('.layout-btn').forEach(btn => {
    btn.classList.toggle('active', btn.getAttribute('data-layout') === state.viewLayout);
  });
  if (elements.gridView) {
    elements.gridView.classList.toggle('market-list', state.viewLayout === 'list');
    elements.gridView.classList.toggle('relic-grid', state.viewLayout !== 'list');
  }
}

/**
 * 当前视图内快速文本筛选匹配
 */
function matchesInlineFilter(fields) {
  const q = state.inlineQuery.trim().toLowerCase();
  if (!q) return true;
  const terms = q.split(/\s+/).filter(Boolean);
  const haystack = fields.filter(Boolean).join(' ').toLowerCase();
  return terms.every(t => haystack.includes(t));
}

/**
 * 动态更新排序下拉菜单选项
 */
function updateSortDropdownOptions() {
  let optionsHtml = '';
  if (state.activeView === 'relics') {
    optionsHtml = `
      <option value="radiant_desc">期望白金: 光辉 (高到低)</option>
      <option value="intact_desc">期望白金: 完整 (高到低)</option>
      <option value="exceptional_desc">期望白金: 优良 (高到低)</option>
      <option value="flawless_desc">期望白金: 无暇 (高到低)</option>
      <option value="owned_desc">库存数量: 多到少</option>
      <option value="name_asc">名称: A-Z 顺序</option>
    `;
    elements.sortSelect.innerHTML = optionsHtml;
    elements.sortSelect.value = state.currentRelicSort;
    return;
  } else if (state.activeView === 'arcanes' || state.activeView === 'mods') {
    optionsHtml = `
      <option value="max_desc">满级/市场价: 高到低</option>
      <option value="r0_desc">0级价格: 高到低</option>
      <option value="owned_desc">库存数量: 多到少</option>
      <option value="name_asc">名称: A-Z 顺序</option>
      <option value="sources_desc">掉落来源数: 多到少</option>
    `;
    elements.sortSelect.innerHTML = optionsHtml;
    elements.sortSelect.value = state.activeView === 'arcanes' ? state.currentArcaneSort : state.currentModSort;
    return;
  } else if (state.activeView === 'sources') {
    optionsHtml = `
      <option value="exp_desc">每次/每击杀期望白金: 高到低</option>
      <option value="items_desc">掉落物品数: 多到少</option>
      <option value="name_asc">名称: A-Z 顺序</option>
    `;
    elements.sortSelect.innerHTML = optionsHtml;
    elements.sortSelect.value = state.currentSourceSort;
    return;
  }
  elements.sortSelect.innerHTML = optionsHtml;
}

/**
 * 统一渲染当前视图内容
 */
function renderCurrentView() {
  if (elements.loadMoreContainer) elements.loadMoreContainer.style.display = 'none';
  if (elements.rivenMergedStrip) elements.rivenMergedStrip.style.display = 'none';
  syncLayoutToggleUI();
  switch (state.activeView) {
    case 'relics':
      renderRelicsView();
      break;
    case 'arcanes':
      renderArcanesView();
      break;
    case 'mods':
      renderModsView();
      break;
    case 'sources':
      renderSourcesView();
      break;
    case 'inventory':
      renderInventoryView();
      break;
    case 'live':
      mountLiveIntel();
      break;
  }
}

/**
 * 渲染卡片底部快捷入库控件 HTML
 */
function renderCardQuickStepperHtml({ kind, id, defaultVariant = '', summaryText = '' }) {
  const curQty = getEntryQuantity(state.inventorySnapshot, kind, id, defaultVariant);
  const entitySummary = getEntityOwnedSummary(state.inventorySnapshot, kind, id);
  const labelHtml = summaryText
    ? `<span class="owned-summary-pill ${entitySummary.total > 0 ? 'has-qty' : ''}">${summaryText}</span>`
    : `<span class="owned-summary-pill ${entitySummary.total > 0 ? 'has-qty' : ''}">${entitySummary.total > 0 ? `🎒 已拥有 ×${entitySummary.total}` : '未入库'}</span>`;

  const controlHtml = curQty > 0
    ? `
      <div class="qty-stepper" data-stop-card="1">
        <button type="button" class="qty-step-btn" data-inv-delta="-1" data-inv-kind="${kind}" data-inv-id="${escapeHtml(id)}" data-inv-variant="${escapeHtml(defaultVariant)}" aria-label="减少数量">−</button>
        <span class="qty-step-val">${curQty}</span>
        <button type="button" class="qty-step-btn" data-inv-delta="1" data-inv-kind="${kind}" data-inv-id="${escapeHtml(id)}" data-inv-variant="${escapeHtml(defaultVariant)}" aria-label="增加数量">+</button>
      </div>
    `
    : `
      <button type="button" class="qty-add-quick-btn" data-stop-card="1" data-inv-delta="1" data-inv-kind="${kind}" data-inv-id="${escapeHtml(id)}" data-inv-variant="${escapeHtml(defaultVariant)}">
        + 入库
      </button>
    `;

  return `
    <div class="card-inv-footer" data-stop-card="1">
      ${labelHtml}
      ${controlHtml}
    </div>
  `;
}

/**
 * 在容器上绑定快捷库存加减按钮事件
 */
function bindQuickStepperEvents(container, { rerenderModal = false, rerenderGrid = true } = {}) {
  if (!container) return;
  container.querySelectorAll('[data-stop-card]').forEach(el => {
    el.addEventListener('click', (e) => e.stopPropagation());
  });

  container.querySelectorAll('[data-inv-delta]').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const kind = btn.getAttribute('data-inv-kind');
      const id = btn.getAttribute('data-inv-id');
      const variant = btn.getAttribute('data-inv-variant') || '';
      const delta = Number(btn.getAttribute('data-inv-delta') || 0);
      if (!kind || !id || !delta) return;

      mutateInventory((snap) => adjustEntryQuantity(snap, {
        kind,
        id,
        variant,
        delta,
        deviceLabel: detectDeviceLabel()
      }), { rerenderModal, rerenderGrid });
    });
  });
}

/* ==========================================================================
   1. 遗物视图 (Relics View)
   ========================================================================== */
function renderRelicsView() {
  const priceType = state.currentPriceType;

  // 1. 过滤可获取模式 (包含 A3 unlisted 逻辑)
  let list = state.relics.filter(r => {
    if (state.currentMode === 'obtainable') {
      if (r.unlisted) {
        return state.includeUnlisted;
      }
      return !r.vaulted || state.liveVendorRelics.has(r.id);
    }
    return true;
  });

  // 2. 纪元过滤
  if (state.currentTier !== 'all') {
    list = list.filter(r => r.tier === state.currentTier);
  }

  // 2b. 只看已拥有过滤
  if (state.ownedOnly) {
    list = list.filter(r => getEntityOwnedSummary(state.inventorySnapshot, 'relic', r.id).total > 0);
  }

  // 2c. 当前视图内快速筛选
  if (state.inlineQuery.trim()) {
    list = list.filter(r => matchesInlineFilter([
      r.zhName,
      r.name,
      r.tier,
      ...r.rewards.flatMap(rw => [rw.zhName, rw.name])
    ]));
  }

  // 3. 计算期望白金
  list.forEach(r => {
    r._expValues = calculateAllRefinementValues(r.rewards, state.prices, { priceType });
  });

  // 4. 排序 (使用 Raw 未取整值)
  list.sort((a, b) => {
    if (state.currentRelicSort === 'name_asc') {
      return a.name.localeCompare(b.name, undefined, { numeric: true });
    }
    if (state.currentRelicSort === 'owned_desc') {
      const ownA = getEntityOwnedSummary(state.inventorySnapshot, 'relic', a.id).total;
      const ownB = getEntityOwnedSummary(state.inventorySnapshot, 'relic', b.id).total;
      if (ownB !== ownA) return ownB - ownA;
      return a.name.localeCompare(b.name, undefined, { numeric: true });
    }
    const valA = a._expValues;
    const valB = b._expValues;
    const key = state.currentRelicSort.replace('_desc', '');
    const aNum = valA[key]?.expectedValueRaw ?? valA[key]?.expectedValue ?? -1;
    const bNum = valB[key]?.expectedValueRaw ?? valB[key]?.expectedValue ?? -1;
    return bNum - aNum;
  });

  elements.filterResultCount.textContent = `显示 ${list.length} 个遗物`;

  if (list.length === 0) {
    elements.gridView.innerHTML = `
      <div class="empty-state">
        <h3>未找到符合条件的遗物</h3>
        <p>${state.ownedOnly ? '你的库存中暂未收录符合当前筛选条件的遗物，可关闭「只看已有」或前往库存页导入。' : '尝试清空筛选词、切换纪元或选择“全部（含已入库）”。'}</p>
      </div>
    `;
    return;
  }

  const buildRelicBadge = (r) => {
    const vendorInfo = state.liveVendorRelics.get(r.id);
    if (r.dataConflict) {
      return `<span class="badge badge-danger" title="${escapeHtml(r.dataConflictNote || '')}">资料冲突</span>`;
    } else if (r.unlisted) {
      return `<span class="badge badge-unlisted" title="${escapeHtml(r.statusReason || '')}">特殊来源</span>`;
    } else if (vendorInfo?.label) {
      return `<span class="badge badge-gold" title="${escapeHtml(vendorInfo.label)}${vendorInfo.costText ? `（${escapeHtml(vendorInfo.costText)}）` : ''}">${escapeHtml(vendorInfo.label)}</span>`;
    } else if (!r.vaulted) {
      const tip = r.conflict
        ? `已核验：以 DE 官方掉落表为准（当前可刷）；${r.conflictNote || 'WFCD 社区库更新滞后'}`
        : 'DE 官方当前掉落表可获取';
      return `<span class="badge badge-obtainable" title="${escapeHtml(tip)}">可获取</span>`;
    }
    const tip = r.conflict
      ? `已核验：以 DE 官方掉落表为准（当前星图已入库）；${r.conflictNote || 'WFCD 社区库更新滞后'}`
      : '当前星图掉落表已入库';
    return `<span class="badge badge-vaulted" title="${escapeHtml(tip)}">已入库</span>`;
  };

  if (state.viewLayout === 'list') {
    const headerRow = `
      <div class="market-row market-row-head market-cols-relic">
        <div>遗物</div>
        <div>状态</div>
        <div class="col-num">光辉期望</div>
        <div class="col-num">完整期望</div>
        <div>稀有奖励 (金)</div>
        <div class="col-right">库存</div>
      </div>
    `;
    const rowsHtml = list.map(r => {
      const badgeHtml = buildRelicBadge(r);
      const radData = r._expValues.radiant;
      const intData = r._expValues.intact;
      const expRadStr = radData?.unsupportedRefinement ? '不适用' : (radData?.expectedValue !== null ? `${radData.expectedValue}${PLAT_ICON_HTML}` : '—');
      const expIntStr = intData?.unsupportedRefinement ? '不适用' : (intData?.expectedValue !== null ? `${intData.expectedValue}${PLAT_ICON_HTML}` : '—');
      const rareReward = r.rewards.find(x => x.rarity === 'Rare');
      const owned = getEntityOwnedSummary(state.inventorySnapshot, 'relic', r.id);
      const curQty = getEntryQuantity(state.inventorySnapshot, 'relic', r.id, 'intact');
      const stepperHtml = curQty > 0
        ? `<div class="qty-stepper" data-stop-card="1"><button type="button" class="qty-step-btn" data-inv-delta="-1" data-inv-kind="relic" data-inv-id="${escapeHtml(r.id)}" data-inv-variant="intact">−</button><span class="qty-step-val">${owned.total}</span><button type="button" class="qty-step-btn" data-inv-delta="1" data-inv-kind="relic" data-inv-id="${escapeHtml(r.id)}" data-inv-variant="intact">+</button></div>`
        : `<button type="button" class="qty-add-quick-btn" data-stop-card="1" data-inv-delta="1" data-inv-kind="relic" data-inv-id="${escapeHtml(r.id)}" data-inv-variant="intact">${owned.total > 0 ? `×${owned.total} +` : '+ 入库'}</button>`;

      return `
        <div class="market-row market-cols-relic tier-${escapeHtml(r.tier)} ${owned.total > 0 ? 'is-owned' : ''}" data-relic-id="${r.id}">
          <div class="market-cell-title">
            <span class="relic-zh-name">${escapeHtml(r.zhName)}</span>
            <span class="relic-en-name">${escapeHtml(r.name)}</span>
          </div>
          <div>${badgeHtml}</div>
          <div class="col-num plat-strong">${expRadStr}</div>
          <div class="col-num plat-muted">${expIntStr}</div>
          <div class="market-cell-sub reward-preview-rare" title="${rareReward ? escapeHtml(rareReward.zhName) : ''}">
            ${rareReward ? `★ ${rareReward.quantity > 1 ? `×${rareReward.quantity} ` : ''}${escapeHtml(rareReward.zhName)}` : '—'}
          </div>
          <div class="col-right" data-stop-card="1">${stepperHtml}</div>
        </div>
      `;
    }).join('');
    elements.gridView.innerHTML = headerRow + rowsHtml;
  } else {
    const cardsHtml = list.map(r => {
      const badgeHtml = buildRelicBadge(r);
      const radData = r._expValues.radiant;
      const intData = r._expValues.intact;
      const expRadStr = radData?.unsupportedRefinement ? '不适用' : (radData?.expectedValue !== null ? `${radData.expectedValue}${PLAT_ICON_HTML}` : '—');
      const expIntStr = intData?.unsupportedRefinement ? '不适用' : (intData?.expectedValue !== null ? `${intData.expectedValue}${PLAT_ICON_HTML}` : '—');

      const rareReward = r.rewards.find(x => x.rarity === 'Rare');
      const uncRewards = r.rewards.filter(x => x.rarity === 'Uncommon');

      const owned = getEntityOwnedSummary(state.inventorySnapshot, 'relic', r.id);
      let ownedText = '未拥有';
      if (owned.total > 0) {
        const parts = RELIC_REFINEMENTS
          .filter(ref => owned.variants[ref] > 0)
          .map(ref => `${REFINEMENT_LABELS_ZH[ref][0]}${owned.variants[ref]}`);
        ownedText = `已拥有 ×${owned.total}${parts.length > 0 ? ` (${parts.join('·')})` : ''}`;
      }

      return `
        <div class="relic-card tier-${escapeHtml(r.tier)} ${owned.total > 0 ? 'is-owned' : ''}" data-relic-id="${r.id}">
          <div>
            <div class="card-header">
              <div class="card-title-with-art">
                ${getArtworkHtml(r.id)}
                <div class="relic-title-area">
                  <span class="relic-zh-name">${escapeHtml(r.zhName)}</span>
                  <span class="relic-en-name">${escapeHtml(r.name)}</span>
                </div>
              </div>
              <div>${badgeHtml}</div>
            </div>

            <div class="card-expected-value">
              <span class="plat-label">单开期望 (光辉 / 完整)</span>
              <span class="plat-badge">
                ${expRadStr} <span class="plat-divider">/ ${expIntStr}</span>
              </span>
            </div>

            <div class="rewards-preview">
              ${rareReward ? `
                <div class="reward-preview-item reward-preview-rare">
                  <span class="reward-name" title="${escapeHtml(rareReward.zhName)}">★ ${rareReward.quantity > 1 ? `<span class="quantity-tag">×${rareReward.quantity}</span>` : ''}${escapeHtml(rareReward.zhName)}</span>
                  <span class="chance-val">${rareReward.chances.radiant !== null ? `${rareReward.chances.radiant}%` : `${rareReward.chances.intact}%`}</span>
                </div>
              ` : ''}
              ${uncRewards.slice(0, 2).map(u => `
                <div class="reward-preview-item reward-preview-uncommon">
                  <span class="reward-name" title="${escapeHtml(u.zhName)}">◆ ${u.quantity > 1 ? `<span class="quantity-tag">×${u.quantity}</span>` : ''}${escapeHtml(u.zhName)}</span>
                  <span class="chance-val">${u.chances.radiant !== null ? `${u.chances.radiant}%` : `${u.chances.intact}%`}</span>
                </div>
              `).join('')}
            </div>
          </div>

          ${renderCardQuickStepperHtml({ kind: 'relic', id: r.id, defaultVariant: 'intact', summaryText: ownedText })}
        </div>
      `;
    }).join('');
    elements.gridView.innerHTML = cardsHtml;
  }

  elements.gridView.querySelectorAll('[data-relic-id]').forEach(card => {
    card.addEventListener('click', () => {
      openRelicModal(card.getAttribute('data-relic-id'));
    });
  });
  bindQuickStepperEvents(elements.gridView);
}

/* ==========================================================================
   2. 赋能视图 (Arcanes View)
   ========================================================================== */
function renderArcanesView() {
  if (!state.loadedSets.arcanes) {
    elements.filterResultCount.textContent = '正在加载赋能数据...';
    elements.gridView.innerHTML = `<div class="empty-state"><h3>正在按需加载赋能数据...</h3><p>首次切换赋能页自动拉取，之后将常驻内存。</p></div>`;
    ensureDatasetLoaded('arcanes').then(() => {
      if (state.activeView === 'arcanes') renderArcanesView();
    });
    return;
  }
  const priceType = state.currentPriceType;
  let list = [...state.arcanes];

  if (state.ownedOnly) {
    list = list.filter(a => getEntityOwnedSummary(state.inventorySnapshot, 'arcane', a.slug).total > 0);
  }

  if (state.inlineQuery.trim()) {
    list = list.filter(a => matchesInlineFilter([a.zhName, a.name, a.slug]));
  }

  // 排序
  list.sort((a, b) => {
    if (state.currentArcaneSort === 'owned_desc') {
      const ownA = getEntityOwnedSummary(state.inventorySnapshot, 'arcane', a.slug).total;
      const ownB = getEntityOwnedSummary(state.inventorySnapshot, 'arcane', b.slug).total;
      if (ownB !== ownA) return ownB - ownA;
    }
    const pMaxA = getItemPrice(a.slug, a.maxRank, state.prices, priceType) ?? -1;
    const pMaxB = getItemPrice(b.slug, b.maxRank, state.prices, priceType) ?? -1;
    const p0A = getItemPrice(a.slug, 0, state.prices, priceType) ?? -1;
    const p0B = getItemPrice(b.slug, 0, state.prices, priceType) ?? -1;

    if (state.currentArcaneSort === 'max_desc') return pMaxB - pMaxA;
    if (state.currentArcaneSort === 'r0_desc') return p0B - p0A;
    if (state.currentArcaneSort === 'sources_desc') return b.dropSources.length - a.dropSources.length;
    return a.name.localeCompare(b.name);
  });

  elements.filterResultCount.textContent = `共 ${list.length} 个赋能`;

  if (list.length === 0) {
    elements.gridView.innerHTML = `
      <div class="empty-state">
        <h3>未找到符合条件的赋能</h3>
        <p>${state.ownedOnly ? '关闭「只看已有」即可浏览全部赋能并点击「+ 入库」。' : '尝试清空当前筛选关键词。'}</p>
      </div>
    `;
    return;
  }

  if (state.viewLayout === 'list') {
    const headerRow = `
      <div class="market-row market-row-head market-cols-arcane">
        <div>赋能</div>
        <div class="col-num">0 级参考价</div>
        <div class="col-num">满级价</div>
        <div class="col-num">折合 0 级 (卖/买)</div>
        <div class="col-num">来源</div>
        <div class="col-right">库存</div>
      </div>
    `;
    const rowsHtml = list.map(arc => {
      const entry0 = getPriceEntry(arc.slug, 0, state.prices);
      const entryMax = getPriceEntry(arc.slug, arc.maxRank, state.prices);
      const price0 = getItemPrice(arc.slug, 0, state.prices, priceType);
      const priceMax = getItemPrice(arc.slug, arc.maxRank, state.prices, priceType);
      const N = arcaneCopiesForRank(arc.maxRank);
      const pMaxSell = getItemPrice(arc.slug, arc.maxRank, state.prices, 'sellMin');
      const pMaxBuy = getItemPrice(arc.slug, arc.maxRank, state.prices, 'buyMax');
      const perR0Sell = (N !== null && pMaxSell !== null) ? Number((pMaxSell / N).toFixed(2)) : null;
      const perR0Buy = (N !== null && pMaxBuy !== null) ? Number((pMaxBuy / N).toFixed(2)) : null;
      const owned = getEntityOwnedSummary(state.inventorySnapshot, 'arcane', arc.slug);
      const curQty = getEntryQuantity(state.inventorySnapshot, 'arcane', arc.slug, 'r0');
      const stepperHtml = curQty > 0
        ? `<div class="qty-stepper" data-stop-card="1"><button type="button" class="qty-step-btn" data-inv-delta="-1" data-inv-kind="arcane" data-inv-id="${escapeHtml(arc.slug)}" data-inv-variant="r0">−</button><span class="qty-step-val">${owned.total}</span><button type="button" class="qty-step-btn" data-inv-delta="1" data-inv-kind="arcane" data-inv-id="${escapeHtml(arc.slug)}" data-inv-variant="r0">+</button></div>`
        : `<button type="button" class="qty-add-quick-btn" data-stop-card="1" data-inv-delta="1" data-inv-kind="arcane" data-inv-id="${escapeHtml(arc.slug)}" data-inv-variant="r0">${owned.total > 0 ? `×${owned.total} +` : '+ 入库'}</button>`;

      return `
        <div class="market-row market-cols-arcane ${owned.total > 0 ? 'is-owned' : ''}" data-arcane-id="${arc.slug}">
          <div class="market-cell-title">
            <span class="relic-zh-name">${escapeHtml(arc.zhName)} <span class="rank-chip">R${arc.maxRank}</span></span>
            <span class="relic-en-name">${escapeHtml(arc.name)}</span>
          </div>
          <div class="col-num plat-strong">${formatPriceDisplay(price0, entry0, PLAT_ICON_HTML)}</div>
          <div class="col-num plat-gold">${formatPriceDisplay(priceMax, entryMax, PLAT_ICON_HTML)}</div>
          <div class="col-num plat-muted">${perR0Sell !== null ? `${perR0Sell}` : '—'} / ${perR0Buy !== null ? `${perR0Buy}` : '—'}${PLAT_ICON_HTML}</div>
          <div class="col-num source-count-cell">${arc.dropSources.length} 处</div>
          <div class="col-right" data-stop-card="1">${stepperHtml}</div>
        </div>
      `;
    }).join('');
    elements.gridView.innerHTML = headerRow + rowsHtml;
  } else {
    elements.gridView.innerHTML = list.map(arc => {
      const entry0 = getPriceEntry(arc.slug, 0, state.prices);
      const entryMax = getPriceEntry(arc.slug, arc.maxRank, state.prices);
      const price0 = getItemPrice(arc.slug, 0, state.prices, priceType);
      const priceMax = getItemPrice(arc.slug, arc.maxRank, state.prices, priceType);
      const N = arcaneCopiesForRank(arc.maxRank);
      const pMaxSell = getItemPrice(arc.slug, arc.maxRank, state.prices, 'sellMin');
      const pMaxBuy = getItemPrice(arc.slug, arc.maxRank, state.prices, 'buyMax');
      const perR0Sell = (N !== null && pMaxSell !== null) ? Number((pMaxSell / N).toFixed(2)) : null;
      const perR0Buy = (N !== null && pMaxBuy !== null) ? Number((pMaxBuy / N).toFixed(2)) : null;
      const owned = getEntityOwnedSummary(state.inventorySnapshot, 'arcane', arc.slug);

      return `
        <div class="relic-card ${owned.total > 0 ? 'is-owned' : ''}" data-arcane-id="${arc.slug}">
          <div>
            <div class="card-header">
              <div class="card-title-with-art">
                ${getArtworkHtml(arc.slug)}
                <div class="relic-title-area">
                  <span class="relic-zh-name">${escapeHtml(arc.zhName)}</span>
                  <span class="relic-en-name">${escapeHtml(arc.name)}</span>
                </div>
              </div>
              <span class="badge badge-gold">
                最高 R${arc.maxRank}
              </span>
            </div>

            <div class="card-expected-value card-price-stack">
              <div class="price-row-line">
                <span class="plat-label">0 级参考价</span>
                <span class="plat-badge">${formatPriceDisplay(price0, entry0, PLAT_ICON_HTML)}</span>
              </div>
              <div class="price-row-line">
                <span class="plat-label">满级 (R${arc.maxRank})</span>
                <span class="plat-badge plat-gold">${formatPriceDisplay(priceMax, entryMax, PLAT_ICON_HTML)}</span>
              </div>
              <div class="price-sub-note">
                折合 0 级 ≈ ${perR0Sell !== null ? `${perR0Sell}${PLAT_ICON_HTML}` : '—'} 卖 / ${perR0Buy !== null ? `${perR0Buy}${PLAT_ICON_HTML}` : '—'} 买
              </div>
            </div>

            <div class="card-meta-line">
              包含 <strong>${arc.dropSources.length}</strong> 处直接掉落来源
            </div>
          </div>

          ${renderCardQuickStepperHtml({ kind: 'arcane', id: arc.slug, defaultVariant: 'r0' })}
        </div>
      `;
    }).join('');
  }

  elements.gridView.querySelectorAll('[data-arcane-id]').forEach(card => {
    card.addEventListener('click', () => {
      openArcaneModal(card.getAttribute('data-arcane-id'));
    });
  });
  bindQuickStepperEvents(elements.gridView);
}

/* ==========================================================================
   3. 未开紫卡辅助渲染（已融合进 Mod · 紫卡视图）
   ========================================================================== */
function getShortRivenLabel(zhName = '') {
  return zhName
    .replace(/\s*[（(]尚未揭开[)）]\s*/g, '')
    .replace(/裂罅\s*Mod/i, '')
    .trim() || zhName;
}

function getFilteredSortedRivens() {
  const priceType = state.currentPriceType;
  let list = [...state.rivens];

  if (state.ownedOnly) {
    list = list.filter(r => getEntityOwnedSummary(state.inventorySnapshot, 'riven', r.slug).total > 0);
  }
  if (state.inlineQuery.trim()) {
    list = list.filter(r => matchesInlineFilter([r.zhName, r.name, r.slug, '紫卡', '裂罅', 'riven']));
  }

  list.sort((a, b) => {
    if (state.currentModSort === 'owned_desc') {
      const ownA = getEntityOwnedSummary(state.inventorySnapshot, 'riven', a.slug).total;
      const ownB = getEntityOwnedSummary(state.inventorySnapshot, 'riven', b.slug).total;
      if (ownB !== ownA) return ownB - ownA;
    }
    if (state.currentModSort === 'sources_desc') {
      return b.dropSources.length - a.dropSources.length;
    }
    if (state.currentModSort === 'name_asc') {
      return a.name.localeCompare(b.name);
    }
    const pA = getItemPrice(a.slug, null, state.prices, priceType) ?? -1;
    const pB = getItemPrice(b.slug, null, state.prices, priceType) ?? -1;
    return pB - pA;
  });
  return list;
}

function renderRivenMergedStrip() {
  if (!elements.rivenMergedStrip || !elements.rivenStripGrid) return;
  const list = getFilteredSortedRivens();

  if (list.length === 0) {
    elements.rivenMergedStrip.style.display = 'none';
    return;
  }

  elements.rivenMergedStrip.style.display = 'block';
  elements.rivenMergedStrip.classList.toggle('is-collapsed', state.rivenStripCollapsed);
  if (elements.rivenStripToggleBtn) {
    elements.rivenStripToggleBtn.textContent = state.rivenStripCollapsed ? '展开' : '收起';
  }
  if (elements.rivenStripSub) {
    elements.rivenStripSub.textContent = `${list.length} 种未开裂罅 · 点击查看掉落来源`;
  }

  const priceType = state.currentPriceType;
  elements.rivenStripGrid.innerHTML = list.map(riv => {
    const rivenEntry = getPriceEntry(riv.slug, null, state.prices);
    const price = rivenEntry ? rivenEntry[priceType] : null;
    const owned = getEntityOwnedSummary(state.inventorySnapshot, 'riven', riv.slug);
    const shortName = getShortRivenLabel(riv.zhName);
    return `
      <div class="riven-mini-card ${owned.total > 0 ? 'is-owned' : ''}" data-riven-id="${riv.slug}" title="${escapeHtml(riv.zhName)}">
        <div class="riven-mini-top">
          <span class="riven-mini-name">${escapeHtml(shortName)}</span>
          <span class="riven-mini-price">${formatPriceDisplay(price, rivenEntry, PLAT_ICON_HTML)}</span>
        </div>
        <div class="riven-mini-bottom">
          <span class="riven-mini-meta">${riv.dropSources.length} 处来源${owned.total > 0 ? ` · 持有 ×${owned.total}` : ''}</span>
          <button type="button" class="riven-mini-add" data-stop-card="1" data-inv-delta="1" data-inv-kind="riven" data-inv-id="${escapeHtml(riv.slug)}" data-inv-variant="" title="库存 +1">+</button>
        </div>
      </div>
    `;
  }).join('');

  elements.rivenStripGrid.querySelectorAll('[data-riven-id]').forEach(card => {
    card.addEventListener('click', () => {
      openRivenModal(card.getAttribute('data-riven-id'));
    });
  });
  bindQuickStepperEvents(elements.rivenStripGrid);
}

function renderRivensView() {
  const priceType = state.currentPriceType;
  const list = getFilteredSortedRivens();

  elements.filterResultCount.textContent = `共 ${list.length} 种未开紫卡`;

  if (list.length === 0) {
    elements.gridView.innerHTML = `
      <div class="empty-state">
        <h3>未找到符合条件的未开紫卡</h3>
        <p>${state.ownedOnly ? '关闭「只看已有」即可查看全部未开紫卡类型。' : '尝试清空当前筛选关键词。'}</p>
      </div>
    `;
    return;
  }

  if (state.viewLayout === 'list') {
    const headerRow = `
      <div class="market-row market-row-head market-cols-riven">
        <div>未开紫卡</div>
        <div class="col-num">市场参考价</div>
        <div>主要掉落来源</div>
        <div class="col-num">来源数</div>
        <div class="col-right">库存</div>
      </div>
    `;
    const rowsHtml = list.map(riv => {
      const rivenEntry = getPriceEntry(riv.slug, null, state.prices);
      const price = rivenEntry ? rivenEntry[priceType] : null;
      const topSource = riv.dropSources[0];
      const owned = getEntityOwnedSummary(state.inventorySnapshot, 'riven', riv.slug);
      const curQty = getEntryQuantity(state.inventorySnapshot, 'riven', riv.slug, '');
      const stepperHtml = curQty > 0
        ? `<div class="qty-stepper" data-stop-card="1"><button type="button" class="qty-step-btn" data-inv-delta="-1" data-inv-kind="riven" data-inv-id="${escapeHtml(riv.slug)}" data-inv-variant="">−</button><span class="qty-step-val">${curQty}</span><button type="button" class="qty-step-btn" data-inv-delta="1" data-inv-kind="riven" data-inv-id="${escapeHtml(riv.slug)}" data-inv-variant="">+</button></div>`
        : `<button type="button" class="qty-add-quick-btn" data-stop-card="1" data-inv-delta="1" data-inv-kind="riven" data-inv-id="${escapeHtml(riv.slug)}" data-inv-variant="">+ 入库</button>`;
      return `
        <div class="market-row market-cols-riven tier-riven ${owned.total > 0 ? 'is-owned' : ''}" data-riven-id="${riv.slug}">
          <div class="market-cell-title">
            <span class="relic-zh-name">${escapeHtml(riv.zhName)}</span>
            <span class="relic-en-name">${escapeHtml(riv.name)}</span>
          </div>
          <div class="col-num plat-strong">${formatPriceDisplay(price, rivenEntry, PLAT_ICON_HTML)}</div>
          <div class="market-cell-sub">${topSource ? `${escapeHtml(topSource.nameZh || topSource.nameEn)} (${topSource.chance}%)` : '—'}</div>
          <div class="col-num source-count-cell">${riv.dropSources.length} 处</div>
          <div class="col-right" data-stop-card="1">${stepperHtml}</div>
        </div>
      `;
    }).join('');
    elements.gridView.innerHTML = headerRow + rowsHtml;
  } else {
    elements.gridView.innerHTML = list.map(riv => {
      const rivenEntry = getPriceEntry(riv.slug, null, state.prices);
      const price = rivenEntry ? rivenEntry[priceType] : null;
      const topSources = riv.dropSources.slice(0, 3);
      const owned = getEntityOwnedSummary(state.inventorySnapshot, 'riven', riv.slug);

      return `
        <div class="relic-card tier-riven ${owned.total > 0 ? 'is-owned' : ''}" data-riven-id="${riv.slug}">
          <div>
            <div class="card-header">
              <div class="card-title-with-art">
                ${getArtworkHtml(riv.slug)}
                <div class="relic-title-area">
                  <span class="relic-zh-name">${escapeHtml(riv.zhName)}</span>
                  <span class="relic-en-name">${escapeHtml(riv.name)}</span>
                </div>
              </div>
              <span class="badge badge-unlisted">
                未开紫卡
              </span>
            </div>

            <div class="card-expected-value">
              <span class="plat-label">市场交易价</span>
              <span class="plat-badge">${formatPriceDisplay(price, rivenEntry, PLAT_ICON_HTML)}</span>
            </div>

            <div class="rewards-preview">
              ${topSources.map(s => `
                <div class="reward-preview-item">
                  <span class="reward-name" title="${escapeHtml(s.nameZh || s.nameEn)}">${escapeHtml(s.nameZh || s.nameEn)}</span>
                  <span class="chance-val">${s.chance}%</span>
                </div>
              `).join('')}
            </div>
          </div>

          ${renderCardQuickStepperHtml({ kind: 'riven', id: riv.slug, defaultVariant: '' })}
        </div>
      `;
    }).join('');
  }

  elements.gridView.querySelectorAll('[data-riven-id]').forEach(card => {
    card.addEventListener('click', () => {
      openRivenModal(card.getAttribute('data-riven-id'));
    });
  });
  bindQuickStepperEvents(elements.gridView);
}

/* ==========================================================================
   4. Mod 与未开紫卡融合视图 (Mods + Merged Rivens View)
   ========================================================================== */
function renderModsView() {
  // 若选择了「未开紫卡」子标签，直接展示全部未开紫卡明细
  if (state.currentModRarity === 'riven') {
    if (elements.rivenMergedStrip) elements.rivenMergedStrip.style.display = 'none';
    renderRivensView();
    return;
  }

  // 当选择「全部 (含紫卡)」时，在顶部融合展示紧凑的未开紫卡行情条
  if (state.currentModRarity === 'all') {
    renderRivenMergedStrip();
  } else if (elements.rivenMergedStrip) {
    elements.rivenMergedStrip.style.display = 'none';
  }

  if (!state.loadedSets.mods) {
    elements.filterResultCount.textContent = '正在加载 Mod 数据...';
    elements.gridView.innerHTML = `<div class="empty-state"><h3>正在按需加载掉落 Mod 数据...</h3><p>未开紫卡行情已就绪，Mod 全量数据加载完成后自动展示。</p></div>`;
    ensureDatasetLoaded('mods').then(() => {
      if (state.activeView === 'mods') renderModsView();
    });
    return;
  }

  const priceType = state.currentPriceType;
  let list = [...state.mods];

  // 稀有度过滤
  if (state.currentModRarity !== 'all') {
    const rLower = state.currentModRarity.toLowerCase();
    list = list.filter(m => m.tags?.some(t => t.toLowerCase() === rLower));
  }

  if (state.ownedOnly) {
    list = list.filter(m => getEntityOwnedSummary(state.inventorySnapshot, 'mod', m.slug).total > 0);
  }

  if (state.inlineQuery.trim()) {
    list = list.filter(m => matchesInlineFilter([m.zhName, m.name, m.slug]));
  }

  // 排序
  list.sort((a, b) => {
    if (state.currentModSort === 'owned_desc') {
      const ownA = getEntityOwnedSummary(state.inventorySnapshot, 'mod', a.slug).total;
      const ownB = getEntityOwnedSummary(state.inventorySnapshot, 'mod', b.slug).total;
      if (ownB !== ownA) return ownB - ownA;
    }
    const pMaxA = getItemPrice(a.slug, a.maxRank, state.prices, priceType) ?? -1;
    const pMaxB = getItemPrice(b.slug, b.maxRank, state.prices, priceType) ?? -1;
    const p0A = getItemPrice(a.slug, 0, state.prices, priceType) ?? -1;
    const p0B = getItemPrice(b.slug, 0, state.prices, priceType) ?? -1;

    if (state.currentModSort === 'max_desc') return pMaxB - pMaxA;
    if (state.currentModSort === 'r0_desc') return p0B - p0A;
    if (state.currentModSort === 'sources_desc') return b.dropSources.length - a.dropSources.length;
    return a.name.localeCompare(b.name);
  });

  const rivenMatchedCount = state.currentModRarity === 'all' ? getFilteredSortedRivens().length : 0;
  elements.filterResultCount.textContent = rivenMatchedCount > 0
    ? `共 ${list.length} 个 Mod + ${rivenMatchedCount} 种紫卡`
    : `共 ${list.length} 个掉落 Mod`;

  if (list.length === 0) {
    elements.gridView.innerHTML = `
      <div class="empty-state">
        <h3>未找到符合条件的 Mod</h3>
        <p>${state.ownedOnly ? '关闭「只看已有」即可浏览全部掉落 Mod。' : '尝试清空筛选词或切换稀有度标签。'}</p>
      </div>
    `;
    return;
  }

  const displayList = list.slice(0, state.modsDisplayLimit);

  if (state.viewLayout === 'list') {
    const headerRow = `
      <div class="market-row market-row-head market-cols-mod">
        <div>Mod</div>
        <div class="col-num">0 级参考价</div>
        <div class="col-num">满级价</div>
        <div class="col-num">掉落来源</div>
        <div class="col-right">库存</div>
      </div>
    `;
    const rowsHtml = displayList.map(m => {
      const entry0 = getPriceEntry(m.slug, 0, state.prices);
      const entryMax = getPriceEntry(m.slug, m.maxRank, state.prices);
      const p0 = getItemPrice(m.slug, 0, state.prices, priceType);
      const pMax = getItemPrice(m.slug, m.maxRank, state.prices, priceType);
      const owned = getEntityOwnedSummary(state.inventorySnapshot, 'mod', m.slug);
      const curQty = getEntryQuantity(state.inventorySnapshot, 'mod', m.slug, 'r0');
      const stepperHtml = curQty > 0
        ? `<div class="qty-stepper" data-stop-card="1"><button type="button" class="qty-step-btn" data-inv-delta="-1" data-inv-kind="mod" data-inv-id="${escapeHtml(m.slug)}" data-inv-variant="r0">−</button><span class="qty-step-val">${owned.total}</span><button type="button" class="qty-step-btn" data-inv-delta="1" data-inv-kind="mod" data-inv-id="${escapeHtml(m.slug)}" data-inv-variant="r0">+</button></div>`
        : `<button type="button" class="qty-add-quick-btn" data-stop-card="1" data-inv-delta="1" data-inv-kind="mod" data-inv-id="${escapeHtml(m.slug)}" data-inv-variant="r0">${owned.total > 0 ? `×${owned.total} +` : '+ 入库'}</button>`;
      return `
        <div class="market-row market-cols-mod ${owned.total > 0 ? 'is-owned' : ''}" data-mod-id="${m.slug}">
          <div class="market-cell-title">
            <span class="relic-zh-name">${escapeHtml(m.zhName)} <span class="rank-chip">R${m.maxRank}</span></span>
            <span class="relic-en-name">${escapeHtml(m.name)}</span>
          </div>
          <div class="col-num plat-strong">${formatPriceDisplay(p0, entry0, PLAT_ICON_HTML)}</div>
          <div class="col-num plat-gold">${formatPriceDisplay(pMax, entryMax, PLAT_ICON_HTML)}</div>
          <div class="col-num source-count-cell">${m.dropSources.length} 处</div>
          <div class="col-right" data-stop-card="1">${stepperHtml}</div>
        </div>
      `;
    }).join('');
    elements.gridView.innerHTML = headerRow + rowsHtml;
  } else {
    elements.gridView.innerHTML = displayList.map(m => {
      const entry0 = getPriceEntry(m.slug, 0, state.prices);
      const entryMax = getPriceEntry(m.slug, m.maxRank, state.prices);
      const p0 = getItemPrice(m.slug, 0, state.prices, priceType);
      const pMax = getItemPrice(m.slug, m.maxRank, state.prices, priceType);
      const owned = getEntityOwnedSummary(state.inventorySnapshot, 'mod', m.slug);

      return `
        <div class="relic-card ${owned.total > 0 ? 'is-owned' : ''}" data-mod-id="${m.slug}">
          <div>
            <div class="card-header">
              <div class="card-title-with-art">
                ${getArtworkHtml(m.slug)}
                <div class="relic-title-area">
                  <span class="relic-zh-name">${escapeHtml(m.zhName)}</span>
                  <span class="relic-en-name">${escapeHtml(m.name)}</span>
                </div>
              </div>
              <span class="badge badge-info">
                R${m.maxRank}
              </span>
            </div>

            <div class="card-expected-value card-price-stack">
              <div class="price-row-line">
                <span class="plat-label">0 级参考价</span>
                <span class="plat-badge">${formatPriceDisplay(p0, entry0, PLAT_ICON_HTML)}</span>
              </div>
              <div class="price-row-line">
                <span class="plat-label">满级 (R${m.maxRank})</span>
                <span class="plat-badge plat-gold">${formatPriceDisplay(pMax, entryMax, PLAT_ICON_HTML)}</span>
              </div>
            </div>

            <div class="card-meta-line">
              包含 <strong>${m.dropSources.length}</strong> 处掉落来源（敌人/任务）
            </div>
          </div>

          ${renderCardQuickStepperHtml({ kind: 'mod', id: m.slug, defaultVariant: 'r0' })}
        </div>
      `;
    }).join('');
  }

  if (elements.loadMoreContainer && elements.loadMoreBtn && list.length > displayList.length) {
    elements.loadMoreContainer.style.display = 'flex';
    elements.loadMoreBtn.textContent = `加载更多 Mod（已显示 ${displayList.length} / ${list.length}）`;
  }

  elements.gridView.querySelectorAll('[data-mod-id]').forEach(card => {
    card.addEventListener('click', () => {
      openModModal(card.getAttribute('data-mod-id'));
    });
  });
  bindQuickStepperEvents(elements.gridView);
}

/* ==========================================================================
   5. 刷取来源视图 (Drop Sources View)
   ========================================================================== */
function renderSourcesView() {
  if (!state.loadedSets.sources) {
    elements.filterResultCount.textContent = '正在加载刷取来源...';
    elements.gridView.innerHTML = `<div class="empty-state"><h3>正在按需加载刷取来源数据...</h3><p>首次切换刷取来源自动拉取，有效减少首页流量消耗。</p></div>`;
    ensureDatasetLoaded('sources').then(() => {
      if (state.activeView === 'sources') renderSourcesView();
    });
    return;
  }
  let list = filterSources(state.sources, {
    type: state.currentSourceType,
    category: state.currentSourceCat,
    pvpOnly: state.sourcePvpOnly,
    historicalOnly: state.sourceHistoricalOnly
  });

  if (state.inlineQuery.trim()) {
    list = list.filter(src => matchesInlineFilter([
      src.nameZh,
      src.nameEn,
      src.type,
      ...src.rewards.slice(0, 12).flatMap(r => [r.itemZh, r.itemName])
    ]));
  }

  // 更新 PvP 提示横幅
  if (elements.sourcePvpCallout && elements.sourcePvpCalloutText) {
    if (state.sourcePvpOnly) {
      elements.sourcePvpCalloutText.innerHTML = '⚔️ <strong>提示：</strong>当前仅显示 PvP（武形秘仪 / Conclave）来源，可再次点击「PvP」按钮返回常规掉落。';
      elements.sourcePvpCallout.classList.add('pvp-active-banner');
      elements.sourcePvpCallout.style.display = 'block';
    } else {
      elements.sourcePvpCalloutText.innerHTML = '💡 <strong>提示：</strong>当前页面不包含 PvP 来源，可点击「PvP」按钮查看。';
      elements.sourcePvpCallout.classList.remove('pvp-active-banner');
    }
  }

  // 更新历史活动提示横幅 (Decision 8)
  if (elements.sourceHistoricalCallout && elements.sourceHistoricalCalloutText) {
    if (state.sourceHistoricalOnly) {
      elements.sourceHistoricalCalloutText.innerHTML = '📜 <strong>历史活动；当前开放状态未确认</strong><br>官方公告信息：<a href="https://www.warframe.com/en/news/rappel-ten-zero" target="_blank" rel="noopener" style="color: var(--cyan-primary); text-decoration: underline;">Recall: Ten-Zero 官方公告</a>（原文：“The next phase of our 10-Year Anniversary begins July 19 with Recall: Ten-Zero!”、“leading up to TennoCon 2023 on August 26”、“only the third Mission in each weekly sequence will grant a new Reward”）。';
      elements.sourceHistoricalCallout.style.display = 'block';
      if (elements.historicalFilterBtn) elements.historicalFilterBtn.classList.add('active');
    } else {
      elements.sourceHistoricalCallout.style.display = 'none';
      if (elements.historicalFilterBtn) elements.historicalFilterBtn.classList.remove('active');
    }
  }

  list.forEach(src => {
    if (src.type === 'enemy') {
      src._expSell = calculateEnemyExpectedValue(src.enemyModDropChance, src.rewards, state.prices, { priceType: 'sellMin' });
      src._expBuy = calculateEnemyExpectedValue(src.enemyModDropChance, src.rewards, state.prices, { priceType: 'buyMax' });
    } else {
      src._expSell = calculateSourceExpectedValue(src.rewards, state.prices, { priceType: 'sellMin' });
      src._expBuy = calculateSourceExpectedValue(src.rewards, state.prices, { priceType: 'buyMax' });
    }
  });

  list.sort((a, b) => {
    if (a.contaminated && !b.contaminated) return 1;
    if (!a.contaminated && b.contaminated) return -1;

    const curA = state.currentPriceType === 'buyMax' ? a._expBuy : a._expSell;
    const curB = state.currentPriceType === 'buyMax' ? b._expBuy : b._expSell;
    const expA = curA?.expectedValueConfidentRaw ?? curA?.expectedValueRaw ?? -1;
    const expB = curB?.expectedValueConfidentRaw ?? curB?.expectedValueRaw ?? -1;
    if (state.currentSourceSort === 'exp_desc') {
      if (expB !== expA) return expB - expA;
      return b.rewards.length - a.rewards.length;
    } else if (state.currentSourceSort === 'items_desc') {
      return b.rewards.length - a.rewards.length;
    }
    return (a.nameZh || a.nameEn).localeCompare(b.nameZh || b.nameEn);
  });

  elements.filterResultCount.textContent = `共 ${list.length} 处掉落来源`;

  const displayList = list.slice(0, state.sourcesDisplayLimit);

  if (displayList.length === 0) {
    elements.gridView.innerHTML = `
      <div class="empty-state">
        <h3>未找到符合条件的刷取来源</h3>
        <p>尝试清空快速筛选词或切换分类 / 来源类型。</p>
      </div>
    `;
    return;
  }

  if (state.viewLayout === 'list') {
    const headerRow = `
      <div class="market-row market-row-head market-cols-source">
        <div>刷取来源</div>
        <div>类型</div>
        <div class="col-num">卖单期望</div>
        <div class="col-num">买单变现</div>
        <div>主要掉落</div>
      </div>
    `;
    const rowsHtml = displayList.map(src => {
      const typeLabel = formatSourceType(src.type, src.isPvp);
      const badgeClass = src.isPvp ? 'badge-pvp' : 'badge-obtainable';
      const sellExpStr = src._expSell.expectedValue !== null ? `${src._expSell.expectedValue}${PLAT_ICON_HTML}` : '—';
      const buyExpStr = src._expBuy.expectedValue !== null ? `${src._expBuy.expectedValue}${PLAT_ICON_HTML}` : '—';
      const topReward = src.rewards[0];
      return `
        <div class="market-row market-cols-source" data-source-id="${src.id}">
          <div class="market-cell-title">
            <span class="relic-zh-name">${escapeHtml(src.nameZh || src.nameEn)}</span>
            <span class="relic-en-name">${escapeHtml(src.nameEn)}</span>
            ${src.enemyLocationZh ? `<div class="source-location-line">📍 ${escapeHtml(src.enemyLocationZh)}</div>` : ''}
          </div>
          <div><span class="badge ${badgeClass}">${typeLabel}</span></div>
          <div class="col-num plat-strong">${sellExpStr}</div>
          <div class="col-num plat-muted">${buyExpStr}</div>
          <div class="market-cell-sub" title="${topReward ? escapeHtml(topReward.itemZh || topReward.itemName) : ''}">
            ${topReward ? `${escapeHtml(topReward.itemZh || topReward.itemName)} (${topReward.chance ?? '-'}%)` : '—'}
          </div>
        </div>
      `;
    }).join('');
    elements.gridView.innerHTML = headerRow + rowsHtml;
  } else {
    elements.gridView.innerHTML = displayList.map(src => {
      const isEnemy = src.type === 'enemy';
      const typeLabel = formatSourceType(src.type, src.isPvp);
      const badgeClass = src.isPvp ? 'badge-pvp' : 'badge-obtainable';

      const sellExpVal = src._expSell.expectedValue;
      const sellExpStr = sellExpVal !== null ? `${sellExpVal}${PLAT_ICON_HTML}` : '—';
      const sellConfVal = src._expSell.expectedValueConfident;
      const hasSellLowConf = src._expSell.lowConfidenceCount > 0;

      const buyExpVal = src._expBuy.expectedValue;
      const buyExpStr = buyExpVal !== null ? `${buyExpVal}${PLAT_ICON_HTML}` : '—';

      let subNote;
      if (isEnemy) {
        subNote = `Mod 掉率: ${src.enemyModDropChance}% · 每击杀期望`;
      } else if (src.type === 'bounty') {
        subNote = '单阶段单次发奖期望';
      } else if (src.rotation) {
        subNote = `单轮次单次发奖期望（抽一次 ${src.rotation} 轮奖励表）`;
      } else {
        subNote = '单次发奖期望';
      }

      let probBadge = '';
      if (src.contaminated) {
        probBadge = `<span class="badge badge-danger" style="font-size: 0.72rem;">数据污染（已退出收益排序）</span>`;
      } else if (src.roundingCompatible) {
        probBadge = `<span class="badge badge-info" style="font-size: 0.72rem;" title="${escapeHtml(src.roundingNote || '')}">概率和 ${src.probabilitySum}%（舍入兼容）</span>`;
      } else if (src.probabilityCheck === 'over' || src.probabilityCheck === 'under') {
        probBadge = `<span class="badge badge-danger" style="font-size: 0.72rem;">概率和 ${src.probabilitySum}%（待核对）</span>`;
      }

      let incompleteBadge = '';
      const curExp = state.currentPriceType === 'buyMax' ? src._expBuy : src._expSell;
      if (curExp?.incomplete) {
        incompleteBadge = `<span class="badge badge-conflict" style="font-size: 0.72rem;" title="存在缺价或低置信报价">不完整估值 · 已计价 ${curExp.pricedProbability}%</span>`;
      }

      let lowConfBadge = '';
      if (hasSellLowConf) {
        lowConfBadge = `<span class="badge badge-conflict" style="font-size: 0.72rem;" title="包含有效去重卖家不足 3 人的低置信挂单">低置信 · 含 ${src._expSell.lowConfidenceCount} 项</span>`;
      }

      return `
        <div class="relic-card" data-source-id="${src.id}">
          <div class="card-header">
            <div class="relic-title-area">
              <span class="relic-zh-name">${escapeHtml(src.nameZh || src.nameEn)}</span>
              <span class="relic-en-name">${escapeHtml(src.nameEn)}</span>
              ${src.enemyLocationZh ? `<div class="source-location-line">📍 ${escapeHtml(src.enemyLocationZh)}</div>` : ''}
            </div>
            <span class="badge ${badgeClass}">
              ${typeLabel}
            </span>
          </div>

          <div class="card-expected-value card-price-stack">
            <div class="price-sub-note" style="margin-top: 0; color: var(--text-muted);">${subNote}</div>
            <div class="price-row-line">
              <span class="plat-label">卖单参考收益</span>
              <span class="plat-badge">
                ${sellExpStr}
                ${hasSellLowConf && sellConfVal !== null ? `<span class="plat-divider" title="排除稀疏卖单后的高置信值">(高置信 ${sellConfVal}${PLAT_ICON_HTML})</span>` : ''}
              </span>
            </div>
            <div class="price-row-line">
              <span class="plat-label">买单即时变现</span>
              <span class="plat-badge plat-muted">${buyExpStr}</span>
            </div>
          </div>
          ${probBadge || incompleteBadge || lowConfBadge ? `<div class="card-badge-row">${probBadge}${incompleteBadge}${lowConfBadge}</div>` : ''}

          <div class="rewards-preview">
            ${src.rewards.slice(0, 3).map(r => `
              <div class="reward-preview-item">
                <span class="reward-name" title="${escapeHtml(r.itemZh || r.itemName)}">• ${escapeHtml(r.itemZh || r.itemName)}</span>
                <span class="chance-val">${r.chance !== null && r.chance !== undefined ? `${r.chance}%` : '-'}</span>
              </div>
            `).join('')}
          </div>
        </div>
      `;
    }).join('');
  }

  if (elements.loadMoreContainer && elements.loadMoreBtn && list.length > displayList.length) {
    elements.loadMoreContainer.style.display = 'flex';
    elements.loadMoreBtn.textContent = `加载更多来源（已显示 ${displayList.length} / ${list.length}）`;
  }

  elements.gridView.querySelectorAll('[data-source-id]').forEach(card => {
    card.addEventListener('click', () => {
      openSourceModal(card.getAttribute('data-source-id'));
    });
  });
}

/* ==========================================================================
   6. 统一库存、云同步与截图识别面板 (Inventory View)
   ========================================================================== */
function renderInventoryView() {
  if (!state.loadedSets.arcanes || !state.loadedSets.mods) {
    ensureAllCatalogsLoaded().then(() => {
      if (state.activeView === 'inventory') renderInventoryView();
    });
  }
  renderPrimePlanner();
  if (!state.catalogLookup) return;
  const valuation = calculateInventoryValuation(state.inventorySnapshot, state.catalogLookup, state.prices);

  // 1. 更新顶部 KPI
  if (elements.invKpiPieces) {
    elements.invKpiPieces.innerHTML = `${valuation.totalPieces} <small>件</small>`;
  }
  if (elements.invKpiBreakdown) {
    const c = valuation.categories;
    const parts = [
      c.relic.count > 0 ? `遗物 ${c.relic.count}` : null,
      c.item.count > 0 ? `Prime部件 ${c.item.count}` : null,
      c.arcane.count > 0 ? `赋能 ${c.arcane.count}` : null,
      c.riven.count > 0 ? `紫卡 ${c.riven.count}` : null,
      c.mod.count > 0 ? `Mod ${c.mod.count}` : null
    ].filter(Boolean);
    elements.invKpiBreakdown.textContent = parts.length > 0
      ? `共 ${valuation.distinctCount} 种条目 · ${parts.join(' · ')}`
      : '共 0 种条目 · 可在任意卡片点「+ 入库」或使用截图导入';
  }
  if (elements.invKpiSell) {
    elements.invKpiSell.innerHTML = `${valuation.totalSell.toFixed(2)}${PLAT_ICON_HTML}`;
  }
  if (elements.invKpiBuy) {
    elements.invKpiBuy.innerHTML = `${valuation.totalBuy.toFixed(2)}${PLAT_ICON_HTML}`;
  }
  if (elements.invKpiUnpriced) {
    elements.invKpiUnpriced.textContent = valuation.unpricedEntries > 0
      ? `含 ${valuation.unpricedEntries} 种暂无市场挂单的条目（未计入总价）`
      : '所有已入库可交易条目均已匹配最新市场价';
  }

  // 2. 筛选并排序库存列表
  let list = valuation.items;
  if (state.invCategory !== 'all') {
    list = list.filter(it => it.kind === state.invCategory);
  }
  if (state.invFilterQuery) {
    const q = state.invFilterQuery.trim().toLowerCase();
    list = list.filter(it =>
      it.zhName.toLowerCase().includes(q) ||
      it.enName.toLowerCase().includes(q) ||
      it.id.toLowerCase().includes(q) ||
      (it.variantLabel && it.variantLabel.toLowerCase().includes(q))
    );
  }

  const useBuy = state.currentPriceType === 'buyMax';
  list.sort((a, b) => {
    const subA = (useBuy ? a.subtotalBuy : a.subtotalSell) ?? -1;
    const subB = (useBuy ? b.subtotalBuy : b.subtotalSell) ?? -1;
    const unitA = (useBuy ? a.unitBuy : a.unitSell) ?? -1;
    const unitB = (useBuy ? b.unitBuy : b.unitSell) ?? -1;

    if (state.invSort === 'total_desc') return subB - subA || b.qty - a.qty;
    if (state.invSort === 'unit_desc') return unitB - unitA || b.qty - a.qty;
    if (state.invSort === 'qty_desc') return b.qty - a.qty || subB - subA;
    if (state.invSort === 'recent_desc') return (b.updatedAt || 0) - (a.updatedAt || 0);
    return a.zhName.localeCompare(b.zhName, 'zh-CN');
  });

  if (!elements.inventoryListContainer) return;

  if (list.length === 0) {
    elements.inventoryListContainer.innerHTML = `
      <div class="empty-state">
        <h3>${valuation.totalPieces === 0 ? '你的库存还是空的' : '没有符合筛选条件的库存藏品'}</h3>
        <p>${valuation.totalPieces === 0
          ? '可以在上方上传/粘贴游戏截图一键识别入库、输入已有恢复码找回跨设备库存，或在遗物/赋能/紫卡卡片上点击「+ 入库」。'
          : '请尝试切换分类标签或清空库存筛选词。'}</p>
      </div>
    `;
    return;
  }

  const kindTagMap = {
    relic: { text: '遗物', cls: 'tag-relic' },
    item: { text: 'Prime 部件', cls: 'tag-item' },
    arcane: { text: '赋能', cls: 'tag-arcane' },
    riven: { text: '未开紫卡', cls: 'tag-riven' },
    mod: { text: 'Mod', cls: 'tag-mod' }
  };

  elements.inventoryListContainer.innerHTML = list.map(item => {
    const kTag = kindTagMap[item.kind] || { text: item.kind, cls: 'tag-item' };
    const unitVal = useBuy ? item.unitBuy : item.unitSell;
    const subVal = useBuy ? item.subtotalBuy : item.subtotalSell;
    const unitDisplay = item.isExpectedVal
      ? (unitVal !== null ? `${unitVal}${PLAT_ICON_HTML} (单开期望)` : '—')
      : formatPriceDisplay(unitVal, item.priceEntry, PLAT_ICON_HTML);
    const subDisplay = subVal !== null ? `${subVal.toFixed(2)}${PLAT_ICON_HTML}` : '—';

    return `
      <div class="inv-item-card" data-entry-key="${escapeHtml(item.key)}">
        <div class="inv-item-top">
          <div style="min-width: 0;">
            <div class="inv-item-title" data-open-kind="${item.kind}" data-open-id="${escapeHtml(item.id)}">
              ${escapeHtml(item.zhName)}
            </div>
            <div class="inv-item-en">${escapeHtml(item.enName)}</div>
          </div>
          <div style="display: flex; gap: 0.35rem; align-items: center; flex-shrink: 0;">
            ${item.variantLabel ? `<span class="badge" style="background: rgba(255,255,255,0.06); color: var(--gold-light); border: 1px solid var(--border-subtle);">${escapeHtml(item.variantLabel)}</span>` : ''}
            <span class="candidate-tag ${kTag.cls}">${kTag.text}</span>
          </div>
        </div>

        <div class="inv-item-valuation">
          <div>
            <span style="color: var(--text-muted); font-size: 0.74rem;">单件: </span>
            <span style="color: var(--text-secondary); font-weight: 600;">${unitDisplay}</span>
          </div>
          <div>
            <span style="color: var(--text-muted); font-size: 0.74rem;">小计: </span>
            <strong style="color: var(--gold-light); font-size: 0.94rem;">${subDisplay}</strong>
          </div>
        </div>

        <div class="inv-item-bottom">
          <button type="button" class="btn-text-link" style="color: #fca5a5;" data-remove-kind="${item.kind}" data-remove-id="${escapeHtml(item.id)}" data-remove-variant="${escapeHtml(item.variant)}">
            移除
          </button>
          <div class="qty-stepper">
            <button type="button" class="qty-step-btn" data-inv-delta="-1" data-inv-kind="${item.kind}" data-inv-id="${escapeHtml(item.id)}" data-inv-variant="${escapeHtml(item.variant)}" aria-label="减少">−</button>
            <input
              type="number"
              min="0"
              max="999999"
              class="inv-qty-input"
              value="${item.qty}"
              data-set-kind="${item.kind}"
              data-set-id="${escapeHtml(item.id)}"
              data-set-variant="${escapeHtml(item.variant)}"
              aria-label="编辑数量"
            >
            <button type="button" class="qty-step-btn" data-inv-delta="1" data-inv-kind="${item.kind}" data-inv-id="${escapeHtml(item.id)}" data-inv-variant="${escapeHtml(item.variant)}" aria-label="增加">+</button>
          </div>
        </div>
      </div>
    `;
  }).join('');

  bindQuickStepperEvents(elements.inventoryListContainer, { rerenderGrid: true });

  // 点击标题打开对应详情弹窗
  elements.inventoryListContainer.querySelectorAll('[data-open-kind]').forEach(el => {
    el.addEventListener('click', () => {
      const k = el.getAttribute('data-open-kind');
      const id = el.getAttribute('data-open-id');
      if (k === 'relic') openRelicModal(id);
      else if (k === 'item') openItemModal(id);
      else if (k === 'arcane') openArcaneModal(id);
      else if (k === 'riven') openRivenModal(id);
      else if (k === 'mod') openModModal(id);
    });
  });

  // 直接输入数字设置数量
  elements.inventoryListContainer.querySelectorAll('.inv-qty-input').forEach(inp => {
    inp.addEventListener('change', (e) => {
      const kind = inp.getAttribute('data-set-kind');
      const id = inp.getAttribute('data-set-id');
      const variant = inp.getAttribute('data-set-variant') || '';
      const val = Math.max(0, Math.floor(Number(e.target.value) || 0));
      mutateInventory((snap) => setEntryQuantity(snap, {
        kind,
        id,
        variant,
        qty: val,
        deviceLabel: detectDeviceLabel()
      }));
    });
  });

  // 移除单条
  elements.inventoryListContainer.querySelectorAll('[data-remove-kind]').forEach(btn => {
    btn.addEventListener('click', () => {
      const kind = btn.getAttribute('data-remove-kind');
      const id = btn.getAttribute('data-remove-id');
      const variant = btn.getAttribute('data-remove-variant') || '';
      mutateInventory((snap) => setEntryQuantity(snap, {
        kind,
        id,
        variant,
        qty: 0,
        deviceLabel: detectDeviceLabel()
      }));
    });
  });
}

/**
 * 渲染截图/文本识别预览暂存表格
 */
function renderImportStagingTable() {
  if (!elements.importStagingBox || !elements.stagingTbody) return;
  const rows = state.stagedImports;
  const unmatched = state.stagedUnmatched;

  if (rows.length === 0 && unmatched.length === 0) {
    elements.importStagingBox.style.display = 'none';
    return;
  }

  elements.importStagingBox.style.display = 'flex';
  const totalPieces = rows.reduce((acc, r) => acc + (Number(r.qty) || 0), 0);
  elements.stagingSummaryTitle.textContent = `识别到 ${rows.length} 种物品（合计 ${totalPieces} 件）`;

  elements.stagingTbody.innerHTML = rows.map((row, idx) => {
    let variantCell = '<span style="color: var(--text-muted);">标准</span>';
    if (row.kind === 'relic') {
      variantCell = `
        <select class="select-control input-sm" data-stage-variant-idx="${idx}">
          ${RELIC_REFINEMENTS.map(ref => `<option value="${ref}" ${row.variant === ref ? 'selected' : ''}>${REFINEMENT_LABELS_ZH[ref]}</option>`).join('')}
        </select>
      `;
    } else if (row.kind === 'arcane' || row.kind === 'mod') {
      const maxR = row.maxRank || 5;
      variantCell = `
        <select class="select-control input-sm" data-stage-variant-idx="${idx}">
          <option value="r0" ${row.variant === 'r0' ? 'selected' : ''}>0 级 (R0)</option>
          <option value="r${maxR}" ${row.variant === `r${maxR}` ? 'selected' : ''}>满级 (R${maxR})</option>
        </select>
      `;
    }

    return `
      <tr>
        <td>
          <div style="font-weight: 600; color: var(--text-primary);">${escapeHtml(row.zhName)}</div>
          <div style="font-size: 0.72rem; color: var(--text-muted);">${escapeHtml(row.enName)}</div>
        </td>
        <td>${variantCell}</td>
        <td>
          <input type="number" min="1" max="99999" class="staging-qty-input" data-stage-qty-idx="${idx}" value="${row.qty}">
        </td>
        <td style="text-align: right;">
          <button type="button" class="btn-text-link" style="color: #fca5a5;" data-stage-del-idx="${idx}">✕</button>
        </td>
      </tr>
    `;
  }).join('');

  if (elements.stagingUnmatchedNote) {
    if (unmatched.length > 0) {
      elements.stagingUnmatchedNote.style.display = 'block';
      elements.stagingUnmatchedNote.textContent = `已自动过滤 ${unmatched.length} 行非物品文本/未匹配行：${unmatched.slice(0, 4).join(' · ')}${unmatched.length > 4 ? ' ...' : ''}`;
    } else {
      elements.stagingUnmatchedNote.style.display = 'none';
    }
  }

  elements.stagingTbody.querySelectorAll('[data-stage-variant-idx]').forEach(sel => {
    sel.addEventListener('change', (e) => {
      const i = Number(sel.getAttribute('data-stage-variant-idx'));
      if (state.stagedImports[i]) state.stagedImports[i].variant = e.target.value;
    });
  });

  elements.stagingTbody.querySelectorAll('[data-stage-qty-idx]').forEach(inp => {
    inp.addEventListener('change', (e) => {
      const i = Number(inp.getAttribute('data-stage-qty-idx'));
      if (state.stagedImports[i]) {
        state.stagedImports[i].qty = Math.max(1, Math.min(99999, Math.floor(Number(e.target.value) || 1)));
        renderImportStagingTable();
      }
    });
  });

  elements.stagingTbody.querySelectorAll('[data-stage-del-idx]').forEach(btn => {
    btn.addEventListener('click', () => {
      const i = Number(btn.getAttribute('data-stage-del-idx'));
      state.stagedImports.splice(i, 1);
      renderImportStagingTable();
    });
  });
}

async function handleScreenshotFiles(files) {
  const imageFiles = Array.from(files || []).filter(f => f.type && f.type.startsWith('image/'));
  if (imageFiles.length === 0) return;

  if (state.activeView !== 'inventory') {
    switchView('inventory');
  }

  if (elements.ocrProgressBox) {
    elements.ocrProgressBox.style.display = 'block';
    elements.ocrProgressFill.style.width = '8%';
    elements.ocrProgressText.textContent = '正在准备截图识别...';
  }

  try {
    const recognizedText = await recognizeInventoryScreenshots(imageFiles, {
      onProgress: ({ progress, message }) => {
        if (elements.ocrProgressBox) {
          elements.ocrProgressFill.style.width = `${Math.max(8, Math.round(progress * 100))}%`;
          elements.ocrProgressText.textContent = message;
        }
      }
    });

    if (elements.textareaImportRaw) {
      elements.textareaImportRaw.value = recognizedText.trim();
    }

    const parsed = parseInventoryText(recognizedText, state.importMatcher);
    state.stagedImports = parsed.matched;
    state.stagedUnmatched = parsed.unmatched;
    renderImportStagingTable();

    if (parsed.matched.length > 0) {
      showToast(`📸 已从截图识别出 ${parsed.matched.length} 种物品，请确认数量后导入`, 'gold', 3500);
    } else {
      showToast('未能从截图中自动匹配到已知物品，可在文本框微调后重试', 'error', 3800);
      const details = document.getElementById('text-import-details');
      if (details) details.open = true;
    }
  } catch (err) {
    showToast(err.message || '截图识别失败', 'error', 4200);
  } finally {
    setTimeout(() => {
      if (elements.ocrProgressBox) elements.ocrProgressBox.style.display = 'none';
    }, 600);
  }
}

/* ==========================================================================
   Modals (遗物/物品/赋能/紫卡/Mod/来源 弹窗详情)
   ========================================================================== */

function cleanGameText(raw = '') {
  return String(raw || '')
    .replace(/<DT_[A-Z0-9_]+>/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

function getArtworkUrls(entry, { large = false, preferCdnArt = false } = {}) {
  if (!entry || typeof entry !== 'object') return [];
  const file = large ? (entry.icon || entry.thumb) : (entry.thumb || entry.icon);
  const marketUrl = file ? `https://warframe.market/static/assets/${file}` : '';
  const cdnUrl = entry.art ? `https://cdn.warframestat.us/img/${encodeURIComponent(entry.art)}` : '';
  const raw = (preferCdnArt ? [cdnUrl, marketUrl] : [marketUrl, cdnUrl]).filter(Boolean);
  if (!raw.length) return [];
  if (isEdgeProxyHost()) {
    const proxiedPrimary = `./api/img?u=${encodeURIComponent(raw[0])}`;
    const proxiedSecondary = raw[1] ? `./api/img?u=${encodeURIComponent(raw[1])}` : raw[0];
    return [proxiedPrimary, proxiedSecondary];
  }
  return raw;
}

function getArtworkHtml(key, { large = false, extraClass = '', preferCdnArt = false } = {}) {
  const entry = state.details?.[key];
  const urls = getArtworkUrls(entry, { large, preferCdnArt });
  if (!urls.length) return '';
  return `<img class="game-art ${large ? 'game-large' : ''} ${extraClass}" loading="lazy" decoding="async" alt="" src="${escapeHtml(urls[0])}" data-backup="${escapeHtml(urls[1] || '')}">`;
}

function getEquipmentArtworkHtml(set) {
  if (!set || !state.details) return '';
  const candidates = [
    `${set.id}_blueprint`,
    ...(set.parts || []).map(p => p.marketSlug || p.itemKey)
  ];
  for (const key of candidates) {
    const entry = state.details[key];
    if (entry && (entry.art || entry.icon || entry.thumb)) {
      return getArtworkHtml(key, { large: false, extraClass: 'equipment-art', preferCdnArt: true });
    }
  }
  return '';
}

function renderGameInfoHtml(key) {
  const entry = state.details?.[key];
  if (!entry) return '';
  const levels = Array.isArray(entry.levels) ? entry.levels : [];
  const mainText = cleanGameText(levels.length ? levels[levels.length - 1] : (entry.description || ''));
  const artHtml = getArtworkHtml(key, { large: true, preferCdnArt: Boolean(entry.art) });
  if (!mainText && !artHtml) return '';

  const heading = [entry.compat, levels.length ? `满级效果 (Rank ${levels.length - 1})` : '游戏内说明'].filter(Boolean).join(' · ');
  const levelsHtml = levels.length > 1
    ? `
      <details class="game-levels-details">
        <summary>查看各等级属性 (${levels.length} 档)</summary>
        <div class="game-levels-list">
          ${levels.map((eff, idx) => `<p><strong>${idx} 级：</strong>${escapeHtml(cleanGameText(eff))}</p>`).join('')}
        </div>
      </details>
    `
    : '';

  return `
    <section class="game-info">
      ${artHtml}
      <div class="game-info-body">
        <strong>${escapeHtml(heading)}</strong>
        ${mainText ? `<p>${escapeHtml(mainText)}</p>` : ''}
        ${levelsHtml}
      </div>
    </section>
  `;
}

/**
 * 弹窗头部快捷操作栏：直达 Warframe.Market 挂单 + 一键复制中/英文名
 */
function renderModalActionRow({ slug = '', nameEn = '', nameZh = '' } = {}) {
  const safeSlug = String(slug || '').trim();
  const wfmUrl = safeSlug ? `https://warframe.market/zh-hans/items/${encodeURIComponent(safeSlug)}` : '';
  return `
    <div class="modal-quick-actions">
      ${wfmUrl ? `<a class="modal-action-btn modal-action-wfm" href="${wfmUrl}" target="_blank" rel="noopener noreferrer">去 WFM 看挂单 ↗</a>` : ''}
      ${nameEn ? `<button type="button" class="modal-action-btn" data-copy-text="${escapeHtml(nameEn)}" data-copy-label="英文名">复制英文名</button>` : ''}
      ${nameZh ? `<button type="button" class="modal-action-btn" data-copy-text="${escapeHtml(nameZh)}" data-copy-label="中文名">复制中文名</button>` : ''}
    </div>
  `;
}

function bindModalActionButtons(container) {
  if (!container) return;
  container.querySelectorAll('[data-copy-text]').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const text = btn.getAttribute('data-copy-text') || '';
      const label = btn.getAttribute('data-copy-label') || '文本';
      if (text) copyToClipboard(text, `已复制${label}：${text}`);
    });
  });
}

function relicNameToWfmSlug(relicName = '') {
  const clean = String(relicName).trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
  if (!clean) return '';
  return clean.endsWith('_relic') ? clean : `${clean}_relic`;
}

/**
 * 打开遗物弹窗
 */
export function openRelicModal(relicId) {
  const relic = state.relics.find(r => r.id === relicId);
  if (!relic) return;

  window.location.hash = `relic=${relic.id}`;
  state.activeModal = { type: 'relic', id: relic.id };

  const priceType = state.currentPriceType;
  const expValues = calculateAllRefinementValues(relic.rewards, state.prices, { priceType });

  let badgeHtml = '';
  const vendorInfo = state.liveVendorRelics.get(relic.id);
  const vendorTag = vendorInfo?.label || '';
  if (relic.dataConflict) {
    badgeHtml = `<span class="badge" style="background: rgba(239, 68, 68, 0.15); color: #f87171; border: 1px solid rgba(239, 68, 68, 0.3);" title="${escapeHtml(relic.dataConflictNote || '')}">⚠️ 资料冲突</span>`;
  } else if (relic.unlisted) {
    badgeHtml = `<span class="badge badge-unlisted" title="${escapeHtml(relic.statusReason || '')}">特殊来源 (永不入库)</span>`;
  } else if (vendorTag) {
    badgeHtml = `<span class="badge badge-gold">${escapeHtml(vendorTag)}${vendorInfo.costText ? ` · ${escapeHtml(vendorInfo.costText)}` : ''}</span>`;
  } else if (!relic.vaulted) {
    badgeHtml = `<span class="badge badge-obtainable">可获取</span>`;
  } else {
    badgeHtml = `<span class="badge badge-vaulted">已入库</span>`;
  }

  elements.modalHeaderContent.innerHTML = `
    <div style="display: flex; align-items: center; gap: 0.75rem; flex-wrap: wrap;">
      <h2 style="font-size: 1.4rem; color: var(--gold-light);">${escapeHtml(relic.zhName)}</h2>
      <span style="color: var(--text-muted); font-size: 1rem;">(${escapeHtml(relic.name)})</span>
      ${badgeHtml}
    </div>
    <div style="font-size: 0.8rem; color: var(--text-secondary); margin-top: 0.25rem;">
      纪元: <strong>${relic.tierZh} (${relic.tier})</strong> · 中文来源: ${relic.zhSource}
    </div>
    ${renderModalActionRow({ slug: relicNameToWfmSlug(relic.name), nameEn: relic.name, nameZh: relic.zhName })}
  `;
  bindModalActionButtons(elements.modalHeaderContent);

  // 四档精炼快捷库存条
  const relicInvBarHtml = `
    <div class="modal-inv-bar">
      <span class="modal-inv-bar-label">🎒 我的遗物库存（实时云同步）：</span>
      <div class="modal-inv-variants">
        ${RELIC_REFINEMENTS.map(ref => {
          const q = getEntryQuantity(state.inventorySnapshot, 'relic', relic.id, ref);
          return `
            <div class="modal-variant-chip">
              <span>${REFINEMENT_LABELS_ZH[ref]}</span>
              <div class="qty-stepper">
                <button type="button" class="qty-step-btn" data-inv-delta="-1" data-inv-kind="relic" data-inv-id="${escapeHtml(relic.id)}" data-inv-variant="${ref}">−</button>
                <span class="qty-step-val">${q}</span>
                <button type="button" class="qty-step-btn" data-inv-delta="1" data-inv-kind="relic" data-inv-id="${escapeHtml(relic.id)}" data-inv-variant="${ref}">+</button>
              </div>
            </div>
          `;
        }).join('')}
      </div>
    </div>
  `;

  let alertBanner = '';
  if (relic.id === 'requiem_eterna' || relic.chanceOverride) {
    const override = relic.chanceOverride || {};
    alertBanner = `
      <div style="background: rgba(239, 68, 68, 0.15); border: 1px solid rgba(239, 68, 68, 0.4); border-radius: 6px; padding: 0.75rem 1rem; margin-bottom: 1rem; font-size: 0.85rem; color: #f87171;">
        <div style="margin-bottom: 0.35rem;"><strong>官方原文：</strong>"${escapeHtml(override.quote || "This Relic’s droptable only contains the 8 Requiem Mods (with equal chance for all), and cannot be refined with Void Traces.")}"（出处：<a href="${override.url || 'https://www.warframe.com/en/patch-notes/pc/42-0-0'}" target="_blank" style="color: var(--cyan-primary);">DE Update 42 更新说明</a>）</div>
        <div><strong>本站推导：</strong>${escapeHtml(override.derivation || '仅 8 项且等概率 ⇒ 每项 1/8 = 12.5%（推导，原文未直接写 12.5%）')}（DE 官方掉落表仍列 8 项各 9.50% 合计 76%，本站有效期望按 12.5% 计算）</div>
      </div>
    `;
  } else if (relic.dataConflict) {
    alertBanner = `
      <div style="background: rgba(239, 68, 68, 0.15); border: 1px solid rgba(239, 68, 68, 0.4); border-radius: 6px; padding: 0.75rem 1rem; margin-bottom: 1rem; font-size: 0.85rem; color: #f87171;">
        <strong>资料冲突：</strong>${escapeHtml(relic.dataConflictNote || 'DE 掉落表与更新说明冲突')}。<br>
        <span style="font-size: 0.8rem; color: var(--text-muted);">参考来源：<a href="https://www.warframe.com/droptables" target="_blank" style="color: var(--cyan-primary);">DE 官方掉落表</a>、<a href="https://www.warframe.com/en/patch-notes/pc/42-0-0" target="_blank" style="color: var(--cyan-primary);">DE Update 42 更新说明</a>。</span>
      </div>
    `;
  } else if (relic.unlisted) {
    alertBanner = `
      <div style="background: rgba(168, 85, 247, 0.15); border: 1px solid rgba(168, 85, 247, 0.4); border-radius: 6px; padding: 0.75rem 1rem; margin-bottom: 1rem; font-size: 0.85rem; color: #d8b4fe;">
        <strong>机制说明：</strong>${relic.statusReason}。来源认定：${relic.statusSource}。
      </div>
    `;
  } else if (vendorInfo?.label) {
    alertBanner = `
      <div style="background: rgba(212, 175, 55, 0.12); border: 1px solid rgba(212, 175, 55, 0.38); border-radius: 6px; padding: 0.7rem 0.95rem; margin-bottom: 1rem; font-size: 0.84rem; color: var(--gold-light);">
        <strong>✨ ${escapeHtml(vendorInfo.label)}：</strong>该遗物虽已退出普通星图掉落，但目前可直接在<strong>${vendorInfo.source === 'varzia' ? '玛鲁的市集 · 瓦奇娅（Prime 重生）' : '虚空商人（奸商）'}</strong>限时兑换${vendorInfo.costText ? `（${escapeHtml(vendorInfo.costText)}）` : ''}！
      </div>
    `;
  } else if (relic.conflict) {
    const verdict = !relic.vaulted ? '可获取（星图正常掉落）' : '已入库（星图已停止掉落）';
    alertBanner = `
      <div style="background: rgba(56, 189, 248, 0.1); border: 1px solid rgba(56, 189, 248, 0.3); border-radius: 6px; padding: 0.7rem 0.95rem; margin-bottom: 1rem; font-size: 0.83rem; color: #bae6fd;">
        <strong>数据源核验（以 DE 官方为准 · 当前判定：${escapeHtml(verdict)}）：</strong>${escapeHtml(relic.conflictNote || '')}。社区库 WFCD 在版本更迭或入库轮换后常有滞后，本站始终以 <a href="https://www.warframe.com/droptables" target="_blank" rel="noopener" style="color: var(--teal-light); text-decoration: underline;">DE 官方掉落表</a> 与瓦奇娅/奸商实时货单为准。
      </div>
    `;
  }

  const rowsHtml = relic.rewards.map(rew => {
    const slug = rew.marketSlug;
    const itemKey = slug && state.items[slug] ? slug : null;
    const isUntrad = isUntradeableItem(rew);
    const priceEntry = slug ? getPriceEntry(slug, null, state.prices) : null;
    let priceCellHtml;
    if (isUntrad) {
      priceCellHtml = `<span style="color: var(--text-muted);">不可交易 (0${PLAT_ICON_HTML})</span>`;
    } else if (priceEntry?.crossedMarket) {
      priceCellHtml = formatPriceDisplay(null, priceEntry, PLAT_ICON_HTML);
    } else {
      const sellPrice = priceEntry?.sellMin !== null && priceEntry?.sellMin !== undefined ? `${priceEntry.sellMin}${PLAT_ICON_HTML}` : '<span style="color: var(--text-muted); font-size: 0.85em;">暂无挂单</span>';
      const buyPrice = priceEntry?.buyMax !== null && priceEntry?.buyMax !== undefined ? `${priceEntry.buyMax}${PLAT_ICON_HTML}` : '<span style="color: var(--text-muted); font-size: 0.85em;">暂无挂单</span>';
      priceCellHtml = `${sellPrice} / <span style="font-size: 0.85rem; color: var(--text-muted);">${buyPrice}</span>`;
    }

    const partQty = itemKey ? getEntryQuantity(state.inventorySnapshot, 'item', itemKey, '') : 0;
    const partStepperHtml = itemKey && !isUntrad
      ? `
        <div class="qty-stepper">
          <button type="button" class="qty-step-btn" data-inv-delta="-1" data-inv-kind="item" data-inv-id="${escapeHtml(itemKey)}" data-inv-variant="">−</button>
          <span class="qty-step-val">${partQty}</span>
          <button type="button" class="qty-step-btn" data-inv-delta="1" data-inv-kind="item" data-inv-id="${escapeHtml(itemKey)}" data-inv-variant="">+</button>
        </div>
      `
      : '<span style="color: var(--text-muted); font-size: 0.75rem;">—</span>';

    return `
      <tr>
        <td>
          <span class="rarity-pill rarity-${rew.rarity}">
            ${rew.rarity === 'Rare' ? '稀有 (金)' : (rew.rarity === 'Uncommon' ? '罕见 (银)' : '常见 (铜)')}
          </span>
        </td>
        <td>
          <div class="item-link" data-item-slug="${slug || rew.name}">
            ${rew.quantity > 1 ? `<span class="quantity-tag">×${rew.quantity}</span>` : ''}${escapeHtml(rew.zhName)}
          </div>
          <div style="font-size: 0.75rem; color: var(--text-muted);">
            ${escapeHtml(rew.name)} · 来源: ${rew.zhSource}
          </div>
        </td>
        <td style="color: var(--plat-color); font-weight: 600;">
          ${priceCellHtml}
        </td>
        <td>${rew.chances.intact !== null ? `${rew.chances.intact}%` : '不适用'}</td>
        <td>${rew.chances.exceptional !== null ? `${rew.chances.exceptional}%` : '不适用'}</td>
        <td>${rew.chances.flawless !== null ? `${rew.chances.flawless}%` : '不适用'}</td>
        <td style="font-weight: 600; color: var(--cyan-primary);">${rew.chances.radiant !== null ? `${rew.chances.radiant}%` : '不适用'}</td>
        <td>${partStepperHtml}</td>
      </tr>
    `;
  }).join('');

  const formatExp = (expObj) => {
    if (!expObj) return '—';
    if (expObj.unsupportedRefinement) return '不适用';
    return expObj.expectedValue !== null ? `${expObj.expectedValue}${PLAT_ICON_HTML}` : '—';
  };
  const missingIntact = expValues.intact.missingCount;
  const missingWarning = expValues.intact.incomplete
    ? `<div class="dashboard-note warning-text">⚠️ 「不完整估值」遗物中有 ${missingIntact} 个可交易奖励暂无市场挂单，已计价概率合计 ${expValues.intact.pricedProbability}%。</div>`
    : '';

  elements.modalBodyContent.innerHTML = `
    ${renderGameInfoHtml(relic.id)}
    ${relicInvBarHtml}
    ${alertBanner}

    <div style="overflow-x: auto;">
      <table class="rewards-table">
        <thead>
          <tr>
            <th>稀有度</th>
            <th>奖励物品 (点击查看反查)</th>
            <th>单价 (最低卖 / 最高买)</th>
            <th>完整</th>
            <th>优良</th>
            <th>无暇</th>
            <th>光辉</th>
            <th>部件库存</th>
          </tr>
        </thead>
        <tbody>
          ${rowsHtml}
        </tbody>
      </table>
    </div>

    <div class="expected-dashboard">
      <div class="dashboard-header">
        <span class="dashboard-title">四个精炼等级单人单次开启期望 (Σ 掉率 × 价格)</span>
        <span style="font-size: 0.85rem; color: var(--text-secondary);">
          当前基准：<strong style="color: var(--cyan-primary);">${priceType === 'sellMin' ? '最低卖价' : '最高收购价'}</strong>
        </span>
      </div>

      <div class="dashboard-grid">
        <div class="expected-card">
          <div class="expected-level">完整 (Intact)</div>
          <div class="expected-value-num">${formatExp(expValues.intact)}</div>
        </div>
        <div class="expected-card">
          <div class="expected-level">优良 (Exceptional)</div>
          <div class="expected-value-num">${formatExp(expValues.exceptional)}</div>
        </div>
        <div class="expected-card">
          <div class="expected-level">无暇 (Flawless)</div>
          <div class="expected-value-num">${formatExp(expValues.flawless)}</div>
        </div>
        <div class="expected-card highlight">
          <div class="expected-level">光辉 (Radiant) ★</div>
          <div class="expected-value-num">${formatExp(expValues.radiant)}</div>
        </div>
      </div>

      ${missingWarning}
      <div class="dashboard-note">
        💡 价格取 warframe.market /v2/orders/item/{slug}/top 返回订单中的最低卖价/最高收购价，仅代表抓取时刻；遗物期望值不含 Forma 等不可交易物。
      </div>
    </div>
  `;

  elements.modalBodyContent.querySelectorAll('.item-link').forEach(link => {
    link.addEventListener('click', () => {
      openItemModal(link.getAttribute('data-item-slug'));
    });
  });

  bindQuickStepperEvents(elements.modalBodyContent, { rerenderModal: true, rerenderGrid: true });
  activateDetailModal();
}

/**
 * 打开物品弹窗
 */
export function openItemModal(itemKey) {
  const item = state.items[itemKey];
  if (!item) return;

  window.location.hash = `item=${encodeURIComponent(itemKey)}`;
  state.activeModal = { type: 'item', id: itemKey };

  const priceEntry = item.marketSlug ? getPriceEntry(item.marketSlug, null, state.prices) : null;
  const sellMin = formatPriceDisplay(priceEntry?.sellMin, priceEntry, PLAT_ICON_HTML);
  const buyMax = formatPriceDisplay(priceEntry?.buyMax, priceEntry, PLAT_ICON_HTML);
  const ownedQty = getEntryQuantity(state.inventorySnapshot, 'item', itemKey, '');

  elements.modalHeaderContent.innerHTML = `
    <div style="display: flex; align-items: center; gap: 0.75rem; flex-wrap: wrap;">
      <h2 style="font-size: 1.4rem; color: var(--gold-light);">${escapeHtml(item.zhName)}</h2>
      <span style="color: var(--text-muted); font-size: 1rem;">(${escapeHtml(item.name)})</span>
    </div>
    <div style="font-size: 0.8rem; color: var(--text-secondary); margin-top: 0.25rem;">
      中文译名来源: ${item.zhSource} ${item.marketSlug ? `· Market Slug: <code>${item.marketSlug}</code>` : ''}
    </div>
    ${renderModalActionRow({ slug: item.marketSlug || '', nameEn: item.name, nameZh: item.zhName })}
  `;
  bindModalActionButtons(elements.modalHeaderContent);

  const sortedRelics = sortItemRelics(item.relics || [], {
    inventorySnapshot: state.inventorySnapshot,
    liveVendorRelics: state.liveVendorRelics,
    sortMode: state.itemModalRelicSort || 'recommended'
  });

  const relicRows = sortedRelics.map(r => {
    const ownedRelic = getEntityOwnedSummary(state.inventorySnapshot, 'relic', r.relicId);
    const vendorInfo = state.liveVendorRelics.get(r.relicId);
    const statusCls = vendorInfo?.label ? 'badge-gold' : (r.unlisted ? 'badge-unlisted' : (!r.vaulted ? 'badge-obtainable' : 'badge-vaulted'));
    const statusTxt = vendorInfo?.label ? `${vendorInfo.label}${vendorInfo.costText ? ` (${vendorInfo.costText})` : ''}` : (r.unlisted ? '特殊来源' : (!r.vaulted ? '可获取' : '已入库'));
    return `
      <tr>
        <td>
          <a class="item-link relic-nav-link" data-relic-id="${r.relicId}">
            ${escapeHtml(r.relicZhName)} (${escapeHtml(r.relicName)})
          </a>
          ${ownedRelic.total > 0 ? `<span class="badge" style="margin-left: 0.35rem; background: var(--gold-soft); color: var(--gold-light);">库存 ×${ownedRelic.total}</span>` : ''}
        </td>
        <td>${r.tierZh} (${r.tier})</td>
        <td>
          <span class="badge ${statusCls}">
            ${escapeHtml(statusTxt)}
          </span>
        </td>
        <td>${r.quantity > 1 ? `<span class="quantity-tag">×${r.quantity}</span>` : ''}${formatRarity(r.rarity)}</td>
        <td>${r.chances.intact}%</td>
        <td>${r.chances.radiant}%</td>
      </tr>
    `;
  }).join('');

  elements.modalBodyContent.innerHTML = `
    ${renderGameInfoHtml(item.marketSlug || itemKey)}
    <div class="modal-inv-bar">
      <span class="modal-inv-bar-label">🎒 我的部件库存：</span>
      <div class="modal-inv-variants">
        <div class="qty-stepper">
          <button type="button" class="qty-step-btn" data-inv-delta="-1" data-inv-kind="item" data-inv-id="${escapeHtml(itemKey)}" data-inv-variant="">−</button>
          <span class="qty-step-val">${ownedQty}</span>
          <button type="button" class="qty-step-btn" data-inv-delta="1" data-inv-kind="item" data-inv-id="${escapeHtml(itemKey)}" data-inv-variant="">+</button>
        </div>
      </div>
    </div>

    <div class="item-price-box">
      <div class="price-metric">
        <div class="metric-label">当前最低卖价</div>
        <div class="metric-val">${sellMin}</div>
      </div>
      <div class="price-metric">
        <div class="metric-label">当前最高收购价</div>
        <div class="metric-val" style="color: var(--gold-light);">${buyMax}</div>
      </div>
    </div>

    <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap; margin: 1rem 0 0.5rem 0;">
      <h4 style="color: var(--text-primary); font-size: 1rem; margin: 0;">
        📦 所在遗物列表 (${item.relics ? item.relics.length : 0} 个)
      </h4>
      <select id="item-modal-relic-sort" class="select-control" style="padding: 0.25rem 0.5rem; font-size: 0.78rem; width: auto;" aria-label="所在遗物排序方式">
        <option value="recommended" ${state.itemModalRelicSort === 'recommended' ? 'selected' : ''}>默认排序（持有 → 可兑换 → 可刷 → 入库）</option>
        <option value="name" ${state.itemModalRelicSort === 'name' ? 'selected' : ''}>按遗物名称</option>
        <option value="rarity" ${state.itemModalRelicSort === 'rarity' ? 'selected' : ''}>按掉落稀有度</option>
      </select>
    </div>
    <div style="overflow-x: auto;">
      <table class="rewards-table">
        <thead>
          <tr>
            <th>遗物名称 (点击查看)</th>
            <th>纪元</th>
            <th>状态</th>
            <th>稀有度</th>
            <th>完整</th>
            <th>光辉</th>
          </tr>
        </thead>
        <tbody>
          ${relicRows || '<tr><td colspan="6" style="text-align: center;">暂无遗物包含此物品</td></tr>'}
        </tbody>
      </table>
    </div>
  `;

  elements.modalBodyContent.querySelectorAll('.relic-nav-link').forEach(link => {
    link.addEventListener('click', () => {
      openRelicModal(link.getAttribute('data-relic-id'));
    });
  });

  const itemRelicSortEl = elements.modalBodyContent.querySelector('#item-modal-relic-sort');
  if (itemRelicSortEl) {
    itemRelicSortEl.addEventListener('change', (e) => {
      state.itemModalRelicSort = e.target.value || 'recommended';
      openItemModal(itemKey);
    });
  }

  bindQuickStepperEvents(elements.modalBodyContent, { rerenderModal: true, rerenderGrid: true });
  activateDetailModal();
}

// renderDropSourcesGrouped 统一在 lib/sources.js 中实现并导出
export { renderDropSourcesGrouped };

/**
 * 打开赋能弹窗
 */
export function openArcaneModal(slug) {
  if (!state.loadedSets.arcanes || !state.loadedSets.sources) {
    Promise.all([ensureDatasetLoaded('arcanes'), ensureDatasetLoaded('sources')]).then(() => openArcaneModal(slug));
    return;
  }
  const arc = state.arcanes.find(a => a.slug === slug);
  if (!arc) return;

  window.location.hash = `arcane=${encodeURIComponent(slug)}`;
  state.activeModal = { type: 'arcane', id: slug };

  const entry0 = getPriceEntry(slug, 0, state.prices);
  const entryMax = getPriceEntry(slug, arc.maxRank, state.prices);
  const p0 = getItemPrice(slug, 0, state.prices, state.currentPriceType);
  const pMax = getItemPrice(slug, arc.maxRank, state.prices, state.currentPriceType);
  const N = arcaneCopiesForRank(arc.maxRank);
  const pMaxSell = getItemPrice(slug, arc.maxRank, state.prices, 'sellMin');
  const pMaxBuy = getItemPrice(slug, arc.maxRank, state.prices, 'buyMax');
  const perR0Sell = (N !== null && pMaxSell !== null) ? Number((pMaxSell / N).toFixed(2)) : null;
  const perR0Buy = (N !== null && pMaxBuy !== null) ? Number((pMaxBuy / N).toFixed(2)) : null;

  const qtyR0 = getEntryQuantity(state.inventorySnapshot, 'arcane', slug, 'r0');
  const qtyMax = getEntryQuantity(state.inventorySnapshot, 'arcane', slug, `r${arc.maxRank}`);

  const dropSourcesHtml = renderDropSourcesGrouped(arc.dropSources, {
    itemType: 'arcane',
    showRotation: true,
    emptyNormalText: 'DE 掉落表中未收录该赋能的直接掉落（可能源自商城、活动或商人兑换）',
    sources: state.sources
  });

  elements.modalHeaderContent.innerHTML = `
    <div style="display: flex; align-items: center; gap: 0.75rem; flex-wrap: wrap;">
      <h2 style="font-size: 1.4rem; color: var(--gold-light);">${escapeHtml(arc.zhName)}</h2>
      <span style="color: var(--text-muted); font-size: 1rem;">(${escapeHtml(arc.name)})</span>
    </div>
    <div style="font-size: 0.8rem; color: var(--text-secondary); margin-top: 0.25rem;">
      最高等级: Rank ${arc.maxRank} · Market Slug: <code>${arc.slug}</code>
    </div>
    ${renderModalActionRow({ slug: arc.slug, nameEn: arc.name, nameZh: arc.zhName })}
  `;
  bindModalActionButtons(elements.modalHeaderContent);

  elements.modalBodyContent.innerHTML = `
    ${renderGameInfoHtml(arc.slug)}
    <div class="modal-inv-bar">
      <span class="modal-inv-bar-label">🎒 我的赋能库存：</span>
      <div class="modal-inv-variants">
        <div class="modal-variant-chip">
          <span>0 级 (R0)</span>
          <div class="qty-stepper">
            <button type="button" class="qty-step-btn" data-inv-delta="-1" data-inv-kind="arcane" data-inv-id="${escapeHtml(slug)}" data-inv-variant="r0">−</button>
            <span class="qty-step-val">${qtyR0}</span>
            <button type="button" class="qty-step-btn" data-inv-delta="1" data-inv-kind="arcane" data-inv-id="${escapeHtml(slug)}" data-inv-variant="r0">+</button>
          </div>
        </div>
        <div class="modal-variant-chip">
          <span>满级 (R${arc.maxRank})</span>
          <div class="qty-stepper">
            <button type="button" class="qty-step-btn" data-inv-delta="-1" data-inv-kind="arcane" data-inv-id="${escapeHtml(slug)}" data-inv-variant="r${arc.maxRank}">−</button>
            <span class="qty-step-val">${qtyMax}</span>
            <button type="button" class="qty-step-btn" data-inv-delta="1" data-inv-kind="arcane" data-inv-id="${escapeHtml(slug)}" data-inv-variant="r${arc.maxRank}">+</button>
          </div>
        </div>
      </div>
    </div>

    <div class="item-price-box">
      <div class="price-metric">
        <div class="metric-label">0 级参考价格</div>
        <div class="metric-val">${formatPriceDisplay(p0, entry0, PLAT_ICON_HTML)}</div>
      </div>
      <div class="price-metric">
        <div class="metric-label">满级 (Rank ${arc.maxRank}) 价格</div>
        <div class="metric-val" style="color: var(--gold-light);">${formatPriceDisplay(pMax, entryMax, PLAT_ICON_HTML)}</div>
      </div>
    </div>
    <div style="background: rgba(6, 182, 212, 0.1); border: 1px solid rgba(6, 182, 212, 0.3); border-radius: 6px; padding: 0.6rem 0.8rem; margin-top: 0.75rem; font-size: 0.82rem; color: var(--cyan-primary);">
      <strong>满级折合每个 0 级：</strong>≈ ${perR0Sell !== null ? `${perR0Sell}${PLAT_ICON_HTML}` : '—'}（卖）/ ${perR0Buy !== null ? `${perR0Buy}${PLAT_ICON_HTML}` : '—'}（买）
      <div style="font-size: 0.75rem; color: var(--text-muted); margin-top: 0.2rem;">与直接卖 0 级是两种策略，未计凑齐成本与价差。</div>
    </div>

    ${dropSourcesHtml}
  `;

  elements.modalBodyContent.querySelectorAll('.source-link').forEach(link => {
    link.addEventListener('click', (e) => {
      e.preventDefault();
      const sId = link.getAttribute('data-source-id');
      if (sId) openSourceModal(sId);
    });
  });

  bindQuickStepperEvents(elements.modalBodyContent, { rerenderModal: true, rerenderGrid: true });
  activateDetailModal();
}

/**
 * 打开未开紫卡弹窗
 */
export function openRivenModal(slug) {
  if (!state.loadedSets.sources) {
    ensureDatasetLoaded('sources').then(() => openRivenModal(slug));
    return;
  }
  const riv = state.rivens.find(r => r.slug === slug);
  if (!riv) return;

  window.location.hash = `riven=${encodeURIComponent(slug)}`;
  state.activeModal = { type: 'riven', id: slug };

  const rivenEntry = getPriceEntry(slug, null, state.prices);
  const price = rivenEntry ? rivenEntry[state.currentPriceType] : null;
  const ownedQty = getEntryQuantity(state.inventorySnapshot, 'riven', slug, '');

  const dropSourcesHtml = renderDropSourcesGrouped(riv.dropSources, {
    itemType: 'riven',
    showRotation: false,
    emptyNormalText: '暂无掉落来源',
    sources: state.sources
  });

  elements.modalHeaderContent.innerHTML = `
    <div style="display: flex; align-items: center; gap: 0.75rem; flex-wrap: wrap;">
      <h2 style="font-size: 1.4rem; color: #c084fc;">${escapeHtml(riv.zhName)}</h2>
      <span style="color: var(--text-muted); font-size: 1rem;">(${escapeHtml(riv.name)})</span>
    </div>
    <div style="font-size: 0.8rem; color: var(--text-secondary); margin-top: 0.25rem;">
      分类: 未开紫卡 (Veiled Riven) · Market Slug: <code>${riv.slug}</code>
    </div>
    ${renderModalActionRow({ slug: riv.slug, nameEn: riv.name, nameZh: riv.zhName })}
  `;
  bindModalActionButtons(elements.modalHeaderContent);

  elements.modalBodyContent.innerHTML = `
    ${renderGameInfoHtml(riv.slug)}
    <div class="modal-inv-bar">
      <span class="modal-inv-bar-label">🎒 我的未开紫卡库存：</span>
      <div class="qty-stepper">
        <button type="button" class="qty-step-btn" data-inv-delta="-1" data-inv-kind="riven" data-inv-id="${escapeHtml(slug)}" data-inv-variant="">−</button>
        <span class="qty-step-val">${ownedQty}</span>
        <button type="button" class="qty-step-btn" data-inv-delta="1" data-inv-kind="riven" data-inv-id="${escapeHtml(slug)}" data-inv-variant="">+</button>
      </div>
    </div>

    <div class="item-price-box">
      <div class="price-metric">
        <div class="metric-label">当前参考市场价格</div>
        <div class="metric-val" style="color: #c084fc;">${formatPriceDisplay(price, rivenEntry, PLAT_ICON_HTML)}</div>
      </div>
    </div>

    ${dropSourcesHtml}
  `;

  elements.modalBodyContent.querySelectorAll('.source-link').forEach(link => {
    link.addEventListener('click', (e) => {
      e.preventDefault();
      const sId = link.getAttribute('data-source-id');
      if (sId) openSourceModal(sId);
    });
  });

  bindQuickStepperEvents(elements.modalBodyContent, { rerenderModal: true, rerenderGrid: true });
  activateDetailModal();
}

/**
 * 打开 Mod 弹窗
 */
export function openModModal(slug) {
  if (!state.loadedSets.mods || !state.loadedSets.sources) {
    Promise.all([ensureDatasetLoaded('mods'), ensureDatasetLoaded('sources')]).then(() => openModModal(slug));
    return;
  }
  const mod = state.mods.find(m => m.slug === slug);
  if (!mod) return;

  window.location.hash = `mod=${encodeURIComponent(slug)}`;
  state.activeModal = { type: 'mod', id: slug };

  const entry0 = getPriceEntry(slug, 0, state.prices);
  const entryMax = getPriceEntry(slug, mod.maxRank, state.prices);
  const p0 = getItemPrice(slug, 0, state.prices, state.currentPriceType);
  const pMax = getItemPrice(slug, mod.maxRank, state.prices, state.currentPriceType);

  const qtyR0 = getEntryQuantity(state.inventorySnapshot, 'mod', slug, 'r0');
  const qtyMax = getEntryQuantity(state.inventorySnapshot, 'mod', slug, `r${mod.maxRank}`);

  const dropSourcesHtml = renderDropSourcesGrouped(mod.dropSources, {
    itemType: 'mod',
    showRotation: true,
    emptyNormalText: '暂无掉落来源',
    limitNormal: 50,
    sources: state.sources
  });

  elements.modalHeaderContent.innerHTML = `
    <div style="display: flex; align-items: center; gap: 0.75rem; flex-wrap: wrap;">
      <h2 style="font-size: 1.4rem; color: #60a5fa;">${escapeHtml(mod.zhName)}</h2>
      <span style="color: var(--text-muted); font-size: 1rem;">(${escapeHtml(mod.name)})</span>
    </div>
    <div style="font-size: 0.8rem; color: var(--text-secondary); margin-top: 0.25rem;">
      最高等级: Rank ${mod.maxRank} · Market Slug: <code>${mod.slug}</code>
    </div>
    ${renderModalActionRow({ slug: mod.slug, nameEn: mod.name, nameZh: mod.zhName })}
  `;
  bindModalActionButtons(elements.modalHeaderContent);

  elements.modalBodyContent.innerHTML = `
    ${renderGameInfoHtml(mod.slug)}
    <div class="modal-inv-bar">
      <span class="modal-inv-bar-label">🎒 我的 Mod 库存：</span>
      <div class="modal-inv-variants">
        <div class="modal-variant-chip">
          <span>0 级 (R0)</span>
          <div class="qty-stepper">
            <button type="button" class="qty-step-btn" data-inv-delta="-1" data-inv-kind="mod" data-inv-id="${escapeHtml(slug)}" data-inv-variant="r0">−</button>
            <span class="qty-step-val">${qtyR0}</span>
            <button type="button" class="qty-step-btn" data-inv-delta="1" data-inv-kind="mod" data-inv-id="${escapeHtml(slug)}" data-inv-variant="r0">+</button>
          </div>
        </div>
        ${mod.maxRank > 0 ? `
          <div class="modal-variant-chip">
            <span>满级 (R${mod.maxRank})</span>
            <div class="qty-stepper">
              <button type="button" class="qty-step-btn" data-inv-delta="-1" data-inv-kind="mod" data-inv-id="${escapeHtml(slug)}" data-inv-variant="r${mod.maxRank}">−</button>
              <span class="qty-step-val">${qtyMax}</span>
              <button type="button" class="qty-step-btn" data-inv-delta="1" data-inv-kind="mod" data-inv-id="${escapeHtml(slug)}" data-inv-variant="r${mod.maxRank}">+</button>
            </div>
          </div>
        ` : ''}
      </div>
    </div>

    <div class="item-price-box">
      <div class="price-metric">
        <div class="metric-label">0 级参考价格</div>
        <div class="metric-val">${formatPriceDisplay(p0, entry0, PLAT_ICON_HTML)}</div>
      </div>
      <div class="price-metric">
        <div class="metric-label">满级 (Rank ${mod.maxRank}) 价格</div>
        <div class="metric-val" style="color: var(--gold-light);">${formatPriceDisplay(pMax, entryMax, PLAT_ICON_HTML)}</div>
      </div>
    </div>

    ${dropSourcesHtml}
  `;

  elements.modalBodyContent.querySelectorAll('.source-link').forEach(link => {
    link.addEventListener('click', (e) => {
      e.preventDefault();
      const sId = link.getAttribute('data-source-id');
      if (sId) openSourceModal(sId);
    });
  });

  bindQuickStepperEvents(elements.modalBodyContent, { rerenderModal: true, rerenderGrid: true });
  activateDetailModal();
}

/**
 * 打开刷取来源弹窗
 */
export function openSourceModal(sourceId) {
  if (!state.loadedSets.sources) {
    ensureDatasetLoaded('sources').then(() => openSourceModal(sourceId));
    return;
  }
  const src = state.sources.find(s => s.id === sourceId);
  if (!src) return;

  window.location.hash = `source=${encodeURIComponent(sourceId)}`;
  state.activeModal = { type: 'source', id: sourceId };

  const isEnemy = src.type === 'enemy';
  const priceType = state.currentPriceType;
  const expSell = isEnemy
    ? calculateEnemyExpectedValue(src.enemyModDropChance, src.rewards, state.prices, { priceType: 'sellMin' })
    : calculateSourceExpectedValue(src.rewards, state.prices, { priceType: 'sellMin' });
  const expBuy = isEnemy
    ? calculateEnemyExpectedValue(src.enemyModDropChance, src.rewards, state.prices, { priceType: 'buyMax' })
    : calculateSourceExpectedValue(src.rewards, state.prices, { priceType: 'buyMax' });

  const rows = src.rewards.map(r => {
    const isUntrad = isUntradeableItem(r);
    const priceEntry = r.slug ? getPriceEntry(r.slug, 0, state.prices) : null;
    const price = isUntrad ? 0 : getItemPrice(r.slug, 0, state.prices, priceType);
    const q = r.quantity || 1;
    let contrib = '—';
    const isUnknownChance = r.chance === null || r.chance === undefined || !Number.isFinite(Number(r.chance));
    if (!isUnknownChance) {
      if (isUntrad) {
        contrib = `0.0000${PLAT_ICON_HTML}`;
      } else if (price !== null && typeof price === 'number') {
        if (isEnemy) {
          contrib = `${(((src.enemyModDropChance / 100) * (r.chance / 100) * q * price)).toFixed(4)}${PLAT_ICON_HTML}`;
        } else {
          contrib = `${(((r.chance / 100) * q * price)).toFixed(4)}${PLAT_ICON_HTML}`;
        }
      }
    }

    const priceDisplay = isUntrad
      ? `<span style="color: var(--text-muted);">不可交易 (0${PLAT_ICON_HTML})</span>`
      : formatPlat(price, PLAT_ICON_HTML, priceEntry);

    return `
      <tr>
        <td>
          <strong>${r.quantity > 1 ? `<span class="quantity-tag">×${r.quantity}</span>` : ''}${escapeHtml(r.itemZh || r.itemName)}</strong>
          <div style="font-size: 0.75rem; color: var(--text-muted);">${escapeHtml(r.itemName)}</div>
        </td>
        <td><span class="rarity-pill rarity-${r.rarity}">${formatRarity(r.rarity)}</span></td>
        <td>${!isUnknownChance ? `${r.chance}%` : '- (未知)'}</td>
        <td style="color: var(--plat-color);">${priceDisplay}</td>
        <td style="font-weight: 600; color: var(--gold-light);">${contrib}</td>
      </tr>
    `;
  }).join('');

  elements.modalHeaderContent.innerHTML = `
    <div style="display: flex; align-items: center; gap: 0.75rem; flex-wrap: wrap;">
      <h2 style="font-size: 1.3rem; color: var(--gold-light);">${escapeHtml(src.nameZh || src.nameEn)}</h2>
      ${isEnemy && src.enemyName && src.enemyNameZh && src.enemyNameZh !== src.enemyName ? `<span style="color: var(--text-muted); font-size: 0.92rem;">(${escapeHtml(src.enemyName)})</span>` : ''}
      ${src.isPvp ? '<span class="badge badge-pvp">PvP</span>' : ''}
    </div>
    <div style="font-size: 0.8rem; color: var(--text-secondary); margin-top: 0.25rem;">
      类型: ${formatSourceType(src.type, src.isPvp)}${src.planetZh ? ` · 星球: ${escapeHtml(src.planetZh)}` : ''}${isEnemy && src.enemyLocationZh ? ` · <span style="color: var(--teal-light);">📍 出没地点: ${escapeHtml(src.enemyLocationZh)}</span>` : ''}${isEnemy ? ` · Mod 基础掉率: ${src.enemyModDropChance}%` : ''}
    </div>
  `;

  let modalTitle;
  if (isEnemy) {
    modalTitle = '每击杀期望';
  } else if (src.type === 'bounty') {
    modalTitle = '单阶段单次发奖期望';
  } else if (src.rotation) {
    modalTitle = `单轮次单次发奖期望（抽一次 ${src.rotation} 轮奖励表）`;
  } else {
    modalTitle = '单次发奖期望';
  }

  let probNotice = '';
  if (src.contaminated) {
    probNotice = `<div style="margin-top: 0.35rem; color: #f87171; font-size: 0.8rem;">⚠️ <strong>数据污染：</strong>上游数据存在异常或校验失败，该来源已强制退出收益排序，期望值记 null。</div>`;
  } else if (src.roundingCompatible) {
    probNotice = `<div style="margin-top: 0.25rem; color: #60a5fa; font-size: 0.8rem;">💡 <strong>舍入兼容说明：</strong>${escapeHtml(src.roundingNote || '')}</div>`;
  } else if (src.probabilityCheck === 'over' || src.probabilityCheck === 'under') {
    probNotice = `<div style="margin-top: 0.35rem; color: #f87171; font-size: 0.8rem;">⚠️ 概率和 ${src.probabilitySum}%（待核对）</div>`;
  }

  const boundaryFixNotice = src.boundaryFix
    ? `<div style="margin-top: 0.25rem; color: var(--cyan-primary); font-size: 0.8rem;">ℹ️ <strong>表头边界修正：</strong>依据 ${escapeHtml(src.boundaryFix.source)} 表头 "${escapeHtml(src.boundaryFix.header)}" 校验，已从原始 ${src.boundaryFix.originalCount} 项中截取所属 ${src.boundaryFix.keptCount} 项。</div>`
    : '';

  const incompleteNotice = (expSell.incomplete || expBuy.incomplete)
    ? `<div style="margin-top: 0.35rem; color: #fbbf24; font-size: 0.8rem;">⚠️ <strong>完整性提示：</strong>卖侧已计价 ${expSell.pricedProbability}%${expSell.incomplete ? ' (不完整)' : ' (完整)'} · 买侧已计价 ${expBuy.pricedProbability}%${expBuy.incomplete ? ' (不完整)' : ' (完整)'}</div>`
    : '';

  const rotationPatternNotice = src.rotationPattern
    ? `<div style="margin-top: 0.25rem; color: var(--gold-light);">💡 轮次规律：${escapeHtml(src.rotationPattern)}</div>`
    : '';

  const dedupeNotice = src.dedupeNote
    ? `<div style="margin-top: 0.25rem; color: var(--cyan-primary);">ℹ️ 去重说明：${escapeHtml(src.dedupeNote)}</div>`
    : '';

  const historicalNotice = src.historicalEvent
    ? `<div style="background: rgba(234, 179, 8, 0.1); border: 1px solid rgba(234, 179, 8, 0.3); border-radius: 6px; padding: 0.75rem 1rem; margin-bottom: 1rem;">
        <div style="font-weight: 600; color: #facc15; font-size: 0.95rem; margin-bottom: 0.3rem;">📜 历史活动；当前开放状态未确认</div>
        <div style="font-size: 0.78rem; color: var(--text-muted); line-height: 1.4;">
          官方公告信息：<a href="${escapeHtml(src.officialNoticeUrl || 'https://www.warframe.com/en/news/rappel-ten-zero')}" target="_blank" rel="noopener" style="color: var(--cyan-primary); text-decoration: underline;">Recall: Ten-Zero 官方公告</a><br>
          原文：“The next phase of our 10-Year Anniversary begins July 19 with Recall: Ten-Zero!”、“leading up to TennoCon 2023 on August 26”、“only the third Mission in each weekly sequence will grant a new Reward”
        </div>
      </div>`
    : '';

  // 仲裁前八轮已计价部分平均 (Codex Decision 9)
  let arbitrationBanner = '';
  if (src.id.includes('arbitrations_') || (src.nameEn && src.nameEn.startsWith('Arbitrations'))) {
    const arbA = state.sources.find(s => s.id === 'source_transient_arbitrations_a');
    const arbB = state.sources.find(s => s.id === 'source_transient_arbitrations_b');
    const arbC = state.sources.find(s => s.id === 'source_transient_arbitrations_c');
    if (arbA && arbB && arbC) {
      const eASell = calculateSourceExpectedValue(arbA.rewards, state.prices, { priceType: 'sellMin' });
      const eBSell = calculateSourceExpectedValue(arbB.rewards, state.prices, { priceType: 'sellMin' });
      const eCSell = calculateSourceExpectedValue(arbC.rewards, state.prices, { priceType: 'sellMin' });

      const eABuy = calculateSourceExpectedValue(arbA.rewards, state.prices, { priceType: 'buyMax' });
      const eBBuy = calculateSourceExpectedValue(arbB.rewards, state.prices, { priceType: 'buyMax' });
      const eCBuy = calculateSourceExpectedValue(arbC.rewards, state.prices, { priceType: 'buyMax' });

      const portionSell = arbitrationFirst8PricedPortion(eASell, eBSell, eCSell);
      const portionBuy = arbitrationFirst8PricedPortion(eABuy, eBBuy, eCBuy);

      if (portionSell.structuralDataInsufficient || portionBuy.structuralDataInsufficient) {
        arbitrationBanner = `
          <div style="background: rgba(239, 68, 68, 0.1); border: 1px solid rgba(239, 68, 68, 0.3); border-radius: 6px; padding: 0.75rem 1rem; margin-bottom: 1rem;">
            <div style="font-weight: 600; color: #f87171; font-size: 0.95rem;">⚖️ 仲裁前八轮已计价部分平均（发奖序列 AABBCCCC…）</div>
            <div style="font-size: 0.8rem; color: #fca5a5; margin-top: 0.25rem;">⚠️ 结构数据不足（某轮表缺失、数据受污染或掉落概率未知），停止显示有效平均。</div>
          </div>
        `;
      } else {
        const sellAvgText = portionSell.knownContribution !== null ? `${portionSell.knownContribution.toFixed(2)}${PLAT_ICON_HTML}` : '—';
        const buyAvgText = portionBuy.knownContribution !== null ? `${portionBuy.knownContribution.toFixed(2)}${PLAT_ICON_HTML}` : '—';
        const sellConfText = portionSell.knownConfidentContribution !== null && portionSell.knownConfidentContribution !== portionSell.knownContribution
          ? `<span style="font-size: 0.8rem; color: var(--cyan-primary);">(高置信: ${portionSell.knownConfidentContribution.toFixed(2)}${PLAT_ICON_HTML})</span>`
          : '';

        arbitrationBanner = `
          <div style="background: rgba(168, 85, 247, 0.1); border: 1px solid rgba(168, 85, 247, 0.3); border-radius: 6px; padding: 0.75rem 1rem; margin-bottom: 1rem;">
            <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.5rem; flex-wrap: wrap;">
              <span style="font-weight: 600; color: #c084fc; font-size: 0.95rem;">⚖️ 仲裁前八轮已计价部分平均（发奖序列 AABBCCCC…）</span>
            </div>
            <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 0.75rem; margin-bottom: 0.5rem;">
              <div style="background: rgba(16, 185, 129, 0.08); border: 1px solid rgba(16, 185, 129, 0.2); border-radius: 4px; padding: 0.4rem 0.6rem;">
                <div style="display: flex; justify-content: space-between; align-items: center;">
                  <span style="font-size: 0.8rem; color: #34d399; font-weight: 600;">卖单已计价平均: <strong>${sellAvgText}</strong> ${sellConfText}</span>
                  ${portionSell.incomplete ? '<span class="badge" style="background: rgba(245, 158, 11, 0.15); color: #fbbf24; border: 1px solid rgba(245, 158, 11, 0.3); font-size: 0.7rem;">不完整</span>' : '<span class="badge" style="background: rgba(16, 185, 129, 0.15); color: #34d399; font-size: 0.7rem;">完整</span>'}
                </div>
                <div style="font-size: 0.75rem; color: var(--text-muted); margin-top: 0.2rem;">
                  已计价 ${portionSell.pricedProbability}% · 缺价 ${portionSell.missingProbability}% · 不可交易 ${portionSell.untradeableProbability}%
                </div>
              </div>
              <div style="background: rgba(59, 130, 246, 0.08); border: 1px solid rgba(59, 130, 246, 0.2); border-radius: 4px; padding: 0.4rem 0.6rem;">
                <div style="display: flex; justify-content: space-between; align-items: center;">
                  <span style="font-size: 0.8rem; color: #60a5fa; font-weight: 600;">买单已计价平均: <strong>${buyAvgText}</strong></span>
                  ${portionBuy.incomplete ? '<span class="badge" style="background: rgba(245, 158, 11, 0.15); color: #fbbf24; border: 1px solid rgba(245, 158, 11, 0.3); font-size: 0.7rem;">不完整</span>' : '<span class="badge" style="background: rgba(59, 130, 246, 0.15); color: #60a5fa; font-size: 0.7rem;">完整</span>'}
                </div>
                <div style="font-size: 0.75rem; color: var(--text-muted); margin-top: 0.2rem;">
                  已计价 ${portionBuy.pricedProbability}% · 缺价 ${portionBuy.missingProbability}% · 不可交易 ${portionBuy.untradeableProbability}%
                </div>
              </div>
            </div>
            <div style="font-size: 0.78rem; color: var(--text-muted); line-height: 1.4;">
              说明：按 <code>(2A+2B+4C)/8</code> 加权各轮已定价项贡献；若任一轮缺价，完整期望值保留为 null（不以 0 充数）。仲裁第 4 轮后持续给 C 轮奖励；发奖轮数 N≥4 通式为 <code>[2A+2B+(N−4)C]/N</code>。
            </div>
          </div>
        `;
      }
    }
  }

  // 缺价物品清单 (Decision 3 & 11 两侧独立)
  let missingItemsSection = '';
  const currentMissing = priceType === 'buyMax' ? expBuy.missingItems : expSell.missingItems;
  const otherMissing = priceType === 'buyMax' ? expSell.missingItems : expBuy.missingItems;
  const currentSideName = priceType === 'buyMax' ? '买单' : '卖单';
  const otherSideName = priceType === 'buyMax' ? '卖单' : '买单';
  const currentMissingProb = priceType === 'buyMax' ? expBuy.missingProbability : expSell.missingProbability;

  if ((expSell.missingItems && expSell.missingItems.length > 0) || (expBuy.missingItems && expBuy.missingItems.length > 0)) {
    missingItemsSection = `
      <div id="missing-items-section" style="margin-top: 1rem; background: rgba(245, 158, 11, 0.08); border: 1px solid rgba(245, 158, 11, 0.25); border-radius: 6px; padding: 0.75rem 1rem;">
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.4rem; flex-wrap: wrap;">
          <span style="font-weight: 600; color: #fbbf24; font-size: 0.9rem;">
            ⚠️ 缺价/未估值物品清单（${currentSideName}侧缺 ${currentMissing.length} 项，缺价掉率合计 ${currentMissingProb}%；${otherSideName}侧缺 ${otherMissing.length} 项）
          </span>
        </div>
        <div style="font-size: 0.78rem; color: var(--text-muted); margin-bottom: 0.5rem;">
          说明：Endo、现金包、赤毒、倒挂隔离报价等无有效市价项目保持未估值状态，不代表无用途或价值为 0${PLAT_ICON_HTML}。
        </div>
        <div style="max-height: 180px; overflow-y: auto;">
          <table style="width: 100%; font-size: 0.8rem; border-collapse: collapse;">
            <thead>
              <tr style="color: var(--text-muted); text-align: left; border-bottom: 1px solid rgba(255, 255, 255, 0.1);">
                <th style="padding: 0.25rem 0.5rem;">物品名称</th>
                <th style="padding: 0.25rem 0.5rem;">数量</th>
                <th style="padding: 0.25rem 0.5rem;">掉落几率</th>
                <th style="padding: 0.25rem 0.5rem;">缺价侧别</th>
              </tr>
            </thead>
            <tbody>
              ${currentMissing.map(m => {
                const missingInOther = otherMissing.some(o => o.name === m.name);
                const sideTag = missingInOther ? '卖/买两侧皆缺' : `仅${currentSideName}侧缺`;
                return `
                <tr style="border-bottom: 1px solid rgba(255, 255, 255, 0.05);">
                  <td style="padding: 0.25rem 0.5rem; color: var(--text-primary);">${escapeHtml(m.zhName || m.name)} <span style="font-size: 0.72rem; color: var(--text-muted);">(${escapeHtml(m.name)})</span></td>
                  <td style="padding: 0.25rem 0.5rem; color: var(--text-secondary);">${m.quantity > 1 ? `×${m.quantity}` : '1'}</td>
                  <td style="padding: 0.25rem 0.5rem; color: var(--cyan-primary);">${m.chance}%</td>
                  <td style="padding: 0.25rem 0.5rem; color: #fbbf24; font-size: 0.75rem;">${sideTag}</td>
                </tr>
                `;
              }).join('')}
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  elements.modalBodyContent.innerHTML = `
    ${historicalNotice}
    ${arbitrationBanner}
    <div class="expected-dashboard" style="margin-top: 0;">
      <div style="font-size: 0.85rem; font-weight: 600; color: var(--gold-light); margin-bottom: 0.6rem;">${modalTitle}</div>
      <div style="display: flex; gap: 1rem; flex-wrap: wrap; margin-bottom: 0.75rem;">
        <div style="flex: 1; min-width: 220px; background: rgba(16, 185, 129, 0.1); border: 1px solid rgba(16, 185, 129, 0.25); border-radius: 6px; padding: 0.6rem 0.8rem;">
          <div style="display: flex; justify-content: space-between; align-items: center;">
            <div style="font-size: 0.8rem; color: #34d399; font-weight: 600;">卖单参考收益</div>
            ${expSell.incomplete ? '<span class="badge" style="background: rgba(245, 158, 11, 0.15); color: #fbbf24; border: 1px solid rgba(245, 158, 11, 0.3); font-size: 0.7rem;">不完整估值</span>' : '<span class="badge" style="background: rgba(16, 185, 129, 0.15); color: #34d399; font-size: 0.7rem;">完整估值</span>'}
          </div>
          <div style="font-size: 1.25rem; font-weight: 700; color: var(--gold-light); margin-top: 0.2rem;">
            ${expSell.expectedValue !== null ? `${expSell.expectedValue}${PLAT_ICON_HTML}` : '—'}
            ${expSell.lowConfidenceCount > 0 && expSell.expectedValueConfident !== null ? `<span style="font-size: 0.8rem; color: var(--cyan-primary); font-weight: normal; margin-left: 0.35rem;" title="排除稀疏卖单后的高置信估值">(高置信: ${expSell.expectedValueConfident}${PLAT_ICON_HTML})</span>` : ''}
          </div>
          <div style="font-size: 0.75rem; color: var(--text-muted); margin-top: 0.3rem;">
            ${expSell.incomplete
              ? `已计价覆盖率 ${expSell.pricedProbability}% · 缺价 ${expSell.missingProbability}% (${expSell.missingCount} 项)`
              : '已计价覆盖率 100%'}
          </div>
        </div>
        <div style="flex: 1; min-width: 220px; background: rgba(59, 130, 246, 0.1); border: 1px solid rgba(59, 130, 246, 0.25); border-radius: 6px; padding: 0.6rem 0.8rem;">
          <div style="display: flex; justify-content: space-between; align-items: center;">
            <div style="font-size: 0.8rem; color: #60a5fa; font-weight: 600;">买单即时变现收益</div>
            ${expBuy.incomplete ? '<span class="badge" style="background: rgba(245, 158, 11, 0.15); color: #fbbf24; border: 1px solid rgba(245, 158, 11, 0.3); font-size: 0.7rem;">不完整估值</span>' : '<span class="badge" style="background: rgba(59, 130, 246, 0.15); color: #60a5fa; font-size: 0.7rem;">完整估值</span>'}
          </div>
          <div style="font-size: 1.25rem; font-weight: 700; color: var(--text-primary); margin-top: 0.2rem;">
            ${expBuy.expectedValue !== null ? `${expBuy.expectedValue}${PLAT_ICON_HTML}` : '—'}
          </div>
          <div style="font-size: 0.75rem; color: var(--text-muted); margin-top: 0.3rem;">
            ${expBuy.incomplete
              ? `已计价覆盖率 ${expBuy.pricedProbability}% · 缺价 ${expBuy.missingProbability}% (${expBuy.missingCount} 项)`
              : '已计价覆盖率 100%'}
          </div>
        </div>
      </div>
      <div style="font-size: 0.8rem; color: var(--text-muted);">
        公式：${isEnemy ? `Mod掉率(${src.enemyModDropChance}%) × Σ(几率% × 数量 × 单价)` : `Σ(几率% × 数量 × 单价)`}。赋能与 Mod 按 0 级掉落价格计入。
        ${rotationPatternNotice}
        ${dedupeNotice}
        ${boundaryFixNotice}
        ${probNotice}
        ${incompleteNotice}
        ${expSell.lowConfidenceCount > 0 ? `<div style="margin-top: 0.25rem; color: #fbbf24;">⚠️ 卖单中包含 ${expSell.lowConfidenceCount} 项低置信挂单（有效去重卖家少于 3 人），高置信收益估算为 ${expSell.expectedValueConfident !== null ? `${expSell.expectedValueConfident}${PLAT_ICON_HTML}` : '—'}。</div>` : ''}
      </div>
    </div>

    <h4 style="color: var(--text-primary); font-size: 1rem; margin: 1.25rem 0 0.5rem 0;">
      📋 奖励列表 (${src.rewards.length} 项)
    </h4>
    <div style="overflow-x: auto; max-height: 400px;">
      <table class="rewards-table">
        <thead>
          <tr>
            <th>物品名称</th>
            <th>稀有度</th>
            <th>单项掉率</th>
            <th>0级单价</th>
            <th>白金贡献期望</th>
          </tr>
        </thead>
        <tbody>
          ${rows}
        </tbody>
      </table>
    </div>
    ${missingItemsSection}
  `;

  const wasDetailActive = elements.detailModal.classList.contains('active');
  if (!wasDetailActive) captureModalOpener(elements.detailModal);
  elements.detailModal.classList.add('active');
  if (!wasDetailActive && elements.modalCloseBtn) {
    try { elements.modalCloseBtn.focus({ preventScroll: true }); } catch {}
  }
}

/**
 * 关闭弹窗
 */
function closeModal({ skipHistoryReset = false } = {}) {
  const wasActive = elements.detailModal?.classList.contains('active');
  elements.detailModal.classList.remove('active');
  state.activeModal = null;
  if (!skipHistoryReset) {
    const viewHash = state.activeView !== 'relics' ? `#view=${state.activeView}` : window.location.pathname;
    history.pushState(null, '', viewHash);
  }
  if (wasActive) restoreModalFocus();
}

/**
 * 全局搜索输入与下拉候选（支持键盘上下选择与直接 +1 入库）
 */
function handleSearchInput(e) {
  const query = e.target.value.trim();
  state.searchSelectedIdx = -1;
  elements.searchClearBtn.style.display = query ? 'block' : 'none';
  if (elements.searchShortcutHint) elements.searchShortcutHint.style.display = query ? 'none' : '';

  if (!query) {
    elements.searchDropdown.classList.remove('active');
    elements.searchDropdown.innerHTML = '';
    return;
  }

  if (!state.loadedSets.searchIndex) {
    elements.searchDropdown.innerHTML = `
      <div style="padding: 0.9rem; text-align: center; color: var(--text-muted); font-size: 0.84rem;">
        正在加载全站拼音搜索索引…
      </div>
    `;
    elements.searchDropdown.classList.add('active');
    ensureDatasetLoaded('searchIndex').then(() => {
      if (elements.searchInput.value.trim()) {
        handleSearchInput({ target: elements.searchInput });
      }
    });
    return;
  }

  const results = searchIndex(query, state.searchIndexData, { limit: 15 });
  if (results.length === 0) {
    elements.searchDropdown.innerHTML = `
      <div style="padding: 1rem; text-align: center; color: var(--text-muted); font-size: 0.85rem;">
        未找到匹配结果
      </div>
    `;
    elements.searchDropdown.classList.add('active');
    return;
  }

  const tagMap = {
    relic: { text: '遗物', cls: 'tag-relic' },
    item: { text: '遗物物品', cls: 'tag-item' },
    arcane: { text: '赋能', cls: 'tag-arcane' },
    mod: { text: 'Mod', cls: 'tag-mod' },
    riven: { text: '紫卡', cls: 'tag-riven' },
    source: { text: '来源', cls: 'tag-source' }
  };

  elements.searchDropdown.innerHTML = results.map((item) => {
    const metaTag = tagMap[item.type] || { text: '条目', cls: 'tag-item' };
    const canStock = item.type !== 'source';
    const owned = canStock ? getEntityOwnedSummary(state.inventorySnapshot, item.type, item.id).total : 0;
    const defVariant = item.type === 'relic' ? 'intact' : ((item.type === 'arcane' || item.type === 'mod') ? 'r0' : '');

    return `
      <div class="search-item-candidate" data-type="${item.type}" data-id="${escapeHtml(item.id)}">
        <div class="candidate-info">
          <span class="candidate-title">${escapeHtml(item.zhName || item.name)}${owned > 0 ? ` <span style="color: var(--gold-light); font-size: 0.75rem;">(已拥有 ×${owned})</span>` : ''}</span>
          <span class="candidate-sub">${escapeHtml(item.name)}</span>
        </div>
        <div class="candidate-right">
          ${canStock ? `<button type="button" class="qty-add-quick-btn" data-stop-card="1" data-search-add-kind="${item.type}" data-search-add-id="${escapeHtml(item.id)}" data-search-add-var="${defVariant}">+1</button>` : ''}
          <span class="candidate-tag ${metaTag.cls}">${metaTag.text}</span>
        </div>
      </div>
    `;
  }).join('');

  elements.searchDropdown.classList.add('active');

  elements.searchDropdown.querySelectorAll('[data-search-add-kind]').forEach(btn => {
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const k = btn.getAttribute('data-search-add-kind');
      const id = btn.getAttribute('data-search-add-id');
      const v = btn.getAttribute('data-search-add-var') || '';
      mutateInventory((snap) => adjustEntryQuantity(snap, {
        kind: k,
        id,
        variant: v,
        delta: 1,
        deviceLabel: detectDeviceLabel()
      }));
      showToast('🎒 已 +1 加入我的库存', 'gold', 1800);
      handleSearchInput({ target: elements.searchInput });
    });
  });

  elements.searchDropdown.querySelectorAll('.search-item-candidate').forEach(cand => {
    cand.addEventListener('click', () => {
      openSearchCandidate(cand);
    });
  });
}

function openSearchCandidate(cand) {
  if (!cand) return;
  const type = cand.getAttribute('data-type');
  const id = cand.getAttribute('data-id');
  elements.searchDropdown.classList.remove('active');
  elements.searchInput.value = '';
  elements.searchClearBtn.style.display = 'none';
  if (elements.searchShortcutHint) elements.searchShortcutHint.style.display = '';

  if (type === 'relic') openRelicModal(id);
  else if (type === 'arcane') openArcaneModal(id);
  else if (type === 'riven') openRivenModal(id);
  else if (type === 'mod') openModModal(id);
  else if (type === 'source') openSourceModal(id);
  else openItemModal(id);
}

function openGuideModal() {
  if (!elements.guideModal) return;
  captureModalOpener(elements.guideModal);
  elements.guideModal.classList.add('active');
  if (elements.guideModalCloseBtn) {
    try { elements.guideModalCloseBtn.focus({ preventScroll: true }); } catch {}
  }
}

function closeGuideModal() {
  if (!elements.guideModal) return;
  elements.guideModal.classList.remove('active');
  restoreModalFocus();
}

/**
 * 加载虚构示例仓库（通过 #load=sample 触发，导入前必须预览确认，取消后本地与云端零改动）
 */
async function loadSampleWarehousePreset() {
  try {
    const res = await fetch(versionedUrl('./data/sample-inventory.json'));
    if (!res.ok) throw new Error('未能读取示例仓库数据');
    const raw = await res.json();
    refreshInventoryFromDisk();
    const converted = convertLegacyChatgptBackup(raw, state.inventorySnapshot, state.primeSetsCatalog);
    if (!converted) throw new Error('示例仓库数据格式无效');

    const ok = window.confirm(
      `即将导入虚构示例仓库：\n` +
      `• 收集目标：${converted.stats.targets} 套\n` +
      `• Prime 部件：${converted.stats.parts} 种\n` +
      `• 遗物：${converted.stats.relics} 种\n\n` +
      `导入将合并到当前本机库存${supabaseClient?.isConnected() ? '并同步至云端' : ''}，确认继续？`
    );
    if (!ok) {
      showToast('已取消示例仓库导入，未修改任何库存数据', 'info', 2400);
      return;
    }

    commitInventory(converted.snapshot);
    if (converted.targetIds.length > 0) {
      const devId = state.inventorySnapshot?.deviceId || '';
      const nowTs = Date.now();
      for (const tid of converted.targetIds) {
        state.primeTargetMeta = setTargetMetaState(state.primeTargetMeta, tid, true, { now: nowTs, deviceId: devId });
      }
      state.primeRemovedTargets = state.primeRemovedTargets.filter(id => !converted.targetIds.includes(id));
      state.primePlanTargets = [...new Set([...converted.targetIds, ...state.primePlanTargets])];
      savePrimePlanTargets();
    }
    if (supabaseClient) supabaseClient.notifyLocalMutation();
    if (supabaseClient?.isConnected()) supabaseClient.scheduleSync();
    if (syncManager) syncManager.schedulePush();

    refreshInventoryBadgesAndActiveUI();
    switchView('inventory');
    showToast(`✅ 已导入示例仓库：${converted.stats.targets} 套目标、${converted.stats.parts} 种 Prime 部件`, 'success', 4000);
  } catch (err) {
    showToast(err?.message || '导入示例仓库失败', 'error', 3600);
  }
}

/**
 * URL Hash 路由处理
 */
function describeSyncTarget(t) {
  if (!t) return '未绑定任何云端';
  if (t.mode === 'account') return `邮箱账号 ${t.label || ''}`.trim();
  return `同步码 ${t.label || ''}`.trim();
}

/**
 * P2-04：两步确认，返回 'merge' | 'replace' | 'cancel'
 */
function askBindingConflictDecision({ from, to, local }) {
  const fromText = from ? describeSyncTarget(from) : '未绑定（本机自有数据）';
  const merge = window.confirm(
    `本机现有 ${local.entries} 条库存、${local.targets} 个收集目标，归属：${fromText}\n` +
    `即将连接：${describeSyncTarget(to)}\n\n` +
    `• 点「确定」= 合并：把本机数据并入即将连接的云端（该云端的所有者将能看到这些数据）\n` +
    `• 点「取消」= 不合并，下一步选择「用云端覆盖本机」或「放弃连接」`
  );
  if (merge) return 'merge';
  const replace = window.confirm(
    `改为「用云端覆盖本机」？\n\n` +
    `• 点「确定」= 清空本机库存与收集目标（不会删除原云端里的数据），然后从即将连接的云端拉取\n` +
    `• 点「取消」= 放弃本次连接，本机与云端均不做任何修改`
  );
  return replace ? 'replace' : 'cancel';
}

/**
 * P2-04：整体清空本机库存与收集计划（不写墓碑，不会把删除同步到任何云端），并通知其他标签页放弃旧内存
 */
async function resetLocalInventoryAndPlan() {
  const empty = createEmptySnapshot({
    deviceId: state.inventorySnapshot?.deviceId || '',
    deviceLabel: state.inventorySnapshot?.deviceLabel || ''
  });
  state.inventorySnapshot = await localStore.replaceAll(empty);
  state.primePlanTargets = [];
  state.primeCraftedStates = {};
  state.primeRemovedTargets = [];
  state.primeTargetMeta = {};
  state.primeCraftedMeta = {};
  for (const key of ['wf_prime_plan_v1', 'wf_prime_crafted_v1', 'wf_prime_removed_v1', 'wf_prime_target_meta_v1', 'wf_prime_crafted_meta_v1']) {
    try { localStorage.removeItem(key); } catch {}
  }
  refreshInventoryBadgesAndActiveUI();
}

function handleHashRouting() {
  const hash = window.location.hash.slice(1);
  if (!hash) {
    if (elements.detailModal?.classList.contains('active')) {
      closeModal({ skipHistoryReset: true });
    }
    return;
  }

  const params = new URLSearchParams(hash);
  const directCode = params.get('code');
  if (directCode && supabaseClient?.isConfigured()) {
    // P1-01：外部链接携带的同步码绝不静默连接，先清掉地址栏里的同步码再处理
    const clearHash = () => {
      try {
        window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#view=inventory`);
      } catch {}
    };
    clearHash();
    const st = supabaseClient.getState();
    const verdict = evaluateCodeDeepLink({ mode: st.mode, currentCode: st.recoveryCode, linkCode: directCode });
    if (verdict.action === 'invalid') {
      showToast('链接中的同步码格式无效，已忽略', 'error', 3200);
      return;
    }
    if (verdict.action === 'refuse_account') {
      showToast('你已登录邮箱账号，已拒绝通过链接自动切换到同步码；如需切换请先手动退出登录', 'error', 4600);
      return;
    }
    if (verdict.action === 'already_connected') {
      switchView('inventory');
      showToast('已连接该同步码，无需重复连接', 'info', 2400);
      return;
    }
    const ok = window.confirm(
      `这个链接请求把本设备连接到同步码 ${verdict.formattedCode.slice(0, 7)}…\n\n` +
      `连接后，本机的库存与收集计划会和该同步码的云端双向同步：\n` +
      `知道这个同步码的人（包括发链接给你的人）都能看到并修改这些数据。\n\n` +
      `只有在这是你自己的同步码时才点「确定」。`
    );
    if (!ok) {
      showToast('已取消，未连接任何同步码', 'info', 2400);
      return;
    }
    supabaseClient.connectWithCode(directCode, { fromLink: true }).then(() => {
      switchView('inventory');
      showToast('✅ 已连接 16 位同步码，云端库存实时同步中', 'success', 3200);
    }).catch((err) => {
      showToast(err?.message || '同步码连接失败', err?.code === 'binding_cancelled' ? 'info' : 'error', 3600);
    });
    return;
  }

  const loadPreset = params.get('load');
  if (loadPreset === 'sample') {
    loadSampleWarehousePreset().finally(() => {
      try {
        window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#view=inventory`);
      } catch {}
    });
    return;
  }
  if (loadPreset === 'owner') {
    showToast('出于隐私保护，公开发布站点已移除个人预置库存；请使用 16 位同步码或 JSON 备份导入', 'info', 4200);
    try {
      window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#view=inventory`);
    } catch {}
    return;
  }

  const syncToken = params.get('sync') || extractQuickSyncToken(hash);
  if (syncToken) {
    // P1-A：外部链接携带的快捷同步口令绝不静默合并入本机/云端，先清掉地址栏再预览确认
    try {
      window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#view=inventory`);
    } catch {}
    decodeQuickSyncToken(syncToken, { deviceLabel: detectDeviceLabel() }).then((decoded) => {
      const ok = window.confirm(
        `这个链接携带了一份快捷库存同步数据：\n` +
        `• 物品条目：${decoded.itemCount} 种（共 ${decoded.totalPieces} 件）\n` +
        `• Prime 收集目标：${decoded.primeTargets.length} 套\n\n` +
        `导入将合并到当前本机库存${supabaseClient?.isConnected() ? '并同步至云端' : ''}，确认继续？`
      );
      if (!ok) {
        showToast('已取消快捷同步，未修改任何库存数据', 'info', 2400);
        return;
      }
      return applyQuickSyncInput(syncToken, { closeModalAfter: true });
    }).catch((err) => {
      showToast(err?.message || '同步口令无效或已截断，已忽略', 'error', 3600);
    });
    return;
  }

  const view = params.get('view');
  if (view) switchView(view);

  const relicId = params.get('relic');
  const itemId = params.get('item');
  const arcaneId = params.get('arcane');
  const rivenId = params.get('riven');
  const modId = params.get('mod');
  const sourceId = params.get('source');

  if (relicId) openRelicModal(relicId);
  else if (itemId) openItemModal(itemId);
  else if (arcaneId) openArcaneModal(arcaneId);
  else if (rivenId) openRivenModal(rivenId);
  else if (modId) openModModal(modId);
  else if (sourceId) openSourceModal(sourceId);
  else if (elements.detailModal?.classList.contains('active')) {
    closeModal({ skipHistoryReset: true });
  }
}

function savePrimePlanTargets() {
  try {
    const devId = state.inventorySnapshot?.deviceId || '';
    const diskTargets = JSON.parse(localStorage.getItem('wf_prime_plan_v1') || '[]');
    const diskRemoved = JSON.parse(localStorage.getItem('wf_prime_removed_v1') || '[]');
    const diskMetaRaw = JSON.parse(localStorage.getItem('wf_prime_target_meta_v1') || '{}');
    const diskMeta = normalizeTargetMeta(diskMetaRaw, {
      fallbackTargets: Array.isArray(diskTargets) ? diskTargets : [],
      fallbackRemoved: Array.isArray(diskRemoved) ? diskRemoved : [],
      fallbackUpdatedAt: 0,
      fallbackDeviceId: ''
    });
    const localMeta = normalizeTargetMeta(state.primeTargetMeta, {
      fallbackTargets: state.primePlanTargets,
      fallbackRemoved: state.primeRemovedTargets,
      fallbackUpdatedAt: Date.now(),
      fallbackDeviceId: devId
    });
    const merged = mergeTargetMeta(localMeta, diskMeta, {
      localTargets: state.primePlanTargets,
      localRemoved: state.primeRemovedTargets,
      remoteTargets: Array.isArray(diskTargets) ? diskTargets : [],
      remoteRemoved: Array.isArray(diskRemoved) ? diskRemoved : []
    });
    state.primeTargetMeta = merged.targetMeta;
    state.primePlanTargets = merged.primeTargets;
    state.primeRemovedTargets = merged.removedTargets;
    localStorage.setItem('wf_prime_plan_v1', JSON.stringify(state.primePlanTargets));
    localStorage.setItem('wf_prime_removed_v1', JSON.stringify(state.primeRemovedTargets));
    localStorage.setItem('wf_prime_target_meta_v1', JSON.stringify(state.primeTargetMeta));
  } catch {}
  if (supabaseClient) supabaseClient.notifyLocalMutation();
  if (supabaseClient?.isConnected()) supabaseClient.scheduleSync();
}

function populatePlannerSelect() {
  if (!elements.plannerSelect) return;
  const q = state.plannerQuery.trim().toLowerCase();
  const targetSet = new Set(state.primePlanTargets);
  const matchesQuery = (s) => !q || s.nameZh.toLowerCase().includes(q) || s.nameEn.toLowerCase().includes(q);
  const candidates = state.primeSetsCatalog.filter(s => !targetSet.has(s.id) && matchesQuery(s));

  if (candidates.length === 0) {
    const alreadyInPlan = q && state.primeSetsCatalog.some(s => targetSet.has(s.id) && matchesQuery(s));
    const emptyText = alreadyInPlan
      ? '已在下方收集计划中（已自动为你筛选）'
      : (q ? '未找到匹配的 Prime 装备' : '所有 Prime 装备已加入目标');
    elements.plannerSelect.innerHTML = `<option value="">${emptyText}</option>`;
    if (elements.plannerAddBtn) elements.plannerAddBtn.disabled = true;
    return;
  }

  elements.plannerSelect.innerHTML = candidates.slice(0, 80).map(s =>
    `<option value="${escapeHtml(s.id)}">${escapeHtml(s.nameZh)} (${escapeHtml(s.nameEn)} · ${s.parts.length}件)</option>`
  ).join('');
  if (elements.plannerAddBtn) elements.plannerAddBtn.disabled = false;
}

function savePrimeCraftedStates() {
  try {
    const devId = state.inventorySnapshot?.deviceId || '';
    const diskStates = JSON.parse(localStorage.getItem('wf_prime_crafted_v1') || '{}');
    const diskMetaRaw = JSON.parse(localStorage.getItem('wf_prime_crafted_meta_v1') || '{}');
    const diskMeta = normalizeCraftedMeta(diskMetaRaw, {
      fallbackStates: diskStates && typeof diskStates === 'object' ? diskStates : {},
      fallbackUpdatedAt: 0,
      fallbackDeviceId: ''
    });
    const localMeta = normalizeCraftedMeta(state.primeCraftedMeta, {
      fallbackStates: state.primeCraftedStates,
      fallbackUpdatedAt: Date.now(),
      fallbackDeviceId: devId
    });
    const merged = mergeCraftedMeta(localMeta, diskMeta, {
      localStates: state.primeCraftedStates,
      remoteStates: diskStates && typeof diskStates === 'object' ? diskStates : {}
    });
    state.primeCraftedMeta = merged.craftedMeta;
    state.primeCraftedStates = merged.craftedStates;
    localStorage.setItem('wf_prime_crafted_v1', JSON.stringify(state.primeCraftedStates));
    localStorage.setItem('wf_prime_crafted_meta_v1', JSON.stringify(state.primeCraftedMeta));
  } catch {}
  if (supabaseClient) supabaseClient.notifyLocalMutation();
  if (supabaseClient?.isConnected()) supabaseClient.scheduleSync();
}

function renderPrimePlanner() {
  if (!elements.plannerTargetsGrid) return;
  populatePlannerSelect();

  const summary = computePrimePlanSummary({
    targetSetIds: state.primePlanTargets,
    setsCatalog: state.primeSetsCatalog,
    inventorySnapshot: state.inventorySnapshot,
    craftedStates: state.primeCraftedStates,
    showOwnedAuto: state.plannerShowOwnedAuto,
    prices: state.prices,
    priceType: state.currentPriceType,
    onlyOwnedRelics: state.plannerOnlyOwnedRelics,
    obtainableOnly: state.plannerObtainableOnly,
    vendorRelics: state.liveVendorRelics
  });

  if (elements.plannerSummaryPill) {
    if (summary.targets.length > 0) {
      const nearNote = summary.nearCount > 0 ? ` · ${summary.nearCount} 套仅差 1 件` : '';
      elements.plannerSummaryPill.textContent = `${summary.targets.length} 套${nearNote} · 缺 ${summary.missingParts.length} 项`;
    } else {
      elements.plannerSummaryPill.textContent = '尚未添加目标';
    }
  }

  const plannerFilterQ = state.plannerQuery.trim().toLowerCase();
  const visibleTargets = plannerFilterQ
    ? summary.targets.filter(set =>
        set.nameZh.toLowerCase().includes(plannerFilterQ) ||
        set.nameEn.toLowerCase().includes(plannerFilterQ) ||
        set.parts.some(p => p.zhName.toLowerCase().includes(plannerFilterQ) || p.partLabel.toLowerCase().includes(plannerFilterQ))
      )
    : summary.targets;

  if (summary.targets.length === 0) {
    elements.plannerTargetsGrid.innerHTML = `
      <div class="planner-empty">
        可导入你的旧版 <code>Warframe库存-*.json</code>（点击下方「导入 JSON」即可自动识别），或在上方搜索添加 Prime 装备，系统将按缺件最少自动排序并支持 <code>已有/需求</code>（如 <code>1/2</code>）直接修改。
      </div>
    `;
  } else if (visibleTargets.length === 0) {
    elements.plannerTargetsGrid.innerHTML = `
      <div class="planner-empty">
        下方当前追踪列表中暂无匹配「<strong>${escapeHtml(state.plannerQuery.trim())}</strong>」的装备；如上方下拉框已匹配到该装备，直接点右侧「+ 加入目标」即可追踪。
      </div>
    `;
  } else {
    const craftedLabel = { '': '收集', crafted: '已制作', mastered: '已满级', xp_done: '已获得段位' };
    elements.plannerTargetsGrid.innerHTML = visibleTargets.map(set => {
      const pct = set.totalCount > 0 ? Math.round((set.ownedCount / set.totalCount) * 100) : 0;
      const statusText = set.craftedStatus === 'xp_done'
        ? '已获得段位经验'
        : (set.craftedStatus === 'mastered'
          ? '已满级'
          : (set.craftedStatus === 'crafted' ? '已制作' : (set.completed ? '部件已齐' : `${set.ownedCount}/${set.totalCount} · 缺 ${set.missingPieces} 件`)));
      const equipArtHtml = getEquipmentArtworkHtml(set);
      return `
        <div class="planner-target-card ${set.completed ? 'is-complete' : (set.nearComplete ? 'is-near' : '')} ${equipArtHtml ? 'has-art' : ''}">
          <div class="planner-card-shell">
            ${equipArtHtml ? `<div class="planner-art-box">${equipArtHtml}</div>` : ''}
            <div class="planner-card-main">
              <div class="planner-target-head">
                <div class="planner-target-title">
                  <strong>${escapeHtml(set.nameZh)}</strong>
                  <span class="planner-target-en">${escapeHtml(set.nameEn)}</span>
                </div>
                <div class="planner-target-right">
                  <select class="planner-status-btn planner-status-select status-${set.craftedStatus || 'collecting'}" data-planner-craft="${escapeHtml(set.id)}" aria-label="${escapeHtml(set.nameZh)} 收集状态" title="随时切换状态：收集中 / 已制作 / 已满级 / 已获得段位">
                    <option value="" ${!set.craftedStatus ? 'selected' : ''}>收集中</option>
                    <option value="crafted" ${set.craftedStatus === 'crafted' ? 'selected' : ''}>已制作</option>
                    <option value="mastered" ${set.craftedStatus === 'mastered' ? 'selected' : ''}>已满级</option>
                    <option value="xp_done" ${set.craftedStatus === 'xp_done' ? 'selected' : ''}>已获得段位</option>
                  </select>
                  <span class="planner-progress-text ${set.completed ? 'done' : (set.nearComplete ? 'near' : '')}">
                    ${statusText}
                  </span>
                  ${set.isExplicitTarget ? `<button type="button" class="planner-remove-btn" data-planner-remove="${escapeHtml(set.id)}" title="移出手动目标">×</button>` : ''}
                </div>
              </div>
              <div class="planner-progress-track"><div class="planner-progress-fill" style="width:${pct}%"></div></div>
              <div class="planner-parts-row">
                ${set.parts.map(p => `
                  <div class="planner-part-chip ${p.owned ? 'is-have' : 'is-need'}" title="${escapeHtml(p.zhName)}${p.price !== null ? ` · 参考价 ${p.price} 白金` : ''}（点名称查遗物，点数字改库存）">
                    <span class="planner-part-label planner-part-link" data-planner-open-item="${escapeHtml(p.itemKey)}">${escapeHtml(p.partLabel)}</span>
                    <input type="number" class="planner-qty-input" min="0" max="999" value="${p.qty}" data-planner-part-qty="${escapeHtml(p.itemKey)}" aria-label="${escapeHtml(p.zhName)} 拥有数量">
                    <span class="planner-req-sep">/${p.requiredCount}</span>
                    ${p.price !== null ? `<small>${p.price}${PLAT_ICON_HTML}</small>` : ''}
                  </div>
                `).join('')}
              </div>
            </div>
          </div>
        </div>
      `;
    }).join('');
  }

  // 搜索时同步联动下方的「缺件对应遗物推荐」与「裂缝结算缺件小抄」
  const visibleSetIds = plannerFilterQ ? new Set(visibleTargets.map(s => s.id)) : null;
  const filteredMissingParts = visibleSetIds
    ? summary.missingParts.filter(m => visibleSetIds.has(m.setId))
    : summary.missingParts;
  const filteredRelics = visibleSetIds
    ? summary.recommendedRelics
        .map(rel => {
          const matchingDrops = rel.drops.filter(d => visibleSetIds.has(d.setId));
          return matchingDrops.length > 0 ? { ...rel, drops: matchingDrops } : null;
        })
        .filter(Boolean)
    : summary.recommendedRelics;

  // 缺件对应遗物推荐
  if (elements.plannerRelicsList) {
    if (filteredMissingParts.length === 0) {
      const hasCraftedFiltered = plannerFilterQ && visibleTargets.some(s => s.craftedStatus);
      const emptyRelicMsg = hasCraftedFiltered
        ? '当前搜索的装备已标记为已制作/满级/已获得段位（已移出缺件）；把上方状态切回「收集中」，或直接点击部件名称即可查看全部掉落遗物。'
        : (plannerFilterQ
          ? '当前搜索的装备已集齐（无缺件）；可直接点击上方任意部件名称查看其掉落遗物。'
          : (summary.targets.length > 0 ? '所有追踪目标已集齐或已制作！' : '导入库存或添加目标装备后将自动列出对应遗物。'));
      elements.plannerRelicsList.innerHTML = `<p class="live-status">${emptyRelicMsg}</p>`;
    } else if (filteredRelics.length === 0) {
      elements.plannerRelicsList.innerHTML = `<p class="live-status">当前筛选条件下暂无匹配遗物，可取消「只看我有」或「仅可获取」。</p>`;
    } else {
      elements.plannerRelicsList.innerHTML = filteredRelics.slice(0, 30).map(rel => `
        <div class="planner-relic-row" data-planner-open-relic="${escapeHtml(rel.relicId)}">
          <div class="planner-relic-main">
            <span class="planner-relic-name">${escapeHtml(rel.relicZhName)}</span>
            <span class="badge ${rel.vendorLabel ? 'badge-gold' : (rel.unlisted ? 'badge-unlisted' : (!rel.vaulted ? 'badge-obtainable' : 'badge-vaulted'))}">
              ${rel.vendorLabel ? `${escapeHtml(rel.vendorLabel)}${rel.vendorCost ? ` · ${escapeHtml(rel.vendorCost)}` : ''}` : (rel.unlisted ? '特殊来源' : (!rel.vaulted ? '可获取' : '已入库'))}
            </span>
            ${rel.ownedTotal > 0 ? `<span class="badge badge-gold">我有 ×${rel.ownedTotal}</span>` : ''}
          </div>
          <div class="planner-relic-drops">
            ${rel.drops.map(d => `<span class="planner-drop-tag rarity-${d.rarity}">${escapeHtml(d.setNameZh)}·${escapeHtml(d.partLabel)}${d.missingQty > 1 ? ` 缺${d.missingQty}` : ''}${d.radiant ? ` (${d.radiant}%)` : ''}</span>`).join('')}
          </div>
        </div>
      `).join('');
    }
  }

  // 裂缝结算缺件小抄
  if (elements.plannerCheatsheetList) {
    if (filteredMissingParts.length === 0) {
      elements.plannerCheatsheetList.innerHTML = `<li class="live-status">${plannerFilterQ ? '当前筛选的装备没有缺件（若状态为已制作/已获得段位，可切回「收集中」）。' : (summary.targets.length > 0 ? '无缺件，开核桃可自由选高价部件！' : '导入库存或添加目标后将按市场价排序生成缺件小抄。')}</li>`;
    } else {
      elements.plannerCheatsheetList.innerHTML = filteredMissingParts.map(m => `
        <li class="planner-cheat-item" data-planner-open-item="${escapeHtml(m.itemKey)}">
          <span class="planner-cheat-name"><strong>${escapeHtml(m.setNameZh)}</strong> · ${escapeHtml(m.partLabel)} <small style="color:var(--gold-light)">(${m.qty}/${m.requiredCount})</small></span>
          <span class="planner-cheat-price">${m.price !== null ? `${m.price}${PLAT_ICON_HTML}` : '—'}</span>
        </li>
      `).join('');
    }
  }

  // 绑定动态事件
  elements.plannerTargetsGrid.querySelectorAll('[data-planner-remove]').forEach(btn => {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-planner-remove');
      state.primePlanTargets = state.primePlanTargets.filter(x => x !== id);
      if (id && !state.primeRemovedTargets.includes(id)) state.primeRemovedTargets.push(id);
      if (id) {
        state.primeTargetMeta = setTargetMetaState(state.primeTargetMeta, id, false, {
          deviceId: state.inventorySnapshot?.deviceId || ''
        });
      }
      savePrimePlanTargets();
      renderPrimePlanner();
    });
  });

  elements.plannerTargetsGrid.querySelectorAll('[data-planner-craft]').forEach(sel => {
    sel.addEventListener('change', () => {
      const id = sel.getAttribute('data-planner-craft');
      const next = sel.value || '';
      // 使用显式空字符串 + 逐装备版本元数据，确保云端同步时能正确退回“收集中”不被旧状态覆写
      state.primeCraftedStates[id] = next;
      state.primeCraftedMeta = setCraftedMetaState(state.primeCraftedMeta, id, next, {
        deviceId: state.inventorySnapshot?.deviceId || ''
      });
      savePrimeCraftedStates();
      renderPrimePlanner();
      const labelMap = { '': '收集中', crafted: '已制作', mastered: '已满级', xp_done: '已获得段位' };
      showToast(`已设为「${labelMap[next] || '收集中'}」`, 'info', 1600);
    });
  });

  elements.plannerTargetsGrid.querySelectorAll('[data-planner-part-qty]').forEach(inp => {
    inp.addEventListener('change', () => {
      const itemKey = inp.getAttribute('data-planner-part-qty');
      const nextQty = Math.max(0, Math.min(999, Math.floor(Number(inp.value) || 0)));
      mutateInventory((snap) => setEntryQuantity(snap, {
        kind: 'item',
        id: itemKey,
        variant: '',
        qty: nextQty,
        deviceLabel: detectDeviceLabel()
      }), { rerenderModal: false, rerenderGrid: false });
      renderInventoryView();
    });
  });

  elements.plannerTargetsGrid.querySelectorAll('[data-planner-open-item]').forEach(el => {
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      const itemKey = el.getAttribute('data-planner-open-item');
      if (itemKey) openItemModal(itemKey);
    });
  });

  elements.plannerRelicsList?.querySelectorAll('[data-planner-open-relic]').forEach(row => {
    row.addEventListener('click', () => {
      openRelicModal(row.getAttribute('data-planner-open-relic'));
    });
  });

  elements.plannerCheatsheetList?.querySelectorAll('[data-planner-open-item]').forEach(row => {
    row.addEventListener('click', () => {
      openItemModal(row.getAttribute('data-planner-open-item'));
    });
  });

  // 收集计划/制作状态或库存变更后，同步刷新仓库卖白金 vs 换金币决策助手
  renderDucatAdvisor();
}

function saveAdvisorConfig() {
  try {
    localStorage.setItem('wf_ducat_advisor_cfg_v1', JSON.stringify(state.advisorConfig));
  } catch {}
}

function syncAdvisorControlsUI() {
  const cfg = state.advisorConfig;
  if (elements.advisorThresholdInput && Number(elements.advisorThresholdInput.value) !== cfg.ducatPerPlatThreshold) {
    elements.advisorThresholdInput.value = String(cfg.ducatPerPlatThreshold);
  }
  if (elements.advisorMinPlatInput && Number(elements.advisorMinPlatInput.value) !== cfg.minSellPlat) {
    elements.advisorMinPlatInput.value = String(cfg.minSellPlat);
  }
  if (elements.advisorPriceTypeSelect && elements.advisorPriceTypeSelect.value !== cfg.priceType) {
    elements.advisorPriceTypeSelect.value = cfg.priceType;
  }
  if (elements.advisorProtectToggle) {
    elements.advisorProtectToggle.checked = Boolean(cfg.protectPlanParts);
  }
  if (elements.advisorPresetGroup) {
    elements.advisorPresetGroup.querySelectorAll('.advisor-preset-btn').forEach(btn => {
      btn.classList.toggle('active', btn.getAttribute('data-preset') === cfg.preset);
    });
  }
  if (elements.advisorTabs) {
    elements.advisorTabs.querySelectorAll('.advisor-tab-btn').forEach(btn => {
      const active = btn.getAttribute('data-tab') === state.advisorActiveTab;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
  }
  if (elements.advisorKpiGrid) {
    elements.advisorKpiGrid.querySelectorAll('.advisor-kpi-card').forEach(card => {
      card.classList.toggle('active', card.getAttribute('data-advisor-tab') === state.advisorActiveTab);
    });
  }
}

function renderAdvisorPartsTable(rows, mode) {
  if (!rows.length) {
    const emptyMap = {
      sell: '当前阈值下没有达到挂卖门槛的 Prime 部件（可调低「挂卖 ≥」白金或取消自用保护查看全部）。',
      ducats: '当前没有适合直接换金币的部件（可调低「金币比 ≥」阈值，或切换到「急缺金币」预设）。',
      watch: '当前没有处于中间观望区或被自用保护的 Prime 部件。'
    };
    return `<div class="advisor-empty">${emptyMap[mode] || '暂无匹配条目'}</div>`;
  }

  return `
    <div class="advisor-parts-table-wrap">
      <table class="advisor-parts-table">
        <thead>
          <tr>
            <th>Prime 部件</th>
            <th class="num-col">可处置数</th>
            <th class="num-col">WFM 单价</th>
            <th class="num-col">小计白金</th>
            <th class="num-col">杜卡德</th>
            <th class="num-col">金币/白金</th>
            <th class="action-col">快捷操作</th>
          </tr>
        </thead>
        <tbody>
          ${rows.map(row => {
            const dpText = row.ducatsPerPlat !== null ? `${row.ducatsPerPlat.toFixed(1)}` : '—';
            const dpClass = row.ducatsPerPlat === null
              ? 'dp-muted'
              : (row.ducatsPerPlat >= state.advisorConfig.ducatPerPlatThreshold ? 'dp-gold' : 'dp-plat');
            const setBadge = row.inSellSetNames && row.inSellSetNames.length > 0
              ? `<span class="advisor-set-hint-tag" title="该部件属于可成套卖/凑套的装备，单独卖出或换金币前请先确认">📦 可凑套: ${escapeHtml(row.inSellSetNames.slice(0, 2).join(' / '))}</span>`
              : '';
            const protectedNote = row.protectedQty > 0
              ? `<span class="advisor-protected-sub">已留 ${row.protectedQty} 自用</span>`
              : '';
            const safeSlug = /^[a-z0-9_]+$/.test(row.marketSlug || '') ? row.marketSlug : '';
            const wfmLink = safeSlug
              ? `<a class="advisor-wfm-link" href="https://warframe.market/items/${safeSlug}" target="_blank" rel="noopener noreferrer" title="去 warframe.market 查看挂单">WFM ↗</a>`
              : '';
            const deductLabel = mode === 'ducats' ? '已融 -1' : '已卖 -1';

            return `
              <tr>
                <td class="advisor-part-cell">
                  <button type="button" class="advisor-item-link" data-advisor-open-item="${escapeHtml(row.itemKey)}">
                    <span class="advisor-part-zh">${escapeHtml(row.zhName)}</span>
                    <span class="advisor-part-en">${escapeHtml(row.nameEn)}</span>
                  </button>
                  <div class="advisor-part-meta-row">
                    ${setBadge}
                    <span class="advisor-part-note">${escapeHtml(row.note || '')}</span>
                  </div>
                </td>
                <td class="num-col" data-label="可处置数">
                  <strong class="advisor-qty-num">×${row.availableQty}</strong>
                  ${protectedNote}
                </td>
                <td class="num-col" data-label="WFM 单价">
                  ${row.unitPlat !== null ? `<span class="plat-inline">${row.unitPlat}${PLAT_ICON_HTML}</span>` : '<span class="muted-val">暂无</span>'}
                </td>
                <td class="num-col" data-label="小计白金">
                  ${row.totalPlat !== null ? `<strong class="plat-inline">${row.totalPlat}${PLAT_ICON_HTML}</strong>` : '<span class="muted-val">—</span>'}
                </td>
                <td class="num-col" data-label="杜卡德">
                  <span class="ducat-val">${row.totalDucats}</span>
                  <span class="ducat-unit-sub">(${row.unitDucats}/件)</span>
                </td>
                <td class="num-col" data-label="金币/白金">
                  <span class="advisor-dp-pill ${dpClass}">${dpText} d/p</span>
                </td>
                <td class="action-col" data-label="操作">
                  <div class="advisor-row-actions">
                    ${wfmLink}
                    <button type="button" class="btn btn-xs btn-outline advisor-deduct-btn" data-advisor-deduct="${escapeHtml(row.itemKey)}" title="库存数量减 1 并自动同步云端">${deductLabel}</button>
                  </div>
                </td>
              </tr>
            `;
          }).join('')}
        </tbody>
      </table>
    </div>
  `;
}

function renderAdvisorSetsList(sets) {
  if (!sets.length) {
    return `<div class="advisor-empty">当前仓库暂未检测到「已成套」或「仅差 1 件」的 Prime 装备。继续收集或粘贴仓库截图导入即可自动识别。</div>`;
  }

  return `
    <div class="advisor-set-grid">
      ${sets.map(s => {
        const statusBadge = s.status === 'complete'
          ? `<span class="advisor-set-status is-complete">已成套${s.completeSetsCount > 1 ? ` ×${s.completeSetsCount}` : ''}</span>`
          : `<span class="advisor-set-status is-near">仅差 1 件 (${s.ownedPieces}/${s.requiredPieces})</span>`;
        const safeSetSlug = /^[a-z0-9_]+$/.test(s.setPriceSlug || '') ? s.setPriceSlug : '';
        const wfmSetLink = safeSetSlug
          ? `<a class="advisor-wfm-link" href="https://warframe.market/items/${safeSetSlug}" target="_blank" rel="noopener noreferrer">WFM 整套 ↗</a>`
          : '';
        const thirdLabel = s.status === 'near_complete' ? '补齐 1 件成本' : '整套杜卡德';
        const thirdVal = s.status === 'near_complete'
          ? (s.missingCost !== null ? `${s.missingCost}${PLAT_ICON_HTML}` : '暂无报价')
          : `${s.fullSetDucats} 金币`;
        const fourthLabel = s.status === 'near_complete' ? '凑套净入 / 溢价' : '整套金币/白金';
        const fourthVal = s.status === 'near_complete'
          ? (s.netFlipTotal !== null
            ? `${s.netFlipTotal}p ${s.netFlipGain !== null ? `(${s.netFlipGain >= 0 ? '+' : ''}${s.netFlipGain}p)` : ''}`
            : `${s.ownedDucats} 金币`)
          : (s.setDucatsPerPlat !== null ? `${s.setDucatsPerPlat.toFixed(1)} d/p` : '—');

        const partsHtml = (s.parts || []).map(p => {
          const owned = s.isCollectingSelfUse ? p.rawOwned : p.availOwned;
          const isMiss = owned < p.requiredCount;
          const priceStr = p.unitPrice !== null ? ` · ${p.unitPrice}p` : '';
          return `
            <button type="button" class="advisor-set-part-chip ${isMiss ? 'is-missing' : 'is-owned'}" data-advisor-open-item="${escapeHtml(p.itemKey)}" title="点击查看该部件遗物来源与行情">
              <span>${escapeHtml(p.partLabel)}</span>
              <span class="chip-qty">${owned}/${p.requiredCount}${priceStr}</span>
            </button>
          `;
        }).join('');

        return `
          <article class="advisor-set-card tone-${escapeHtml(s.verdictTone)}">
            <div class="advisor-set-head">
              <div class="advisor-set-title-wrap">
                <div class="advisor-set-title-row">
                  <strong class="advisor-set-name">${escapeHtml(s.nameZh)}</strong>
                  ${statusBadge}
                </div>
                <span class="advisor-set-en">${escapeHtml(s.nameEn)}</span>
              </div>
              <div class="advisor-set-verdict-col">
                <span class="advisor-verdict-pill tone-${escapeHtml(s.verdictTone)}">${escapeHtml(s.verdictLabel)}</span>
                ${wfmSetLink}
              </div>
            </div>

            <div class="advisor-set-metrics">
              <div class="advisor-metric-box">
                <span class="metric-label">整套 WFM 价</span>
                <strong class="metric-val">${s.setSellPrice !== null ? `${s.setSellPrice}${PLAT_ICON_HTML}` : '暂无'}</strong>
              </div>
              <div class="advisor-metric-box">
                <span class="metric-label">散件合计</span>
                <strong class="metric-val">${s.partsSellSum !== null ? `${s.partsSellSum}${PLAT_ICON_HTML}` : '暂无'}</strong>
              </div>
              <div class="advisor-metric-box">
                <span class="metric-label">${thirdLabel}</span>
                <strong class="metric-val">${thirdVal}</strong>
              </div>
              <div class="advisor-metric-box">
                <span class="metric-label">${fourthLabel}</span>
                <strong class="metric-val">${fourthVal}</strong>
              </div>
            </div>

            <p class="advisor-set-reason">${escapeHtml(s.reason)}</p>

            <div class="advisor-set-parts">${partsHtml}</div>
          </article>
        `;
      }).join('')}
    </div>
  `;
}

function renderAdvisorWatchAndProtected(watchRows, protectedRows) {
  let html = '';

  if (watchRows.length > 0) {
    html += `
      <div class="advisor-subsection">
        <div class="advisor-subsection-head">
          <h4>⚖️ 中间观望 / 缺价部件 (${watchRows.length} 种)</h4>
          <span>白金单价低于挂卖门槛但杜卡德也偏低，适合留着凑套或当 6 件打包垃圾卖</span>
        </div>
        ${renderAdvisorPartsTable(watchRows, 'watch')}
      </div>
    `;
  }

  if (protectedRows.length > 0) {
    html += `
      <div class="advisor-subsection">
        <div class="advisor-subsection-head">
          <h4>🛡️ 收集计划自用保护清单 (${protectedRows.length} 种 · 共 ${protectedRows.reduce((s, r) => s + r.protectedQty, 0)} 件)</h4>
          <span>这些部件属于你仍在「收集中」的装备，已自动避开防止误卖或误换金币（在下方收集计划切「已制作」即自动释放）</span>
        </div>
        <div class="advisor-protected-grid">
          ${protectedRows.map(r => `
            <button type="button" class="advisor-protected-chip" data-advisor-open-item="${escapeHtml(r.itemKey)}">
              <div class="prot-chip-top">
                <strong>${escapeHtml(r.zhName)}</strong>
                <span class="prot-qty-badge">保护 ${r.protectedQty} / 持有 ${r.ownedQty}</span>
              </div>
              <div class="prot-chip-sub">
                <span>归属: ${escapeHtml((r.setNames || []).join('、'))}</span>
                <span>${r.unitPlat !== null ? `${r.unitPlat}p · ` : ''}${r.unitDucats}金币</span>
              </div>
            </button>
          `).join('')}
        </div>
      </div>
    `;
  }

  if (!html) {
    return `<div class="advisor-empty">当前没有中间观望件或受保护自用件，所有 Prime 部件都已明确归入「卖白金」或「换金币」。</div>`;
  }
  return html;
}

function renderDucatAdvisor({ notify = false } = {}) {
  if (!elements.advisorListContainer || !state.items) return;

  syncAdvisorControlsUI();

  if (!state.primeSetsCatalog || state.primeSetsCatalog.length === 0) {
    state.primeSetsCatalog = buildPrimeSetsCatalog(state.items);
  }

  const cfg = state.advisorConfig;
  const analysis = analyzeWarehousePrimeParts({
    inventorySnapshot: state.inventorySnapshot,
    items: state.items,
    prices: state.prices,
    setsCatalog: state.primeSetsCatalog,
    targetSetIds: state.primePlanTargets,
    removedTargets: state.primeRemovedTargets,
    craftedStates: state.primeCraftedStates,
    showOwnedAuto: state.plannerShowOwnedAuto,
    priceType: cfg.priceType,
    ducatPerPlatThreshold: cfg.ducatPerPlatThreshold,
    minSellPlat: cfg.minSellPlat,
    protectPlanParts: cfg.protectPlanParts
  });

  state.lastAdvisorAnalysis = analysis;
  const s = analysis.summary;

  // 更新标题胶囊与 4 张 KPI 卡
  if (elements.advisorSummaryPill) {
    if (s.totalPrimePiecesScanned === 0) {
      elements.advisorSummaryPill.textContent = '仓库暂无 Prime 部件';
    } else {
      elements.advisorSummaryPill.textContent =
        `卖白金 ${s.totalSellPlat}p · 换金币 ${s.totalDissolveDucats} · 成套/差1件 ${s.totalSetAdviceCount} 套`;
    }
  }

  if (elements.advisorKpiSellVal) {
    elements.advisorKpiSellVal.innerHTML = `${s.totalSellPlat}${PLAT_ICON_HTML}`;
  }
  if (elements.advisorKpiSellSub) {
    elements.advisorKpiSellSub.textContent = `${s.sellPartTypes} 种 · 共 ${s.sellPartPieces} 件（高白金性价比）`;
  }
  if (elements.advisorKpiDucatVal) {
    elements.advisorKpiDucatVal.innerHTML = `${s.totalDissolveDucats.toLocaleString()} <small>金币</small>`;
  }
  if (elements.advisorKpiDucatSub) {
    const avgTxt = s.avgDissolveDucatPerPlat > 0 ? ` · 均 ${s.avgDissolveDucatPerPlat.toFixed(1)} d/p` : '';
    elements.advisorKpiDucatSub.textContent = `${s.dissolvePartTypes} 种 · 共 ${s.dissolvePartPieces} 件（舍弃 ${s.dissolveForgonePlat}p${avgTxt}）`;
  }
  if (elements.advisorKpiSetsVal) {
    elements.advisorKpiSetsVal.innerHTML = `${s.totalSetAdviceCount} <small>套</small>`;
  }
  if (elements.advisorKpiSetsSub) {
    elements.advisorKpiSetsSub.textContent = s.actionSetsCount > 0
      ? `其中 ${s.actionSetsCount} 套推荐成套卖或补 1 件凑套`
      : `可处置成套 ${s.completeSetsCount} 套 · 差 1 件 ${s.nearSetsCount} 套`;
  }
  if (elements.advisorKpiWatchVal) {
    elements.advisorKpiWatchVal.innerHTML = `${s.protectedPieces + s.watchPieces} <small>件</small>`;
  }
  if (elements.advisorKpiWatchSub) {
    elements.advisorKpiWatchSub.textContent = `自用保护 ${s.protectedPieces} 件 · 观望/缺价 ${s.watchPieces} 件`;
  }

  if (elements.advisorTabCountSell) elements.advisorTabCountSell.textContent = String(s.sellPartTypes);
  if (elements.advisorTabCountDucats) elements.advisorTabCountDucats.textContent = String(s.dissolvePartTypes);
  if (elements.advisorTabCountSets) elements.advisorTabCountSets.textContent = String(s.totalSetAdviceCount);
  if (elements.advisorTabCountWatch) elements.advisorTabCountWatch.textContent = String(s.watchPartTypes + s.protectedPartTypes);

  if (s.totalPrimePiecesScanned === 0) {
    elements.advisorListContainer.innerHTML = `
      <div class="advisor-empty">
        当前仓库中还没有已入库的 Prime 部件。你可以直接粘贴游戏仓库截图批量识别导入，或在上方遗物/搜索中给部件点「+ 入库」，即可一键区分卖白金与换金币！
      </div>
    `;
    if (notify) {
      showToast('仓库暂无 Prime 部件，请先导入截图或添加部件库存', 'info', 2400);
    }
    return;
  }

  // 按筛选词过滤当前 Tab
  const q = (state.advisorFilterQuery || '').trim().toLowerCase();
  const matchRow = (r) => {
    if (!q) return true;
    return (
      (r.zhName || '').toLowerCase().includes(q) ||
      (r.nameEn || '').toLowerCase().includes(q) ||
      (r.itemKey || '').toLowerCase().includes(q) ||
      (r.setNames || []).some(n => n.toLowerCase().includes(q))
    );
  };
  const matchSet = (st) => {
    if (!q) return true;
    return (
      (st.nameZh || '').toLowerCase().includes(q) ||
      (st.nameEn || '').toLowerCase().includes(q) ||
      (st.setId || '').toLowerCase().includes(q)
    );
  };

  const tab = state.advisorActiveTab;
  if (tab === 'sell') {
    elements.advisorListContainer.innerHTML = renderAdvisorPartsTable(analysis.sellPlat.filter(matchRow), 'sell');
  } else if (tab === 'ducats') {
    elements.advisorListContainer.innerHTML = renderAdvisorPartsTable(analysis.dissolveDucats.filter(matchRow), 'ducats');
  } else if (tab === 'sets') {
    elements.advisorListContainer.innerHTML = renderAdvisorSetsList(analysis.setAdvice.filter(matchSet));
  } else {
    elements.advisorListContainer.innerHTML = renderAdvisorWatchAndProtected(
      analysis.watchList.filter(matchRow),
      analysis.protectedList.filter(matchRow)
    );
  }

  if (notify) {
    showToast(
      `扫描完成：挂白金 ${s.sellPartPieces} 件(${s.totalSellPlat}p) · 换金币 ${s.dissolvePartPieces} 件(${s.totalDissolveDucats} 金币) · 成套/差1件 ${s.totalSetAdviceCount} 套`,
      'success',
      3200
    );
  }
}

function getActiveMissingPartsForExport() {
  const summary = computePrimePlanSummary({
    targetSetIds: state.primePlanTargets,
    setsCatalog: state.primeSetsCatalog,
    inventorySnapshot: state.inventorySnapshot,
    craftedStates: state.primeCraftedStates,
    showOwnedAuto: state.plannerShowOwnedAuto,
    prices: state.prices,
    priceType: state.currentPriceType,
    vendorRelics: state.liveVendorRelics
  });
  const q = state.plannerQuery.trim().toLowerCase();
  if (!q) return summary.missingParts;
  return summary.missingParts.filter(m =>
    m.setNameZh.toLowerCase().includes(q) ||
    m.setNameEn.toLowerCase().includes(q) ||
    m.zhName.toLowerCase().includes(q) ||
    m.partLabel.toLowerCase().includes(q)
  );
}

function openPlannerPopoutWindow() {
  const list = getActiveMissingPartsForExport();
  const win = window.open('', 'wf_fissure_cheatsheet', 'width=420,height=560,resizable=yes,scrollbars=yes');
  if (!win) {
    showToast('浏览器拦截了小窗，请允许本站弹出窗口或点击「复制清单」', 'warning');
    return;
  }
  const popoutPlatImg = `<img style="width:1.1em;height:1.1em;vertical-align:-0.18em;margin-left:3px" src="${escapeHtml(new URL('./css/Platinum.png', window.location.href).href)}" alt="白金">`;
  const rows = list.length
    ? list.map(m => `<li><span><strong>${escapeHtml(m.setNameZh)}</strong> · ${escapeHtml(m.partLabel)}</span><span class="p">${m.price !== null ? `${m.price}${popoutPlatImg}` : '—'}</span></li>`).join('')
    : '<li style="color:#9bb0bf">当前没有缺件。</li>';
  win.document.write(`<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><title>裂缝结算缺件小抄</title><style>body{margin:0;padding:14px;background:#0b1117;color:#ecf2f6;font:14px/1.5 system-ui,sans-serif}h1{font-size:15px;margin:0 0 10px;color:#f4dc9c}ul{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:6px}li{display:flex;justify-content:space-between;gap:8px;padding:7px 10px;background:#15212d;border:1px solid #263847;border-radius:7px}.p{color:#56ccf2;font-weight:700;white-space:nowrap}</style></head><body><h1>裂缝结算缺件小抄（共 ${list.length} 件，按白金降序）</h1><ul>${rows}</ul></body></html>`);
  win.document.close();
}

/**
 * 统一管理全站所有独立可折叠模块（记忆折叠状态 + 全部展开/折叠按钮）
 */
function setupCollapsibleModules() {
  const STORAGE_KEY = 'wf_collapsed_modules_v1';
  let saved = {};
  try {
    saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') || {};
  } catch {
    saved = {};
  }

  const persist = () => {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(saved)); } catch {}
  };

  document.querySelectorAll('details.collapsible-module[data-collapse-key]').forEach(det => {
    const key = det.getAttribute('data-collapse-key');
    if (key && typeof saved[key] === 'boolean') {
      det.open = !saved[key];
    }
    det.addEventListener('toggle', () => {
      if (!key) return;
      saved[key] = !det.open;
      persist();
    });
  });

  document.querySelectorAll('.btn-collapse-all[data-collapse-scope]').forEach(btn => {
    btn.addEventListener('click', () => {
      const scopeId = btn.getAttribute('data-collapse-scope');
      const shouldOpen = btn.getAttribute('data-collapse-action') === 'expand';
      const scopeEl = document.getElementById(scopeId);
      if (!scopeEl) return;
      scopeEl.querySelectorAll('details.collapsible-module[data-collapse-key]').forEach(det => {
        det.open = shouldOpen;
        const key = det.getAttribute('data-collapse-key');
        if (key) saved[key] = !shouldOpen;
      });
      persist();
    });
  });
}

/**
 * 复制文本到剪贴板
 */
async function copyToClipboard(text, successMsg = '已复制到剪贴板') {
  try {
    await navigator.clipboard.writeText(text);
    showToast(successMsg, 'success');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    showToast(successMsg, 'success');
  }
}

/**
 * 设置各类事件监听
 */
function setupEventListeners() {
  // 品牌标题与顶部云同步按钮 / 今日情报快捷按钮
  if (elements.siteBrandHome) {
    elements.siteBrandHome.addEventListener('click', () => {
      switchView('relics');
      if (window.location.hash.startsWith('#view=')) {
        history.replaceState(null, '', window.location.pathname);
      }
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
  }
  if (elements.headerSyncBtn) {
    elements.headerSyncBtn.addEventListener('click', () => {
      openAuthModal('code');
    });
  }
  if (elements.btnOpenAuthModal) {
    elements.btnOpenAuthModal.addEventListener('click', () => {
      openAuthModal('code');
    });
  }
  if (elements.authModalCloseBtn) {
    elements.authModalCloseBtn.addEventListener('click', closeAuthModal);
  }
  if (elements.authModal) {
    elements.authModal.addEventListener('click', (e) => {
      if (e.target === elements.authModal) closeAuthModal();
    });
    elements.authModal.querySelectorAll('.auth-tab-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const tab = btn.getAttribute('data-auth-tab');
        elements.authModal.querySelectorAll('.auth-tab-btn').forEach(b => {
          const active = b === btn;
          b.classList.toggle('active', active);
          b.setAttribute('aria-selected', String(active));
        });
        if (elements.authAccountForm) elements.authAccountForm.style.display = tab === 'account' ? 'flex' : 'none';
        if (elements.authCodePane) elements.authCodePane.style.display = tab === 'code' ? 'flex' : 'none';
        setAuthFeedback('');
      });
    });
  }

  // Supabase 账号密码登录
  if (elements.authAccountForm) {
    elements.authAccountForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!supabaseClient) return;
      const email = elements.authEmail?.value || '';
      const password = elements.authPassword?.value || '';
      setAuthFeedback('正在登录并拉取云库存…', 'info');
      try {
        await supabaseClient.signIn(email, password);
        setAuthFeedback('');
        closeAuthModal();
        switchView('inventory');
        history.replaceState(null, '', '#view=inventory');
        showToast('登录成功，已自动加载你的云库存', 'success');
      } catch (err) {
        setAuthFeedback(err.message || '登录失败', 'error');
      }
    });
  }

  // Supabase 账号密码注册
  if (elements.btnAuthSignup) {
    elements.btnAuthSignup.addEventListener('click', async () => {
      if (!supabaseClient) return;
      const email = elements.authEmail?.value || '';
      const password = elements.authPassword?.value || '';
      setAuthFeedback('正在注册账号…', 'info');
      try {
        const res = await supabaseClient.signUp(email, password);
        if (res.signedIn) {
          setAuthFeedback('');
          closeAuthModal();
          switchView('inventory');
          history.replaceState(null, '', '#view=inventory');
          showToast('注册并登录成功，云库存已开启', 'success');
        } else {
          setAuthFeedback(`注册成功！请前往 ${res.email} 查收确认邮件后再登录。`, 'success');
        }
      } catch (err) {
        setAuthFeedback(err.message || '注册失败', 'error');
      }
    });
  }

  // 输入同步码看库存（兼容 Supabase 同步码 + WFGIST1 / WFSYNC1 一键口令）
  if (elements.btnAuthCodeConnect) {
    elements.btnAuthCodeConnect.addEventListener('click', async () => {
      const code = (elements.authCodeInput?.value || '').trim();
      if (!code) {
        setAuthFeedback('请输入 16 位同步码（WF-XXXX-XXXX-XXXX-XXXX）或连接口令', 'error');
        return;
      }
      setAuthFeedback('正在校验并拉取云库存…', 'info');
      try {
        if (/^WF(GIST|SYNC)1-/i.test(code) || (!supabaseClient?.isConfigured() && syncManager?.getState()?.endpoint)) {
          await syncManager.connectWithCode(code);
        } else {
          await supabaseClient.connectWithCode(code);
        }
        setAuthFeedback('');
        closeAuthModal();
        switchView('inventory');
        history.replaceState(null, '', '#view=inventory');
        showToast('同步码连接成功，已加载云库存', 'success');
      } catch (err) {
        setAuthFeedback(err.message || '连接同步码失败', 'error');
      }
    });
  }

  // 一键生成新同步码
  if (elements.btnAuthCodeCreate) {
    elements.btnAuthCodeCreate.addEventListener('click', async () => {
      if (!supabaseClient) return;
      setAuthFeedback('正在生成专属同步码并创建云库存…', 'info');
      try {
        const res = await supabaseClient.createCodeVault();
        setAuthFeedback(`专属同步码已生成：${res.recoveryCode}（请妥善保存，换设备输入即可看库存）`, 'success');
        showToast('已生成同步码并上传云库存', 'gold');
      } catch (err) {
        setAuthFeedback(err.message || '生成同步码失败', 'error');
      }
    });
  }

  if (elements.btnAuthCopyCode) {
    elements.btnAuthCopyCode.addEventListener('click', () => {
      const code = supabaseClient?.getState()?.recoveryCode;
      if (code) copyToClipboard(code, '已复制同步码，请妥善保存');
    });
  }
  if (elements.btnAuthGotoInventory) {
    elements.btnAuthGotoInventory.addEventListener('click', () => {
      closeAuthModal();
      switchView('inventory');
      history.replaceState(null, '', '#view=inventory');
    });
  }
  if (elements.btnAuthSyncNow) {
    elements.btnAuthSyncNow.addEventListener('click', async () => {
      if (!supabaseClient?.isConnected()) return;
      try {
        await supabaseClient.syncNow({ pushIfNew: true });
        showToast('已与云端完成最新同步', 'success');
      } catch (err) {
        setAuthFeedback(err.message || '同步失败', 'error');
      }
    });
  }
  if (elements.btnAuthSignout) {
    elements.btnAuthSignout.addEventListener('click', async () => {
      await supabaseClient?.signOut();
      setAuthFeedback('已退出登录（本机已有库存已保留）', 'info');
      showToast('已退出登录', 'info');
    });
  }
  if (elements.btnAuthSaveSb) {
    elements.btnAuthSaveSb.addEventListener('click', () => {
      const url = (elements.authSbUrl?.value || '').trim();
      const key = (elements.authSbKey?.value || '').trim();
      if (!url || !key) {
        setAuthFeedback('请同时填写 Supabase Project URL 和 Anon Key', 'error');
        return;
      }
      supabaseClient?.setCustomConfig(url, key);
      if (elements.authSbConfigDetails) elements.authSbConfigDetails.open = false;
      setAuthFeedback('Supabase 连接已保存，现在可以注册/登录账号或输入同步码了！', 'success');
    });
  }
  if (elements.btnAuthClearSb) {
    elements.btnAuthClearSb.addEventListener('click', () => {
      supabaseClient?.setCustomConfig('', '');
      if (elements.authSbUrl) elements.authSbUrl.value = supabaseClient?.getUrl() || '';
      if (elements.authSbKey) elements.authSbKey.value = '';
      setAuthFeedback('已恢复默认配置', 'info');
    });
  }
  if (elements.telemetryLiveBtn) {
    elements.telemetryLiveBtn.addEventListener('click', () => {
      if (state.activeView === 'live') {
        switchView('relics');
        if (window.location.hash.startsWith('#view=')) {
          history.replaceState(null, '', window.location.pathname);
        }
      } else {
        switchView('live');
        history.replaceState(null, '', '#view=live');
      }
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
  }

  // 顶部分类导航切换（全站同页切换，保持顶部栏、全局搜索与弹窗一致，并保留 #view= 刷新不丢页）
  elements.mainNav.querySelectorAll('.nav-tab-btn[data-view]').forEach(btn => {
    btn.addEventListener('click', () => {
      const v = btn.getAttribute('data-view');
      switchView(v);
      if (v && v !== 'relics') {
        history.replaceState(null, '', `#view=${v}`);
      } else if (window.location.hash.startsWith('#view=')) {
        history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
      }
    });
  });

  // 支持浏览器前进/后退切换视图
  window.addEventListener('hashchange', handleHashRouting);

  // 当前列表快速筛选
  if (elements.inlineFilterInput) {
    elements.inlineFilterInput.addEventListener('input', (e) => {
      state.inlineQuery = e.target.value || '';
      state.modsDisplayLimit = PAGE_STEP_MODS;
      state.sourcesDisplayLimit = PAGE_STEP_SOURCES;
      renderCurrentView();
    });
  }

  // 卡片 / 紧凑列表布局切换
  if (elements.layoutToggle) {
    elements.layoutToggle.querySelectorAll('.layout-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const nextLayout = btn.getAttribute('data-layout') === 'list' ? 'list' : 'grid';
        state.viewLayout = nextLayout;
        try { localStorage.setItem('wf_view_layout', nextLayout); } catch {}
        renderCurrentView();
      });
    });
  }

  // 融合紫卡行情条：仅看紫卡 / 收起展开（点击整条标题栏也可折叠，状态持久化）
  try {
    const savedMap = JSON.parse(localStorage.getItem('wf_collapsed_modules_v1') || '{}');
    if (savedMap['mod-riven-strip'] === true) state.rivenStripCollapsed = true;
  } catch {}

  const toggleRivenStrip = () => {
    state.rivenStripCollapsed = !state.rivenStripCollapsed;
    if (elements.rivenMergedStrip) {
      elements.rivenMergedStrip.classList.toggle('is-collapsed', state.rivenStripCollapsed);
    }
    if (elements.rivenStripToggleBtn) {
      elements.rivenStripToggleBtn.textContent = state.rivenStripCollapsed ? '展开' : '收起';
    }
    try {
      const saved = JSON.parse(localStorage.getItem('wf_collapsed_modules_v1') || '{}');
      saved['mod-riven-strip'] = state.rivenStripCollapsed;
      localStorage.setItem('wf_collapsed_modules_v1', JSON.stringify(saved));
    } catch {}
  };

  if (elements.rivenStripFocusBtn) {
    elements.rivenStripFocusBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      state.currentModRarity = 'riven';
      if (elements.modRarityFilters) {
        elements.modRarityFilters.querySelectorAll('.tier-btn').forEach(b => {
          b.classList.toggle('active', b.getAttribute('data-mrarity') === 'riven');
        });
      }
      renderCurrentView();
    });
  }
  if (elements.rivenStripToggleBtn) {
    elements.rivenStripToggleBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleRivenStrip();
    });
  }
  const rivenStripHeader = elements.rivenMergedStrip?.querySelector('.riven-strip-header');
  if (rivenStripHeader) {
    rivenStripHeader.style.cursor = 'pointer';
    rivenStripHeader.addEventListener('click', toggleRivenStrip);
  }

  // 全站独立模块折叠状态持久化 + 一键全部展开/折叠
  setupCollapsibleModules();

  // 遗物模式切换
  elements.modeTabs.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      elements.modeTabs.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      state.currentMode = btn.getAttribute('data-mode');
      renderCurrentView();
    });
  });

  // A3: 特殊来源安魂遗物开关
  elements.unlistedToggle.addEventListener('change', (e) => {
    state.includeUnlisted = e.target.checked;
    renderCurrentView();
  });

  // 只看已拥有开关
  if (elements.ownedOnlyToggle) {
    elements.ownedOnlyToggle.addEventListener('change', (e) => {
      state.ownedOnly = e.target.checked;
      renderCurrentView();
    });
  }

  // 来源奖励分类切换
  elements.sourceCatTabs.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      elements.sourceCatTabs.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      state.currentSourceCat = btn.getAttribute('data-scat');
      state.sourcesDisplayLimit = PAGE_STEP_SOURCES;
      renderCurrentView();
    });
  });

  // 遗物纪元筛选
  elements.tierFilters.querySelectorAll('.tier-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      elements.tierFilters.querySelectorAll('.tier-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      state.currentTier = btn.getAttribute('data-tier');
      renderCurrentView();
    });
  });

  // 来源类型筛选
  elements.sourceTypeFilters.querySelectorAll('.tier-btn[data-stype]').forEach(btn => {
    btn.addEventListener('click', () => {
      elements.sourceTypeFilters.querySelectorAll('.tier-btn[data-stype]').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      state.currentSourceType = btn.getAttribute('data-stype');
      state.sourcesDisplayLimit = PAGE_STEP_SOURCES;
      renderCurrentView();
    });
  });

  // PvP 切换按钮
  if (elements.pvpFilterBtn) {
    elements.pvpFilterBtn.addEventListener('click', () => {
      const updated = togglePvpFilter(state);
      state.sourcePvpOnly = updated.sourcePvpOnly;
      state.sourceHistoricalOnly = updated.sourceHistoricalOnly;
      state.sourcesDisplayLimit = PAGE_STEP_SOURCES;
      elements.pvpFilterBtn.classList.toggle('active', state.sourcePvpOnly);
      elements.pvpFilterBtn.classList.toggle('pvp-active', state.sourcePvpOnly);
      if (elements.historicalFilterBtn) {
        elements.historicalFilterBtn.classList.toggle('active', state.sourceHistoricalOnly);
      }
      renderCurrentView();
    });
  }

  // 历史活动切换按钮
  if (elements.historicalFilterBtn) {
    elements.historicalFilterBtn.addEventListener('click', () => {
      const updated = toggleHistoricalFilter(state);
      state.sourceHistoricalOnly = updated.sourceHistoricalOnly;
      state.sourcePvpOnly = updated.sourcePvpOnly;
      state.sourcesDisplayLimit = PAGE_STEP_SOURCES;
      elements.historicalFilterBtn.classList.toggle('active', state.sourceHistoricalOnly);
      if (elements.pvpFilterBtn) {
        elements.pvpFilterBtn.classList.toggle('active', state.sourcePvpOnly);
        elements.pvpFilterBtn.classList.toggle('pvp-active', state.sourcePvpOnly);
      }
      renderCurrentView();
    });
  }

  // Mod 稀有度筛选
  elements.modRarityFilters.querySelectorAll('.tier-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      elements.modRarityFilters.querySelectorAll('.tier-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      state.currentModRarity = btn.getAttribute('data-mrarity');
      state.modsDisplayLimit = PAGE_STEP_MODS;
      renderCurrentView();
    });
  });

  // 加载更多按钮
  if (elements.loadMoreBtn) {
    elements.loadMoreBtn.addEventListener('click', () => {
      if (state.activeView === 'mods') {
        state.modsDisplayLimit += PAGE_STEP_MODS;
      } else if (state.activeView === 'sources') {
        state.sourcesDisplayLimit += PAGE_STEP_SOURCES;
      }
      renderCurrentView();
    });
  }

  // 排序下拉
  elements.sortSelect.addEventListener('change', (e) => {
    const val = e.target.value;
    if (state.activeView === 'relics') state.currentRelicSort = val;
    else if (state.activeView === 'arcanes') state.currentArcaneSort = val;
    else if (state.activeView === 'mods') state.currentModSort = val;
    else if (state.activeView === 'sources') state.currentSourceSort = val;
    renderCurrentView();
  });

  // 价格基准切换 (最低卖价 / 最高收购价)
  elements.priceModeToggle.addEventListener('change', (e) => {
    state.currentPriceType = e.target.checked ? 'buyMax' : 'sellMin';
    elements.priceModeLabel.textContent = e.target.checked ? '最高买价' : '最低卖价';
    renderCurrentView();
    if (state.activeModal) reopenActiveModal();
  });

  // 搜索框获得焦点时静默预热搜索索引，避免首次输入等待
  elements.searchInput.addEventListener('focus', () => {
    ensureDatasetLoaded('searchIndex');
  });
  // 搜索输入与键盘快捷键
  elements.searchInput.addEventListener('input', handleSearchInput);

  // Prime 收集计划与缺件小抄交互（同时实时筛选下方卡片与上方添加下拉框）
  if (elements.plannerSearchInput) {
    elements.plannerSearchInput.addEventListener('input', (e) => {
      state.plannerQuery = e.target.value || '';
      renderPrimePlanner();
    });
  }
  if (elements.plannerAddBtn) {
    elements.plannerAddBtn.addEventListener('click', () => {
      const id = elements.plannerSelect?.value;
      if (!id || state.primePlanTargets.includes(id)) return;
      state.primePlanTargets.unshift(id);
      state.primeRemovedTargets = state.primeRemovedTargets.filter(x => x !== id);
      state.primeTargetMeta = setTargetMetaState(state.primeTargetMeta, id, true, {
        deviceId: state.inventorySnapshot?.deviceId || ''
      });
      savePrimePlanTargets();
      renderPrimePlanner();
      showToast('已加入 Prime 收集计划', 'success', 1600);
    });
  }
  if (elements.plannerAutoOwnedToggle) {
    elements.plannerAutoOwnedToggle.checked = state.plannerShowOwnedAuto;
    elements.plannerAutoOwnedToggle.addEventListener('change', (e) => {
      state.plannerShowOwnedAuto = e.target.checked;
      try { localStorage.setItem('wf_planner_auto_owned_v1', String(state.plannerShowOwnedAuto)); } catch {}
      renderPrimePlanner();
    });
  }
  if (elements.plannerOnlyOwnedRelics) {
    elements.plannerOnlyOwnedRelics.addEventListener('change', (e) => {
      state.plannerOnlyOwnedRelics = e.target.checked;
      renderPrimePlanner();
    });
  }
  if (elements.plannerObtainableOnly) {
    elements.plannerObtainableOnly.addEventListener('change', (e) => {
      state.plannerObtainableOnly = e.target.checked;
      renderPrimePlanner();
    });
  }
  if (elements.plannerCopyBtn) {
    elements.plannerCopyBtn.addEventListener('click', () => {
      const list = getActiveMissingPartsForExport();
      if (!list.length) {
        showToast('当前没有缺件可复制', 'info');
        return;
      }
      const text = list.map(m => `${m.setNameZh} · ${m.partLabel}${m.price !== null ? ` (${m.price}p)` : ''}`).join('\n');
      copyToClipboard(text, `已复制 ${list.length} 项缺件小抄`);
    });
  }
  if (elements.plannerPopoutBtn) {
    elements.plannerPopoutBtn.addEventListener('click', openPlannerPopoutWindow);
  }

  // 仓库 P 部件决策助手（卖白金 vs 换金币 & 成套分析）交互绑定
  if (elements.advisorScanBtn) {
    elements.advisorScanBtn.addEventListener('click', () => {
      if (elements.ducatAdvisorModule) elements.ducatAdvisorModule.open = true;
      renderDucatAdvisor({ notify: true });
    });
  }
  if (elements.advisorPresetGroup) {
    elements.advisorPresetGroup.addEventListener('click', (e) => {
      const btn = e.target.closest('.advisor-preset-btn');
      if (!btn) return;
      const presetId = btn.getAttribute('data-preset');
      const preset = DUCAT_PRESETS[presetId];
      if (!preset) return;
      state.advisorConfig.preset = preset.id;
      state.advisorConfig.ducatPerPlatThreshold = preset.ducatPerPlatThreshold;
      state.advisorConfig.minSellPlat = preset.minSellPlat;
      saveAdvisorConfig();
      renderDucatAdvisor();
    });
  }
  if (elements.advisorThresholdInput) {
    elements.advisorThresholdInput.addEventListener('change', (e) => {
      const val = Math.max(1, Math.min(50, Math.round(Number(e.target.value) || 10)));
      state.advisorConfig.ducatPerPlatThreshold = val;
      state.advisorConfig.preset = 'custom';
      saveAdvisorConfig();
      renderDucatAdvisor();
    });
  }
  if (elements.advisorMinPlatInput) {
    elements.advisorMinPlatInput.addEventListener('change', (e) => {
      const val = Math.max(1, Math.min(200, Math.round(Number(e.target.value) || 10)));
      state.advisorConfig.minSellPlat = val;
      state.advisorConfig.preset = 'custom';
      saveAdvisorConfig();
      renderDucatAdvisor();
    });
  }
  if (elements.advisorPriceTypeSelect) {
    elements.advisorPriceTypeSelect.addEventListener('change', (e) => {
      state.advisorConfig.priceType = e.target.value === 'buyMax' ? 'buyMax' : 'sellMin';
      saveAdvisorConfig();
      renderDucatAdvisor();
    });
  }
  if (elements.advisorProtectToggle) {
    elements.advisorProtectToggle.addEventListener('change', (e) => {
      state.advisorConfig.protectPlanParts = Boolean(e.target.checked);
      saveAdvisorConfig();
      renderDucatAdvisor();
    });
  }
  if (elements.advisorKpiGrid) {
    elements.advisorKpiGrid.addEventListener('click', (e) => {
      const card = e.target.closest('[data-advisor-tab]');
      if (!card) return;
      state.advisorActiveTab = card.getAttribute('data-advisor-tab') || 'sell';
      renderDucatAdvisor();
    });
  }
  if (elements.advisorTabs) {
    elements.advisorTabs.addEventListener('click', (e) => {
      const btn = e.target.closest('.advisor-tab-btn');
      if (!btn) return;
      state.advisorActiveTab = btn.getAttribute('data-tab') || 'sell';
      renderDucatAdvisor();
    });
  }
  if (elements.advisorFilterInput) {
    elements.advisorFilterInput.addEventListener('input', (e) => {
      state.advisorFilterQuery = e.target.value || '';
      renderDucatAdvisor();
    });
  }
  if (elements.advisorCopyBtn) {
    elements.advisorCopyBtn.addEventListener('click', () => {
      const analysis = state.lastAdvisorAnalysis;
      if (!analysis) return;
      const mode = state.advisorActiveTab === 'watch' ? 'sell' : state.advisorActiveTab;
      const text = formatAdvisorCopyText(analysis, mode);
      const labelMap = { sell: 'WFM 挂卖清单', ducats: '中继站换金币清单', sets: '成套/差1件决策清单' };
      copyToClipboard(text, `已复制「${labelMap[mode] || '清单'}」到剪贴板`);
    });
  }
  if (elements.advisorListContainer) {
    elements.advisorListContainer.addEventListener('click', (e) => {
      const deductBtn = e.target.closest('[data-advisor-deduct]');
      if (deductBtn) {
        e.stopPropagation();
        const itemKey = deductBtn.getAttribute('data-advisor-deduct');
        if (!itemKey) return;
        const itemObj = state.items?.[itemKey];
        mutateInventory((snap) => adjustEntryQuantity(snap, {
          kind: 'item',
          id: itemKey,
          variant: '',
          delta: -1,
          deviceLabel: detectDeviceLabel()
        }), { rerenderModal: false, rerenderGrid: false });
        showToast(`已扣减 1 件「${itemObj?.zhName || itemKey}」`, 'info', 1800);
        return;
      }
      const openBtn = e.target.closest('[data-advisor-open-item]');
      if (openBtn) {
        const itemKey = openBtn.getAttribute('data-advisor-open-item');
        if (itemKey) openItemModal(itemKey);
      }
    });
  }
  elements.searchInput.addEventListener('keydown', (e) => {
    if (!elements.searchDropdown.classList.contains('active')) return;
    const cands = Array.from(elements.searchDropdown.querySelectorAll('.search-item-candidate'));
    if (cands.length === 0) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      state.searchSelectedIdx = (state.searchSelectedIdx + 1) % cands.length;
      cands.forEach((c, i) => c.classList.toggle('selected', i === state.searchSelectedIdx));
      cands[state.searchSelectedIdx]?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      state.searchSelectedIdx = (state.searchSelectedIdx - 1 + cands.length) % cands.length;
      cands.forEach((c, i) => c.classList.toggle('selected', i === state.searchSelectedIdx));
      cands[state.searchSelectedIdx]?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const target = cands[state.searchSelectedIdx >= 0 ? state.searchSelectedIdx : 0];
      openSearchCandidate(target);
    }
  });

  elements.searchClearBtn.addEventListener('click', () => {
    elements.searchInput.value = '';
    elements.searchClearBtn.style.display = 'none';
    if (elements.searchShortcutHint) elements.searchShortcutHint.style.display = '';
    elements.searchDropdown.classList.remove('active');
  });

  document.addEventListener('click', (e) => {
    if (!e.target.closest('.search-wrapper')) {
      elements.searchDropdown.classList.remove('active');
    }
  });

  // 弹窗关闭事件
  elements.modalCloseBtn.addEventListener('click', closeModal);
  elements.detailModal.addEventListener('click', (e) => {
    if (e.target === elements.detailModal) closeModal();
  });

  // 使用指南弹窗事件
  if (elements.btnOpenGuideModal) {
    elements.btnOpenGuideModal.addEventListener('click', openGuideModal);
  }
  if (elements.guideModalCloseBtn) {
    elements.guideModalCloseBtn.addEventListener('click', closeGuideModal);
  }
  if (elements.guideModal) {
    elements.guideModal.addEventListener('click', (e) => {
      if (e.target === elements.guideModal) closeGuideModal();
    });
  }
  if (elements.btnGuideGotoInventory) {
    elements.btnGuideGotoInventory.addEventListener('click', () => {
      closeGuideModal();
      switchView('inventory');
    });
  }
  if (elements.btnGuideOpenSync) {
    elements.btnGuideOpenSync.addEventListener('click', () => {
      closeGuideModal();
      openAuthModal();
    });
  }

  document.addEventListener('keydown', (e) => {
    // 全局 "/" 或 Ctrl+K / Cmd+K 聚焦搜索框
    const tag = document.activeElement?.tagName;
    const isEditing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
    if (((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') || (!isEditing && e.key === '/')) {
      e.preventDefault();
      elements.searchInput.focus();
      elements.searchInput.select();
      return;
    }

    if (e.key === 'Escape') {
      if (elements.guideModal?.classList.contains('active')) {
        closeGuideModal();
      } else if (elements.authModal?.classList.contains('active')) {
        closeAuthModal();
      } else if (elements.detailModal.classList.contains('active')) {
        closeModal();
      } else if (elements.searchDropdown.classList.contains('active')) {
        elements.searchDropdown.classList.remove('active');
      }
    }
  });

  window.addEventListener('popstate', handleHashRouting);

  // =========================================================================
  // 云同步面板交互绑定
  // =========================================================================
  if (elements.btnCreateVault) {
    elements.btnCreateVault.addEventListener('click', async () => {
      elements.btnCreateVault.disabled = true;
      try {
        state.showFullRecoveryCode = true;
        const customEp = elements.inputWorkerEndpoint?.value?.trim() || undefined;
        const res = await syncManager.createNewCloudVault({ customEndpoint: customEp });
        if (res.needsEndpoint) {
          showToast(`已生成恢复码 ${res.recoveryCode}，请配置云端节点或 Gist 激活远端存储`, 'gold', 4000);
        } else {
          showToast(`✨ 云同步已开启！请保存你的专属恢复码`, 'success', 3800);
        }
      } catch (err) {
        showToast(err.message || '开启云同步失败', 'error', 3800);
      } finally {
        elements.btnCreateVault.disabled = false;
      }
    });
  }

  if (elements.btnConnectVault) {
    elements.btnConnectVault.addEventListener('click', async () => {
      const codeInput = elements.inputConnectCode?.value?.trim() || '';
      if (!codeInput) {
        showToast('请先输入恢复码或手机连接口令', 'error');
        return;
      }
      elements.btnConnectVault.disabled = true;
      try {
        const customEp = elements.inputWorkerEndpoint?.value?.trim() || undefined;
        const res = await syncManager.connectWithCode(codeInput, { customEndpoint: customEp });
        elements.inputConnectCode.value = '';
        if (res.needsEndpoint) {
          showToast('恢复码校验通过！请在下方填入云端服务节点地址以拉取库存', 'gold', 4000);
        } else {
          const val = calculateInventoryValuation(state.inventorySnapshot, state.catalogLookup, state.prices);
          showToast(`☁️ 连接成功！当前云库存共 ${val.totalPieces} 件藏品`, 'success', 3500);
          renderInventoryView();
        }
      } catch (err) {
        showToast(err.message || '恢复码连接失败', 'error', 4000);
      } finally {
        elements.btnConnectVault.disabled = false;
      }
    });
  }

  if (elements.btnToggleCodeMask) {
    elements.btnToggleCodeMask.addEventListener('click', () => {
      state.showFullRecoveryCode = !state.showFullRecoveryCode;
      renderSyncStatusUI(syncManager.getState());
    });
  }

  if (elements.btnCopyCode) {
    elements.btnCopyCode.addEventListener('click', () => {
      const st = syncManager.getState();
      const text = st.provider === 'gist' ? st.portableToken : st.recoveryCode;
      if (text) copyToClipboard(text, '🔑 恢复码已复制，请妥善保存！');
    });
  }

  if (elements.btnCopyPortableToken) {
    elements.btnCopyPortableToken.addEventListener('click', () => {
      const st = syncManager.getState();
      if (st.portableToken) {
        copyToClipboard(st.portableToken, '📱 已复制手机一键连接口令！在手机打开网站粘贴即可同步');
      }
    });
  }

  const triggerManualSync = async () => {
    try {
      if (supabaseClient?.isConnected()) {
        await supabaseClient.syncNow({ pushIfNew: true });
      } else {
        await syncManager.syncNow({ pushIfNew: true });
      }
      renderInventoryView();
      showToast('☁️ 已与云端完成双向同步', 'success', 2200);
    } catch (err) {
      showToast(err.message || '同步失败', 'error', 3500);
    }
  };

  if (elements.btnSyncNow) elements.btnSyncNow.addEventListener('click', triggerManualSync);
  if (elements.invQuickSyncBtn) elements.invQuickSyncBtn.addEventListener('click', triggerManualSync);

  if (elements.btnDisconnectSync) {
    elements.btnDisconnectSync.addEventListener('click', () => {
      syncManager.disconnect();
      state.showFullRecoveryCode = false;
      showToast('已断开本机的云同步绑定（本地库存仍完整保留）');
    });
  }

  if (elements.btnSaveEndpoint) {
    elements.btnSaveEndpoint.addEventListener('click', () => {
      const ep = elements.inputWorkerEndpoint?.value?.trim() || '';
      syncManager.setEndpoint(ep);
      showToast(ep ? '已保存 Cloudflare Worker 同步服务地址' : '已清除自定义服务地址', 'success');
    });
  }

  if (elements.btnConnectGist) {
    elements.btnConnectGist.addEventListener('click', async () => {
      const token = elements.inputGistToken?.value?.trim() || '';
      if (!token) {
        showToast('请先粘贴包含 gist 权限的 GitHub Token', 'error');
        return;
      }
      elements.btnConnectGist.disabled = true;
      try {
        await syncManager.setupGistVault({ gistToken: token });
        elements.inputGistToken.value = '';
        showToast('✨ GitHub Gist 免服务器云同步已激活！可点击复制手机连接口令绑手机', 'success', 4000);
      } catch (err) {
        showToast(err.message || '启用 Gist 同步失败', 'error', 4000);
      } finally {
        elements.btnConnectGist.disabled = false;
      }
    });
  }

  // JSON 本地导出 / 导入兜底（P2-01：完整备份含墓碑、目标与制作状态元数据；导入区分完整恢复与合并）
  const exportInventoryJsonFile = () => {
    const exportPayload = createBackupPayload({
      snapshot: state.inventorySnapshot,
      primeTargets: state.primePlanTargets,
      targetMeta: normalizeTargetMeta(state.primeTargetMeta, {
        fallbackTargets: state.primePlanTargets,
        fallbackRemoved: state.primeRemovedTargets,
        fallbackUpdatedAt: state.inventorySnapshot?.updatedAt || 0,
        fallbackDeviceId: state.inventorySnapshot?.deviceId || ''
      }),
      craftedStates: state.primeCraftedStates,
      craftedMeta: normalizeCraftedMeta(state.primeCraftedMeta, {
        fallbackStates: state.primeCraftedStates,
        fallbackUpdatedAt: state.inventorySnapshot?.updatedAt || 0,
        fallbackDeviceId: state.inventorySnapshot?.deviceId || ''
      })
    });
    const dataStr = JSON.stringify(exportPayload, null, 2);
    const blob = new Blob([dataStr], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `wf-relic-cn-inventory-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast('已导出完整库存 JSON 备份文件（含删除记录、收集目标与制作状态）', 'success');
  };

  if (elements.btnExportJson) {
    elements.btnExportJson.addEventListener('click', exportInventoryJsonFile);
  }
  if (elements.btnModalExportJson) {
    elements.btnModalExportJson.addEventListener('click', exportInventoryJsonFile);
  }
  if (elements.btnModalImportJson && elements.inputImportJson) {
    elements.btnModalImportJson.addEventListener('click', () => {
      elements.inputImportJson.click();
    });
  }

  // 零配置一键跨设备同步（链接 & 口令）
  if (elements.btnInvCopySyncLink) {
    elements.btnInvCopySyncLink.addEventListener('click', () => copyQuickSyncShare('link'));
  }
  if (elements.btnInvCopySyncToken) {
    elements.btnInvCopySyncToken.addEventListener('click', () => copyQuickSyncShare('token'));
  }
  if (elements.btnModalCopySyncLink) {
    elements.btnModalCopySyncLink.addEventListener('click', () => copyQuickSyncShare('link'));
  }
  if (elements.btnModalCopySyncToken) {
    elements.btnModalCopySyncToken.addEventListener('click', () => copyQuickSyncShare('token'));
  }
  if (elements.btnInvApplyQuickSync && elements.inputInvQuickSync) {
    const runInvApply = async () => {
      const ok = await applyQuickSyncInput(elements.inputInvQuickSync.value, { closeModalAfter: false });
      if (ok) elements.inputInvQuickSync.value = '';
    };
    elements.btnInvApplyQuickSync.addEventListener('click', runInvApply);
    elements.inputInvQuickSync.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        runInvApply();
      }
    });
  }
  if (elements.btnModalApplyQuickSync && elements.inputModalQuickSync) {
    const runModalApply = async () => {
      const ok = await applyQuickSyncInput(elements.inputModalQuickSync.value, { closeModalAfter: true });
      if (ok) elements.inputModalQuickSync.value = '';
    };
    elements.btnModalApplyQuickSync.addEventListener('click', runModalApply);
    elements.inputModalQuickSync.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        runModalApply();
      }
    });
  }

  if (elements.inputImportJson) {
    elements.inputImportJson.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        const raw = JSON.parse(text);

        // 1. 优先兼容旧版 chatgpt.site 导出的 Warframe库存-*.json 备份格式
        const legacy = convertLegacyChatgptBackup(raw, state.inventorySnapshot, state.primeSetsCatalog);
        if (legacy) {
          const ok = window.confirm(
            `检测到旧版仓库备份：\n` +
            `• 收集目标：${legacy.stats.targets} 套\n` +
            `• 部件：${legacy.stats.parts} 种 · 遗物：${legacy.stats.relics} 种\n\n` +
            `确认合并导入到当前库存？`
          );
          if (!ok) {
            showToast('已取消备份导入', 'info', 2000);
            return;
          }
          commitInventory(legacy.snapshot);
          if (legacy.targetIds.length > 0) {
            const devId = state.inventorySnapshot?.deviceId || '';
            const nowTs = Date.now();
            for (const tid of legacy.targetIds) {
              state.primeTargetMeta = setTargetMetaState(state.primeTargetMeta, tid, true, { now: nowTs, deviceId: devId });
            }
            state.primeRemovedTargets = state.primeRemovedTargets.filter(id => !legacy.targetIds.includes(id));
            state.primePlanTargets = [...new Set([...legacy.targetIds, ...state.primePlanTargets])];
            savePrimePlanTargets();
          }
          if (supabaseClient) supabaseClient.notifyLocalMutation();
          if (supabaseClient?.isConnected()) supabaseClient.scheduleSync();
          if (syncManager) syncManager.schedulePush();
          refreshInventoryBadgesAndActiveUI();
          closeAuthModal();
          switchView('inventory');
          showToast(`已兼容导入旧版备份：${legacy.stats.targets} 套目标、${legacy.stats.parts} 种部件、${legacy.stats.relics} 种遗物`, 'success', 4000);
        } else {
          // 2. 先完整校验，损坏文件直接抛错且不产生任何部分写入
          const preview = summarizeBackupPayload(raw);
          const proceed = window.confirm(
            `备份文件校验通过 (v${preview.version})：\n` +
            `• 有效物品：${preview.activeEntryCount} 种（共 ${preview.totalPieces} 件）\n` +
            `• 清零/删除记录：${preview.tombstoneCount} 条\n` +
            `• 收集目标：${preview.targetCount} 套 · 已标记制作状态：${preview.craftedCount} 套\n\n` +
            `点击「确定」进入导入方式选择；点击「取消」不做任何改动。`
          );
          if (!proceed) {
            showToast('已取消备份导入，未修改本地与云端数据', 'info', 2200);
            return;
          }

          const useFullRestore = window.confirm(
            `请选择导入方式：\n\n` +
            `• 点击「确定」= 完整恢复（严格按备份覆盖，当前多余条目与目标将被清零并同步到云端）\n` +
            `• 点击「取消」= 合并导入（按修改时间合并到现有库存，保留本机其他较新改动）`
          );

          refreshInventoryFromDisk();
          const applied = applyBackupPayload(raw, {
            snapshot: state.inventorySnapshot,
            primeTargets: state.primePlanTargets,
            removedTargets: state.primeRemovedTargets,
            targetMeta: state.primeTargetMeta,
            craftedStates: state.primeCraftedStates,
            craftedMeta: state.primeCraftedMeta
          }, {
            mode: useFullRestore ? 'restore' : 'merge',
            deviceId: state.inventorySnapshot?.deviceId || '',
            deviceLabel: detectDeviceLabel()
          });

          commitInventory(applied.snapshot);
          state.primePlanTargets = applied.primeTargets;
          state.primeRemovedTargets = applied.removedTargets;
          state.primeTargetMeta = applied.targetMeta;
          state.primeCraftedStates = applied.craftedStates;
          state.primeCraftedMeta = applied.craftedMeta;
          try {
            localStorage.setItem('wf_prime_plan_v1', JSON.stringify(state.primePlanTargets));
            localStorage.setItem('wf_prime_removed_v1', JSON.stringify(state.primeRemovedTargets));
            localStorage.setItem('wf_prime_target_meta_v1', JSON.stringify(state.primeTargetMeta));
            localStorage.setItem('wf_prime_crafted_v1', JSON.stringify(state.primeCraftedStates));
            localStorage.setItem('wf_prime_crafted_meta_v1', JSON.stringify(state.primeCraftedMeta));
          } catch {}
          if (supabaseClient) supabaseClient.notifyLocalMutation();
          if (supabaseClient?.isConnected()) supabaseClient.scheduleSync();
          if (syncManager) syncManager.schedulePush();

          refreshInventoryBadgesAndActiveUI();
          closeAuthModal();
          switchView('inventory');
          showToast(
            useFullRestore
              ? `已完整恢复备份：${preview.activeEntryCount} 种库存、${preview.targetCount} 套目标`
              : `已合并导入备份：${preview.activeEntryCount} 种库存记录`,
            'success',
            3600
          );
        }
      } catch (err) {
        showToast(`JSON 备份无效，未修改现有库存：${err.message}`, 'error', 4200);
      } finally {
        e.target.value = '';
      }
    });
  }

  // =========================================================================
  // 截图 OCR & 文本清单导入交互绑定
  // =========================================================================
  if (elements.ocrDropzone && elements.inputOcrFiles) {
    elements.ocrDropzone.addEventListener('click', () => elements.inputOcrFiles.click());
    elements.ocrDropzone.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        elements.inputOcrFiles.click();
      }
    });
    elements.inputOcrFiles.addEventListener('change', (e) => {
      if (e.target.files?.length) {
        handleScreenshotFiles(e.target.files);
        e.target.value = '';
      }
    });

    elements.ocrDropzone.addEventListener('dragover', (e) => {
      e.preventDefault();
      elements.ocrDropzone.classList.add('dragover');
    });
    elements.ocrDropzone.addEventListener('dragleave', () => {
      elements.ocrDropzone.classList.remove('dragover');
    });
    elements.ocrDropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      elements.ocrDropzone.classList.remove('dragover');
      if (e.dataTransfer?.files?.length) {
        handleScreenshotFiles(e.dataTransfer.files);
      }
    });
  }

  // 全局粘贴截图支持 (在库存页或焦点不在普通输入框时直接 Ctrl+V 粘贴截图)
  document.addEventListener('paste', (e) => {
    const items = Array.from(e.clipboardData?.items || []);
    const imageItems = items.filter(it => it.type && it.type.startsWith('image/'));
    if (imageItems.length > 0) {
      e.preventDefault();
      const files = imageItems.map(it => it.getAsFile()).filter(Boolean);
      handleScreenshotFiles(files);
    }
  });

  if (elements.btnParseText) {
    elements.btnParseText.addEventListener('click', () => {
      const rawText = elements.textareaImportRaw?.value || '';
      if (!rawText.trim()) {
        showToast('请先输入或粘贴物品清单文本', 'error');
        return;
      }
      const parsed = parseInventoryText(rawText, state.importMatcher);
      state.stagedImports = parsed.matched;
      state.stagedUnmatched = parsed.unmatched;
      renderImportStagingTable();
      if (parsed.matched.length > 0) {
        showToast(`🔍 已匹配 ${parsed.matched.length} 种条目，确认后点击下方导入按钮`, 'gold');
      } else {
        showToast('未匹配到已知物品，请检查名称拼写（如：古纪 A1 遗物 x5）', 'error');
      }
    });
  }

  if (elements.btnClearStaging) {
    elements.btnClearStaging.addEventListener('click', () => {
      state.stagedImports = [];
      state.stagedUnmatched = [];
      renderImportStagingTable();
    });
  }

  const confirmStagedImport = (mode) => {
    if (state.stagedImports.length === 0) return;
    const count = state.stagedImports.reduce((s, r) => s + (Number(r.qty) || 0), 0);
    const itemsCopy = [...state.stagedImports];
    state.stagedImports = [];
    state.stagedUnmatched = [];
    renderImportStagingTable();
    mutateInventory((snap) => applyBatchImport(snap, itemsCopy, {
      mode,
      deviceLabel: detectDeviceLabel()
    }));
    showToast(`🎒 已${mode === 'set' ? '覆盖设置' : '累加导入'} ${itemsCopy.length} 种（共 ${count} 件）藏品！`, 'success', 3200);
  };

  if (elements.btnConfirmImportAdd) {
    elements.btnConfirmImportAdd.addEventListener('click', () => confirmStagedImport('add'));
  }
  if (elements.btnConfirmImportSet) {
    elements.btnConfirmImportSet.addEventListener('click', () => confirmStagedImport('set'));
  }

  // =========================================================================
  // 库存列表筛选、排序与清空事件
  // =========================================================================
  if (elements.invCatFilters) {
    elements.invCatFilters.querySelectorAll('.tier-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        elements.invCatFilters.querySelectorAll('.tier-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        state.invCategory = btn.getAttribute('data-icat');
        renderInventoryView();
      });
    });
  }

  if (elements.invFilterInput) {
    elements.invFilterInput.addEventListener('input', (e) => {
      state.invFilterQuery = e.target.value;
      renderInventoryView();
    });
  }

  if (elements.invSortSelect) {
    elements.invSortSelect.addEventListener('change', (e) => {
      state.invSort = e.target.value;
      renderInventoryView();
    });
  }

  if (elements.btnClearAllInventory) {
    elements.btnClearAllInventory.addEventListener('click', () => {
      const val = calculateInventoryValuation(state.inventorySnapshot, state.catalogLookup, state.prices);
      if (val.totalPieces === 0) return;
      if (window.confirm(`确定要清空当前全部 ${val.totalPieces} 件库存藏品吗？（若已开启云同步，云端库存也会同步清空）`)) {
        mutateInventory((snap) => clearAllInventory(snap, { deviceLabel: detectDeviceLabel() }));
        showToast('已清空库存');
      }
    });
  }

  // 库存页内联 16 位同步码快捷入口（免弹窗直接连接 / 一键生成）
  if (elements.btnInvCodeConnect && elements.inputInvCodeDirect) {
    const runInlineCodeConnect = async () => {
      const code = elements.inputInvCodeDirect.value.trim();
      if (!code) {
        showToast('请输入 16 位同步码（如 WF-XXXX-XXXX-XXXX-XXXX）', 'error');
        return;
      }
      elements.btnInvCodeConnect.disabled = true;
      try {
        await supabaseClient.connectWithCode(code);
        elements.inputInvCodeDirect.value = '';
        showToast('✅ 已连接 16 位同步码！电脑与手机自动实时云同步', 'success', 3400);
      } catch (err) {
        showToast(err?.message || '同步码连接失败', 'error', 3600);
      } finally {
        elements.btnInvCodeConnect.disabled = false;
      }
    };
    elements.btnInvCodeConnect.addEventListener('click', runInlineCodeConnect);
    elements.inputInvCodeDirect.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        runInlineCodeConnect();
      }
    });
  }
  if (elements.btnInvCodeCreate) {
    elements.btnInvCodeCreate.addEventListener('click', async () => {
      elements.btnInvCodeCreate.disabled = true;
      try {
        const res = await supabaseClient.createCodeVault();
        await copyToClipboard(res.recoveryCode, `🔑 已生成并复制你的 16 位同步码：${res.recoveryCode}`);
        openAuthModal('code');
      } catch (err) {
        showToast(err?.message || '生成 16 位同步码失败', 'error', 3600);
      } finally {
        elements.btnInvCodeCreate.disabled = false;
      }
    });
  }

  // P2-02 / P2-D：其他标签页修改了本机库存、收集计划、制作状态或登录会话时，立即对齐并刷新界面
  const PRIME_PLAN_KEYS = new Set([
    'wf_prime_plan_v1',
    'wf_prime_crafted_v1',
    'wf_prime_removed_v1',
    'wf_prime_target_meta_v1',
    'wf_prime_crafted_meta_v1'
  ]);
  const AUTH_STORAGE_KEYS = new Set([
    'wf_supabase_session_v1',
    'wf_supabase_code_v1'
  ]);
  window.addEventListener('storage', (e) => {
    if (e.storageArea !== localStorage) return;
    if (e.key === null || AUTH_STORAGE_KEYS.has(e.key)) {
      supabaseClient?.syncAuthFromStorage?.();
    }
    let uiNeedsRefresh = false;
    if (e.key === null || e.key === localStore.storageKey || e.key === localStore.epochKey) {
      if (refreshInventoryFromDisk()) uiNeedsRefresh = true;
      if (e.key === null || e.key === localStore.epochKey) {
        reloadPrimePlanFromDisk();
        uiNeedsRefresh = true;
      }
    }
    if (e.key === null || PRIME_PLAN_KEYS.has(e.key)) {
      reloadPrimePlanFromDisk();
      uiNeedsRefresh = true;
    }
    if (uiNeedsRefresh) {
      refreshInventoryBadgesAndActiveUI();
    }
  });

  // 切回标签页或网络恢复时自动拉取云端最新库存并统一刷新瓦奇娅/奸商在售遗物（P3-03）
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      refreshLiveVendorRelics({ reason: 'visibility' });
      if (supabaseClient?.isConnected()) {
        supabaseClient.syncNow({ pushIfNew: false }).catch(() => {});
      } else if (syncManager?.isConfigured()) {
        syncManager.syncNow({ pushIfNew: false }).catch(() => {});
      }
    }
  });
  window.addEventListener('online', () => {
    refreshLiveVendorRelics({ reason: 'online' });
    if (supabaseClient?.isConnected()) {
      supabaseClient.syncNow({ pushIfNew: true }).catch(() => {});
    } else if (syncManager?.isConfigured()) {
      syncManager.syncNow({ pushIfNew: true }).catch(() => {});
    }
  });
  window.addEventListener('wf:vendor-sync-needed', (e) => {
    refreshLiveVendorRelics({ reason: e?.detail?.reason || 'live_refresh' });
  });

  // 游戏原版插图双源自动降级（WFM 静态资源 <-> WarframeStat CDN，两源都不可达时优雅隐藏）
  document.addEventListener('error', (event) => {
    const img = event.target;
    if (!img || !img.classList || !img.classList.contains('game-art')) return;
    if (img.dataset.backup) {
      img.src = img.dataset.backup;
      delete img.dataset.backup;
    } else {
      img.hidden = true;
      const artBox = img.closest('.planner-art-box');
      if (artBox) artBox.hidden = true;
    }
  }, true);
}

/**
 * HTML 转义
 */
function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

if (typeof document !== 'undefined') {
  document.addEventListener('DOMContentLoaded', init);
}
