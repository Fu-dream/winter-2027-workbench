# 学习工作台（离线多计划 · 零门槛导入 · 内置 2027 寒假路线 B 示范）

100% 本地离线、零外部 CDN、零账号登录的个人学习执行工作台：打开即可**粘贴你的任务清单 → 核对预览 → 开始计时与打卡**；支持多套独立学习计划（考研、英语、期末复习、科研项目、竞赛冲刺），同时完整保留原作者 **2027 寒假 50 天 140h 路线 B** 内置示范与原有个人存档零迁移兼容。

> **隐私与安全原则**：仓库零密钥、零个人数据、零硬编码飞书资源 ID。所有计划与进度全部保存在本机隔离目录或浏览器本地库；纯计划模板与个人进度备份严格分流；飞书发群默认关闭且每次须预检确认。

---

## 三步开始你的学习计划（无需写代码 / JSON / 联网）

1. **粘贴清单**：首次打开工作台直接显示「把要做的事粘进来，每行一件」。三行普通文字就能直接变成三条任务，也可使用以下**全部可选**的简洁标记：

```text
# 期末复习
## 高数
- [ ] ! 重做积分错题
- [x] 整理公式卡
## 英语
1. 阅读一篇真题 @2028-02-29
```

   - `# 标题`（仅首行生效一次）、`## 方向名`、`! ` 标记必做、行尾 `@YYYY-MM-DD` 标记截止日；
   - 常见提醒：原清单里已勾选的 `- [x]` 会保留提示并从未完成开始；不存在的日期（如 `@2027-02-29`）或多列制表符会在预览页逐行标出供一键修正；`\# 复习 C#` 用行首反斜杠可按字面保留井号。
2. **核对预览**：点 **「看一下安排」**，可视化调整起止日期、学习方向、必做项，按需展开「更多安排」设置总目标/备用时间、自定义阶段、休息日、考试/节点、错题本和计时预设。
3. **创建并开始**：点 **「创建并开始」** 立即进入「今日学习」，支持任务直连计时、`记 25 分钟` 一键打卡与即时撤销、动态 42 天翻页热力图、每日小结与纯模板导出。

---

## 本地保存位置、模板 vs 备份与多端迁移

| 端 | 通用新计划存储位置 | 原版 2027 寒假存档 | 跨设备迁移方式 |
|---|---|---|---|
| Windows 桌面版 | `data/user-plans-v1/<id>.json`（每计划独立文件 + `.bak`） | `data/state.json`（零迁移保持原样） | 导出 `.study-backup.json` 个人备份后在目标端「从备份恢复」 |
| PWA / 静态浏览器 / Android APK | 浏览器 / WebView 私有 `IndexedDB`（`winter2027_plans_v1`） | 原 `localStorage` 键不变 | 同上（Android 走系统 SAF 保存） |
| 单文件离线 HTML（`file://`） | 优先 `IndexedDB`，不可用时降级为按实例隔离的 `localStorage` | 原 `localStorage` 键不变 | 移动或重命名 HTML 文件前请先导出个人备份 |

- **纯计划模板（`*.plan.json`）**：只包含名称、日期、方向、阶段、休息日、任务、考试/节点和错题分类，**零个人进度、零昵称、零连接配置**，导出前自动过敏感信息拦截，适合发给队友复用。
- **个人备份（`*.study-backup.json` / 原版 `winter2027_workbench_backup_*.json`）**：包含个人学习时长、勾选、笔记、成绩与错题，**请勿发给队友**；新计划恢复总是创建全新实例 ID 并清除旧推送授权。
- **飞书同步边界**：原版个人存档（`legacy`）保留私有 6 表双向对账、个人报告与本地题库；通用计划与新建示范副本**绝不读写个人 6 表**，默认仅离线复制 6 项脱敏摘要，发群须每次显式选通道并先过预检，且不写入团队多维表格。

---

## 安装与多端部署

### 第 1 步：桌面应用 1 分钟启动（零依赖、零杀毒误报）

1. **Windows 桌面应用模式（推荐）**：首次双击 **`安装桌面应用.bat`**，会自动在桌面和当前目录生成带**原创猫耳星娘专属图标**的入口并弹出无边框独立应用窗口（全程使用 Windows 微软签名原生宿主，**0 杀毒误报、0 运行库依赖**；用完直接点软件左下角 **`保存并退出…`** 自动保存并停服）。
2. **移动端双发（GitHub Actions 一键自动产出安卓 `.apk` + 苹果/通用 PWA）**：
   - **Android 原生 `.apk`（免云中转直推飞书）**：本仓库内置极简原生 WebView 壳 `android/`（构建时自动同步根目录白名单资源与图标）与 `.github/workflows/release-dual.yml`。打 `v*` 标签自动在 **GitHub Releases** 产出可直装的 `.apk`；4G/5G 下可直接原生推飞书群。
   - **iPhone / 跨端浏览器 PWA**：推送 `main` 时自动部署至 **GitHub Pages**，Safari「添加到主屏幕」即得离线桌面应用；需 4G/5G 推飞书时可按 [`cloud/README.md`](./cloud/README.md) 挂 0 费用 Cloudflare Worker。
   - **应急单文件离线版 & 队友分发版**：运行 `build-app.ps1 -PackTeammateZip -PackMobileHtml`，自动产出通过零外链与零隐私门禁的 `dist/2027寒假执行台-队友分发版.zip` 与 `dist/2027寒假执行台-手机离线版.html`。
3. **开发者兼容说明（旧版 `custom.js`）**：
   - 普通用户无需触碰代码；若本机历史工程已通过 `src/plans/custom.js` 覆盖默认模板并在 `index.html` 中引入，启动探测会自动保留原文与归属确认，不会自动覆盖或删除你的旧脚本。示例说明见 `src/plans/custom.example.js`。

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
