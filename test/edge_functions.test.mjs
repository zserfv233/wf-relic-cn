import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import supabaseProxy from '../functions/api/supabase/[[path]].js';
import liveProxy from '../functions/api/live.js';
import imgProxy from '../functions/api/img.js';

describe('EdgeOne / Cloudflare Pages 国内加速边缘代理函数安全白名单', () => {
  it('Supabase 代理仅放行 /rest/v1/ 与 /auth/v1/，拒绝任意路径', async () => {
    const res = await supabaseProxy({
      request: new Request('https://example.xyz/api/supabase/admin/secret', { method: 'GET' })
    });
    assert.strictEqual(res.status, 403);

    const optRes = await supabaseProxy({
      request: new Request('https://example.xyz/api/supabase/rest/v1/rpc/get_code_inventory', { method: 'OPTIONS' })
    });
    assert.strictEqual(optRes.status, 204);
  });

  it('今日情报代理仅放行白名单 target，拒绝任意参数', async () => {
    const res = await liveProxy({
      request: new Request('https://example.xyz/api/live?target=evil', { method: 'GET' })
    });
    assert.strictEqual(res.status, 403);

    const postRes = await liveProxy({
      request: new Request('https://example.xyz/api/live?target=pc', { method: 'POST' })
    });
    assert.strictEqual(postRes.status, 405);
  });

  it('游戏插图代理严格校验 WFM / WarframeStat 前缀，防止开放代理滥用', async () => {
    const res = await imgProxy({
      request: new Request('https://example.xyz/api/img?u=https://evil.example.com/a.png', { method: 'GET' })
    });
    assert.strictEqual(res.status, 403);
  });
});
