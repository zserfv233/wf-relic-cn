# .xyz 域名 + 腾讯云 EdgeOne Pages 国内直连部署指南（免备案 / 免费托管）

仓库已内置 `functions/api/` 边缘加速函数（自动代理 16 位同步码 Supabase、今日情报 API 与游戏原版插图），绑定自定义 `.xyz` 域名到 EdgeOne Pages 即可实现国内免梯子全功能直连。

## 步骤摘要

1. 购买 `.xyz` 域名（阿里云 / 腾讯云首年约 ¥10～¥18；6～9 位纯数字 `.xyz` 在海外注册商常年约 $0.99/年）。
2. 登录 [EdgeOne Pages](https://edgeone.ai/products/pages)（免费版），连接 GitHub 仓库 `zserfv233/wf-relic-cn`：
   - 分支：`main`
   - 框架：`None / Static`
   - 构建命令：留空
   - 输出目录：`.`（根目录）
3. 在项目 **Domain Management** 添加你的 `.xyz` 域名（免备案选「全球可用区·不含中国大陆」），按提示在域名商后台添加 CNAME 记录即可自动启用 HTTPS 与全站同域加速。
