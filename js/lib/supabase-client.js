/**
 * js/lib/supabase-client.js
 * 零外部 CDN 依赖的 Supabase Auth（邮箱密码登录/注册）+ 同步码云库存客户端
 * 直接调用标准 HTTPS REST / Auth / RPC 接口，支持纯静态 GitHub Pages 托管与 LWW 无冲突合并
 */

import {
  createEmptySnapshot,
  normalizeSnapshot,
  mergeInventorySnapshots
} from './inventory.js';
import {
  generateRecoveryCode,
  deriveVaultCredentials,
  sha256Hex
} from './sync-client.js';

const LS_SESSION_KEY = 'wf_supabase_session_v1';
const LS_CODE_KEY = 'wf_supabase_code_v1';
const LS_OVERRIDE_KEY = 'wf_supabase_override_v1';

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

function mergePrimeTargets(remoteTargets = [], localTargets = [], removedSet = new Set()) {
  const out = [];
  const seen = new Set();
  for (const list of [localTargets, remoteTargets]) {
    if (!Array.isArray(list)) continue;
    for (const id of list) {
      if (typeof id === 'string' && id && !seen.has(id) && !removedSet.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
  }
  return out;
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
    fetchImpl = (...args) => globalThis.fetch(...args),
    getLocalSnapshot,
    getLocalPrimeTargets = () => [],
    getLocalCraftedStates = () => ({}),
    getLocalRemovedTargets = () => [],
    applyMergedState,
    onStateChange = () => {}
  } = {}) {
    this.defaultUrl = normalizeBaseUrl(defaultUrl);
    this.defaultAnonKey = String(defaultAnonKey || '').trim();
    this.debounceMs = debounceMs;
    this.fetch = fetchImpl;
    this.getLocalSnapshot = getLocalSnapshot;
    this.getLocalPrimeTargets = getLocalPrimeTargets;
    this.getLocalCraftedStates = getLocalCraftedStates;
    this.getLocalRemovedTargets = getLocalRemovedTargets;
    this.applyMergedState = applyMergedState;
    this.onStateChange = onStateChange;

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
      lastError: this.lastError
    };
  }

  _emit() {
    this.onStateChange(this.getState());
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

    // 若后台关闭了 Confirm email，会直接返回 access_token
    if (body.access_token && body.user?.id) {
      this._saveSession(body);
      this.codeVault = null;
      writeJsonStorage(LS_CODE_KEY, null);
      this._emit();
      await this.syncNow({ pushIfNew: true });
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

    this._saveSession(body);
    this.codeVault = null;
    writeJsonStorage(LS_CODE_KEY, null);
    this._emit();
    await this.syncNow({ pushIfNew: true });
    return { signedIn: true, email: this.session.user.email };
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

  async _ensureFreshAccessToken() {
    if (!this.session?.accessToken) throw new Error('未登录');
    if (this.session.expiresAt && Date.now() < this.session.expiresAt - 60_000) {
      return this.session.accessToken;
    }
    if (!this.session.refreshToken) return this.session.accessToken;

    const res = await this._fetchSupabase('/auth/v1/token?grant_type=refresh_token', {
      method: 'POST',
      headers: this._headers(),
      body: JSON.stringify({ refresh_token: this.session.refreshToken })
    });
    const body = await this._parseResponse(res);
    if (!res.ok || !body.access_token) {
      await this.signOut();
      throw new Error('登录状态已过期，请重新登录');
    }
    this._saveSession(body);
    return this.session.accessToken;
  }

  /**
   * 退出登录 / 断开当前同步码绑定（保留本机库存）
   */
  async signOut() {
    clearTimeout(this._syncTimer);
    if (this.session?.accessToken && this.isConfigured()) {
      try {
        await this._fetchSupabase('/auth/v1/logout', {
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
  async connectWithCode(rawCode) {
    if (!this.isConfigured()) {
      throw new Error('站点尚未配置 Supabase 地址与 Key，请先填写配置');
    }
    const creds = await deriveVaultCredentials(rawCode);
    this.session = null;
    writeJsonStorage(LS_SESSION_KEY, null);
    this.codeVault = { recoveryCode: creds.formattedCode };
    writeJsonStorage(LS_CODE_KEY, this.codeVault);
    this._emit();
    await this.syncNow({ pushIfNew: true });
    return { recoveryCode: creds.formattedCode };
  }

  scheduleSync() {
    if (!this.isConnected()) return;
    clearTimeout(this._syncTimer);
    this._syncTimer = setTimeout(() => {
      this.syncNow({ pushIfNew: true }).catch(() => {});
    }, this.debounceMs);
  }

  async syncNow({ pushIfNew = true } = {}) {
    if (!this.isConnected()) return null;
    if (this._syncInFlight) return this._syncInFlight;

    this.status = 'syncing';
    this.lastError = '';
    this._emit();

    const run = async () => {
      try {
        const mode = this.getMode();
        const result = mode === 'account'
          ? await this._syncAccount({ pushIfNew })
          : await this._syncCode({ pushIfNew });
        this.status = 'synced';
        this.lastSyncedAt = Date.now();
        this.lastError = '';
        this._emit();
        return result;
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

  async _syncAccount({ pushIfNew }) {
    const token = await this._ensureFreshAccessToken();
    const userId = this.session.user.id;
    const localSnap = normalizeSnapshot(this.getLocalSnapshot ? this.getLocalSnapshot() : createEmptySnapshot());
    const localTargets = this.getLocalPrimeTargets ? this.getLocalPrimeTargets() : [];

    // 1. 拉取远端记录
    const getRes = await this._fetchSupabase(
      `/rest/v1/user_inventories?user_id=eq.${encodeURIComponent(userId)}&select=snapshot,prime_targets,updated_at`,
      { method: 'GET', headers: this._headers(token) }
    );
    const rows = await this._parseResponse(getRes);
    if (!getRes.ok) {
      throw new Error(rows?.message || '拉取账号云库存失败（请确认已在 Supabase 运行 schema.sql）');
    }

    const remoteRow = Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
    const remoteSnap = remoteRow?.snapshot ? normalizeSnapshot(remoteRow.snapshot) : createEmptySnapshot();
    const { snapshot: mergedSnap } = mergeInventorySnapshots(localSnap, remoteSnap);
    const localRemoved = Array.isArray(this.getLocalRemovedTargets?.()) ? this.getLocalRemovedTargets() : [];
    const remoteRemoved = Array.isArray(remoteRow?.snapshot?.removedTargets) ? remoteRow.snapshot.removedTargets : [];
    const localTargetSet = new Set(Array.isArray(localTargets) ? localTargets : []);
    // 本地若重新显式加入了目标，则清除其删除墓碑；否则合并两端删除墓碑防止死灰复燃
    const mergedRemoved = [...new Set([...remoteRemoved, ...localRemoved])].filter(id => !localTargetSet.has(id) || localRemoved.includes(id));
    const removedSet = new Set(mergedRemoved);
    const mergedTargets = mergePrimeTargets(remoteRow?.prime_targets, localTargets, removedSet);
    const localCrafted = this.getLocalCraftedStates ? this.getLocalCraftedStates() : {};
    const remoteCrafted = remoteRow?.snapshot?.craftedStates && typeof remoteRow.snapshot.craftedStates === 'object'
      ? remoteRow.snapshot.craftedStates
      : {};
    const mergedCrafted = { ...remoteCrafted, ...localCrafted };
    const snapWithMeta = { ...mergedSnap };
    if (Object.keys(mergedCrafted).length > 0) snapWithMeta.craftedStates = mergedCrafted;
    if (mergedRemoved.length > 0) snapWithMeta.removedTargets = mergedRemoved;

    if (this.applyMergedState) {
      await this.applyMergedState({
        snapshot: mergedSnap,
        primeTargets: mergedTargets,
        craftedStates: mergedCrafted,
        removedTargets: mergedRemoved,
        source: remoteRow ? 'cloud_pull' : 'cloud_init'
      });
    }

    // 2. 写回合并后的最新数据
    if (pushIfNew || remoteRow) {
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
            snapshot: snapWithMeta,
            prime_targets: mergedTargets,
            updated_at: new Date().toISOString()
          })
        }
      );
      if (!putRes.ok) {
        const errBody = await this._parseResponse(putRes);
        throw new Error(errBody?.message || '保存账号云库存失败');
      }
    }

    return { snapshot: mergedSnap, primeTargets: mergedTargets };
  }

  async _syncCode({ pushIfNew }) {
    const creds = await deriveVaultCredentials(this.codeVault.recoveryCode);
    const authHash = await sha256Hex(`wf-relic-cn:server-hash:v1:${creds.authToken}`);
    const localSnap = normalizeSnapshot(this.getLocalSnapshot ? this.getLocalSnapshot() : createEmptySnapshot());
    const localTargets = this.getLocalPrimeTargets ? this.getLocalPrimeTargets() : [];

    // 1. 通过安全 RPC 读取
    const getRes = await this._fetchSupabase('/rest/v1/rpc/get_code_inventory', {
      method: 'POST',
      headers: this._headers(),
      body: JSON.stringify({
        p_vault_id: creds.vaultId,
        p_auth_hash: authHash
      })
    });
    const remote = await this._parseResponse(getRes);
    if (!getRes.ok) {
      throw new Error(remote?.message || '拉取同步码库存失败（请确认已在 Supabase 运行 schema.sql）');
    }

    const remoteSnap = remote?.exists && remote.snapshot ? normalizeSnapshot(remote.snapshot) : createEmptySnapshot();
    const { snapshot: mergedSnap } = mergeInventorySnapshots(localSnap, remoteSnap);
    const localRemoved = Array.isArray(this.getLocalRemovedTargets?.()) ? this.getLocalRemovedTargets() : [];
    const remoteRemoved = Array.isArray(remote?.snapshot?.removedTargets) ? remote.snapshot.removedTargets : [];
    const localTargetSet = new Set(Array.isArray(localTargets) ? localTargets : []);
    const mergedRemoved = [...new Set([...remoteRemoved, ...localRemoved])].filter(id => !localTargetSet.has(id) || localRemoved.includes(id));
    const removedSet = new Set(mergedRemoved);
    const mergedTargets = mergePrimeTargets(remote?.primeTargets, localTargets, removedSet);
    const localCrafted = this.getLocalCraftedStates ? this.getLocalCraftedStates() : {};
    const remoteCrafted = remote?.snapshot?.craftedStates && typeof remote.snapshot.craftedStates === 'object'
      ? remote.snapshot.craftedStates
      : {};
    const mergedCrafted = { ...remoteCrafted, ...localCrafted };
    const snapWithMeta = { ...mergedSnap };
    if (Object.keys(mergedCrafted).length > 0) snapWithMeta.craftedStates = mergedCrafted;
    if (mergedRemoved.length > 0) snapWithMeta.removedTargets = mergedRemoved;

    if (this.applyMergedState) {
      await this.applyMergedState({
        snapshot: mergedSnap,
        primeTargets: mergedTargets,
        craftedStates: mergedCrafted,
        removedTargets: mergedRemoved,
        source: remote?.exists ? 'cloud_pull' : 'cloud_init'
      });
    }

    // 2. 通过安全 RPC 写回合并结果
    if (pushIfNew || remote?.exists) {
      const upRes = await this._fetchSupabase('/rest/v1/rpc/upsert_code_inventory', {
        method: 'POST',
        headers: this._headers(),
        body: JSON.stringify({
          p_vault_id: creds.vaultId,
          p_auth_hash: authHash,
          p_snapshot: snapWithMeta,
          p_prime_targets: mergedTargets
        })
      });
      if (!upRes.ok) {
        const errBody = await this._parseResponse(upRes);
        throw new Error(errBody?.message || '上传同步码库存失败');
      }
    }

    return { snapshot: mergedSnap, primeTargets: mergedTargets };
  }
}
