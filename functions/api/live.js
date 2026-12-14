/**
 * functions/api/live.js
 * EdgeOne Pages / Cloudflare Pages 今日情报边缘加速代理（严格白名单 + 仅放行 JSON + 安全头 + 边缘缓存）
 */

const ALLOWED_TARGETS = {
  pc: { url: 'https://api.warframestat.us/pc/', ttl: 45 },
  vaultTrader: { url: 'https://api.warframestat.us/pc/vaultTrader', ttl: 120 },
  voidTrader: { url: 'https://api.warframestat.us/pc/voidTrader', ttl: 120 },
  worldstate: { url: 'https://oracle.browse.wf/worldState.json', ttl: 45 },
  valence: { url: 'https://oracle.browse.wf/min', ttl: 300 }
};

const MAX_JSON_BYTES = 8 * 1024 * 1024;

const SECURITY_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; sandbox",
  'X-Proxy-By': 'wf-relic-cn-edge'
};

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

  const incomingUrl = new URL(request.url);
  const targetKey = incomingUrl.searchParams.get('target') || '';
  const target = ALLOWED_TARGETS[targetKey];
  if (!target) {
    return jsonError('forbidden_target', 403);
  }

  try {
    const upstreamRes = await fetch(target.url, {
      redirect: 'manual',
      headers: {
        Accept: 'application/json',
        'User-Agent': 'wf-relic-cn-edge/1.0'
      }
    });

    if (upstreamRes.status >= 300 && upstreamRes.status < 400) {
      await upstreamRes.body?.cancel?.().catch(() => {});
      return jsonError('upstream_redirect_refused', 502);
    }

    const rawCt = String(upstreamRes.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!rawCt.includes('json')) {
      await upstreamRes.body?.cancel?.().catch(() => {});
      return jsonError('upstream_non_json', 502);
    }

    const declaredLen = Number(upstreamRes.headers.get('content-length') || 0);
    if (Number.isFinite(declaredLen) && declaredLen > MAX_JSON_BYTES) {
      await upstreamRes.body?.cancel?.().catch(() => {});
      return jsonError('upstream_too_large', 502);
    }

    const body = request.method === 'HEAD' ? null : await upstreamRes.text();
    if (request.method === 'HEAD') {
      await upstreamRes.body?.cancel?.().catch(() => {});
    } else if (body && body.length > MAX_JSON_BYTES) {
      return jsonError('upstream_too_large', 502);
    }

    return new Response(body, {
      status: upstreamRes.status,
      headers: {
        ...SECURITY_HEADERS,
        'Cache-Control': upstreamRes.ok ? `public, max-age=${target.ttl}` : 'no-store'
      }
    });
  } catch {
    return jsonError('upstream_failed', 502);
  }
}

export default onRequest;
