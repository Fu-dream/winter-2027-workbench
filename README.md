# 2027 寒假 50 天与年度竞赛执行工作台（开源可配置版）

面向工科竞赛备赛（默认内置 **140h 路线 B 修订版 + 24h 单列机动缓冲** 模板）的轻量本地执行工作台：支持 **单机离线使用**、**队友群单向脱敏进度同步**，以及**可选个人私有飞书 6 表双向对账**。

> **隐私与安全原则**：仓库零密钥、零个人数据、零硬编码飞书资源 ID。个人进度存档、飞书表绑定与 Webhook 凭据全部隔离在本地忽略文件与系统用户级环境变量中。

---

## 三步快速上手

### 第 1 步：桌面应用 1 分钟启动（零依赖、零杀毒误报）

1. **Windows 桌面应用模式（推荐）**：首次双击 **`安装桌面应用.bat`**，会自动在桌面和当前目录生成带**原创猫耳星娘专属图标**的 **`2027寒假执行台`** 应用图标并弹出无边框独立应用窗口（全程使用 Windows 微软签名原生宿主，**0 杀毒误报、0 运行库依赖**；用完直接点软件左下角 **`关闭应用`** 自动保存并停服）。
2. **移动端双发（GitHub Actions 一键自动产出安卓 `.apk` + 苹果/通用 PWA）**：
   - **Android 原生 `.apk`（免云中转直推飞书）**：本仓库内置极简原生 WebView 壳 `android/`（构建时自动同步根目录 `index.html + src/` 与猫耳星娘图标，零重复源码）与 `.github/workflows/release-dual.yml`。将仓库推至 GitHub 并打标签（如 `git tag v1.0.0 && git push origin v1.0.0`），约 2 分钟即自动在 **GitHub Releases** 产出可直装的 `Winter2027Workbench-v1.0.0.apk`；手机装完后进「6 飞书联动 → ⚙ 连接配置」填队友群 Webhook，4G/5G 下直接原生推飞书群（绕过浏览器 CORS，免配 Cloudflare Worker）。
   - **iPhone / 跨端浏览器 PWA**：同一流水线在推送 `main` 时自动部署至 **GitHub Pages**（需在仓库 `Settings → Pages → Source` 选 **`GitHub Actions`**），iPhone Safari「添加到主屏幕」即得猫耳星娘桌面图标 + 离线秒开；iPhone 需 4G/5G 推飞书时可按 [`cloud/README.md`](./cloud/README.md) 挂 0 费用 Cloudflare Worker。
   - **应急单文件离线版**：也可本地运行 `build-app.ps1 -PackMobileHtml` 生成 `dist/2027寒假执行台-手机离线版.html`。
   - *可选正式固定签名*：如需后续新版本 `.apk` 直接覆盖安装且不丢手机本地数据，可在 GitHub 仓库 `Settings → Secrets and variables → Actions` 配置 `ANDROID_KEYSTORE_BASE64`、`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS`、`ANDROID_KEY_PASSWORD`（未配置时自动使用默认测试签名，照样产出可装 `.apk`）。
3. **打包队友分发版 ZIP**：运行 `build-app.ps1 -PackTeammateZip -PackMobileHtml`，自动生成剥离所有个人数据并通过隐私门禁校验的 `dist/2027寒假执行台-队友分发版.zip` 与手机单文件离线版。
4. **效率特性（融合多款开源工作台优点）**：
   - **任务直连专注计时**：任意周任务旁点 **`▶`** 直接绑定并启动专注计时，侧边栏实时显示聚焦任务与计时条，提交学时自动写入任务名；
   - **50 天分类节奏热力图**：在「50 天周计划」按主线着色展示 1/10–2/28 每日强度、春节不断签连击与硬模考日标记，点击任意日期格直达当日补录；
   - **今日收尾一键复盘（`E`）**：汇总当日学时、连续天数与复盘收获，一键保存、复制脱敏日报或直推飞书队友群（自动适配本机服务或手机云中转）；
   - **全键盘快捷键（`?`）**：`1–6` 切视图、`T` 启停计时、`N` 5 秒快记、`E` 今日收尾、`?` 查快捷键。
5. **替换为自己的规划模板（可选）**：
   - 默认加载 `src/plans/route-b-140h.js`（140h 承诺 + 24h 机动、春节 2/5–2/13 零强制、1/31 首考熔断、3/1–4/11 禁 V2.0 投板焊调）。
   - 队友或开源用户如需定制自己的周计划/赛道，复制 **`src/plans/custom.example.js`** 为 **`src/plans/custom.js`**（已被 `.gitignore` 忽略），在 `index.html` 中 `./src/data.js` 之前引入即可生效。

---

### 第 2 步：接入飞书队友群进度同步（图形化配置，零黑框）

采用**单向脱敏卡片推送**，个人 6 表保持私有，队友之间互不污染彼此数据：

1. 在飞书队友学习群内点击「群设置 → 群机器人 → 添加机器人 → **自定义机器人**」，复制生成的 Webhook 地址（建议同时开启「签名校验」并复制 Secret）。
2. 打开工作台左侧 **`6 飞书联动`** → 点右上角 **`⚙ 连接配置`**（无需开命令行黑框；也保留了 `配置飞书连接.bat` 命令行入口）：填入你的**成员昵称**、粘贴 **Webhook 地址**与 **Secret**（密码掩码输入，直接写入 Windows 用户级环境变量 `FEISHU_TEAM_WEBHOOK_URL` / `FEISHU_TEAM_WEBHOOK_SECRET`，绝不写入代码或 JSON），点 **「保存队友群 Webhook」**。
3. 在 **「② 队友群今日进度同步」** 查看实时卡片预览 → 先点 **「预检（Dry-Run）」** 核验脱敏与通道就绪态 → 确认无误后点 **「推送今日进度到队友群」**。

> **严格脱敏范围**：仅推送「成员昵称 / 日期 / 主线方向 / 今日有效学时 / 今日完成摘要 / 当前卡点」6 项字段；后端自动拦截疑似本地路径与飞书内部链接/ID，绝不推送个人错题本、首考熔断细节或个人表链接。
>
> **可选双通道**：除了推荐给全队共用的「群自定义机器人 Webhook」，已登录 `lark-cli` 的用户也可在「② 队友群今日进度同步」直接切换到「本机 `lark-cli` 直推群聊」，享受同一套 6 字段脱敏与 `--dry-run` 预检保护。
>
> **可选团队多维表格**：如团队希望把大家的每日摘要汇总进一张共享表，可建一张独立多维表格（字段：`成员`、`日期`、`主线方向`、`有效学时`、`今日完成摘要`、`当前卡点`），在 `配置飞书连接.bat` 选 **`[2]`** 绑定。系统强制校验团队表与个人 6 表物理隔离，禁止混写。

---

### 第 3 步：可选绑定个人私有飞书 6 表多维表格

如果你同时希望在手机端用飞书表单/BaseApp 随手打卡并与电脑端双向对账：

1. 下载官方 **`lark-cli`** 可执行文件放至 `tools/lark-cli/lark-cli.exe`（已纳入 `.gitignore`，不会入库）。
2. 双击 **`配置飞书连接.bat`** → 先选 **`[6]`** 扫码登录个人飞书（仅申请 `base` + `im` 权限），再选 **`[3]`** 粘贴你自己的个人多维表格链接完成 6 表自动识别与本地绑定（保存在本地 `data/feishu-config.json`，结构参考 `data/feishu-config.example.json`）。
3. 在工作台 **`6 飞书联动`** 先点 **「↓ 拉取并核对 6 表」**，再点 **「↑ 推送本地变更到飞书」**（4 张执行表按 `record_id` / 名称差异幂等更新且强制先走 `--dry-run` 预检，`50天周进度` 由云端公式实时计算不回写覆盖）。

---

## 目录结构与安全约定

- `index.html`、`sw.js`、`src/`：纯原生前端静态代码与零依赖离线 Service Worker（`src/plans/` 存放可替换规划模板，`src/assets/bg/` 存放 3 套本地 WebP 画卷）。
- `android/`、`.github/workflows/release-dual.yml`：零重复源码的极简原生 Android WebView 壳（含原生飞书 Webhook 直推桥与 SAF 备份导出）+ GitHub Actions 隐私门禁与自动双发流水线（Releases 出 `.apk` + Pages 出通用 PWA）。
- `cloud/`：面向 iPhone / 网页 PWA 用户的零依赖 Cloudflare Worker 云中转模板（`worker.js`、`wrangler.toml.example`、`README.md`，Webhook 密钥仅存 Cloudflare 加密变量）。
- `server.ps1`、`feishu-bridge.ps1`、`setup-feishu.ps1`：本机 `127.0.0.1` 转发服务与配置向导。
  - **严格静态白名单**：HTTP 服务仅放行 `/`、`/index.html` 与 `/src/*.{css,js,svg,png,ico}`，`data/`、脚本、备份和临时文件一律返回 `404`。
  - **写接口保护**：校验本机 `Origin` 与载荷结构；状态接口 `/api/feishu/status` 仅返回布尔就绪态，绝不回显原始 Token/URL/Secret。
- `data/feishu-config.example.json`、`.env.example`：无密钥示例模板；真实 `data/feishu-config.json`、`data/state*.json`、`HANDOFF.md` 与 `tools/lark-cli/*.exe` 均已由 `.gitignore` 忽略。
- **一键命令行预检**：可运行 `powershell -NoProfile -ExecutionPolicy Bypass -File setup-feishu.ps1 -DryRunCheck` 做零发送脱敏预检与隐私拦截自测。

---

## 内置中式画卷开源图源与授权声明

内置 3 套离线 `.webp` 壁纸存放于 `src/assets/bg/`（零外部 CDN 请求），均源自开放公有领域或知识共享（Creative Commons）高清图库：

- **青绿岩彩（`src/assets/bg/qinglv.webp`）**：明·仇英（传）《明皇幸蜀图》（*Emperor Minghuang's Journey to Sichuan*），史密森学会 Freer Gallery of Art 馆藏，Wikimedia Commons，**Public Domain（公有领域）**。
- **墨夜鎏金（`src/assets/bg/moye.webp`）**：阳朔翠屏峰日落云海全景（*1 pano cuiping yangshuo 2016*），作者 Chensiyuan，Wikimedia Commons Featured Picture，**CC BY-SA 4.0**。
- **宣纸远山（`src/assets/bg/xuanzhi.webp`）**：元·黄公望《快雪时晴图》（*Clearing After Sudden Snow*），故宫博物院馆藏，Wikimedia Commons，**Public Domain（公有领域）**。
