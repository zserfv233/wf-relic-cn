# Supabase 免费云登录与同步码配置指南（2 分钟完成）

本项目前端已完整内置 **「邮箱密码登录/注册」** 与 **「16 位同步码免登录直连」**，无需部署任何后端服务器，直接接入免费版 Supabase 即可全站启用。

## 配置步骤

1. **创建免费项目**
   - 打开 [https://supabase.com](https://supabase.com)，使用 GitHub 账号登录 → **New Project**（区域推荐选 **Singapore / Tokyo**，国内延迟更低）。
2. **初始化数据表与安全策略**
   - 左侧菜单进入 **SQL Editor → New query**，复制本目录下的 `schema.sql` 全部内容粘贴并点击 **Run**。
3. **（可选，推荐）关闭邮箱强制验证，实现注册即登录**
   - 左侧菜单 **Authentication → Providers → Email**，将 **Confirm email** 关闭（这样玩家输入邮箱+密码点注册立刻直接登录，无需等确认邮件）。
4. **把连接信息填入仓库配置**
   - 左侧菜单 **Project Settings → API**，复制：
     - **Project URL**（形如 `https://xxxxxx.supabase.co`）
     - **anon / public key**（或 Publishable key）
   - 填入仓库根目录的 `config/sync-config.json`：
     ```json
     {
       "supabaseUrl": "https://xxxxxx.supabase.co",
       "supabaseAnonKey": "eyJhbGciOi...",
       "workerEndpoint": "",
       "autoSyncDebounceMs": 1000
     }
     ```
   - 提交并推送到 GitHub `main` 分支，GitHub Pages 自动更新后全站玩家即可直接登录或输码看库存。
