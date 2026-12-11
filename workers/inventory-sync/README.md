# wf-relic-cn 跨设备恢复码云库存同步服务 (Cloudflare Worker + KV)

本目录提供 `wf-relic-cn` 的无账号恢复码云库存同步后端，可免费部署于 Cloudflare Workers + Workers KV 免费额度。

## 安全与同步机制

1. **零明文恢复码**：浏览器通过 Web Crypto `SHA-256` 从用户的 16 位带校验恢复码（`WF-XXXX-XXXX-XXXX-XXXX`）单向派生 `vaultId`（32 位十六进制）与 `authToken`（64 位十六进制），服务端仅存储 `authToken` 的二次哈希。
2. **多设备无损合并 (LWW CRDT)**：每次 `PUT /api/v1/vault/:vaultId` 时，Worker 会按单条目修改时间戳（`updatedAt`）与删除墓碑自动合并服务端与客户端快照，电脑与手机同时修改不同物品不会互相覆盖。
3. **清理浏览器一键恢复**：即使清空浏览器 `localStorage` 与 `IndexedDB`，在任意设备输入保存的恢复码即可完整拉回云端库存。

## 三步快速部署

```bash
cd workers/inventory-sync

# 1. 登录 Cloudflare 并创建 KV 命名空间
npx wrangler login
npx wrangler kv namespace create INVENTORY_KV

# 2. 将终端输出的 KV id 填入 wrangler.toml 的 [[kv_namespaces]] id 字段，然后部署：
npx wrangler deploy
```

部署完成后，将终端输出的 Worker URL（形如 `https://wf-relic-cn-sync.<你的子域名>.workers.dev`）填入仓库根目录 `config/sync-config.json` 的 `"workerEndpoint"` 字段并推送到 `main`，全站电脑与手机即可直接仅凭 `WF-XXXX-XXXX-XXXX-XXXX` 短恢复码自动同步。
