/**
 * functions/api/supabase/[[path]].js
 * EdgeOne Pages / Cloudflare Pages 同域边缘代理（仅转发到本项目 Supabase 云同步白名单端点）
 * 让中国大陆玩家无需梯子即可通过自定义域名稳定读写 16 位同步码与账号云库存。
 */

const SUPABASE_ORIGIN = 'https://lidftcfeltlghmwvtucp.supabase.co';
const ALLOWED_EXACT_PATHS = new Set([
  '/rest/v1/user_inventories',
  '/rest/v1/rpc/get_code_inventory',
  '/rest/v1/rpc/upsert_code_inventory',
  '/auth/v1/signup',
  '/auth/v1/token',
  '/auth/v1/logout'
]);

const ALLOWED_METHODS = new Set(['GET', 'HEAD', 'POST', 'PATCH', 'OPTIONS']);

function resolveCorsOrigin(request) {
  const origin = request.headers.get('origin') || '';
  if (!origin) return '';
  try {
    const incoming = new URL(request.url);
    if (origin === incoming.origin) return origin;
    const o = new URL(origin);
    if (o.protocol === 'https:' && (/^(www\.)?wfrelic\.xyz$/i.test(o.hostname) || /\.edgeone\.dev$/i.test(o.hostname) || o.hostname === 'zserfv233.github.io')) {
      return origin;
    }
  } catch {
    return '';
  }
  return '';
}

function jsonError(error, status) {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store'
    }
  });
}

export async function onRequest(context) {
  const { request } = context;
  const method = request.method.toUpperCase();

  if (!ALLOWED_METHODS.has(method)) {
    return jsonError('method_not_allowed', 405);
  }

  const incomingUrl = new URL(request.url);
  const rawSub = incomingUrl.pathname.replace(/^\/api\/supabase/, '') || '/';
  // 拒绝任何包含编码点/斜杠的模糊路径
  if (/%2e|%2f|%5c|\\/i.test(rawSub)) {
    return jsonError('forbidden_path', 403);
  }

  let normalizedPath;
  try {
    normalizedPath = new URL(rawSub, SUPABASE_ORIGIN).pathname;
  } catch {
    return jsonError('forbidden_path', 403);
  }

  if (!ALLOWED_EXACT_PATHS.has(normalizedPath)) {
    return jsonError('forbidden_path', 403);
  }

  const corsOrigin = resolveCorsOrigin(request);

  if (method === 'OPTIONS') {
    const headers = {
      'Access-Control-Allow-Methods': 'GET, POST, PATCH, OPTIONS',
      'Access-Control-Allow-Headers': 'apikey, authorization, content-type, prefer',
      'X-Content-Type-Options': 'nosniff',
      Vary: 'Origin'
    };
    if (corsOrigin) headers['Access-Control-Allow-Origin'] = corsOrigin;
    return new Response(null, { status: 204, headers });
  }

  const upstreamUrl = `${SUPABASE_ORIGIN}${normalizedPath}${incomingUrl.search}`;
  const fwdHeaders = new Headers();
  for (const name of ['apikey', 'authorization', 'content-type', 'prefer', 'accept']) {
    const val = request.headers.get(name);
    if (val) fwdHeaders.set(name, val);
  }

  const hasBody = !['GET', 'HEAD'].includes(method);
  let upstreamRes;
  try {
    upstreamRes = await fetch(upstreamUrl, {
      method,
      redirect: 'manual',
      headers: fwdHeaders,
      body: hasBody ? request.body : undefined
    });
  } catch {
    return jsonError('upstream_failed', 502);
  }

  if (upstreamRes.status >= 300 && upstreamRes.status < 400) {
    await upstreamRes.body?.cancel?.().catch(() => {});
    return jsonError('upstream_redirect_refused', 502);
  }

  const outHeaders = new Headers();
  for (const name of ['content-type', 'content-range']) {
    const val = upstreamRes.headers.get(name);
    if (val) outHeaders.set(name, val);
  }
  outHeaders.set('X-Content-Type-Options', 'nosniff');
  outHeaders.set('Cache-Control', 'no-store');
  outHeaders.set('X-Proxy-By', 'wf-relic-cn-edge');
  if (corsOrigin) {
    outHeaders.set('Access-Control-Allow-Origin', corsOrigin);
    outHeaders.set('Vary', 'Origin');
  }

  return new Response(upstreamRes.body, {
    status: upstreamRes.status,
    headers: outHeaders
  });
}

export default onRequest;
