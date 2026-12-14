/**
 * scripts/local-sync-server.mjs
 * 本地开发与全链路验证服务器：同时托管静态站点 + Cloudflare Worker 云同步 API (/api/v1/*)
 * 用法：node scripts/local-sync-server.mjs [--port 8788]
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import worker from '../workers/inventory-sync/src/worker.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon'
};

/**
 * 创建内存（或可选持久化文件）KV 适配器，100% 模拟 Cloudflare Workers KV 接口
 */
export function createMemoryKv(persistFile = null) {
  const map = new Map();
  if (persistFile && fs.existsSync(persistFile)) {
    try {
      const obj = JSON.parse(fs.readFileSync(persistFile, 'utf8'));
      for (const [k, v] of Object.entries(obj)) map.set(k, String(v));
    } catch {
      // ignore
    }
  }
  const flush = () => {
    if (!persistFile) return;
    fs.mkdirSync(path.dirname(persistFile), { recursive: true });
    fs.writeFileSync(persistFile, JSON.stringify(Object.fromEntries(map), null, 2));
  };
  return {
    async get(key) {
      return map.has(key) ? map.get(key) : null;
    },
    async put(key, value) {
      map.set(key, String(value));
      flush();
    },
    async delete(key) {
      map.delete(key);
      flush();
    },
    _dump() {
      return Object.fromEntries(map);
    }
  };
}

/**
 * 启动本地一体化服务器（静态前端 + Worker /api/v1/*）
 */
export function createLocalAppServer({ rootDir = ROOT_DIR, kv = createMemoryKv(), injectLocalEndpoint = true } = {}) {
  return http.createServer(async (req, res) => {
    try {
      const host = req.headers.host || '127.0.0.1';
      const reqUrl = new URL(req.url || '/', `http://${host}`);

      // 1. /api/v1/* 转发给真实的 Cloudflare Worker 处理函数
      if (reqUrl.pathname.startsWith('/api/v1/')) {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const bodyBuf = Buffer.concat(chunks);

        const webReq = new Request(reqUrl.toString(), {
          method: req.method,
          headers: Object.entries(req.headers).reduce((acc, [k, v]) => {
            if (Array.isArray(v)) acc[k] = v.join(', ');
            else if (v !== undefined) acc[k] = v;
            return acc;
          }, {}),
          body: ['GET', 'HEAD', 'OPTIONS'].includes(req.method) ? undefined : bodyBuf
        });

        const webRes = await worker.fetch(webReq, { INVENTORY_KV: kv, ALLOWED_ORIGIN: '*' });
        res.statusCode = webRes.status;
        webRes.headers.forEach((val, key) => res.setHeader(key, val));
        const respBuf = Buffer.from(await webRes.arrayBuffer());
        res.end(respBuf);
        return;
      }

      // 1b. 本地预览时将 /api/valence 与 /api/world 代理至线上今日情报接口
      if (reqUrl.pathname === '/api/valence' || reqUrl.pathname === '/api/world') {
        const upstream = `https://wf-relic-cn-live.zserfv233.chatgpt.site${reqUrl.pathname}`;
        const upRes = await fetch(upstream, { headers: { Accept: 'application/json' } });
        const bodyText = await upRes.text();
        res.writeHead(upRes.status, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store'
        });
        res.end(bodyText);
        return;
      }

      // 2. 本地预览模式下动态将 /config/sync-config.json 指向同源 Worker API，开箱即测
      if (injectLocalEndpoint && reqUrl.pathname === '/config/sync-config.json') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({
          workerEndpoint: `http://${host}`,
          autoSyncDebounceMs: 400
        }));
        return;
      }

      // 3. 静态文件服务
      let relPath = decodeURIComponent(reqUrl.pathname);
      if (relPath === '/') relPath = '/index.html';
      const safePath = path.normalize(relPath).replace(/^(\.\.[/\\])+/, '');
      const absPath = path.join(rootDir, safePath);

      if (!absPath.startsWith(rootDir) || !fs.existsSync(absPath) || fs.statSync(absPath).isDirectory()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('404 Not Found');
        return;
      }

      const ext = path.extname(absPath).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cache-Control': 'no-cache'
      });
      fs.createReadStream(absPath).pipe(res);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const portIdx = process.argv.indexOf('--port');
  const port = portIdx !== -1 && process.argv[portIdx + 1] ? Number(process.argv[portIdx + 1]) : 8788;
  const server = createLocalAppServer();
  server.listen(port, '127.0.0.1', () => {
    console.log(`🚀 wf-relic-cn 本地预览 + Worker 云同步服务已启动: http://127.0.0.1:${port}`);
  });
}
