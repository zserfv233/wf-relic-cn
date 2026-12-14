/**
 * functions/api/supabase/[[path]].js
 * EdgeOne Pages / Cloudflare Pages 同域边缘代理（仅转发到本项目 Supabase 云同步接口）
 * 让中国大陆玩家无需梯子即可通过自定义域名稳定读写 16 位同步码与账号云库存。
 */

const SUPABASE_ORIGIN = 'https://lidftcfeltlghmwvtucp.supabase.co';
const ALLOWED_PREFIXES = ['/rest/v1/', '/auth/v1/'];

export async function onRequest(context) {
  const { request } = context;

  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'apikey, authorization, content-type, prefer'
      }
    });
  }

  const incomingUrl = new URL(request.url);
  const subPath = incomingUrl.pathname.replace(/^\/api\/supabase/, '') || '/';
  if (!ALLOWED_PREFIXES.some(p => subPath.startsWith(p))) {
    return new Response(JSON.stringify({ error: 'forbidden_path' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json; charset=utf-8' }
    });
  }

  const upstreamUrl = `${SUPABASE_ORIGIN}${subPath}${incomingUrl.search}`;
  const fwdHeaders = new Headers();
  for (const name of ['apikey', 'authorization', 'content-type', 'prefer', 'accept']) {
    const val = request.headers.get(name);
    if (val) fwdHeaders.set(name, val);
  }

  const hasBody = !['GET', 'HEAD'].includes(request.method.toUpperCase());
  const upstreamRes = await fetch(upstreamUrl, {
    method: request.method,
    headers: fwdHeaders,
    body: hasBody ? request.body : undefined
  });

  const outHeaders = new Headers();
  for (const name of ['content-type', 'content-range']) {
    const val = upstreamRes.headers.get(name);
    if (val) outHeaders.set(name, val);
  }
  outHeaders.set('Cache-Control', 'no-store');
  outHeaders.set('X-Proxy-By', 'wf-relic-cn-edge');

  return new Response(upstreamRes.body, {
    status: upstreamRes.status,
    headers: outHeaders
  });
}

export default onRequest;
