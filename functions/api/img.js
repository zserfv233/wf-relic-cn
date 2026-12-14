/**
 * functions/api/img.js
 * EdgeOne Pages / Cloudflare Pages 游戏原版插图与 MOD 卡面边缘代理（仅放行 WFM / WarframeStat 图床 + 7天缓存）
 *
 * 安全约束（P2-01）：
 * - 先用 URL 解析并规范化，再校验 origin 与 pathname 前缀，阻止 `../`、`%2e%2e` 路径穿越到站点其它接口
 * - 拒绝编码斜杠 / 反斜杠、凭据、查询串，避免上游二次解码绕过与缓存污染
 * - 不跟随重定向，防止借上游开放重定向变成 SSRF / 开放代理
 * - 只透传 image/* 响应，并加 nosniff + sandbox CSP，杜绝以本站同源提供 HTML/JSON
 */

const ALLOWED_IMAGE_SOURCES = [
  { origin: 'https://warframe.market', pathPrefix: '/static/assets/' },
  { origin: 'https://cdn.warframestat.us', pathPrefix: '/img/' }
];

// cdn.warframestat.us/img/* 会 301 重定向到 WFCD 官方 GitHub 图床，仅允许单跳白名单重定向（仍禁任意跳转防 SSRF）
const ALLOWED_REDIRECT_SOURCES = [
  ...ALLOWED_IMAGE_SOURCES,
  { origin: 'https://raw.githubusercontent.com', pathPrefix: '/wfcd/warframe-items/master/data/img/' }
];

const MAX_TARGET_LENGTH = 2048;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; sandbox",
  'X-Proxy-By': 'wf-relic-cn-edge'
};

function resolveUrlAgainstRules(rawTarget, rules, baseUrl = undefined) {
  if (typeof rawTarget !== 'string' || !rawTarget || rawTarget.length > MAX_TARGET_LENGTH) return null;
  // 拒绝编码斜杠、反斜杠、双重编码 (%25) 及控制字符 (%00-%1f)
  if (/%2f|%5c|%25|%[01][0-9a-f]|\\/i.test(rawTarget)) return null;

  let url;
  try {
    url = baseUrl ? new URL(rawTarget, baseUrl) : new URL(rawTarget);
  } catch {
    return null;
  }

  if (url.username || url.password || url.search || url.hash) return null;
  const rule = rules.find(r => url.origin === r.origin);
  if (!rule) return null;
  // url.pathname 已经过 WHATWG 规范化（`..`、`%2e%2e` 均已折叠），此处校验的是最终请求路径
  if (!url.pathname.startsWith(rule.pathPrefix) || url.pathname.length <= rule.pathPrefix.length) return null;
  return url.href;
}

/**
 * 返回规范化后允许代理的图片地址；不合规时返回 null
 */
export function resolveAllowedImageUrl(rawTarget) {
  return resolveUrlAgainstRules(rawTarget, ALLOWED_IMAGE_SOURCES);
}

function textResponse(body, status, extra = {}) {
  return new Response(body, {
    status,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS, ...extra }
  });
}

export async function onRequest(context) {
  const { request } = context;
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return textResponse('Method Not Allowed', 405);
  }

  const incomingUrl = new URL(request.url);
  const target = resolveAllowedImageUrl(incomingUrl.searchParams.get('u') || '');
  if (!target) {
    return textResponse('Forbidden image origin', 403);
  }

  try {
    const fetchOpts = {
      method: 'GET',
      redirect: 'manual',
      headers: { 'User-Agent': 'wf-relic-cn-edge/1.0', Accept: 'image/*' }
    };
    let upstreamRes = await fetch(target, fetchOpts);
    if (upstreamRes.status >= 300 && upstreamRes.status < 400) {
      const location = upstreamRes.headers.get('location') || '';
      await upstreamRes.body?.cancel?.().catch(() => {});
      const nextTarget = resolveUrlAgainstRules(location, ALLOWED_REDIRECT_SOURCES, target);
      if (!nextTarget) {
        return textResponse('Upstream redirect refused', 502);
      }
      upstreamRes = await fetch(nextTarget, fetchOpts);
      if (upstreamRes.status >= 300 && upstreamRes.status < 400) {
        await upstreamRes.body?.cancel?.().catch(() => {});
        return textResponse('Upstream redirect refused', 502);
      }
    }
    if (!upstreamRes.ok) {
      await upstreamRes.body?.cancel?.().catch(() => {});
      return textResponse('Upstream image error', upstreamRes.status >= 400 && upstreamRes.status < 600 ? upstreamRes.status : 502);
    }
    const contentType = String(upstreamRes.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!/^image\/[a-z0-9.+-]+$/.test(contentType) || contentType === 'image/svg+xml') {
      await upstreamRes.body?.cancel?.().catch(() => {});
      return textResponse('Upstream content is not a raster image', 502);
    }
    const contentLength = Number(upstreamRes.headers.get('content-length') || 0);
    if (Number.isFinite(contentLength) && contentLength > MAX_IMAGE_BYTES) {
      await upstreamRes.body?.cancel?.().catch(() => {});
      return textResponse('Upstream image too large', 502);
    }
    if (request.method === 'HEAD') {
      await upstreamRes.body?.cancel?.().catch(() => {});
    }
    return new Response(request.method === 'HEAD' ? null : upstreamRes.body, {
      status: 200,
      headers: {
        'Content-Type': contentType,
        'Cache-Control': 'public, max-age=604800, immutable',
        ...SECURITY_HEADERS
      }
    });
  } catch {
    return textResponse('Image proxy failed', 502);
  }
}

export default onRequest;
