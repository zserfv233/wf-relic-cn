/**
 * js/lib/supabase-client.js
 * 零外部 CDN 依赖的 Supabase Auth（邮箱密码登录/注册）+ 同步码云库存客户端
 * 直接调用标准 HTTPS REST / Auth / RPC 接口，支持：
 * - 逐条目 LWW 无冲突合并（库存、Prime 目标、制作状态）
 * - 同步途中本地修改追踪（防静默回滚）
 * - 服务端原子修订号 CAS + 有限重试（防双端整份写回覆盖）
 * - 读写分离（无本地差异拉取零写入）
 */

import {
  createEmptySnapshot,
  normalizeSnapshot,
  mergeInventorySnapshots,
  compactTombstones,
  normalizeTargetMeta,
  mergeTargetMeta,
  normalizeCraftedMeta,
  mergeCraftedMeta,
  getActiveEntries
} from './inventory.js';
import {
  generateRecoveryCode,
  deriveVaultCredentials,
  validateRecoveryCode,
  sha256Hex
} from './sync-client.js';

const LS_SESSION_KEY = 'wf_supabase_session_v1';
const LS_CODE_KEY = 'wf_supabase_code_v1';
const LS_OVERRIDE_KEY = 'wf_supabase_override_v1';
const LS_BOUND_KEY = 'wf_supabase_bound_target_v1';
const REFRESH_LOCK_NAME = 'wf-relic-cn:supabase-token-refresh';
const AUTO_COMPACT_THRESHOLD_BYTES = 400 * 1024; // 接近 512KB 上限前自动压缩旧墓碑

/**
 * P1-01：判定页面 URL 中的 #code= 深链接应如何处理（纯函数，便于测试）
 * - 'invalid'：不是合法同步码
 * - 'refuse_account'：当前已登录邮箱账号，拒绝被链接静默切走
 * - 'already_connected'：已连接同一同步码，无需任何操作
 * - 'confirm'：必须先向用户明确确认后才可连接
 */
export function evaluateCodeDeepLink({ mode = 'none', currentCode = '', linkCode = '' } = {}) {
  const link = validateRecoveryCode(String(linkCode || ''));
  if (!link.valid) return { action: 'invalid', formattedCode: '' };
  if (mode === 'account') return { action: 'refuse_account', formattedCode: link.formatted };
  if (mode === 'code') {
    const cur = validateRecoveryCode(String(currentCode || ''));
    if (cur.valid && cur.raw === link.raw) return { action: 'already_connected', formattedCode: link.formatted };
  }
  return { action: 'confirm', formattedCode: link.formatted };
}

export class BindingCancelledError extends Error {
  constructor(message = '已取消连接，本机库存与云端均未改动') {
    super(message);
    this.name = 'BindingCancelledError';
    this.code = 'binding_cancelled';
  }
}

function maskRecoveryCode(code = '') {
  const s = String(code || '');
  return s.length > 4 ? `…${s.slice(-4)}` : s;
}

function translateSyncError(msg = '', fallback = '') {
  const s = String(msg || '');
  if (/payload_too_large/i.test(s)) return '云端库存数据超过大小上限，无法保存（请清理不再需要的条目后重试）';
  if (/rate_limited/i.test(s)) return '新建同步码过于频繁，请稍后再试';
  if (/unauthorized/i.test(s)) return '同步码校验失败，请检查是否输入正确';
  return s || fallback;
}
const DEFAULT_MAX_CAS_RETRIES = 4;

function normalizeBaseUrl(raw = '') {
  const s = String(raw || '').trim().replace(/\/+$/, '');
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) return '';
  return s;
}

function readJsonStorage(key) {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeJsonStorage(key, value) {
  try {
    if (typeof localStorage === 'undefined') return;
    if (value === null || value === undefined) {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, JSON.stringify(value));
    }
  } catch {
    // ignore storage quota errors
  }
}

function translateAuthError(msg = '') {
  const s = String(msg || '');
  if (/invalid login credentials/i.test(s)) return '邮箱或密码不正确，请检查后重试';
  if (/user already registered/i.test(s)) return '该邮箱已注册，请直接切换到「登录」';
  if (/password should be at least/i.test(s)) return '密码长度至少需要 6 位';
  if (/email not confirmed/i.test(s)) return '该邮箱尚未点击验证邮件，请检查收件箱（或在 Supabase 后台关闭 Confirm email）';
  if (/unable to validate email/i.test(s) || /invalid format/i.test(s)) return '请输入有效的邮箱地址';
  if (/rate limit/i.test(s)) return '操作过于频繁，请稍等片刻再试';
  return s || '请求失败，请检查网络或 Supabase 配置';
}

export class SupabaseInventoryClient {
  constructor({
    defaultUrl = '',
    defaultAnonKey = '',
    debounceMs = 1000,
    maxCasRetries = DEFAULT_MAX_CAS_RETRIES,
    fetchImpl = (...args) => globalThis.fetch(...args),
    getLocalSnapshot,
    getLocalPrimeTargets = () => [],
    getLocalCraftedStates = () => ({}),
    getLocalRemovedTargets = () => [],
    getLocalTargetMeta = null,
    getLocalCraftedMeta = null,
    applyMergedState,
    resolveBindingConflict = null,
    resetLocalState = null,
    locks = (typeof navigator !== 'undefined' && navigator.locks) ? navigator.locks : null,
    onStateChange = () => {}
  } = {}) {
    this.defaultUrl = normalizeBaseUrl(defaultUrl);
    this.defaultAnonKey = String(defaultAnonKey || '').trim();
    this.debounceMs = debounceMs;
    this.maxCasRetries = Math.max(1, Number(maxCasRetries) || DEFAULT_MAX_CAS_RETRIES);
    this.fetch = fetchImpl;
    this.getLocalSnapshot = getLocalSnapshot;
    this.getLocalPrimeTargets = getLocalPrimeTargets;
    this.getLocalCraftedStates = getLocalCraftedStates;
    this.getLocalRemovedTargets = getLocalRemovedTargets;
    this.getLocalTargetMeta = typeof getLocalTargetMeta === 'function' ? getLocalTargetMeta : null;
    this.getLocalCraftedMeta = typeof getLocalCraftedMeta === 'function' ? getLocalCraftedMeta : null;
    this.applyMergedState = applyMergedState;
    this.onStateChange = onStateChange;
    // P2-04：本机库存与云端目标（账号 / 同步码）的绑定冲突决策与本机整体重置回调
    this.resolveBindingConflict = typeof resolveBindingConflict === 'function' ? resolveBindingConflict : null;
    this.resetLocalState = typeof resetLocalState === 'function' ? resetLocalState : null;
    this.locks = locks && typeof locks.request === 'function' ? locks : null;

    const override = readJsonStorage(LS_OVERRIDE_KEY);
    this.overrideUrl = normalizeBaseUrl(override?.url || '');
    this.overrideAnonKey = String(override?.anonKey || '').trim();

    this.session = readJsonStorage(LS_SESSION_KEY);
    this.codeVault = readJsonStorage(LS_CODE_KEY); // { recoveryCode }

    this.status = 'idle'; // 'idle' | 'unconfigured' | 'syncing' | 'synced' | 'error'
    this.lastSyncedAt = 0;
    this.lastError = '';
    this._syncTimer = null;
    this._syncInFlight = null;
    this._edgeProxyDisabled = false;

    // P1-01：本地修改代数与待同步队列，防止同步途中编辑丢失或被旧响应回滚
    this._localMutationEpoch = 0;
    this._dirty = false;
    this._resyncRequested = false;
    this._resyncPushIfNew = false;

    // 兼容未迁移 revision 字段的旧库自动降级标记
    this._accountRevisionColumnSupported = null;
    this._codeCasSupported = null;

    // 兼容未传入 getLocalTargetMeta / getLocalCraftedMeta 的旧调用方的影子追踪
    this._shadowTargetMeta = {};
    this._shadowCraftedMeta = {};
    this._shadowTargets = null;
    this._shadowRemoved = null;
    this._shadowCrafted = null;

    if (!this.isConfigured()) {
      this.status = 'unconfigured';
    }
  }

  getUrl() {
    return this.overrideUrl || this.defaultUrl;
  }

  getAnonKey() {
    return this.overrideAnonKey || this.defaultAnonKey;
  }

  isConfigured() {
    return Boolean(this.getUrl() && this.getAnonKey());
  }

  /**
   * 返回当前激活模式：'account' | 'code' | 'none'
   */
  getMode() {
    if (this.session?.user?.id && this.session?.accessToken) return 'account';
    if (this.codeVault?.recoveryCode) return 'code';
    return 'none';
  }

  isConnected() {
    return this.isConfigured() && this.getMode() !== 'none';
  }

  getState() {
    const mode = this.getMode();
    return {
      configured: this.isConfigured(),
      url: this.getUrl(),
      hasOverride: Boolean(this.overrideUrl && this.overrideAnonKey),
      mode,
      email: mode === 'account' ? (this.session?.user?.email || '') : '',
      userId: mode === 'account' ? (this.session?.user?.id || '') : '',
      recoveryCode: mode === 'code' ? (this.codeVault?.recoveryCode || '') : '',
      status: !this.isConfigured() ? 'unconfigured' : this.status,
      lastSyncedAt: this.lastSyncedAt,
      lastError: this.lastError,
      dirty: this._dirty
    };
  }

  _emit() {
    this.onStateChange(this.getState());
  }

  /**
   * 标记本机发生了新的库存/目标/制作状态修改（P1-01）
   */
  notifyLocalMutation() {
    this._localMutationEpoch += 1;
    this._dirty = true;
    if (this._syncInFlight) {
      this._resyncRequested = true;
      this._resyncPushIfNew = true;
    }
  }

  /**
   * 站长/用户在页面内临时设置或清除 Supabase 连接参数
   */
  setCustomConfig(url, anonKey) {
    const cleanUrl = normalizeBaseUrl(url);
    const cleanKey = String(anonKey || '').trim();
    if (!cleanUrl || !cleanKey) {
      this.overrideUrl = '';
      this.overrideAnonKey = '';
      writeJsonStorage(LS_OVERRIDE_KEY, null);
    } else {
      this.overrideUrl = cleanUrl;
      this.overrideAnonKey = cleanKey;
      writeJsonStorage(LS_OVERRIDE_KEY, { url: cleanUrl, anonKey: cleanKey });
    }
    this._accountRevisionColumnSupported = null;
    this._codeCasSupported = null;
    this.lastError = '';
    this.status = this.isConfigured() ? 'idle' : 'unconfigured';
    this._emit();
  }

  _headers(bearerToken = '') {
    const key = this.getAnonKey();
    const headers = {
      apikey: key,
      'Content-Type': 'application/json'
    };
    if (bearerToken) {
      headers.Authorization = `Bearer ${bearerToken}`;
    } else if (key && !key.startsWith('sb_publishable_')) {
      headers.Authorization = `Bearer ${key}`;
    }
    return headers;
  }

  _canUseEdgeProxy() {
    if (this._edgeProxyDisabled || this.overrideUrl) return false;
    if (typeof window === 'undefined' || !window.location?.hostname) return false;
    return !/(^|\.)github\.io$|^localhost$|^127\.0\.0\.1$/i.test(window.location.hostname);
  }

  async _fetchSupabase(subPath, init) {
    if (this._canUseEdgeProxy()) {
      try {
        const proxyRes = await this.fetch(`${window.location.origin}/api/supabase${subPath}`, init);
        if (proxyRes.status !== 404 && proxyRes.status !== 405) {
          return proxyRes;
        }
        this._edgeProxyDisabled = true;
      } catch {
        this._edgeProxyDisabled = true;
      }
    }
    return this.fetch(`${this.getUrl()}${subPath}`, init);
  }

  async _parseResponse(res) {
    const text = await res.text();
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch {
      return { message: text };
    }
  }

  /**
   * 邮箱 + 密码注册新账号
   */
  async signUp(email, password) {
    if (!this.isConfigured()) {
      throw new Error('站点尚未配置 Supabase 地址与 Key，请先按指引填写配置');
    }
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanEmail || !cleanEmail.includes('@')) throw new Error('请输入有效的邮箱地址');
    if (!password || password.length < 6) throw new Error('密码长度至少需要 6 位');

    const res = await this._fetchSupabase('/auth/v1/signup', {
      method: 'POST',
      headers: this._headers(),
      body: JSON.stringify({ email: cleanEmail, password })
    });
    const body = await this._parseResponse(res);
    if (!res.ok) {
      throw new Error(translateAuthError(body.msg || body.error_description || body.message));
    }

    if (body.access_token && body.user?.id) {
      const { alreadySynced } = await this._activateAccountSession(body);
      if (!alreadySynced) await this.syncNow({ pushIfNew: true });
      return { signedIn: true, needsEmailConfirmation: false, email: body.user.email };
    }

    return { signedIn: false, needsEmailConfirmation: true, email: cleanEmail };
  }

  /**
   * 邮箱 + 密码登录
   */
  async signIn(email, password) {
    if (!this.isConfigured()) {
      throw new Error('站点尚未配置 Supabase 地址与 Key，请先按指引填写配置');
    }
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanEmail || !cleanEmail.includes('@')) throw new Error('请输入有效的邮箱地址');
    if (!password) throw new Error('请输入密码');

    const res = await this._fetchSupabase('/auth/v1/token?grant_type=password', {
      method: 'POST',
      headers: this._headers(),
      body: JSON.stringify({ email: cleanEmail, password })
    });
    const body = await this._parseResponse(res);
    if (!res.ok || !body.access_token) {
      throw new Error(translateAuthError(body.msg || body.error_description || body.message));
    }

    const { alreadySynced } = await this._activateAccountSession(body);
    if (!alreadySynced) await this.syncNow({ pushIfNew: true });
    return { signedIn: true, email: this.session.user.email };
  }

  /**
   * 登录/注册成功后：先完成本机库存归属确认（P2-04）；
   * 若用户选 replace，先拉取新账号远端验证成功后再清空本机并提交绑定，避免网络失败误删本机库存（P2-B）。
   */
  async _activateAccountSession(tokenBody) {
    const target = {
      mode: 'account',
      id: String(tokenBody.user?.id || ''),
      label: String(tokenBody.user?.email || '')
    };
    const revokeToken = async () => {
      if (!tokenBody.access_token) return;
      try {
        await this._fetchSupabase('/auth/v1/logout?scope=local', {
          method: 'POST',
          headers: this._headers(tokenBody.access_token)
        });
      } catch {
        // ignore
      }
    };

    let plan;
    try {
      plan = await this._planBinding(target);
    } catch (err) {
      if (err?.code === 'binding_cancelled') await revokeToken();
      throw err;
    }

    if (plan.decision === 'replace') {
      // 先验证能成功拉取目标账号云端，再不可逆地清空本机并切换会话
      let remoteRow;
      try {
        remoteRow = await this._fetchAccountRow(tokenBody.access_token, target.id);
      } catch (err) {
        await revokeToken();
        throw err;
      }
      await this.resetLocalState();
      this._commitBinding(target);
      this._saveSession(tokenBody);
      this.codeVault = null;
      writeJsonStorage(LS_CODE_KEY, null);
      this._emit();
      const merged = this._captureAndMergeWithRemote({
        remoteExists: Boolean(remoteRow),
        remoteSnapshotRaw: remoteRow?.snapshot || null,
        remotePrimeTargets: remoteRow?.prime_targets || []
      });
      await this._commitMergedLocal(merged, { remoteExists: Boolean(remoteRow) });
      this.status = 'synced';
      this.lastSyncedAt = Date.now();
      this.lastError = '';
      this._emit();
      return { alreadySynced: true };
    }

    this._commitBinding(target);
    this._saveSession(tokenBody);
    this.codeVault = null;
    writeJsonStorage(LS_CODE_KEY, null);
    this._emit();
    return { alreadySynced: false };
  }

  /**
   * 升级兼容：已连接但尚无绑定记录的旧客户端，在首次同步时记下当前云端归属（P2-04）
   */
  async _recordBindingIfMissing() {
    if (this.getBoundTarget()) return;
    const mode = this.getMode();
    if (mode === 'account' && this.session?.user?.id) {
      writeJsonStorage(LS_BOUND_KEY, { mode: 'account', id: this.session.user.id, label: this.session.user.email || '' });
    } else if (mode === 'code' && this.codeVault?.recoveryCode) {
      try {
        const creds = await deriveVaultCredentials(this.codeVault.recoveryCode);
        writeJsonStorage(LS_BOUND_KEY, { mode: 'code', id: creds.vaultId, label: maskRecoveryCode(creds.formattedCode) });
      } catch {
        // ignore malformed stored code
      }
    }
  }

  getBoundTarget() {
    const b = readJsonStorage(LS_BOUND_KEY);
    return b && typeof b === 'object' && typeof b.mode === 'string' && typeof b.id === 'string' ? b : null;
  }

  _countLocalData() {
    const snap = normalizeSnapshot(this.getLocalSnapshot ? this.getLocalSnapshot() : createEmptySnapshot());
    const entries = getActiveEntries(snap).length;
    const allEntries = Object.keys(snap.entries || {}).length;
    const tombstones = Math.max(0, allEntries - entries);
    const targets = Array.isArray(this.getLocalPrimeTargets?.()) ? this.getLocalPrimeTargets().length : 0;
    const removedTargets = Array.isArray(this.getLocalRemovedTargets?.()) ? this.getLocalRemovedTargets().length : 0;
    const crafted = this.getLocalCraftedStates ? Object.keys(this.getLocalCraftedStates() || {}).length : 0;
    return {
      entries,
      targets,
      tombstones,
      removedTargets,
      crafted,
      total: allEntries + targets + removedTargets + crafted
    };
  }

  /**
   * P2-04 / P1-C：询问并规划本机绑定决策（不提前执行破坏性清空与落盘）
   */
  async _planBinding(target, { forceChoice = false } = {}) {
    const bound = this.getBoundTarget();
    const sameTarget = bound && bound.mode === target.mode && bound.id === target.id;
    const local = this._countLocalData();
    const needChoice = !sameTarget && local.total > 0 && (Boolean(bound) || forceChoice);

    if (!needChoice) {
      return { decision: 'merge', needChoice: false };
    }

    const decision = this.resolveBindingConflict
      ? await this.resolveBindingConflict({ from: bound, to: target, local })
      : 'merge';
    if (decision === 'replace') {
      if (!this.resetLocalState) throw new Error('当前页面不支持清空本机库存，请改用合并或取消');
      return { decision: 'replace', needChoice: true };
    }
    if (decision !== 'merge') {
      throw new BindingCancelledError();
    }
    return { decision: 'merge', needChoice: true };
  }

  _commitBinding(target) {
    writeJsonStorage(LS_BOUND_KEY, { mode: target.mode, id: target.id, label: target.label || '' });
  }

  async _ensureBinding(target, { forceChoice = false } = {}) {
    const plan = await this._planBinding(target, { forceChoice });
    if (plan.decision === 'replace') {
      await this.resetLocalState();
    }
    this._commitBinding(target);
    return plan;
  }

  _saveSession(tokenBody) {
    const expiresIn = Number(tokenBody.expires_in) || 3600;
    this.session = {
      accessToken: tokenBody.access_token,
      refreshToken: tokenBody.refresh_token || this.session?.refreshToken || '',
      expiresAt: Date.now() + expiresIn * 1000,
      user: {
        id: tokenBody.user?.id || this.session?.user?.id || '',
        email: tokenBody.user?.email || this.session?.user?.email || ''
      }
    };
    writeJsonStorage(LS_SESSION_KEY, this.session);
  }

  _isSessionFresh(session = this.session) {
    return Boolean(session?.accessToken && session.expiresAt && Date.now() < session.expiresAt - 60_000);
  }

  /**
   * 采用其他标签页刚刷新、登出或切换账号写入 localStorage 的会话状态（P2-03 / P2-D）
   */
  _adoptStoredSession() {
    if (!this.session?.user?.id || typeof localStorage === 'undefined') return false;
    const stored = readJsonStorage(LS_SESSION_KEY);
    if (!stored?.accessToken) {
      // 其他标签页已主动退出登录，立即清空本页旧会话
      this.session = null;
      this.status = this.isConfigured() ? 'idle' : 'unconfigured';
      this._emit();
      return false;
    }
    if (stored.user?.id !== this.session.user.id) {
      // 其他标签页已切换为另一个账号，采用最新会话
      this.session = stored;
      this._emit();
      return true;
    }
    if ((Number(stored.expiresAt) || 0) > (Number(this.session.expiresAt) || 0)
      || (stored.refreshToken && stored.refreshToken !== this.session.refreshToken)) {
      this.session = stored;
      return true;
    }
    return false;
  }

  /**
   * 供 storage 事件调用：其他标签页登录、登出或切换同步码时立即对齐本页状态
   */
  syncAuthFromStorage() {
    if (typeof localStorage === 'undefined') return false;
    const storedSession = readJsonStorage(LS_SESSION_KEY);
    const storedCode = readJsonStorage(LS_CODE_KEY);
    const prevKey = `${this.session?.user?.id || ''}|${this.session?.accessToken || ''}|${this.codeVault?.recoveryCode || ''}`;
    this.session = storedSession;
    this.codeVault = storedCode;
    const nextKey = `${this.session?.user?.id || ''}|${this.session?.accessToken || ''}|${this.codeVault?.recoveryCode || ''}`;
    if (prevKey !== nextKey) {
      clearTimeout(this._syncTimer);
      this.status = this.isConnected() ? 'idle' : (this.isConfigured() ? 'idle' : 'unconfigured');
      this.lastError = '';
      this._emit();
      return true;
    }
    return false;
  }

  async _ensureFreshAccessToken() {
    if (!this.session?.accessToken) throw new Error('未登录');
    this._adoptStoredSession();
    if (!this.session?.accessToken) throw new Error('登录状态已退出，请重新登录');
    if (this._isSessionFresh()) return this.session.accessToken;
    if (!this.session.refreshToken) return this.session.accessToken;

    const run = () => this._refreshAccessToken();
    // P2-03：跨标签页互斥刷新，避免并发使用同一 refresh token 触发轮换冲突
    return this.locks ? this.locks.request(REFRESH_LOCK_NAME, run) : run();
  }

  async _refreshAccessToken() {
    // 拿到锁后再检查一次：其他标签页可能刚刷新完成
    this._adoptStoredSession();
    if (!this.session?.accessToken) throw new Error('未登录');
    if (this._isSessionFresh()) return this.session.accessToken;

    const usedRefreshToken = this.session.refreshToken;
    const res = await this._fetchSupabase('/auth/v1/token?grant_type=refresh_token', {
      method: 'POST',
      headers: this._headers(),
      body: JSON.stringify({ refresh_token: usedRefreshToken })
    });
    const body = await this._parseResponse(res);
    if (res.ok && body.access_token) {
      this._saveSession(body);
      return this.session.accessToken;
    }

    // 只有明确的凭证失效（400/401）才视为登录过期；网络、5xx、429 等暂时性错误保留会话
    const definitiveAuthFailure = res.status === 400 || res.status === 401;
    if (!definitiveAuthFailure) {
      throw new Error('刷新登录状态失败（网络或服务暂时不可用），请稍后重试');
    }
    // 竞态兜底：其他设备/标签页可能已轮换 refresh token 并写回本地
    if (this._adoptStoredSession() && this.session.refreshToken !== usedRefreshToken && this._isSessionFresh()) {
      return this.session.accessToken;
    }
    await this.signOut({ scope: 'local' });
    throw new Error('登录状态已过期，请重新登录');
  }

  /**
   * 退出登录 / 断开当前同步码绑定（保留本机库存）
   */
  /**
   * @param {{ scope?: 'local' | 'global' | 'others' }} opts 默认仅注销本设备会话（P2-03），不影响其他已登录设备
   */
  async signOut({ scope = 'local' } = {}) {
    clearTimeout(this._syncTimer);
    const safeScope = ['local', 'global', 'others'].includes(scope) ? scope : 'local';
    if (this.session?.accessToken && this.isConfigured()) {
      try {
        await this._fetchSupabase(`/auth/v1/logout?scope=${safeScope}`, {
          method: 'POST',
          headers: this._headers(this.session.accessToken)
        });
      } catch {
        // ignore network errors on logout
      }
    }
    this.session = null;
    this.codeVault = null;
    writeJsonStorage(LS_SESSION_KEY, null);
    writeJsonStorage(LS_CODE_KEY, null);
    this._shadowTargetMeta = {};
    this._shadowCraftedMeta = {};
    this._shadowTargets = null;
    this._shadowRemoved = null;
    this._shadowCrafted = null;
    this.status = this.isConfigured() ? 'idle' : 'unconfigured';
    this.lastError = '';
    this._emit();
  }

  /**
   * 免注册：生成新同步码并上传当前库存到 Supabase
   */
  async createCodeVault() {
    if (!this.isConfigured()) {
      throw new Error('站点尚未配置 Supabase 地址与 Key，请先填写配置');
    }
    const code = generateRecoveryCode();
    const creds = await deriveVaultCredentials(code);
    await this._ensureBinding({ mode: 'code', id: creds.vaultId, label: maskRecoveryCode(creds.formattedCode) });
    this.session = null;
    writeJsonStorage(LS_SESSION_KEY, null);
    this.codeVault = { recoveryCode: code };
    writeJsonStorage(LS_CODE_KEY, this.codeVault);
    this._emit();
    await this.syncNow({ pushIfNew: true });
    return { recoveryCode: code };
  }

  /**
   * 免注册：输入已有同步码直接拉取并同步云库存
   */
  /**
   * @param {string} rawCode
   * @param {{ fromLink?: boolean }} opts fromLink：来自外部链接时，本机只要有数据就必须让用户选择处理方式（P1-01）
   */
  async connectWithCode(rawCode, { fromLink = false } = {}) {
    if (!this.isConfigured()) {
      throw new Error('站点尚未配置 Supabase 地址与 Key，请先填写配置');
    }
    const creds = await deriveVaultCredentials(rawCode);
    if (fromLink && this.getMode() === 'account') {
      throw new Error('当前已登录邮箱账号，已拒绝通过链接自动切换到同步码；如需切换请先手动退出登录');
    }
    const target = { mode: 'code', id: creds.vaultId, label: maskRecoveryCode(creds.formattedCode) };
    const plan = await this._planBinding(target, { forceChoice: fromLink });

    if (plan.decision === 'replace') {
      // 先验证可成功拉取新同步码远端，确认连通后再清空本机并切换绑定（P2-B）
      const authHash = await sha256Hex(`wf-relic-cn:server-hash:v1:${creds.authToken}`);
      const getRes = await this._fetchSupabase('/rest/v1/rpc/get_code_inventory', {
        method: 'POST',
        headers: this._headers(),
        body: JSON.stringify({ p_vault_id: creds.vaultId, p_auth_hash: authHash })
      });
      const remote = await this._parseResponse(getRes);
      if (!getRes.ok) {
        throw new Error(translateSyncError(remote?.message, '拉取同步码库存失败，本机数据未改动'));
      }
      await this.resetLocalState();
      this._commitBinding(target);
      this.session = null;
      writeJsonStorage(LS_SESSION_KEY, null);
      this.codeVault = { recoveryCode: creds.formattedCode };
      writeJsonStorage(LS_CODE_KEY, this.codeVault);
      this._emit();
      const merged = this._captureAndMergeWithRemote({
        remoteExists: Boolean(remote?.exists),
        remoteSnapshotRaw: remote?.snapshot || null,
        remotePrimeTargets: remote?.primeTargets || []
      });
      await this._commitMergedLocal(merged, { remoteExists: Boolean(remote?.exists) });
      this.status = 'synced';
      this.lastSyncedAt = Date.now();
      this.lastError = '';
      this._emit();
      return { recoveryCode: creds.formattedCode };
    }

    this._commitBinding(target);
    this.session = null;
    writeJsonStorage(LS_SESSION_KEY, null);
    this.codeVault = { recoveryCode: creds.formattedCode };
    writeJsonStorage(LS_CODE_KEY, this.codeVault);
    this._emit();
    await this.syncNow({ pushIfNew: true });
    return { recoveryCode: creds.formattedCode };
  }

  scheduleSync() {
    this.notifyLocalMutation();
    if (!this.isConnected()) return;
    clearTimeout(this._syncTimer);
    this._syncTimer = setTimeout(() => {
      this.syncNow({ pushIfNew: true }).catch(() => {});
    }, this.debounceMs);
  }

  /**
   * 为未提供 getLocalTargetMeta 的旧调用方构造兼容元数据（通过对比上次同步影子识别本地增删）
   */
  _resolveLocalTargetMeta(localTargets, localRemoved, deviceId, fallbackUpdatedAt) {
    if (this.getLocalTargetMeta) {
      return normalizeTargetMeta(this.getLocalTargetMeta(), {
        fallbackTargets: localTargets,
        fallbackRemoved: localRemoved,
        fallbackUpdatedAt,
        fallbackDeviceId: deviceId
      });
    }
    const now = Date.now();
    const base = { ...this._shadowTargetMeta };
    const prevTargets = new Set(this._shadowTargets || []);
    const prevRemoved = new Set(this._shadowRemoved || []);
    const curTargets = new Set(localTargets);
    const curRemoved = new Set(localRemoved);

    const allIds = new Set([...Object.keys(base), ...curTargets, ...curRemoved]);
    for (const id of allIds) {
      const prev = base[id];
      const isNowRemoved = curRemoved.has(id);
      const isNowActive = curTargets.has(id) && !isNowRemoved;
      const changedFromShadow = this._shadowTargets !== null
        && (prevTargets.has(id) !== curTargets.has(id) || prevRemoved.has(id) !== curRemoved.has(id));

      if (!prev) {
        base[id] = {
          active: isNowActive,
          updatedAt: fallbackUpdatedAt || now,
          rev: 1,
          deviceId
        };
      } else if (changedFromShadow && prev.active !== isNowActive) {
        base[id] = {
          active: isNowActive,
          updatedAt: Math.max(now, (prev.updatedAt || 0) + 1),
          rev: (prev.rev || 1) + 1,
          deviceId
        };
      }
    }
    return base;
  }

  /**
   * 为未提供 getLocalCraftedMeta 的旧调用方构造兼容元数据（识别改回 '' 收集中等修改）
   */
  _resolveLocalCraftedMeta(localCrafted, deviceId, fallbackUpdatedAt) {
    if (this.getLocalCraftedMeta) {
      return normalizeCraftedMeta(this.getLocalCraftedMeta(), {
        fallbackStates: localCrafted,
        fallbackUpdatedAt,
        fallbackDeviceId: deviceId
      });
    }
    const now = Date.now();
    const base = { ...this._shadowCraftedMeta };
    const prevFlat = this._shadowCrafted || {};
    const allIds = new Set([...Object.keys(base), ...Object.keys(localCrafted || {})]);
    for (const id of allIds) {
      const hasLocal = Object.prototype.hasOwnProperty.call(localCrafted || {}, id);
      if (!hasLocal) continue;
      const curVal = String(localCrafted[id] ?? '');
      const prev = base[id];
      const changedFromShadow = this._shadowCrafted !== null && prevFlat[id] !== curVal;
      if (!prev) {
        base[id] = {
          status: curVal,
          updatedAt: fallbackUpdatedAt || now,
          rev: 1,
          deviceId
        };
      } else if (changedFromShadow && prev.status !== curVal) {
        base[id] = {
          status: curVal,
          updatedAt: Math.max(now, (prev.updatedAt || 0) + 1),
          rev: (prev.rev || 1) + 1,
          deviceId
        };
      }
    }
    return base;
  }

  _captureAndMergeWithRemote({ remoteExists, remoteSnapshotRaw, remotePrimeTargets }) {
    const epochBeforeMerge = this._localMutationEpoch;
    const localSnap = normalizeSnapshot(this.getLocalSnapshot ? this.getLocalSnapshot() : createEmptySnapshot());
    const localTargets = Array.isArray(this.getLocalPrimeTargets?.()) ? [...this.getLocalPrimeTargets()] : [];
    const localRemoved = Array.isArray(this.getLocalRemovedTargets?.()) ? [...this.getLocalRemovedTargets()] : [];
    const localCrafted = this.getLocalCraftedStates ? { ...(this.getLocalCraftedStates() || {}) } : {};

    const remoteSnap = remoteExists && remoteSnapshotRaw
      ? normalizeSnapshot(remoteSnapshotRaw)
      : createEmptySnapshot({ deviceId: localSnap.deviceId, now: 0 });

    const {
      snapshot: mergedSnap,
      changedLocal: changedLocalEntries,
      changedRemote: changedRemoteEntries
    } = mergeInventorySnapshots(localSnap, remoteSnap);

    const localTargetMeta = this._resolveLocalTargetMeta(localTargets, localRemoved, localSnap.deviceId, localSnap.updatedAt);
    const remoteTargetMeta = remoteExists ? remoteSnapshotRaw?.targetMeta : {};
    const remoteRemoved = remoteExists && Array.isArray(remoteSnapshotRaw?.removedTargets)
      ? remoteSnapshotRaw.removedTargets
      : [];
    const mergedT = mergeTargetMeta(localTargetMeta, remoteTargetMeta, {
      localTargets,
      remoteTargets: remoteExists ? (remotePrimeTargets || []) : [],
      localRemoved,
      remoteRemoved,
      localFallbackUpdatedAt: localSnap.updatedAt,
      remoteFallbackUpdatedAt: remoteExists ? remoteSnap.updatedAt : 0,
      localDeviceId: localSnap.deviceId,
      remoteDeviceId: remoteExists ? remoteSnap.deviceId : ''
    });

    const localCraftedMeta = this._resolveLocalCraftedMeta(localCrafted, localSnap.deviceId, localSnap.updatedAt);
    const remoteCraftedStates = remoteExists && remoteSnapshotRaw?.craftedStates && typeof remoteSnapshotRaw.craftedStates === 'object'
      ? remoteSnapshotRaw.craftedStates
      : {};
    const remoteCraftedMeta = remoteExists ? remoteSnapshotRaw?.craftedMeta : {};
    const mergedC = mergeCraftedMeta(localCraftedMeta, remoteCraftedMeta, {
      localStates: localCrafted,
      remoteStates: remoteCraftedStates,
      localFallbackUpdatedAt: localSnap.updatedAt,
      remoteFallbackUpdatedAt: remoteExists ? remoteSnap.updatedAt : 0,
      localDeviceId: localSnap.deviceId,
      remoteDeviceId: remoteExists ? remoteSnap.deviceId : ''
    });

    const buildSnapWithMeta = (snap) => {
      const s = { ...snap };
      if (Object.keys(mergedC.craftedStates).length > 0) s.craftedStates = mergedC.craftedStates;
      if (Object.keys(mergedC.craftedMeta).length > 0) s.craftedMeta = mergedC.craftedMeta;
      if (mergedT.removedTargets.length > 0) s.removedTargets = mergedT.removedTargets;
      if (Object.keys(mergedT.targetMeta).length > 0) s.targetMeta = mergedT.targetMeta;
      return s;
    };

    // P2-F：当快照接近 512KB 上限时自动按水位线阶梯压缩旧墓碑，避免长期同步卡死在 payload_too_large
    let finalMergedSnap = mergedSnap;
    let snapWithMeta = buildSnapWithMeta(finalMergedSnap);
    let extraChangedLocal = false;
    let extraChangedRemote = false;
    if (JSON.stringify(snapWithMeta).length > AUTO_COMPACT_THRESHOLD_BYTES) {
      const nowMs = Date.now();
      for (const days of [90, 30, 7, 1, 0]) {
        const compacted = compactTombstones(finalMergedSnap, { now: nowMs, maxAgeMs: days * 86400_000 });
        if (Object.keys(compacted.entries).length < Object.keys(finalMergedSnap.entries).length) {
          finalMergedSnap = compacted;
          snapWithMeta = buildSnapWithMeta(finalMergedSnap);
          extraChangedLocal = true;
          extraChangedRemote = true;
          if (JSON.stringify(snapWithMeta).length <= AUTO_COMPACT_THRESHOLD_BYTES) break;
        }
      }
    }

    const changedLocal = changedLocalEntries || mergedT.changedLocal || mergedC.changedLocal || extraChangedLocal;
    const changedRemote = changedRemoteEntries || mergedT.changedRemote || mergedC.changedRemote || extraChangedRemote;

    return {
      epochBeforeMerge,
      mergedSnap: finalMergedSnap,
      snapWithMeta,
      mergedTargets: mergedT.primeTargets,
      mergedRemoved: mergedT.removedTargets,
      mergedTargetMeta: mergedT.targetMeta,
      mergedCrafted: mergedC.craftedStates,
      mergedCraftedMeta: mergedC.craftedMeta,
      changedLocal,
      changedRemote
    };
  }

  async _commitMergedLocal(merged, { remoteExists }) {
    // 若在远端写入或等待期间本地又产生了新编辑，绝不能用旧合并结果覆盖本地最新改动
    if (this._localMutationEpoch !== merged.epochBeforeMerge) {
      return false;
    }

    this._shadowTargetMeta = { ...merged.mergedTargetMeta };
    this._shadowCraftedMeta = { ...merged.mergedCraftedMeta };
    this._shadowTargets = [...merged.mergedTargets];
    this._shadowRemoved = [...merged.mergedRemoved];
    this._shadowCrafted = { ...merged.mergedCrafted };

    if (this.applyMergedState && (merged.changedLocal || !remoteExists)) {
      await this.applyMergedState({
        snapshot: merged.mergedSnap,
        primeTargets: merged.mergedTargets,
        craftedStates: merged.mergedCrafted,
        removedTargets: merged.mergedRemoved,
        targetMeta: merged.mergedTargetMeta,
        craftedMeta: merged.mergedCraftedMeta,
        source: remoteExists ? (merged.changedLocal ? 'cloud_pull' : 'cloud_noop') : 'cloud_init'
      });
    }
    return true;
  }

  async syncNow({ pushIfNew = true } = {}) {
    if (!this.isConnected()) return null;

    if (this._syncInFlight) {
      this._resyncRequested = true;
      this._resyncPushIfNew = this._resyncPushIfNew || Boolean(pushIfNew);
      return this._syncInFlight;
    }

    this.status = 'syncing';
    this.lastError = '';
    this._emit();

    const run = async () => {
      try {
        await this._recordBindingIfMissing();
        let nextPushIfNew = Boolean(pushIfNew);
        let lastResult = null;

        for (let pass = 0; pass < 8; pass++) {
          this._resyncRequested = false;
          this._resyncPushIfNew = false;
          const mode = this.getMode();
          const result = mode === 'account'
            ? await this._syncAccount({ pushIfNew: nextPushIfNew })
            : await this._syncCode({ pushIfNew: nextPushIfNew });
          lastResult = result;

          const mutatedDuringPass = this._localMutationEpoch !== result.epochBeforeMerge;
          if (!mutatedDuringPass && !this._resyncRequested) {
            this._dirty = false;
            break;
          }
          nextPushIfNew = nextPushIfNew || this._resyncPushIfNew || mutatedDuringPass;
        }

        this.status = 'synced';
        this.lastSyncedAt = Date.now();
        this.lastError = '';
        this._emit();
        return lastResult;
      } catch (err) {
        this.status = 'error';
        this.lastError = err?.message || '同步失败';
        this._emit();
        throw err;
      } finally {
        this._syncInFlight = null;
      }
    };

    this._syncInFlight = run();
    return this._syncInFlight;
  }

  async _fetchAccountRow(token, userId) {
    const withRev = this._accountRevisionColumnSupported !== false;
    const selectCols = withRev ? 'snapshot,prime_targets,updated_at,revision' : 'snapshot,prime_targets,updated_at';
    let getRes = await this._fetchSupabase(
      `/rest/v1/user_inventories?user_id=eq.${encodeURIComponent(userId)}&select=${selectCols}`,
      { method: 'GET', headers: this._headers(token) }
    );
    let rows = await this._parseResponse(getRes);

    // 兼容尚未执行 revision 迁移的老库
    if (!getRes.ok && withRev && /revision|column/i.test(String(rows?.message || ''))) {
      this._accountRevisionColumnSupported = false;
      getRes = await this._fetchSupabase(
        `/rest/v1/user_inventories?user_id=eq.${encodeURIComponent(userId)}&select=snapshot,prime_targets,updated_at`,
        { method: 'GET', headers: this._headers(token) }
      );
      rows = await this._parseResponse(getRes);
    }

    if (!getRes.ok) {
      throw new Error(rows?.message || '拉取账号云库存失败（请确认已在 Supabase 运行 schema.sql）');
    }

    const remoteRow = Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
    if (remoteRow && typeof remoteRow.revision === 'number') {
      this._accountRevisionColumnSupported = true;
    } else if (remoteRow && remoteRow.revision === undefined) {
      this._accountRevisionColumnSupported = false;
    }
    return remoteRow;
  }

  async _syncAccount({ pushIfNew }) {
    const token = await this._ensureFreshAccessToken();
    const userId = this.session.user.id;

    for (let attempt = 0; attempt < this.maxCasRetries; attempt++) {
      // 1. 先异步拉取远端记录
      const remoteRow = await this._fetchAccountRow(token, userId);
      const remoteExists = Boolean(remoteRow);

      // 2. 读取响应返回后才捕获最新本地状态并合并（P1-01）
      const merged = this._captureAndMergeWithRemote({
        remoteExists,
        remoteSnapshotRaw: remoteRow?.snapshot || null,
        remotePrimeTargets: remoteRow?.prime_targets || []
      });

      const needsWrite = (!remoteExists && pushIfNew) || (remoteExists && merged.changedRemote);

      // 3. 仅在确实有需要写回的变化时才写入（P2-03）
      if (needsWrite) {
        const useCas = this._accountRevisionColumnSupported !== false;
        const expectedRev = remoteExists && typeof remoteRow.revision === 'number' ? remoteRow.revision : 0;

        if (useCas && remoteExists && typeof remoteRow.revision === 'number') {
          const patchRes = await this._fetchSupabase(
            `/rest/v1/user_inventories?user_id=eq.${encodeURIComponent(userId)}&revision=eq.${expectedRev}`,
            {
              method: 'PATCH',
              headers: {
                ...this._headers(token),
                Prefer: 'return=representation'
              },
              body: JSON.stringify({
                snapshot: merged.snapWithMeta,
                prime_targets: merged.mergedTargets,
                revision: expectedRev + 1,
                updated_at: new Date().toISOString()
              })
            }
          );
          const patchBody = await this._parseResponse(patchRes);
          if (!patchRes.ok) {
            throw new Error(translateSyncError(patchBody?.message, '保存账号云库存失败'));
          }
          if (Array.isArray(patchBody) && patchBody.length === 0) {
            // CAS 版本冲突：重读、重合并、有限重试（P1-04）
            continue;
          }
        } else if (useCas && !remoteExists) {
          const postRes = await this._fetchSupabase(
            '/rest/v1/user_inventories',
            {
              method: 'POST',
              headers: {
                ...this._headers(token),
                Prefer: 'return=representation'
              },
              body: JSON.stringify({
                user_id: userId,
                snapshot: merged.snapWithMeta,
                prime_targets: merged.mergedTargets,
                revision: 1,
                updated_at: new Date().toISOString()
              })
            }
          );
          if (postRes.status === 409) {
            continue;
          }
          const postBody = await this._parseResponse(postRes);
          if (!postRes.ok) {
            if (/revision|column/i.test(String(postBody?.message || ''))) {
              this._accountRevisionColumnSupported = false;
              continue;
            }
            throw new Error(postBody?.message || '保存账号云库存失败');
          }
        } else {
          // 兼容未迁移 revision 字段的旧数据库
          const putRes = await this._fetchSupabase(
            '/rest/v1/user_inventories?on_conflict=user_id',
            {
              method: 'POST',
              headers: {
                ...this._headers(token),
                Prefer: 'resolution=merge-duplicates,return=minimal'
              },
              body: JSON.stringify({
                user_id: userId,
                snapshot: merged.snapWithMeta,
                prime_targets: merged.mergedTargets,
                updated_at: new Date().toISOString()
              })
            }
          );
          if (!putRes.ok) {
            const errBody = await this._parseResponse(putRes);
            throw new Error(errBody?.message || '保存账号云库存失败');
          }
        }
      }

      const applied = await this._commitMergedLocal(merged, { remoteExists });
      if (!applied) {
        // 写入期间本地又被用户编辑，立即重读重合并
        continue;
      }

      return {
        snapshot: merged.mergedSnap,
        primeTargets: merged.mergedTargets,
        wroteRemote: needsWrite,
        epochBeforeMerge: merged.epochBeforeMerge
      };
    }

    throw new Error('云端并发写入冲突次数过多，请稍后点击手动同步重试');
  }

  async _syncCode({ pushIfNew }) {
    const creds = await deriveVaultCredentials(this.codeVault.recoveryCode);
    const authHash = await sha256Hex(`wf-relic-cn:server-hash:v1:${creds.authToken}`);

    let remoteOverride = null;

    for (let attempt = 0; attempt < this.maxCasRetries; attempt++) {
      let remote = remoteOverride;
      remoteOverride = null;

      if (!remote) {
        // 1. 通过安全 RPC 读取
        const getRes = await this._fetchSupabase('/rest/v1/rpc/get_code_inventory', {
          method: 'POST',
          headers: this._headers(),
          body: JSON.stringify({
            p_vault_id: creds.vaultId,
            p_auth_hash: authHash
          })
        });
        remote = await this._parseResponse(getRes);
        if (!getRes.ok) {
          throw new Error(remote?.message || '拉取同步码库存失败（请确认已在 Supabase 运行 schema.sql）');
        }
      }

      const remoteExists = Boolean(remote?.exists);
      const remoteHasRevision = typeof remote?.revision === 'number';
      if (remoteHasRevision) {
        this._codeCasSupported = true;
      } else if (this._codeCasSupported === null) {
        this._codeCasSupported = false;
      }

      // 2. 读取完成后再捕获最新本地状态并合并（P1-01）
      const merged = this._captureAndMergeWithRemote({
        remoteExists,
        remoteSnapshotRaw: remote?.snapshot || null,
        remotePrimeTargets: remote?.primeTargets || []
      });

      const needsWrite = (!remoteExists && pushIfNew) || (remoteExists && merged.changedRemote);

      // 3. 仅在有变化或新建时写回（P2-03），带原子修订号 CAS（P1-04）
      if (needsWrite) {
        const rpcPayload = {
          p_vault_id: creds.vaultId,
          p_auth_hash: authHash,
          p_snapshot: merged.snapWithMeta,
          p_prime_targets: merged.mergedTargets
        };
        if (this._codeCasSupported && remoteHasRevision) {
          rpcPayload.p_expected_revision = remoteExists ? remote.revision : 0;
        }

        let upRes = await this._fetchSupabase('/rest/v1/rpc/upsert_code_inventory', {
          method: 'POST',
          headers: this._headers(),
          body: JSON.stringify(rpcPayload)
        });
        let upBody = await this._parseResponse(upRes);

        // 兼容未迁移 5 参数 RPC 的老库：自动降级为 4 参数调用
        if (!upRes.ok && rpcPayload.p_expected_revision !== undefined
          && /p_expected_revision|function.*does not exist|could not find/i.test(String(upBody?.message || ''))) {
          this._codeCasSupported = false;
          delete rpcPayload.p_expected_revision;
          upRes = await this._fetchSupabase('/rest/v1/rpc/upsert_code_inventory', {
            method: 'POST',
            headers: this._headers(),
            body: JSON.stringify(rpcPayload)
          });
          upBody = await this._parseResponse(upRes);
        }

        if (!upRes.ok) {
          throw new Error(translateSyncError(upBody?.message, '上传同步码库存失败'));
        }

        if (upBody?.conflict === true || upBody?.ok === false) {
          // 服务端 CAS 冲突：携带最新快照重合并并重试
          if (upBody.snapshot !== undefined) {
            remoteOverride = {
              exists: Boolean(upBody.snapshot),
              revision: upBody.revision,
              snapshot: upBody.snapshot,
              primeTargets: upBody.primeTargets || []
            };
          }
          continue;
        }
      }

      const applied = await this._commitMergedLocal(merged, { remoteExists });
      if (!applied) {
        continue;
      }

      return {
        snapshot: merged.mergedSnap,
        primeTargets: merged.mergedTargets,
        wroteRemote: needsWrite,
        epochBeforeMerge: merged.epochBeforeMerge
      };
    }

    throw new Error('云端并发写入冲突次数过多，请稍后点击手动同步重试');
  }
}
