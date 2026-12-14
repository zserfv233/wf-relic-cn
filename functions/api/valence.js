/**
 * functions/api/valence.js
 * EdgeOne Pages / Cloudflare Pages 武器效价实时边缘接口（终幕武器 & 信条武器）
 * 直接解析 worldstate.wf.wiki 的结构化 tenetCoda 数据，边缘缓存 5 分钟。
 */

const SOURCE_URL = 'https://worldstate.wf.wiki/';
const MAX_HTML_BYTES = 2 * 1024 * 1024;

const SECURITY_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; sandbox",
  'X-Proxy-By': 'wf-relic-cn-edge'
};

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
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return str.slice(openBraceIdx, i + 1);
    }
  }
  return null;
}

export function parseValenceHtml(html) {
  if (typeof html !== 'string' || !html) return null;

  let rawObj = null;
  const escapedMarker = '\\"tenetCoda\\":{';
  const escIdx = html.indexOf(escapedMarker);
  if (escIdx !== -1) {
    const slice = html.slice(escIdx + '\\"tenetCoda\\":'.length, escIdx + 30_000);
    const unescaped = slice.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    rawObj = extractBalancedObject(unescaped, 0);
  }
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

function jsonError(error, status) {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: { ...SECURITY_HEADERS, 'Cache-Control': 'no-store' }
  });
}

export async function onRequest(context) {
  const { request } = context;
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return jsonError('method_not_allowed', 405);
  }

  try {
    const upstreamRes = await fetch(SOURCE_URL, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        Accept: 'text/html,application/xhtml+xml',
        'User-Agent': 'wf-relic-cn-edge/1.0'
      }
    });
    if (upstreamRes.status >= 300 && upstreamRes.status < 400) {
      await upstreamRes.body?.cancel?.().catch(() => {});
      return jsonError('upstream_redirect_refused', 502);
    }
    if (!upstreamRes.ok) {
      await upstreamRes.body?.cancel?.().catch(() => {});
      return jsonError('upstream_unavailable', 502);
    }
    const contentLength = Number(upstreamRes.headers.get('content-length') || 0);
    if (Number.isFinite(contentLength) && contentLength > MAX_HTML_BYTES) {
      await upstreamRes.body?.cancel?.().catch(() => {});
      return jsonError('upstream_too_large', 502);
    }
    const html = await upstreamRes.text();
    if (html.length > MAX_HTML_BYTES) {
      return jsonError('upstream_too_large', 502);
    }
    const payload = parseValenceHtml(html);
    if (!payload) {
      return jsonError('valence_parse_failed', 502);
    }
    const body = JSON.stringify(payload);
    return new Response(request.method === 'HEAD' ? null : body, {
      status: 200,
      headers: {
        ...SECURITY_HEADERS,
        'Cache-Control': 'public, max-age=300, s-maxage=900, stale-while-revalidate=3600'
      }
    });
  } catch {
    return jsonError('valence_proxy_failed', 502);
  }
}

export default onRequest;
