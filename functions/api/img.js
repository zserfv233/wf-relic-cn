/**
 * functions/api/img.js
 * EdgeOne Pages / Cloudflare Pages 游戏原版插图与 MOD 卡面边缘代理（仅放行 WFM / WarframeStat 图床 + 7天缓存）
 */

const ALLOWED_IMAGE_PREFIXES = [
  'https://warframe.market/static/assets/',
  'https://cdn.warframestat.us/img/'
];

export async function onRequest(context) {
  const { request } = context;
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method Not Allowed', { status: 405 });
  }

  const incomingUrl = new URL(request.url);
  const rawTarget = incomingUrl.searchParams.get('u') || '';
  const allowed = ALLOWED_IMAGE_PREFIXES.some(prefix => rawTarget.startsWith(prefix));
  if (!allowed) {
    return new Response('Forbidden image origin', { status: 403 });
  }

  try {
    const upstreamRes = await fetch(rawTarget, {
      headers: { 'User-Agent': 'wf-relic-cn-edge/1.0' }
    });
    if (!upstreamRes.ok) {
      return new Response('Upstream image error', { status: upstreamRes.status });
    }
    const contentType = upstreamRes.headers.get('content-type') || 'image/png';
    return new Response(upstreamRes.body, {
      status: 200,
      headers: {
        'Content-Type': contentType,
        'Cache-Control': 'public, max-age=604800, immutable',
        'X-Proxy-By': 'wf-relic-cn-edge'
      }
    });
  } catch {
    return new Response('Image proxy failed', { status: 502 });
  }
}

export default onRequest;
