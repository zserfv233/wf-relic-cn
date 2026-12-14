/**
 * functions/api/live.js
 * EdgeOne Pages / Cloudflare Pages 今日情报边缘加速代理（严格白名单 + 边缘缓存）
 */

const ALLOWED_TARGETS = {
  pc: { url: 'https://api.warframestat.us/pc/', ttl: 45 },
  vaultTrader: { url: 'https://api.warframestat.us/pc/vaultTrader', ttl: 120 },
  voidTrader: { url: 'https://api.warframestat.us/pc/voidTrader', ttl: 120 },
  worldstate: { url: 'https://oracle.browse.wf/worldState.json', ttl: 45 },
  valence: { url: 'https://oracle.browse.wf/min', ttl: 300 }
};

export async function onRequest(context) {
  const { request } = context;
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response(JSON.stringify({ error: 'method_not_allowed' }), {
      status: 405,
      headers: { 'Content-Type': 'application/json; charset=utf-8' }
    });
  }

  const incomingUrl = new URL(request.url);
  const targetKey = incomingUrl.searchParams.get('target') || '';
  const target = ALLOWED_TARGETS[targetKey];
  if (!target) {
    return new Response(JSON.stringify({ error: 'forbidden_target' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json; charset=utf-8' }
    });
  }

  try {
    const upstreamRes = await fetch(target.url, {
      headers: {
        Accept: 'application/json',
        'User-Agent': 'wf-relic-cn-edge/1.0'
      }
    });
    const body = await upstreamRes.text();
    return new Response(body, {
      status: upstreamRes.status,
      headers: {
        'Content-Type': upstreamRes.headers.get('content-type') || 'application/json; charset=utf-8',
        'Cache-Control': upstreamRes.ok ? `public, max-age=${target.ttl}` : 'no-store',
        'X-Proxy-By': 'wf-relic-cn-edge'
      }
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: 'upstream_failed', detail: String(err?.message || err) }), {
      status: 502,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
    });
  }
}

export default onRequest;
