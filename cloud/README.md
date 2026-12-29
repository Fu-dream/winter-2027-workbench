# 云端可选扩展说明（学习工作台）

> **三层顺序不变**：① **先在本机直接学习**（不配置任何云服务也能完整使用、导出纯模板与个人备份）；② **需要换设备接着学**时再接入账号云同步（当前以 **TechClub 自建后端** 为主路径，同时兼容 **Supabase**）；③ **需要手机网页发飞书群**时再自选部署下方 Cloudflare Worker 脱敏中转。

本目录包含三套**独立可选、默认关闭**的云端扩展（工作台未配置时不发出任何账号或中转请求）：

1. **主路径：自建轻量 Node + SQLite 账号、资料与云同步后端**（[`selfhosted-server/`](./selfhosted-server/)）
   - 运行依赖：Node.js ≥ 22.13（内置 `node:sqlite`，零外部 npm 依赖、无需 `sudo`）。
   - 统一承载邮箱+密码注册/登录（支持可选 `INVITE_CODE` 邀请码）、会话管理、学习计划同步（`wb_plans_v1`，每人默认 100 份计划配额）与独立个人资料同步（`wb_profiles_v1`）。
   - 生产环境必须显式配置规范 HTTPS `PUBLIC_URL`（服务端绝不从 `Host` 推导项目地址），并仅挂载经过 `tools/release/check-release.mjs` 校验的白名单静态暂存目录（公共 16 文件 + `sw.js`）。
   - 忘记密码请由管理员核验身份后通过本地交互式 CLI `ops/reset-password.mjs` 重置（拒绝命令行明文密码参数）；完整恢复材料与演练要求见 [`selfhosted-server/ops/RECOVERY.md`](./selfhosted-server/ops/RECOVERY.md)。
   - 账号退出不会删除本机副本，本机奖励账本与飞书配置不上传云端。

2. **兼容选项：Supabase 云同步**（[`SUPABASE_SETUP.md`](./SUPABASE_SETUP.md)）
   - 需先获得数据库操作授权，再一次性执行核心计划表 [`supabase-schema.sql`](./supabase-schema.sql) 与可选资料表 [`profile-schema.sql`](./profile-schema.sql)。
   - 未建 `wb_profiles_v1` 时资料自动降级为仅本机保存，不影响计划同步。
   - **绝不经过下方 Cloudflare Worker，也绝不上传飞书配置、Token、Webhook 或本地真题库。**

3. **自愿分享扩展：手机 PWA 飞书队友群中转（Cloudflare Worker）**（[`worker.js`](./worker.js)、[`wrangler.toml.example`](./wrangler.toml.example)）
   - 仅用于 iPhone / 网页 PWA 用户主动把 **6 项脱敏进度摘要** 推送到官方飞书/Lark 自定义机器人（禁用跳转、不写入团队表、不接触学习存档与账号凭据；禁止公开榜、催签与自动群发）。
   - 网页端中转口令默认仅保存在当前页面内存，退出账号或关闭页面即失效。

---

## 一、部署静态前端（仅发布白名单暂存目录）

**重要安全规则**：无论使用自建托管、GitHub Pages 还是 Cloudflare Pages，**严禁直接把整个仓库根目录作为 Web 发布根**，只应发布经过白名单清单构建出的纯前端暂存目录（仅含 `tools/release/assets-manifest.json` 声明的 16 个公共文件 + `sw.js`，可选空 `.nojekyll`；不含 `data/`、`cloud/`、`tools/`、`.env` 或内部文档）。

发布后在手机浏览器打开受控 HTTPS 网址：
- **iOS Safari**：点底部分享按钮 → **「添加到主屏幕」**；
- **Android Chrome / Edge**：点右上角菜单 → **「安装应用 / 添加到主屏幕」**（或使用正式签名的 Android APK，APK 无需云中转即可原生推送官方飞书机器人）。

---

## 二、可选部署 Cloudflare Worker 群消息中转

> 第三方云平台额度及计费政策以其官方最新公告为准，部署前请自行核对。

1. 登录 Cloudflare Dashboard → **`Workers & Pages`** → 新建 Worker（如 `workbench-team-relay`）。
2. 将本目录 [`worker.js`](./worker.js) 全文粘贴并部署。
3. 在该 Worker 的 **`Settings → Variables and Secrets`** 添加加密 Secret：
   - `FEISHU_TEAM_WEBHOOK_URL`：官方飞书/Lark 自定义机器人 Webhook 地址（`https://open.feishu.cn/open-apis/bot/v2/hook/...` 或 `open.larksuite.com`）
   - `FEISHU_TEAM_WEBHOOK_SECRET`：如机器人开启签名校验则填写，否则留空
   - `RELAY_ACCESS_TOKEN`：自定义访问口令（建议 12 位以上随机字符）
   - `ALLOWED_ORIGIN`（可选 Text）：锁定为你的受控 HTTPS 站点 origin（如 `https://study.example.invalid`）
4. 打开工作台 **「分享进度」** → **「设备共用群设置」** → 切到 **「手机中转」**，填入规范 HTTPS Worker 地址与访问口令（仅驻留当前页面内存，修改地址须重新输入口令），点 **「测试连接」** 后即可先预检再发送 6 项脱敏进度。
