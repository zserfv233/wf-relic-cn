# 16 位同步码跨设备实时云同步 · 站长配置指南（免费 / 3 分钟）

> 只需站长配置 1 次！配置完成后，所有玩家打开网站都看不到任何技术设置，点一下就能生成 16 位短同步码 `WF-XXXX-XXXX-XXXX-XXXX`，在手机/电脑输入即可自动实时同步库存。

## 第 1 步：创建免费的 Supabase 项目

1. 打开 [https://supabase.com](https://supabase.com)，点 **Start your project** → 用 GitHub 账号登录。
2. 点击 **New project**（Plan 选 **Free - $0/month**）：
   - **Project name**：`wf-relic-cn`
   - **Database Password**：点 **Generate a password** 随机生成即可
   - **Region**：推荐选 **Northeast Asia (Tokyo)** 或 **Southeast Asia (Singapore)**（国内延迟更低）
3. 点击 **Create new project**，等待约 1～2 分钟建库完成。

## 第 2 步：运行初始化 SQL 脚本

1. 左侧菜单点 **SQL Editor** → **New query**。
2. 复制本仓库 [`supabase/schema.sql`](../supabase/schema.sql) 全部内容粘贴进去，点击 **Run**。
3. 底部出现 `Success. No rows returned` 即成功。

## 第 3 步：（可选）关闭邮箱验证

左侧 **Authentication → Sign In / Providers → Email** → 关闭 **Confirm email** → **Save**（只用 16 位同步码可跳过）。

## 第 4 步：复制连接信息填入 `config/sync-config.json`

1. 左下角 **Project Settings → Data API / API Keys**，复制：
   - **Project URL**（`https://xxxx.supabase.co`）
   - **Publishable / anon key**（**注意：不要复制 `service_role` / `secret` key**）
2. 填入仓库根目录 [`config/sync-config.json`](../config/sync-config.json)：

```json
{
  "supabaseUrl": "https://xxxx.supabase.co",
  "supabaseAnonKey": "你的 publishable 或 anon key",
  "workerEndpoint": "",
  "autoSyncDebounceMs": 1000
}
```

3. 提交并推送至 `main` 分支，GitHub Pages 自动部署后全站 16 位同步码即刻生效。
