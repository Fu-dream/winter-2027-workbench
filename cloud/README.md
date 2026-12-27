# 方案 C：手机端真·桌面图标 PWA + 4G/5G 随时推飞书（零费用开源部署指南）

这套方案由两部分组成，全部使用免费额度且**零密钥入库**：

1. **静态前端托管（GitHub Pages / Cloudflare Pages）**：提供 HTTPS 网址，让手机浏览器点击 **「添加到主屏幕」** 时直接显示专属猫耳星娘独立图标，并由 `sw.js` 支持断网秒开；
2. **Cloudflare Worker 云中转（`cloud/worker.js`）**：免费版每天 10 万次请求，替手机端安全保存飞书群机器人 Webhook 地址与签名校验 Secret，解决浏览器 CORS 跨域拦截，并用个人访问口令防止陌生人盗推。

---

## 一、3 分钟部署前端 HTTPS（获得手机桌面独立图标）

任选其一（推荐 Cloudflare Pages 或 GitHub Pages）：

- **GitHub Pages**：将本仓库推到你的 GitHub（仓库已通过 `.gitignore` 严格隔离个人数据与密钥）→ `Settings → Pages` → 选择分支根目录保存 → 约 1 分钟拿到 `https://<你的用户名>.github.io/<仓库名>/`。
- **Cloudflare Pages**：登录 Cloudflare → `Workers & Pages → Create → Pages` → 关联 GitHub 仓库（框架选 `None`，构建命令留空，输出目录留空）→ 自动拿到 `https://<项目名>.pages.dev/`。

手机浏览器打开该 HTTPS 网址：
- **iOS Safari**：点底部分享按钮 → **「添加到主屏幕」**；
- **Android Chrome / Edge**：点右上角菜单 → **「安装应用 / 添加到主屏幕」**。

---

## 二、2 分钟部署云中转 Worker（不用装命令行，网页直接粘）

1. 登录 [Cloudflare Dashboard](https://dash.cloudflare.com/) → 左侧 **`Workers & Pages`** → **`Create`** → **`Create Worker`** → 起名如 `winter2027-relay` → 点 **`Deploy`**。
2. 点 **`Edit code`**，将本目录 [`worker.js`](./worker.js) 全文粘贴覆盖，点右上角 **`Deploy`**。
3. 回到该 Worker 的 **`Settings → Variables and Secrets`**，添加以下环境变量（类型全部选 **Secret 加密**）：
   - `FEISHU_TEAM_WEBHOOK_URL`：你的飞书队友群自定义机器人 Webhook 地址
   - `FEISHU_TEAM_WEBHOOK_SECRET`：若机器人开启了签名校验则填 Secret（未开启可不填）
   - `RELAY_ACCESS_TOKEN`：你自己设定的个人口令（建议 12 位以上字母数字，防他人盗推）
   - `ALLOWED_ORIGIN`（可选，选 Text）：填你的 Pages 域名如 `https://yourname.github.io`，进一步锁定来源
4. 复制 Worker 的网址（如 `https://winter2027-relay.<你的子域>.workers.dev`）。

---

## 三、在手机工作台填入（10 秒生效）

1. 打开手机桌面上的 **「2027寒假执行台」** 图标 → 点底部 **`飞书`** → 点顶部 **`⚙ 连接配置`** → 切到 **`☁ 手机云中转`**。
2. 填入你的 **Worker 网址**、**个人口令** 与 **成员昵称**，点 **「保存并测试连通」**（凭据仅存本机浏览器独立存储键，**绝不写入导出备份 JSON**）。
3. 之后无论在「**今日收尾**」还是「**飞书联动**」，手机在 4G/5G 下都能一键做 **Dry-Run 预检** 和 **推送今日脱敏进度到飞书队友群**！
