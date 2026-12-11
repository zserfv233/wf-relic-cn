/**
 * js/lib/sync-client.js
 * 跨设备恢复码云同步客户端（原生 Web Crypto 派生凭证 + Cloudflare Worker KV 主通道 + GitHub Gist 免服务器通道）
 * 保证原始恢复码绝不明文上传，支持多端自动防抖同步、切回标签页自动拉取合并、清浏览器缓存一键恢复
 */

import {
  createEmptySnapshot,
  normalizeSnapshot,
  mergeInventorySnapshots
} from './inventory.js';

// 32 字符易读字母表（剔除 0/O/1/I，避免手机与电脑跨屏手输看错）
export const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ALPHABET_MAP = new Map([...RECOVERY_ALPHABET].map((ch, idx) => [ch, idx]));

const LS_SYNC_META_KEY = 'wf_relic_cn_sync_meta_v1';

/**
 * 计算 15 位主体字符的校验位（第 16 位），输入手误时离线立即拦截
 */
function computeChecksumChar(body15) {
  let acc = 7;
  for (let i = 0; i < body15.length; i++) {
    const val = ALPHABET_MAP.get(body15[i]) ?? 0;
    acc = (acc + val * (i + 3)) % 32;
  }
  return RECOVERY_ALPHABET[acc];
}

/**
 * 将 16 位原始字符格式化为 WF-XXXX-XXXX-XXXX-XXXX
 */
export function formatRecoveryCode(raw16) {
  const s = String(raw16 || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const core = s.startsWith('WF') && s.length === 18 ? s.slice(2) : s;
  if (core.length !== 16) return s;
  return `WF-${core.slice(0, 4)}-${core.slice(4, 8)}-${core.slice(8, 12)}-${core.slice(12, 16)}`;
}

/**
 * 生成全新高熵恢复码（75 bit 随机熵 + 5 bit 校验位）
 */
export function generateRecoveryCode() {
  const bytes = new Uint8Array(15);
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 15; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  let body = '';
  for (let i = 0; i < 15; i++) {
    body += RECOVERY_ALPHABET[bytes[i] & 31];
  }
  const check = computeChecksumChar(body);
  return formatRecoveryCode(body + check);
}

/**
 * 校验用户输入的恢复码是否合法
 */
export function validateRecoveryCode(input) {
  if (!input || typeof input !== 'string') {
    return { valid: false, error: '请输入恢复码' };
  }
  const cleaned = input.trim().toUpperCase().replace(/[\s\-_]/g, '');
  const core = cleaned.startsWith('WF') && cleaned.length === 18 ? cleaned.slice(2) : cleaned;

  if (core.length !== 16) {
    return { valid: false, error: '恢复码长度应为 16 位字符（格式：WF-XXXX-XXXX-XXXX-XXXX）' };
  }

  for (const ch of core) {
    if (!ALPHABET_MAP.has(ch)) {
      return { valid: false, error: `恢复码包含无效字符 "${ch}"（不含数字 0、1 及字母 O、I）` };
    }
  }

  const body15 = core.slice(0, 15);
  const actualCheck = core[15];
  const expectedCheck = computeChecksumChar(body15);
  if (actualCheck !== expectedCheck) {
    return { valid: false, error: '恢复码校验未通过，请检查是否有输错的字母或数字' };
  }

  return {
    valid: true,
    raw: core,
    formatted: formatRecoveryCode(core)
  };
}

/**
 * SHA-256 十六进制摘要（兼容浏览器与 Node.js Web Crypto）
 */
export async function sha256Hex(message) {
  const data = new TextEncoder().encode(message);
  const hashBuf = await globalThis.crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hashBuf), b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * 从恢复码单向派生云端 Vault ID 与鉴权 Token（原始恢复码永不离开本地设备）
 */
export async function deriveVaultCredentials(recoveryCodeInput) {
  const checked = validateRecoveryCode(recoveryCodeInput);
  if (!checked.valid) {
    throw new Error(checked.error);
  }
  const vaultHash = await sha256Hex(`wf-relic-cn:vault-id:v1:${checked.raw}`);
  const authToken = await sha256Hex(`wf-relic-cn:auth-token:v1:${checked.raw}`);
  return {
    formattedCode: checked.formatted,
    rawCode: checked.raw,
    vaultId: vaultHash.slice(0, 32),
    authToken
  };
}

/**
 * 编码/解码跨设备一键连接口令（当用户使用自定义 Worker 地址或 Gist 模式时，复制一条口令即可在手机端连上）
 */
function toBase64Url(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(b64url) {
  const pad = b64url.replace(/-/g, '+').replace(/_/g, '/');
  const padded = pad + '='.repeat((4 - (pad.length % 4)) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

export function encodePortableConnectToken(config) {
  if (!config || typeof config !== 'object') return '';
  if (config.provider === 'gist' && config.gistToken && config.gistId) {
    return 'WFGIST1-' + toBase64Url(JSON.stringify({
      p: 'gist',
      id: config.gistId,
      t: config.gistToken
    }));
  }
  if (config.recoveryCode && config.endpoint) {
    return 'WFSYNC1-' + toBase64Url(JSON.stringify({
      p: 'worker',
      c: config.recoveryCode,
      e: config.endpoint
    }));
  }
  return config.recoveryCode || '';
}

export function parseConnectInput(rawInput, defaultEndpoint = '') {
  const text = String(rawInput || '').trim();
  if (!text) {
    return { ok: false, error: '请输入恢复码或跨设备连接口令' };
  }

  if (text.startsWith('WFSYNC1-')) {
    try {
      const obj = JSON.parse(fromBase64Url(text.slice('WFSYNC1-'.length)));
      const checked = validateRecoveryCode(obj.c);
      if (!checked.valid) return { ok: false, error: checked.error };
      return {
        ok: true,
        provider: 'worker',
        recoveryCode: checked.formatted,
        endpoint: normalizeEndpointUrl(obj.e || defaultEndpoint)
      };
    } catch {
      return { ok: false, error: '跨设备连接口令格式损坏，请重新复制' };
    }
  }

  if (text.startsWith('WFGIST1-')) {
    try {
      const obj = JSON.parse(fromBase64Url(text.slice('WFGIST1-'.length)));
      if (!obj.t || !obj.id) return { ok: false, error: 'Gist 同步口令缺少必要字段' };
      return {
        ok: true,
        provider: 'gist',
        gistId: String(obj.id).trim(),
        gistToken: String(obj.t).trim()
      };
    } catch {
      return { ok: false, error: 'Gist 同步口令格式损坏，请重新复制' };
    }
  }

  const checked = validateRecoveryCode(text);
  if (!checked.valid) {
    return { ok: false, error: checked.error };
  }
  return {
    ok: true,
    provider: 'worker',
    recoveryCode: checked.formatted,
    endpoint: normalizeEndpointUrl(defaultEndpoint)
  };
}

export function normalizeEndpointUrl(url) {
  if (!url || typeof url !== 'string') return '';
  return url.trim().replace(/\/+$/, '');
}

/**
 * 库存云同步协调器
 */
export class InventorySyncManager {
  /**
   * @param {Object} opts
   * @param {Function} opts.getLocalSnapshot () => Snapshot
   * @param {Function} opts.applyMergedSnapshot (snapshot, metaInfo) => Promise<void> | void
   * @param {Function} [opts.onStatusChange] (stateObj) => void
   * @param {Function} [opts.fetchImpl] 默认 globalThis.fetch
   * @param {string} [opts.defaultEndpoint] config/sync-config.json 中的默认 Worker URL
   * @param {number} [opts.debounceMs] 自动同步防抖毫秒数
   */
  constructor({
    getLocalSnapshot,
    applyMergedSnapshot,
    onStatusChange = () => {},
    fetchImpl = (...args) => globalThis.fetch(...args),
    defaultEndpoint = '',
    debounceMs = 1000,
    storageKey = LS_SYNC_META_KEY
  }) {
    this.getLocalSnapshot = getLocalSnapshot;
    this.applyMergedSnapshot = applyMergedSnapshot;
    this.onStatusChange = onStatusChange;
    this.fetchImpl = fetchImpl;
    this.defaultEndpoint = normalizeEndpointUrl(defaultEndpoint);
    this.debounceMs = debounceMs;
    this.storageKey = storageKey;

    this.meta = this._loadMeta();
    this.status = this._computeInitialStatus();
    this.lastError = null;
    this._debounceTimer = null;
    this._inFlight = null;
    this._pendingPush = false;
  }

  _loadMeta() {
    try {
      if (typeof localStorage !== 'undefined') {
        const raw = localStorage.getItem(this.storageKey);
        if (raw) {
          const parsed = JSON.parse(raw);
          return {
            provider: parsed.provider || 'worker',
            recoveryCode: parsed.recoveryCode || '',
            endpoint: normalizeEndpointUrl(parsed.endpoint || this.defaultEndpoint),
            gistId: parsed.gistId || '',
            gistToken: parsed.gistToken || '',
            revision: parsed.revision || 0,
            lastSyncedAt: parsed.lastSyncedAt || null
          };
        }
      }
    } catch {
      // ignore
    }
    return {
      provider: 'worker',
      recoveryCode: '',
      endpoint: this.defaultEndpoint,
      gistId: '',
      gistToken: '',
      revision: 0,
      lastSyncedAt: null
    };
  }

  _saveMeta() {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(this.storageKey, JSON.stringify(this.meta));
      }
    } catch {
      // ignore
    }
  }

  _computeInitialStatus() {
    if (this.meta.provider === 'gist' && this.meta.gistToken && this.meta.gistId) {
      return 'synced';
    }
    if (this.meta.recoveryCode) {
      return this.getEffectiveEndpoint() ? 'synced' : 'needs_endpoint';
    }
    return 'disconnected';
  }

  getEffectiveEndpoint() {
    return normalizeEndpointUrl(this.meta.endpoint || this.defaultEndpoint);
  }

  isConfigured() {
    if (this.meta.provider === 'gist') {
      return Boolean(this.meta.gistToken && this.meta.gistId);
    }
    return Boolean(this.meta.recoveryCode && this.getEffectiveEndpoint());
  }

  hasRecoveryCode() {
    return Boolean(this.meta.recoveryCode) || (this.meta.provider === 'gist' && Boolean(this.meta.gistId));
  }

  getState() {
    const endpoint = this.getEffectiveEndpoint();
    const portableToken = this.meta.provider === 'gist'
      ? encodePortableConnectToken({
          provider: 'gist',
          gistId: this.meta.gistId,
          gistToken: this.meta.gistToken
        })
      : (endpoint && endpoint !== this.defaultEndpoint
          ? encodePortableConnectToken({
              provider: 'worker',
              recoveryCode: this.meta.recoveryCode,
              endpoint
            })
          : this.meta.recoveryCode);

    return {
      status: this.status,
      provider: this.meta.provider,
      recoveryCode: this.meta.recoveryCode,
      endpoint,
      defaultEndpoint: this.defaultEndpoint,
      gistId: this.meta.gistId,
      revision: this.meta.revision,
      lastSyncedAt: this.meta.lastSyncedAt,
      lastError: this.lastError,
      portableToken,
      isConfigured: this.isConfigured()
    };
  }

  _setStatus(status, errorMsg = null) {
    this.status = status;
    this.lastError = errorMsg;
    this.onStatusChange(this.getState());
  }

  setEndpoint(endpointUrl) {
    this.meta.endpoint = normalizeEndpointUrl(endpointUrl);
    this._saveMeta();
    if (this.meta.recoveryCode && this.meta.provider === 'worker') {
      if (this.getEffectiveEndpoint()) {
        this.syncNow({ pushIfNew: true }).catch(() => {});
      } else {
        this._setStatus('needs_endpoint');
      }
    } else {
      this.onStatusChange(this.getState());
    }
  }

  /**
   * 创建全新云同步恢复码并立即上传当前本地库存
   */
  async createNewCloudVault({ customEndpoint } = {}) {
    const code = generateRecoveryCode();
    this.meta.provider = 'worker';
    this.meta.recoveryCode = code;
    if (customEndpoint !== undefined) {
      this.meta.endpoint = normalizeEndpointUrl(customEndpoint);
    }
    this.meta.revision = 0;
    this._saveMeta();

    if (!this.getEffectiveEndpoint()) {
      this._setStatus('needs_endpoint');
      return { ok: true, recoveryCode: code, needsEndpoint: true };
    }

    const res = await this.syncNow({ pushIfNew: true });
    return { ...res, recoveryCode: code };
  }

  /**
   * 使用已有恢复码或跨设备口令连接云端库存（支持清浏览器后完整恢复）
   */
  async connectWithCode(inputStr, { customEndpoint } = {}) {
    const fallbackEp = normalizeEndpointUrl(customEndpoint || this.meta.endpoint || this.defaultEndpoint);
    const parsed = parseConnectInput(inputStr, fallbackEp);
    if (!parsed.ok) {
      throw new Error(parsed.error);
    }

    if (parsed.provider === 'gist') {
      this.meta = {
        ...this.meta,
        provider: 'gist',
        gistId: parsed.gistId,
        gistToken: parsed.gistToken,
        revision: 0
      };
      this._saveMeta();
      return await this.syncNow({ pushIfNew: true });
    }

    this.meta = {
      ...this.meta,
      provider: 'worker',
      recoveryCode: parsed.recoveryCode,
      endpoint: parsed.endpoint || fallbackEp,
      revision: 0
    };
    this._saveMeta();

    if (!this.getEffectiveEndpoint()) {
      this._setStatus('needs_endpoint');
      return { ok: false, needsEndpoint: true, recoveryCode: parsed.recoveryCode };
    }

    return await this.syncNow({ pushIfNew: true });
  }

  /**
   * 使用 GitHub Gist Token 初始化免服务器云同步（纯静态 GitHub Pages 零部署直连备选）
   */
  async setupGistVault({ gistToken, gistId = '' }) {
    const token = String(gistToken || '').trim();
    if (!token) throw new Error('请输入有效的 GitHub Personal Access Token (仅需 gist 权限)');

    this._setStatus('syncing');
    const headers = {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    };

    let targetGistId = String(gistId || '').trim();
    if (!targetGistId) {
      // 创建一个私密 Gist 承载当前库存快照
      const localSnap = normalizeSnapshot(this.getLocalSnapshot());
      const createRes = await this.fetchImpl('https://api.github.com/gists', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          description: 'wf-relic-cn Warframe 跨设备云同步库存数据',
          public: false,
          files: {
            'wf-relic-cn-inventory.json': {
              content: JSON.stringify({
                revision: 1,
                updatedAt: Date.now(),
                snapshot: localSnap
              }, null, 2)
            }
          }
        })
      });
      if (!createRes.ok) {
        this._setStatus('error', `Gist 创建失败 (HTTP ${createRes.status})，请检查 Token 是否有 gist 权限`);
        throw new Error(`Gist 创建失败 (HTTP ${createRes.status})`);
      }
      const created = await createRes.json();
      targetGistId = created.id;
    }

    this.meta = {
      ...this.meta,
      provider: 'gist',
      gistId: targetGistId,
      gistToken: token,
      lastSyncedAt: Date.now()
    };
    this._saveMeta();
    return await this.syncNow({ pushIfNew: true });
  }

  /**
   * 断开当前设备的云同步绑定（保留本地库存数据）
   */
  disconnect() {
    if (this._debounceTimer) {
      clearTimeout(this._debounceTimer);
      this._debounceTimer = null;
    }
    this.meta = {
      provider: 'worker',
      recoveryCode: '',
      endpoint: this.getEffectiveEndpoint(),
      gistId: '',
      gistToken: '',
      revision: 0,
      lastSyncedAt: null
    };
    this._saveMeta();
    this._setStatus('disconnected');
  }

  /**
   * 本地库存发生变更后调用：自动防抖推送至云端
   */
  schedulePush() {
    if (!this.hasRecoveryCode()) return;
    if (!this.isConfigured()) {
      this._setStatus('needs_endpoint');
      return;
    }
    this._pendingPush = true;
    this._setStatus('pending');
    if (this._debounceTimer) clearTimeout(this._debounceTimer);
    this._debounceTimer = setTimeout(() => {
      this._debounceTimer = null;
      this.syncNow({ pushIfNew: true }).catch(() => {});
    }, this.debounceMs);
  }

  /**
   * 立即执行一次双向拉取 + LWW 合并 + 按需回写
   */
  async syncNow({ pushIfNew = true } = {}) {
    if (!this.isConfigured()) {
      if (this.meta.recoveryCode && !this.getEffectiveEndpoint()) {
        this._setStatus('needs_endpoint');
      }
      return { ok: false, reason: 'not_configured' };
    }

    if (this._inFlight) {
      return this._inFlight;
    }

    this._inFlight = (async () => {
      this._setStatus('syncing');
      try {
        const result = this.meta.provider === 'gist'
          ? await this._syncViaGist({ pushIfNew })
          : await this._syncViaWorker({ pushIfNew });
        this._pendingPush = false;
        this.meta.lastSyncedAt = Date.now();
        this._saveMeta();
        this._setStatus('synced');
        return result;
      } catch (err) {
        const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
        this._setStatus(isOffline ? 'offline_queued' : 'error', err.message || '云同步失败');
        throw err;
      } finally {
        this._inFlight = null;
      }
    })();

    return this._inFlight;
  }

  async _syncViaWorker({ pushIfNew }) {
    const endpoint = this.getEffectiveEndpoint();
    const creds = await deriveVaultCredentials(this.meta.recoveryCode);
    const url = `${endpoint}/api/v1/vault/${creds.vaultId}`;
    const authHeaders = {
      Authorization: `Bearer ${creds.authToken}`,
      'Content-Type': 'application/json'
    };

    // 1. 先拉取远端快照
    const getRes = await this.fetchImpl(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${creds.authToken}` }
    });

    const localSnap = normalizeSnapshot(this.getLocalSnapshot());

    if (getRes.status === 404) {
      // 云端尚无该恢复码对应的 Vault：若允许初始化或本地有库存则推送建库
      if (!pushIfNew && Object.keys(localSnap.entries).length === 0) {
        return { ok: true, action: 'empty_remote', snapshot: localSnap };
      }
      const putRes = await this.fetchImpl(url, {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({
          snapshot: localSnap,
          baseRevision: 0
        })
      });
      if (!putRes.ok) {
        const errBody = await putRes.json().catch(() => ({}));
        throw new Error(errBody.error || `云端写入失败 (HTTP ${putRes.status})`);
      }
      const saved = await putRes.json();
      const finalSnap = normalizeSnapshot(saved.snapshot || localSnap);
      this.meta.revision = saved.revision || 1;
      await this.applyMergedSnapshot(finalSnap, { source: 'cloud_init' });
      return { ok: true, action: 'created', revision: this.meta.revision, snapshot: finalSnap };
    }

    if (!getRes.ok) {
      const errBody = await getRes.json().catch(() => ({}));
      throw new Error(errBody.error || `云端读取失败 (HTTP ${getRes.status})`);
    }

    const remotePayload = await getRes.json();
    const remoteSnap = normalizeSnapshot(remotePayload.snapshot || createEmptySnapshot());

    // 2. 本地与云端执行逐条目 LWW 无损合并
    const { snapshot: mergedSnap, changedLocal, changedRemote } = mergeInventorySnapshots(localSnap, remoteSnap);

    if (changedLocal) {
      await this.applyMergedSnapshot(mergedSnap, { source: 'cloud_pull' });
    }

    // 3. 若本地有较新的改动（或待推送标记），回写至云端（服务端也会再次执行 LWW 合并保证并发安全）
    if (changedRemote || this._pendingPush) {
      const putRes = await this.fetchImpl(url, {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({
          snapshot: mergedSnap,
          baseRevision: remotePayload.revision || 0
        })
      });
      if (!putRes.ok) {
        const errBody = await putRes.json().catch(() => ({}));
        throw new Error(errBody.error || `云端同步写入失败 (HTTP ${putRes.status})`);
      }
      const putPayload = await putRes.json();
      const serverSnap = normalizeSnapshot(putPayload.snapshot || mergedSnap);
      this.meta.revision = putPayload.revision || (remotePayload.revision || 0) + 1;
      await this.applyMergedSnapshot(serverSnap, { source: 'cloud_merged' });
      return { ok: true, action: 'merged_and_pushed', revision: this.meta.revision, snapshot: serverSnap };
    }

    this.meta.revision = remotePayload.revision || this.meta.revision;
    return { ok: true, action: changedLocal ? 'pulled' : 'up_to_date', revision: this.meta.revision, snapshot: mergedSnap };
  }

  async _syncViaGist({ pushIfNew }) {
    const headers = {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${this.meta.gistToken}`,
      'Content-Type': 'application/json'
    };
    const url = `https://api.github.com/gists/${this.meta.gistId}`;
    const getRes = await this.fetchImpl(url, { method: 'GET', headers });
    if (!getRes.ok) {
      throw new Error(`Gist 读取失败 (HTTP ${getRes.status})`);
    }
    const gist = await getRes.json();
    const fileObj = gist.files?.['wf-relic-cn-inventory.json'] || Object.values(gist.files || {})[0];
    let remotePayload = { revision: 0, snapshot: createEmptySnapshot() };
    if (fileObj?.content) {
      try {
        remotePayload = JSON.parse(fileObj.content);
      } catch {
        // ignore malformed
      }
    }

    const localSnap = normalizeSnapshot(this.getLocalSnapshot());
    const remoteSnap = normalizeSnapshot(remotePayload.snapshot || createEmptySnapshot());
    const { snapshot: mergedSnap, changedLocal, changedRemote } = mergeInventorySnapshots(localSnap, remoteSnap);

    if (changedLocal) {
      await this.applyMergedSnapshot(mergedSnap, { source: 'gist_pull' });
    }

    if (changedRemote || this._pendingPush || (!fileObj && pushIfNew)) {
      const nextRev = (remotePayload.revision || 0) + 1;
      const patchRes = await this.fetchImpl(url, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          files: {
            'wf-relic-cn-inventory.json': {
              content: JSON.stringify({
                revision: nextRev,
                updatedAt: Date.now(),
                snapshot: mergedSnap
              }, null, 2)
            }
          }
        })
      });
      if (!patchRes.ok) {
        throw new Error(`Gist 更新失败 (HTTP ${patchRes.status})`);
      }
      this.meta.revision = nextRev;
      return { ok: true, action: 'gist_pushed', revision: nextRev, snapshot: mergedSnap };
    }

    this.meta.revision = remotePayload.revision || 1;
    return { ok: true, action: changedLocal ? 'gist_pulled' : 'up_to_date', revision: this.meta.revision, snapshot: mergedSnap };
  }
}
