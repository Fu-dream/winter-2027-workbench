/* Study Workbench — Universal Multi-Plan & Zero-Migration Route B Controller
 * Supports PlanV1 zero-friction checklist import, isolated multi-plan storage,
 * adaptive module rendering, and 100% preserved Route B (140h+24h) legacy experience.
 */
(function (global) {
  "use strict";

  var P = global.WorkbenchPlans;
  var S = global.WorkbenchStore;
  var A = global.WorkbenchAccount || null;
  var CS = global.WorkbenchCloudSync || null;
  var G = global.WorkbenchGrowth || null;
  var DATA = P.getBuiltinRouteB();
  var store = null;

  // Root-closure-only gamification runtime (NEVER attached to window or __WORKBENCH__!)
  var growthRuntime = {
    prefsAdapter: G ? G.createPrefsAdapter() : null,
    prefs: G ? G.createPrefsAdapter().read() : { v: 1, pure: false, sound: false, degraded: true },
    ledgerClient: null, // lazy created only when user opens rewards
    soundEngine: G ? G.createSoundEngine() : null,
    soundUnlocked: false,
    binding: null,
    modalDisposeHook: null,
    uiEnabled: true, // P1 UI active
    rewardsUiEnabled: true, // P2 local rewards & audio active
    ledgerChannel: (typeof BroadcastChannel === "function") ? new BroadcastChannel("winter2027_growth_ledger_v1") : null,
    lastAnnouncedText: "",
    activeFloatTimer: null,
    resizeObserver: null,
    rafResizeId: 0
  };

  // Root-closure-only account & cloud sync runtime (NEVER attached to window!)
  var cloudRuntime = {
    workspace: "guest", // "guest" | "account"
    owner: null,
    sessionEpoch: 0,
    workspaceGeneration: 0,
    activePlanId: "",
    accountPhase: "guest",
    db: null,
    vault: null,
    ledger: null,
    account: null,
    sync: null,
    libraryId: "",
    libraryWarning: "",
    legacyLink: null,
    pendingResumeBanner: false,
    modalDisposeHook: null,
    ready: false,
    unavailableReason: (!A || !CS) ? "请更新工作台后再同步" : ""
  };

  function isAccountWorkspace() {
    return cloudRuntime.workspace === "account" && !!cloudRuntime.owner;
  }

  function getCurrentScope() {
    return isAccountWorkspace()
      ? { workspace: "account", owner: cloudRuntime.owner, libraryId: cloudRuntime.libraryId }
      : { workspace: "guest", owner: null };
  }

  function isSameScopedPlan(id) {
    if (!appState.ctx) return false;
    var sc = getCurrentScope();
    return appState.ctx.id === id &&
      appState.ctx.workspace === sc.workspace &&
      (appState.ctx.owner || null) === (sc.owner || null);
  }

  var appState = {
    probe: null,
    repo: null,
    planItems: [],
    planSummaries: Object.create(null), // id -> { creditedText, doneTasks, totalTasks }
    epoch: 0,
    switching: false,
    ctx: null, // { id, epoch, mode, plan, store, permissions, unsubs }
    overlayMode: "", // "" | "onboarding" | "preview" | "picker" | "preview_builtin" | "legacy_recovery" | "legacy_origin"
    returnToActiveId: "",
    draft: null, // unified P1 draft state machine
    deviceFeishu: {
      loaded: false,
      available: false,
      teamWebhookReady: false,
      teamWebhookSigned: false,
      cliInstalled: false,
      auth: { userLoggedIn: false, userName: "" },
      teamGroupName: "",
      teamChatBound: false,
      configCorrupt: false
    },
    eventsBound: false
  };

  function getCtx() { return appState.ctx; }
  function hasActivePlan() { return !!(appState.ctx && appState.ctx.plan && appState.ctx.store); }
  function isRouteBMode() { return !!(hasActivePlan() && appState.ctx.plan.capabilities.isRouteB); }
  function isLegacyMode() { return !!(hasActivePlan() && appState.ctx.id === "legacy" && appState.ctx.plan.capabilities.isLegacy); }
  function isGenericMode() { return !!(hasActivePlan() && appState.ctx.plan.mode === "generic"); }
  function getVisibleViews() {
    if (!hasActivePlan()) return [];
    return appState.ctx.plan.visibleViews || ["today", "schedule", "feishu"];
  }
  function isCurrentEpoch(id, epoch) {
    return !!(appState.ctx && appState.ctx.id === id && appState.ctx.epoch === epoch);
  }

  // Phone navigation and disclosures stay in memory. The stored views remain the same six.
  var phoneScreen = global.matchMedia("(max-width: 768px)");
  var phonePages = {
    today:    { title: "今日学习", seal: "日课", guide: "选任务开始计时，记下学习时长，结束前写小结。" },
    schedule: { title: "50 天计划", seal: "伍拾", guide: "看每周目标，点每日记录里的日期去打卡。" },
    exams:    { title: "真题与错题", seal: "试剑", guide: "练真题、记成绩，集中整理错题。" },
    v2:       { title: "V2.0 电路板", seal: "格物", guide: "先看模考结果，再记预研结论。" },
    roadmap:  { title: "全年赛程与学业", seal: "宏图", guide: "查比赛时间，按课业调整每周竞赛投入。" },
    feishu:   { title: "飞书同步", seal: "传书", guide: "检查摘要与接收群，确认后再发给队友。" }
  };

  var DESKTOP_PAGE_TITLES = {
    today: "今日学习",
    schedule: "50 天计划",
    exams: "真题与错题",
    v2: "V2.0 电路板",
    roadmap: "全年赛程与学业",
    feishu: "飞书同步"
  };

  function isPhoneClient() {
    return phoneScreen.matches && !/^(127\.0\.0\.1|localhost|\[::1\])$/.test(global.location.hostname);
  }

  function phoneFold(key, title, content) {
    return '<details class="details-box phone-fold" data-fold="' + esc(key) + '">' +
      '<summary><span>' + esc(title) + '</span></summary>' + content + '</details>';
  }

  function foldOnPhone(key, title, content) {
    return phoneScreen.matches ? phoneFold(key, title, content) : content;
  }

  function phonePanels(label, active, panels) {
    return '<div class="phone-segments" role="group" aria-label="' + esc(label) + '">' +
      panels.map(function (p) {
        return '<button type="button" data-pane="' + p.id + '" aria-controls="panel-' + p.id +
          '" aria-pressed="' + (p.id === active) + '">' + esc(p.label) + '</button>';
      }).join("") + '</div>' +
      panels.map(function (p) {
        return '<div class="phone-panel" id="panel-' + p.id + '"' + (p.id === active ? '' : ' hidden') + '>' + p.html + '</div>';
      }).join("");
  }

  function selectPhonePanel(id) {
    if (!phoneScreen.matches || !$("panel-" + id) || !store) return;
    ui.phonePanel[store.state.activeView] = id;
    $("view-root").querySelectorAll("[data-pane]").forEach(function (button) {
      var selected = button.dataset.pane === id;
      button.setAttribute("aria-pressed", String(selected));
      $(button.getAttribute("aria-controls")).hidden = !selected;
    });
  }

  function revealDayEntry() {
    var entry = phoneScreen.matches && document.querySelector(".day-entry");
    if (entry) entry.scrollIntoView({ block: "nearest" });
  }

  function fuseLabel(m) {
    if (m.fuse.override === "force_trip") return "预研取消";
    return { passed: "可预研", tripped: "预研取消", incomplete: "待补用时" }[m.fuse.status] || "待模考";
  }

  function createFreshUiState() {
    return {
      phonePanel: {},
      deskExamPane: "papers",
      mistakeOnlyUnmastered: false,
      deskMoreToolsOpen: false,
      deskTimerFinished: false,
      deskShowAllTasks: false,
      showWeekTasks: false,
      folds: Object.create(null),
      scheduleFilter: "all",
      mistakeFilter: "all",
      d1Expanded: false,
      expandedExamId: undefined,
      topics: {},
      timerInterval: null,
      feishuReportKind: "daily",
      reportDrafts: Object.create(null),
      feishuBusy: "",
      feishuChats: [],
      feishuLastLog: "",
      feishuLastLogTone: "info",
      feishuReportLog: "",
      feishuReportLogTone: "info",
      feishuVerifyTables: null,
      teamSyncToTable: false,
      teamSyncToTableInit: false,
      teamLastLog: "",
      teamLastLogTone: "info",
      fsSettingsOpen: false,
      fsSettingsTab: "team",
      fsSettingsLog: "",
      fsSettingsLogTone: "info",
      teamDraftDate: "",
      teamDraftMainTrack: "",
      teamDraftSummary: "",
      teamDraftBlocker: "",
      teamUserEdited: { mainTrack: false, summary: false, blocker: false },
      // Generic-plan isolated UI states (reset on every plan switch!)
      gShowAllTodayTasks: false,
      gCalendarPage: null,
      gEventsTab: "",
      gExpandedEventId: null,
      gMistakeFilter: "all",
      gMistakeOnlyUnmastered: false,
      gQuick25Undo: null, // { logId, instanceId, revision, label }
      gAddTaskOpen: false,
      gShareChannel: "", // session-only explicit choice: "" | "webhook" | "lark_im" | "android_native" | "cloud_relay"
      gShareMember: "",
      gShareTrack: "",
      gShareSummary: "",
      gShareBlocker: "",
      gShareEdited: { track: false, summary: false, blocker: false },
      gShareDate: "",
      gShareDrySnapshot: null, // frozen preflight fingerprint; invalidated on any field/channel/date change
      gShareLog: "",
      gShareLogTone: "info",
      gShareBusy: "",
      gShareSettingsOpen: false,
      feishu: {
        loaded: false,
        available: false,
        webhookReady: false,
        webhookSigned: false,
        teamWebhookReady: false,
        teamWebhookSigned: false,
        cliInstalled: false,
        cliVersion: "",
        auth: { appConfigured: false, userLoggedIn: false, userName: "", tokenStatus: "unconfigured" },
        config: {
          baseBound: false, appBound: false, hasBaseUrl: false, hasAppUrl: false,
          tablesReadyCount: 0, tablesTotalCount: 6, tables: {},
          team: { memberName: "", groupName: "", chatBound: false, pushChannel: "webhook", tableBound: false, hasBaseUrl: false, lastPushAt: "", lastTablePushAt: "" },
          chatConfigured: false, chatName: "", defaultPushChannel: "webhook",
          lastPushAt: "", lastPullAt: "", lastSyncAt: "", lastReconcileAt: "",
          configCorrupt: false, configError: ""
        }
      }
    };
  }

  var ui = createFreshUiState();

  var TRACK_NAME_TO_ID = {
    "蓝桥杯 EDA": "lanqiao", "蓝桥": "lanqiao",
    "STM32 复健": "stm32", "STM32": "stm32",
    "成图电子": "chengtu", "成图": "chengtu",
    "V2.0 预研": "v2", "V2.0": "v2",
    "机动缓冲": "buffer", "机动": "buffer"
  };

  var TOPIC_ID_TO_LABEL = {
    rb1: "1.数制/ADC/仪表",
    rb2: "2.电路与局部补全",
    rb3: "3.开关管与二极管",
    rb4: "4.运放与电源基础",
    rb5: "5.数字逻辑与封装",
    rb6: "6.高速与可行性"
  };

  var TOPIC_LABEL_TO_ID = {
    "1.数制/ADC/仪表": "rb1",
    "2.电路与局部补全": "rb2",
    "3.开关管与二极管": "rb3",
    "4.运放与电源基础": "rb4",
    "5.数字逻辑与封装": "rb5",
    "6.高速与可行性": "rb6"
  };

  var CAP_TO_LABEL = {
    todo: "未开始",
    tool_only: "工具代办",
    prompted: "提示后完成",
    independent: "独立完成"
  };

  var LABEL_TO_CAP = {
    "未开始": "todo",
    "工具代办": "tool_only",
    "提示后完成": "prompted",
    "独立完成": "independent"
  };

  /* ---------- Display-Layer Plain-Language Mappers (never alter Feishu/store source keys) ---------- */

  var DISPLAY_TRACKS = {
    lanqiao: { name: "蓝桥电路设计", short: "蓝桥", desc: "第 18 届嘉立创 EDA 专业版 V4 · 客观题 15% + 设计题 85% · 4 月 11 日省赛" },
    stm32:   { name: "STM32 练习", short: "STM32", desc: "50 小时实践路线 · 自己写代码并改参数实测" },
    chengtu: { name: "成图电子赛", short: "成图", desc: "180 分钟四层板闭卷 · 关注 3 月底校选" },
    v2:      { name: "V2.0 电路板预研", short: "V2.0", desc: "229 个必装件 · 寒假最多 6 小时 · 3 月 1 日至 4 月 11 日不制板" },
    buffer:  { name: "备用时间", short: "备用", desc: "查资料、返工等可记备用时间（24 小时另算，不计入 140 小时）" }
  };

  var DISPLAY_CAP = {
    todo:        { label: "未开始", short: "未开始" },
    tool_only:   { label: "工具帮我做", short: "工具帮做" },
    prompted:    { label: "有提示才完成", short: "提示完成" },
    independent: { label: "独立完成", short: "独立完成" }
  };

  var DISPLAY_PRESETS = {
    "自由专注": "正计时",
    "50m 专注": "50 分钟",
    "25m 番茄": "25 分钟",
    "蓝桥 270m 主体": "蓝桥设计 270 分钟",
    "蓝桥 30m 交卷": "交卷检查 30 分钟",
    "成图 180m 模拟": "成图模拟 180 分钟"
  };

  var DISPLAY_D1 = {
    d1_board:   { title: "确认开发板和下载器", desc: "确认手头 STM32 开发板芯片型号、SWD 下载器可用，并备好万用表。" },
    d1_uart:    { title: "检查串口和模拟输入", desc: "确认下载器带虚拟串口（VCP）或另备 USB-TTL；备好电位器或分压模拟输入源。" },
    d1_enc:     { title: "确认编码器测速方案与逻辑分析仪", desc: "没有实体编码器就准备好双 GPIO 模拟正交方波接线；建议备好 24MHz 8 通道逻辑分析仪。" },
    d1_offline: { title: "下载比赛资料并离线试用", desc: "下齐第 18 届官方资源包，断网实测嘉立创 EDA 专业版 V4 新建工程、建库绑定和导出提交包。" },
    d1_c_warm:  { title: "第 1 周复习 2–3 小时 C 语言", desc: "集中过一遍位运算、stdint.h 定宽整型、结构体指针和 16 位有符号/无符号溢出回绕。" }
  };

  var DISPLAY_IRON_LAW = [
    { step: "①", title: "主要代码是我自己写的", desc: "CubeMX 引脚配置与核心逻辑自己手敲，不让 AI 直接生成整份工程复制粘贴。" },
    { step: "②", title: "先自己试 20 分钟，再请人或 AI 提示", desc: "卡住时只问报错定位或数据手册页码，关键 HAL 回调与定时器参数仍由自己写完。" },
    { step: "③", title: "我改过参数，测过结果，也能解释", desc: "改动 PWM 频率、占空比、目标值或 PI 参数，在万用表、逻辑分析仪或串口看到实际变化并能讲清原理。" }
  ];

  var DISPLAY_WEEKS = {
    w1:  { code: "第 1 周 · 准备软件和开发板", shortCode: "第 1 周", dateLabel: "1 月 10–16 日", restNote: "每周休 1 天",
           eda: "第 1 天先检查软件和设备：断网试用嘉立创 EDA 专业版 V4 建工程、建库与导出提交包；按手册手建 10 个常用封装；分步做第 1 套真题学建库交卷；复习基础客观题。",
           stm32: "第 1 天确认开发板、串口和下载器；用 2–3 小时复习 C 语言基础（位运算/stdint/指针/数值溢出）；用 CubeMX 零起建工程，实现按键、1ms 定时中断和串口打印。" },
    w2:  { code: "第 2 周 · 独立做题和调试", shortCode: "第 2 周", dateLabel: "1 月 17–23 日", restNote: "每周休 1 天", milestoneLabel: "1 月 23 日检查成果",
           eda: "完成第 2 套真题（可查资料并记录各步用时），复习常考基础题（数制/ADC/KCL-KVL/开关管/运放/仪表），每套都逐项过 6 项交卷检查。",
           stm32: "定时器 PWM 输出（改频率与占空比）加串口中断收发，实现串口指令控 PWM 占空比，改参数并用万用表或逻辑分析仪测实际变化。" },
    w3:  { code: "第 3 周 · 补弱项，练编码器", shortCode: "第 3 周", dateLabel: "1 月 24–30 日", restNote: "每周休 1 天",
           eda: "第 3 套真题全程计时，第 4 套专练弱项和国赛模块；复习还没掌握的客观题（可行性检查/滤波器/器件容差）；成图 2 小时练四层板叠层与平面规则。",
           stm32: "整周练习编码器模式（10 小时）：正反转判向、16 位计数回绕防溢出、低速测速误差（没有实体编码器时用双 GPIO 模拟正交方波实测）。" },
    w4:  { code: "第 4 周 · 第一次完整模考", shortCode: "第 4 周", dateLabel: "1 月 31 日–2 月 4 日", restNote: "节前 5 天", milestoneLabel: "1 月 31 日 · 模考 1",
           eda: "1 月 31 日断网 5 小时完成蓝桥模考 1，2 月 1 日复盘 3 小时并复查提交文件；成图 4 小时练四层板平面与 QFN 等复杂封装出线。",
           stm32: "ADC 单通道练习（5 小时）：配置采样、手算码值换算电压，整理已用驱动并独立复现测试。" },
    cny: { code: "春节假期 · 不安排必做任务", shortCode: "春节假期", dateLabel: "2 月 5–13 日", restNote: "放假 9 天 · 无必做学习",
           eda: "2 月 5 日至 10 日彻底休息；11 日至 13 日可自愿翻看 15 分钟错题本，没有硬要求。",
           stm32: "前六天不写代码；后三天可自愿重烧一次现成工程保持手感，不计入 140 小时目标。" },
    w6:  { code: "第 6 周 · 练错题和控制程序", shortCode: "第 6 周", dateLabel: "2 月 14–20 日", restNote: "每周休 1 天",
           eda: "蓝桥 9 小时（若预研取消则调为 15 小时）：针对模考 1 失分项练习并重练常错客观题；成图 4 小时练总线、模块复用、电源线宽与时钟布线。",
           stm32: "STM32 7 小时：ADC DMA 与一阶仿真对象位置式 PI 闭环（讲清超调、振荡和积分饱和）；模考 1 通过后再做 V2.0 电路板预研（最多 6 小时）。" },
    w7:  { code: "第 7 周 · 两场模考和总结", shortCode: "第 7 周", dateLabel: "2 月 21–26 日", restNote: "2 月 24 日休息", milestoneLabel: "2 月 21 日成图 · 2 月 25 日蓝桥模考 2",
           eda: "2 月 21 日成图 180 分钟模拟，22 日复盘加蓝桥弱项练习；24 日休息；25 日断网 5 小时完成蓝桥模考 2，26 日复盘并核对总时长，按要求完成两次交卷检查。",
           stm32: "2 月 22–23 日 STM32 收尾（6 小时）：把串口设目标值、PI 闭环和波形记录整合成 1 个能自己修改和解释的完整工程（有余力和屏幕再加 OLED）。" },
    ret: { code: "返校准备 · 导出备份，整理材料", shortCode: "返校准备", dateLabel: "2 月 27–28 日", restNote: "无必做学习 · 3 月 1 日开学",
           eda: "按校历返校、整理宿舍和开学物品，不再安排新学习任务，导出本机备份（备用时间结算不代表删除记录）。",
           stm32: "打包寒假代码、错题本和返校第一周要确认的事项，轻松返校。" }
  };

  var DISPLAY_TASKS = {
    w1_t1:  "断网完成嘉立创 V4 建库、原理图、PCB 和导出全流程",
    w1_t2:  "关闭在线元件库，按数据手册手建 10 个常用器件符号与封装",
    w1_t3:  "第 1 套蓝桥真题：分步练习建库和交卷结构",
    w1_t4:  "用 2–3 小时复习嵌入式 C 语言（位运算 / stdint / 指针 / 数值溢出）",
    w1_t5:  "空白工程独立实现：按键切模式 + 1ms 定时中断 + 串口输出",
    w2_t1:  "独立完成第 2 套蓝桥基础电路工程，并通过 6 项交卷检查",
    w2_t2:  "复习常考基础题：数制编码 / ADC / KCL-KVL / 开关管 / 运放 / 仪表",
    w2_t3:  "定时器 PWM 输出，改 ARR/PSC/CCR 参数并实测频率与占空比变化",
    w2_t4:  "串口中断收发指令控 PWM 占空比，用万用表或逻辑分析仪实测变化",
    w3_t1:  "第 3 套蓝桥真题全程计时 + 第 4 套练习弱项和国赛模块",
    w3_t2:  "完成第一轮练习：4 套真题 + 6 类常考客观知识点",
    w3_t3:  "成图 2 小时：四层板叠层结构、参考平面与布线规则起步",
    w3_t4:  "编码器模式正反转判向与 16 位计数回绕实测无跳变（可用双 GPIO 模拟）",
    w4_t1:  "1 月 31 日蓝桥模考 1（断网 5 小时）：270+30 分钟交卷复查，次日复盘 3 小时",
    w4_t2:  "成图 4 小时：四层板平面处理 + QFN 等复杂封装绘制与扇出出线",
    w4_t3:  "ADC 单通道采样配置、手算码值换算电压实测，并复现已用驱动",
    cny_t1: "2 月 5 日至 10 日彻底休息，没有必做任务",
    w6_t1:  "蓝桥针对模考 1 失分项练习，并重练常错的客观题",
    w6_t2:  "成图 4 小时：总线、模块复用、电源线宽计算与时钟布线处理",
    w6_t3:  "ADC DMA + 一阶仿真对象位置式 PI 闭环调稳，讲清超调、振荡和积分饱和",
    w6_t4:  "模考 1 通过后再做 V2.0 电路板预研（最多 6 小时，不出整板生产文件）",
    w7_t1:  "2 月 21 日成图 180 分钟四层板闭卷模拟（3 小时）+ 2 月 22 日复盘（1 小时）",
    w7_t2:  "2 月 22–23 日整合串口设目标值 + PI 闭环 + 波形记录的完整工程",
    w7_t3:  "2 月 25 日蓝桥模考 2（陌生题断网 5 小时）+ 2 月 26 日复盘并核对总时长",
    ret_t1: "导出本机备份并整理返校材料，3 月 1 日轻松开学"
  };

  var DISPLAY_EXAMS = {
    ex_lq1: { name: "真题 1 · 分步练建库与交卷", kind: "真题练习", limitNote: "蓝桥 5 小时" },
    ex_lq2: { name: "真题 2 · 可查资料，记用时", kind: "真题练习", limitNote: "蓝桥 5 小时" },
    ex_lq3: { name: "真题 3 · 全程计时", kind: "计时真题", limitNote: "蓝桥 5 小时" },
    ex_lq4: { name: "真题 4 · 弱项与国赛练习", kind: "专项真题", limitNote: "蓝桥 5 小时" },
    ex_m1:  { name: "1 月 31 日 · 蓝桥模考 1", kind: "全真模考", limitNote: "蓝桥 5 小时 · 决定预研安排" },
    ex_ct1: { name: "2 月 21 日 · 成图四层板模拟", kind: "闭卷模拟", limitNote: "成图 3 小时（180 分钟）" },
    ex_m2:  { name: "2 月 25 日 · 蓝桥模考 2", kind: "全真模考", limitNote: "蓝桥 5 小时 · 不决定预研资格" }
  };

  var DISPLAY_SUBMIT_GUARD = {
    sg1: "1. 按题目设规则",
    sg2: "2. 核对引脚和焊盘",
    sg3: "3. 检查原理图和板框",
    sg4: "4. 复查装配与布线",
    sg5: "5. 逐条核对特殊要求",
    sg6: "6. 重开最终提交文件"
  };

  var DISPLAY_V2_TASKS = {
    v2_1: "统一安全拔销说明",
    v2_2: "在 CubeMX 检查引脚冲突",
    v2_3: "独立画出并解释降压电路",
    v2_4: "核对易出错的封装",
    v2_5: "列好返校要查的事项"
  };

  var DISPLAY_GPA = {
    normal: { label: "跟得上，作业按时完成", cap: "每周 10–12 小时", navMeta: "每周最多 12 h", action: "按原计划推进备赛，每周保留至少半天休息时间。" },
    lag1:   { label: "一门主课落后", cap: "每周 6–8 小时", navMeta: "每周最多 8 h", action: "暂停次要硬件折腾，先把落后的主课作业和习题补上。" },
    lag2:   { label: "连续两周欠作业或测验下滑", cap: "每周 3–4 小时", navMeta: "每周最多 4 h", action: "只保留少量练习保持手感（如每周刷 1 套错题），全力保住课程成绩。" },
    finals: { label: "期末复习阶段", cap: "暂停非必要备赛", navMeta: "期末优先", action: "除无法改期的正式比赛外，全面暂停备赛，优先期末复习保零挂科与排名。" }
  };

  var DISPLAY_SUBTRACTION = {
    winterDrop: [
      "寒假不出 V2.0 整板生产文件（229 个必装件，寒假最多 6 小时预研）",
      "在家缺少钢网、示波器和可调电源时，设备不齐先不焊接调试",
      "以后再做的 STM32 功能：UART DMA 空闲中断、增量式 PID、非必要 OLED、通用驱动库重构",
      "先不碰 AIC 视觉 / OpenCV / ROS2 / 大模型和 600 页厚教材，先用熟一套电路设计工具"
    ],
    marchDrop: [
      "3 月 1 日至 4 月 11 日不启动 V2.0 制板和实验室焊接调试（3 月 1–7 日仅测车架和核对车队平台，优先备战蓝桥最后 6 周）",
      "寒假和 3 月不提前购买 V2.0 剩余物料，先确认需求再买物料",
      "不为了多凑同级别省奖而牺牲大一下专业课绩点"
    ]
  };

  function formatZhDate(iso) {
    if (!S.isValidIsoDate(iso)) return iso ? String(iso) : "缺日期";
    var p = iso.split("-");
    return Number(p[1]) + " 月 " + Number(p[2]) + " 日";
  }

  function formatDateCtx(iso) {
    if (!S.isValidIsoDate(iso)) return "缺日期";
    return iso === S.todayIso() ? "今天" : formatZhDate(iso);
  }

  function formatLogDateBadge(dateStr) {
    if (S.isValidIsoDate(dateStr)) return formatZhDate(dateStr);
    return dateStr ? String(dateStr) : "缺日期";
  }

  function trackDisplay(trackId) {
    var base = getTrackMeta(trackId);
    var ov = DISPLAY_TRACKS[trackId];
    return ov
      ? { id: base.id, name: ov.name, short: ov.short, color: base.color, desc: ov.desc, isBuffer: !!base.isBuffer }
      : { id: base.id, name: base.name, short: base.short, color: base.color, desc: base.desc || "", isBuffer: !!base.isBuffer };
  }

  function capDisplay(statusId) {
    return DISPLAY_CAP[statusId] || getCapMeta(statusId);
  }

  function presetDisplay(label) {
    return DISPLAY_PRESETS[label] || label || "正计时";
  }

  function weekDisplay(w) {
    if (!w) return { code: "", shortCode: "", dateLabel: "", restNote: "", milestoneLabel: "", eda: "", stm32: "" };
    var ov = DISPLAY_WEEKS[w.id];
    return {
      code: (ov && ov.code) || w.code,
      shortCode: (ov && ov.shortCode) || w.code.split(" · ")[0],
      dateLabel: (ov && ov.dateLabel) || w.dateLabel,
      restNote: (ov && ov.restNote) || w.restNote,
      milestoneLabel: (ov && ov.milestoneLabel) || (w.milestone ? w.milestone.label : ""),
      eda: (ov && ov.eda) || (w.summary && w.summary.eda) || "",
      stm32: (ov && ov.stm32) || (w.summary && w.summary.stm32) || ""
    };
  }

  function taskDisplayTitle(t) {
    return (t && DISPLAY_TASKS[t.id]) || (t ? t.title : "");
  }

  function d1Display(g) {
    return (g && DISPLAY_D1[g.id]) || g;
  }

  function ironLawDisplay(item, idx) {
    return DISPLAY_IRON_LAW[idx] || item;
  }

  function examDisplay(ex) {
    var ov = ex && DISPLAY_EXAMS[ex.id];
    return {
      name: (ov && ov.name) || (ex ? ex.name : ""),
      kind: (ov && ov.kind) || (ex ? ex.kind : ""),
      limitNote: (ov && ov.limitNote) || (ex ? (ex.timeLimitMin + " 分钟") : "")
    };
  }

  function submitGuardDisplay(s) {
    return { title: (s && DISPLAY_SUBMIT_GUARD[s.id]) || (s ? s.title : ""), desc: s ? s.desc : "" };
  }

  function v2TaskDisplay(t) {
    return { title: (t && DISPLAY_V2_TASKS[t.id]) || (t ? t.title : ""), detail: t ? t.detail : "" };
  }

  function gpaDisplay(g) {
    var ov = g && DISPLAY_GPA[g.id];
    return ov
      ? { id: g.id, label: ov.label, cap: ov.cap, navMeta: ov.navMeta, maxHours: g.maxHours, tone: g.tone, action: ov.action }
      : { id: g.id, label: g.label, cap: g.cap, navMeta: g.maxHours > 0 ? ("每周最多 " + g.maxHours + " h") : "期末优先", maxHours: g.maxHours, tone: g.tone, action: g.action };
  }

  function phaseDisplay(p, m) {
    var v2Cancelled = !!(m && m.fuse && m.fuse.v2Cancelled);
    var map = {
      ph1: {
        period: "1 月 10 日–2 月 26 日",
        tag: "寒假 140 小时",
        title: "寒假 · 练基础，做两项比赛的模拟题",
        bullets: [
          v2Cancelled
            ? "蓝桥 76 小时（含预研转入的 6 小时）+ STM32 50 小时 + 成图 14 小时（另有 24 小时备用时间）"
            : "蓝桥 70 小时 + STM32 50 小时 + 成图 14 小时 + V2.0 预研最多 6 小时（另有 24 小时备用时间）",
          "2 月 5–13 日春节放假无必做任务，2 月 27–28 日准备返校",
          v2Cancelled
            ? "阶段成果：模考达标流程 + STM32 闭环工程（本次预研已取消，不再产出预研包）"
            : "阶段成果：模考达标流程 + STM32 闭环工程 +（模考 1 通过后）V2.0 预研结论"
        ]
      },
      ph2: {
        period: "3 月 1 日–4 月 11 日",
        tag: "优先备战蓝桥和校选",
        title: "3 月 1 日–4 月 11 日 · 优先备战蓝桥和校选",
        bullets: [
          "3 月 1 日至 4 月 11 日不下单制板、不焊接调试，也不提前购买剩余物料",
          "3 月 1–7 日只核对车架尺寸、驱动板状态、车队第 22 届平台和成图校选日期",
          "3 月底完成暑期团队比赛（智能车或全国电赛）的初步选择"
        ]
      },
      ph3: {
        period: "4 月 11 日",
        tag: "已报名",
        title: "4 月 11 日 · 蓝桥省赛",
        bullets: [
          "09:00–14:00 连续 5 小时 · 嘉立创 EDA 专业版 V4 · 省一原则 10% 晋级",
          "4 月 12 日后结合成绩、成图校选和课业情况，再评估是否制板",
          "4 月底确定暑期主攻的唯一一项团队比赛"
        ]
      },
      ph4: {
        period: "5 月下旬起 / 计划 6 月 12 日",
        tag: "计划与待定",
        title: "5 月下旬起 · 成图省赛和可能的蓝桥国赛",
        bullets: [
          "成图电子赛 180 分钟四层板闭卷实战，争取晋级",
          "6 月 12 日为蓝桥全国总决赛计划日期，晋级后再安排备考",
          "6 月期末复习阶段暂停非必要备赛，优先保住课程成绩"
        ]
      },
      ph5: {
        period: "7 月 10 日暑假起",
        tag: "暑假选一项团队赛",
        title: "暑假选一项团队比赛（智能车或全国电赛）",
        bullets: [
          "当年有全国赛，智能车与全国电赛二选一，避开赛程冲突",
          "若成图晋级国赛，错峰安排 2–3 天参赛",
          "满足全部制板前检查条件后，暑假集中完成整板制作"
        ]
      },
      ph6: {
        period: "9–12 月",
        tag: "秋季先了解比赛",
        title: "秋季先了解比赛（AIC 无人驾驶）",
        bullets: [
          "大一寒假和春季先不碰视觉、ROS 或大模型，避免精力分散",
          "下半年先了解 AIC 无人驾驶赛制与常用技术栈",
          "年底做一个小型视觉入门练习，为大二和大三打基础"
        ]
      }
    };
    return (p && map[p.id]) || p;
  }

  function computeRouteBTimerHours(elapsedSec) {
    if (elapsedSec < 60) return 0;
    return S.round2(Math.max(0.02, Math.round((elapsedSec / 3600) * 100) / 100));
  }

  function timerCommitLabel(elapsedSec) {
    if (elapsedSec < 60) return "满 1 分钟可记";
    return "记入 " + computeRouteBTimerHours(elapsedSec).toFixed(2) + " 小时";
  }

  function genericTimerCommitLabel(elapsedSec) {
    var mins = S.roundElapsedSecondsToMinutes(elapsedSec);
    if (mins < 1) return "满 1 分钟可记";
    return "保存 " + mins + " 分钟";
  }

  function timerToggleLabel(timer) {
    if (timer.running) return "暂停";
    return getTimerElapsedSeconds(timer) > 0 ? "继续计时" : "开始计时";
  }

  function describeActualMock1(fuse) {
    if (fuse.autoStatus === "passed") return "模考 1 实测已达标";
    if (fuse.autoStatus === "tripped") return "模考 1 实测未达标（" + (fuse.autoReasons || []).join("；") + "）";
    if (fuse.autoStatus === "incomplete") return "模考 1 已标已考，但缺" + ((fuse.missingTimes && fuse.missingTimes.length) ? fuse.missingTimes.join("和") : "用时");
    return "模考 1 尚未标记已考";
  }

  function describeFuseDetail(m) {
    var f = m.fuse;
    if (f.override === "force_trip") {
      return {
        tone: "danger",
        shortLabel: "预研取消",
        title: "已手动取消预研，6 小时转给蓝桥",
        detail: "当前由你手动选择取消第 6 周预研（" + describeActualMock1(f) + "）。改回自动后会按实际成绩重新判断。",
        sideDesc: "已手动取消，6 小时转给蓝桥（" + (f.autoStatus === "pending" ? "模考 1 未考" : describeActualMock1(f)) + "）。"
      };
    }
    if (f.status === "tripped") {
      return {
        tone: "danger",
        shortLabel: "预研取消",
        title: "模考未达标，预研已取消",
        detail: "未通过原因：" + f.reasons.join("；") + "。第 6 周 6 小时已转给蓝桥电路设计。",
        sideDesc: "模考未达标，6 小时已转给蓝桥。"
      };
    }
    if (f.status === "passed") {
      return {
        tone: "ok",
        shortLabel: "可预研",
        title: "模考通过，可安排预研",
        detail: "仅限 2 月 14–20 日（第 6 周），最多 6 小时，当前还可记 " + m.v2Remaining + " 小时。" +
          (f.warnings.length ? (" 提示：" + f.warnings.join("；") + "。") : ""),
        sideDesc: "可在 2 月 14–20 日预研，剩 " + m.v2Remaining + " 小时。"
      };
    }
    if (f.status === "incomplete") {
      var miss = (f.missingTimes && f.missingTimes.length) ? f.missingTimes.join("和") : "设计和检查用时";
      return {
        tone: "warn",
        shortLabel: "待补用时",
        title: "请补填" + miss,
        detail: "模考 1 已标为已考，但缺少" + miss + "（均须大于 0），补齐前暂不开放预研。",
        sideDesc: "补填模考 1 的" + miss + "后再判断。"
      };
    }
    return {
      tone: "warn",
      shortLabel: "待模考",
      title: "先完成 1 月 31 日模考 1",
      detail: "这场决定第 6 周能否做主控板预研：6 项交卷检查全通过、无严重错误、设计不超过 270 分钟且总用时不超过 300 分钟。客观题目标 12/15 分单独跟踪。",
      sideDesc: "先完成 1 月 31 日模考 1。"
    };
  }

  function displayPhaseText(m) {
    if (m.phaseInfo.status === "before") return "预览第 1 周";
    if (m.phaseInfo.status === "after") return "寒假计划已结束";
    return weekDisplay(m.phaseInfo.week).shortCode;
  }

  function getViewDisplayMeta(viewId) {
    if (isRouteBMode()) {
      return {
        title: DESKTOP_PAGE_TITLES[viewId] || "今日学习",
        phoneTitle: (phonePages[viewId] && phonePages[viewId].title) || "今日学习",
        seal: (phonePages[viewId] && phonePages[viewId].seal) || "日课",
        guide: (phonePages[viewId] && phonePages[viewId].guide) || ""
      };
    }
    var plan = hasActivePlan() ? appState.ctx.plan : null;
    var evLabel = (plan && plan.eventsTabLabel) || "复习与节点";
    var genericMap = {
      today:    { title: "今日学习", phoneTitle: "今日学习", seal: "日课", guide: "选任务开始计时或记时长，结束前写小结。" },
      schedule: { title: "学习计划", phoneTitle: "学习计划", seal: "行旅", guide: "查看阶段安排和每日记录，点击日期去打卡。" },
      exams:    { title: evLabel,   phoneTitle: evLabel,   seal: "试剑", guide: "记录考试成绩、里程碑或整理错题。" },
      feishu:   { title: "分享进度", phoneTitle: "分享进度", seal: "传书", guide: "复制摘要或按需发群，默认不自动发送。" }
    };
    return genericMap[viewId] || genericMap.today;
  }

  function getBaseDocumentTitle(viewId) {
    if (appState.overlayMode === "onboarding") return "学习工作台｜开始新计划";
    if (appState.overlayMode === "preview") return "学习工作台｜预览计划安排";
    if (appState.overlayMode === "picker") return "学习工作台｜我的计划";
    if (appState.overlayMode === "preview_builtin") return "学习工作台｜寒假示范预览";
    if (!hasActivePlan()) return "学习工作台";
    var meta = getViewDisplayMeta(viewId);
    var prefix = isRouteBMode() ? (isLegacyMode() ? "2027 寒假学习计划" : appState.ctx.plan.title) : appState.ctx.plan.title;
    return prefix + "｜" + meta.title;
  }

  function syncTimerDocumentTitle() {
    var base = getBaseDocumentTitle(store && store.state ? store.state.activeView : "today");
    if (!appState.overlayMode && hasActivePlan() && store && store.state && store.state.timer && store.state.timer.running && !document.hidden) {
      var cur = getTimerCurrentSeconds(store.state.timer);
      // F11: Foreground timer title prefix ONLY (never leak private task name into tab title!)
      document.title = "⏱ " + formatHms(cur) + " · " + base;
      return;
    }
    document.title = base;
  }

  function updateDocumentTitle(viewId) {
    var base = getBaseDocumentTitle(viewId);
    if (!appState.overlayMode && hasActivePlan() && store && store.state && store.state.timer && store.state.timer.running && !document.hidden) {
      document.title = "⏱ " + formatHms(getTimerCurrentSeconds(store.state.timer)) + " · " + base;
      return;
    }
    document.title = base;
  }

  var APPEARANCE_KEY = "winter2027_appearance_v1";

  var SCROLL_THEMES = {
    qinglv: {
      id: "qinglv",
      name: "青绿岩彩",
      sub: "明皇幸蜀图 · 石青与泥金",
      tone: "dark",
      defaultBlur: 16,
      defaultScrim: 0.36,
      metaColor: "#0b161c",
      url: "./src/assets/bg/qinglv.webp",
      swatches: ["#2c7e8c", "#64b07e", "#e8c474"]
    },
    moye: {
      id: "moye",
      name: "墨夜鎏金",
      sub: "阳朔翠屏暮云 · 墨玄与赤金",
      tone: "dark",
      defaultBlur: 16,
      defaultScrim: 0.34,
      metaColor: "#120f14",
      url: "./src/assets/bg/moye.webp",
      swatches: ["#ba8536", "#f5cf7c", "#d14d44"]
    },
    xuanzhi: {
      id: "xuanzhi",
      name: "宣纸远山",
      sub: "快雪时晴图 · 黛蓝与朱砂",
      tone: "light",
      defaultBlur: 14,
      defaultScrim: 0.24,
      metaColor: "#f4efe3",
      url: "./src/assets/bg/xuanzhi.webp",
      swatches: ["#265b70", "#b83a30", "#3e7348"]
    }
  };

  function getThemeBgUrl(themeId) {
    var inlineMap = global.__INLINE_BG_MAP__;
    if (inlineMap && inlineMap[themeId]) return inlineMap[themeId];
    return (SCROLL_THEMES[themeId] || SCROLL_THEMES.qinglv).url;
  }

  // F14: Strict wallpaper data URL validator (base64 static WebP/JPEG only, magic header & pixel bounds checked)
  var WALLPAPER_LEGACY_MAX_BYTES = 2 * 1024 * 1024;
  var WALLPAPER_NEW_MAX_BYTES = 512 * 1024;
  var WALLPAPER_DATA_URL_RE = /^data:image\/(webp|jpeg);base64,([A-Za-z0-9+/]+=*)$/;
  var wallpaperUploadSeq = 0;

  function validateCustomWallpaperDataUrl(dataUrl, maxBinaryBytes) {
    if (typeof dataUrl !== "string" || !dataUrl) return { ok: false, empty: true };
    var capBytes = maxBinaryBytes || WALLPAPER_LEGACY_MAX_BYTES;
    var maxChars = Math.ceil(capBytes * 1.38) + 64;
    if (dataUrl.length > maxChars) return { ok: false, error: "壁纸体积超出限制" };
    var m = dataUrl.match(WALLPAPER_DATA_URL_RE);
    if (!m) return { ok: false, error: "仅支持静态 WebP 或 JPEG 格式壁纸" };
    var fmt = m[1];
    var b64 = m[2];
    var bytes;
    try {
      var bin = global.atob(b64);
      bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    } catch (e) {
      return { ok: false, error: "壁纸数据损坏" };
    }
    if (bytes.length === 0 || bytes.length > capBytes) {
      return { ok: false, error: "壁纸超出容量上限" };
    }
    if (S && typeof S.inspectImageBinaryHeader === "function") {
      var hdr = S.inspectImageBinaryHeader(bytes, "image/" + fmt);
      if (!hdr || !hdr.ok) {
        return { ok: false, error: (hdr && hdr.error) || "壁纸文件头校验未通过" };
      }
      if (hdr.detectedMime !== ("image/" + fmt)) {
        return { ok: false, error: "壁纸真实格式与声明不符" };
      }
    }
    return { ok: true, byteLength: bytes.length, mime: "image/" + fmt };
  }

  function loadAppearance() {
    var def = { theme: "qinglv", blur: 16, scrim: 0.36, customBg: "", customTone: "dark", customBgInvalid: false };
    try {
      var raw = global.localStorage.getItem(APPEARANCE_KEY);
      if (!raw) return def;
      var p = JSON.parse(raw);
      var theme = SCROLL_THEMES[p.theme] ? p.theme : "qinglv";
      var tObj = SCROLL_THEMES[theme];
      var rawBg = typeof p.customBg === "string" ? p.customBg : "";
      var validBg = "";
      var bgInvalid = false;
      if (rawBg) {
        var vChk = validateCustomWallpaperDataUrl(rawBg, WALLPAPER_LEGACY_MAX_BYTES);
        if (vChk.ok) validBg = rawBg;
        else bgInvalid = true;
      }
      return {
        theme: theme,
        blur: typeof p.blur === "number" && isFinite(p.blur) ? Math.max(4, Math.min(24, Math.round(p.blur))) : tObj.defaultBlur,
        scrim: typeof p.scrim === "number" && isFinite(p.scrim) ? Math.max(0.10, Math.min(0.75, Math.round(p.scrim * 100) / 100)) : tObj.defaultScrim,
        customBg: validBg,
        customTone: p.customTone === "light" ? "light" : "dark",
        customBgInvalid: bgInvalid
      };
    } catch (e) {
      return def;
    }
  }

  function saveAppearance(cfg) {
    try {
      var clean = {
        theme: SCROLL_THEMES[cfg.theme] ? cfg.theme : "qinglv",
        blur: typeof cfg.blur === "number" && isFinite(cfg.blur) ? Math.max(4, Math.min(24, Math.round(cfg.blur))) : 16,
        scrim: typeof cfg.scrim === "number" && isFinite(cfg.scrim) ? Math.max(0.10, Math.min(0.75, Math.round(cfg.scrim * 100) / 100)) : 0.36,
        customBg: typeof cfg.customBg === "string" ? cfg.customBg : "",
        customTone: cfg.customTone === "light" ? "light" : "dark"
      };
      global.localStorage.setItem(APPEARANCE_KEY, JSON.stringify(clean));
      return true;
    } catch (e) {
      showToast("未保存背景，请换小一点的图片", { tone: "danger", persist: true });
      return false;
    }
  }

  function applyAppearance(cfg, persist) {
    var theme = SCROLL_THEMES[cfg.theme] ? cfg.theme : "qinglv";
    var tObj = SCROLL_THEMES[theme];
    var r = document.documentElement;
    r.dataset.theme = theme;
    if (cfg.customBg) {
      r.dataset.tone = cfg.customTone === "light" ? "light" : "dark";
      r.style.setProperty("--bg-image", 'url("' + cfg.customBg + '")');
    } else {
      delete r.dataset.tone;
      var inlineMap = global.__INLINE_BG_MAP__;
      if (inlineMap && inlineMap[theme]) {
        r.style.setProperty("--bg-image", 'url("' + inlineMap[theme] + '")');
      } else {
        // Let styles.css :root[data-theme="..."] resolve ./assets/bg/*.webp cleanly (prevents /src/src/ 404)
        r.style.removeProperty("--bg-image");
      }
    }
    r.style.setProperty("--glass-blur", cfg.blur + "px");
    r.style.setProperty("--scrim-alpha", String(cfg.scrim));
    var isLight = cfg.customBg ? (cfg.customTone === "light") : (tObj.tone === "light");
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", isLight ? "#f4efe3" : tObj.metaColor);
    var btn = $("btn-theme-toggle");
    var curThemeLabel = cfg.customBg ? "自选图片" : tObj.name;
    if (btn) {
      btn.textContent = phoneScreen.matches ? "更换背景" : "背景";
      btn.title = "当前背景：" + curThemeLabel + " · 点击更换背景和磨砂效果";
      btn.setAttribute("aria-label", "更换背景（当前：" + curThemeLabel + "）");
    }
    return persist ? saveAppearance(cfg) : true;
  }

  function openAppearanceModal() {
    var cur = loadAppearance();

    function buildBody(c, statusMsg, statusTone) {
      var cardsHtml = ["qinglv", "moye", "xuanzhi"].map(function (tid) {
        var t = SCROLL_THEMES[tid];
        var active = !c.customBg && c.theme === tid;
        return (
          '<button type="button" class="theme-card' + (active ? ' is-active' : '') + '" data-pick-theme="' + tid + '">' +
            '<span class="theme-thumb" style="background-image:url(\'' + esc(getThemeBgUrl(tid)) + '\');"></span>' +
            '<span class="theme-meta">' +
              '<strong>' + esc(t.name) + '</strong>' +
              '<span>' + esc(t.sub) + '</span>' +
              '<span class="theme-swatches">' + t.swatches.map(function (sw) { return '<i style="background:' + sw + ';"></i>'; }).join("") + '</span>' +
            '</span>' +
          '</button>'
        );
      }).join("");

      return (
        '<div id="modal-inline-status" class="action-result' + (statusTone ? (' tone-' + statusTone) : '') + '" role="status">' + esc(statusMsg || "") + '</div>' +
        '<div class="field-label" style="margin-bottom:6px;">内置画卷，离线可用</div>' +
        '<div class="theme-picker-grid">' + cardsHtml + '</div>' +
        '<div class="appearance-section">' +
          '<div class="field-label" style="margin-bottom:6px;">用自己的图片（只存在本设备，不随学习备份导出）</div>' +
          '<div class="field-row custom-bg-row">' +
            '<button id="btn-upload-wallpaper" class="btn btn-secondary btn-sm" type="button">选择图片…</button>' +
            (c.customBg
              ? '<button id="btn-tone-dark" class="btn ' + (c.customTone !== 'light' ? 'btn-primary' : 'btn-secondary') + ' btn-sm" type="button">深色卡片</button>' +
                '<button id="btn-tone-light" class="btn ' + (c.customTone === 'light' ? 'btn-primary' : 'btn-secondary') + ' btn-sm" type="button">浅色卡片</button>' +
                '<button id="btn-clear-wallpaper" class="btn btn-ghost btn-sm" type="button">恢复内置画卷</button>'
              : '<span class="muted" style="font-size:12.5px;">支持本地图片，会自动压缩以保持流畅</span>') +
          '</div>' +
        '</div>' +
        '<div class="appearance-section">' +
          '<div class="slider-group">' +
            '<div class="slider-head"><label class="field-label" for="slider-glass-blur">磨砂强度</label><span id="val-glass-blur" class="mono">' + c.blur + 'px</span></div>' +
            '<input id="slider-glass-blur" class="range-input" type="range" min="4" max="24" step="1" value="' + c.blur + '">' +
          '</div>' +
          '<div class="slider-group">' +
            '<div class="slider-head"><label class="field-label" for="slider-bg-scrim">背景淡化程度（数值越大背景越淡）</label><span id="val-bg-scrim" class="mono">' + Math.round(c.scrim * 100) + '%</span></div>' +
            '<input id="slider-bg-scrim" class="range-input" type="range" min="10" max="75" step="1" value="' + Math.round(c.scrim * 100) + '">' +
          '</div>' +
        '</div>' +
        (G ? (
          '<div class="appearance-section">' +
            '<div class="field-label" style="margin-bottom:6px;">学习进阶显示（独立于背景与画卷设置）</div>' +
            '<div class="field-row">' +
              '<button id="btn-appearance-growth-pure" class="btn btn-secondary btn-sm" type="button">' + (growthRuntime.prefs.pure ? '恢复显示学习进阶' : '切换纯粹模式（隐藏进阶）') + '</button>' +
            '</div>' +
          '</div>'
        ) : '')
      );
    }

    function wireModalControls() {
      var body = $("modal-body");
      if (!body) return;
      body.querySelectorAll("[data-pick-theme]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          var tid = btn.getAttribute("data-pick-theme");
          var t = SCROLL_THEMES[tid];
          cur.theme = tid;
          cur.customBg = "";
          cur.blur = t.defaultBlur;
          cur.scrim = t.defaultScrim;
          var ok = applyAppearance(cur, true);
          body.innerHTML = buildBody(cur, ok ? ("已换为" + t.name) : "未保存背景，请稍后重试", ok ? "ok" : "danger");
          wireModalControls();
        });
      });

      var upBtn = $("btn-upload-wallpaper");
      if (upBtn) {
        upBtn.addEventListener("click", function () {
          var fi = $("file-wallpaper");
          if (fi) { fi.value = ""; fi.click(); }
        });
      }
      var tdBtn = $("btn-tone-dark");
      if (tdBtn) tdBtn.addEventListener("click", function () {
        cur.customTone = "dark";
        var ok = applyAppearance(cur, true);
        body.innerHTML = buildBody(cur, ok ? "已切换为深色卡片" : "未保存背景，请换小一点的图片", ok ? "ok" : "danger");
        wireModalControls();
      });
      var tlBtn = $("btn-tone-light");
      if (tlBtn) tlBtn.addEventListener("click", function () {
        cur.customTone = "light";
        var ok = applyAppearance(cur, true);
        body.innerHTML = buildBody(cur, ok ? "已切换为浅色卡片" : "未保存背景，请换小一点的图片", ok ? "ok" : "danger");
        wireModalControls();
      });
      var clrBtn = $("btn-clear-wallpaper");
      if (clrBtn) clrBtn.addEventListener("click", function () {
        var t = SCROLL_THEMES[cur.theme] || SCROLL_THEMES.qinglv;
        cur.customBg = "";
        cur.blur = t.defaultBlur;
        cur.scrim = t.defaultScrim;
        var ok = applyAppearance(cur, true);
        body.innerHTML = buildBody(cur, ok ? ("已恢复内置画卷：" + t.name) : "未保存背景设置", ok ? "ok" : "danger");
        wireModalControls();
      });

      var blurEl = $("slider-glass-blur");
      if (blurEl) blurEl.addEventListener("input", function () {
        cur.blur = Number(blurEl.value) || 16;
        if ($("val-glass-blur")) $("val-glass-blur").textContent = cur.blur + "px";
        applyAppearance(cur, true);
      });
      var scrimEl = $("slider-bg-scrim");
      if (scrimEl) scrimEl.addEventListener("input", function () {
        cur.scrim = Math.round(Number(scrimEl.value)) / 100;
        if ($("val-bg-scrim")) $("val-bg-scrim").textContent = Math.round(cur.scrim * 100) + "%";
        applyAppearance(cur, true);
      });
      var gpBtn = $("btn-appearance-growth-pure");
      if (gpBtn) gpBtn.addEventListener("click", function () {
        var nextPure = !growthRuntime.prefs.pure;
        toggleGrowthPureMode(nextPure);
        gpBtn.textContent = growthRuntime.prefs.pure ? "恢复显示学习进阶" : "切换纯粹模式（隐藏进阶）";
        var stEl = $("modal-inline-status");
        if (stEl) {
          stEl.className = "action-result tone-ok";
          stEl.textContent = growthRuntime.prefs.pure ? "已进入纯粹模式，学习进阶已隐藏" : "已恢复显示学习进阶";
        }
      });
    }

    openModal("背景与磨砂", buildBody(cur, "", ""), [
      {
        label: "恢复本主题默认效果",
        cls: "btn-secondary",
        keepOpen: true,
        onClick: function () {
          var t = SCROLL_THEMES[cur.theme] || SCROLL_THEMES.qinglv;
          cur.blur = t.defaultBlur;
          cur.scrim = t.defaultScrim;
          var ok = applyAppearance(cur, true);
          $("modal-body").innerHTML = buildBody(cur, ok ? "已恢复本主题默认效果（保留当前图片）" : "未保存背景设置", ok ? "ok" : "danger");
          wireModalControls();
        }
      },
      { label: "关闭", cls: "btn-primary" }
    ]);
    wireModalControls();
  }

  // F13: Cloud relay credentials live in page memory ONLY (never auto-sent from legacy plaintext localStorage)
  var CLOUD_RELAY_KEY = "winter2027_cloud_relay_v1";
  var relayRuntime = { url: "", token: "" };
  var deviceShareSettingsGeneration = 0;
  var feishuSettingsReqSeq = 0;
  var feishuStatusReqSeq = 0;
  var teamPushReqSeq = 0;
  var genericShareReqSeq = 0;
  var relayTestReqSeq = 0;
  var feishuConfigReqSeq = 0;
  var deviceShareChannel = null;
  try {
    if (typeof global.BroadcastChannel === "function") {
      deviceShareChannel = new global.BroadcastChannel("winter2027_device_share_v1");
      deviceShareChannel.addEventListener("message", function (ev) {
        if (ev && ev.data && ev.data.type === "share_settings_changed") {
          deviceShareSettingsGeneration++;
          ui.gShareDrySnapshot = null;
        }
      });
    }
  } catch (e) { deviceShareChannel = null; }

  function bumpDeviceShareSettingsGeneration() {
    deviceShareSettingsGeneration++;
    ui.gShareDrySnapshot = null;
    if (deviceShareChannel) {
      try { deviceShareChannel.postMessage({ type: "share_settings_changed", ts: Date.now() }); } catch (e) {}
    }
  }

  function clearCloudRelayMemory() {
    if (relayRuntime.url || relayRuntime.token) {
      relayRuntime.url = "";
      relayRuntime.token = "";
      bumpDeviceShareSettingsGeneration();
    }
  }

  try {
    global.addEventListener("pagehide", clearCloudRelayMemory);
    global.addEventListener("beforeunload", clearCloudRelayMemory);
  } catch (e) {}

  function captureShareContext(reqSeq) {
    var c = appState.ctx;
    return {
      ctx: c,
      storeRef: store,
      id: c ? c.id : "",
      epoch: c ? c.epoch : appState.epoch,
      wsGen: cloudRuntime.workspaceGeneration,
      owner: cloudRuntime.owner || "",
      isLegacy: isLegacyMode(),
      devGen: deviceShareSettingsGeneration,
      reqId: reqSeq
    };
  }

  function isSameShareContext(cap, latestReqSeq) {
    if (!cap) return false;
    if (typeof latestReqSeq === "number" && cap.reqId !== latestReqSeq) return false;
    if (cloudRuntime.workspaceGeneration !== cap.wsGen) return false;
    if ((cloudRuntime.owner || "") !== cap.owner) return false;
    if (!appState.ctx || appState.ctx !== cap.ctx || store !== cap.storeRef) return false;
    return appState.ctx.id === cap.id && appState.ctx.epoch === cap.epoch;
  }

  var nativeCallbacks = {};
  var nativeSeq = 0;

  function hasAndroidNative() {
    return !!(global.WinterNative && typeof global.WinterNative.getStatusJson === "function");
  }

  function readAndroidNativeStatus() {
    if (!hasAndroidNative()) return null;
    try {
      return JSON.parse(global.WinterNative.getStatusJson());
    } catch (e) {
      return null;
    }
  }

  global.__onWinterNativeResult = function (cbId, resultJson) {
    var fn = nativeCallbacks[cbId];
    if (!fn) return;
    delete nativeCallbacks[cbId];
    try {
      fn(JSON.parse(resultJson));
    } catch (e) {
      fn({ ok: false, error: "原生回调解析失败" });
    }
  };

  function callAndroidTeamPush(payloadObj) {
    return new Promise(function (resolve) {
      var cbId = "wn_" + (++nativeSeq) + "_" + Date.now();
      nativeCallbacks[cbId] = resolve;
      try {
        global.WinterNative.pushTeamAsync(cbId, JSON.stringify(payloadObj));
      } catch (e) {
        delete nativeCallbacks[cbId];
        resolve({ ok: false, error: "调用安卓原生推送失败：" + e.message });
      }
    });
  }

  function parseCloudRelayUrl(rawUrl) {
    var raw = String(rawUrl || "").trim();
    if (!raw) return { ok: false, error: "请填写中转服务地址" };
    if (raw.indexOf("?") !== -1 || raw.indexOf("#") !== -1 || raw.indexOf("\\") !== -1 || /[\x00-\x1f\x7f\s]/.test(raw)) {
      return { ok: false, error: "中转地址不允许包含查询参数、片段、空白或反斜线" };
    }
    var u;
    try { u = new URL(raw); } catch (e) { return { ok: false, error: "中转服务地址格式无效" }; }
    if (u.username || u.password) {
      return { ok: false, error: "中转地址不允许携带用户名或密码" };
    }
    var pageProto = (global.location && global.location.protocol) || "";
    var pageHost = (global.location && global.location.hostname) || "";
    var isLocalDevPage = pageProto === "http:" && (pageHost === "127.0.0.1" || pageHost === "localhost");
    var isLoopbackTarget = u.hostname === "127.0.0.1" || u.hostname === "localhost";
    if (u.protocol === "https:") {
      if (!u.hostname || u.hostname.indexOf("..") !== -1) return { ok: false, error: "中转服务主机名无效" };
    } else if (u.protocol === "http:" && isLocalDevPage && isLoopbackTarget) {
      // Local dev loopback only when page itself runs on loopback HTTP
    } else {
      return { ok: false, error: "生产环境仅支持 HTTPS 中转地址" };
    }
    var basePath = String(u.pathname || "").replace(/\/+$/, "");
    if (basePath.indexOf("..") !== -1) return { ok: false, error: "中转路径不允许包含 .." };
    var normalized = u.origin + basePath;
    return { ok: true, normalized: normalized, origin: u.origin, basePath: basePath };
  }

  function normalizeCloudUrl(url) {
    var parsed = parseCloudRelayUrl(url);
    return parsed.ok ? parsed.normalized : "";
  }

  function isValidCloudUrl(url) {
    return parseCloudRelayUrl(url).ok;
  }

  function inspectLegacyCloudRelay() {
    try {
      var raw = global.localStorage.getItem(CLOUD_RELAY_KEY);
      if (!raw) return { exists: false, url: "" };
      var parsedUrl = "";
      try {
        var obj = JSON.parse(raw);
        if (obj && typeof obj.url === "string") parsedUrl = obj.url.trim();
      } catch (e2) {}
      return { exists: true, url: parsedUrl };
    } catch (e) {
      return { exists: false, url: "", readError: true };
    }
  }

  function loadCloudRelay() {
    var legacy = inspectLegacyCloudRelay();
    return {
      url: relayRuntime.url,
      token: relayRuntime.token,
      hasLegacyPlaintext: legacy.exists,
      legacyUrl: legacy.url
    };
  }

  function saveCloudRelay(url, token) {
    var parsed = parseCloudRelayUrl(url);
    var tok = String(token || "").trim();
    if (!parsed.ok || !tok) return { ok: false, error: parsed.ok ? "请填写访问口令" : parsed.error };
    relayRuntime.url = parsed.normalized;
    relayRuntime.token = tok;
    bumpDeviceShareSettingsGeneration();
    return { ok: true, normalized: parsed.normalized };
  }

  function clearCloudRelay() {
    clearCloudRelayMemory();
    return { ok: true };
  }

  function clearLegacyCloudRelayStorage() {
    try {
      global.localStorage.removeItem(CLOUD_RELAY_KEY);
      if (global.localStorage.getItem(CLOUD_RELAY_KEY) !== null) {
        return { ok: false, error: "浏览器未能清除旧版中转记录，请手动清理站点存储" };
      }
      return { ok: true };
    } catch (e) {
      return { ok: false, error: "清除旧版中转记录失败：" + ((e && e.message) || "存储受限") };
    }
  }

  function hasCloudRelay() {
    return isValidCloudUrl(relayRuntime.url) && relayRuntime.token.length > 0;
  }

  function addIsoDays(iso, delta) {
    return P.addIsoDays(iso, delta);
  }

  var MOCK_EXAM_DATES = { "2027-01-31": "蓝桥模考 1（5 小时）", "2027-02-21": "成图四层板模拟（3 小时）", "2027-02-25": "蓝桥模考 2（5 小时）" };

  function computeHeatmapData(state, m) {
    var byDate = {};
    state.timeLogs.forEach(function (log) {
      var cls = S.classifyTimeLog(log, m.fuse, DATA);
      if (cls.kind === "review") return;
      var hrs = Number(log.hours) || 0;
      if (hrs <= 0) return;
      if (!byDate[log.date]) byDate[log.date] = { total: 0, tracks: {} };
      byDate[log.date].total = S.round2(byDate[log.date].total + hrs);
      byDate[log.date].tracks[log.track] = S.round2((byDate[log.date].tracks[log.track] || 0) + hrs);
    });

    var days = [];
    var activeDays = 0;
    var activeWorkdays = 0;
    var bestStreak = 0;
    var runStreak = 0;
    var startIso = DATA.meta.winterStart || DATA.meta.startDate || "2027-01-10";

    for (var i = 0; i < 50; i++) {
      var iso = addIsoDays(startIso, i);
      var wk = S.getAccountingWeekForDate(iso);
      var isHoliday = !!(wk && wk.isHoliday);
      var isReturn = !!(wk && wk.isReturn);
      var isRest = iso === DATA.meta.w7RestDay;
      var mockLabel = MOCK_EXAM_DATES[iso] || "";
      var rec = byDate[iso] || { total: 0, tracks: {} };
      var hrs = rec.total;
      var domTrack = "";
      var domHrs = -1;
      Object.keys(rec.tracks).forEach(function (tid) {
        if (rec.tracks[tid] > domHrs) { domHrs = rec.tracks[tid]; domTrack = tid; }
      });
      var level = hrs <= 0 ? 0 : (hrs < 1.5 ? 1 : (hrs < 3 ? 2 : (hrs < 4.5 ? 3 : 4)));
      if (hrs > 0) {
        activeDays++;
        if (!isHoliday && !isReturn && !isRest) activeWorkdays++;
        runStreak++;
        if (runStreak > bestStreak) bestStreak = runStreak;
      } else if (!isHoliday && !isRest && !isReturn) {
        runStreak = 0;
      }
      days.push({
        index: i + 1,
        iso: iso,
        shortDate: iso.slice(5),
        weekCode: wk ? wk.code : "",
        weekId: wk ? wk.id : "",
        hours: hrs,
        tracks: rec.tracks,
        dominantTrack: domTrack,
        color: domTrack ? getTrackMeta(domTrack).color : "",
        level: level,
        isHoliday: isHoliday,
        isReturn: isReturn,
        isRest: isRest,
        mockLabel: mockLabel
      });
    }

    // Current streak ending at effective date (holiday/rest days neutral; today 0h peeks at yesterday)
    var anchorIdx = days.length - 1;
    for (var j = 0; j < days.length; j++) {
      if (days[j].iso === m.effDate) { anchorIdx = j; break; }
      if (days[j].iso > m.effDate) { anchorIdx = Math.max(0, j - 1); break; }
    }
    if (m.effDate < startIso) anchorIdx = -1;
    var currentStreak = 0;
    var cursor = anchorIdx;
    if (cursor >= 0 && days[cursor].hours === 0 && !days[cursor].isHoliday && !days[cursor].isRest) {
      cursor--;
    }
    while (cursor >= 0) {
      var dObj = days[cursor];
      if (dObj.hours > 0) {
        currentStreak++;
      } else if (!dObj.isHoliday && !dObj.isRest && !dObj.isReturn) {
        break;
      }
      cursor--;
    }

    return {
      days: days,
      activeDays: activeDays,
      activeWorkdays: activeWorkdays,
      currentStreak: currentStreak,
      bestStreak: bestStreak
    };
  }

  function formatHeatmapTooltip(d) {
    var wkObj = d.weekId ? DATA.weeks.filter(function (x) { return x.id === d.weekId; })[0] : null;
    var wkLabel = wkObj ? weekDisplay(wkObj).shortCode : d.weekCode;
    var parts = ["第 " + d.index + " 天 · " + formatZhDate(d.iso) + (wkLabel ? ("（" + wkLabel + "）") : "")];
    if (d.mockLabel) parts.push("◆ " + d.mockLabel);
    if (d.isHoliday) parts.push("春节假期（没记录也不断连续天数）");
    if (d.isRest) parts.push("休息日（没记录也不断连续天数）");
    if (d.isReturn) parts.push("返校准备（没记录也不断连续天数）");
    if (d.hours > 0) {
      var breakdown = Object.keys(d.tracks).map(function (tid) { return trackDisplay(tid).short + " " + d.tracks[tid] + " 小时"; }).join(" + ");
      parts.push("合计 " + d.hours + " 小时（" + breakdown + "）");
    } else {
      parts.push("0 小时");
    }
    parts.push("点击去记录");
    return parts.join(" · ");
  }

  function renderHeatmapCard(state, m) {
    var hm = computeHeatmapData(state, m);
    return (
      '<section class="card heatmap-card">' +
        '<div class="card-header">' +
          '<h2 class="card-title">每日学习记录 <span class="badge badge-mono">1 月 10 日–2 月 28 日</span></h2>' +
          '<div class="heatmap-stats">' +
            '<span class="badge ' + (hm.currentStreak > 0 ? 'badge-success' : '') + ' badge-mono" title="假期、休息和返校日没记录也不断连续天数">连续记录 ' + hm.currentStreak + ' 天</span>' +
            '<span class="badge badge-mono">最长连续 ' + hm.bestStreak + ' 天</span>' +
            '<span class="badge badge-mono" title="分子为有记录的普通学习日，33 是目标天数。每日记录含备用时间和自愿练习，不等同于 140 小时完成率">已学习 ' + hm.activeWorkdays + ' 天，计划 33 天</span>' +
          '</div>' +
        '</div>' +
        '<div class="heatmap-grid" role="group" aria-label="寒假 50 天每日学习记录">' +
          hm.days.map(function (d) {
            var cls = "hm-cell hm-l" + d.level +
              (d.iso === m.effDate ? " is-selected" : "") +
              (d.isHoliday ? " is-holiday" : "") +
              (d.isRest ? " is-rest" : "") +
              (d.isReturn ? " is-return" : "") +
              (d.mockLabel ? " is-mock" : "");
            var styleAttr = d.level > 0 && d.color ? (' style="--hm-color:' + d.color + ';"') : "";
            return (
              '<button type="button" class="' + cls + '"' + styleAttr +
                ' data-heatmap-date="' + esc(d.iso) + '"' +
                ' title="' + esc(formatHeatmapTooltip(d)) + '"' +
                ' aria-label="' + esc(formatHeatmapTooltip(d)) + '">' +
                '<span class="hm-day">' + esc(d.shortDate) + '</span>' +
                '<span class="hm-val">' + (d.hours > 0 ? (d.hours + 'h') : (d.isHoliday ? '春' : (d.isRest ? '休' : (d.isReturn ? '返' : '·')))) + '</span>' +
              '</button>'
            );
          }).join("") +
        '</div>' +
        '<div class="heatmap-legend">' +
          DATA.tracks.map(function (tr) {
            var td = trackDisplay(tr.id);
            return '<span class="hm-legend-item"><span class="hm-swatch" style="background:' + tr.color + ';"></span>' + esc(td.short) + '</span>';
          }).join("") +
          '<span class="hm-legend-sep">· 虚线表示假期，◆ 表示模考，点日期去记录（假期、休息和返校日没记录也不断连续天数）</span>' +
        '</div>' +
      '</section>'
    );
  }

  function openShortcutsModal() {
    var visible = getVisibleViews();
    var slotNames = [];
    var keyMap = [
      ["1", "today"], ["2", "schedule"], ["3", "exams"],
      ["4", "v2"], ["5", "roadmap"], ["6", "feishu"]
    ];
    keyMap.forEach(function (pair) {
      if (visible.indexOf(pair[1]) !== -1) {
        slotNames.push(pair[0] + " " + getViewDisplayMeta(pair[1]).title);
      }
    });
    var rows = [];
    if (slotNames.length > 0) {
      rows.push(["数字键", "切换已开启页面（" + slotNames.join(" / ") + "）"]);
    }
    if (hasActivePlan()) {
      rows.push(["T", "开始或暂停计时"]);
      rows.push(["N", "去填写学习备注"]);
      rows.push(["E", "打开学习小结（不会自动发群）"]);
    }
    rows.push(["?", "看快捷键"]);
    rows.push(["Esc", "关闭当前弹窗、工具栏或导航抽屉"]);
    var html =
      '<div class="shortcut-list">' +
        rows.map(function (r) {
          return '<div class="shortcut-row"><kbd class="kbd">' + esc(r[0]) + '</kbd><span>' + esc(r[1]) + '</span></div>';
        }).join("") +
      '</div>' +
      '<div class="muted" style="font-size:12.5px;margin-top:10px;">在输入框、下拉框或中文输入法打字时不会触发页面快捷键。</div>';
    openModal("键盘快捷键", html, [{ label: "关闭", cls: "btn-primary" }]);
  }

  function openFinishDayModal() {
    var state = store.state;
    var m = S.computeMetrics(state);
    var hm = computeHeatmapData(state, m);
    var team = buildTeamDailySummary(state, m);
    var noteObj = state.dailyNotes[m.effDate] || { win: "", blocker: "" };
    var fs = ui.feishu;
    var cfg = fs.config || {};
    var cfgTeam = cfg.team || {};
    var teamChannel = cfgTeam.pushChannel === "lark_im" ? "lark_im" : "webhook";
    var localTeamReady = fs.available && !cfg.configCorrupt && (teamChannel === "webhook" ? fs.teamWebhookReady : (fs.auth && fs.auth.userLoggedIn && cfgTeam.chatBound));
    var androidStatus = readAndroidNativeStatus();
    var androidTeamReady = !fs.available && !!(androidStatus && androidStatus.webhookReady);
    var cloudReady = !fs.available && !hasAndroidNative() && hasCloudRelay();
    var canPushNow = localTeamReady || androidTeamReady || cloudReady;
    var willWriteTable = localTeamReady && !!cfgTeam.tableBound && !!ui.teamSyncToTable;
    var targetDestName = localTeamReady
      ? (teamChannel === "lark_im" ? (cfgTeam.groupName || "队友群") : (cfgTeam.groupName || "队友群机器人"))
      : (androidTeamReady
          ? ((androidStatus && androidStatus.groupName) || "队友群机器人")
          : "队友群");
    var channelNote = localTeamReady
      ? ("发往 " + esc(targetDestName) + (willWriteTable ? " + 团队表格" : "（只发群）"))
      : (androidTeamReady
          ? ("通过安卓机器人发往 " + esc(targetDestName) + "（只发群）")
          : (cloudReady
              ? "通过手机中转发往队友群（只发群）"
              : "还没设置接收群（仍可保存小结或复制摘要）"));

    var dateCtx = formatDateCtx(m.effDate);
    var dateShort = formatZhDate(m.effDate);
    var todayLogs = state.timeLogs.filter(function (l) { return l.date === m.effDate; });
    var logsHtml = todayLogs.length
      ? '<div class="fd-logs">' + todayLogs.slice(0, 4).map(function (l) {
          var tr = trackDisplay(l.track);
          return '<div class="fd-log-item"><span class="badge" style="border-color:' + tr.color + ';color:' + tr.color + ';">' + esc(tr.short) + '</span><span class="fd-log-text">' + esc(l.note || "学习记录") + '</span><span class="mono">+' + l.hours + ' 小时</span></div>';
        }).join("") + (todayLogs.length > 4 ? ('<div class="muted" style="font-size:12px;">还有 ' + (todayLogs.length - 4) + ' 条</div>') : '') + '</div>'
      : '<div class="muted" style="font-size:12.5px;">' + esc(dateCtx) + '还没记录时间，也可以先写小结。</div>';

    var fdMemberSuggest = resolveMemberSuggestion("", team.memberName);
    var bodyHtml =
      '<div class="fd-kpi-row">' +
        '<div class="fd-kpi"><span>计入目标</span><strong class="mono">' + m.todayBreakdown.committed + ' 小时</strong></div>' +
        '<div class="fd-kpi"><span>连续学习</span><strong class="mono">' + hm.currentStreak + ' 天</strong></div>' +
        '<div class="fd-kpi"><span>累计完成</span><strong class="mono">' + m.committedPct + '%</strong></div>' +
      '</div>' +
      logsHtml +
      '<div class="field-group" style="margin-top:10px;">' +
        '<label class="field-label" for="fd-member">群里显示的名字（发群时必填）</label>' +
        '<input id="fd-member" class="input input-sm" type="text" maxlength="32" placeholder="例如：阿明 / 小王" value="' + esc(team.memberName) + '">' +
        (fdMemberSuggest ? '<div class="profile-suggest-row"><button id="btn-fd-suggest-member" type="button" class="profile-suggest-btn">使用用户名：' + esc(fdMemberSuggest) + '</button></div>' : '') +
      '</div>' +
      '<div class="field-group" style="margin-top:8px;">' +
        '<label class="field-label" for="fd-win">' + esc(dateCtx) + '完成了什么？</label>' +
        '<textarea id="fd-win" class="textarea" maxlength="360" placeholder="例如：独立画完一个封装；串口控 PWM 实测有效">' + esc(noteObj.win || team.completedSummary) + '</textarea>' +
      '</div>' +
      '<div class="field-group" style="margin-top:8px;">' +
        '<label class="field-label" for="fd-blocker">哪里卡住了，下一步做什么？</label>' +
        '<textarea id="fd-blocker" class="textarea" maxlength="240" placeholder="例如：明天先复查电源引脚，不要填本机路径或私密链接">' + esc(noteObj.blocker) + '</textarea>' +
      '</div>' +
      '<div class="muted" style="font-size:12.5px;margin-top:8px;">若发群，上面这两格会随摘要发出，请先检查。</div>' +
      '<div class="muted" style="font-size:12.5px;margin-top:4px;">发送去向：<strong>' + channelNote + '</strong> · 记录日期：<strong>' + esc(dateShort) + '</strong></div>';

    var fdMemberFromSuggestion = false;
    function persistFinishInputs(commitSuggestedMember) {
      var member = ($("fd-member") && $("fd-member").value || "").trim();
      var win = ($("fd-win") && $("fd-win").value || "").trim();
      var blocker = ($("fd-blocker") && $("fd-blocker").value || "").trim();
      store.mutate(function (st) {
        if (!st.dailyNotes[m.effDate]) st.dailyNotes[m.effDate] = { win: "", blocker: "" };
        st.dailyNotes[m.effDate].win = win;
        st.dailyNotes[m.effDate].blocker = blocker;
        // Spec: clicking suggestion only fills draft; saving daily note alone must NOT persist suggested username into teamProfile!
        if (member && (!fdMemberFromSuggestion || commitSuggestedMember)) {
          st.teamProfile.memberName = member;
        }
      });
      ui.teamUserEdited = { mainTrack: false, summary: false, blocker: false };
      return { memberName: member, mainTrack: team.mainTrack, summary: win, blocker: blocker };
    }

    var buttons = [
      {
        label: "只保存小结",
        cls: "btn-secondary",
        onClick: function () {
          persistFinishInputs();
          showToast(dateShort + " 学习小结已保存（未发群）", { tone: "ok" });
        }
      },
      {
        label: "保存并复制摘要",
        cls: "btn-secondary",
        onClick: function () {
          var v = persistFinishInputs();
          var text = [
            "学习进度 · " + (v.memberName || "成员") + "（" + m.effDate + "）",
            "学习方向：" + (v.mainTrack || "综合练习") + " ｜ 计入目标：" + m.todayBreakdown.committed + " 小时",
            "完成内容：" + (v.summary || "（未填写）"),
            "遇到的问题：" + (v.blocker || "暂无")
          ].join("\n");
          copyTextWithFeedback(text, "已保存小结并复制摘要（未发群）", "摘要");
        }
      }
    ];

    if (canPushNow) {
      buttons.push({
        label: ui.feishuBusy ? "请等待当前操作完成" : (willWriteTable ? "保存并发往群和团队表" : "保存并发到队友群"),
        cls: "btn-primary",
        disabled: !!ui.feishuBusy,
        keepOpen: true,
        onClick: function () {
          if (ui.feishuBusy) return;
          var v = persistFinishInputs();
          if (!v.memberName) {
            var errEl = $("modal-error");
            errEl.textContent = "请填写群里显示的名字";
            errEl.hidden = false;
            if ($("fd-member")) $("fd-member").focus();
            return;
          }
          closeModal();
          sendTeamPush(false, v);
        }
      });
    } else {
      buttons.push({
        label: "保存并设置发群",
        cls: "btn-primary",
        onClick: function () {
          persistFinishInputs();
          ui.fsSettingsOpen = true;
          ui.fsSettingsTab = (fs.available || hasAndroidNative()) ? "team" : "cloud";
          switchView("feishu");
        }
      });
    }

    openModal(dateShort + " 学习小结", bodyHtml, buttons);
    var fdSuggestBtn = $("btn-fd-suggest-member");
    var fdMemberInp = $("fd-member");
    if (fdMemberInp) {
      fdMemberInp.addEventListener("input", function () { fdMemberFromSuggestion = false; });
    }
    if (fdSuggestBtn && fdMemberInp) {
      fdSuggestBtn.addEventListener("click", function () {
        fdMemberInp.value = fdMemberSuggest;
        fdMemberFromSuggestion = true;
        fdSuggestBtn.parentNode && (fdSuggestBtn.parentNode.hidden = true);
        fdMemberInp.focus();
      });
    }
  }

  function esc(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function $(id) { return document.getElementById(id); }

  function formatHms(totalSec) {
    var sec = Math.max(0, Math.floor(totalSec));
    var h = Math.floor(sec / 3600);
    var m = Math.floor((sec % 3600) / 60);
    var s = sec % 60;
    return [h, m, s].map(function (n) { return n < 10 ? "0" + n : String(n); }).join(":");
  }

  function formatShortTime(iso) {
    if (!iso) return "暂无记录";
    return String(iso).slice(0, 19).replace("T", " ");
  }

  function getTrackMeta(trackId) {
    for (var i = 0; i < DATA.tracks.length; i++) {
      if (DATA.tracks[i].id === trackId) return DATA.tracks[i];
    }
    return { id: trackId || "unknown", name: "未识别学习方向", short: "待核对", color: "var(--danger)" };
  }

  function getCapMeta(statusId) {
    for (var i = 0; i < DATA.capabilityStates.length; i++) {
      if (DATA.capabilityStates[i].id === statusId) return DATA.capabilityStates[i];
    }
    return DATA.capabilityStates[0];
  }

  function nextCapState(currentId) {
    var order = ["todo", "tool_only", "prompted", "independent"];
    var idx = order.indexOf(currentId);
    return order[(idx + 1) % order.length];
  }

  function getTimerElapsedSeconds(timer) {
    var elapsed = timer.accumulatedSec || 0;
    if (timer.running && timer.startedAt) {
      elapsed += Math.max(0, Math.floor((Date.now() - timer.startedAt) / 1000));
    }
    if (timer.mode === "countdown" && timer.targetSeconds > 0) {
      return Math.min(timer.targetSeconds, elapsed);
    }
    return elapsed;
  }

  function getTimerCurrentSeconds(timer) {
    var elapsed = getTimerElapsedSeconds(timer);
    if (timer.mode === "countdown" && timer.targetSeconds > 0) {
      return Math.max(0, timer.targetSeconds - elapsed);
    }
    return elapsed;
  }

  function copyTextWithFeedback(text, okMsg, labelName, toastOpts) {
    var successText = okMsg || ((labelName || "内容") + "已复制");
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text)
        .then(function () { showToast(successText, toastOpts || { tone: "ok" }); })
        .catch(function () { fallbackCopyText(text, successText, toastOpts); });
      return;
    }
    fallbackCopyText(text, successText, toastOpts);
  }

  function fallbackCopyText(text, okMsg, toastOpts) {
    try {
      var ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      var copied = document.execCommand("copy");
      document.body.removeChild(ta);
      if (copied) showToast(okMsg || "内容已复制", toastOpts || { tone: "ok" });
      else showToast("复制失败，请选中文字手动复制", Object.assign({ tone: "warn", persist: true }, toastOpts || {}));
    } catch (e) {
      showToast("复制失败，请选中文字手动复制", Object.assign({ tone: "warn", persist: true }, toastOpts || {}));
    }
  }

  var deskNoticeTimer = null;
  var inlineResultTimers = Object.create(null);

  function clearDeskNotice() {
    if (deskNoticeTimer) { clearTimeout(deskNoticeTimer); deskNoticeTimer = null; }
    var notice = $("desk-notice");
    if (notice) {
      notice.hidden = true;
      notice.textContent = "";
      notice.className = "desk-notice";
    }
  }

  function announceStatus(msg) {
    var container = $("toast-container");
    if (!container) return;
    container.replaceChildren();
    var el = document.createElement("div");
    el.className = "toast";
    el.textContent = msg;
    container.appendChild(el);
    return el;
  }

  function showToast(msg, opts) {
    var options = (opts && typeof opts === "object") ? opts : {};
    var tone = options.tone || "info";
    var persist = !!options.persist || tone === "danger";

    // Mobile retains bottom-bar toast behavior untouched.
    if (phoneScreen.matches) {
      var container = $("toast-container");
      if (!container) return;
      var last = container.lastElementChild;
      if (last && last.textContent === msg) last.remove();
      while (container.childElementCount >= 2) container.firstElementChild.remove();
      var el = document.createElement("div");
      el.className = "toast";
      el.textContent = msg;
      container.appendChild(el);
      setTimeout(function () {
        el.classList.add("is-leaving");
        setTimeout(function () { el.remove(); }, 160);
      }, msg.length > 32 ? 5000 : 3000);
      return;
    }

    // Desktop: single screen-reader announcement via visually-hidden #toast-container; zero floating occlusion.
    announceStatus(msg);

    // If modal is open, show non-error feedback inside modal body instead of behind/over it.
    if ($("modal-root") && !$("modal-root").hidden) {
      var modalSlot = $("modal-inline-status");
      if (modalSlot) {
        modalSlot.textContent = msg;
        modalSlot.className = "action-result tone-" + tone;
        return;
      }
      if (tone === "danger" && $("modal-error")) {
        $("modal-error").textContent = msg;
        $("modal-error").hidden = false;
        return;
      }
    }

    // Prefer nearby reserved .action-result slot when provided and visible.
    if (options.target) {
      var slot = typeof options.target === "string"
        ? (document.getElementById(options.target) || document.querySelector(options.target))
        : options.target;
      if (slot && slot.isConnected) {
        var slotKey = slot.id || "slot";
        if (inlineResultTimers[slotKey]) { clearTimeout(inlineResultTimers[slotKey]); delete inlineResultTimers[slotKey]; }
        slot.textContent = msg;
        slot.className = "action-result tone-" + tone + " is-visible";
        if (!persist) {
          inlineResultTimers[slotKey] = setTimeout(function () {
            if (slot.textContent === msg) {
              slot.textContent = "";
              slot.className = "action-result";
            }
          }, msg.length > 28 ? 4500 : 3200);
        }
        return;
      }
    }

    // Cross-view / fallback notice in normal document flow above #view-root (never overlays inputs/buttons).
    var notice = $("desk-notice");
    if (!notice) return;
    if (deskNoticeTimer) { clearTimeout(deskNoticeTimer); deskNoticeTimer = null; }
    notice.className = "desk-notice tone-" + tone;
    notice.textContent = msg;
    notice.hidden = false;
    if (!persist) {
      deskNoticeTimer = setTimeout(function () {
        if (notice.textContent === msg) clearDeskNotice();
      }, msg.length > 28 ? 4500 : 3200);
    }
  }

  /* ---------- Modal Helper ---------- */

  var modalTrigger = null;

  function containTab(event, panel) {
    if (event.key !== "Tab") return;
    var items = Array.from(panel.querySelectorAll("button:enabled, input:enabled, select:enabled, textarea:enabled, a[href]"))
      .filter(function (el) { return el.getClientRects().length > 0; });
    var first = items[0], last = items[items.length - 1];
    if (!first) return;
    var current = document.activeElement;
    if (!panel.contains(current) || current === (event.shiftKey ? first : last)) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    }
  }

  // Use stable UI keys only. Never capture form values or connection settings.
  function focusKey(el) {
    if (el.id) return "#" + CSS.escape(el.id);
    var key = el.getAttributeNames().find(function (name) {
      return /^data-(task-cycle|focus-task|heatmap-date|d1-id|preset-label|sched-filter|expand-exam|exam-done|exam-flag|exam-sg|qsg-id|rubric-cycle|mk-filter|mk-toggle|v2-done|gpa-level|mw-id|fs-kind|fs-cfg-tab|topic-unlock|topic-relock)$/.test(name);
    });
    return key ? "[" + key + '="' + CSS.escape(el.getAttribute(key)) + '"]' : "";
  }

  var modalGeneration = 0;
  var modalViewportCleanup = null;

  function detachGlobalModalViewportFit() {
    if (typeof modalViewportCleanup === "function") {
      var fn = modalViewportCleanup;
      modalViewportCleanup = null;
      try { fn(); } catch (e) {}
    }
    var panel = $("modal-root") && $("modal-root").querySelector(".modal-panel");
    if (panel) panel.style.maxHeight = "";
  }

  // F12: Global visualViewport fit for ALL modals (initial calc + resize + scroll + active input visibility)
  function attachGlobalModalViewportFit() {
    detachGlobalModalViewportFit();
    var panel = $("modal-root") && $("modal-root").querySelector(".modal-panel");
    if (!panel) return;
    if (!global.visualViewport) return;
    var applyFit = function () {
      var pEl = $("modal-root") && $("modal-root").querySelector(".modal-panel");
      if (!pEl || $("modal-root").hidden) return;
      var vv = global.visualViewport;
      var vh = vv && typeof vv.height === "number" ? vv.height : 0;
      var topOff = vv && typeof vv.offsetTop === "number" ? Math.max(0, vv.offsetTop) : 0;
      if (vh > 0 && vh < global.innerHeight + 4) {
        pEl.style.maxHeight = Math.max(240, Math.floor(vh - Math.min(topOff, 24) - 24)) + "px";
      } else {
        pEl.style.maxHeight = "";
      }
      var act = document.activeElement;
      if (act && pEl.contains(act) && act.matches("input, textarea, select")) {
        try { act.scrollIntoView({ block: "nearest" }); } catch (e) {}
      }
    };
    applyFit();
    global.visualViewport.addEventListener("resize", applyFit);
    global.visualViewport.addEventListener("scroll", applyFit);
    modalViewportCleanup = function () {
      if (global.visualViewport) {
        global.visualViewport.removeEventListener("resize", applyFit);
        global.visualViewport.removeEventListener("scroll", applyFit);
      }
    };
  }

  function openModal(title, bodyHtml, footerButtons) {
    modalGeneration++;
    var myGen = modalGeneration;
    $("toast-container").replaceChildren();
    $("modal-error").hidden = true;
    modalTrigger = document.activeElement;
    $("modal-title").textContent = title;
    $("modal-body").innerHTML = bodyHtml;
    var footer = $("modal-footer");
    footer.innerHTML = "";
    var defaultFocusBtn = null;
    footerButtons.forEach(function (cfg) {
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn " + (cfg.cls || "btn-secondary");
      btn.textContent = cfg.label;
      if (cfg.disabled) btn.disabled = true;
      btn.addEventListener("click", function () {
        if (cfg.onClick) cfg.onClick(btn);
        // F10 #2: Only close if this modal generation is still active (never clobber a follow-up modal opened by onClick!)
        if (!cfg.keepOpen && modalGeneration === myGen) closeModal(myGen);
      });
      footer.appendChild(btn);
      if (cfg.defaultFocus && !btn.disabled) defaultFocusBtn = btn;
    });
    $("modal-root").hidden = false;
    document.querySelector(".app-shell").inert = true;
    document.body.classList.add("modal-open");
    attachGlobalModalViewportFit();
    var firstSafe = Array.from(footer.children).find(function (b) { return !b.disabled && !b.classList.contains("btn-danger"); });
    (defaultFocusBtn || firstSafe || $("modal-root").querySelector(".icon-btn")).focus();
    return myGen;
  }

  function closeModal(expectedGen) {
    if (typeof expectedGen === "number" && expectedGen !== modalGeneration) return;
    modalGeneration++;
    detachGlobalModalViewportFit();
    if (typeof cloudRuntime.modalDisposeHook === "function") {
      var hook = cloudRuntime.modalDisposeHook;
      cloudRuntime.modalDisposeHook = null;
      try { hook(); } catch (e) {}
    }
    if (typeof growthRuntime.modalDisposeHook === "function") {
      var gHook = growthRuntime.modalDisposeHook;
      growthRuntime.modalDisposeHook = null;
      try { gHook(); } catch (e) {}
    }
    if (typeof profileRuntime.modalDisposeHook === "function") {
      var pHook = profileRuntime.modalDisposeHook;
      profileRuntime.modalDisposeHook = null;
      try { pHook(); } catch (e) {}
    }
    var panel = $("modal-root") && $("modal-root").querySelector(".modal-panel");
    if (panel) panel.removeAttribute("data-dialog-kind");
    $("modal-root").hidden = true;
    document.body.classList.remove("modal-open");
    document.querySelector(".app-shell").inert = false;
    if (modalTrigger) {
      var key = focusKey(modalTrigger);
      var target = modalTrigger.isConnected ? modalTrigger : (key && document.querySelector(key));
      if (!target && modalTrigger.hasAttribute("data-topic-unlock")) {
        target = document.querySelector(".exam-editor [data-topic-relock]");
      }
      if (target) target.focus({ preventScroll: true });
      modalTrigger = null;
    }
  }

  function openIronLawModal(taskId, taskTitle) {
    var html =
      '<p style="margin:0 0 10px;">选“<strong>独立完成</strong>”前，请逐项确认以下 3 项：</p>' +
      '<div class="check-list">' +
      DATA.stm32IronLaw.map(function (item, i) {
        var disp = ironLawDisplay(item, i);
        return (
          '<label class="check-item" style="cursor:pointer;">' +
            '<input type="checkbox" class="iron-check" data-idx="' + i + '">' +
            '<div class="check-body">' +
              '<div class="check-title">' + esc(disp.step + " " + disp.title) + '</div>' +
              '<div class="check-desc">' + esc(disp.desc) + '</div>' +
            '</div>' +
          '</label>'
        );
      }).join("") +
      '</div>' +
      '<p class="muted" style="font-size:12.5px;margin:10px 0 0;">任务：' + esc(taskTitle) + '</p>';

    openModal("这项 STM32 练习能独立完成吗？", html, [
      { label: "先记为“有提示才完成”", cls: "btn-secondary", onClick: function () {
        registerGrowthIntent("task", null, { eligible: true });
        store.mutate(function (st) {
          st.tasks[taskId].status = "prompted";
          st.tasks[taskId].updatedAt = new Date().toISOString();
        });
        showToast("已记为“有提示才完成”，独立复现后再更新", { tone: "info" });
      }},
      { label: "确认独立完成", cls: "btn-primary", keepOpen: true, onClick: function () {
        var boxes = $("modal-body").querySelectorAll(".iron-check");
        var missing = 0;
        for (var i = 0; i < boxes.length; i++) {
          if (!boxes[i].checked) missing++;
        }
        if (missing > 0) {
          $("modal-error").textContent = "还有 " + missing + " 项没确认";
          $("modal-error").hidden = false;
          var firstUnchecked = $("modal-body").querySelector(".iron-check:not(:checked)");
          if (firstUnchecked) firstUnchecked.focus();
          return;
        }
        registerGrowthIntent("task", null, { eligible: true });
        store.mutate(function (st) {
          st.tasks[taskId].status = "independent";
          st.tasks[taskId].ironLawChecked = true;
          st.tasks[taskId].updatedAt = new Date().toISOString();
        });
        closeModal();
        showToast("已确认并标为“独立完成”", { tone: "ok" });
      }}
    ]);
  }

  /* ---------- Desktop Sidebar Tool Placement (moves original nodes, zero duplicated IDs) ---------- */

  function setDeskMoreTools(open) {
    ui.deskMoreToolsOpen = !!open && !phoneScreen.matches;
    var panel = $("desk-more-tools");
    var btn = $("btn-more-tools");
    if (panel) panel.hidden = !ui.deskMoreToolsOpen;
    if (btn) btn.setAttribute("aria-expanded", String(ui.deskMoreToolsOpen));
    if (ui.deskMoreToolsOpen && panel) {
      panel.scrollIntoView({ block: "nearest" });
      var firstItem = panel.querySelector("button:enabled");
      if (firstItem) firstItem.focus({ preventScroll: true });
    }
  }

  function syncDesktopSidebarTools() {
    var actions = $("sidebar-actions");
    var primarySlot = $("desk-more-tools-primary");
    var dangerSlot = $("desk-more-tools-danger");
    var shortcutsBtn = $("btn-shortcuts");
    var resetBtn = $("btn-reset");
    var shutdownBtn = $("btn-shutdown-app");
    if (!actions || !primarySlot || !dangerSlot || !shortcutsBtn || !resetBtn) return;

    if (phoneScreen.matches) {
      ui.deskMoreToolsOpen = false;
      if ($("desk-more-tools")) $("desk-more-tools").hidden = true;
      if ($("btn-more-tools")) $("btn-more-tools").setAttribute("aria-expanded", "false");
      if (shortcutsBtn.parentNode !== actions) {
        actions.insertBefore(shortcutsBtn, shutdownBtn || null);
      }
      if (resetBtn.parentNode !== actions) {
        actions.insertBefore(resetBtn, shutdownBtn || null);
      }
      resetBtn.classList.remove("btn-danger");
      resetBtn.classList.add("btn-ghost");
    } else {
      if (shortcutsBtn.parentNode !== primarySlot) {
        primarySlot.appendChild(shortcutsBtn);
      }
      if (resetBtn.parentNode !== dangerSlot) {
        dangerSlot.appendChild(resetBtn);
      }
      resetBtn.classList.remove("btn-ghost");
      resetBtn.classList.add("btn-danger");
    }
  }

  /* ---------- Lightweight Storage Status Updater (preserves focus & drafts!) ---------- */

  function renderStorageStatus() {
    var stEl = $("storage-status");
    var mobPill = $("mobile-storage-pill");
    var shutdownBtn = $("btn-shutdown-app");
    var hostDisk = !!(appState.probe && appState.probe.host && appState.probe.host.diskAvailable);
    if (shutdownBtn) {
      shutdownBtn.hidden = !hostDisk;
    }
    if (!stEl) return;

    var isOfflineNow = !!(global.navigator && global.navigator.onLine === false);
    var offlinePrefix = isOfflineNow ? "当前离线 · " : "";

    if (!store) {
      var hostKind = (appState.probe && appState.probe.host && appState.probe.host.kind) || "idb";
      var hostUnavail = !!(appState.probe && appState.probe.host && appState.probe.host.storageUnavailable);
      if (hostUnavail) {
        stEl.className = "storage-status mode-error";
        stEl.innerHTML = '<span class="status-dot"></span><span class="status-text">' + esc(offlinePrefix) + '没有保存（此环境无法存储）</span>';
        if (mobPill) mobPill.textContent = isOfflineNow ? "离线·未保存" : "没有保存";
      } else if (hostDisk) {
        stEl.className = "storage-status mode-disk";
        stEl.innerHTML = '<span class="status-dot"></span><span class="status-text">' + esc(offlinePrefix) + '已存到电脑（本机服务就绪）</span>';
        if (mobPill) mobPill.textContent = isOfflineNow ? "离线·已存电脑" : "已存到电脑";
      } else {
        var appLbl = hasAndroidNative() ? "仅此应用" : (hostKind === "localStorage" ? "仅此浏览器（换文件前请备份）" : "仅此浏览器");
        stEl.className = "storage-status mode-local";
        stEl.innerHTML = '<span class="status-dot"></span><span class="status-text">' + esc(offlinePrefix + appLbl) + '</span>';
        if (mobPill) mobPill.textContent = (isOfflineNow ? "离线·" : "") + (hasAndroidNative() ? "仅此应用" : "仅此浏览器");
      }
      return;
    }

    if (!store.isLegacy) {
      if (store.saveError) {
        stEl.className = "storage-status mode-error";
        stEl.innerHTML =
          '<span class="status-dot"></span>' +
          '<span class="status-text" style="flex:1;" title="' + esc(store.saveError) + '">' + esc(offlinePrefix + (store.lastConflict ? "发现新版本冲突" : "未保存成功")) +
          ' · <button id="btn-retry-disk" type="button" class="btn btn-ghost btn-xs" style="padding:1px 6px;display:inline;color:var(--danger-text);">' + (store.lastConflict ? "处理冲突" : "重试保存") + '</button></span>';
        if (mobPill) mobPill.textContent = isOfflineNow ? "离线·保存失败" : "保存失败";
      } else if (store.syncMode === "disk") {
        stEl.className = "storage-status mode-disk";
        stEl.innerHTML =
          '<span class="status-dot"></span>' +
          '<span class="status-text" title="独立保存在本机计划库，互不干扰">' + esc(offlinePrefix) + (store.dirty ? "正在保存到电脑…" : (store.sizeWarning ? "已存到电脑（接近上限请备份）" : "已存到电脑")) + '</span>';
        if (mobPill) mobPill.textContent = (isOfflineNow ? "离线·" : "") + (store.dirty ? "保存中…" : "已存到电脑");
      } else if (store.syncMode === "memory") {
        stEl.className = "storage-status mode-error";
        stEl.innerHTML = '<span class="status-dot"></span><span class="status-text">' + esc(offlinePrefix) + '没有保存（此环境无法存储）</span>';
        if (mobPill) mobPill.textContent = isOfflineNow ? "离线·未保存" : "没有保存";
      } else {
        var isApp2 = hasAndroidNative();
        var fileNote = (store.repo && store.repo.isFileFallback) ? "（换文件前请导出备份）" : "（换设备请备份）";
        stEl.className = "storage-status mode-local";
        stEl.innerHTML =
          '<span class="status-dot"></span>' +
          '<span class="status-text" title="独立保存在当前设备">' + esc(offlinePrefix) + (isApp2 ? "仅此应用" : "仅此浏览器") + fileNote + '</span>';
        if (mobPill) mobPill.textContent = (isOfflineNow ? "离线·" : "") + (isApp2 ? "仅此应用" : "仅此浏览器");
      }
      return;
    }

    if (!store.localSaveOk && store.syncMode !== "disk") {
      stEl.className = "storage-status mode-error";
      stEl.innerHTML =
        '<span class="status-dot"></span>' +
        '<span class="status-text" style="flex:1;" title="请立即导出备份以免关闭页面后丢失">' + esc(offlinePrefix) + '浏览器没能保存，请先导出备份</span>';
      if (mobPill) mobPill.textContent = isOfflineNow ? "离线·保存失败" : "保存失败";
    } else if (store.syncMode === "error") {
      stEl.className = "storage-status mode-error";
      stEl.innerHTML =
        '<span class="status-dot"></span>' +
        '<span class="status-text" style="flex:1;" title="' + esc(store.saveError || "请检查本地服务，先导出备份") + '">' + esc(offlinePrefix) + '未保存到电脑 · <button id="btn-retry-disk" type="button" class="btn btn-ghost btn-xs" style="padding:1px 6px;display:inline;color:var(--danger-text);">重试保存</button></span>';
      if (mobPill) mobPill.textContent = isOfflineNow ? "离线·保存失败" : "保存失败";
    } else if (store.syncMode === "disk") {
      stEl.className = "storage-status mode-disk";
      stEl.innerHTML =
        '<span class="status-dot"></span>' +
        '<span class="status-text" title="本机文件：data/state.json（仅本机保存，与飞书同步无关）">' + esc(offlinePrefix) + (store.dirty ? "正在保存到电脑…" : "已保存到电脑") + '</span>';
      if (mobPill) mobPill.textContent = (isOfflineNow ? "离线·" : "") + (store.dirty ? "保存中…" : "已保存");
    } else {
      var isApp = hasAndroidNative();
      stEl.className = "storage-status mode-local";
      stEl.innerHTML =
        '<span class="status-dot"></span>' +
        '<span class="status-text" title="换设备前请导出备份">' + esc(offlinePrefix) + (isApp ? "仅此应用（换设备请备份）" : "保存在此浏览器（换设备请备份）") + '</span>';
      if (mobPill) mobPill.textContent = (isOfflineNow ? "离线·" : "") + (isApp ? "仅此应用" : "仅此浏览器");
    }
  }

  /* ---------- Unified Navigation Sync (Desktop + Phone + Brand) ---------- */

  function syncNavigation(ctx, summaryText) {
    var titleEl = $("active-plan-title");
    var subEl = $("active-plan-summary");
    var sealEl = $("brand-seal");
    var widePrefix = $("mobile-wide-prefix");
    var hasPlan = !!(ctx && ctx.plan && ctx.store);
    var routeB = !!(hasPlan && ctx.plan.capabilities.isRouteB);
    var legacy = !!(hasPlan && ctx.id === "legacy" && ctx.plan.capabilities.isLegacy);
    var visible = hasPlan ? (ctx.plan.visibleViews || ["today", "schedule", "feishu"]) : [];
    var activeView = hasPlan ? ctx.store.state.activeView : "";
    if (hasPlan && visible.indexOf(activeView) === -1) {
      activeView = "today";
      ctx.store.state.activeView = "today";
    }

    if (titleEl) {
      titleEl.textContent = hasPlan ? ctx.plan.title : "学习工作台";
    }
    if (subEl) {
      subEl.textContent = summaryText || (hasPlan ? ("共 " + ctx.plan.days + " 天") : "粘贴清单，几步开始学习");
    }
    if (sealEl) {
      sealEl.hidden = !legacy;
    }
    if (widePrefix) {
      widePrefix.hidden = !legacy;
    }

    var navDefs = routeB ? {
      today:    { label: "今日学习", hint: "选任务、记时长", title: "记时长和做任务" },
      schedule: { label: "50 天计划", hint: "看每日记录和周目标", title: "查每周目标" },
      exams:    { label: "真题与错题", hint: "练真题、查错题", title: "录成绩和改错题" },
      v2:       { label: "V2.0 电路板", hint: "查看预研条件", title: "查能否预研" },
      roadmap:  { label: "全年赛程与学业", hint: "按课业排时间", title: "按课业调时间" },
      feishu:   { label: legacy ? "飞书同步" : "分享进度", hint: "发进度给队友", title: legacy ? "同步个人记录或发群" : "复制或发进度给队友" }
    } : {
      today:    { label: "今日学习", hint: "选任务、记时长", title: "记时长和做任务" },
      schedule: { label: "学习计划", hint: "看阶段和每日记录", title: "查阶段安排和每日记录" },
      exams:    { label: (hasPlan && ctx.plan.eventsTabLabel) || "复习与节点", hint: "记成绩、节点或错题", title: "看考试、节点或错题" },
      v2:       { label: "V2.0 电路板", hint: "", title: "" },
      roadmap:  { label: "全年赛程与学业", hint: "", title: "" },
      feishu:   { label: "分享进度", hint: "复制摘要或发群", title: "整理摘要或发群" }
    };

    var navItems = document.querySelectorAll(".nav-item");
    for (var i = 0; i < navItems.length; i++) {
      var btn = navItems[i];
      var vid = btn.getAttribute("data-view");
      var isVis = !appState.overlayMode && visible.indexOf(vid) !== -1;
      btn.hidden = !isVis;
      btn.tabIndex = isVis ? 0 : -1;
      var def = navDefs[vid] || { label: vid, hint: "", title: "" };
      var lbl = btn.querySelector(".nav-label");
      var hint = btn.querySelector(".nav-hint");
      if (lbl) lbl.textContent = def.label;
      if (hint) hint.textContent = def.hint;
      btn.title = def.title;
      var active = isVis && vid === activeView;
      btn.classList.toggle("active", active);
      if (active) {
        btn.setAttribute("aria-current", "page");
        var mobTitle = $("mobile-view-title");
        if (mobTitle) mobTitle.textContent = getViewDisplayMeta(vid).phoneTitle;
      } else {
        btn.removeAttribute("aria-current");
      }
    }

    if (appState.overlayMode) {
      var overlayTitles = {
        onboarding: "开始新计划",
        preview: "预览计划安排",
        picker: "我的计划",
        preview_builtin: "寒假示范预览",
        legacy_recovery: "存档恢复",
        legacy_origin: "确认原计划"
      };
      if ($("mobile-view-title")) $("mobile-view-title").textContent = overlayTitles[appState.overlayMode] || "学习工作台";
    }

    // Update mobile bottom navigation dynamically (4 or 5 tabs; hidden items take 0 columns)
    var mobNav = $("mobile-nav");
    if (mobNav) {
      var showExamsMob = !appState.overlayMode && visible.indexOf("exams") !== -1;
      var showNavTabs = !appState.overlayMode && hasPlan;
      var mobBtns = mobNav.querySelectorAll("button[data-mobile]");
      var visibleCount = 0;
      mobBtns.forEach(function (b) {
        var key = b.getAttribute("data-mobile");
        var show = false;
        if (key === "more") show = true;
        else if (showNavTabs && key === "exams") show = showExamsMob;
        else if (showNavTabs) show = (visible.indexOf(key) !== -1);
        b.hidden = !show;
        if (show) visibleCount++;
        var span = b.querySelector(".mobile-nav-label");
        if (span) {
          if (key === "exams") span.textContent = routeB ? "考场" : ((hasPlan && ctx.plan.eventsMobileLabel) || "复习");
          else if (key === "feishu") span.textContent = legacy ? "飞书" : "分享";
        }
      });
      mobNav.style.setProperty("--mobile-tabs", String(Math.max(1, visibleCount)));
    }

    // Hide/clear plan-dependent sidebar cards when in overlay or generic mode
    var tracksSec = $("sidebar-tracks-section");
    var countdownEl = $("sidebar-countdown");
    var fuseEl = $("sidebar-fuse-card");
    var phoneProg = $("phone-progress");
    var exportBtn = $("btn-export");
    var resetBtn = $("btn-reset");
    if (!hasPlan || appState.overlayMode) {
      if (tracksSec) tracksSec.hidden = true;
      if (countdownEl) { countdownEl.hidden = true; countdownEl.innerHTML = ""; }
      if (fuseEl) { fuseEl.hidden = true; fuseEl.innerHTML = ""; }
      if (phoneProg) { phoneProg.hidden = true; phoneProg.innerHTML = ""; }
      if ($("sidebar-focus-pill")) $("sidebar-focus-pill").hidden = true;
      if (exportBtn) exportBtn.disabled = !hasPlan;
      if (resetBtn) resetBtn.disabled = !hasPlan;
    } else {
      if (tracksSec) tracksSec.hidden = false;
      if (countdownEl) countdownEl.hidden = false;
      if (phoneProg) phoneProg.hidden = false;
      if (fuseEl) {
        fuseEl.hidden = !routeB;
        if (!routeB) fuseEl.innerHTML = "";
      }
      if (exportBtn) exportBtn.disabled = false;
      if (resetBtn) resetBtn.disabled = false;
    }
  }

  /* ---------- Sidebar Rendering ---------- */

  function renderSidebar(state, m) {
    var ctx = appState.ctx;
    updateDocumentTitle(state ? state.activeView : "");
    syncDesktopSidebarTools();

    if (appState.overlayMode || !ctx || !ctx.plan || !ctx.store) {
      syncNavigation(ctx, appState.overlayMode ? "选择或创建学习计划" : "正在读取计划…");
      patchGrowthStrip();
      renderStorageStatus();
      return;
    }

    if (ctx.plan.mode === "generic") {
      renderGenericSidebar(ctx, m);
      patchGrowthStrip();
      return;
    }

    syncNavigation(ctx, "寒假 50 天 · 目标 140 小时");

    var dayLabel = m.dayNumber < 1
      ? ("距开始 " + (1 - m.dayNumber) + " 天")
      : (m.dayNumber <= 50 ? ("第 " + m.dayNumber + " 天，共 50 天") : "寒假计划已结束");
    var lqLabel = m.daysToLanqiao > 0
      ? ("还有 " + m.daysToLanqiao + " 天")
      : (m.daysToLanqiao === 0 ? "今天比赛" : "比赛日已过");
    var sideStage = displayPhaseText(m);
    var dateCtxNote = state.selectedDate && state.selectedDate !== S.todayIso()
      ? ("按 " + formatZhDate(m.effDate) + " 计算")
      : sideStage;

    $("sidebar-countdown").innerHTML =
      '<div class="countdown-row"><span class="countdown-label">距 4 月 11 日省赛</span><span class="countdown-val accent">' + esc(lqLabel) + '</span></div>' +
      '<div class="countdown-row"><span class="countdown-label">' + esc(dayLabel) + '</span><span class="countdown-val" title="' + esc(sideStage) + '">' + esc(dateCtxNote) + '</span></div>';

    var focusPill = $("sidebar-focus-pill");
    if (focusPill) {
      var tm = state.timer;
      if (tm && (tm.running || tm.taskTitle || ui.deskTimerFinished)) {
        focusPill.hidden = false;
        focusPill.className = "sidebar-focus-pill" + (tm.running ? " is-running" : (ui.deskTimerFinished ? " is-finished" : ""));
        var pillTask = tm.taskTitle || (trackDisplay(tm.track).short + " · " + presetDisplay(tm.presetLabel));
        var pillState = ui.deskTimerFinished ? "计时结束 · 去记录" : ((tm.running ? "计时中 " : "已暂停 ") + formatHms(getTimerCurrentSeconds(tm)));
        focusPill.title = pillTask + " · 点击返回计时器";
        focusPill.setAttribute("aria-label", pillState + "：" + pillTask + "，点击返回计时器");
        focusPill.innerHTML =
          '<span class="focus-dot" aria-hidden="true"></span>' +
          '<span class="focus-pill-title">' + esc(pillTask) + '</span>' +
          '<span id="sidebar-focus-time" class="focus-pill-time mono">' + esc(pillState) + '</span>';
      } else {
        focusPill.hidden = true;
      }
    }
    patchGrowthStrip();

    var navItems = document.querySelectorAll(".nav-item");
    for (var i = 0; i < navItems.length; i++) {
      var active = navItems[i].getAttribute("data-view") === state.activeView;
      navItems[i].classList.toggle("active", active);
      if (active) {
        navItems[i].setAttribute("aria-current", "page");
        $("mobile-view-title").textContent = phoneScreen.matches ? phonePages[state.activeView].title : (DESKTOP_PAGE_TITLES[state.activeView] || navItems[i].querySelector(".nav-label").textContent);
      } else {
        navItems[i].removeAttribute("aria-current");
      }
    }

    if (!isLegacyMode() && $("nav-meta-feishu")) {
      $("nav-meta-feishu").textContent = "仅复制/发群";
      $("nav-meta-feishu").title = "示范副本独立保存，不连接个人 6 表";
    }

    $("nav-meta-today").textContent = (m.dayNumber >= 1 && m.dayNumber <= 50) ? ("第 " + m.dayNumber + " 天") : (m.phaseInfo.status === "before" ? "未开始" : "已结束");
    $("nav-meta-schedule").textContent = m.committedLogged + "/" + m.committedTarget + " h";
    $("nav-meta-exams").textContent = "已考 " + m.examsDone + "/" + m.examsTotal;
    $("nav-meta-exams").title = "已勾完成 " + m.examsDone + " / " + m.examsTotal + " 场（已考不代表通过）";
    $("nav-meta-v2").textContent = m.fuse.v2Cancelled
      ? "已取消"
      : (m.fuse.v2Unlocked
          ? ("已用 " + m.v2RawLogged + " h")
          : (m.fuse.status === "incomplete" ? "补用时" : "待模考"));

    var gpaRaw = DATA.gpaLevels.filter(function (g) { return g.id === state.gpaLevel; })[0] || DATA.gpaLevels[0];
    var gpaDisp = gpaDisplay(gpaRaw);
    $("nav-meta-roadmap").textContent = gpaDisp.navMeta;
    $("nav-meta-roadmap").title = "个人建议：" + gpaDisp.cap + "（保留无法改期的正赛）";

    var fsMeta = $("nav-meta-feishu");
    if (fsMeta) {
      var conflictCnt = (state.feishuSync && state.feishuSync.conflicts) ? state.feishuSync.conflicts.length : 0;
      var cfg = ui.feishu.config || {};
      var tablesReady = cfg.tablesReadyCount || 0;
      var tablesTotal = cfg.tablesTotalCount || 6;
      if (conflictCnt > 0) {
        fsMeta.textContent = "待核对 " + conflictCnt + " 项";
        fsMeta.title = "有 " + conflictCnt + " 条记录两端都改过，请逐条选择";
      } else if (!ui.feishu.loaded) {
        fsMeta.textContent = "检查中";
        fsMeta.title = "正在检查飞书连接状态";
      } else if (!ui.feishu.available) {
        var anSt = readAndroidNativeStatus();
        if (anSt) {
          fsMeta.textContent = anSt.webhookReady ? "可发群" : "未设置群";
          fsMeta.title = anSt.webhookReady ? "安卓群机器人已设置（个人同步需在电脑端）" : "尚未设置队友群机器人";
        } else if (hasCloudRelay()) {
          fsMeta.textContent = "已设中转";
          fsMeta.title = "手机中转已设置，可发进度到队友群（个人同步需在电脑端）";
        } else {
          fsMeta.textContent = "仅本机";
          fsMeta.title = "当前仅保存在本机，未设置发群或电脑端个人同步";
        }
      } else if (cfg.configCorrupt) {
        fsMeta.textContent = "设置异常";
        fsMeta.title = "连接设置读取失败，请打开飞书同步检查";
      } else if (!(ui.feishu.auth && ui.feishu.auth.userLoggedIn)) {
        fsMeta.textContent = "未登录";
        fsMeta.title = "尚未登录飞书账号（若只发队友群可单独用群机器人）";
      } else if (!cfg.baseBound) {
        fsMeta.textContent = "未连接";
        fsMeta.title = "尚未连接个人表格（发群无须连接个人表格）";
      } else if (tablesReady < tablesTotal) {
        fsMeta.textContent = "连接不完整";
        fsMeta.title = "已识别 " + tablesReady + "/" + tablesTotal + " 张表，请检查缺失项";
      } else {
        fsMeta.textContent = "已连接";
        fsMeta.title = "已识别 " + tablesReady + "/" + tablesTotal + " 张表（完整连接不代表数据已更新）";
      }
    }

    var goalSummary = $("sidebar-goal-summary");
    if (goalSummary) {
      goalSummary.textContent = m.committedLogged + "/" + m.committedTarget + " h";
      goalSummary.title = "学习目标已计入 " + m.committedLogged + " / " + m.committedTarget + " 小时（24 小时备用时间另算）";
    }

    var html = "";
    DATA.tracks.forEach(function (tr) {
      var td = trackDisplay(tr.id);
      var target = m.targetByTrack[tr.id];
      var logged = tr.id === "v2" ? m.v2CountableLogged : m.loggedByTrack[tr.id];
      var pct = target > 0 ? Math.min(100, Math.round((logged / target) * 100)) : (logged > 0 ? 100 : 0);
      var suffix = tr.isBuffer
        ? ("已用 " + logged + "/" + target + " h")
        : (tr.id === "v2" && m.v2RawLogged !== m.v2CountableLogged
            ? ("计入 " + m.v2CountableLogged + " h，实际 " + m.v2RawLogged + " h")
            : (logged + "/" + target + " h"));
      var v2StateText = tr.id === "v2" && !m.fuse.v2Unlocked ? (m.fuse.v2Cancelled ? "（本次取消）" : "（预研未开放）") : "";
      html +=
        '<div class="mini-track-row" title="' + esc(td.desc) + '">' +
          '<div class="mini-track-head">' +
            '<span class="mini-track-name">' + esc(td.short + v2StateText) + '</span>' +
            '<span class="mini-track-val">' + esc(suffix) + '</span>' +
          '</div>' +
          '<div class="progress-bar"><div class="progress-fill" style="width:' + pct + '%;background:' + tr.color + ';"></div></div>' +
        '</div>';
    });
    $("sidebar-tracks").innerHTML = html;

    var progress = $("phone-progress");
    if (progress) {
      progress.innerHTML = '<span>学习目标 <b>' + m.committedLogged + ' / ' + m.committedTarget + ' h</b></span>' +
        '<span class="' + (m.fuse.v2Cancelled ? 'danger' : '') + '">V2.0 ' + esc(fuseLabel(m)) + '  ›</span>';
      progress.setAttribute("aria-label", progress.textContent + "，查看 50 天计划");
    }

    var fuseEl = $("sidebar-fuse-card");
    var fd = describeFuseDetail(m);
    fuseEl.className = "sidebar-fuse " + (m.fuse.status === "tripped" ? "fuse-tripped" : (m.fuse.status === "passed" ? "fuse-passed" : ""));
    var titleColor = fd.tone === "danger" ? "var(--danger-text)" : (fd.tone === "ok" ? "var(--success-text)" : "var(--warn-text)");
    fuseEl.innerHTML =
      '<div class="sidebar-fuse-row">' +
        '<span class="sidebar-fuse-title" style="color:' + titleColor + ';">模考 1 · ' + esc(fd.shortLabel) + '</span>' +
        '<button type="button" class="btn btn-ghost btn-xs sidebar-fuse-link" data-sidebar-jump-exam="ex_m1">查看</button>' +
      '</div>' +
      '<div class="sidebar-fuse-desc">' + esc(fd.sideDesc) + '</div>';

    renderStorageStatus();
  }

  /* ---------- View 1: Today & Focus Timer ---------- */

  function renderTodayView(state, m) {
    var w = m.currentWeek;
    var wd = weekDisplay(w);
    var noteObj = state.dailyNotes[m.effDate] || { win: "", blocker: "" };
    var timer = state.timer;
    var timerSec = getTimerCurrentSeconds(timer);
    var elapsedSec = getTimerElapsedSeconds(timer);

    var presets = [
      { id: "free",     label: "自由专注",       mode: "stopwatch", sec: 0,     track: timer.track },
      { id: "p50",      label: "50m 专注",       mode: "countdown", sec: 3000,  track: timer.track },
      { id: "p25",      label: "25m 番茄",       mode: "countdown", sec: 1500,  track: timer.track },
      { id: "lq_body",  label: "蓝桥 270m 主体", mode: "countdown", sec: 16200, track: "lanqiao" },
      { id: "lq_chk",   label: "蓝桥 30m 交卷",  mode: "countdown", sec: 1800,  track: "lanqiao" },
      { id: "ct_180",   label: "成图 180m 模拟", mode: "countdown", sec: 10800, track: "chengtu" }
    ];

    var d1AllDone = m.d1Done === m.d1Total;
    var showD1Body = phoneScreen.matches || ui.d1Expanded;
    var isBackfill = !!(state.selectedDate && state.selectedDate !== S.todayIso());
    var dateShort = formatZhDate(m.effDate);
    var dateCtx = formatDateCtx(m.effDate);

    var mockDay = MOCK_EXAM_DATES[m.effDate];
    var mockExamObj = mockDay ? DATA.exams.find(function (ex) { return ex.isMock && ex.targetDate === m.effDate; }) : null;
    var mockExamDisp = mockExamObj ? examDisplay(mockExamObj) : null;
    var topAlert = "";
    if (!m.phaseInfo.inPlan) {
      topAlert = '<div class="banner banner-info"><div><strong>这天不在寒假计划内（1 月 10 日–2 月 28 日），记录不会计入目标。</strong>可切换到 1 月 10 日或选择其他日期。</div></div>';
    } else if (w.isHoliday) {
      topAlert = '<div class="banner banner-warn"><div><strong>2 月 5–13 日放假，没有必做任务。</strong>自愿练习可记录，不计入 140 小时。</div></div>';
    } else if (w.isReturn) {
      topAlert = '<div class="banner banner-info"><div><strong>2 月 27–28 日准备返校，记得备份。</strong>这两天不安排学习，不计入目标。</div></div>';
    } else if (m.effDate === DATA.meta.w7RestDay) {
      topAlert = '<div class="banner banner-ok"><div><strong>2 月 24 日休息，明天有模考。</strong>今天自愿学习仍计入目标。</div></div>';
    } else if (mockDay && mockExamObj) {
      topAlert = '<div class="banner banner-danger"><div><strong>今天只做' + esc(mockExamDisp.name) + '</strong>（' + esc(mockExamDisp.limitNote) + '）：按要求限时完成并做完 6 项交卷检查，第二天复盘。</div><button class="btn btn-primary btn-sm" data-jump-exam="' + esc(mockExamObj.id) + '" type="button">去模考</button></div>';
    }

    var reviewBanner = "";
    if (m.reviewLogs.length > 0) {
      reviewBanner = '<div class="banner banner-warn"><div><strong>有 ' + m.reviewLogs.length + ' 条记录暂未计入</strong>（日期在计划外、未识别方向或时长异常）。</div><button class="btn btn-secondary btn-sm" data-jump="#review-logs-panel" type="button">查看原因</button></div>';
    }

    // Sort recent logs strictly by (accounting date desc, createdAt desc)
    var sortedLogs = state.timeLogs.slice().sort(function (a, b) {
      if ((b.date || "") !== (a.date || "")) return (b.date || "").localeCompare(a.date || "");
      return (b.createdAt || "").localeCompare(a.createdAt || "");
    }).slice(0, 10);

    var tb = m.todayBreakdown;
    var todayLabel = tb.committed + " 小时" + (tb.buffer > 0 ? (" · 备用 " + tb.buffer + " 小时") : "") + (tb.other > 0 ? (" · 未计入 " + tb.other + " 小时") : "");
    var hm = computeHeatmapData(state, m);
    var weekDays = hm.days.filter(function (d) { return d.weekId === w.id; });
    var fd = describeFuseDetail(m);

    var phone = phoneScreen.matches;
    var dateFields =
      '<label class="field-label" for="input-eff-date">记录日期</label>' +
      '<input id="input-eff-date" class="input input-sm mono" type="date" value="' + esc(m.effDate) + '" min="2026-12-26" max="2027-12-31">' +
      (state.selectedDate ? '<button id="btn-reset-date" class="btn btn-secondary btn-sm" type="button">回到今天</button>' : '') +
      '<button class="btn ' + (phone ? 'btn-secondary' : 'btn-ghost') + ' btn-sm" data-set-date="2027-01-10" type="button" title="切换到 1 月 10 日（第 1 天）">去第 1 天</button>';
    var finish =
      '<button id="btn-finish-day" class="btn ' + (phone ? 'btn-primary' : 'btn-secondary') + ' btn-sm" type="button" title="写小结，可选保存、复制或发到队友群 (E)">' + (isBackfill ? '写当日小结' : '写今日小结') + '</button>';

    var kpis =
      '<div class="grid-4 desk-stats">' +
        '<div class="kpi-tile" title="' + esc(dateCtx + "计入 " + tb.committed + " 小时。按目标进度计算，不含备用时间") + '">' +
          '<div class="kpi-label">学习目标</div>' +
          '<div class="kpi-value accent">' + m.committedLogged + ' <span style="font-size:13px;color:var(--ink-subtle);">/ ' + m.committedTarget + ' h</span></div>' +
          '<div class="kpi-foot">还差 ' + m.committedRemaining + ' 小时 · 已完成 ' + m.committedPct + '%</div>' +
        '</div>' +
        '<div class="kpi-tile" title="共 24 小时备用时间，不计入 140 小时目标">' +
          '<div class="kpi-label">剩余备用时间</div>' +
          '<div class="kpi-value ' + (m.bufferRemaining < 6 ? 'warn' : '') + '">' + m.bufferRemaining + ' <span style="font-size:13px;color:var(--ink-subtle);">/ 24 h</span></div>' +
          '<div class="kpi-foot">' + (m.bufferOver > 0 ? ('已超出 ' + m.bufferOver + ' 小时 · 另算') : ('已用 ' + m.loggedByTrack.buffer + ' 小时 · 共 24 小时另算')) + '</div>' +
        '</div>' +
        '<div class="kpi-tile" title="只有自己能独立完成才算，记录时间不会自动完成任务">' +
          '<div class="kpi-label">独立完成的任务</div>' +
          '<div class="kpi-value ok">' + m.doneTasks + ' <span style="font-size:13px;color:var(--ink-subtle);">/ ' + m.totalTasks + '</span></div>' +
          '<div class="kpi-foot">其中必做 ' + m.gateDone + '/' + m.gateTotal + '</div>' +
        '</div>' +
        '<div class="kpi-tile" title="' + esc(fd.detail) + '">' +
          '<div class="kpi-label">' + (phone ? '模考结果' : '模考 1 与预研') + '</div>' +
          '<div class="kpi-value ' + (m.fuse.status === 'tripped' ? 'danger' : (m.fuse.status === 'passed' ? 'ok' : 'warn')) + '">' +
            esc(fuseLabel(m)) +
          '</div>' +
          '<div class="kpi-foot">3 月 1 日–4 月 11 日不制板</div>' +
        '</div>' +
      '</div>';

    var v2TrackLockSuffix = m.fuse.v2Cancelled
      ? "（预研已取消）"
      : (m.fuse.status === "incomplete" ? "（先补模考用时）" : "（先完成模考 1）");

    var quick =
      '<section class="card quick-card">' +
      (phone ? '' : (
        '<div class="card-header">' +
          '<h2 class="card-title">记学习时长</h2>' +
          '<button type="button" class="btn btn-secondary btn-sm timer-jump" data-jump=".timer-card">' + (timer.running ? '计时中 ↓' : '专注计时 ↓') + '</button>' +
          '<span class="card-sub">' + esc(dateShort) + ' · ' + esc(m.accountingWeek ? weekDisplay(m.accountingWeek).shortCode : "计划外，不计入目标") + '</span>' +
        '</div>'
      )) +
      '<div class="field-row quick-fields">' +
        '<select id="quick-track" aria-label="学习内容" class="select select-sm">' +
          DATA.tracks.map(function (tr) {
            var td = trackDisplay(tr.id);
            var suffix = tr.id === "v2" && !m.fuse.v2Unlocked ? "（暂不能选）" : "";
            return '<option value="' + tr.id + '" title="' + esc(tr.id === "v2" && !m.fuse.v2Unlocked ? v2TrackLockSuffix : td.desc) + '">' + esc(td.name + suffix) + '</option>';
          }).join("") +
        '</select>' +
        '<label class="hours-input" title="两位小数，最多 24 小时"><input id="quick-hours" class="input input-sm mono" type="number" step="0.01" min="0.01" max="24" value="1" aria-label="时长（小时）"><span aria-hidden="true">h</span></label>' +
        '<input id="quick-note" class="input input-sm" type="text" aria-label="学习备注" placeholder="备注，可不填">' +
        '<button id="btn-quick-log" class="btn btn-primary btn-sm" type="button">' + (phone ? '记一笔' : '保存记录') + '</button>' +
      '</div>' +
      '<div class="field-row hour-presets">' +
        '<span class="muted" style="font-size:12.5px;" title="只填时长，点“保存记录”才生效">快速填入</span>' +
        '<button class="btn btn-secondary btn-sm" data-fill-hours="0.5" type="button" title="只填时长，点保存才生效">30 分钟</button>' +
        '<button class="btn btn-secondary btn-sm" data-fill-hours="1" type="button" title="只填时长，点保存才生效">1 小时</button>' +
        '<button class="btn btn-secondary btn-sm" data-fill-hours="2" type="button" title="只填时长，点保存才生效">2 小时</button>' +
        '<button class="btn btn-secondary btn-sm" data-fill-hours="2.5" type="button" title="只填时长，点保存才生效">2.5 小时</button>' +
        '<span id="quick-feedback" class="action-result" role="status"></span>' +
      '</div>' +
      '</section>';

    function presetRow(items) {
      return '<div class="preset-row">' + items.map(function (p) {
        var active = timer.presetLabel === p.label ? " active" : "";
        var dispLabel = presetDisplay(p.label);
        var tip = p.mode === "stopwatch" ? "从零开始计时（切换模式会清零本轮计时）" : "倒计时（切换模式会清零本轮计时）";
        return '<button type="button" class="preset-pill' + active + '" data-preset-label="' + esc(p.label) + '" data-preset-mode="' + p.mode + '" data-preset-sec="' + p.sec + '" data-preset-track="' + p.track + '" title="' + esc(tip) + '">' + esc(dispLabel) + '</button>';
      }).join("") + '</div>';
    }
    var examPreset = presets.slice(3).some(function (p) { return timer.presetLabel === p.label; });
    var canCommitTimer = elapsedSec >= 60;
    var togglePrimary = timer.running || !canCommitTimer;
    var focus =
      '<section class="card timer-card">' +
      (phone ? '' : (
        '<div class="card-header">' +
          '<h2 class="card-title">专注计时</h2>' +
          '<span class="badge badge-mono">' + esc(presetDisplay(timer.presetLabel)) + '</span>' +
          '<span id="timer-feedback" class="action-result" role="status"></span>' +
        '</div>'
      )) +
      (timer.taskTitle
        ? '<div class="timer-focus-tag">' +
            '<span class="focus-dot' + (timer.running ? ' is-running' : '') + '" aria-hidden="true"></span>' +
            '<span class="timer-focus-name">' + (timer.running ? '正在做：' : '关联任务：') + esc(timer.taskTitle) + '</span>' +
            '<button id="btn-timer-clear-task" class="btn btn-ghost btn-xs" type="button" aria-label="取消关联" title="取消关联不会清零已计时长">取消关联</button>' +
          '</div>'
        : '') +
      '<div class="timer-preset-bar">' +
        presetRow([presets[0], presets[2], presets[1]]) +
        (!phone
          ? '<details class="details-box desk-exam-presets" data-fold="desk-presets"><summary><span>' + (examPreset ? ('模考计时 · ' + esc(presetDisplay(timer.presetLabel))) : '模考计时') + '</span></summary>' + presetRow(presets.slice(3)) + '</details>'
          : '') +
      '</div>' +
      '<div id="live-timer-readout" class="timer-display' + (timer.running ? ' running' : '') + '">' + formatHms(timerSec) + '</div>' +
      '<div class="field-row timer-actions">' +
        '<select id="timer-track" aria-label="计入哪个方向" class="select select-sm">' +
          DATA.tracks.map(function (tr) {
            var td = trackDisplay(tr.id);
            var suffix = tr.id === "v2" && !m.fuse.v2Unlocked ? v2TrackLockSuffix : "";
            return '<option value="' + tr.id + '"' + (timer.track === tr.id ? ' selected' : '') + '>' + esc(td.name + suffix) + '</option>';
          }).join("") +
        '</select>' +
        '<button id="btn-timer-toggle" class="btn ' + (togglePrimary ? 'btn-primary' : 'btn-secondary') + ' btn-sm" type="button">' + esc(timerToggleLabel(timer)) + '</button>' +
        '<button id="btn-timer-commit" class="btn ' + (!timer.running && canCommitTimer ? 'btn-primary' : 'btn-secondary') + ' btn-sm" type="button" title="保存后本轮计时会清零">' + esc(timerCommitLabel(elapsedSec)) + '</button>' +
        '<button id="btn-timer-reset" class="btn btn-ghost btn-sm" type="button" title="未保存时清空不会形成记录">清空计时</button>' +
      '</div>' +
      (phone ? phoneFold("presets", examPreset ? "模考计时 · " + presetDisplay(timer.presetLabel) : "模考计时", presetRow(presets.slice(3))) : '') +
      '</section>';

    var gates =
      (showD1Body ? (
        '<div class="check-list">' +
        DATA.d1Gates.map(function (g) {
          var gd = d1Display(g);
          var checked = !!state.d1Gates[g.id];
          var aux = state.auxTaskStates[g.id] || (checked ? "independent" : "todo");
          return (
            '<label class="check-item' + (checked ? ' is-done' : '') + '" style="cursor:pointer;">' +
              '<input type="checkbox" data-d1-id="' + g.id + '"' + (checked ? ' checked' : '') + '>' +
              '<div class="check-body">' +
                '<div class="check-title">' + esc(gd.title) + (aux !== "todo" && aux !== "independent" ? (' <span class="badge badge-warn">' + esc(capDisplay(aux).label) + '</span>') : '') + '</div>' +
                '<div class="check-desc">' + esc(gd.desc) + '</div>' +
              '</div>' +
            '</label>'
          );
        }).join("") +
        '</div>'
      ) : '<div class="card-sub">' + (d1AllDone ? '设备、软件和基础知识已全部确认。' : '还差 ' + (m.d1Total - m.d1Done) + ' 项（设备、软件和基础知识）。') + '</div>');

    var notes =
      '<div class="field-group" style="margin-bottom:10px;">' +
        '<label class="field-label" for="note-win">' + esc(dateCtx) + '自己完成了什么？</label>' +
        '<textarea id="note-win" class="textarea" data-daily-field="win" placeholder="例如：独立画完一个封装；串口改 PWM 占空比在逻辑分析仪实测生效">' + esc(noteObj.win) + '</textarea>' +
      '</div>' +
      '<div class="field-group">' +
        '<label class="field-label" for="note-blocker">哪里没弄懂，明天先做什么？</label>' +
        '<textarea id="note-blocker" class="textarea" data-daily-field="blocker" placeholder="例如：明天先复查引脚和编码器 16 位溢出换算">' + esc(noteObj.blocker) + '</textarea>' +
      '</div>' +
      '<div class="muted" style="font-size:12px;margin-top:6px;">这些内容可能带入发群草稿，请先检查。</div>';

    var canPullPersonal = ui.feishu.available && ui.feishu.auth && ui.feishu.auth.userLoggedIn && ui.feishu.config && ui.feishu.config.baseBound;
    var logs =
      (sortedLogs.length === 0
        ? '<div class="empty-state">还没记录，先记一次学习时间' + (canPullPersonal ? '，也可从飞书下载。' : '。') + '</div>'
        : '<div class="check-list">' + sortedLogs.map(function (log) {
            var tr = trackDisplay(log.track);
            var cls = S.classifyTimeLog(log, m.fuse);
            var badgeCls = cls.kind === "review" ? "badge-danger" : (cls.kind === "v2_ineligible" ? "badge-warn" : "");
            var dBadge = formatLogDateBadge(log.date);
            return (
              '<div class="log-row">' +
                '<div class="log-left">' +
                  '<span class="badge badge-mono">' + esc(dBadge) + '</span>' +
                  '<span class="badge ' + badgeCls + '" style="' + (badgeCls ? '' : ('border-color:' + tr.color + ';color:' + tr.color + ';')) + '">' + esc(tr.short) + '</span>' +
                  '<span class="log-note" title="' + esc((log.note ? log.note + " · " : "") + cls.reason) + '">' + esc(log.note || cls.reason) + '</span>' +
                '</div>' +
                '<span class="log-hours">+' + log.hours + ' h</span>' +
                '<button class="btn btn-ghost btn-sm" data-del-log="' + esc(log.id) + '" type="button" title="只从本机移除，飞书原记录仍保留" aria-label="' + esc("移除本机记录：" + dBadge + " " + log.hours + " 小时") + '">移除</button>' +
              '</div>'
            );
          }).join("") + '</div>');

    var reviewPanel = m.reviewLogs.length > 0
      ? '<details id="review-logs-panel" class="details-box" data-fold="review-logs">' +
          '<summary><span>暂未计入的记录（共 ' + m.reviewLogs.length + ' 条）</span><span class="badge badge-warn">查看原因</span></summary>' +
          '<p class="muted" style="font-size:12.5px;margin:0 0 8px;">以下全部记录暂未计入 140 小时学习目标，可核对原因或只从本机移除（飞书原记录不受影响）。</p>' +
          '<div class="check-list">' +
            m.reviewLogs.map(function (item) {
              var l = item.log;
              var dBadge = formatLogDateBadge(l.date);
              var tr = trackDisplay(l.track);
              return (
                '<div class="log-row">' +
                  '<div class="log-left">' +
                    '<span class="badge badge-mono">' + esc(dBadge) + '</span>' +
                    '<span class="badge badge-danger">' + esc(tr.short) + '</span>' +
                    '<span class="log-note" title="' + esc(item.reason + (l.note ? (" · 备注：" + l.note) : "")) + '">' + esc(item.reason + (l.note ? (" · " + l.note) : "")) + '</span>' +
                  '</div>' +
                  '<span class="log-hours">' + (isFinite(Number(l.hours)) ? ("+" + l.hours + " h") : "异常") + '</span>' +
                  '<button class="btn btn-ghost btn-sm" data-del-log="' + esc(l.id) + '" type="button" title="只从本机移除" aria-label="' + esc("移除本机记录：" + dBadge + " " + l.hours + " 小时") + '">移除</button>' +
                '</div>'
              );
            }).join("") +
          '</div>' +
        '</details>'
      : '';

    var rhythm =
      (weekDays.length ? (
        '<div class="week-rhythm-strip" role="group" aria-label="本周每天学了多久">' +
          weekDays.map(function (d) {
            var cls = "rhythm-pill hm-l" + d.level + (d.iso === m.effDate ? " is-selected" : "") + (d.isHoliday ? " is-holiday" : "") + (d.mockLabel ? " is-mock" : "");
            var st = d.level > 0 && d.color ? (' style="--hm-color:' + d.color + ';"') : "";
            return '<button type="button" class="' + cls + '"' + st + ' data-heatmap-date="' + esc(d.iso) + '" title="' + esc(formatHeatmapTooltip(d)) + '"><span>' + esc(d.shortDate) + '</span><span class="mono">' + (d.hours > 0 ? (d.hours + 'h') : (d.isRest ? '休' : (d.isHoliday ? '春' : '·'))) + '</span></button>';
          }).join("") +
        '</div>'
      ) : '');

    if (phone) {
      var day = !m.phaseInfo.inPlan ? "计划外 · 不计入目标" : (w.isHoliday ? "春节 · 放假" :
        (w.isReturn ? "返校准备" : (m.effDate === DATA.meta.w7RestDay ? "休息日" : "第 " + m.dayNumber + " 天 · 已计 " + tb.committed + " h")));
      var calendar = phoneFold("date", m.effDate.slice(5).replace("-", "/") + " · " + day,
        '<div class="header-controls date-controls">' + dateFields + '</div>' +
        '<p class="muted">' + esc(wd.shortCode) + ' · ' + (m.daysToLanqiao > 0 ? '距 4 月 11 日蓝桥省赛还有 ' + m.daysToLanqiao + ' 天' :
          (m.daysToLanqiao === 0 ? '今天比赛' : '比赛日已过')) + '</p>' + topAlert);
      var pending = w.tasks.filter(function (t) {
        return (!state.tasks[t.id] || state.tasks[t.id].status !== "independent") && !(t.fuseControlled && m.fuse.v2Cancelled);
      });
      var mock = mockExamObj;
      var restDay = w.isHoliday || w.isReturn || m.effDate === DATA.meta.w7RestDay;
      var upcoming = restDay ? [] : pending.slice(0, 2);
      if (mock) upcoming = pending.filter(function (t) { return t.track === mock.type; }).slice(0, 1);
      var canExpand = w.tasks.length > upcoming.length;
      var visibleTasks = canExpand && ui.showWeekTasks ? w.tasks : upcoming;
      var weeklyTitle = !m.phaseInfo.inPlan ? "第 1 周任务预览" : (mock ? "今日模考" : (restDay ? "今日安排" : "本周待办"));
      var emptyLabel = w.isHoliday ? "2 月 5–13 日放假，没有必做任务。" :
        (w.isReturn ? "2 月 27–28 日准备返校，记得备份。" : (restDay ? "2 月 24 日休息，明天有模考。" : "本周没有待办任务"));
      return (
        '<section class="card day-overview" aria-label="进度总览">' +
          '<div class="day-line">' + calendar + finish + '</div>' + kpis +
        '</section>' +
        '<section class="card weekly-tasks">' +
          '<div class="card-header"><h2 class="card-title">' + weeklyTitle + '</h2>' +
            '<button class="btn btn-ghost btn-sm" data-goto="schedule" type="button" aria-label="看完整计划">' +
              (w.plannedHours ? esc(wd.shortCode) + ' · ' + m.loggedByWeek[w.id].total + '/' + w.plannedHours + ' h' : '看完整计划') + '  ›</button>' +
            (canExpand ? '<button type="button" id="btn-week-tasks" class="btn btn-ghost btn-sm" aria-controls="week-task-list" aria-expanded="' + ui.showWeekTasks + '">' +
              (ui.showWeekTasks ? '收起' : '全部 ' + w.tasks.length + ' 项') + '</button>' : '') +
          '</div>' +
          '<div class="check-list" id="week-task-list">' +
            (visibleTasks.length ? visibleTasks.map(function (t) { return renderTaskRow(t, state, m); }).join("") :
              (mock ? '' : '<div class="empty-state">' + emptyLabel + '</div>')) +
            (mock ? '<button type="button" class="btn btn-secondary" data-jump-exam="' + esc(mock.id) + '">记录成绩和检查交卷 →</button>' : '') +
          '</div>' +
          (canExpand && ui.showWeekTasks ? '<p class="muted">点右侧按钮，选择完成方式。</p>' : '') +
        '</section>' +
        '<section class="card day-entry">' +
          phonePanels("记录方式", ui.phonePanel.today || (timer.running ? "timer" : "quick"), [
            { id: "quick", label: "记学习时长", html: quick },
            { id: "timer", label: "专注计时", html: focus }
          ]) +
        '</section>' +
        phoneFold("daily", "学习小结", notes +
          '<button class="btn btn-secondary" type="button" data-open-finish-day="true">查看小结</button>') +
        phoneFold("logs", "最近的学习记录 · " + state.timeLogs.length + " 条" + (m.reviewLogs.length ? " · " + m.reviewLogs.length + " 条暂未计入" : ""), reviewBanner + reviewPanel + logs) +
        phoneFold("gates", "开始前准备 · " + m.d1Done + " / " + m.d1Total, gates) +
        (rhythm ? phoneFold("rhythm", "本周每天学了多久", rhythm) : '')
      );
    }

    var isNormalStudyDay = m.phaseInfo.inPlan && !w.isHoliday && !w.isReturn && m.effDate !== DATA.meta.w7RestDay && !mockDay;
    var desktopDayLine = dateShort + (m.dayNumber >= 1 && m.dayNumber <= 50 ? (" · 第 " + m.dayNumber + " 天") : "") +
      (isBackfill ? (" · 正在补记 " + dateShort) : "") +
      (hm.currentStreak > 0 ? (" · 连续 " + hm.currentStreak + " 天") : "");
    var deskWeekHeading = !m.phaseInfo.inPlan ? "第 1 周任务预览" : ("本周任务 · " + wd.shortCode);

    // Priority tasks for desktop first screen: up to 3 active/bound tasks, keeping all-done / rest / mock states clear
    var boundTaskId = (state.timer && state.timer.taskId) || "";
    var activeWeekTasks = w.tasks.filter(function (t) {
      var st = (state.tasks[t.id] && state.tasks[t.id].status) || "todo";
      var isCancelled = !!(t.fuseControlled && m.fuse.v2Cancelled);
      return !isCancelled && (st !== "independent" || t.id === boundTaskId);
    });
    var deskVisibleTasks = [];
    if (ui.deskShowAllTasks || w.tasks.length <= 3) {
      deskVisibleTasks = w.tasks;
    } else if (activeWeekTasks.length > 0) {
      // Ensure bound task is always included, plus up to 3 total in original order
      var pickedIds = {};
      var count = 0;
      if (boundTaskId && activeWeekTasks.some(function (t) { return t.id === boundTaskId; })) {
        pickedIds[boundTaskId] = true;
        count++;
      }
      w.tasks.forEach(function (t) {
        if (count >= 3 || pickedIds[t.id]) return;
        if (activeWeekTasks.some(function (a) { return a.id === t.id; })) {
          pickedIds[t.id] = true;
          count++;
        }
      });
      deskVisibleTasks = w.tasks.filter(function (t) { return !!pickedIds[t.id]; });
    }
    var hasHiddenDeskTasks = w.tasks.length > deskVisibleTasks.length;
    var deskTasksBody = "";
    if (mockDay && mockExamObj) {
      deskTasksBody =
        '<div class="banner banner-warn" style="margin-bottom:8px;"><div>今天只做 <strong>' + esc(mockExamDisp.name) + '</strong>（' + esc(mockExamDisp.limitNote) + '）。</div><button type="button" class="btn btn-primary btn-sm" data-jump-exam="' + esc(mockExamObj.id) + '">去模考</button></div>' +
        (deskVisibleTasks.length ? '<div class="check-list">' + deskVisibleTasks.map(function (t) { return renderTaskRow(t, state, m); }).join("") + '</div>' : '');
    } else if (w.isHoliday || w.isReturn || m.effDate === DATA.meta.w7RestDay) {
      var restMsg = w.isHoliday ? "2 月 5–13 日放假，没有必做任务。" : (w.isReturn ? "2 月 27–28 日准备返校，记得导出备份。" : "2 月 24 日休息，明天有蓝桥模考 2。");
      deskTasksBody = '<div class="empty-state">' + esc(restMsg) + '</div>' +
        (ui.deskShowAllTasks ? ('<div class="check-list" style="margin-top:8px;">' + w.tasks.map(function (t) { return renderTaskRow(t, state, m); }).join("") + '</div>') : '');
    } else if (deskVisibleTasks.length === 0) {
      deskTasksBody = '<div class="empty-state">本周任务已全部独立完成！<button type="button" id="btn-desk-all-tasks" class="btn btn-ghost btn-sm">查看已完成</button></div>';
    } else {
      deskTasksBody = '<div class="check-list">' + deskVisibleTasks.map(function (t) { return renderTaskRow(t, state, m); }).join("") + '</div>';
    }

    var weeklyTasksCard =
      '<section class="card weekly-tasks">' +
        '<div class="card-header">' +
          '<h2 class="card-title">' + esc(deskWeekHeading) + ' <span class="badge badge-mono">' + m.loggedByWeek[w.id].total + '/' + w.plannedHours + ' h</span></h2>' +
          '<div class="field-row">' +
            (hasHiddenDeskTasks || ui.deskShowAllTasks
              ? '<button type="button" id="btn-desk-all-tasks" class="btn btn-ghost btn-sm" aria-expanded="' + ui.deskShowAllTasks + '">' + (ui.deskShowAllTasks ? '只看未完成' : ('查看全部 ' + w.tasks.length + ' 项')) + '</button>'
              : '') +
            '<button class="btn btn-ghost btn-sm" data-goto="schedule" type="button">看完整计划 →</button>' +
          '</div>' +
        '</div>' +
        deskTasksBody +
        (rhythm ? '<details class="details-box desk-rhythm-fold" data-fold="desk-rhythm" style="margin-top:10px;margin-bottom:0;"><summary><span>本周每天学了多久</span><span class="card-sub">点日期切换记录日期</span></summary>' + rhythm + '</details>' : '') +
        '<div class="muted" style="font-size:12px;margin-top:8px;">点右侧按钮切换完成方式：未开始 → 工具帮我做 → 有提示才完成 → <strong>独立完成</strong>。</div>' +
      '</section>';

    var d1Card =
      '<section class="card">' +
        '<div class="card-header">' +
          '<h2 class="card-title">开始前的 5 项准备 <span class="badge ' + (d1AllDone ? 'badge-success' : 'badge-warn') + '">' + m.d1Done + '/' + m.d1Total + '</span></h2>' +
          '<button id="btn-toggle-d1" aria-expanded="' + showD1Body + '" class="btn btn-ghost btn-sm" type="button">' + (showD1Body ? '收起' : '展开') + '</button>' +
        '</div>' +
        gates +
      '</section>';

    var notesCard =
      '<section class="card">' +
        '<div class="card-header">' +
          '<h2 class="card-title">学习小结（' + esc(dateShort) + '）</h2>' +
          '<button class="btn btn-ghost btn-sm" data-open-finish-day="true" type="button">查看小结 →</button>' +
        '</div>' +
        notes +
      '</section>';

    var logsCard =
      '<section class="card">' +
        '<div class="card-header">' +
          '<h2 class="card-title">最近的学习记录</h2>' +
          '<span class="card-sub">按日期从新到旧 · 显示 ' + sortedLogs.length + ' 条，共 ' + state.timeLogs.length + ' 条</span>' +
        '</div>' +
        logs +
      '</section>';

    var refFold = isNormalStudyDay
      ? '<details class="details-box" data-fold="ref-schedule"><summary><span>参考安排</span><span class="card-sub">普通学习日节奏</span></summary><p class="muted" style="margin:0;font-size:13px;">上午电子设计自动化（电路设计）2.3–2.5 小时 · 下午 STM32 1.7–2 小时 · 睡前客观题 20 分钟 · 每周自选休 1 天。</p></details>'
      : '';

    return (
      '<div class="view-header">' +
        '<div class="desk-title-copy">' +
          '<div class="eyebrow">' + esc(desktopDayLine) + '</div>' +
          '<h1 class="view-title">今天学什么 <span class="song-seal" aria-hidden="true">日课</span></h1>' +
          '<p class="view-sub">选任务开始计时，或直接记学习时长' + (tb.committed > 0 || tb.buffer > 0 ? (' · ' + esc(dateCtx) + '已记 ' + esc(todayLabel)) : '') + '</p>' +
        '</div>' +
        '<div class="header-controls date-controls">' +
          dateFields + finish +
        '</div>' +
      '</div>' +

      topAlert +
      reviewBanner +
      kpis +
      '<div class="desk-today-main">' +
        quick + focus + weeklyTasksCard +
      '</div>' +
      '<div class="desk-today-low">' +
        '<div class="desk-today-low-col">' + notesCard + reviewPanel + refFold + '</div>' +
        '<div class="desk-today-low-col">' + d1Card + logsCard + '</div>' +
      '</div>'
    );
  }

  function renderTaskRow(t, state, m) {
    var stObj = state.tasks[t.id] || { status: "todo" };
    var cap = capDisplay(stObj.status);
    var nxtId = nextCapState(stObj.status);
    var nxtCap = capDisplay(nxtId);
    var tr = trackDisplay(t.track);
    var tTitle = taskDisplayTitle(t);
    var cancelled = !!(t.fuseControlled && m.fuse.v2Cancelled);
    var lockedPending = !!(t.fuseControlled && !m.fuse.v2Unlocked && !m.fuse.v2Cancelled);
    var isFocusing = !!(state.timer && state.timer.running && state.timer.taskId === t.id);
    var isBound = !!(state.timer && state.timer.taskId === t.id);
    var cls = "check-item" + (cancelled ? " is-cancelled" : (stObj.status === "independent" ? " is-done" : "")) + (isFocusing ? " is-focusing" : "");
    var needCheckHint = (nxtId === "independent" && t.requiresIronLaw && !stObj.ironLawChecked) ? "，需先确认 3 项" : "";
    var cancelDesc = m.fuse.override === "force_trip"
      ? "已手动取消该任务，不计入任务总数。"
      : "该任务已取消，不计入任务总数。";
    var pendingDesc = m.fuse.status === "incomplete"
      ? "请先补填模考 1 用时，通过后才开放这项任务。"
      : "先完成 1 月 31 日模考 1，通过后才开放这项任务。";

    var growthHintAttr = "";
    if (!cancelled && !lockedPending) {
      if (t.requiresIronLaw && stObj.status === "independent" && !stObj.ironLawChecked) {
        growthHintAttr = ' data-growth-task-hint="confirm"';
      } else if (stObj.status === "prompted" || stObj.status === "tool_only") {
        growthHintAttr = ' data-growth-task-hint="retry"';
      }
    }

    return (
      '<div class="' + cls + '" data-task-id="' + esc(t.id) + '">' +
        '<div class="check-body">' +
          '<div class="check-title"' + growthHintAttr + '>' +
            '<span class="badge" style="margin-right:6px;border-color:' + tr.color + ';color:' + tr.color + ';">' + esc(tr.short) + '</span>' +
            (t.isGate ? '<span class="badge badge-warn" style="margin-right:6px;">必做</span>' : '') +
            esc(tTitle) +
          '</div>' +
          (cancelled ? '<div class="check-desc" style="color:var(--danger-text);">' + esc(cancelDesc) + '</div>' : '') +
          (lockedPending ? '<div class="check-desc" style="color:var(--warn-text);">' + esc(pendingDesc) + '</div>' : '') +
        '</div>' +
        (cancelled
          ? '<span class="badge badge-danger">已取消</span>'
          : (lockedPending
              ? '<span class="badge badge-warn">' + (m.fuse.status === "incomplete" ? '待补用时' : '先完成模考 1') + '</span>'
              : '<div class="task-row-actions">' +
                  '<button type="button" class="focus-task-btn' + (isFocusing ? ' is-running' : (isBound ? ' is-bound' : '')) + '" data-focus-task="' + esc(t.id) + '" aria-label="' + esc((isFocusing ? "暂停这项任务的计时：" : "开始计时：") + tTitle) + '" title="' + (isFocusing ? "暂停这项任务的计时" : "开始为这项任务计时（正在计时换任务会沿用已计时长，需分开记时请先保存上一项）") + '">' + (isFocusing ? '暂停' : '计时') + '</button>' +
                  '<button type="button" class="cap-btn" data-task-cycle="' + esc(t.id) + '" aria-label="' + esc(tTitle + "，当前" + cap.label + "，下一步" + nxtCap.label + needCheckHint) + '" data-state="' + esc(stObj.status) + '" title="点按钮选择完成方式（再点独立完成将回到未开始）">' + esc(cap.label) + '</button>' +
                '</div>')) +
      '</div>'
    );
  }

  /* ---------- View 2: 50-Day Weekly Schedule ---------- */

  function renderScheduleView(state, m) {
    var filters = [
      { id: "all",     label: "所有方向" },
      { id: "lanqiao", label: "蓝桥 (" + m.targetByTrack.lanqiao + " h)" },
      { id: "stm32",   label: "STM32 (" + m.targetByTrack.stm32 + " h)" },
      { id: "chengtu", label: "成图 (" + m.targetByTrack.chengtu + " h)" },
      { id: "v2",      label: "V2.0 (" + m.targetByTrack.v2 + " h)" }
    ];

    var hasCurrent = false;
    var isOtherDate = !!(state.selectedDate && state.selectedDate !== S.todayIso());
    var selectedWeekId = m.accountingWeek ? m.accountingWeek.id : (m.currentWeek ? m.currentWeek.id : "w1");
    var isPreviewMode = !m.accountingWeek;

    function buildWeekCardHtml(w, isFeaturedDesktop) {
      var wd = weekDisplay(w);
      var wl = m.loggedByWeek[w.id];
      var wtc = m.weekTaskCounts[w.id] || { done: 0, total: 0 };
      var tasks = w.tasks.filter(function (t) {
        return ui.scheduleFilter === "all" || t.track === ui.scheduleFilter;
      });
      if (ui.scheduleFilter !== "all" && tasks.length === 0) return "";

      var isCurr = m.accountingWeek && m.accountingWeek.id === w.id;
      if (isCurr) hasCurrent = true;
      var cardCls = "week-card" + (isCurr ? " is-current" : "") + (w.isHoliday ? " is-holiday" : "");

      var planBadges = [];
      if (w.id === "w6" && m.fuse.v2Cancelled) {
        planBadges.push("蓝桥本周 " + (w.trackPlan.lanqiao + 6) + " 小时，含转入的 6 小时");
        planBadges.push("成图 " + w.trackPlan.chengtu + " 小时");
        planBadges.push("STM32 " + w.trackPlan.stm32 + " 小时");
        planBadges.push("预研已取消");
      } else {
        if (w.trackPlan.lanqiao) planBadges.push("蓝桥 " + w.trackPlan.lanqiao + " 小时");
        if (w.trackPlan.chengtu) planBadges.push("成图 " + w.trackPlan.chengtu + " 小时");
        if (w.trackPlan.stm32)   planBadges.push("STM32 " + w.trackPlan.stm32 + " 小时");
        if (w.trackPlan.v2)      planBadges.push(m.fuse.v2Unlocked ? ("预研最多 " + w.trackPlan.v2 + " 小时") : ("预研最多 " + w.trackPlan.v2 + " 小时，等模考结果"));
      }

      var rawPct = w.plannedHours > 0 ? Math.round((wl.total / w.plannedHours) * 1000) / 10 : 0;
      var barPct = Math.min(100, rawPct);
      var noTargetLabel = w.isHoliday ? "休息" : (w.isReturn ? "返校" : "无必做学习");
      var statusBadgeText = isCurr ? "所选周" : (isFeaturedDesktop && isPreviewMode ? "预览" : "");

      var summaryBlock =
        '<div class="week-summary-grid">' +
          '<div class="week-summary-box"><div class="week-summary-label">电路设计与成图</div>' + esc(wd.eda) + '</div>' +
          '<div class="week-summary-box"><div class="week-summary-label">单片机与主控板</div>' + esc(wd.stm32) + '</div>' +
        '</div>';

      if (phoneScreen.matches) {
        var phoneBody =
          '<div class="week-body">' +
            (w.plannedHours > 0
              ? '<div class="progress-bar"><div class="progress-fill" style="width:' + barPct + '%;background:var(--primary);"></div></div>'
              : '') +
            summaryBlock +
            '<div class="check-list">' +
              tasks.map(function (t) { return renderTaskRow(t, state, m); }).join("") +
            '</div>' +
          '</div>';
        return '<details class="' + cardCls + ' phone-week" data-fold="week-' + esc(w.id) + '"' + (isCurr ? ' open' : '') + '>' +
          '<summary><span>' + esc(wd.code) + '<small>' + esc(wd.dateLabel) + (isCurr ? ' · 所选周' : '') + '</small></span>' +
            '<span>' + (w.plannedHours ? wl.total + ' / ' + w.plannedHours + ' h' : noTargetLabel) + '</span></summary>' +
          '<div class="week-info">' + esc(wd.restNote) + (wd.milestoneLabel ? ' · ' + esc(wd.milestoneLabel) : '') +
            '<br>' + esc(planBadges.join(" · ") || "按需安排") + (wtc.total ? ' · 独立完成 ' + wtc.done + '/' + wtc.total + ' 项' : '') +
          '</div>' + phoneBody + '</details>';
      }

      // Desktop week body: tasks FIRST, weekly summary folded under "本周练什么"
      var deskBody =
        '<div class="week-body">' +
          (w.plannedHours > 0
            ? '<div class="progress-bar"><div class="progress-fill" style="width:' + barPct + '%;background:var(--primary);"></div></div>'
            : '') +
          '<div class="check-list">' +
            tasks.map(function (t) { return renderTaskRow(t, state, m); }).join("") +
          '</div>' +
          '<details class="details-box desk-week-summary-fold" data-fold="desk-week-sum-' + esc(w.id) + '">' +
            '<summary><span>本周练什么</span><span class="card-sub">' + esc(planBadges.join(" · ") || "按需安排") + '</span></summary>' +
            summaryBlock +
          '</details>' +
        '</div>';

      var headMeta =
        '<div class="week-title-group">' +
          '<span class="badge badge-mono">' + esc(wd.dateLabel) + '</span>' +
          '<span class="week-code">' + esc(wd.code) + '</span>' +
          (statusBadgeText ? '<span class="badge badge-primary">' + esc(statusBadgeText) + '</span>' : '') +
          (wd.milestoneLabel ? '<span class="badge badge-warn">' + esc(wd.milestoneLabel) + '</span>' : '') +
        '</div>' +
        '<div class="field-row">' +
          (w.plannedHours > 0
            ? '<span class="badge badge-mono">' + wl.total + '/' + w.plannedHours + ' h</span>'
            : '<span class="badge">' + esc(noTargetLabel) + '</span>') +
          '<span class="badge badge-mono">' + (wtc.total === 0 ? '按需安排' : ('独立完成 ' + wtc.done + '/' + wtc.total + ' 项')) + '</span>' +
        '</div>';

      if (isFeaturedDesktop) {
        return '<article class="' + cardCls + ' desk-week-featured">' +
          '<div class="week-head">' + headMeta + '</div>' +
          deskBody +
        '</article>';
      }
      return '<details class="' + cardCls + ' desk-week-fold" data-fold="desk-week-' + esc(w.id) + '">' +
        '<summary class="week-head">' + headMeta + '</summary>' +
        deskBody +
      '</details>';
    }

    var filterButtons =
      filters.map(function (f) {
        return '<button type="button" class="tab-btn' + (ui.scheduleFilter === f.id ? ' active' : '') + '" data-sched-filter="' + f.id + '">' + esc(f.label) + '</button>';
      }).join("");
    var progress =
      '<div class="grid-4 desk-sched-tracks">' +
        DATA.tracks.slice(0, 4).map(function (tr) {
          var td = trackDisplay(tr.id);
          var target = m.targetByTrack[tr.id];
          var logged = tr.id === "v2" ? m.v2CountableLogged : m.loggedByTrack[tr.id];
          var pct = target > 0 ? Math.min(100, Math.round((logged / target) * 100)) : 0;
          return (
            '<div class="kpi-tile" title="' + esc(td.desc) + '">' +
              '<div class="kpi-label">' + esc(td.name) + '</div>' +
              '<div class="kpi-value" style="color:' + tr.color + ';">' + logged + ' <span style="font-size:13px;color:var(--ink-subtle);">/ ' + target + ' h</span></div>' +
              '<div class="progress-bar" style="margin:4px 0;"><div class="progress-fill" style="width:' + pct + '%;background:' + tr.color + ';"></div></div>' +
              '<div class="kpi-foot">' + esc(td.desc) + '</div>' +
            '</div>'
          );
        }).join("") +
      '</div>';

    if (phoneScreen.matches) {
      var phoneWeekCards = DATA.weeks.map(function (w) { return buildWeekCardHtml(w, false); }).join("");
      var locatePhone = (hasCurrent ? '<button class="btn btn-primary btn-sm" data-jump=".week-card.is-current" type="button">' + (isOtherDate ? '去所选周' : '去本周') + '</button>' : '');
      var track = filters.find(function (f) { return f.id === ui.scheduleFilter; });
      return renderHeatmapCard(state, m) +
        '<div class="card plan-progress">' + progress + '</div>' +
        '<div class="week-filters">' + phoneFold("week-filter", "按方向筛选 · " + track.label,
          '<div class="filter-tabs">' + filterButtons + '</div>') + locatePhone + '</div>' +
        '<div style="display:flex;flex-direction:column;gap:12px;">' + (phoneWeekCards || '<div class="empty-state">这个方向还没有安排任务 · <button type="button" class="btn btn-ghost btn-sm" data-sched-filter="all">查看全部</button></div>') + '</div>';
    }

    // Desktop: featured selected week (never duplicated!) + other weeks chronologically folded below
    var featuredWeekObj = DATA.weeks.filter(function (w) { return w.id === selectedWeekId; })[0] || DATA.weeks[0];
    var featuredHtml = buildWeekCardHtml(featuredWeekObj, true);
    var otherWeekHtmls = DATA.weeks
      .filter(function (w) { return w.id !== featuredWeekObj.id; })
      .map(function (w) { return buildWeekCardHtml(w, false); })
      .filter(Boolean);
    var locateDesk = (hasCurrent ? '<button class="btn btn-primary btn-sm" data-jump=".week-card.is-current" type="button">' + (isOtherDate ? '去所选周' : '去本周') + '</button>' : '');
    var overviewOpen = !!ui.folds["desk-sched-overview"];

    return (
      '<div class="view-header">' +
        '<div class="desk-title-copy">' +
          '<h1 class="view-title">50 天学习计划 <span class="song-seal" aria-hidden="true">伍拾</span></h1>' +
          '<p class="view-sub">目标 140 小时，另有 24 小时备用。时长和独立完成的任务分开算' + (ui.scheduleFilter !== "all" ? '（筛选仅改变任务列表，统计仍为整周）' : '') + '。</p>' +
        '</div>' +
        '<div class="header-controls">' +
          locateDesk +
          '<button type="button" class="btn btn-ghost btn-sm desk-narrow-only" id="btn-jump-heatmap">看 50 天记录</button>' +
          '<button type="button" class="btn btn-ghost btn-sm" data-jump="#sched-rules-box">查看计划规则</button>' +
        '</div>' +
      '</div>' +

      '<div class="filter-tabs">' + filterButtons + '</div>' +

      '<div class="desk-sched-top">' +
        '<div class="desk-sched-overview">' +
          '<button type="button" id="btn-toggle-sched-overview" class="btn btn-secondary btn-sm desk-narrow-only" aria-expanded="' + overviewOpen + '" aria-controls="desk-sched-overview-body">' +
            (overviewOpen ? '收起 50 天进度与每日记录' : '展开 50 天进度与每日记录（' + m.committedLogged + '/' + m.committedTarget + ' h）') +
          '</button>' +
          '<div id="desk-sched-overview-body" class="desk-sched-overview-body' + (overviewOpen ? ' is-open' : '') + '">' +
            progress + renderHeatmapCard(state, m) +
          '</div>' +
        '</div>' +
        '<div class="desk-sched-current">' +
          (featuredHtml || '<div class="empty-state">所选周在这个方向没有任务 · <button type="button" class="btn btn-ghost btn-sm" data-sched-filter="all">查看全部</button></div>') +
        '</div>' +
      '</div>' +

      '<div class="desk-sched-others">' +
        (otherWeekHtmls.length ? otherWeekHtmls.join("") : (!featuredHtml ? '<div class="empty-state">这个方向还没有安排任务 · <button type="button" class="btn btn-ghost btn-sm" data-sched-filter="all">查看全部</button></div>' : '')) +
      '</div>' +

      '<details id="sched-rules-box" class="details-box" data-fold="desk-sched-rules">' +
        '<summary><span>计划说明与统计规则</span><span class="card-sub">路线 B 修订版 · 140 小时 + 24 小时备用</span></summary>' +
        '<p class="muted" style="margin:0;font-size:13px;">学习目标共 140 小时（蓝桥 70 小时、STM32 50 小时、成图 14 小时、V2.0 预研最多 6 小时），另单列 24 小时备用时间；若 1 月 31 日模考 1 未通过或手动取消预研，第 6 周 6 小时自动转入蓝桥（蓝桥 76 小时）。春节 2 月 5–13 日与返校 2 月 27–28 日无必做任务且不计入 140 小时；2 月 24 日休息日自愿学习仍计入第 7 周。</p>' +
      '</details>'
    );
  }

  /* ---------- View 3: Exam Arena, Anti-Zero Guard & Rubric ---------- */

  function loadTopics() {
    if (!isLegacyMode() || !appState.ctx.plan.capabilities.hasTopicsArchive) return;
    if (hasAndroidNative() || !/^https?:$/.test(global.location.protocol)) return;
    var capId = appState.ctx.id;
    var capEpoch = appState.ctx.epoch;
    fetch("./api/topics", { cache: "no-store" })
      .then(function (res) { return res.ok ? res.json() : null; })
      .catch(function () { return null; }) // The local library is optional.
      .then(function (data) {
        if (!isCurrentEpoch(capId, capEpoch)) return;
        if (!data || !data.ok || !data.available || !data.packs) return;
        ui.topics = data.packs;
        if (store && store.state.activeView === "exams") render();
      });
  }

  function topicEdition(pack) {
    var match = pack.title.match(/第\s*(\d+)\s*届.*?(省赛|国赛)/);
    return match ? "第" + match[1] + "届" + match[2] : pack.title;
  }

  function topicButtons(pack, papersOnly) {
    var labels = { objective: "客观题", design: "设计题", project: "工程文件", datasheet: "数据手册", image: "图片", archive: "压缩包" };
    var papers = [], extras = [], groups = {};
    pack.files.forEach(function (file) {
      var ext = file.name.split(".").pop().toUpperCase();
      if (!/^(PDF|PNG|JPE?G|EPRO|EPRJ2?|ZIP|JSON|TXT)$/.test(ext)) return;
      var paper = file.kind === "objective" || file.kind === "design";
      if (papersOnly && !(paper && ext === "PDF")) return;
      var label = (file.kind === "project" || file.kind === "datasheet")
        ? labels[file.kind]
        : ((labels[file.kind] || "资料") + " " + ext);
      if (!groups[label]) groups[label] = [];
      groups[label].push(file);
    });
    Object.keys(groups).forEach(function (label) {
      var files = groups[label];
      files.forEach(function (file, index) {
        var paper = file.kind === "objective" || file.kind === "design";
        var button = '<button type="button" class="btn btn-sm ' + (paper ? "btn-secondary" : "btn-ghost") +
          '" data-topic-open="' + esc(pack.examId) + '" data-topic-path="' + esc(file.relPath) +
          '" title="' + esc(file.name) + '">' + esc(label) + (files.length > 1 ? " " + (index + 1) : "") + '</button>';
        (paper ? papers : extras).push(button);
      });
    });
    papers.push('<button type="button" class="btn btn-secondary btn-sm" data-topic-open="' + esc(pack.examId) + '">打开本场文件夹</button>');
    return '<div class="field-row">' + papers.join("") + '</div>' +
      (extras.length ? '<div class="field-row topic-extras">' + extras.join("") + '</div>' : '');
  }

  function topicToolbar(pack, locked) {
    if (!pack) return "";
    if (locked) {
      return '<div class="topic-tools topic-sealed">' +
        '<span>试题已隐藏。请先断网并预留 5 小时，查看不会自动开始计时。</span>' +
        '<button type="button" class="btn btn-primary btn-sm" data-topic-unlock="' + esc(pack.examId) +
        '">准备好了，查看试题…</button></div>';
    }
    return '<div class="topic-tools"><div class="field-row topic-heading"><strong>这台电脑上的试题</strong>' +
      (pack.sealed ? '<button type="button" class="btn btn-ghost btn-sm" data-topic-relock="' + esc(pack.examId) + '">再次隐藏试题</button>' : '') +
      '</div>' + topicButtons(pack, false) + '</div>';
  }

  function topicArchive() {
    var rows = ["extra_13f", "extra_16f", "extra_06f"].map(function (id) {
      var pack = ui.topics[id];
      if (!pack || pack.sealed) return "";
      return '<div class="topic-archive-row"><strong>' + esc(pack.title) + '</strong>' + topicButtons(pack, true) + '</div>';
    }).join("");
    return rows ? '<details class="details-box topic-archive" data-fold="topic-archive"><summary><span>更多国赛练习<span class="topic-years">（13 届 / 16 届专业版 / 6 届）</span></span></summary>' + rows + '</details>' : "";
  }

  function openTopic(button) {
    var id = button.getAttribute("data-topic-open");
    var pack = ui.topics[id];
    if (!pack || (pack.sealed && !store.state.unlockedMocks[id])) return;
    var request = { examId: id };
    if (button.hasAttribute("data-topic-path")) request.relPath = button.getAttribute("data-topic-path");
    button.disabled = true;
    fetch("./api/topics/open", {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(request)
    }).then(function (res) { return res.json(); })
      .then(function (result) {
        showToast(result.ok ? "已请电脑打开" + (request.relPath ? "文件" : "文件夹") : (result.error || "未能打开文件，请重试"), { tone: result.ok ? "ok" : "danger" });
      })
      .catch(function () { showToast("请先启动电脑工作台", { tone: "warn" }); })
      .finally(function () { button.disabled = false; });
  }

  function examFuseBanner(m) {
    var fd = describeFuseDetail(m);
    var fuseBannerCls = fd.tone === "danger" ? "banner-danger" : (fd.tone === "ok" ? "banner-ok" : "banner-warn");
    return '<div class="banner exam-fuse ' + fuseBannerCls + '">' +
      '<div><strong>' + esc(fd.title) + '</strong>：' + esc(fd.detail) + '</div>' +
      '<button class="btn btn-secondary btn-sm" data-goto="feishu" type="button" title="只切换页面，不会自动上传或发送">去飞书页</button>' +
    '</div>';
  }

  function examStatus(ex, rec, m) {
    var totalMin = (Number(rec.bodyMinutes) || 0) + (Number(rec.checkMinutes) || 0);
    var sgCount = ["sg1","sg2","sg3","sg4","sg5","sg6"].filter(function (k) { return !!(rec.submitChecklist && rec.submitChecklist[k]); }).length;
    var hasRisk = rec.hasSubmitFailure || rec.hasMajorRuleError || rec.hasMajorFootprintError;
    if (!rec.completed) return '<span class="badge">未标为已考</span>';
    if (ex.isFuseGate) {
      var fd = describeFuseDetail(m);
      var bCls = fd.tone === "ok" ? "badge-success" : (fd.tone === "danger" ? "badge-danger" : "badge-warn");
      return '<span class="badge ' + bCls + '">' + esc(fd.shortLabel) + ' · 本场已检查 ' + sgCount + '/6 项</span>';
    }
    return '<span class="badge ' + (hasRisk || sgCount < 6 ? 'badge-danger' : 'badge-success') + '">' +
      (totalMin > 0 ? (totalMin + ' 分钟 · ') : '') + '本场已检查 ' + sgCount + '/6 项</span>';
  }

  function expandedExam() {
    // Only an explicit open/close should override the default when the screen rotates.
    if (ui.expandedExamId !== undefined) return ui.expandedExamId;
    return phoneScreen.matches ? null : "ex_m1";
  }

  function renderExamsView(state, m) {
    var qsg = state.quickSubmitGuard;
    var qsgDone = Object.keys(qsg).filter(function (k) { return !!qsg[k]; }).length;

    var examListHtml = DATA.exams.map(function (ex) {
      var exd = examDisplay(ex);
      var rec = state.exams[ex.id];
      var isExp = expandedExam() === ex.id;
      var pack = ex.type === "lanqiao" ? ui.topics[ex.id] : null;
      var locked = pack && pack.sealed && !state.unlockedMocks[ex.id];
      var sgDone = ["sg1","sg2","sg3","sg4","sg5","sg6"].filter(function (k) { return !!(rec.submitChecklist && rec.submitChecklist[k]); }).length;

      return (
        '<div class="exam-card' + (ex.isFuseGate ? ' is-fuse-gate' : '') + (isExp ? ' is-expanded' : '') + '" data-exam-id="' + esc(ex.id) + '">' +
          '<div class="card-header exam-head">' +
            '<div class="field-row exam-meta">' +
              '<div class="exam-title">' +
                '<input type="checkbox" aria-label="' + esc(exd.name + '标为已考') + '" title="已考不等于通过，勾选后会按现有记录判断，建议先填用时和本场检查" data-exam-done="' + ex.id + '"' + (rec.completed ? ' checked' : '') + ' style="width:16px;height:16px;accent-color:var(--primary);cursor:pointer;">' +
                '<span style="font-weight:600;color:var(--ink);">' + esc(exd.name) + '</span>' +
                '<span class="badge badge-mono">' + esc(formatZhDate(ex.targetDate)) + '</span>' +
              '</div>' +
              '<div class="exam-tags">' +
                (pack ? '<span class="badge topic-badge ' + (locked ? 'badge-warn' : 'badge-primary') + '">' +
                  (locked ? '试题已隐藏 · ' : (pack.sealed ? '试题可见 · ' : '')) + esc(topicEdition(pack)) + '</span>' : '') +
                (ex.isFuseGate ? '<span class="badge badge-warn">决定预研安排</span>' : '<span class="badge">' + esc(exd.kind) + '</span>') +
              '</div>' +
            '</div>' +
            '<div class="field-row exam-actions">' +
              examStatus(ex, rec, m) +
              '<button type="button" class="btn ' + (isExp ? 'btn-secondary' : 'btn-primary') + ' btn-sm" data-expand-exam="' + ex.id + '" aria-expanded="' + isExp + '">' +
                (isExp ? '收起' : (pack ? '看题与记成绩' : '记成绩与复盘')) + '</button>' +
            '</div>' +
          '</div>' +

          (isExp ? (
            '<div class="exam-editor">' +
              '<div class="muted" style="font-size:12.5px;">' + esc(exd.limitNote) + ' · 目标日 ' + esc(formatZhDate(ex.targetDate)) + '</div>' +
              topicToolbar(pack, locked) +
              '<div class="exam-inputs">' +
                '<label class="field-group">' +
                  '<span class="field-label">实际练习日期</span>' +
                  '<input type="date" class="input input-sm mono" data-exam-field="' + ex.id + ':date" value="' + esc(rec.date || "") + '">' +
                '</label>' +
                '<label class="field-group">' +
                  '<span class="field-label">设计用时（分钟）' + (ex.type === "lanqiao" ? "· ≤270" : "· 180 分钟内") + '</span>' +
                  '<input type="number" min="0" max="400" class="input input-sm mono" data-exam-field="' + ex.id + ':bodyMinutes" value="' + esc(rec.bodyMinutes == null ? "" : rec.bodyMinutes) + '" placeholder="请输入正数">' +
                '</label>' +
                '<label class="field-group">' +
                  '<span class="field-label">检查用时（分钟）' + (ex.type === "lanqiao" ? "· 建议 ≤30" : "") + '</span>' +
                  '<input type="number" min="0" max="120" class="input input-sm mono" data-exam-field="' + ex.id + ':checkMinutes" value="' + esc(rec.checkMinutes == null ? "" : rec.checkMinutes) + '" placeholder="请输入正数">' +
                '</label>' +
                '<label class="field-group">' +
                  '<span class="field-label">' + (ex.type === "lanqiao" ? "客观题得分（满分 15）" : "成图自评分（仅本机）") + '</span>' +
                  '<input type="number" min="0" max="' + (ex.type === "lanqiao" ? "15" : "100") + '" class="input input-sm mono" data-exam-field="' + ex.id + ':objectiveScore" value="' + esc(rec.objectiveScore == null ? "" : rec.objectiveScore) + '" placeholder="' + (ex.type === "lanqiao" ? "目标 12 分" : "0–100") + '">' +
                '</label>' +
              '</div>' +

              '<div>' +
                '<div class="field-label" style="margin-bottom:5px;">严重问题标记（发生才勾）</div>' +
                '<div class="field-row exam-flags">' +
                  '<label class="badge" style="cursor:pointer;"><input type="checkbox" data-exam-flag="' + ex.id + ':hasSubmitFailure"' + (rec.hasSubmitFailure ? ' checked' : '') + '> 未成功交卷</label>' +
                  '<label class="badge" style="cursor:pointer;"><input type="checkbox" data-exam-flag="' + ex.id + ':hasMajorRuleError"' + (rec.hasMajorRuleError ? ' checked' : '') + '> 设计规则严重错误</label>' +
                  '<label class="badge" style="cursor:pointer;"><input type="checkbox" data-exam-flag="' + ex.id + ':hasMajorFootprintError"' + (rec.hasMajorFootprintError ? ' checked' : '') + '> 封装或机械尺寸严重错误</label>' +
                '</div>' +
              '</div>' +

              '<div>' +
                '<div class="field-label" style="margin-bottom:5px;">这场考试的交卷检查 · 已完成 ' + sgDone + '/6（模考 1 按这里判断，飞书汇总不会替你勾完这 6 项）</div>' +
                '<div class="field-row exam-checks">' +
                  DATA.submitGuardSteps.map(function (s) {
                    var sd = submitGuardDisplay(s);
                    var on = !!(rec.submitChecklist && rec.submitChecklist[s.id]);
                    return '<label class="badge ' + (on ? 'badge-success' : '') + '" style="cursor:pointer;" title="' + esc(sd.desc) + '"><input type="checkbox" data-exam-sg="' + ex.id + ':' + s.id + '"' + (on ? ' checked' : '') + '> ' + esc(sd.title) + '</label>';
                  }).join("") +
                '</div>' +
              '</div>' +

              '<div class="field-group">' +
                '<div class="field-row" style="justify-content:space-between;margin-bottom:4px;">' +
                  '<label class="field-label">错在哪，后来怎么改的？</label>' +
                  '<label class="badge" style="cursor:pointer;"><input type="checkbox" data-exam-flag="' + ex.id + ':nextDayFixed"' + (rec.nextDayFixed ? ' checked' : '') + '> 第二天已独立改完</label>' +
                '</div>' +
                '<textarea class="textarea" aria-label="' + esc(exd.name + ' 复盘笔记') + '" data-exam-field="' + ex.id + ':notes" placeholder="例如：封装方向画反了，第二天按手册重画并重跑检查">' + esc(rec.notes) + '</textarea>' +
              '</div>' +
            '</div>'
          ) : '') +
        '</div>'
      );
    }).join("");

    var filteredMistakes = state.mistakes.filter(function (mk) {
      var topicOk = ui.mistakeFilter === "all" || mk.topicId === ui.mistakeFilter;
      var reviewOk = !ui.mistakeOnlyUnmastered || !mk.mastered;
      return topicOk && reviewOk;
    });

    var strategy =
      '<div class="header-controls">' +
        '<label class="field-label" for="select-fuse-override">预研安排</label>' +
        '<select id="select-fuse-override" class="select select-sm" title="改回自动后会按模考 1 原成绩重新判断，不会自动判为通过">' +
          '<option value="auto"' + (state.fuseOverride === "auto" ? " selected" : "") + '>按模考 1 结果安排</option>' +
          '<option value="force_trip"' + (state.fuseOverride === "force_trip" ? " selected" : "") + '>我决定取消预研，把 6 小时留给蓝桥</option>' +
        '</select>' +
      '</div>';
    var papers =
      '<section class="exam-list">' +
        '<div class="card-header exam-tools">' +
          '<h2 class="card-title">' + (phoneScreen.matches ? '标为已考' : '选择练习') + ' <span class="badge badge-mono">已考 ' +
            m.examsDone + '/' + m.examsTotal + ' 场</span></h2>' +
          '<div class="field-row">' +
            '<button type="button" class="btn btn-secondary btn-sm" data-jump-exam="ex_m1">模考 1</button>' +
            '<button type="button" class="btn btn-secondary btn-sm" data-jump-exam="ex_m2">模考 2</button>' +
            '<button type="button" class="btn btn-ghost btn-sm" data-jump=".submit-guard">交卷自查</button>' +
            '<button type="button" class="btn btn-ghost btn-sm" data-jump=".mistakes">错题本</button>' +
          '</div>' +
        '</div>' +
        examListHtml +
      '</section>';
    var guard =
      '<section class="card submit-guard" style="align-self:start;border-color:' + (qsgDone === 6 ? 'var(--success-border)' : 'var(--danger-border)') + ';">' +
        '<div class="card-header">' +
          '<h2 class="card-title" style="color:' + (qsgDone === 6 ? 'var(--success-text)' : 'var(--danger-text)') + ';">交卷前自查（练习用）</h2>' +
          '<button id="btn-reset-qsg" class="btn btn-ghost btn-sm" type="button" aria-label="清空通用交卷前自查">清空这份自查</button>' +
        '</div>' +
        '<p class="card-sub" style="margin:-6px 0 10px;">仅用于练习核对，不会写入任何场次。要计入模考成绩，请填写对应场次里的检查表。</p>' +
        '<div class="check-list">' +
          DATA.submitGuardSteps.map(function (s) {
            var sd = submitGuardDisplay(s);
            var on = !!qsg[s.id];
            return (
              '<label class="check-item' + (on ? ' is-done' : '') + '" style="cursor:pointer;">' +
                '<input type="checkbox" data-qsg-id="' + s.id + '" aria-label="' + esc("练习自查：" + sd.title) + '"' + (on ? ' checked' : '') + '>' +
                '<div class="check-body">' +
                  '<div class="check-title">' + esc(sd.title) + '</div>' +
                  '<div class="check-desc">' + esc(sd.desc) + '</div>' +
                '</div>' +
              '</label>'
            );
          }).join("") +
        '</div>' +
        '<div style="margin-top:12px;">' +
          (qsgDone === 6
            ? '<div class="banner banner-ok" style="padding:8px 12px;">自查 6 项已完成（这里不代交试卷，也不代表官方评分通过）</div>'
            : '<div class="banner banner-danger" style="padding:8px 12px;">还差 ' + (6 - qsgDone) + ' 项，请先检查后再交卷</div>') +
        '</div>' +
      '</section>';
    var rubric =
      '<section class="card">' +
        '<div class="card-header">' +
          '<h2 class="card-title">蓝桥常考的 6 类知识点</h2>' +
          '<span class="card-sub">点按钮更新复习进度（学习建议，含 2 处易错提醒）</span>' +
        '</div>' +
        '<div class="grid-3">' +
          DATA.rubricTopics.map(function (r) {
            var lv = state.rubricMastery[r.id] || "unread";
            var lvLabel = lv === "mastered" ? "能独立做" : (lv === "reviewed" ? "学过一遍" : "还没学");
            var lvCls = lv === "mastered" ? "badge-success" : (lv === "reviewed" ? "badge-primary" : "");
            return (
              '<div class="rubric-card">' +
                '<div class="card-header" style="margin-bottom:0;">' +
                  '<span style="font-weight:600;font-size:13.5px;">' + esc(r.num + ". " + r.title) + '</span>' +
                  '<button type="button" class="badge ' + lvCls + '" data-rubric-cycle="' + r.id + '" style="cursor:pointer;" title="点按钮更新复习进度">' + lvLabel + '</button>' +
                '</div>' +
                '<div style="font-size:12.5px;color:var(--ink-muted);line-height:1.5;">' + esc(r.points) + '</div>' +
                (r.correction ? '<div class="rubric-correction">易错提醒：' + esc(r.correction.replace(/^纠偏：/, "")) + '</div>' : '') +
              '</div>'
            );
          }).join("") +
        '</div>' +
      '</section>';
    var mistakeFilters =
      '<div class="filter-tabs">' +
        '<button type="button" class="tab-btn' + (ui.mistakeFilter === "all" ? " active" : "") + '" data-mk-filter="all">全部</button>' +
        DATA.rubricTopics.map(function (r) {
          return '<button type="button" class="tab-btn' + (ui.mistakeFilter === r.id ? " active" : "") + '" data-mk-filter="' + r.id + '">' + esc(r.num + "." + r.title.split("/")[0].trim()) + '</button>';
        }).join("") +
        (!phoneScreen.matches ? '<button type="button" class="btn ' + (ui.mistakeOnlyUnmastered ? 'btn-primary' : 'btn-secondary') + ' btn-sm" id="btn-mk-unmastered">' + (ui.mistakeOnlyUnmastered ? '只看未掌握 ✓' : '待复习') + '</button>' : '') +
      '</div>';
    var mistakes =
      '<section class="card mistakes">' +
        '<div class="card-header">' +
          '<h2 class="card-title">错题本 <span class="badge badge-mono">' + state.mistakes.length + ' 条</span></h2>' +
          (phoneScreen.matches ? phoneFold("mistake-filter", ui.mistakeFilter === "all" ? "按知识点筛选" : "筛选 · " + (TOPIC_ID_TO_LABEL[ui.mistakeFilter] || "全部"), mistakeFilters) : '<span id="mistake-feedback" class="action-result" role="status"></span>') +
        '</div>' +
        '<div class="field-row mistake-fields" style="margin-bottom:8px;">' +
          '<select id="mk-topic" aria-label="错题分类" class="select select-sm">' +
            DATA.rubricTopics.map(function (r) {
              return '<option value="' + r.id + '">' + esc(r.num + ". " + r.title) + '</option>';
            }).join("") +
          '</select>' +
          '<input id="mk-title" aria-label="哪里做错了？" class="input input-sm" type="text" placeholder="哪里做错了？（例如：比较器误用虚短）">' +
          '<input id="mk-reason" aria-label="下次怎么检查？" class="input input-sm" type="text" placeholder="下次怎么检查？（例如：先确认有没有负反馈）">' +
          '<button id="btn-add-mistake" class="btn btn-primary btn-sm" type="button">保存错题</button>' +
        '</div>' +
        (phoneScreen.matches ? '<div id="mistake-feedback" class="action-result" role="status"></div>' : '<div class="desk-mistake-filters" style="margin-bottom:10px;">' + mistakeFilters + '</div>') +
        (filteredMistakes.length === 0
          ? '<div class="empty-state">这类还没有错题' + ((ui.mistakeFilter !== "all" || ui.mistakeOnlyUnmastered) ? ' · <button type="button" class="btn btn-ghost btn-sm" data-mk-reset-filter="true">查看全部</button>' : '，在上方记下第一道吧。') + '</div>'
          : '<div class="check-list">' + filteredMistakes.map(function (mk) {
              var topic = DATA.rubricTopics.filter(function (r) { return r.id === mk.topicId; })[0];
              var topicTxt = topic ? (topic.num + "." + topic.title) : (mk.rawTopic ? ("分类待确认：" + mk.rawTopic) : "未识别类别");
              return (
                '<div class="check-item' + (mk.mastered ? ' is-done' : '') + '" data-mistake-id="' + esc(mk.id) + '">' +
                  '<input type="checkbox" aria-label="' + esc("我已掌握：" + mk.title) + '" title="勾选已掌握后仍会保留记录" data-mk-toggle="' + esc(mk.id) + '"' + (mk.mastered ? ' checked' : '') + '>' +
                  '<div class="check-body">' +
                    '<div class="check-title">' +
                      '<span class="badge ' + (topic ? '' : 'badge-warn') + '" style="margin-right:6px;">' + esc(topicTxt) + '</span>' +
                      esc(mk.title) +
                    '</div>' +
                    (mk.reason ? '<div class="check-desc">下次检查：' + esc(mk.reason) + '</div>' : '') +
                  '</div>' +
                  '<button class="btn btn-ghost btn-sm" data-mk-del="' + esc(mk.id) + '" type="button" title="只从本机移除，不删除飞书原记录" aria-label="' + esc("从本机移除错题：" + mk.title) + '">移除</button>' +
                '</div>'
              );
            }).join("") + '</div>') +
      '</section>';

    if (phoneScreen.matches) {
      var gate = phoneFold("fuse", "模考 1 与预研 · " + fuseLabel(m), strategy + examFuseBanner(m));
      return phonePanels("考场功能", ui.phonePanel.exams || "papers", [
        { id: "papers", label: "真题模考", html: gate + papers + topicArchive() },
        { id: "mistakes", label: "错题本", html: mistakes + phoneFold("rubric", "蓝桥常考的 6 类知识点", rubric) },
        { id: "guard", label: "交卷自查", html: guard }
      ]);
    }
    var deskPane = ui.deskExamPane || "papers";
    var deskStrategyFold =
      '<details class="details-box desk-fuse-strategy" data-fold="desk-fuse-strategy">' +
        '<summary><span>预研安排 · ' + esc(fuseLabel(m)) + '</span><span class="card-sub">按模考 1 结果或手动调整</span></summary>' +
        strategy +
      '</details>';
    var deskExamHeaderTabs =
      '<div class="desk-exam-tabs" role="group" aria-label="真题与错题分区">' +
        '<button type="button" class="tab-btn' + (deskPane === "papers" ? " active" : "") + '" data-desk-exam-pane="papers" aria-pressed="' + (deskPane === "papers") + '">真题与模考（已考 ' + m.examsDone + '/' + m.examsTotal + '）</button>' +
        '<button type="button" class="tab-btn' + (deskPane === "mistakes" ? " active" : "") + '" data-desk-exam-pane="mistakes" aria-pressed="' + (deskPane === "mistakes") + '">错题本（' + state.mistakes.length + ' 条）</button>' +
        '<button type="button" class="tab-btn' + (deskPane === "guard" ? " active" : "") + '" data-desk-exam-pane="guard" aria-pressed="' + (deskPane === "guard") + '">交卷自查（' + qsgDone + '/6）</button>' +
      '</div>';

    return (
      '<div class="view-header">' +
        '<div class="desk-title-copy">' +
          '<h1 class="view-title">真题、模考与错题 <span class="song-seal" aria-hidden="true">试剑</span></h1>' +
          '<p class="view-sub">选一场练习，记成绩、检查交卷或整理错题。</p>' +
        '</div>' +
        '<div class="header-controls">' +
          '<button type="button" class="btn btn-secondary btn-sm" data-jump-exam="ex_m1">模考 1</button>' +
          '<button type="button" class="btn btn-secondary btn-sm" data-jump-exam="ex_m2">模考 2</button>' +
          '<button type="button" class="btn btn-ghost btn-sm" data-jump="#exam-rules-box">评分说明</button>' +
        '</div>' +
      '</div>' +
      deskExamHeaderTabs +
      '<div class="desk-pane-body" data-desk-pane-body="papers"' + (deskPane === "papers" ? '' : ' hidden') + '>' +
        examFuseBanner(m) +
        deskStrategyFold +
        '<div class="desk-exam-split">' +
          papers +
          '<div id="desk-exam-detail" class="card desk-exam-detail" hidden></div>' +
        '</div>' +
        '<details id="exam-rules-box" class="details-box" data-fold="exam-rules"><summary><span>查看题型和评分说明</span><span class="card-sub">第 18 届蓝桥杯 · 嘉立创 EDA 专业版 V4</span></summary><p class="muted" style="margin:0;font-size:13px;">参考当前模板说明：蓝桥杯使用嘉立创 EDA 专业版 V4，客观题占 15%（不定项选错不得分），设计题占 85%（机阅加人工复核），成图电子赛为 180 分钟四层板闭卷。以当年主办方正式通知为准；此处 270+30 分钟与客观题 12/15 分为个人训练规则。</p></details>' +
        topicArchive() +
      '</div>' +
      '<div class="desk-pane-body" data-desk-pane-body="mistakes"' + (deskPane === "mistakes" ? '' : ' hidden') + '>' +
        mistakes +
        '<details class="details-box" data-fold="desk-rubric"><summary><span>蓝桥常考的 6 类知识点</span><span class="card-sub">展开查看考点、易错提醒与复习进度</span></summary>' + rubric + '</details>' +
      '</div>' +
      '<div class="desk-pane-body" data-desk-pane-body="guard"' + (deskPane === "guard" ? '' : ' hidden') + '>' +
        guard +
      '</div>'
    );
  }

  /* ---------- View 4: V2.0 6h Pre-Research ---------- */

  function renderV2View(state, m) {
    var doneCount = DATA.v2Tasks.filter(function (t) { return !!(state.v2Tasks[t.id] && state.v2Tasks[t.id].done); }).length;
    var locked = !m.fuse.v2Unlocked;
    var canLogMore = m.fuse.v2Unlocked && m.v2Remaining > 0;
    var fd = describeFuseDetail(m);
    var inW6 = !!(m.accountingWeek && m.accountingWeek.id === "w6");
    var v2TargetDate = inW6 ? m.effDate : "2027-02-14";
    var v2TargetZh = formatZhDate(v2TargetDate);
    var remMin = Math.round(m.v2Remaining * 60);

    var statusActionLabel = m.fuse.v2Cancelled
      ? "查看取消原因"
      : (m.fuse.status === "incomplete" ? "补填模考 1" : (locked ? "查看模考 1" : "看模考结果"));

    var v2TasksHtml =
      '<div class="card">' +
        '<div class="card-header">' +
          '<h2 class="card-title">第 6 周的 5 项检查（合计最多 6 小时）</h2>' +
          '<span class="card-sub">先独立讲清一个降压电路；' + (locked && !m.fuse.v2Cancelled ? '未开放前仍可记笔记，勾选完成和记时需模考 1 通过。' : '每项预计时长供参考。') + '</span>' +
        '</div>' +
        '<div class="check-list">' +
          DATA.v2Tasks.map(function (t, idx) {
            var td = v2TaskDisplay(t);
            var rec = state.v2Tasks[t.id] || { done: false, note: "" };
            var quickLogControl = "";
            if (canLogMore) {
              if (m.v2Remaining >= 0.5) {
                quickLogControl =
                  '<div class="v2-quicklog-box">' +
                    '<button class="btn btn-secondary btn-sm" data-v2-quicklog="' + t.id + '" data-v2-hours="0.5" data-v2-date="' + esc(v2TargetDate) + '" type="button">' +
                      (inW6 ? ('给 ' + esc(v2TargetZh) + ' 记 30 分钟') : '补记 30 分钟到 2 月 14 日') +
                    '</button>' +
                    (!inW6 ? '<span class="muted" style="font-size:11.5px;">将补记到 2 月 14 日</span>' : '') +
                  '</div>';
              } else {
                quickLogControl = '<span class="badge badge-warn">还可记 ' + remMin + ' 分钟，请手动填时长</span>';
              }
            }
            var noteInputHtml =
              '<textarea class="textarea" style="min-height:56px;" aria-label="' + esc(td.title + '笔记') + '" data-v2-note="' + t.id + '" placeholder="检查了什么？结论和依据是什么？（例如：已统一安全拔销说明；已手算 TPS54302 88.7k/12k 反馈分压）"' + (m.fuse.v2Cancelled ? ' disabled' : '') + '>' + esc(rec.note) + '</textarea>';
            var noteBlock = phoneScreen.matches
              ? phoneFold("risk-" + t.id, rec.note ? "查看笔记" : "检查要求与笔记", '<p class="check-desc">' + esc(td.detail) + '</p>' + noteInputHtml)
              : '<details class="details-box desk-v2-note-fold" data-fold="desk-v2-note-' + esc(t.id) + '">' +
                  '<summary><span>' + (rec.note ? '查看笔记' : '记录结论') + '</span><span class="card-sub">' + (rec.note ? '已有笔记' : '可先写笔记') + '</span></summary>' +
                  noteInputHtml +
                '</details>';
            return (
              '<div class="check-item v2-item' + (rec.done ? ' is-done' : '') + (m.fuse.v2Cancelled ? ' is-cancelled' : '') + '">' +
                '<div class="v2-item-head">' +
                  '<label class="v2-item-label">' +
                    '<input type="checkbox" data-v2-done="' + t.id + '"' + (rec.done ? ' checked' : '') + (locked ? ' disabled' : '') + '>' +
                    '<div class="check-body">' +
                      '<div class="check-title">' + '①②③④⑤'.charAt(idx) + ' ' + esc(td.title) + ' <span class="badge badge-mono" style="margin-left:6px;">预计 ' + t.hours + ' 小时</span></div>' +
                      (phoneScreen.matches ? '' : '<div class="check-desc">' + esc(td.detail) + '</div>') +
                    '</div>' +
                  '</label>' +
                  quickLogControl +
                '</div>' +
                noteBlock +
              '</div>'
            );
          }).join("") +
        '</div>' +
      '</div>';

    var v2SpecsTable =
      '<div class="table-wrap">' +
        '<table class="data-table v2-specs-table">' +
          '<thead><tr><th>原文位置</th><th>哪里不一致</th><th>需要确认什么</th></tr></thead>' +
          '<tbody>' +
            '<tr><td class="mono">§1 L39 / §5.1 L272</td><td>已改为 ¥0 3P 短接拔销（J_STOP），替代蘑菇头急停与钥匙</td><td>统一保留安全拔销说明，避免新旧两套机械件混写</td></tr>' +
            '<tr><td class="mono">§3.1 L111 / §8 L358</td><td>仍残留“串接 NC 急停 + RUN 钥匙 + 动力硬停辅助触点”与“测拔钥匙/硬停”</td><td>明确区分：安全拔销只撤销驱动许可（滑行停机），不能物理切断动力电源</td></tr>' +
            '<tr><td class="mono">§7.1 L327–332</td><td>保留 5 项制板前实物检查项（真车架/驱动睡眠态/开关孔距/CubeMX/制造包）</td><td>3 月 1–7 日回校只核对车队平台是否真用 F407，3 月 1 日至 4 月 11 日不制板，4 月 12 日后再评估</td></tr>' +
          '</tbody>' +
        '</table>' +
      '</div>';

    if (phoneScreen.matches) {
      return (
        '<div class="view-header">' +
          '<div class="desk-title-copy">' +
            '<h1 class="view-title">V2.0 主控板预研 <span class="song-seal" aria-hidden="true">格物</span></h1>' +
          '</div>' +
          '<div class="header-controls">' +
            '<span class="badge ' + (m.v2OverCap > 0 ? 'badge-danger' : 'badge-warn') + ' badge-mono">实投 ' + m.v2RawLogged + ' h · 计入 ' + m.v2CountableLogged + '/6 h · 剩 ' + m.v2Remaining + ' h</span>' +
            '<span class="badge badge-mono">已完成 ' + doneCount + '/5 项</span>' +
          '</div>' +
        '</div>' +
        '<div class="banner ' + (fd.tone === 'danger' ? 'banner-danger' : (fd.tone === 'ok' ? 'banner-ok' : 'banner-warn')) + '">' +
          '<div><strong>' + esc(fd.title) + '</strong> · ' + esc(fd.sideDesc) +
            '<br>寒假不出整板生产文件，不提前买剩余物料。3 月 1 日至 4 月 11 日不下单制板、不焊接调试。</div>' +
          '<button class="btn btn-secondary btn-sm" data-jump-exam="ex_m1" type="button">' + esc(statusActionLabel) + '</button>' +
        '</div>' +
        (m.v2OverCap > 0 ? '<div class="banner banner-danger"><div><strong>已超出 ' + m.v2OverCap + ' 小时，不能再记预研时间，原记录保留</strong>。</div></div>' : '') +
        '<div id="v2-feedback" class="action-result" role="status"></div>' +
        v2TasksHtml +
        phoneFold("specs", "制板前要核对的问题", '<div class="card card-compact">' + v2SpecsTable + '</div>')
      );
    }

    var v2SideCard =
      '<aside class="desk-v2-side">' +
        '<div class="desk-v2-kpis">' +
          '<div class="kpi-tile" title="含计划外与第 6 周全部预研记录"><div class="kpi-label">实际用了</div><div class="kpi-value mono">' + m.v2RawLogged + ' <span style="font-size:12px;color:var(--ink-subtle);">小时</span></div></div>' +
          '<div class="kpi-tile" title="计入 140 小时目标的预研时长"><div class="kpi-label">计入目标</div><div class="kpi-value accent mono">' + m.v2CountableLogged + ' <span style="font-size:12px;color:var(--ink-subtle);">/ 6 h</span></div></div>' +
          '<div class="kpi-tile"><div class="kpi-label">可再记</div><div class="kpi-value ' + (m.v2Remaining === 0 ? 'warn' : 'ok') + ' mono">' + m.v2Remaining + ' <span style="font-size:12px;color:var(--ink-subtle);">小时</span></div></div>' +
          '<div class="kpi-tile"><div class="kpi-label">已完成</div><div class="kpi-value mono">' + doneCount + ' <span style="font-size:12px;color:var(--ink-subtle);">/ 5 项</span></div></div>' +
        '</div>' +
        '<div class="card card-compact">' +
          '<div class="card-header" style="margin-bottom:6px;"><h2 class="card-title">长期限制（始终有效）</h2></div>' +
          '<p class="muted" style="margin:0;font-size:12.5px;line-height:1.55;">寒假不出整板生产文件，不提前买剩余物料。<strong>3 月 1 日至 4 月 11 日不下单制板、不焊接调试</strong>，4 月 12 日起再评估。</p>' +
        '</div>' +
      '</aside>';

    return (
      '<div class="view-header">' +
        '<div class="desk-title-copy">' +
          '<h1 class="view-title">V2.0 主控板预研 <span class="song-seal" aria-hidden="true">格物</span></h1>' +
          '<p class="view-sub">先看模考 1 结果。寒假只核对关键问题，不交付整板（STM32F407VGT6 · 上限 6 小时）。</p>' +
        '</div>' +
        '<div class="header-controls">' +
          '<button class="btn ' + (locked ? 'btn-primary' : 'btn-secondary') + ' btn-sm" data-jump-exam="ex_m1" type="button">' + esc(statusActionLabel) + '</button>' +
        '</div>' +
      '</div>' +
      '<div class="banner ' + (fd.tone === 'danger' ? 'banner-danger' : (fd.tone === 'ok' ? 'banner-ok' : 'banner-warn')) + '">' +
        '<div><strong>' + esc(fd.title) + '</strong>：' + esc(fd.detail) + '</div>' +
      '</div>' +
      (m.v2OverCap > 0 ? '<div class="banner banner-danger"><div><strong>已超出 ' + m.v2OverCap + ' 小时，不能再记预研时间，原记录保留</strong>（实际已用 ' + m.v2RawLogged + ' 小时，请把精力拉回蓝桥电路设计与 STM32 练习）。</div></div>' : '') +
      '<div id="v2-feedback" class="action-result" role="status"></div>' +
      '<div class="desk-v2-main">' +
        v2TasksHtml +
        v2SideCard +
      '</div>' +
      '<details class="details-box" data-fold="desk-v2-specs">' +
        '<summary><span>制板前要核对的问题</span><span class="badge badge-danger">制板前必须确认</span></summary>' +
        v2SpecsTable +
      '</details>'
    );
  }

  /* ---------- View 5: 2027 Annual Roadmap & GPA Redline ---------- */

  function renderRoadmapView(state, m) {
    var gpaRaw = DATA.gpaLevels.filter(function (g) { return g.id === state.gpaLevel; })[0] || DATA.gpaLevels[0];
    var gpaObj = gpaDisplay(gpaRaw);
    var dec = state.summerDecision;
    var mwDone = DATA.marchWeek1Checklist.filter(function (x) { return !!state.marchWeek1[x.id]; }).length;
    var subRules = DISPLAY_SUBTRACTION;

    var gpaCardHtml =
      '<section class="card desk-gpa-card">' +
        '<div class="card-header">' +
          '<h2 class="card-title">根据课业调整竞赛时间</h2>' +
          '<span id="gpa-feedback" class="action-result" role="status"></span>' +
        '</div>' +
        (phoneScreen.matches ? '<p class="card-sub">参考 2026 年规则（按当年通知复核）：不挂科、无补考重修、四级 ≥425、均学分绩前 50%。</p>' : '') +
        '<div class="check-list desk-gpa-options" style="margin-bottom:12px;">' +
          DATA.gpaLevels.map(function (g) {
            var gd = gpaDisplay(g);
            var sel = state.gpaLevel === g.id;
            var bCls = g.tone === "ok" ? "badge-success" : (g.tone === "warn" ? "badge-warn" : "badge-danger");
            return (
              '<button type="button" class="gpa-option' + (sel ? ' selected' : '') + '" data-gpa-level="' + g.id + '">' +
                '<span>' + esc(gd.label) + '</span>' +
                '<span class="badge ' + bCls + '">' + esc(gd.cap) + '</span>' +
              '</button>'
            );
          }).join("") +
        '</div>' +
        '<div class="banner ' + (gpaObj.tone === "ok" ? "banner-ok" : (gpaObj.tone === "warn" ? "banner-warn" : "banner-danger")) + '">' +
          '<div><strong>本周建议：</strong>' + esc(gpaObj.action) + '</div>' +
        '</div>' +
      '</section>';

    var marchSummerCardHtml =
      '<section class="card">' +
        '<div class="card-header">' +
          '<h2 class="card-title">返校第一周要确认的 4 件事</h2>' +
          '<span class="badge badge-mono">' + mwDone + '/' + DATA.marchWeek1Checklist.length + '</span>' +
        '</div>' +
        '<div class="check-list" style="margin-bottom:12px;">' +
          DATA.marchWeek1Checklist.map(function (item) {
            var on = !!state.marchWeek1[item.id];
            return (
              '<label class="check-item' + (on ? ' is-done' : '') + '" style="cursor:pointer;">' +
                '<input type="checkbox" data-mw-id="' + item.id + '"' + (on ? ' checked' : '') + '>' +
                '<div class="check-body"><div class="check-title" style="font-size:13px;">' + esc(item.text) + '</div></div>' +
              '</label>'
            );
          }).join("") +
        '</div>' +
        '<div class="divider"></div>' +
        '<div class="grid-2" style="margin-top:10px;gap:8px;">' +
          '<div class="field-group">' +
            '<label for="dec-stage" class="field-label">暑期比赛选好了吗？</label>' +
            '<select id="dec-stage" class="select select-sm">' +
              '<option value="undecided"' + (dec.stage === "undecided" ? " selected" : "") + '>还没选，先练基础</option>' +
              '<option value="preliminary"' + (dec.stage === "preliminary" ? " selected" : "") + '>3 月底有了初选</option>' +
              '<option value="locked"' + (dec.stage === "locked" ? " selected" : "") + '>4 月底已确定</option>' +
            '</select>' +
          '</div>' +
          '<div class="field-group">' +
            '<label for="dec-choice" class="field-label">暑假主攻哪项团队赛？</label>' +
            '<select id="dec-choice" class="select select-sm" title="智能车或全国电赛选一项">' +
              '<option value=""' + (dec.choice === "" ? " selected" : "") + '>等组队情况确认后再选</option>' +
              '<option value="smartcar"' + (dec.choice === "smartcar" ? " selected" : "") + '>全国大学生智能汽车竞赛（第 22 届）</option>' +
              '<option value="nuedc"' + (dec.choice === "nuedc" ? " selected" : "") + '>全国大学生电子设计竞赛（当年有全国赛）</option>' +
            '</select>' +
          '</div>' +
        '</div>' +
        '<div class="field-group" style="margin-top:8px;">' +
          '<label for="dec-v2" class="field-label">4 月 12 日后是否制板？（仅记录个人意见）</label>' +
          '<select id="dec-v2" class="select select-sm">' +
            '<option value="pending"' + (dec.v2AfterApril === "pending" ? " selected" : "") + '>4 月 11 日前不制板，4 月 12 日后再评估</option>' +
            '<option value="approve"' + (dec.v2AfterApril === "approve" ? " selected" : "") + '>复核通过，先完成制板前检查</option>' +
            '<option value="defer_summer"' + (dec.v2AfterApril === "defer_summer" ? " selected" : "") + '>暑假再评估（优先保成图、国赛和期末）</option>' +
          '</select>' +
        '</div>' +
        '<div class="field-group" style="margin-top:8px;">' +
          '<label for="dec-note" class="field-label">组队和车队情况</label>' +
          '<textarea id="dec-note" class="textarea" style="min-height:54px;" placeholder="记录车队第 22 届组别、老师建议、电赛队友情况…">' + esc(dec.note) + '</textarea>' +
        '</div>' +
      '</section>';

    var dropRulesHtml =
      '<div class="grid-2">' +
        '<section class="card">' +
          '<div class="card-header"><h2 class="card-title" style="color:var(--danger-text);">寒假先搁置的事项</h2></div>' +
          '<ul class="phase-bullets">' +
            subRules.winterDrop.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join("") +
          '</ul>' +
        '</section>' +
        '<section class="card">' +
          '<div class="card-header"><h2 class="card-title" style="color:var(--danger-text);">3 月至 4 月 11 日的限制</h2></div>' +
          '<ul class="phase-bullets">' +
            subRules.marchDrop.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join("") +
          '</ul>' +
        '</section>' +
      '</div>';

    var calendarSectionHtml =
      '<section id="roadmap-calendar">' +
        '<div class="card-header" style="margin-bottom:10px;">' +
          '<h2 class="card-title">2027 比赛日历</h2><span class="card-sub">计划更新于 2026 年 12 月 26 日，日期以主办方通知为准</span>' +
        '</div>' +
        '<div class="timeline-grid">' +
          DATA.annualPhases.map(function (p, idx) {
            var pd = phaseDisplay(p, m);
            var badgeCls = p.tone === "red" ? "badge-danger" : (p.tone === "blue" ? "badge-primary" : (p.tone === "amber" ? "badge-warn" : ""));
            var steps =
              '<ul class="phase-bullets">' +
                pd.bullets.map(function (b) { return '<li>' + esc(b) + '</li>'; }).join("") +
              '</ul>';
            if (phoneScreen.matches) return phoneFold("phase-" + idx, pd.period + " · " + pd.title,
              '<span class="badge ' + badgeCls + '">' + esc(pd.tag) + '</span>' + steps);
            return (
              '<div class="phase-card tone-' + p.tone + '">' +
                '<div class="field-row" style="justify-content:space-between;">' +
                  '<span class="mono" style="font-size:12px;font-weight:600;color:var(--ink);">' + esc(pd.period) + '</span>' +
                  '<span class="badge ' + badgeCls + '">' + esc(pd.tag) + '</span>' +
                '</div>' +
                '<div style="font-size:14px;font-weight:600;color:var(--ink);">' + esc(pd.title) + '</div>' +
                '<details class="details-box desk-phase-fold" data-fold="desk-phase-' + esc(p.id) + '">' +
                  '<summary><span>查看安排</span></summary>' +
                  steps +
                '</details>' +
              '</div>'
            );
          }).join("") +
        '</div>' +
      '</section>';

    if (phoneScreen.matches) {
      return (
        '<div class="view-header">' +
          '<div class="desk-title-copy"><h1 class="view-title">全年赛程与学业安排 <span class="song-seal" aria-hidden="true">宏图</span></h1></div>' +
          '<div class="header-controls">' +
            '<span class="badge ' + (gpaObj.tone === "ok" ? "badge-success" : (gpaObj.tone === "warn" ? "badge-warn" : "badge-danger")) + '">本周建议投入：' + esc(gpaObj.cap) + '</span>' +
            '<button type="button" class="btn btn-secondary btn-sm" data-jump=".gpa-option.selected">按课程情况调整</button>' +
          '</div>' +
        '</div>' +
        calendarSectionHtml +
        '<div class="grid-2">' + gpaCardHtml + phoneFold("summer", "返校第一周核对与暑期选择 · " + mwDone + "/" + DATA.marchWeek1Checklist.length, marchSummerCardHtml) + '</div>' +
        phoneFold("rules", "这段时间先不做什么", dropRulesHtml)
      );
    }

    return (
      '<div class="view-header">' +
        '<div class="desk-title-copy">' +
          '<h1 class="view-title">全年赛程与学业安排 <span class="song-seal" aria-hidden="true">宏图</span></h1>' +
          '<p class="view-sub">根据课程情况，决定这周能花多少时间准备比赛 · 当前建议：<strong>' + esc(gpaObj.cap) + '</strong></p>' +
        '</div>' +
        '<div class="header-controls">' +
          '<button type="button" class="btn btn-primary btn-sm" data-jump=".gpa-option.selected">按课程情况调整</button>' +
          '<button type="button" class="btn btn-secondary btn-sm" data-jump="#roadmap-calendar">看近期比赛</button>' +
          '<button type="button" class="btn btn-ghost btn-sm" data-jump="#gpa-basis-box">查看计划依据</button>' +
        '</div>' +
      '</div>' +
      '<div class="desk-roadmap-top">' +
        gpaCardHtml +
        marchSummerCardHtml +
      '</div>' +
      calendarSectionHtml +
      '<details id="gpa-basis-box" class="details-box" data-fold="gpa-basis">' +
        '<summary><span>先保课程成绩 · 查看计划依据</span><span class="card-sub">参考 2026 年规则，按当年学校通知复核</span></summary>' +
        '<p class="muted" style="margin:0;font-size:13px;">参考 2026 年学校细则口径（实际请按当年学校通知复核，不作资格保证）：保持零挂科、无补考重修、英语四级 ≥425、均学分绩（绩点，权重 1.0）排名前 50%；同级别省奖不叠加，课程成绩始终排在比赛前面。</p>' +
      '</details>' +
      '<details class="details-box" data-fold="desk-roadmap-drop">' +
        '<summary><span>这段时间先不做什么</span><span class="card-sub">寒假先搁置的事项与 3 月至 4 月 11 日限制</span></summary>' +
        dropRulesHtml +
      '</details>'
    );
  }

  /* ---------- View 6: Feishu 6-Table Sync First, Report Push Second ---------- */

  function buildFeishuReport(kind, state, m) {
    var w = m.currentWeek;
    var wd = weekDisplay(w);
    var noteObj = state.dailyNotes[m.effDate] || { win: "", blocker: "" };
    var tb = m.todayBreakdown;
    var fd = describeFuseDetail(m);
    var dateShort = formatZhDate(m.effDate);

    if (kind === "fuse") {
      var m1 = state.exams.ex_m1;
      var totalMin = (Number(m1.bodyMinutes) || 0) + (Number(m1.checkMinutes) || 0);
      var color = m.fuse.status === "tripped" ? "red" : (m.fuse.status === "passed" ? "green" : "orange");
      var lines = [
        "**模考 1 结果**：" + fd.title,
        "**用时、得分和交卷检查**：设计 `" + (m1.bodyMinutes == null ? "-" : m1.bodyMinutes) + " 分钟` + 检查 `" + (m1.checkMinutes == null ? "-" : m1.checkMinutes) + " 分钟`（合计 `" + totalMin + " 分钟`）｜客观题 `" + (m1.objectiveScore == null ? "-" : m1.objectiveScore) + "/15`｜本场交卷检查 `" + m.fuse.submitCount + "/6`",
        "**各方向目标时长**：蓝桥 `" + m.targetByTrack.lanqiao + " 小时` · STM32 `" + m.targetByTrack.stm32 + " 小时` · 成图 `" + m.targetByTrack.chengtu + " 小时` · V2.0 `" + m.targetByTrack.v2 + " 小时`"
      ];
      if (m.fuse.reasons.length) lines.push("**原因说明**：" + m.fuse.reasons.join("；"));
      if (m1.notes) lines.push("**模考复盘**：" + m1.notes);
      return {
        title: (m.fuse.status === "tripped" ? "预研安排变更" : "模考 1 结果") + " · " + dateShort,
        templateColor: color,
        markdown: lines.join("\n")
      };
    }

    if (kind === "weekly") {
      var wl = m.loggedByWeek[w.id];
      var wtc = m.weekTaskCounts[w.id] || { done: 0, total: 0 };
      var taskLines = w.tasks.map(function (t) {
        var st = (state.tasks[t.id] && state.tasks[t.id].status) || "todo";
        return (st === "independent" ? "[已完成]" : "[未完成]") + " (" + capDisplay(st).label + ") " + taskDisplayTitle(t);
      });
      return {
        title: wd.shortCode + " 本周总结（" + wd.dateLabel + "）",
        templateColor: "blue",
        markdown: [
          "**本周计入目标**：`" + wl.total + " / " + w.plannedHours + " 小时`（备用时间 `" + wl.buffer + " 小时`）｜ **本周独立完成**：`" + wtc.done + "/" + wtc.total + "` 项（按全部任务计）",
          "**140 小时总进度**：`" + m.committedLogged + " / 140 小时 (" + m.committedPct + "%)` ｜ **剩余备用时间**：`" + m.bufferRemaining + " 小时` ｜ **模考 1**：" + fd.shortLabel,
          "**本周任务（仅独立完成计入完成数）**：\n" + taskLines.join("\n")
        ].join("\n")
      };
    }

    return {
      title: dateShort + " 当日小结（" + displayPhaseText(m) + "）",
      templateColor: m.fuse.status === "tripped" ? "red" : "indigo",
      markdown: [
        "**记录日期**：`" + m.effDate + "` · `" + displayPhaseText(m) + "`（距 4 月 11 日蓝桥省赛还有 `" + m.daysToLanqiao + "` 天）",
        "**当日用时**：计入目标 `" + tb.committed + " 小时` · 备用时间 `" + tb.buffer + " 小时` ｜ **总进度**：`" + m.committedLogged + "/140 小时 (" + m.committedPct + "%)` ｜ **剩余备用时间**：`" + m.bufferRemaining + " 小时`",
        "**各方向用时**：蓝桥 `" + m.loggedByTrack.lanqiao + "/" + m.targetByTrack.lanqiao + " 小时` · STM32 `" + m.loggedByTrack.stm32 + "/" + m.targetByTrack.stm32 + " 小时` · 成图 `" + m.loggedByTrack.chengtu + "/" + m.targetByTrack.chengtu + " 小时` · V2.0 计入 `" + m.v2CountableLogged + "/" + m.targetByTrack.v2 + " 小时`",
        "**独立完成的任务**：`" + m.doneTasks + "/" + m.totalTasks + "` 项 ｜ **模考 1**：" + fd.shortLabel,
        "**完成内容**：" + (noteObj.win || "（未填写）"),
        "**明天先做什么**：" + (noteObj.blocker || "（无）")
      ].join("\n")
    };
  }

  /* Strictly sanitized 6-field teammate progress summary (NO mistakes, fuse details, personal URLs or paths) */
  function buildTeamDailySummary(state, m) {
    var effDate = m.effDate;
    var cfgTeam = (ui.feishu.config && ui.feishu.config.team) || {};
    var memberName = (state.teamProfile && state.teamProfile.memberName) || cfgTeam.memberName || "";

    // Infer today's primary track(s) from committed time logs
    var perTrack = {};
    var logNotes = [];
    state.timeLogs.forEach(function (log) {
      if (log.date !== effDate) return;
      var cls = S.classifyTimeLog(log, m.fuse);
      if (cls.kind !== "committed" && cls.kind !== "v2_w6_eligible") return;
      perTrack[log.track] = (perTrack[log.track] || 0) + (Number(log.hours) || 0);
      if (log.note && logNotes.length < 3) logNotes.push(log.note.trim());
    });
    var sortedTracks = Object.keys(perTrack).sort(function (a, b) { return perTrack[b] - perTrack[a]; });
    var defaultMainTrack = sortedTracks.length
      ? sortedTracks.slice(0, 2).map(function (tid) { return trackDisplay(tid).name; }).join(" + ")
      : ((m.currentWeek && m.currentWeek.trackPlan)
          ? Object.keys(m.currentWeek.trackPlan).filter(function (k) { return m.currentWeek.trackPlan[k] > 0; }).slice(0, 2).map(function (k) { return trackDisplay(k).short; }).join(" / ") || "综合练习"
          : "综合练习");

    var noteObj = state.dailyNotes[effDate] || { win: "", blocker: "" };
    var defaultSummary = (noteObj.win || "").trim() || (logNotes.length ? logNotes.join("；") : "");
    var defaultBlocker = (noteObj.blocker || "").trim();

    if (ui.teamDraftDate !== effDate) {
      ui.teamDraftDate = effDate;
      ui.teamDraftMainTrack = defaultMainTrack;
      ui.teamDraftSummary = defaultSummary;
      ui.teamDraftBlocker = defaultBlocker;
      ui.teamUserEdited = { mainTrack: false, summary: false, blocker: false };
    }

    return {
      memberName: memberName,
      date: effDate,
      mainTrack: ui.teamUserEdited.mainTrack ? ui.teamDraftMainTrack : defaultMainTrack,
      effectiveHours: m.todayBreakdown.committed,
      completedSummary: ui.teamUserEdited.summary ? ui.teamDraftSummary : defaultSummary,
      blocker: ui.teamUserEdited.blocker ? ui.teamDraftBlocker : defaultBlocker
    };
  }

  function renderTeamCardPreviewHtml(team) {
    var summaryText = team.completedSummary || "（未填写）";
    var blockerText = team.blocker || "暂无";
    var dateShort = formatZhDate(team.date);
    if (isPhoneClient()) {
      return '<div class="team-card-title"><span>' + esc(team.memberName || "待填名字") + ' · ' + esc(dateShort) +
        '</span><strong>' + team.effectiveHours + ' 小时</strong></div>' +
        '<div class="team-card-row"><span>方向</span><b>' + esc(team.mainTrack || "综合练习") + '</b></div>' +
        '<div class="team-card-row"><span>完成</span><b>' + esc(summaryText) + '</b></div>' +
        '<div class="team-card-row"><span>问题</span><b>' + esc(blockerText) + '</b></div>';
    }
    return (
      '<div class="team-card-title">发群预览 · ' + esc(team.memberName || "请先填写群里显示的名字") + ' · ' + esc(dateShort) + '</div>' +
      '<div class="team-card-meta">' +
        '<span>学习方向：<strong>' + esc(team.mainTrack || "综合练习") + '</strong></span>' +
        '<span>计入目标：<strong class="mono">' + team.effectiveHours + ' 小时</strong></span>' +
      '</div>' +
      '<div class="team-card-row"><strong>完成内容：</strong>' + esc(summaryText) + '</div>' +
      '<div class="team-card-row"><strong>遇到的问题：</strong>' + esc(blockerText) + '</div>' +
      '<div class="team-card-note">会发送昵称、日期、学习方向、计入时长、摘要和问题。草稿可能来自小结或前 3 条有效备注，发送前请自行检查个人信息和私密链接。</div>'
    );
  }

  function renderFeishuView(state, m) {
    var fs = ui.feishu;
    var cfg = fs.config || {};
    var cfgTeam = cfg.team || {};
    var repBase = buildFeishuReport(ui.feishuReportKind, state, m);
    var repDraftKey = m.effDate + ":" + ui.feishuReportKind;
    var repDraft = ui.reportDrafts[repDraftKey];
    var repTitle = (repDraft && typeof repDraft.title === "string") ? repDraft.title : repBase.title;
    var repMd = (repDraft && typeof repDraft.markdown === "string") ? repDraft.markdown : repBase.markdown;

    var team = buildTeamDailySummary(state, m);
    var busy = ui.feishuBusy || (!fs.loaded ? "refresh" : "");
    var activeChannel = cfg.defaultPushChannel || "webhook";
    var conflicts = (state.feishuSync && state.feishuSync.conflicts) || [];
    var cloudWeeks = (state.feishuSync && state.feishuSync.cloudWeeks) || null;
    var canSync = fs.available && !busy && fs.auth && fs.auth.userLoggedIn && cfg.baseBound && !cfg.configCorrupt;
    var channelReady = activeChannel === "webhook" ? fs.webhookReady : (fs.auth && fs.auth.userLoggedIn && cfg.chatConfigured);
    var teamChannel = cfgTeam.pushChannel === "lark_im" ? "lark_im" : "webhook";
    var teamChannelReady = teamChannel === "webhook" ? fs.teamWebhookReady : (fs.auth && fs.auth.userLoggedIn && cfgTeam.chatBound);
    var androidStatus = readAndroidNativeStatus();
    var useAndroidNative = !fs.available && !!androidStatus;
    var androidReady = useAndroidNative && !!androidStatus.webhookReady;
    var cloudReady = !useAndroidNative && hasCloudRelay();
    var useCloudForTeam = !fs.available && cloudReady;
    var canTeamDry = !busy && !cfg.configCorrupt && (fs.available || useAndroidNative || useCloudForTeam);
    var canTeamPush = !busy && !cfg.configCorrupt && ((fs.available && teamChannelReady) || androidReady || useCloudForTeam);

    var tablesReady = cfg.tablesReadyCount || 0;
    var tablesTotal = cfg.tablesTotalCount || 6;
    var verifyHasBad = Array.isArray(ui.feishuVerifyTables) && ui.feishuVerifyTables.some(function (t) { return !t.ok; });
    var personalStatusBadge = { cls: "badge-warn", text: "还没连接个人表格", tip: "发群无须先连接个人表格" };
    if (!fs.loaded) {
      personalStatusBadge = { cls: "", text: "检查中", tip: "正在检查连接状态" };
    } else if (cfg.configCorrupt) {
      personalStatusBadge = { cls: "badge-danger", text: "连接设置读取失败", tip: "请先检查设置，本机记录已保留" };
    } else if (!fs.available) {
      personalStatusBadge = { cls: "badge-warn", text: "未连上电脑端服务", tip: "在电脑桌面打开工作台才能同步个人表格" };
    } else if (!(fs.auth && fs.auth.userLoggedIn)) {
      personalStatusBadge = { cls: "badge-warn", text: "请先登录飞书", tip: "未登录飞书账号；只发群可用群机器人" };
    } else if (!cfg.baseBound) {
      personalStatusBadge = { cls: "badge-warn", text: "还没连接个人表格", tip: "发群无须先连接个人表格" };
    } else if (tablesReady < tablesTotal || verifyHasBad) {
      personalStatusBadge = { cls: "badge-warn", text: "连接不完整（已识别 " + tablesReady + "/" + tablesTotal + " 张表）", tip: "请展开下方检查缺项，完整连接前不显示绿色" };
    } else {
      personalStatusBadge = { cls: "badge-success", text: "已连接（已识别 " + tablesReady + "/" + tablesTotal + " 张表）", tip: "完整连接不代表数据已更新，请按需下载或上传" };
    }

    var teamTargetLabel = useAndroidNative
      ? ((androidStatus && androidStatus.groupName) || "队友群机器人")
      : (useCloudForTeam
          ? "队友群"
          : (teamChannel === "webhook"
              ? (cfgTeam.groupName || "队友群机器人")
              : (cfgTeam.groupName || "队友群")));
    var willWriteTeamTable = fs.available && !!cfgTeam.tableBound && !!ui.teamSyncToTable;
    var destinationHint = willWriteTeamTable ? ("发往：" + teamTargetLabel + " + 团队表格") : ("发往：" + teamTargetLabel + "（只发群）");
    var reportDestLabel = activeChannel === "webhook"
      ? "报告接收机器人"
      : (cfg.chatConfigured ? (cfg.chatName || "选定群聊") : "");

    var teamSuggest = resolveMemberSuggestion("", team.memberName);
    var teamFields =
      '<div class="grid-2" style="gap:10px;margin-bottom:10px;">' +
        '<div class="field-group">' +
          '<label class="field-label" for="team-member-name">群里显示的名字（必填）</label>' +
          '<input id="team-member-name" class="input input-sm" type="text" maxlength="32" placeholder="例如：阿明 / 小王" value="' + esc(team.memberName) + '">' +
          (teamSuggest ? '<div class="profile-suggest-row"><button type="button" class="profile-suggest-btn" data-profile-suggest="team">使用用户名：' + esc(teamSuggest) + '</button></div>' : '') +
        '</div>' +
        '<div class="field-group">' +
          '<label class="field-label" for="team-main-track">学习方向</label>' +
          '<input id="team-main-track" class="input input-sm" type="text" maxlength="48" value="' + esc(team.mainTrack) + '">' +
        '</div>' +
      '</div>' +

      '<div class="grid-2" style="gap:10px;margin-bottom:10px;">' +
        '<div class="field-group">' +
          '<label class="field-label" for="team-summary">完成了什么</label>' +
          '<textarea id="team-summary" class="textarea" style="min-height:68px;" maxlength="360" placeholder="例如：完成真题 2 交卷检查 + 串口控制 PWM 实测">' + esc(team.completedSummary) + '</textarea>' +
        '</div>' +
        '<div class="field-group">' +
          '<label class="field-label" for="team-blocker">遇到的问题或下一步（选填）</label>' +
          '<textarea id="team-blocker" class="textarea" style="min-height:68px;" maxlength="240" placeholder="例如：明天复查封装和电源引脚（不要填本机路径或私密链接）">' + esc(team.blocker) + '</textarea>' +
        '</div>' +
      '</div>';
    var preview =
      '<div id="team-card-preview" class="team-card-preview" style="margin-bottom:10px;">' +
        renderTeamCardPreviewHtml(team) +
      '</div>';
    var lastResult =
      (ui.teamLastLog
        ? '<div class="banner banner-' + esc(ui.teamLastLogTone) + '" style="padding:8px 12px;font-size:12.5px;margin-bottom:10px;">' + esc(ui.teamLastLog) + '</div>'
        : '');
    var reportTabs =
      '<div class="filter-tabs">' +
        '<button type="button" class="tab-btn' + (ui.feishuReportKind === "daily" ? " active" : "") + '" data-fs-kind="daily">当日小结</button>' +
        '<button type="button" class="tab-btn' + (ui.feishuReportKind === "fuse" ? " active" : "") + '" data-fs-kind="fuse">模考 1 结果</button>' +
        '<button type="button" class="tab-btn' + (ui.feishuReportKind === "weekly" ? " active" : "") + '" data-fs-kind="weekly">本周总结</button>' +
      '</div>';
    var reportFields =
      '<div class="field-group" style="margin-bottom:10px;">' +
        '<input id="fs-preview-title" aria-label="报告标题" class="input input-sm" type="text" value="' + esc(repTitle) + '" style="margin-bottom:6px;">' +
        '<textarea id="fs-preview-md" aria-label="报告内容" class="textarea mono" style="min-height:110px;font-size:12px;">' + esc(repMd) + '</textarea>' +
      '</div>';
    var copyReport =
      '<button id="btn-fs-copy-md" class="btn btn-secondary btn-sm" type="button" title="复制 Markdown 格式报告，不会发群">复制报告</button>';
    var settings = ui.fsSettingsOpen ? renderFeishuSettingsPanel(state, fs, cfg, cfgTeam, busy) : "";

    if (isPhoneClient()) {
      var native = hasAndroidNative();
      var ready = native ? androidReady : cloudReady;
      var channel = native ? "安卓群机器人" : "手机中转";
      var destination = androidReady && androidStatus.groupName ? androidStatus.groupName : "队友群";
      var status = !fs.loaded ? "检查中…" : (ready ? "已设置" : "还没设置");
      if (native && !androidStatus) status = "无法读取安卓连接设置";
      return (
        '<section class="card phone-connect">' +
          '<div role="status" class="phone-connection' + (ready ? ' ready' : '') + '">' +
            '<span class="status-dot"></span>' + channel + ' · ' + status +
          '</div>' +
          '<button id="btn-toggle-fs-settings" type="button" aria-expanded="' + ui.fsSettingsOpen +
            '" class="btn btn-sm ' + (ready || ui.fsSettingsOpen ? 'btn-secondary' : 'btn-primary') + '"' + (busy ? ' disabled' : '') + '>' +
            (ui.fsSettingsOpen ? '收起设置' : (native ? '设置群机器人' : '设置手机中转')) + '</button>' +
        '</section>' + settings +
        '<section class="card team-sync phone-team">' +
          '<div class="card-header"><h2 class="card-title">发进度到队友群</h2><span class="card-sub">只发下方摘要</span></div>' +
          preview + phoneFold("team-edit", "编辑发群内容", teamFields) + lastResult +
          '<div class="field-row team-actions">' +
            '<button id="btn-team-push" class="btn btn-primary" type="button"' + (!canTeamPush ? ' disabled' : '') + '>' +
              (busy === "team_push" ? "正在发送…" : (busy ? "请等待当前操作完成" : ("发送到" + esc(destination)))) + '</button>' +
            '<button id="btn-team-dryrun" class="btn btn-secondary btn-sm" type="button"' + (!canTeamDry ? ' disabled' : '') + '>' +
              (busy === "team_dry" ? "正在检查…" : "检查能否发送（不发群）") + '</button>' +
            '<button id="btn-team-copy" class="btn btn-secondary btn-sm" type="button">复制摘要</button>' +
          '</div>' +
          '<div class="phone-push-hint">' + (ready ? '上次发群 · ' + esc(formatShortTime(state.teamProfile.lastPushAt)) :
            '请先设置' + (native ? '群机器人' : '手机中转') + '，也可先复制摘要。') + '</div>' +
        '</section>' +
        phoneFold("personal", "电脑端个人同步",
          '<div class="personal-sync"><p>在电脑桌面打开工作台，可从飞书更新或上传你的个人学习记录。发群不会同步这些记录。</p>' +
          (conflicts.length ? '<p>还有 ' + conflicts.length + ' 条记录两边都改过，请在电脑端选择。</p>' : '') + '</div>') +
        phoneFold("report", "查看或复制个人报告", reportTabs + reportFields + copyReport)
      );
    }

    var teamPushLabel = busy === "team_push"
      ? "正在发送…"
      : (busy
          ? "请等待当前操作完成"
          : (canTeamPush
              ? ("发送到 " + esc(teamTargetLabel))
              : (teamChannel === "webhook" ? "还不能发群" : "请选择队友群")));

    var conflictsFullHtml = conflicts.length > 0 ? (
      '<section id="feishu-conflicts-box" class="card desk-conflicts-panel">' +
        '<div class="card-header">' +
          '<h2 class="card-title" style="color:var(--warn-text);">有 ' + conflicts.length + ' 条记录两边都改过，请逐条选择</h2>' +
          '<span class="card-sub">未选完前无法上传个人改动，仍能单独发群</span>' +
        '</div>' +
        '<div style="display:flex;flex-direction:column;gap:8px;">' +
          conflicts.map(function (cf, idx) {
            return (
              '<div class="conflict-card">' +
                '<div style="font-size:13px;font-weight:600;color:var(--ink);">[' + esc(cf.table) + '] ' + esc(cf.label) + '</div>' +
                '<div class="conflict-values">' +
                  '<div><strong>这台电脑：</strong><code>' + esc(cf.localSummary) + '</code></div>' +
                  '<div><strong>飞书：</strong><code>' + esc(cf.cloudSummary) + '</code></div>' +
                '</div>' +
                '<div class="field-row">' +
                  '<button type="button" class="btn btn-secondary btn-sm" data-resolve-conflict="' + idx + ':local" title="保留电脑上的版本，下次上传时写到飞书">保留电脑版本</button>' +
                  '<button type="button" class="btn btn-secondary btn-sm" data-resolve-conflict="' + idx + ':cloud" title="立即用飞书版本更新这台电脑">使用飞书版本</button>' +
                '</div>' +
              '</div>'
            );
          }).join("") +
        '</div>' +
      '</section>'
    ) : '';

    var weekCompareHtml = (cloudWeeks && cloudWeeks.length) ? (
      '<details class="details-box" data-fold="feishu-week-compare">' +
        '<summary><span>周时长核对（上次从飞书更新：' + esc(formatShortTime(state.feishuSync.lastPullAt || cfg.lastPullAt)) + '）</span><span class="card-sub">差额 = 本机减飞书</span></summary>' +
        '<div class="table-wrap desk-compare-table" style="margin-top:8px;">' +
          '<table class="data-table">' +
            '<thead><tr><th>周次</th><th>飞书已记与目标</th><th>本机已记</th><th>相差时长</th><th>飞书独立完成</th><th>飞书的模考与预研状态</th></tr></thead>' +
            '<tbody>' +
              cloudWeeks.map(function (cw) {
                var lw = m.loggedByWeek[cw.weekId];
                var locH = lw ? lw.total : 0;
                var cldH = Number(cw.liveHours) || 0;
                var diff = S.round2(locH - cldH);
                return (
                  '<tr>' +
                    '<td>' + esc(cw.stage) + '</td>' +
                    '<td class="mono">' + cldH + ' / ' + (cw.plannedHours || 0) + ' h</td>' +
                    '<td class="mono">' + locH + ' h</td>' +
                    '<td class="mono" style="color:' + (Math.abs(diff) > 0.01 ? 'var(--warn-text)' : 'var(--success-text)') + ';">' + (diff === 0 ? '一致' : ((diff > 0 ? '+' : '') + diff + ' h')) + '</td>' +
                    '<td class="mono">' + (cw.liveDone || 0) + '/' + (cw.validTotal || 0) + '</td>' +
                    '<td style="font-size:12px;">' + esc((cw.mock1Status || '-') + ' · ' + (cw.v2Hint || '-')) + '</td>' +
                  '</tr>'
                );
              }).join("") +
            '</tbody>' +
          '</table>' +
        '</div>' +
        '<div class="desk-compare-compact">' +
          cloudWeeks.map(function (cw, cwi) {
            var lw = m.loggedByWeek[cw.weekId];
            var locH = lw ? lw.total : 0;
            var cldH = Number(cw.liveHours) || 0;
            var diff = S.round2(locH - cldH);
            return (
              '<details class="details-box" data-fold="desk-cw-' + cwi + '">' +
                '<summary><span>' + esc(cw.stage) + '</span><span class="mono" style="font-size:12px;">飞书 ' + cldH + ' h · 本机 ' + locH + ' h · ' + (diff === 0 ? '一致' : ((diff > 0 ? '+' : '') + diff + ' h')) + '</span></summary>' +
                '<div class="muted" style="font-size:12.5px;">目标 ' + (cw.plannedHours || 0) + ' h · 飞书独立完成 ' + (cw.liveDone || 0) + '/' + (cw.validTotal || 0) + ' · 状态：' + esc((cw.mock1Status || '-') + ' · ' + (cw.v2Hint || '-')) + '</div>' +
              '</details>'
            );
          }).join("") +
        '</div>' +
      '</details>'
    ) : '';

    var deskTeamEditBlock = team.memberName
      ? '<details class="details-box desk-team-edit-fold" data-fold="desk-team-edit"><summary><span>编辑发群内容</span><span class="card-sub">昵称、方向、摘要与问题</span></summary>' + teamFields + '</details>'
      : ('<div class="desk-team-edit-open">' + teamFields + '</div>');

    return (
      '<div class="view-header">' +
        '<div class="desk-title-copy">' +
          '<h1 class="view-title">飞书同步 <span class="song-seal" aria-hidden="true">传书</span></h1>' +
          '<p class="view-sub">“同步我的记录”和“发进度到群”分开操作，发送前请先确认接收人。</p>' +
        '</div>' +
        '<div class="header-controls">' +
          '<button id="btn-toggle-fs-settings" aria-expanded="' + ui.fsSettingsOpen + '" class="btn ' + (ui.fsSettingsOpen ? 'btn-primary' : 'btn-secondary') + ' btn-sm" type="button">' + (ui.fsSettingsOpen ? '收起设置' : '连接设置') + '</button>' +
          '<button id="btn-feishu-refresh" class="btn btn-secondary btn-sm" type="button"' + (busy ? ' disabled' : '') + ' title="只检查连接状态，不会下载、上传或发消息">' + (busy === 'refresh' ? '正在检查…' : '检查连接') + '</button>' +
          (cfg.hasAppUrl ? '<a class="btn btn-ghost btn-sm" href="./api/feishu/open/app" target="_blank" rel="noopener">打开飞书应用 ↗</a>' : '') +
          (cfg.hasBaseUrl ? '<a class="btn btn-ghost btn-sm" href="./api/feishu/open/base" target="_blank" rel="noopener">打开我的表格 ↗</a>' : '') +
        '</div>' +
      '</div>' +

      (!fs.loaded
        ? '<div class="banner banner-info" role="status">正在检查连接…</div>'
        : (!fs.available
          ? (useAndroidNative
              ? (androidReady
                  ? '<div class="banner banner-ok"><div><strong>安卓群机器人已设置</strong>：可检查并发送摘要到队友群' + (androidStatus.webhookSigned ? '（已设置签名）' : '（未设置签名）') + '；个人记录同步需在电脑桌面打开。</div></div>'
                  : '<div class="banner banner-info"><div><strong>还没设置队友群机器人</strong>：点“连接设置”填入机器人地址即可发群，也可先复制摘要。</div><button id="btn-open-team-settings" class="btn btn-primary btn-sm" type="button">设置队友群</button></div>')
              : (cloudReady
                  ? '<div class="banner banner-ok"><div><strong>手机中转已设置</strong>：可检查并发送摘要到队友群；个人记录同步需在电脑桌面打开。</div></div>'
                  : '<div class="banner banner-warn"><div><strong>' + (global.location.protocol === "file:" ? '离线文件仅保存到此浏览器' : '未连上电脑端服务') + '</strong>：' + (global.location.protocol === "file:" ? '当前直接打开了本地 HTML 文件，请先复制摘要或设置手机中转。' : '请从电脑桌面打开工作台以同步个人记录，当前可先复制摘要或设置手机中转。') + '</div><button id="btn-open-cloud-settings" class="btn btn-secondary btn-sm" type="button">设置手机中转</button></div>'))
          : '')) +
      (cfg.configCorrupt
        ? '<div class="banner banner-danger"><div><strong>连接设置读取失败，请先检查设置</strong>（你的本机学习记录已保留，未被修改）。</div></div>'
        : '') +

      settings +

      '<div class="desk-feishu-workspace"' + (ui.fsSettingsOpen ? ' hidden' : '') + '>' +
        '<div class="desk-feishu-grid">' +
          // PRIMARY CARD ①: Private Personal Records Sync
          '<section class="card card-lift personal-sync">' +
            '<div class="card-header">' +
              '<h2 class="card-title">我的学习记录</h2>' +
              '<span class="badge ' + personalStatusBadge.cls + '" title="' + esc(personalStatusBadge.tip) + '">' + esc(personalStatusBadge.text) + '</span>' +
            '</div>' +

            (!cfg.baseBound
              ? '<div class="muted connect-hint">发进度到队友群无须先连接个人表格。需要同步个人打卡时点“连接设置”。</div>'
              : '') +

            '<div class="field-row sync-actions">' +
              (conflicts.length > 0
                ? '<button class="btn btn-primary btn-sm" data-jump="#feishu-conflicts-box" type="button">处理 ' + conflicts.length + ' 条差异</button>'
                : '') +
              '<button id="btn-fs-base-pull" class="btn ' + (conflicts.length > 0 ? 'btn-secondary' : 'btn-primary') + ' btn-sm" type="button"' + (!canSync ? ' disabled' : '') + ' title="会合并手机打卡等记录，两端都改过的项目需你选择">' + (busy === "base_pull" ? "正在更新本机…" : "从飞书更新到本机") + '</button>' +
              '<button id="btn-fs-base-push" class="btn btn-secondary btn-sm" type="button"' + (!canSync || conflicts.length > 0 ? ' disabled' : '') + ' title="只写入个人表格，不发队友群；有待核对差异时请先选择">' + (busy === "base_push" ? "正在上传…" : "上传本机改动") + '</button>' +
              '<button id="btn-fs-verify" class="btn btn-ghost btn-sm" type="button"' + (!fs.available || !cfg.baseBound || busy ? ' disabled' : '') + ' title="只检查表结构，不改动学习记录">' + (busy === "verify" ? "正在检查表格…" : "检查表格设置") + '</button>' +
            '</div>' +

            '<div class="muted sync-history">' +
              '<span>上次更新：' + esc(formatShortTime(state.feishuSync.lastPullAt || cfg.lastPullAt)) +
              '</span><span>上次上传：' + esc(formatShortTime(state.feishuSync.lastPushAt || cfg.lastPushAt)) +
              '</span><span title="个人记录不会发到队友群；表格可见范围以飞书共享设置为准">不会发到队友群</span>' +
            '</div>' +

            (ui.feishuLastLog
              ? '<div class="banner banner-' + esc(ui.feishuLastLogTone) + '" style="padding:8px 12px;font-size:12.5px;margin-top:8px;">' + esc(ui.feishuLastLog) + '</div>'
              : '') +

            (ui.feishuVerifyTables ? (
              '<div class="field-row" style="margin-top:8px;">' +
                ui.feishuVerifyTables.map(function (t) {
                  return '<span class="badge ' + (t.ok ? 'badge-success' : 'badge-danger') + '">' + (t.ok ? '正常 · ' : '缺项 · ') + esc(t.name) + '（' + t.recordsCount + ' 条）</span>';
                }).join("") +
              '</div>'
            ) : '') +
          '</section>' +

          // CARD ②: Teammate Study Group One-Way Sanitized Sync
          '<section class="card team-sync">' +
            '<div class="card-header">' +
              '<h2 class="card-title">发进度到队友群</h2>' +
              '<div class="field-row">' +
                (cfgTeam.hasBaseUrl ? '<a class="btn btn-secondary btn-xs" href="./api/feishu/open/team-base" target="_blank" rel="noopener">打开团队表格 ↗</a>' : '') +
                '<span class="badge ' + ((teamChannelReady || androidReady || useCloudForTeam) ? 'badge-success' : 'badge-warn') + '">' +
                  (useAndroidNative
                    ? (androidReady ? ('安卓群机器人已设置' + (androidStatus.webhookSigned ? ' · 已设签名' : '')) : '还没设置群机器人')
                    : (useCloudForTeam
                        ? '手机中转已设置'
                        : (teamChannel === "webhook"
                            ? (fs.teamWebhookReady ? ('群机器人已设置' + (fs.teamWebhookSigned ? ' · 已设签名' : '')) : '还没设置群机器人')
                            : (cfgTeam.chatBound ? ('发往 ' + esc(cfgTeam.groupName || "队友群")) : '先选接收群')))) +
                '</span>' +
              '</div>' +
            '</div>' +

            '<div class="muted" style="font-size:12px;margin-bottom:6px;">' + esc(destinationHint) + ' · 上次发群：' + esc(formatShortTime(cfgTeam.lastPushAt || (state.teamProfile && state.teamProfile.lastPushAt))) + '</div>' +

            preview +

            (fs.available && cfgTeam.tableBound
              ? '<label class="field-row" style="margin-bottom:8px;cursor:pointer;font-size:12.5px;">' +
                  '<input id="chk-team-table" type="checkbox"' + (ui.teamSyncToTable ? ' checked' : '') + '>' +
                  '<span>同时把摘要写入团队表格（与个人记录分开）</span>' +
                '</label>'
              : '') +

            lastResult +

            '<div class="field-row team-actions">' +
              '<button id="btn-team-push" class="btn btn-primary btn-sm" type="button"' + (!canTeamPush ? ' disabled' : '') + '>' + teamPushLabel + '</button>' +
              '<button id="btn-team-dryrun" class="btn btn-secondary btn-sm" type="button"' + (!canTeamDry ? ' disabled' : '') + ' title="只检查通道和格式，不会真的发消息">' + (busy === "team_dry" ? "正在检查…" : "检查能否发送（不发群）") + '</button>' +
              '<button id="btn-team-copy" class="btn btn-ghost btn-sm" type="button">复制摘要</button>' +
              (!canTeamPush && !busy ? '<button id="btn-open-team-settings" class="btn btn-secondary btn-sm" type="button">' + ((fs.available || useAndroidNative) ? '设置队友群' : '设置手机中转') + '</button>' : '') +
            '</div>' +

            '<div class="field-row channel-row" style="margin-top:8px;">' +
              '<label class="field-label" for="team-channel">发送方式</label>' +
              '<select id="team-channel" class="select select-sm">' +
                '<option value="webhook"' + (teamChannel === "webhook" ? " selected" : "") + '>群机器人（' + (fs.teamWebhookReady ? (fs.teamWebhookSigned ? '已设置 · 已设签名' : '已设置 · 未设签名') : '未设置') + '）</option>' +
                '<option value="lark_im"' + (teamChannel === "lark_im" ? " selected" : "") + '>用我的飞书账号发群（' + (cfgTeam.chatBound ? ('发往 ' + esc(cfgTeam.groupName || "队友群")) : '先选接收群') + '）</option>' +
              '</select>' +
              (teamChannel === "lark_im" ? '<button id="btn-team-load-chats" class="btn btn-ghost btn-sm" type="button"' + (!fs.available || busy ? ' disabled' : '') + '>更换队友群</button>' : '') +
            '</div>' +

            (teamChannel === "lark_im" && ui.feishuChats.length ? (
              '<div class="field-row" style="margin-top:6px;">' +
                '<span class="muted" style="font-size:12px;">选择后将设为队友群（不会立即发消息）：</span>' +
                ui.feishuChats.slice(0, 6).map(function (c) {
                  return '<button type="button" class="preset-pill" data-pick-team-chat="' + esc(c.chatId) + '" data-pick-team-chat-name="' + esc(c.name) + '">' + esc(c.name) + '</button>';
                }).join("") +
              '</div>'
            ) : '') +

            deskTeamEditBlock +
          '</section>' +
        '</div>' +

        conflictsFullHtml +
        weekCompareHtml +

        // CARD ③: Personal Report (Collapsible on desktop, isolated feedback slot!)
        '<details class="details-box" data-fold="desk-personal-report">' +
          '<summary><span>个人学习报告</span><span class="card-sub">当日小结 / 模考 1 结果 / 本周总结</span></summary>' +
          '<div class="card-header" style="margin-top:6px;">' +
            '<span class="muted" style="font-size:12.5px;">报告可能包含学习笔记、模考和复盘，接收群成员可以看到，发送前请先检查内容和接收群。</span>' +
            reportTabs +
          '</div>' +

          '<div class="field-row channel-row" style="margin-bottom:10px;">' +
            '<label class="field-label" for="fs-channel">报告发到哪里</label>' +
            '<select id="fs-channel" class="select select-sm">' +
              '<option value="webhook"' + (activeChannel === "webhook" ? " selected" : "") + '>报告接收机器人（' + (fs.webhookReady ? (fs.webhookSigned ? '已设置 · 已设签名' : '已设置 · 未设签名') : '未设置') + '）</option>' +
              '<option value="lark_im"' + (activeChannel === "lark_im" ? " selected" : "") + '>通过飞书账号发到指定群（' + (cfg.chatConfigured ? ('发往 ' + esc(cfg.chatName)) : '未选群') + '）</option>' +
            '</select>' +
          '</div>' +

          (activeChannel === "lark_im" ? (
            '<div class="field-row" style="margin-bottom:10px;">' +
              '<button id="btn-fs-load-chats" class="btn btn-secondary btn-sm" type="button"' + (!fs.available || busy ? ' disabled' : '') + '>查看可选群</button>' +
              (ui.feishuChats.length ? ui.feishuChats.slice(0, 6).map(function (c) {
                return '<button type="button" class="preset-pill" data-pick-chat="' + esc(c.chatId) + '" data-pick-chat-name="' + esc(c.name) + '">' + esc(c.name) + '</button>';
              }).join("") : '<span class="muted" style="font-size:12px;">选一个群接收报告（与队友群分开保存）</span>') +
            '</div>'
          ) : '') +

          reportFields +

          (ui.feishuReportLog
            ? '<div class="banner banner-' + esc(ui.feishuReportLogTone) + '" style="padding:8px 12px;font-size:12.5px;margin-bottom:10px;">' + esc(ui.feishuReportLog) + '</div>'
            : '') +

          '<div class="field-row">' +
            copyReport +
            '<button id="btn-fs-push-now" class="btn btn-primary btn-sm" type="button"' + (!fs.available || !channelReady || busy ? ' disabled' : '') + ' title="点击后会直接发送，不会再弹窗确认">' +
              (busy === "push" ? "正在发送…" : (channelReady ? ("发送报告到 " + esc(reportDestLabel)) : "先设置报告接收方")) +
            '</button>' +
          '</div>' +
        '</details>' +

        // COLLAPSED HELP & DATA LOCATIONS
        '<details class="details-box" data-fold="desk-feishu-help">' +
          '<summary><span>连接帮助与数据保存位置</span><span class="badge">学习备份不含连接密钥</span></summary>' +
          '<div class="grid-3">' +
            '<div class="rubric-card">' +
              '<div style="font-weight:600;font-size:13px;">如何设置队友群</div>' +
              '<div class="muted" style="font-size:12.5px;">在飞书队友群添加「自定义机器人」复制 Webhook，点本页“连接设置 → 队友群”保存（或双击 <code>配置飞书连接.bat</code> 选 [1]），不需要安装 <code>lark-cli</code>。</div>' +
            '</div>' +
            '<div class="rubric-card">' +
              '<div style="font-weight:600;font-size:13px;">数据保存位置与隐私</div>' +
              '<div class="muted" style="font-size:12.5px;">个人记录与团队表分开。电脑端密钥仅存于系统用户级环境变量，安卓存于应用私有区，网页中转口令存于当前浏览器；学习备份 JSON 不含连接密钥，但包含个人学习内容，请勿公开分享。个人同步含 6 张表（双向更新、周进度对比、年度计划只读）。</div>' +
            '</div>' +
            '<div class="rubric-card">' +
              '<div style="font-weight:600;font-size:13px;">更换学习计划（高级）</div>' +
              '<div class="muted" style="font-size:12.5px;">当前使用路线 B 修订版（140h）。复制 <code>src/plans/custom.example.js</code> 为 <code>src/plans/custom.js</code> 并在 <code>index.html</code> 引入，可替换为自己的赛程；团队表格字段为 <code>成员 / 日期 / 主线方向 / 有效学时 / 今日完成摘要 / 当前卡点</code>。</div>' +
            '</div>' +
          '</div>' +
        '</details>' +
      '</div>'
    );
  }

  /* In-app Graphical Feishu Settings Panel (F04: strict permission model separating Legacy personal vs Device-shared team/relay) */
  function renderFeishuSettingsPanel(state, fs, cfg, cfgTeam, busy, opts) {
    var allowLegacyPersonal = !!(opts && typeof opts.allowLegacyPersonal === "boolean" ? opts.allowLegacyPersonal : isLegacyMode());
    var tab = (allowLegacyPersonal && ui.fsSettingsTab === "personal")
      ? "personal"
      : (ui.fsSettingsTab === "cloud" ? "cloud" : "team");
    var anSt = readAndroidNativeStatus();
    var phone = isPhoneClient();
    if (phone) tab = hasAndroidNative() ? "team" : "cloud";
    var canSaveTeamWh = fs.available || !!anSt;
    var whReadyEff = anSt ? !!anSt.webhookReady : fs.teamWebhookReady;
    var whSignedEff = anSt ? !!anSt.webhookSigned : fs.teamWebhookSigned;
    var curMember = allowLegacyPersonal ? ((state.teamProfile && state.teamProfile.memberName) || (anSt && anSt.memberName) || cfgTeam.memberName || "") : "";
    var curGroup = (anSt && anSt.groupName) || cfgTeam.groupName || "";
    var relay = loadCloudRelay();
    var cloudReady = hasCloudRelay();

    return (
      '<section class="card settings-panel">' +
        (phone ? '<h2 class="card-title">' + (tab === "cloud" ? '设置手机中转' : '设置群机器人') + '</h2>' : (
          '<div class="card-header">' +
            '<h2 class="card-title">' + (allowLegacyPersonal ? '连接设置' : '设备共用群设置') + '</h2>' +
            '<div class="field-row">' +
              '<div class="filter-tabs">' +
                '<button type="button" class="tab-btn' + (tab === "team" ? " active" : "") + '" data-fs-cfg-tab="team">队友群机器人</button>' +
                (allowLegacyPersonal ? '<button type="button" class="tab-btn' + (tab === "personal" ? " active" : "") + '" data-fs-cfg-tab="personal">我的记录与报告</button>' : '') +
                '<button type="button" class="tab-btn' + (tab === "cloud" ? " active" : "") + '" data-fs-cfg-tab="cloud">手机中转</button>' +
              '</div>' +
              '<button id="btn-close-fs-settings" class="btn btn-ghost btn-sm" type="button">' + (allowLegacyPersonal ? '返回同步' : '收起设置') + '</button>' +
            '</div>' +
          '</div>'
        )) +

        (ui.fsSettingsLog
          ? '<div class="banner banner-' + esc(ui.fsSettingsLogTone) + '" style="padding:8px 12px;font-size:12.5px;margin-bottom:10px;">' + esc(ui.fsSettingsLog) + '</div>'
          : '') +

        (tab === "cloud" ? (
          '<div class="settings-box">' +
            (phone ? '' : (
              '<div class="settings-box-title">手机发群设置（中转服务 · 本页内存会话）</div>' +
              '<div class="muted" style="font-size:12.5px;">状态：' + (cloudReady ? '本次页面已启用中转（关闭或退出账号后自动清除口令）' : '未启用（没有服务地址时可先复制摘要）') + '</div>'
            )) +
            (relay.hasLegacyPlaintext ? (
              '<div class="banner banner-warn" style="padding:8px 10px;font-size:12px;margin:6px 0;">' +
                '<div>检测到浏览器曾以旧版明文保存中转配置，出于安全已停止自动读取与发送旧口令。请重新输入口令（仅保存在当前页面内存），或点击下方按钮清除旧明文记录。</div>' +
                '<button id="btn-cfg-clear-legacy-cloud" class="btn btn-ghost btn-xs" type="button" style="margin-top:6px;">清除旧版明文记录</button>' +
              '</div>'
            ) : '') +
            '<div class="' + (allowLegacyPersonal ? 'grid-2' : '') + '" style="gap:8px;">' +
              '<div class="field-group"><label class="field-label" for="cfg-cloud-url">中转服务地址（生产仅 HTTPS）</label><input id="cfg-cloud-url" class="input input-sm mono" type="url" autocomplete="off" placeholder="https://your-relay.workers.dev" value="' + esc(relay.url) + '"></div>' +
              (allowLegacyPersonal ? '<div class="field-group"><label class="field-label" for="cfg-cloud-member">群里显示的名字</label><input id="cfg-cloud-member" class="input input-sm" type="text" maxlength="32" placeholder="例如：阿明 / 小王" value="' + esc(curMember) + '"></div>' : '') +
            '</div>' +
            '<div class="field-group"><label class="field-label" for="cfg-cloud-token">访问口令（仅存于当前页面内存；改地址时须重新输入）</label><input id="cfg-cloud-token" class="input input-sm mono" type="password" autocomplete="off" placeholder="' + (relay.token ? '当前页已填（同地址留空沿用；改地址须重填）' : '输入中转服务访问口令') + '"></div>' +
            '<div class="field-row">' +
              '<button id="btn-cfg-save-cloud" class="btn btn-primary btn-sm" type="button"' + (busy ? ' disabled' : '') + '>应用到当前页面</button>' +
              '<button id="btn-cfg-test-cloud" class="btn btn-secondary btn-sm" type="button"' + (busy ? ' disabled' : '') + '>' + (busy === "cloud_test" ? "正在测试…" : "测试连接") + '</button>' +
              (cloudReady ? '<button id="btn-cfg-clear-cloud" class="btn btn-ghost btn-sm" type="button"' + (busy ? ' disabled' : '') + ' title="立即清除内存中的中转口令">清除本次中转口令</button>' : '') +
            '</div>' +
            '<p class="muted" style="font-size:12px;margin:2px 0 0;">口令默认仅留在本次页面内存中，退出账号、切换用户或关闭页面即失效，不落盘、不随备份导出。' + (!phone ? ' 如需自建，参考仓库 <code>cloud/README.md</code>（Cloudflare Worker）。' : '') + '</p>' +
          '</div>'
        ) : (tab === "team" ? (
          '<div class="' + ((phone || !allowLegacyPersonal) ? '' : 'grid-2') + '" style="gap:12px;">' +
            '<div class="settings-box">' +
              (phone ? '' : (
                '<div class="settings-box-title">连接群机器人（Webhook）</div>' +
                '<div class="muted" style="font-size:12.5px;">状态：' + (whReadyEff ? ('已保存设置（' + (whSignedEff ? '已设置签名' : '未设置签名') + '）') : '未设置') + '</div>'
              )) +
              '<div class="' + (allowLegacyPersonal ? 'grid-2' : '') + '" style="gap:8px;">' +
                (allowLegacyPersonal ? '<div class="field-group"><label class="field-label" for="cfg-team-member">群里显示的名字</label><input id="cfg-team-member" class="input input-sm" type="text" maxlength="32" placeholder="例如：阿明 / 小王" value="' + esc(curMember) + '"></div>' : '') +
                '<div class="field-group"><label class="field-label" for="cfg-team-group">群备注名（仅方便识别）</label><input id="cfg-team-group" class="input input-sm" type="text" maxlength="48" placeholder="例如：寒假打卡群" value="' + esc(curGroup) + '"></div>' +
              '</div>' +
              '<div class="field-group"><label class="field-label" for="cfg-team-wh-url">机器人地址（Webhook）</label><input id="cfg-team-wh-url" class="input input-sm mono" type="password" autocomplete="off" placeholder="' + (whReadyEff ? '已保存（留空保留原值，填新值会替换）' : '粘贴飞书自定义机器人 Webhook 地址') + '"></div>' +
              '<div class="field-group"><label class="field-label" for="cfg-team-wh-sec">签名密钥（可选，仅机器人开启签名校验时填写）</label><input id="cfg-team-wh-sec" class="input input-sm mono" type="password" autocomplete="off" placeholder="' + (whSignedEff ? '已保存（留空保留原值，填新值会替换）' : '未开启签名校验可留空') + '"></div>' +
              '<label class="field-row" style="font-size:12.5px;cursor:pointer;"><input id="cfg-team-clear-sec" type="checkbox"><span>移除已保存的签名密钥</span></label>' +
              '<div class="field-row">' +
                '<button id="btn-cfg-save-team-wh" class="btn btn-primary btn-sm" type="button"' + (!canSaveTeamWh || busy ? ' disabled' : '') + '>' + (busy === "cfg" ? "正在保存…" : "保存群机器人") + '</button>' +
                (whReadyEff ? '<button id="btn-cfg-clear-team-wh" class="btn btn-ghost btn-sm" type="button"' + (busy ? ' disabled' : '') + ' title="移除后本设备不能再用该机器人发群，不删除群聊或聊天记录">移除此设备的群机器人…</button>' : '') +
              '</div>' +
            '</div>' +

            ((phone || !allowLegacyPersonal) ? '' : (
              '<div class="settings-box">' +
                '<div class="settings-box-title">团队进度表（可选）</div>' +
                '<div class="muted" style="font-size:12.5px;">状态：' + (cfgTeam.tableBound ? '团队表已连接' : '只发群消息') + '</div>' +
                '<div class="field-group"><label class="field-label" for="cfg-team-base">粘贴团队表格链接</label><input id="cfg-team-base" class="input input-sm mono" type="text" autocomplete="off" placeholder="粘贴共享团队多维表格完整链接（勿填个人表格）"></div>' +
                '<div class="field-group"><label class="field-label" for="cfg-team-tid">数据表编号（可选，链接已含表编号时留空）</label><input id="cfg-team-tid" class="input input-sm mono" type="text" autocomplete="off" placeholder="例如 tbl 开头的表编号"></div>' +
                '<div class="muted" style="font-size:12px;">须与个人表格分开，不接受个人表格。断开后不会删除表里已有记录。</div>' +
                '<div class="field-row">' +
                  '<button id="btn-cfg-save-team-tbl" class="btn btn-secondary btn-sm" type="button"' + (!fs.available || busy ? ' disabled' : '') + '>连接团队表</button>' +
                  (cfgTeam.tableBound ? '<button id="btn-cfg-clear-team-tbl" class="btn btn-ghost btn-sm" type="button"' + (busy ? ' disabled' : '') + ' title="断开后不会删除表里已有记录">断开团队表…</button>' : '') +
                '</div>' +
              '</div>'
            )) +
          '</div>'
        ) : (
          '<div class="grid-2" style="gap:12px;">' +
            '<div class="settings-box">' +
              '<div class="settings-box-title">连接我的飞书表格（个人记录）</div>' +
              '<div class="muted" style="font-size:12.5px;">状态：' + (cfg.baseBound ? ('已连接（已识别 ' + (cfg.tablesReadyCount || 0) + '/' + (cfg.tablesTotalCount || 6) + ' 张表）') : '未连接（需在电脑本地登录飞书）') + '</div>' +
              '<div class="field-group"><label class="field-label" for="cfg-pers-base">粘贴个人表格链接</label><input id="cfg-pers-base" class="input input-sm mono" type="text" autocomplete="off" placeholder="粘贴个人多维表格链接（不要粘贴团队表）"></div>' +
              '<div class="field-group"><label class="field-label" for="cfg-pers-app">飞书应用链接（选填）</label><input id="cfg-pers-app" class="input input-sm mono" type="text" autocomplete="off" placeholder="https://.../app/...（留空跳过）"></div>' +
              '<div class="field-row">' +
                '<button id="btn-cfg-save-pers-base" class="btn btn-primary btn-sm" type="button"' + (!fs.available || busy ? ' disabled' : '') + '>连接并检查表格</button>' +
              '</div>' +
            '</div>' +

            '<div class="settings-box">' +
              '<div class="settings-box-title">报告接收机器人（与队友群分开）</div>' +
              '<div class="muted" style="font-size:12.5px;">状态：' + (fs.webhookReady ? ('已保存设置（' + (fs.webhookSigned ? '已设置签名' : '未设置签名') + '）') : '未设置') + '</div>' +
              '<div class="field-group"><label class="field-label" for="cfg-pers-wh-url">机器人地址（Webhook）</label><input id="cfg-pers-wh-url" class="input input-sm mono" type="password" autocomplete="off" placeholder="' + (fs.webhookReady ? '已保存（留空保留原值，填新值会替换）' : '粘贴个人报告接收群的 Webhook 地址') + '"></div>' +
              '<div class="field-group"><label class="field-label" for="cfg-pers-wh-sec">签名密钥（可选）</label><input id="cfg-pers-wh-sec" class="input input-sm mono" type="password" autocomplete="off" placeholder="未开启签名校验可留空"></div>' +
              '<div class="field-row">' +
                '<button id="btn-cfg-save-pers-wh" class="btn btn-secondary btn-sm" type="button"' + (!fs.available || busy ? ' disabled' : '') + '>保存报告机器人</button>' +
                (fs.webhookReady ? '<button id="btn-cfg-clear-pers-wh" class="btn btn-ghost btn-sm" type="button"' + (busy ? ' disabled' : '') + ' title="只移除个人报告接收机器人，不影响队友群设置">移除报告机器人…</button>' : '') +
              '</div>' +
            '</div>' +
          '</div>'
        ))) +

        (phone ? (tab === "team" ? '<p class="muted">设置保存在此应用内，不随学习备份导出。</p>' : '') :
          '<div class="muted" style="font-size:12px;margin-top:10px;">学习备份不含连接密钥。本机密钥保存在当前设备环境，不写入源码或备份文件。</div>') +
      '</section>'
    );
  }

  function submitFeishuSettings(payload) {
    var cap = captureShareContext(++feishuSettingsReqSeq);
    var isDeviceTeamAction = payload && (payload.action === "save_team_webhook" || payload.action === "clear_team_webhook");
    if (!cap.isLegacy && !isDeviceTeamAction) {
      showToast("权限拦截：仅原版个人存档允许修改个人表格或团队表配置", { tone: "danger" });
      return;
    }
    var devAvailable = !!(appState.deviceFeishu.available || ui.feishu.available);
    if (!devAvailable && hasAndroidNative() && isDeviceTeamAction) {
      try {
        var raw = payload.action === "clear_team_webhook"
          ? global.WinterNative.clearConfig()
          : global.WinterNative.saveConfig(cap.isLegacy ? (payload.memberName || "") : "", payload.groupName || "", payload.webhookUrl || "", payload.webhookSecret || "", !!payload.clearSecret);
        var res = JSON.parse(raw);
        if (res.ok) bumpDeviceShareSettingsGeneration();
        if (res.ok && cap.isLegacy && payload.action === "save_team_webhook" && typeof payload.memberName === "string" && payload.memberName.trim() && isSameShareContext(cap, feishuSettingsReqSeq)) {
          cap.storeRef.mutate(function (st) { st.teamProfile.memberName = payload.memberName.trim().slice(0, 32); });
        }
        if (isSameShareContext(cap, feishuSettingsReqSeq)) {
          ui.fsSettingsLogTone = res.ok ? "ok" : "danger";
          ui.fsSettingsLog = res.ok ? "设置已保存到本应用（不随学习备份导出）" : ("设置没能保存：" + (res.error || "请检查标出的项目"));
          showToast(res.ok ? "设置已保存到本应用" : "设置没能保存，请检查标出的项目", { tone: res.ok ? "ok" : "danger" });
          render();
        }
      } catch (e) {
        if (isSameShareContext(cap, feishuSettingsReqSeq)) {
          ui.fsSettingsLogTone = "danger";
          ui.fsSettingsLog = "设置没能保存，请重试";
          render();
        }
      }
      return;
    }
    if (!devAvailable) { showToast("请从电脑桌面打开工作台", { tone: "warn" }); return; }
    // Non-legacy MUST NOT submit memberName to global device config
    var reqBody = Object.assign({}, payload);
    if (!cap.isLegacy) delete reqBody.memberName;

    if (cap.isLegacy) ui.feishuBusy = "cfg";
    else ui.gShareBusy = "cfg";
    render();
    fetch("./api/feishu/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(reqBody)
    })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (d && d.ok) bumpDeviceShareSettingsGeneration();
        if (d && d.status && cap.reqId === feishuSettingsReqSeq) {
          appState.deviceFeishu.loaded = true;
          appState.deviceFeishu.available = true;
          appState.deviceFeishu.teamWebhookReady = !!d.status.teamWebhookReady;
          appState.deviceFeishu.teamWebhookSigned = !!d.status.teamWebhookSigned;
          appState.deviceFeishu.auth = d.status.auth || appState.deviceFeishu.auth;
          appState.deviceFeishu.teamGroupName = (d.status.config && d.status.config.team && d.status.config.team.groupName) || "";
          appState.deviceFeishu.teamChatBound = !!(d.status.config && d.status.config.team && d.status.config.team.chatBound);
        }
        if (!isSameShareContext(cap, feishuSettingsReqSeq)) return;
        if (cap.isLegacy) ui.feishuBusy = "";
        else ui.gShareBusy = "";
        if (d && d.status) {
          ui.feishu.available = true;
          ui.feishu.webhookReady = !!d.status.webhookReady;
          ui.feishu.webhookSigned = !!d.status.webhookSigned;
          ui.feishu.teamWebhookReady = !!d.status.teamWebhookReady;
          ui.feishu.teamWebhookSigned = !!d.status.teamWebhookSigned;
          ui.feishu.auth = d.status.auth || ui.feishu.auth;
          ui.feishu.config = d.status.config || ui.feishu.config;
          // F04: Decouple device config save from plan nickname; NEVER call store._saveLocal() or backfill across plans!
          if (cap.isLegacy && payload.action === "save_team_webhook" && typeof payload.memberName === "string" && payload.memberName.trim()) {
            cap.storeRef.mutate(function (st) { st.teamProfile.memberName = payload.memberName.trim().slice(0, 32); });
          }
        }
        if (d && d.tables && cap.isLegacy) ui.feishuVerifyTables = d.tables;
        ui.fsSettingsLogTone = (d && d.ok) ? "ok" : "danger";
        ui.fsSettingsLog = (d && d.ok) ? (d.message || "设置已保存") : ("设置没能保存：" + ((d && d.error) || "请检查标出的项目"));
        showToast((d && d.ok) ? "设置已保存" : "设置没能保存，请检查标出的项目", { tone: (d && d.ok) ? "ok" : "danger" });
        render();
      })
      .catch(function () {
        if (!isSameShareContext(cap, feishuSettingsReqSeq)) return;
        if (cap.isLegacy) ui.feishuBusy = "";
        else ui.gShareBusy = "";
        ui.fsSettingsLogTone = "danger";
        ui.fsSettingsLog = "连接失败，请重试";
        render();
      });
  }

  /* ---------- Feishu Bridge Sync Helpers (6-table, 3-way conflict aware) ---------- */

  var feishuStatusInFlight = null;

  function refreshFeishuStatus() {
    // S05: Deduplicate concurrent in-flight status queries so rapid UI actions never pile up serial PowerShell checks
    if (feishuStatusInFlight) return feishuStatusInFlight;
    var cap = captureShareContext(++feishuStatusReqSeq);
    var allowLegacyAutoFill = cap.isLegacy;

    if (hasAndroidNative()) {
      appState.deviceFeishu.loaded = true;
      appState.deviceFeishu.available = false;
      ui.feishu.loaded = true;
      ui.feishu.available = false;
      var an = readAndroidNativeStatus();
      if (allowLegacyAutoFill && an && an.memberName && cap.storeRef && !(cap.storeRef.state.teamProfile && cap.storeRef.state.teamProfile.memberName)) {
        cap.storeRef.uiMutate(function (st) { st.teamProfile.memberName = an.memberName; });
      } else {
        render();
      }
      return Promise.resolve();
    }
    if (isPhoneClient() || (global.location.protocol !== "http:" && global.location.protocol !== "https:") || !(appState.probe && appState.probe.host && appState.probe.host.diskAvailable)) {
      appState.deviceFeishu.loaded = true;
      appState.deviceFeishu.available = false;
      ui.feishu.loaded = true;
      ui.feishu.available = false;
      render();
      return Promise.resolve();
    }
    var p = fetch("./api/feishu/status", { cache: "no-store" })
      .then(function (r) { if (!r.ok) throw new Error("status err"); return r.json(); })
      .then(function (d) {
        if (cap.reqId !== feishuStatusReqSeq) return;
        appState.deviceFeishu.loaded = true;
        appState.deviceFeishu.available = true;
        appState.deviceFeishu.teamWebhookReady = !!d.teamWebhookReady;
        appState.deviceFeishu.teamWebhookSigned = !!d.teamWebhookSigned;
        appState.deviceFeishu.cliInstalled = !!d.cliInstalled;
        appState.deviceFeishu.auth = d.auth || { userLoggedIn: false, userName: "" };
        appState.deviceFeishu.teamGroupName = (d.config && d.config.team && d.config.team.groupName) || "";
        appState.deviceFeishu.teamChatBound = !!(d.config && d.config.team && d.config.team.chatBound);
        appState.deviceFeishu.configCorrupt = !!(d.config && d.config.configCorrupt);

        if (!isSameShareContext(cap, feishuStatusReqSeq)) return;
        ui.feishu.loaded = true;
        ui.feishu.available = true;
        ui.feishu.webhookReady = !!d.webhookReady;
        ui.feishu.webhookSigned = !!d.webhookSigned;
        ui.feishu.teamWebhookReady = !!d.teamWebhookReady;
        ui.feishu.teamWebhookSigned = !!d.teamWebhookSigned;
        ui.feishu.cliInstalled = !!d.cliInstalled;
        ui.feishu.cliVersion = d.cliVersion || "";
        ui.feishu.auth = d.auth || ui.feishu.auth;
        ui.feishu.config = d.config || ui.feishu.config;
        if (allowLegacyAutoFill) {
          if (!ui.teamSyncToTableInit && d.config && d.config.team && d.config.team.tableBound) {
            ui.teamSyncToTable = true;
            ui.teamSyncToTableInit = true;
          }
          if (d.config && d.config.team && d.config.team.memberName && cap.storeRef && !(cap.storeRef.state.teamProfile && cap.storeRef.state.teamProfile.memberName)) {
            cap.storeRef.uiMutate(function (st) { st.teamProfile.memberName = d.config.team.memberName; });
            return;
          }
        }
        render();
      })
      .catch(function () {
        if (cap.reqId !== feishuStatusReqSeq) return;
        appState.deviceFeishu.loaded = true;
        appState.deviceFeishu.available = false;
        if (!isSameShareContext(cap, feishuStatusReqSeq)) return;
        ui.feishu.loaded = true;
        ui.feishu.available = false;
        render();
      })
      .then(function () { feishuStatusInFlight = null; }, function () { feishuStatusInFlight = null; });
    feishuStatusInFlight = p;
    return p;
  }

  function sendTeamPush(dryRun, overrideFields) {
    var cap = captureShareContext(++teamPushReqSeq);
    if (!cap.isLegacy) return;
    var useAndroid = !ui.feishu.available && hasAndroidNative();
    var useCloud = !ui.feishu.available && !useAndroid && hasCloudRelay();
    if (!ui.feishu.available && !useAndroid && !useCloud) {
      showToast("未连上电脑端服务，也未设置手机中转：可先复制摘要，或点“连接设置”配置发群", { tone: "warn" });
      return;
    }
    var m = S.computeMetrics(cap.storeRef.state);
    var tData = buildTeamDailySummary(cap.storeRef.state, m);
    var ov = overrideFields || {};
    // F04: Distinguish explicit empty input from missing field (NEVER fall back via || to old nickname when user cleared it!)
    var memberInputEl = $("team-member-name");
    var rawMember = ov.memberName !== undefined
      ? String(ov.memberName)
      : (memberInputEl ? String(memberInputEl.value) : String(tData.memberName || ""));
    var memberName = rawMember.trim();
    var trackEl = $("team-main-track");
    var mainTrack = (ov.mainTrack !== undefined ? String(ov.mainTrack) : (trackEl ? String(trackEl.value) : String(tData.mainTrack || ""))).trim();
    var sumEl = $("team-summary");
    var summary = (ov.summary !== undefined ? String(ov.summary) : (sumEl ? String(sumEl.value) : String(tData.completedSummary || ""))).trim();
    var blkEl = $("team-blocker");
    var blocker = (ov.blocker !== undefined ? String(ov.blocker) : (blkEl ? String(blkEl.value) : String(tData.blocker || ""))).trim();
    if (!memberName) {
      if (memberInputEl) {
        var det = memberInputEl.closest("details");
        if (det) det.open = true;
        memberInputEl.focus();
      }
      showToast("请先填写群里显示的名字再" + (dryRun ? "检查" : "发送"), { tone: "warn" });
      return;
    }

    var teamCh = ($("team-channel") && $("team-channel").value) || ((ui.feishu.config && ui.feishu.config.team && ui.feishu.config.team.pushChannel) || "webhook");
    ui.feishuBusy = dryRun ? "team_dry" : "team_push";
    render();

    var bodyObj = {
      channel: teamCh,
      memberName: memberName,
      date: tData.date,
      mainTrack: mainTrack || "综合练习",
      effectiveHours: tData.effectiveHours,
      completedSummary: summary || "（未填写）",
      blocker: blocker || "暂无",
      syncToTable: !!ui.teamSyncToTable,
      dryRun: !!dryRun
    };

    var reqPromise;
    if (useAndroid) {
      reqPromise = callAndroidTeamPush(bodyObj);
    } else {
      var endpoint = "./api/feishu/team/push";
      var headers = { "Content-Type": "application/json; charset=utf-8" };
      var fetchOpts = { method: "POST", headers: headers, body: JSON.stringify(bodyObj) };
      if (useCloud) {
        var relay = loadCloudRelay();
        var parsedRelay = parseCloudRelayUrl(relay.url);
        if (!parsedRelay.ok || !relay.token) {
          ui.feishuBusy = "";
          showToast("中转地址或内存口令已失效，请重新设置", { tone: "warn" });
          render();
          return;
        }
        endpoint = parsedRelay.normalized + "/team/push";
        headers.Authorization = "Bearer " + relay.token;
        fetchOpts.redirect = "error";
      }
      reqPromise = fetch(endpoint, fetchOpts).then(function (r) { return r.json(); });
    }

    reqPromise
      .then(function (d) {
        if (!isSameShareContext(cap, teamPushReqSeq)) return;
        ui.feishuBusy = "";
        if (d && d.ok) {
          if (dryRun) {
            var chOk = d.channel === "lark_im" ? !!(d.imCheck && d.imCheck.ok) : !!d.webhookReady;
            var tbEnabled = !!(d.tableCheck && d.tableCheck.enabled);
            var tbOk = !tbEnabled || !!d.tableCheck.ok;
            var allOk = chOk && tbOk;
            var chStatus = d.channel === "android_native"
              ? (d.webhookReady ? (d.webhookSigned ? "安卓群机器人已设置（已设签名）" : "安卓群机器人已设置（未设签名）") : "还没设置安卓群机器人")
              : (d.channel === "cloud_relay"
                  ? (d.webhookReady ? (d.webhookSigned ? "手机中转和群机器人均已设置（已设签名）" : "手机中转和群机器人均已设置") : "已连上中转，但服务端还没设置群机器人")
                  : (d.channel === "lark_im"
                      ? ((d.imCheck && d.imCheck.detail) || (chOk ? "飞书账号发群可用" : "请先选定接收群"))
                      : (d.webhookReady ? (d.webhookSigned ? "群机器人已设置（已设签名）" : "群机器人已设置（未设签名）") : "还没设置队友群机器人")));
            var tbNote = tbEnabled ? (" · 团队表格：" + (d.tableCheck.detail || (tbOk ? "可写入" : "未就绪"))) : "";
            ui.teamLastLogTone = allOk ? "ok" : "warn";
            ui.teamLastLog = allOk
              ? ("发送设置检查完成，未发群（可以发送）：" + chStatus + tbNote)
              : ("还缺发送配置，未发群：" + chStatus + tbNote);
            showToast(allOk ? "发送设置检查完成，未发群" : "发送检查有缺项，未发群", { tone: allOk ? "ok" : "warn" });
          } else {
            if (d.config) ui.feishu.config = d.config;
            cap.storeRef.mutate(function (st) {
              st.teamProfile.memberName = memberName;
              st.teamProfile.lastPushAt = d.lastPushAt || new Date().toISOString();
            });
            ui.teamLastLogTone = "ok";
            var viaLabel = d.channel === "android_native"
              ? "安卓群机器人"
              : (d.channel === "cloud_relay"
                  ? "手机中转"
                  : (d.channel === "lark_im" ? "我的飞书账号" : "群机器人"));
            var dateZh = formatZhDate(tData.date);
            ui.teamLastLog = dateZh + " 的进度已发到队友群（通过" + viaLabel + "）" + (d.tableMessage ? (" · " + d.tableMessage) : "");
            showToast(dateZh + " 的进度已发到队友群", { tone: "ok" });
          }
        } else {
          ui.teamLastLogTone = "danger";
          ui.teamLastLog = (dryRun ? "发送检查没通过：" : "未能发群：") + ((d && d.error) || "请检查设置后重试");
          showToast(dryRun ? "发送检查没通过" : "未能发群，请查看原因", { tone: "danger" });
        }
        render();
      })
      .catch(function () {
        if (!isSameShareContext(cap, teamPushReqSeq)) return;
        ui.feishuBusy = "";
        ui.teamLastLogTone = "danger";
        ui.teamLastLog = dryRun ? "检查未完成，请检查网络连接后重试" : "未确认是否发出，先查看群聊（不会自动重发）";
        showToast(dryRun ? "检查未完成，请重试" : "未确认是否发出，请先查看群聊", { tone: "danger", persist: true });
        render();
      });
  }

  function buildBase6TablePushPayload(state, m) {
    if (!isLegacyMode()) {
      throw new Error("权限拦截：仅原版个人存档允许构造个人 6 表写入载荷");
    }
    // 1. Logs (skip review/invalid logs so bad rows never pollute Feishu)
    var logs = [];
    state.timeLogs.forEach(function (l) {
      var hrs = Number(l.hours);
      if (!isFinite(hrs) || hrs <= 0 || hrs > 24) return;
      var trMeta = DATA.tracks.filter(function (t) { return t.id === l.track; })[0];
      if (!trMeta) return;
      logs.push({
        id: l.id,
        feishuRecordId: l.feishuRecordId || "",
        date: l.date || "",
        rawDate: l.rawDate !== undefined ? l.rawDate : (l.date || ""),
        trackName: trMeta.name,
        hours: S.round2(hrs),
        note: l.note || ""
      });
    });

    // 2. Mistakes
    var mistakes = [];
    state.mistakes.forEach(function (mk) {
      if (!mk.title) return;
      mistakes.push({
        id: mk.id,
        feishuRecordId: mk.feishuRecordId || "",
        topicLabel: TOPIC_ID_TO_LABEL[mk.topicId] || mk.rawTopic || "1.数制/ADC/仪表",
        title: mk.title,
        reason: mk.reason || "",
        mastered: !!mk.mastered,
        date: mk.archiveDate || (mk.createdAt ? S.todayIso() : ""),
        rawDate: mk.rawDate !== undefined ? mk.rawDate : (mk.archiveDate || "")
      });
    });

    // 3. All 39 Tasks (zero hardcoded Feishu IDs in frontend; backend resolves local config recordIds or name)
    var tasks = [];
    DATA.d1Gates.forEach(function (g) {
      var cap = state.d1Gates[g.id] ? "independent" : (state.auxTaskStates[g.id] || "todo");
      tasks.push({ id: g.id, name: g.title, statusLabel: CAP_TO_LABEL[cap] || "未开始" });
    });
    DATA.weeks.forEach(function (w) {
      w.tasks.forEach(function (t) {
        var cap = (state.tasks[t.id] && state.tasks[t.id].status) || "todo";
        tasks.push({ id: t.id, name: t.title, statusLabel: CAP_TO_LABEL[cap] || "未开始" });
      });
    });
    DATA.v2Tasks.forEach(function (v) {
      var cap = (state.v2Tasks[v.id] && state.v2Tasks[v.id].done) ? "independent" : (state.auxTaskStates[v.id] || "todo");
      tasks.push({ id: v.id, name: v.title, statusLabel: CAP_TO_LABEL[cap] || "未开始" });
    });
    DATA.marchWeek1Checklist.forEach(function (mw) {
      var cap = state.marchWeek1[mw.id] ? "independent" : (state.auxTaskStates[mw.id] || "todo");
      tasks.push({ id: mw.id, name: mw.text, statusLabel: CAP_TO_LABEL[cap] || "未开始" });
    });

    // 4. All 7 Exams (resolved by backend config recordIds or exam name; conservative evidence mapping)
    var exams = [];
    DATA.exams.forEach(function (ex) {
      var r = state.exams[ex.id];
      var sgCount = ["sg1","sg2","sg3","sg4","sg5","sg6"].filter(function (k) { return !!(r.submitChecklist && r.submitChecklist[k]); }).length;
      var hasHardErr = !!(r.hasSubmitFailure || r.hasMajorRuleError || r.hasMajorFootprintError);
      var statusLabel = "未考";
      if (r.completed) {
        if (ex.isFuseGate) {
          statusLabel = m.fuse.status === "passed" ? "达标放行" : (m.fuse.status === "tripped" ? "触发熔断/待复盘" : "未考");
        } else {
          statusLabel = (hasHardErr || sgCount < 6) ? "触发熔断/待复盘" : "达标放行";
        }
      }
      var bodyUnder270 = (r.bodyMinutes !== null && r.bodyMinutes > 0 && r.bodyMinutes <= (ex.type === "lanqiao" ? 270 : 150)) || !!r.cloudBodyUnder270;
      var noHard = r.completed ? (!hasHardErr && sgCount === 6) : !!r.cloudNoHardError;
      var reopenOk = !!(r.submitChecklist && r.submitChecklist.sg6) || !!r.cloudReopenOk;

      exams.push({
        id: ex.id,
        name: ex.name,
        isLanqiao: ex.type === "lanqiao",
        statusLabel: statusLabel,
        bodyMinutes: r.bodyMinutes,
        checkMinutes: r.checkMinutes,
        objectiveScore: ex.type === "lanqiao" ? r.objectiveScore : null,
        bodyUnder270: bodyUnder270,
        noHardError: noHard,
        reopenOk: reopenOk,
        nextDayFixed: !!r.nextDayFixed,
        notes: r.notes || ""
      });
    });

    return { logs: logs, mistakes: mistakes, tasks: tasks, exams: exams };
  }

  function logSig(o) {
    return [o.date || "", o.track || "", S.round2(o.hours), o.note || ""].join("|");
  }

  function mkSig(o) {
    return [o.topicId || "", o.title || "", o.reason || "", o.mastered ? "1" : "0"].join("|");
  }

  function mergePulledFeishu6Tables(d) {
    if (!isLegacyMode()) {
      throw new Error("权限拦截：仅原版个人存档允许合并个人 6 表拉取数据");
    }
    var stats = { addedLogs: 0, updatedLogs: 0, addedMk: 0, updatedMk: 0, updatedTasks: 0, updatedExams: 0, conflicts: 0 };

    // Build lookup maps by localId (resolved by backend config) with task/exam name fallback
    var taskMetaById = {};
    var taskMetaByName = {};
    function regTaskMeta(kind, id, label) {
      var obj = { kind: kind, id: id, label: label };
      taskMetaById[id] = obj;
      if (label) taskMetaByName[label.trim()] = obj;
    }
    DATA.d1Gates.forEach(function (g) { regTaskMeta("d1", g.id, g.title); });
    DATA.weeks.forEach(function (w) {
      w.tasks.forEach(function (t) { regTaskMeta("week", t.id, t.title); });
    });
    DATA.v2Tasks.forEach(function (v) { regTaskMeta("v2", v.id, v.title); });
    DATA.marchWeek1Checklist.forEach(function (mw) { regTaskMeta("march", mw.id, mw.text); });

    var examMetaById = {};
    var examMetaByName = {};
    DATA.exams.forEach(function (ex) {
      examMetaById[ex.id] = ex;
      if (ex.name) examMetaByName[ex.name.trim()] = ex;
    });

    store.mutate(function (st) {
      var snaps = st.feishuSync.snapshots;
      var newConflicts = [];
      var delLogs = {};
      (st.feishuSync.deletedLocalIds.logs || []).forEach(function (x) { delLogs[x] = true; });
      var delMks = {};
      (st.feishuSync.deletedLocalIds.mistakes || []).forEach(function (x) { delMks[x] = true; });

      // 1. Merge Logs (strict same-batch dedup + record_id priority + 3-way conflict check!)
      var logByRid = {};
      var logById = {};
      st.timeLogs.forEach(function (l) {
        if (l.feishuRecordId) logByRid[l.feishuRecordId] = l;
        if (l.id) logById[l.id] = l;
      });
      var seenBatchLogs = {};
      (d.logs || []).forEach(function (pl) {
        var rid = pl.feishuRecordId || "";
        var pid = pl.id || (rid ? ("feishu_log_" + rid) : "");
        var batchKey = rid || pid;
        if (!batchKey || seenBatchLogs[batchKey]) return;
        seenBatchLogs[batchKey] = true;

        var mappedTrack = TRACK_NAME_TO_ID[pl.trackName] || "";
        var cloudObj = {
          id: pid,
          feishuRecordId: rid,
          date: pl.date || "",
          rawDate: pl.rawDate || "",
          track: mappedTrack,
          rawTrack: pl.trackName || "",
          hours: S.round2(pl.hours),
          note: pl.note || "",
          createdAt: new Date().toISOString()
        };

        var existing = (rid && logByRid[rid]) || logById[pid] || null;
        if (!existing) {
          if (delLogs[pid] || (rid && delLogs[rid])) return; // respect explicit local deletion
          st.timeLogs.push(cloudObj);
          if (rid) logByRid[rid] = cloudObj;
          logById[pid] = cloudObj;
          snaps.logs[rid || pid] = logSig(cloudObj);
          stats.addedLogs++;
        } else {
          if (rid && !existing.feishuRecordId) existing.feishuRecordId = rid;
          var key = rid || existing.id;
          var baseSig = snaps.logs[key];
          var locSig = logSig(existing);
          var cldSig = logSig(cloudObj);
          if (locSig === cldSig) {
            snaps.logs[key] = cldSig;
          } else if (!baseSig || baseSig === locSig) {
            existing.date = cloudObj.date;
            existing.rawDate = cloudObj.rawDate;
            existing.track = cloudObj.track;
            existing.rawTrack = cloudObj.rawTrack;
            existing.hours = cloudObj.hours;
            existing.note = cloudObj.note;
            snaps.logs[key] = cldSig;
            stats.updatedLogs++;
          } else if (baseSig === cldSig) {
            // Local-only edit: keep local, will be pushed next
          } else {
            newConflicts.push({
              table: "学时流水", kind: "log", key: key, localId: existing.id,
              label: (existing.date || "无日期") + " " + (existing.note || existing.id),
              localSummary: existing.date + " / " + existing.track + " / " + existing.hours + "h / " + existing.note,
              cloudSummary: cloudObj.date + " / " + (cloudObj.rawTrack || cloudObj.track) + " / " + cloudObj.hours + "h / " + cloudObj.note,
              cloudPayload: cloudObj
            });
          }
        }
      });

      // 2. Merge Mistakes
      var mkByRid = {};
      var mkById = {};
      st.mistakes.forEach(function (mk) {
        if (mk.feishuRecordId) mkByRid[mk.feishuRecordId] = mk;
        if (mk.id) mkById[mk.id] = mk;
      });
      var seenBatchMk = {};
      (d.mistakes || []).forEach(function (pm) {
        var rid = pm.feishuRecordId || "";
        var pid = pm.id || (rid ? ("feishu_mk_" + rid) : "");
        var batchKey = rid || pid;
        if (!batchKey || seenBatchMk[batchKey]) return;
        seenBatchMk[batchKey] = true;

        var mappedTopic = TOPIC_LABEL_TO_ID[pm.topicLabel] || "unknown";
        var cloudObj = {
          id: pid,
          feishuRecordId: rid,
          topicId: mappedTopic,
          rawTopic: pm.topicLabel || "",
          title: pm.title || "",
          reason: pm.reason || "",
          mastered: !!pm.mastered,
          archiveDate: pm.date || "",
          rawDate: pm.rawDate || "",
          createdAt: (pm.date && S.isValidIsoDate(pm.date)) ? (pm.date + "T00:00:00.000Z") : new Date().toISOString()
        };

        var existing = (rid && mkByRid[rid]) || mkById[pid] || null;
        if (!existing) {
          if (delMks[pid] || (rid && delMks[rid])) return;
          st.mistakes.unshift(cloudObj);
          if (rid) mkByRid[rid] = cloudObj;
          mkById[pid] = cloudObj;
          snaps.mistakes[rid || pid] = mkSig(cloudObj);
          stats.addedMk++;
        } else {
          if (rid && !existing.feishuRecordId) existing.feishuRecordId = rid;
          var key = rid || existing.id;
          var baseSig = snaps.mistakes[key];
          var locSig = mkSig(existing);
          var cldSig = mkSig(cloudObj);
          if (locSig === cldSig) {
            snaps.mistakes[key] = cldSig;
          } else if (!baseSig || baseSig === locSig) {
            existing.topicId = cloudObj.topicId;
            existing.rawTopic = cloudObj.rawTopic;
            existing.title = cloudObj.title;
            existing.reason = cloudObj.reason;
            existing.mastered = cloudObj.mastered;
            existing.archiveDate = cloudObj.archiveDate;
            snaps.mistakes[key] = cldSig;
            stats.updatedMk++;
          } else if (baseSig === cldSig) {
            // Keep local edit
          } else {
            newConflicts.push({
              table: "蓝桥错题本", kind: "mistake", key: key, localId: existing.id,
              label: existing.title || existing.id,
              localSummary: (existing.mastered ? "[已掌握]" : "[未掌握]") + " " + existing.title + " | " + existing.reason,
              cloudSummary: (cloudObj.mastered ? "[已掌握]" : "[未掌握]") + " " + cloudObj.title + " | " + cloudObj.reason,
              cloudPayload: cloudObj
            });
          }
        }
      });

      // 3. Merge 39 Tasks (preserves 4-state capability without overwriting local Iron Law proof!)
      (d.tasks || []).forEach(function (pt) {
        var meta = (pt.localId && taskMetaById[pt.localId]) || (pt.name && taskMetaByName[String(pt.name).trim()]) || null;
        if (!meta) return;
        var cloudCap = LABEL_TO_CAP[pt.statusLabel] || "todo";
        var localCap = "todo";
        if (meta.kind === "week") localCap = (st.tasks[meta.id] && st.tasks[meta.id].status) || "todo";
        else if (meta.kind === "d1") localCap = st.d1Gates[meta.id] ? "independent" : (st.auxTaskStates[meta.id] || "todo");
        else if (meta.kind === "v2") localCap = (st.v2Tasks[meta.id] && st.v2Tasks[meta.id].done) ? "independent" : (st.auxTaskStates[meta.id] || "todo");
        else if (meta.kind === "march") localCap = st.marchWeek1[meta.id] ? "independent" : (st.auxTaskStates[meta.id] || "todo");

        var baseCap = snaps.tasks[meta.id];
        if (localCap === cloudCap) {
          snaps.tasks[meta.id] = cloudCap;
        } else if (!baseCap || baseCap === localCap) {
          applyTaskStatus(st, meta, cloudCap);
          snaps.tasks[meta.id] = cloudCap;
          stats.updatedTasks++;
        } else if (baseCap === cloudCap) {
          // Local changed only
        } else {
          newConflicts.push({
            table: "核心任务", kind: "task", key: meta.id, meta: meta,
            label: meta.label,
            localSummary: capDisplay(localCap).label,
            cloudSummary: capDisplay(cloudCap).label,
            cloudPayload: cloudCap
          });
        }
      });

      // 4. Merge 7 Exams (conservative: never forges local sg1..sg6 from 3 cloud booleans!)
      (d.exams || []).forEach(function (pe) {
        var ex = (pe.localId && examMetaById[pe.localId]) || (pe.name && examMetaByName[String(pe.name).trim()]) || null;
        if (!ex) return;
        var cur = st.exams[ex.id];
        var cloudDone = (pe.statusLabel === "达标放行" || pe.statusLabel === "触发熔断/待复盘");
        var cloudSig = [cloudDone ? "1" : "0", pe.bodyMinutes == null ? "" : pe.bodyMinutes, pe.checkMinutes == null ? "" : pe.checkMinutes, pe.objectiveScore == null ? "" : pe.objectiveScore, pe.notes || ""].join("|");
        var locSig = [cur.completed ? "1" : "0", cur.bodyMinutes == null ? "" : cur.bodyMinutes, cur.checkMinutes == null ? "" : cur.checkMinutes, cur.objectiveScore == null ? "" : cur.objectiveScore, cur.notes || ""].join("|");
        var baseSig = snaps.exams[ex.id];

        if (locSig === cloudSig) {
          snaps.exams[ex.id] = cloudSig;
        } else if (!baseSig || baseSig === locSig) {
          cur.completed = cloudDone;
          if (pe.bodyMinutes != null) cur.bodyMinutes = Number(pe.bodyMinutes);
          if (pe.checkMinutes != null) cur.checkMinutes = Number(pe.checkMinutes);
          if (ex.type === "lanqiao" && pe.objectiveScore != null) cur.objectiveScore = Number(pe.objectiveScore);
          cur.nextDayFixed = !!pe.nextDayFixed;
          cur.cloudBodyUnder270 = !!pe.bodyUnder270;
          cur.cloudNoHardError = !!pe.noHardError;
          cur.cloudReopenOk = !!pe.reopenOk;
          if (pe.statusLabel === "触发熔断/待复盘" && !pe.reopenOk) cur.hasSubmitFailure = true;
          if (pe.notes !== undefined) cur.notes = pe.notes || "";
          snaps.exams[ex.id] = cloudSig;
          stats.updatedExams++;
        } else if (baseSig === cloudSig) {
          // Local changed only
        } else {
          newConflicts.push({
            table: "真题与模考", kind: "exam", key: ex.id, examId: ex.id,
            label: examDisplay(ex).name,
            localSummary: (cur.completed ? "已考" : "未考") + " / 设计 " + (cur.bodyMinutes == null ? "-" : cur.bodyMinutes) + " 分钟 / 检查 " + (cur.checkMinutes == null ? "-" : cur.checkMinutes) + " 分钟",
            cloudSummary: (cloudDone ? "已考" : "未考") + " / 设计 " + (pe.bodyMinutes == null ? "-" : pe.bodyMinutes) + " 分钟 / 检查 " + (pe.checkMinutes == null ? "-" : pe.checkMinutes) + " 分钟",
            cloudPayload: pe
          });
        }
      });

      st.feishuSync.conflicts = newConflicts;
      st.feishuSync.cloudWeeks = Array.isArray(d.weeks) ? d.weeks : st.feishuSync.cloudWeeks;
      st.feishuSync.lastPullAt = d.lastPullAt || new Date().toISOString();
      st.feishuSync.lastReconcileAt = st.feishuSync.lastPullAt;
      stats.conflicts = newConflicts.length;
    }, "feishuPull");

    return stats;
  }

  function applyTaskStatus(st, meta, cap) {
    if (meta.kind === "week") {
      if (st.tasks[meta.id]) {
        st.tasks[meta.id].status = cap;
        st.tasks[meta.id].updatedAt = new Date().toISOString();
      }
    } else if (meta.kind === "d1") {
      st.d1Gates[meta.id] = (cap === "independent");
      st.auxTaskStates[meta.id] = cap;
    } else if (meta.kind === "v2") {
      if (st.v2Tasks[meta.id]) st.v2Tasks[meta.id].done = (cap === "independent");
      st.auxTaskStates[meta.id] = cap;
    } else if (meta.kind === "march") {
      st.marchWeek1[meta.id] = (cap === "independent");
      st.auxTaskStates[meta.id] = cap;
    }
  }

  function sendFeishuPush(payload) {
    if (!isLegacyMode()) {
      showToast("仅原版个人存档支持发送个人报告", { tone: "warn" });
      return;
    }
    if (!ui.feishu.available) {
      showToast("请从电脑桌面打开工作台后再发送个人报告", { tone: "warn" });
      return;
    }
    var capId = appState.ctx.id;
    var capEpoch = appState.ctx.epoch;
    var destLabel = payload.channel === "lark_im"
      ? ((ui.feishu.config && ui.feishu.config.chatName) || "指定群聊")
      : "报告接收机器人";
    ui.feishuBusy = "push";
    render();
    fetch("./api/feishu/push", {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(payload)
    })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (!isCurrentEpoch(capId, capEpoch)) return;
        ui.feishuBusy = "";
        if (d.ok) {
          ui.feishuReportLogTone = "ok";
          ui.feishuReportLog = "报告已发到 " + destLabel;
          showToast("报告已发到 " + destLabel, { tone: "ok" });
        } else {
          ui.feishuReportLogTone = "danger";
          ui.feishuReportLog = "报告未发出：" + (d.error || "请检查接收设置后重试");
          showToast("报告未发出，请查看报告区提示", { tone: "danger" });
        }
        render();
      })
      .catch(function () {
        if (!isCurrentEpoch(capId, capEpoch)) return;
        ui.feishuBusy = "";
        ui.feishuReportLogTone = "danger";
        ui.feishuReportLog = "发送结果未确认，请先查看接收群聊（不会自动重发）";
        showToast("发送结果未确认，请先查看接收群聊", { tone: "danger", persist: true });
        render();
      });
  }

  /* ---------- Render Orchestrator ---------- */

  // The store emits synchronously. A blur commit must not replace the next
  // input before its click or Tab event arrives.
  var committingField = false;
  function commitField(write) {
    if (!store) return;
    committingField = true;
    try { store.mutate(write); }
    finally { committingField = false; }
  }

  function syncDeskWideSlots() {
    var root = $("view-root");
    if (!root || phoneScreen.matches || !isRouteBMode() || !store) return;
    if (store.state.activeView === "exams") {
      var detailHost = $("desk-exam-detail");
      var editor = root.querySelector(".exam-editor");
      var expandedCard = root.querySelector(".exam-card.is-expanded");
      if (!detailHost) return;
      var wide = root.clientWidth >= 880;
      if (wide && editor && expandedCard) {
        var titleEl = expandedCard.querySelector(".exam-title span");
        var headTitle = titleEl ? titleEl.textContent : "当前场次";
        if (editor.parentNode !== detailHost) {
          detailHost.innerHTML = '<div class="card-header" style="margin-bottom:6px;"><h3 class="card-title">' + esc(headTitle) + '</h3></div>';
          detailHost.appendChild(editor);
        }
        detailHost.hidden = false;
      } else {
        if (editor && expandedCard && editor.parentNode !== expandedCard) {
          expandedCard.appendChild(editor);
        }
        detailHost.hidden = true;
      }
    }
  }

  function render() {
    var root = $("view-root");
    if (!root) return;
    renderAccountChip();

    // 1. Overlay modes (Onboarding, Plan Preview/Editor, Plan Picker, Built-in Demo Preview, Legacy Recovery)
    if (appState.overlayMode) {
      renderSidebar(null, null);
      updateMobileNav();
      root.dataset.page = "overlay:" + appState.overlayMode;
      root.dataset.instanceId = appState.ctx ? appState.ctx.id : "";
      root.removeAttribute("aria-busy");
      if (appState.overlayMode === "onboarding") root.innerHTML = renderOnboardingView();
      else if (appState.overlayMode === "preview") root.innerHTML = renderPlanPreviewView();
      else if (appState.overlayMode === "picker") {
        root.innerHTML = renderPlanPickerView();
        patchCloudIndicators(root);
      }
      else if (appState.overlayMode === "preview_builtin") root.innerHTML = renderBuiltinPreviewView();
      else if (appState.overlayMode === "legacy_recovery") root.innerHTML = renderLegacyRecoveryView();
      else if (appState.overlayMode === "legacy_origin") root.innerHTML = renderLegacyOriginView();
      return;
    }

    if (!hasActivePlan()) {
      renderSidebar(null, null);
      updateMobileNav();
      root.innerHTML = '<div class="card"><div class="empty-state">正在读取学习计划…</div></div>';
      return;
    }

    var ctx = appState.ctx;
    var state = store.state;
    // F02 #3: Keep active ctx.plan / permissions / legal view / growth binding in lockstep with store.compiled!
    if (!store.isLegacy && store.compiled && ctx.plan !== store.compiled) {
      ctx.plan = store.compiled;
      ctx.mode = store.compiled.mode;
      ctx.permissions = store.compiled.capabilities;
      if (store.compiled.visibleViews.indexOf(state.activeView) === -1) {
        state.activeView = "today";
      }
      bindGrowthContext(ctx);
    }
    var visible = getVisibleViews();
    if (visible.indexOf(state.activeView) === -1) {
      state.activeView = "today";
    }

    // 2. Generic PlanV1 Mode
    if (ctx.plan.mode === "generic") {
      var gm = S.computeGenericMetrics(ctx.plan, state);
      renderSidebar(state, gm);
      updateMobileNav();

      if (committingField) return;

      var sameInstG = root.dataset.instanceId === ctx.id;
      var sameViewG = sameInstG && root.dataset.page === state.activeView;
      var sameDateG = !$("g-eff-date") || $("g-eff-date").defaultValue === gm.date;
      if (!sameViewG || !sameDateG) ui.folds = Object.create(null);
      var keyG = sameViewG && root.contains(document.activeElement) ? focusKey(document.activeElement) : "";
      var foldsG = ui.folds;
      if (sameViewG && sameDateG) root.querySelectorAll("details").forEach(function (el) {
        foldsG[el.dataset.fold || "default"] = el.open;
      });
      var draftG = {};
      if (sameViewG && sameDateG) {
        root.querySelectorAll("#g-quick-track, #g-quick-dur, #g-quick-note, #g-mk-topic, #g-mk-title, #g-mk-reason, #g-add-task-title")
          .forEach(function (field) { draftG[field.id] = field.value; });
      }
      root.dataset.instanceId = ctx.id;
      root.dataset.page = state.activeView;
      root.dataset.planMode = "generic";
      if (state.activeView === "today") root.innerHTML = renderGenericTodayView(ctx, gm);
      else if (state.activeView === "schedule") root.innerHTML = renderGenericScheduleView(ctx, gm);
      else if (state.activeView === "exams") root.innerHTML = renderGenericEventsView(ctx, gm);
      else if (state.activeView === "feishu") root.innerHTML = renderGenericShareView(ctx, gm);

      Object.keys(draftG).forEach(function (id) { if ($(id)) $(id).value = draftG[id]; });
      if (phoneScreen.matches) {
        var gmMeta = getViewDisplayMeta(state.activeView);
        root.insertAdjacentHTML("afterbegin", '<p class="phone-guide"><span class="song-seal" aria-hidden="true">' +
          esc(gmMeta.seal) + '</span><span class="phone-guide-text">' + esc(gmMeta.guide) + '</span></p>');
      }
      root.querySelectorAll("details").forEach(function (el) {
        var id = el.dataset.fold || "default";
        if (id in foldsG) el.open = foldsG[id];
      });
      root.querySelectorAll(".tab-btn, .preset-row button").forEach(function (button) {
        button.setAttribute("aria-pressed", String(button.matches(".active, .selected")));
      });
      if (keyG && $("modal-root").hidden) {
        var nextG = root.querySelector(keyG);
        if (nextG && !nextG.disabled) nextG.focus({ preventScroll: true });
      }
      patchGrowthViewAugments();
      return;
    }

    // 3. Route B Mode (legacy OR builtin_copy)
    var m = S.computeMetrics(state, DATA);
    renderSidebar(state, m);
    updateMobileNav();

    if (committingField) {
      if (state.activeView === "exams") {
        var exam = DATA.exams.find(function (ex) { return ex.id === expandedExam(); });
        var cardEl = exam && root.querySelector('.exam-card[data-exam-id="' + exam.id + '"]');
        var badge = cardEl && cardEl.querySelector(".exam-actions .badge");
        if (badge && exam) badge.outerHTML = examStatus(exam, state.exams[exam.id], m);
        var fuseNode = root.querySelector(".exam-fuse");
        if (fuseNode) fuseNode.outerHTML = examFuseBanner(m);
        var fuseTitle = root.querySelector('[data-fold="fuse"] summary span');
        if (fuseTitle) fuseTitle.textContent = "模考 1 与预研 · " + fuseLabel(m);
        var stratTitle = root.querySelector('[data-fold="desk-fuse-strategy"] summary span');
        if (stratTitle) stratTitle.textContent = "预研安排 · " + fuseLabel(m);
      }
      return;
    }

    var sameInst = root.dataset.instanceId === ctx.id;
    var sameView = sameInst && root.dataset.page === state.activeView;
    var sameDate = !$("input-eff-date") || $("input-eff-date").defaultValue === m.effDate;
    if (!sameDate || !sameView) {
      ui.showWeekTasks = false;
      ui.folds = Object.create(null);
    }
    var key = sameView && root.contains(document.activeElement) ? focusKey(document.activeElement) : "";
    var folds = ui.folds;
    if (sameView && sameDate) root.querySelectorAll("details").forEach(function (el) {
      folds[el.dataset.fold || "default"] = el.open;
    });
    var draft = {};
    if (sameView && sameDate) {
      root.querySelectorAll("#quick-track, #quick-hours, #quick-note, #mk-topic, #mk-title, #mk-reason")
        .forEach(function (field) { draft[field.id] = field.value; });
    }
    root.dataset.instanceId = ctx.id;
    root.dataset.page = state.activeView;
    root.dataset.planMode = "builtin";
    if (state.activeView === "today") root.innerHTML = renderTodayView(state, m);
    else if (state.activeView === "schedule") root.innerHTML = renderScheduleView(state, m);
    else if (state.activeView === "exams") root.innerHTML = renderExamsView(state, m);
    else if (state.activeView === "v2") root.innerHTML = renderV2View(state, m);
    else if (state.activeView === "roadmap") root.innerHTML = renderRoadmapView(state, m);
    else if (state.activeView === "feishu") {
      // Built-in demo copy NEVER sees private 6-table sync or personal report!
      root.innerHTML = isLegacyMode() ? renderFeishuView(state, m) : renderGenericShareView(ctx, m);
    }

    Object.keys(draft).forEach(function (id) { if ($(id)) $(id).value = draft[id]; });
    if (phoneScreen.matches && phonePages[state.activeView]) {
      var page = phonePages[state.activeView];
      root.insertAdjacentHTML("afterbegin", '<p class="phone-guide"><span class="song-seal" aria-hidden="true">' +
        page.seal + '</span><span class="phone-guide-text">' + esc(state.activeView === "feishu" && !isPhoneClient() ? (isLegacyMode() ? "同步我的记录，或把进度发到群里。" : "整理摘要或发群，不会连接个人 6 表。") : page.guide) + '</span></p>');
    }
    root.querySelectorAll("details").forEach(function (el) {
      var id = el.dataset.fold || "default";
      if (id in folds) el.open = folds[id];
    });
    root.querySelectorAll(".tab-btn, .preset-row button, .gpa-option").forEach(function (button) {
      button.setAttribute("aria-pressed", String(button.matches(".active, .selected")));
    });
    root.querySelectorAll(".data-table").forEach(function (table) {
      var headers = table.querySelectorAll("th");
      table.querySelectorAll("td").forEach(function (cell) {
        cell.dataset.label = headers[cell.cellIndex].textContent;
      });
    });
    if (state.activeView === "feishu" && isLegacyMode()) {
      var busy = !ui.feishu.loaded || !!ui.feishuBusy;
      root.setAttribute("aria-busy", String(busy));
      if (busy) {
        var busyButton = $(({
          refresh: "btn-feishu-refresh", base_pull: "btn-fs-base-pull", base_push: "btn-fs-base-push",
          verify: "btn-fs-verify", team_dry: "btn-team-dryrun", team_push: "btn-team-push", push: "btn-fs-push-now"
        })[ui.feishuBusy || "refresh"]);
        if (busyButton) busyButton.setAttribute("aria-busy", "true");
        root.querySelectorAll("#fs-channel, #team-channel, #chk-team-table, [data-pick-chat], [data-pick-team-chat], [data-resolve-conflict]")
          .forEach(function (control) { control.disabled = true; });
      }
    } else root.removeAttribute("aria-busy");

    if (key && $("modal-root").hidden) {
      var next = root.querySelector(key);
      if (next && !next.disabled) next.focus({ preventScroll: true });
    }
    syncDeskWideSlots();
    patchGrowthViewAugments();
  }

  /* ---------- Live Timer Tick (independent of current tab!) ---------- */

  function ensureTimerTicker() {
    if (ui.timerInterval) return;
    ui.timerInterval = setInterval(function () {
      if (!hasActivePlan() || !store || !store.state || !store.state.timer) return;
      var t = store.state.timer;
      if (!t.running) {
        syncTimerDocumentTitle();
        return;
      }
      var cur = getTimerCurrentSeconds(t);
      var formatted = formatHms(cur);
      var readout = $("live-timer-readout");
      if (readout) {
        readout.textContent = formatted;
        var commitBtn = $("btn-timer-commit");
        if (commitBtn) {
          var elSec = getTimerElapsedSeconds(t);
          commitBtn.textContent = isGenericMode()
            ? genericTimerCommitLabel(elSec)
            : timerCommitLabel(elSec);
        }
      }
      var sideTime = $("sidebar-focus-time");
      if (sideTime) sideTime.textContent = "计时中 " + formatted;
      syncTimerDocumentTitle();
      if (t.mode === "countdown" && cur === 0) {
        ui.deskTimerFinished = true;
        store.mutate(function (st) {
          st.timer.accumulatedSec = st.timer.targetSeconds;
          st.timer.running = false;
          st.timer.startedAt = null;
        });
        syncTimerDocumentTitle();
        // F11: Single completion toast; NEVER borrow gamification audio as timer alarm (G:378-383, 608)
        showToast("时间到，别忘了记入时长", { target: "timer-feedback", tone: "ok", persist: true });
      }
    }, 500);
  }

  function toggleTimerRunning() {
    if (!hasActivePlan() || !store) return;
    if (isGenericMode()) {
      toggleGenericTimerRunning();
      return;
    }
    var willStart = !store.state.timer.running;
    if (willStart) ui.deskTimerFinished = false;
    store.mutate(function (st) {
      if (st.timer.running) {
        st.timer.accumulatedSec = getTimerElapsedSeconds(st.timer);
        st.timer.running = false;
        st.timer.startedAt = null;
      } else {
        st.timer.running = true;
        st.timer.startedAt = Date.now();
      }
    });
    showToast(willStart ? "计时中" : "已暂停计时", { target: "timer-feedback", tone: "info" });
  }

  var timerCommitInFlight = false;
  var pendingTimerOpId = "";

  // F10 #1/#2: Single atomic Route B timer commit (log + reset in ONE mutate) waiting for durable flush!
  function commitRouteBTimer(onAfterSaved) {
    if (!store || !isRouteBMode() || timerCommitInFlight) return Promise.resolve({ ok: false, busy: true });
    var elapsed = getTimerElapsedSeconds(store.state.timer);
    if (elapsed < 60) {
      var leftSec = Math.max(1, 60 - elapsed);
      showToast("还差 " + leftSec + " 秒满 1 分钟（也可改用手动记录）", { target: "timer-feedback", tone: "warn" });
      return Promise.resolve({ ok: false, short: true });
    }
    var capCtx = appState.ctx;
    var capEpoch = appState.epoch;
    var hrs = S.round2(Math.max(0.02, Math.round((elapsed / 3600) * 100) / 100));
    var trk = store.state.timer.track;
    var lbl = presetDisplay(store.state.timer.presetLabel);
    var tTitle = store.state.timer.taskTitle || "";
    var m = S.computeMetrics(store.state);
    var date = m.effDate;
    if (!S.isValidIsoDate(date)) {
      showToast("请选择有效日期", { target: "timer-feedback", tone: "danger", persist: true });
      return Promise.resolve({ ok: false });
    }
    var accWeek = S.getAccountingWeekForDate(date);
    if (trk === "v2") {
      if (!m.fuse.v2Unlocked) {
        showToast(m.fuse.v2Cancelled ? "本次预研已取消，不能再记预研时间" : (m.fuse.status === "incomplete" ? "请先补填模考 1 用时" : "先完成模考 1"), { target: "timer-feedback", tone: "warn", persist: true });
        return Promise.resolve({ ok: false });
      }
      if (!accWeek || accWeek.id !== "w6") {
        showToast("请选择 2 月 14–20 日（第 6 周）记录预研时间", { target: "timer-feedback", tone: "warn", persist: true });
        return Promise.resolve({ ok: false });
      }
      if (m.v2Remaining <= 0 || hrs > m.v2Remaining + 1e-6) {
        showToast(m.v2Remaining <= 0 ? "6 小时已用完，不能再记预研时间" : ("只剩 " + m.v2Remaining + " 小时，请减少时长"), { target: "timer-feedback", tone: "warn", persist: true });
        return Promise.resolve({ ok: false });
      }
    }
    var opId = pendingTimerOpId || S.generateId("l_");
    pendingTimerOpId = opId;
    var noteStr = tTitle
      ? ("计时 · " + tTitle + "（" + hrs + " 小时）")
      : ("计时 · " + lbl + "（" + hrs + " 小时）");
    var newLog = {
      id: opId,
      feishuRecordId: "",
      date: date,
      rawDate: date,
      track: trk,
      rawTrack: getTrackMeta(trk).name,
      hours: hrs,
      note: noteStr.trim(),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    timerCommitInFlight = true;
    registerGrowthIntent("time", $("btn-timer-commit"), { eligible: date === S.todayIso() });
    var mutated = store.mutate(function (st) {
      if (!st.timeLogs.some(function (x) { return x.id === opId; })) {
        st.timeLogs.push(newLog);
      }
      st.timer.running = false;
      st.timer.startedAt = null;
      st.timer.accumulatedSec = 0;
      st.timer.taskId = "";
      st.timer.taskTitle = "";
    });
    if (mutated === false) {
      timerCommitInFlight = false;
      showToast("正在应用云端更新，请稍后再试", { target: "timer-feedback", tone: "warn" });
      return Promise.resolve({ ok: false });
    }
    return S.flushAndConfirm(store).then(function (res) {
      timerCommitInFlight = false;
      if (appState.epoch !== capEpoch || appState.ctx !== capCtx) return { ok: false, stale: true };
      if (!res || !res.ok) {
        showToast("保存计时失败，记录仍保留在本机草稿，可重试保存或导出备份", { target: "timer-feedback", tone: "danger", persist: true });
        return { ok: false };
      }
      pendingTimerOpId = "";
      ui.deskTimerFinished = false;
      showToast("已为 " + formatZhDate(date) + " 记录 " + trackDisplay(trk).name + " " + hrs + " 小时", { target: "timer-feedback", tone: "ok" });
      if (typeof onAfterSaved === "function") onAfterSaved();
      return { ok: true };
    });
  }

  // F10 #1: Unified pre-change guard for running or non-zero timers (never silently drops or transfers elapsed time!)
  function guardTimerBeforeChange(opts) {
    var o = opts || {};
    if (!store || !store.state || !store.state.timer) {
      if (typeof o.onSwitch === "function") o.onSwitch();
      return;
    }
    var tm = store.state.timer;
    var elapsed = getTimerElapsedSeconds(tm);
    if (!tm.running && elapsed <= 0) {
      if (typeof o.onSwitch === "function") o.onSwitch();
      return;
    }
    var isGen = isGenericMode();
    var canSave = elapsed >= 60;
    var btns = [
      { label: "继续原计时", cls: "btn-secondary", defaultFocus: true, onClick: function () {
        if (typeof o.onCancel === "function") o.onCancel();
      }}
    ];
    if (canSave && !o.hideSave) {
      btns.push({
        label: "先保存再" + (o.verb || "切换"),
        cls: "btn-primary",
        keepOpen: true,
        onClick: function () {
          if (isGen) {
            commitGenericTimer(function () {
              if (typeof o.onSwitch === "function") o.onSwitch();
            });
          } else {
            commitRouteBTimer(function () {
              closeModal();
              if (typeof o.onSwitch === "function") o.onSwitch();
            });
          }
        }
      });
    }
    btns.push({
      label: "放弃本轮计时",
      cls: "btn-danger",
      keepOpen: true,
      onClick: function () {
        openModal(
          "确认放弃这段计时吗？",
          "<p>将清零已计的 <strong>" + esc(formatHms(elapsed)) + "</strong>（不生成记录），并" + esc(o.actionDesc || "执行切换") + "。</p>",
          [
            { label: "取消", cls: "btn-secondary", defaultFocus: true, onClick: function () {
              if (typeof o.onCancel === "function") o.onCancel();
            }},
            { label: "确认放弃", cls: "btn-danger", onClick: function () {
              pendingTimerOpId = "";
              ui.deskTimerFinished = false;
              if (typeof o.onSwitch === "function") o.onSwitch();
            }}
          ]
        );
      }
    });
    openModal(
      o.title || ("已有未保存计时（" + formatHms(elapsed) + "）"),
      "<p>" + esc(o.body || ("当前已计时 " + formatHms(elapsed) + "。" + (o.actionDesc || "此操作") + "不会自动把旧时长转给新目标，请选择处理方式：")) + "</p>",
      btns
    );
  }

  function toggleTaskFocus(taskId) {
    var taskObj = null;
    DATA.weeks.forEach(function (w) { w.tasks.forEach(function (t) { if (t.id === taskId) taskObj = t; }); });
    if (!taskObj) return;
    var dispTitle = taskDisplayTitle(taskObj);
    var m = S.computeMetrics(store.state);
    if (taskObj.track === "v2" && !m.fuse.v2Unlocked) {
      showToast(m.fuse.v2Cancelled ? "本次预研已取消，暂不能为这项计时" : "先完成模考 1，暂不能为这项计时", { target: "timer-feedback", tone: "warn" });
      return;
    }
    var cur = store.state.timer;
    if (cur.running && cur.taskId === taskId) {
      store.mutate(function (st) {
        st.timer.accumulatedSec = getTimerElapsedSeconds(st.timer);
        st.timer.running = false;
        st.timer.startedAt = null;
      });
      showToast("已暂停计时：" + dispTitle, { target: "timer-feedback", tone: "info" });
      return;
    }
    if (!cur.running && cur.taskId === taskId) {
      ui.deskTimerFinished = false;
      store.mutate(function (st) {
        st.timer.running = true;
        st.timer.startedAt = Date.now();
      });
      showToast("继续计时：" + dispTitle, { target: "timer-feedback", tone: "info" });
      return;
    }
    var startNewTask = function () {
      var mNow = S.computeMetrics(store.state);
      if (taskObj.track === "v2" && !mNow.fuse.v2Unlocked) {
        showToast("预研状态已变，暂不能为此项计时", { target: "timer-feedback", tone: "warn" });
        return;
      }
      ui.deskTimerFinished = false;
      store.mutate(function (st) {
        st.timer.accumulatedSec = 0;
        st.timer.taskId = taskObj.id;
        st.timer.taskTitle = dispTitle;
        st.timer.track = taskObj.track;
        st.timer.running = true;
        st.timer.startedAt = Date.now();
      });
      showToast("开始计时：" + dispTitle, { target: "timer-feedback", tone: "ok" });
    };
    guardTimerBeforeChange({
      verb: "切换",
      actionDesc: "切换到任务「" + dispTitle + "」",
      onSwitch: startNewTask
    });
  }

  /* ---------- Validated Time Log Entry (single-caliber guard) ---------- */

  function addTimeLog(track, hours, note, explicitDate, feedbackTarget) {
    var targetSlot = feedbackTarget || "quick-feedback";
    var h = S.round2(hours);
    if (!isFinite(h) || h <= 0 || h > 24) {
      showToast("请输入大于 0 且不超过 24 的小时数（最多两位小数）", { target: targetSlot, tone: "danger", persist: true });
      return false;
    }
    var m = S.computeMetrics(store.state);
    var date = explicitDate || m.effDate;
    if (!S.isValidIsoDate(date)) {
      showToast("请选择有效日期", { target: targetSlot, tone: "danger", persist: true });
      return false;
    }
    var accWeek = S.getAccountingWeekForDate(date);

    // Strict V2.0 guard: block planned V2 additions unless Mock 1 passed, in W6, and within 6h global cap
    if (track === "v2") {
      if (!m.fuse.v2Unlocked) {
        showToast(m.fuse.v2Cancelled ? "本次预研已取消，不能再记预研时间" : (m.fuse.status === "incomplete" ? "请先补填模考 1 用时" : "先完成模考 1"), { target: targetSlot, tone: "warn", persist: true });
        return false;
      }
      if (!accWeek || accWeek.id !== "w6") {
        showToast("请选择 2 月 14–20 日（第 6 周）记录预研时间", { target: targetSlot, tone: "warn", persist: true });
        return false;
      }
      if (m.v2Remaining <= 0) {
        showToast("6 小时已用完，不能再记预研时间", { target: targetSlot, tone: "warn", persist: true });
        return false;
      }
      if (h > m.v2Remaining + 1e-6) {
        showToast("只剩 " + m.v2Remaining + " 小时，请减少时长", { target: targetSlot, tone: "warn", persist: true });
        return false;
      }
    }

    var newLog = {
      id: "log_" + Date.now() + "_" + Math.floor(Math.random() * 1000),
      feishuRecordId: "",
      date: date,
      rawDate: date,
      track: track,
      rawTrack: getTrackMeta(track).name,
      hours: h,
      note: (note || "").trim(),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    registerGrowthIntent("time", targetSlot === "timer-feedback" ? $("btn-timer-commit") : $("btn-quick-log"), {
      eligible: date === S.todayIso()
    });
    store.mutate(function (st) { st.timeLogs.push(newLog); });

    var cls = S.classifyTimeLog(newLog, m.fuse);
    var dateZh = formatZhDate(date);
    var trackName = trackDisplay(track).name;
    if (cls.kind === "review") {
      showToast("已记录，计划外不计入目标（" + dateZh + " · " + h + " 小时）", { target: targetSlot, tone: "warn" });
    } else if (cls.kind === "non_committed") {
      showToast("已记录，假期或返校时间另算（" + dateZh + " · " + h + " 小时）", { target: targetSlot, tone: "info" });
    } else if (cls.kind === "buffer") {
      showToast("已为 " + dateZh + " 记录备用时间 " + h + " 小时（另算）", { target: targetSlot, tone: "ok" });
    } else {
      showToast("已为 " + dateZh + " 记录 " + trackName + " " + h + " 小时", { target: targetSlot, tone: "ok" });
    }
    return true;
  }

  /* ---------- Event Delegation ---------- */

  var narrowScreen = global.matchMedia("(max-width: 960px)");
  var drawerReturn = null;

  function updateMobileNav() {
    var nav = $("mobile-nav");
    if (!nav || !phoneScreen.matches) return;
    if (appState.overlayMode || !hasActivePlan() || !store) {
      nav.dataset.active = "more";
      nav.querySelectorAll("button").forEach(function (button) {
        button.removeAttribute("aria-current");
      });
      return;
    }
    var page = store.state.activeView;
    var tab = page === "roadmap" || page === "v2" ? "more" : page;
    nav.dataset.active = tab;
    nav.querySelectorAll("button").forEach(function (button) {
      if (!button.hidden && button.dataset.mobile === tab) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    });
  }

  function setDrawer(open) {
    var sidebar = $("sidebar");
    var wasOpen = sidebar.classList.contains("open");
    if (open && !wasOpen) drawerReturn = document.activeElement;
    open = open && narrowScreen.matches;
    sidebar.classList.toggle("open", open);
    sidebar.inert = narrowScreen.matches && !open;
    $("btn-menu").setAttribute("aria-expanded", String(open));
    $("sidebar-backdrop").classList.toggle("open", open);
    $("main-content").inert = open;
    var mobNav = $("mobile-nav");
    if (mobNav) {
      mobNav.inert = open;
      var moreBtn = mobNav.querySelector('[data-mobile="more"]');
      if (moreBtn) moreBtn.setAttribute("aria-expanded", String(open));
    }
    document.body.classList.toggle("drawer-open", open);
    if (open) {
      if (phoneScreen.matches) sidebar.scrollTop = 0;
      var focusTarget = sidebar.querySelector(".nav-item.active:not([hidden])") || $("btn-plans") || $("btn-close-menu");
      if (focusTarget) focusTarget.focus({ preventScroll: phoneScreen.matches });
    }
    else if (wasOpen && narrowScreen.matches) {
      var trigger = drawerReturn && drawerReturn.offsetWidth && drawerReturn.closest("button") ? drawerReturn : $("btn-menu");
      trigger.focus({ preventScroll: true });
    }
  }

  function switchView(view) {
    if (!hasActivePlan() || !store) return;
    if (appState.overlayMode) {
      if (!tryLeaveOverlay(function () { switchView(view); })) return;
    }
    var visible = getVisibleViews();
    if (visible.indexOf(view) === -1) return;
    setDrawer(false);
    setDeskMoreTools(false);
    clearDeskNotice();
    $("toast-container").replaceChildren();
    if (view === "exams" && store.state.activeView !== view) ui.phonePanel.exams = "papers";
    if (view === "today" && store.state.activeView !== view) ui.phonePanel.today = store.state.timer.running ? "timer" : "quick";
    if (store.state.activeView === "feishu" && view !== "feishu") {
      ui.gShareAttachGrowth = false;
      ui.gShareDrySnapshot = null;
    }
    store.uiMutate(function (st) { st.activeView = view; });
    global.scrollTo(0, 0);
    $("main-content").focus({ preventScroll: true });
  }

  function jumpTo(target) {
    if (!target) return;
    if (target.matches(".timer-card")) selectPhonePanel("timer");
    // Un-hide desktop exam pane or phone panel if target lives inside a hidden container
    var hiddenPane = target.closest("[data-desk-pane-body][hidden]");
    if (hiddenPane) {
      var paneId = hiddenPane.getAttribute("data-desk-pane-body");
      ui.deskExamPane = paneId;
      $("view-root").querySelectorAll("[data-desk-exam-pane]").forEach(function (btn) {
        btn.setAttribute("aria-pressed", String(btn.getAttribute("data-desk-exam-pane") === paneId));
        btn.classList.toggle("active", btn.getAttribute("data-desk-exam-pane") === paneId);
      });
      $("view-root").querySelectorAll("[data-desk-pane-body]").forEach(function (box) {
        box.hidden = box.getAttribute("data-desk-pane-body") !== paneId;
      });
    }
    var cur = target;
    while (cur && cur !== document.body) {
      if (cur.tagName === "DETAILS") cur.open = true;
      cur = cur.parentElement;
    }
    target.tabIndex = -1;
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: "start" });
  }

  function bindGlobalEvents() {
    if (appState.eventsBound) return;
    appState.eventsBound = true;

    // Unload & hidden-tab flush so last 280ms edit is never lost (Spec 1.4 #5)
    global.addEventListener("pagehide", function () { if (store) store.flushOnUnload(); });
    global.addEventListener("beforeunload", function () { if (store) store.flushOnUnload(); });
    document.addEventListener("visibilitychange", function () {
      if (document.hidden) {
        if (store && store.dirty) store.flushNow();
        if (cloudRuntime.sync) cloudRuntime.sync.notifyVisibility(true);
        stopGrowthFeedbackAndAudio();
      } else {
        if (cloudRuntime.sync) cloudRuntime.sync.notifyVisibility(false);
        refreshGrowthOnDateRollover();
        syncUserProfile("visibility");
      }
    });
    global.addEventListener("blur", function () {
      stopGrowthFeedbackAndAudio();
    });
    global.addEventListener("offline", function () {
      renderStorageStatus();
      if (cloudRuntime.sync && typeof cloudRuntime.sync.notifyOffline === "function") {
        cloudRuntime.sync.notifyOffline();
      }
    });
    global.addEventListener("online", function () {
      renderStorageStatus();
      if (cloudRuntime.sync && cloudRuntime.account && cloudRuntime.account.inspect().signedIn) {
        if (typeof cloudRuntime.sync.notifyOnline === "function") cloudRuntime.sync.notifyOnline();
        else cloudRuntime.sync.reconcile({ manual: false }).catch(function () {});
        syncUserProfile("online");
      }
    });

    // R04: Safe SW update notification (never forces skipWaiting/reload; guards drafts, timer, modals, preflight, outbox & conflicts)
    (function wireSwUpdatePrompt() {
      var bridge = global.__wbSwUpdateBridge;
      if (!bridge || typeof bridge.onState !== "function") return;
      var dismissed = false;
      var userRequestedReopen = false;
      var reloadedOnce = false;

      function removeUpdateBanner() {
        var old = $("sw-update-banner");
        if (old && old.parentNode) old.parentNode.removeChild(old);
      }

      function hasBlockingWorkBeforeUpdate() {
        if ($("modal-root") && !$("modal-root").hidden) return "请先关闭当前弹窗后再更新。";
        if (hasActiveTimerRunning()) return "当前有正在运行的计时器，请先暂停或保存计时后再更新。";
        if (ui.gShareBusy || ui.feishuBusy) return "当前有正在进行的发群/预检操作，请稍候完成后再更新。";
        if (ui.gShareDrySnapshot) return "当前分享页有待发预检内容，请先处理后再更新。";
        if (cloudRuntime.sync) {
          var sm = cloudRuntime.sync.getSummary();
          if (sm && (sm.state === "conflict" || sm.state === "syncing")) {
            return "账号同步仍有冲突或写入未完成，请先处理完后再更新。";
          }
        }
        return "";
      }

      function showUpdateBanner() {
        if (dismissed || $("sw-update-banner")) return;
        var host = $("toast-container") || document.body;
        var bar = document.createElement("div");
        bar.id = "sw-update-banner";
        bar.className = "banner banner-info";
        bar.setAttribute("role", "status");
        bar.style.cssText = "position:fixed;right:16px;bottom:16px;z-index:85;max-width:360px;padding:10px 12px;display:flex;flex-direction:column;gap:8px;box-shadow:0 8px 24px rgba(0,0,0,0.28);";
        bar.innerHTML =
          '<div style="font-size:13px;font-weight:600;">新版已就绪，保存后重新打开</div>' +
          '<div class="muted" style="font-size:12px;">不会强制刷新页面或丢弃离线队列；关闭本站点全部窗口后重开即可启用新版。</div>' +
          '<div class="field-row" style="gap:6px;">' +
            '<button id="btn-sw-safe-save" type="button" class="btn btn-primary btn-xs">保存并准备重开</button>' +
            '<button id="btn-sw-later" type="button" class="btn btn-ghost btn-xs">稍后</button>' +
          '</div>';
        host.appendChild(bar);

        var laterBtn = $("btn-sw-later");
        if (laterBtn) {
          laterBtn.addEventListener("click", function () {
            dismissed = true;
            removeUpdateBanner();
          });
        }
        var saveBtn = $("btn-sw-safe-save");
        if (saveBtn) {
          saveBtn.addEventListener("click", function () {
            var reason = hasBlockingWorkBeforeUpdate();
            if (reason) {
              showToast(reason, { tone: "warn", persist: true });
              return;
            }
            saveBtn.disabled = true;
            var flushP = store ? S.flushAndConfirm(store) : Promise.resolve({ ok: true });
            flushP.then(function (r) {
              if (!r || !r.ok) {
                saveBtn.disabled = false;
                showToast("本机保存未确认成功，已取消更新切换，请先重试保存或导出备份", { tone: "danger", persist: true });
                return;
              }
              userRequestedReopen = true;
              removeUpdateBanner();
              showToast("数据已安全保存。请关闭当前工作台所有标签页/窗口后重新打开以启用新版。", { tone: "ok", persist: true });
            });
          });
        }
      }

      bridge.onState(function (st) {
        if (st === "waiting") {
          showUpdateBanner();
        } else if (st === "register_failed") {
          showToast("离线缓存注册失败，当前离线能力受限，正常学习和本机保存不受影响", { tone: "warn" });
        } else if (st === "controller_changed" && userRequestedReopen && !reloadedOnce) {
          reloadedOnce = true;
          try { global.location.reload(); } catch (e) {}
        }
      });
    })();
    global.addEventListener("focus", function () {
      if (cloudRuntime.sync && cloudRuntime.account && cloudRuntime.account.inspect().signedIn) {
        cloudRuntime.sync.notifyActivity();
        cloudRuntime.sync.reconcile({ manual: false }).catch(function () {});
      }
      refreshGrowthOnDateRollover();
    });
    global.addEventListener("storage", function (ev) {
      if (G && ev && ev.key === "winter2027_growth_prefs_v1") {
        handleExternalGrowthPrefsSync();
      }
    });

    // Global local-commit bridge -> cloud sync worker (fires only after durable local ack!)
    S.onLocalCommit(function (evt) {
      if (evt && evt.origin === "cloudApply") {
        // Spec 3.3 #5: Invalidate any pending Feishu/team share preflight when cloud update lands!
        ui.gShareDrySnapshot = null;
        ui.gShareAttachGrowth = false;
      }
      if (cloudRuntime.sync) cloudRuntime.sync.enqueueCommit(evt);
    });

    // Cross-tab account event listener (never carries tokens or plan content)
    S.onAccountChange(function (msg) {
      if (!msg) return;
      if (msg.kind === "auth_signed_out" && cloudRuntime.owner && msg.owner === cloudRuntime.owner) {
        // F03: Immediately pause network & guard UI before attempting flush; abort guest switch if local flush fails!
        var capOwnerOut = cloudRuntime.owner;
        if (cloudRuntime.sync) cloudRuntime.sync.pause();
        var flushP = store ? S.flushAndConfirm(store) : Promise.resolve({ ok: true });
        flushP.then(function (flushRes) {
          if (!flushRes || !flushRes.ok) {
            if (cloudRuntime.account) cloudRuntime.account.handleExternalAuthEvent(msg);
            if (cloudRuntime.sync) cloudRuntime.sync.bindOwner(null, 0);
            showToast("其他标签页已退出账号，但当前页面有未保存改动，已暂停同步并保留界面。请先导出备份或重试保存后再切换。", { tone: "danger", persist: true });
            renderAccountChip();
            return;
          }
          if (cloudRuntime.account) cloudRuntime.account.handleExternalAuthEvent(msg);
          if (cloudRuntime.sync) cloudRuntime.sync.bindOwner(null, 0);
          if (isAccountWorkspace() && cloudRuntime.owner === capOwnerOut) {
            teardownCurrentContext();
            clearProfileMemoryAndDom();
            clearCloudRelayMemory();
            cloudRuntime.workspace = "guest";
            cloudRuntime.owner = null;
            cloudRuntime.legacyLink = null;
            cloudRuntime.workspaceGeneration++;
            appState.repo = appState.probe ? appState.probe.host.repo : null;
            refreshPlanListMeta().then(function () {
              reloadProfileForCurrentScope({ syncIfAccount: false });
              showToast("已在其他标签页退出账号，已切回本机计划", { tone: "info" });
              openPlanPicker();
            });
          }
          renderAccountChip();
        });
        return;
      }
      if (msg.kind === "auth_session_updated" && cloudRuntime.account) {
        cloudRuntime.account.handleExternalAuthEvent(msg);
        return;
      }
      if (msg.kind === "plan_saved" && isAccountWorkspace() && msg.owner === cloudRuntime.owner) {
        if (appState.ctx && !appState.ctx.store.isLegacy && appState.ctx.id === msg.planId && msg.localRev > appState.ctx.store.instance.revision) {
          var busyExternal = appState.ctx.store.dirty || isUserCurrentlyEditing() || hasActiveTimerRunning() || ($("modal-root") && !$("modal-root").hidden);
          if (!busyExternal) {
            loadAndActivateTarget(msg.planId).then(function () {
              showToast("另一个窗口已更新此账号计划，已自动刷新", { tone: "info" });
            });
          } else {
            showToast("另一个窗口已更新此计划，完成当前操作后再查看", { tone: "warn", persist: true });
          }
        }
      }
    });

    // Multi-plan sidebar triggers
    if ($("btn-profile-avatar")) $("btn-profile-avatar").addEventListener("click", function () {
      var trigger = $("btn-profile-avatar");
      var wasDrawer = document.body.classList.contains("drawer-open");
      setDrawer(false);
      openProfileModal(wasDrawer ? ($("btn-menu") || trigger) : trigger);
    });
    if ($("btn-profile-name")) $("btn-profile-name").addEventListener("click", function () {
      var trigger = $("btn-profile-name");
      var wasDrawer = document.body.classList.contains("drawer-open");
      setDrawer(false);
      openProfileModal(wasDrawer ? ($("btn-menu") || trigger) : trigger);
    });
    if ($("btn-plans")) $("btn-plans").addEventListener("click", function () { setDrawer(false); openPlanPicker(); });
    if ($("btn-manage-plans")) $("btn-manage-plans").addEventListener("click", function () { setDrawer(false); openPlanPicker(); });
    if ($("btn-new-plan")) $("btn-new-plan").addEventListener("click", function () { setDrawer(false); startNewPlanFlow(); });
    if ($("btn-account")) $("btn-account").addEventListener("click", function () {
      var trigger = $("btn-account");
      setDrawer(false);
      openAccountModal(null, trigger);
    });
    if ($("btn-growth")) $("btn-growth").addEventListener("click", function () {
      var wasDrawer = document.body.classList.contains("drawer-open");
      var trigger = wasDrawer ? ($("btn-menu") || $("btn-growth")) : $("btn-growth");
      setDrawer(false);
      openGrowthModal(trigger);
    });
    if ($("btn-growth-toggle")) $("btn-growth-toggle").addEventListener("click", function () {
      toggleGrowthPureMode(true);
    });
    if ($("btn-growth-restore")) $("btn-growth-restore").addEventListener("click", function () {
      toggleGrowthPureMode(false);
    });

    // Legacy Feishu team nickname suggestion button (fills draft only — does NOT dispatch change or write feishu-config!)
    if ($("view-root")) {
      $("view-root").addEventListener("click", function (ev) {
        var sBtn = ev.target && ev.target.closest ? ev.target.closest('[data-profile-suggest="team"]') : null;
        if (!sBtn) return;
        var sug = resolveMemberSuggestion($("team-member-name") ? $("team-member-name").value : "", "");
        if (!sug || !$("team-member-name")) return;
        $("team-member-name").value = sug;
        sBtn.parentNode && (sBtn.parentNode.hidden = true);
        var box = $("team-card-preview");
        if (box && store && isRouteBMode()) {
          var mLive = S.computeMetrics(store.state);
          var tLive = buildTeamDailySummary(store.state, mLive);
          tLive.memberName = sug.slice(0, 32);
          box.innerHTML = renderTeamCardPreviewHtml(tLive);
        }
        $("team-member-name").focus();
      });
    }

    // Dedicated plan template/text import input (strictly separate from #file-import backup restore!)
    if ($("file-plan-import")) {
      $("file-plan-import").addEventListener("change", function (e) {
        var file = e.target.files && e.target.files[0];
        if (!file) return;
        handlePlanFileSelected(file);
      });
    }

    // Sidebar nav (pure UI mutation — does not bump learning updatedAt!)
    $("nav-list").addEventListener("click", function (e) {
      var btn = e.target.closest(".nav-item");
      if (!btn || btn.hidden) return;
      switchView(btn.getAttribute("data-view"));
    });

    $("phone-progress").addEventListener("click", function () { switchView("schedule"); });

    var focusPillEl = $("sidebar-focus-pill");
    if (focusPillEl) {
      focusPillEl.addEventListener("click", function () {
        if (!store) return;
        if (store.state.activeView !== "today") switchView("today");
        else setDrawer(false);
        jumpTo($("view-root").querySelector(".timer-card"));
      });
    }

    var shortcutsBtn = $("btn-shortcuts");
    if (shortcutsBtn) {
      shortcutsBtn.addEventListener("click", function () {
        setDeskMoreTools(false);
        openShortcutsModal();
      });
    }

    var moreToolsBtn = $("btn-more-tools");
    if (moreToolsBtn) {
      moreToolsBtn.addEventListener("click", function () {
        setDeskMoreTools(!ui.deskMoreToolsOpen);
      });
    }

    var sideFuseCard = $("sidebar-fuse-card");
    if (sideFuseCard) {
      sideFuseCard.addEventListener("click", function (e) {
        var btn = e.target.closest("[data-sidebar-jump-exam]");
        if (!btn) return;
        ui.expandedExamId = btn.getAttribute("data-sidebar-jump-exam");
        ui.deskExamPane = "papers";
        if (store.state.activeView !== "exams") switchView("exams");
        else { setDrawer(false); render(); }
        var ed = $("view-root").querySelector(".exam-editor");
        if (ed) jumpTo(ed.closest(".exam-card"));
      });
    }

    if ($("btn-theme-toggle")) $("btn-theme-toggle").addEventListener("click", openAppearanceModal);
    if ($("btn-mobile-theme")) $("btn-mobile-theme").addEventListener("click", openAppearanceModal);
    applyAppearance(loadAppearance(), false);

    var wallInput = $("file-wallpaper");
    if (wallInput) {
      wallInput.addEventListener("change", function (e) {
        var file = e.target.files && e.target.files[0];
        wallInput.value = "";
        if (!file) return;
        var myUploadSeq = ++wallpaperUploadSeq;
        if (file.size > 10 * 1024 * 1024) {
          showToast("图片超过 10 MB 上限，请换一张小一点的图片", { tone: "danger", persist: true });
          return;
        }
        var readBufP = typeof file.arrayBuffer === "function"
          ? file.arrayBuffer()
          : new Promise(function (resolve, reject) {
              var fr = new FileReader();
              fr.onload = function () { resolve(fr.result); };
              fr.onerror = function () { reject(new Error("read error")); };
              fr.readAsArrayBuffer(file);
            });
        readBufP.then(function (ab) {
          if (myUploadSeq !== wallpaperUploadSeq) return;
          var bytes = new Uint8Array(ab);
          if (S && typeof S.inspectImageBinaryHeader === "function") {
            var hdr = S.inspectImageBinaryHeader(bytes, file.type || "");
            if (!hdr || !hdr.ok) {
              showToast((hdr && hdr.error) || "图片格式不受支持（仅支持静态 JPG/PNG/WebP，拒绝 SVG/动图）", { tone: "danger", persist: true });
              return;
            }
            if ((hdr.width || 0) > 8192 || (hdr.height || 0) > 8192 || ((hdr.width || 0) * (hdr.height || 0)) > 20000000) {
              showToast("图片分辨率超出限制（单边 ≤ 8192、总像素 ≤ 2000 万）", { tone: "danger", persist: true });
              return;
            }
          }
          var blobUrl = URL.createObjectURL(new Blob([bytes], { type: file.type || "image/jpeg" }));
          var img = new Image();
          img.onload = function () {
            try { URL.revokeObjectURL(blobUrl); } catch (e2) {}
            if (myUploadSeq !== wallpaperUploadSeq) return;
            var origW = img.naturalWidth || img.width;
            var origH = img.naturalHeight || img.height;
            if (!origW || !origH || origW > 8192 || origH > 8192 || (origW * origH) > 20000000) {
              showToast("图片尺寸超出限制，请更换图片", { tone: "danger", persist: true });
              return;
            }
            // F14: Stepped resize (1920/1440/1080) x quality (0.80/0.68) enforcing <= 512 KiB binary cap
            var sides = [1920, 1440, 1080];
            var qualities = [0.80, 0.68];
            var bestDataUrl = "";
            for (var si = 0; si < sides.length && !bestDataUrl; si++) {
              var maxSide = sides[si];
              var w = origW, h = origH;
              if (w > maxSide || h > maxSide) {
                var scale = maxSide / Math.max(w, h);
                w = Math.max(1, Math.round(w * scale));
                h = Math.max(1, Math.round(h * scale));
              }
              var c = document.createElement("canvas");
              c.width = w; c.height = h;
              var g2d = c.getContext("2d");
              if (!g2d) break;
              g2d.drawImage(img, 0, 0, w, h);
              for (var qi = 0; qi < qualities.length && !bestDataUrl; qi++) {
                var q = qualities[qi];
                var cand = c.toDataURL("image/webp", q);
                if (!cand || cand.indexOf("data:image/webp") !== 0) {
                  cand = c.toDataURL("image/jpeg", q);
                }
                if (validateCustomWallpaperDataUrl(cand, WALLPAPER_NEW_MAX_BYTES).ok) {
                  bestDataUrl = cand;
                }
              }
            }
            if (!bestDataUrl) {
              showToast("图片压缩后仍超过 512 KiB 上限，请换一张更简洁的图片", { tone: "danger", persist: true });
              return;
            }
            var cur = loadAppearance();
            cur.customBg = bestDataUrl;
            cur.customTone = SCROLL_THEMES[cur.theme].tone;
            if (saveAppearance(cur)) {
              applyAppearance(cur, false);
              if (!$("modal-root").hidden) openAppearanceModal();
              showToast("已应用自选图片", { tone: "ok" });
            }
          };
          img.onerror = function () {
            try { URL.revokeObjectURL(blobUrl); } catch (e3) {}
            if (myUploadSeq !== wallpaperUploadSeq) return;
            showToast("读不到图片，请换一张静态 JPG/PNG/WebP", { tone: "danger", persist: true });
          };
          img.src = blobUrl;
        }).catch(function () {
          if (myUploadSeq !== wallpaperUploadSeq) return;
          showToast("读取图片失败，请重试", { tone: "danger", persist: true });
        });
      });
    }

    var mobileNavEl = $("mobile-nav");
    if (mobileNavEl) {
      mobileNavEl.addEventListener("click", function (e) {
        var button = e.target.closest("[data-mobile]");
        if (!button || button.hidden || !phoneScreen.matches) return;
        var tab = button.dataset.mobile;
        if (tab === "more") { setDrawer(true); return; }
        if (!store) return;
        if (store.state.activeView !== tab) switchView(tab);
        else global.scrollTo(0, 0);
      });
    }
    phoneScreen.addEventListener("change", function () {
      var active = document.activeElement;
      if (active && active.matches("[data-daily-field], [data-exam-field], [data-v2-note], #dec-note, #team-member-name, [data-g-daily], [data-g-ev-field]")) active.blur();
      var capEpoch = appState.ctx ? appState.ctx.epoch : appState.epoch;
      var settings = $("view-root").querySelectorAll(".settings-panel input[id], #fs-preview-title, #fs-preview-md");
      applyAppearance(loadAppearance(), false);
      render();
      if ((appState.ctx ? appState.ctx.epoch : appState.epoch) === capEpoch) {
        settings.forEach(function (field) {
          var next = $(field.id);
          if (next && next.type === field.type) next.replaceWith(field);
        });
      }
    });

    // Retry disk/instance sync or resolve version conflict inside sidebar status
    $("storage-status").addEventListener("click", function (e) {
      if (e.target && e.target.id === "btn-retry-disk" && store) {
        if (!store.isLegacy) {
          if (store.lastConflict) {
            openInstanceConflictModal();
            return;
          }
          store.retrySave().then(function (r) {
            if (r && r.ok) showToast("已重新保存", { tone: "ok" });
            else if (r && r.code === "CONFLICT") openInstanceConflictModal();
            else showToast((r && r.message) || "保存失败，请先导出备份", { tone: "danger", persist: true });
          });
          return;
        }
        store.retryDiskSync().then(function (ok) {
          showToast(ok ? "已重新保存到电脑" : "电脑保存失败，请检查本地服务并先导出备份", { tone: ok ? "ok" : "danger", persist: !ok });
        });
      }
    });

    setDrawer(false);
    narrowScreen.addEventListener("change", function () { setDrawer(false); });
    $("btn-menu").addEventListener("click", function () { setDrawer(!$("sidebar").classList.contains("open")); });
    $("btn-close-menu").addEventListener("click", function () { setDrawer(false); });
    $("sidebar-backdrop").addEventListener("click", function () { setDrawer(false); });

    // Export personal backup / Restore from backup / Reset current plan progress
    $("btn-export").addEventListener("click", function () {
      if (!hasActivePlan() || !store) { showToast("当前没有可备份的计划", { tone: "warn" }); return; }
      exportPersonalBackup(appState.ctx);
    });

    $("btn-import").addEventListener("click", function () {
      $("file-import").value = "";
      $("file-import").click();
    });

    $("file-import").addEventListener("change", function (e) {
      var file = e.target.files && e.target.files[0];
      if (!file) return;
      handleBackupFileSelected(file);
    });

    $("btn-reset").addEventListener("click", function () {
      setDeskMoreTools(false);
      if (!hasActivePlan() || !store) return;
      openResetCurrentPlanModal();
    });

    var shutdownBtn = $("btn-shutdown-app");
    if (shutdownBtn) {
      shutdownBtn.addEventListener("click", function () {
        openModal(
          "保存并退出工作台吗？",
          "<p>退出前将保存进度并停止本机服务，之后可重新打开。</p>",
          [
            { label: "取消", cls: "btn-secondary", defaultFocus: true },
            { label: "保存并退出", cls: "btn-primary", keepOpen: true, onClick: function (btn) {
              var errEl = $("modal-error");
              if (errEl) errEl.hidden = true;
              if (btn) { btn.disabled = true; btn.textContent = "正在保存…"; }
              var flushPromise = store
                ? (store.isLegacy
                    ? store.flushNow().then(function (ok) { return !!ok; })
                    : store.flushNow().then(function (r) { return r === true || !!(r && r.ok); }))
                : Promise.resolve(true);
              flushPromise.then(function (saved) {
                if (!saved) {
                  if (btn) { btn.disabled = false; btn.textContent = "重试保存并退出"; }
                  if (errEl) {
                    errEl.textContent = "没能保存到电脑，请重试或先点击左侧“导出备份”。";
                    errEl.hidden = false;
                  }
                  return;
                }
                return fetch("./api/shutdown", { method: "POST" })
                  .then(function (res) {
                    if (!res || !res.ok) throw new Error("shutdown failed");
                    closeModal();
                    showToast("已保存，服务已关闭", { tone: "ok", persist: true });
                    setTimeout(function () { try { global.close(); } catch (e) {} }, 250);
                  })
                  .catch(function () {
                    if (btn) { btn.disabled = false; btn.textContent = "重试退出"; }
                    if (errEl) {
                      errEl.textContent = "进度已保存，但未能确认本机服务已停止，请手动检查窗口或重试。";
                      errEl.hidden = false;
                    }
                  });
              });
            }}
          ]
        );
      });
    }

    $("modal-root").addEventListener("click", function (e) {
      if (e.target.getAttribute("data-modal-close") === "true") closeModal();
    });

    // Keyboard shortcuts 1-6 + T/N/E/? (paused on inputs, modal open, overlay editing, or IME composition!)
    document.addEventListener("keydown", function (e) {
      if (e.isComposing || e.keyCode === 229) return;
      if (!$("modal-root").hidden) {
        if (e.key === "Escape") closeModal();
        else containTab(e, $("modal-root"));
        return;
      }
      if (ui.deskMoreToolsOpen && e.key === "Escape") {
        setDeskMoreTools(false);
        if ($("btn-more-tools")) $("btn-more-tools").focus({ preventScroll: true });
        return;
      }
      if ($("sidebar").classList.contains("open")) {
        if (e.key === "Escape") { setDrawer(false); return; }
        containTab(e, $("sidebar"));
      }
      var tag = (e.target && e.target.tagName || "").toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "select") return;
      if (e.ctrlKey || e.altKey || e.metaKey) return;

      // In onboarding / preview / picker overlay, block 1-6/T/N/E; Esc asks before leaving unsaved draft
      if (appState.overlayMode) {
        if (e.key === "Escape" && hasActivePlan()) {
          tryLeaveOverlay(function () { appState.overlayMode = ""; render(); });
        } else if (e.key === "?" || (e.key === "/" && e.shiftKey)) {
          e.preventDefault();
          openShortcutsModal();
        }
        return;
      }

      if (!hasActivePlan() || !store) return;
      var visible = getVisibleViews();
      var map = { "1": "today", "2": "schedule", "3": "exams", "4": "v2", "5": "roadmap", "6": "feishu" };
      if (map[e.key]) {
        if (visible.indexOf(map[e.key]) !== -1) switchView(map[e.key]);
        return;
      }
      if (e.key === "?" || (e.key === "/" && e.shiftKey)) {
        e.preventDefault();
        openShortcutsModal();
      } else if (e.key === "t" || e.key === "T") {
        e.preventDefault();
        toggleTimerRunning();
        selectPhonePanel("timer");
      } else if (e.key === "n" || e.key === "N") {
        e.preventDefault();
        if (store.state.activeView !== "today") switchView("today");
        selectPhonePanel("quick");
        var qNote = $(isGenericMode() ? "g-quick-note" : "quick-note");
        if (qNote) { qNote.scrollIntoView({ block: "center" }); qNote.focus(); }
      } else if (e.key === "e" || e.key === "E") {
        e.preventDefault();
        if (isGenericMode()) openGenericFinishDayModal();
        else openFinishDayModal();
      }
    });

    // Main view click delegation
    // F04: Allowlisted device-share settings handler BEFORE mode early-return (shared permission model with renderFeishuSettingsPanel)
    function handleDeviceShareSettingsClick(e) {
      var legacyMode = isLegacyMode();
      if (e.target.id === "btn-close-fs-settings") {
        if (legacyMode) {
          ui.fsSettingsOpen = false;
          render();
          if ($("btn-toggle-fs-settings")) $("btn-toggle-fs-settings").focus({ preventScroll: true });
        } else {
          ui.gShareSettingsOpen = false;
          render();
          if ($("btn-g-share-settings")) $("btn-g-share-settings").focus({ preventScroll: true });
        }
        return true;
      }

      var cfgTab = e.target.closest("[data-fs-cfg-tab]");
      if (cfgTab) {
        var nextTab = cfgTab.getAttribute("data-fs-cfg-tab");
        if (nextTab === "personal" && !legacyMode) return true;
        if (nextTab === "team" || nextTab === "cloud" || (nextTab === "personal" && legacyMode)) {
          ui.fsSettingsTab = nextTab;
          render();
        }
        return true;
      }

      if (e.target.id === "btn-cfg-save-cloud") {
        var existingRelay = loadCloudRelay();
        var rawUrl = ($("cfg-cloud-url") && $("cfg-cloud-url").value || "").trim();
        var parsedUrl = parseCloudRelayUrl(rawUrl);
        var cTokInput = ($("cfg-cloud-token") && $("cfg-cloud-token").value || "").trim();
        if (!parsedUrl.ok) {
          ui.fsSettingsLogTone = "danger";
          ui.fsSettingsLog = parsedUrl.error || "请填写有效的 HTTPS 服务地址（例如 https://xxx.workers.dev）";
          render();
          if ($("cfg-cloud-url")) $("cfg-cloud-url").focus();
          return true;
        }
        // F13: Changing any URL component clears prior token reference & requires explicit re-entry
        var sameTarget = existingRelay.url && existingRelay.url === parsedUrl.normalized;
        var cTok = cTokInput || (sameTarget ? existingRelay.token : "");
        if (!cTok) {
          ui.fsSettingsLogTone = "danger";
          ui.fsSettingsLog = (!sameTarget && existingRelay.token)
            ? "服务地址已变更，请重新输入新地址对应的访问口令（不会沿用旧地址口令）"
            : "请填写访问口令";
          if (!sameTarget && existingRelay.token) clearCloudRelayMemory();
          render();
          if ($("cfg-cloud-token")) $("cfg-cloud-token").focus();
          return true;
        }
        var saveRes = saveCloudRelay(parsedUrl.normalized, cTok);
        if (!saveRes.ok) {
          ui.fsSettingsLogTone = "danger";
          ui.fsSettingsLog = saveRes.error || "未能应用中转配置";
          render();
          return true;
        }
        var cMem = legacyMode ? (($("cfg-cloud-member") && $("cfg-cloud-member").value || "").trim()) : "";
        if (legacyMode && cMem) store.mutate(function (st) { st.teamProfile.memberName = cMem.slice(0, 32); });
        ui.fsSettingsLogTone = "ok";
        ui.fsSettingsLog = "已应用到当前页面内存（退出账号或关闭页即清除，不落盘），现在可以点“测试连接”。";
        showToast("已应用本次中转配置", { tone: "ok" });
        render();
        return true;
      }

      if (e.target.id === "btn-cfg-test-cloud") {
        var capTest = captureShareContext(++relayTestReqSeq);
        var rNow = loadCloudRelay();
        var inputUrl = ($("cfg-cloud-url") && $("cfg-cloud-url").value || "").trim();
        var rawTarget = inputUrl || rNow.url;
        var parsedTarget = parseCloudRelayUrl(rawTarget);
        var tokInput = ($("cfg-cloud-token") && $("cfg-cloud-token").value || "").trim();
        if (!parsedTarget.ok) {
          ui.fsSettingsLogTone = "warn";
          ui.fsSettingsLog = parsedTarget.error || "请填写有效的服务地址后再测试。";
          render();
          return true;
        }
        // F13: NEVER send previous token to a different normalized origin/basePath!
        var sameTargetTest = rNow.url && rNow.url === parsedTarget.normalized;
        var tTok = tokInput || (sameTargetTest ? rNow.token : "");
        if (!tTok) {
          ui.fsSettingsLogTone = "warn";
          ui.fsSettingsLog = (!sameTargetTest && rNow.token)
            ? "地址与上次不同，请重新输入访问口令后再测试（已阻止携带旧口令）"
            : "请填写访问口令后再测试。";
          if (!sameTargetTest && rNow.token) clearCloudRelayMemory();
          render();
          return true;
        }
        if (capTest.isLegacy) ui.feishuBusy = "cloud_test";
        else ui.gShareBusy = "cloud_test";
        render();
        fetch(parsedTarget.normalized + "/health", {
          method: "GET",
          redirect: "error",
          headers: { "Authorization": "Bearer " + tTok }
        })
          .then(function (r) { return r.json(); })
          .then(function (d) {
            if (!isSameShareContext(capTest, relayTestReqSeq)) return;
            if (capTest.isLegacy) ui.feishuBusy = "";
            else ui.gShareBusy = "";
            if (d && d.ok) {
              ui.fsSettingsLogTone = d.webhookReady ? "ok" : "warn";
              ui.fsSettingsLog = d.webhookReady
                ? ("已连上中转，群机器人已设置" + (d.signed ? "（已设置签名）" : "") + "（测试成功不代表群里已收到消息）")
                : "已连接，服务端还没设置群机器人";
              showToast(d.webhookReady ? "已连上中转，群机器人已设置" : "已连接，服务端还没设置群机器人", { tone: d.webhookReady ? "ok" : "warn" });
            } else {
              ui.fsSettingsLogTone = "danger";
              ui.fsSettingsLog = "请检查访问口令";
              showToast("请检查访问口令", { tone: "danger" });
            }
            render();
          })
          .catch(function () {
            if (!isSameShareContext(capTest, relayTestReqSeq)) return;
            if (capTest.isLegacy) ui.feishuBusy = "";
            else ui.gShareBusy = "";
            ui.fsSettingsLogTone = "danger";
            ui.fsSettingsLog = "无法连接或目标发生重定向，已中止测试";
            render();
          });
        return true;
      }

      if (e.target.id === "btn-cfg-clear-cloud") {
        clearCloudRelay();
        ui.fsSettingsLogTone = "info";
        ui.fsSettingsLog = "已清除当前页面内存中的中转口令";
        showToast("已清除本次中转口令", { tone: "info" });
        render();
        return true;
      }

      if (e.target.id === "btn-cfg-clear-legacy-cloud") {
        var clrRes = clearLegacyCloudRelayStorage();
        ui.fsSettingsLogTone = clrRes.ok ? "info" : "danger";
        ui.fsSettingsLog = clrRes.ok ? "已清除浏览器中旧版明文保存的中转记录" : (clrRes.error || "清除失败");
        showToast(clrRes.ok ? "已清除旧版明文记录" : "清除失败，请手动清理站点数据", { tone: clrRes.ok ? "info" : "danger" });
        render();
        return true;
      }

      if (e.target.id === "btn-cfg-save-team-wh") {
        var whPayload = {
          action: "save_team_webhook",
          groupName: ($("cfg-team-group") && $("cfg-team-group").value) || "",
          webhookUrl: ($("cfg-team-wh-url") && $("cfg-team-wh-url").value) || "",
          webhookSecret: ($("cfg-team-wh-sec") && $("cfg-team-wh-sec").value) || "",
          clearSecret: !!($("cfg-team-clear-sec") && $("cfg-team-clear-sec").checked)
        };
        if (legacyMode && $("cfg-team-member")) {
          whPayload.memberName = $("cfg-team-member").value || "";
        }
        submitFeishuSettings(whPayload);
        return true;
      }

      if (e.target.id === "btn-cfg-clear-team-wh") {
        submitFeishuSettings({ action: "clear_team_webhook" });
        return true;
      }

      if (e.target.id === "btn-cfg-save-team-tbl") {
        if (!legacyMode) return true;
        submitFeishuSettings({
          action: "save_team_table",
          baseUrlOrToken: ($("cfg-team-base") && $("cfg-team-base").value) || "",
          tableId: ($("cfg-team-tid") && $("cfg-team-tid").value) || ""
        });
        return true;
      }

      if (e.target.id === "btn-cfg-clear-team-tbl") {
        if (!legacyMode) return true;
        submitFeishuSettings({ action: "save_team_table", clear: true });
        return true;
      }

      if (e.target.id === "btn-cfg-save-pers-base") {
        if (!legacyMode) return true;
        submitFeishuSettings({
          action: "save_personal_base",
          baseUrlOrToken: ($("cfg-pers-base") && $("cfg-pers-base").value) || "",
          appUrlOrToken: ($("cfg-pers-app") && $("cfg-pers-app").value) || ""
        });
        return true;
      }

      if (e.target.id === "btn-cfg-save-pers-wh") {
        if (!legacyMode) return true;
        submitFeishuSettings({
          action: "save_personal_webhook",
          webhookUrl: ($("cfg-pers-wh-url") && $("cfg-pers-wh-url").value) || "",
          webhookSecret: ($("cfg-pers-wh-sec") && $("cfg-pers-wh-sec").value) || ""
        });
        return true;
      }

      if (e.target.id === "btn-cfg-clear-pers-wh") {
        if (!legacyMode) return true;
        submitFeishuSettings({ action: "save_personal_webhook", clearUrl: true });
        return true;
      }

      return false;
    }

    var root = $("view-root");
    root.addEventListener("click", function (e) {
      if (appState.overlayMode) {
        if (handleOverlayClick(e)) return;
      }
      if (hasActivePlan() && handleDeviceShareSettingsClick(e)) {
        return;
      }
      if (hasActivePlan() && (isGenericMode() || (isRouteBMode() && !isLegacyMode() && store.state.activeView === "feishu"))) {
        if (handleGenericClick(e)) return;
      }
      if (!isRouteBMode()) return;
      var pane = e.target.closest("[data-pane]");
      if (pane) {
        selectPhonePanel(pane.dataset.pane);
        if (pane.closest(".day-entry")) revealDayEntry();
        return;
      }
      var el = e.target.closest("[data-goto]");
      if (el) { switchView(el.getAttribute("data-goto")); return; }

      var jump = e.target.closest("[data-jump]");
      if (jump) { jumpTo(root.querySelector(jump.getAttribute("data-jump"))); return; }
      var deskExamTab = e.target.closest("[data-desk-exam-pane]");
      if (deskExamTab) {
        ui.deskExamPane = deskExamTab.getAttribute("data-desk-exam-pane");
        render();
        return;
      }

      var examJump = e.target.closest("[data-jump-exam]");
      if (examJump) {
        var targetExamId = examJump.getAttribute("data-jump-exam");
        ui.expandedExamId = targetExamId;
        ui.deskExamPane = "papers";
        if (store.state.activeView !== "exams") switchView("exams");
        else render();
        var targetCard = root.querySelector('.exam-card[data-exam-id="' + targetExamId + '"]') || root.querySelector(".exam-editor");
        if (targetCard) jumpTo(targetCard);
        return;
      }

      if (e.target.id === "btn-toggle-sched-overview") {
        ui.folds["desk-sched-overview"] = !ui.folds["desk-sched-overview"];
        render();
        return;
      }

      if (e.target.id === "btn-jump-heatmap") {
        ui.folds["desk-sched-overview"] = true;
        render();
        jumpTo(root.querySelector(".heatmap-card"));
        return;
      }

      var setDateBtn = e.target.closest("[data-set-date]");
      if (setDateBtn) { store.uiMutate(function (st) { st.selectedDate = setDateBtn.getAttribute("data-set-date"); }); return; }

      var hmBtn = e.target.closest("[data-heatmap-date]");
      if (hmBtn) {
        var targetDate = hmBtn.getAttribute("data-heatmap-date");
        // The heatmap is a dated log shortcut, even after a prior focus session.
        ui.phonePanel.today = "quick";
        store.uiMutate(function (st) { st.selectedDate = targetDate; st.activeView = "today"; });
        global.scrollTo(0, 0);
        showToast("已切换到 " + formatZhDate(targetDate), { tone: "info" });
        return;
      }

      if (e.target.id === "btn-finish-day" || e.target.closest("[data-open-finish-day]")) {
        openFinishDayModal();
        return;
      }

      if (e.target.id === "btn-week-tasks") {
        ui.showWeekTasks = !ui.showWeekTasks;
        render();
        return;
      }

      if (e.target.id === "btn-desk-all-tasks") {
        ui.deskShowAllTasks = !ui.deskShowAllTasks;
        render();
        return;
      }

      var focusTaskBtn = e.target.closest("[data-focus-task]");
      if (focusTaskBtn) {
        toggleTaskFocus(focusTaskBtn.getAttribute("data-focus-task"));
        selectPhonePanel("timer");
        revealDayEntry();
        return;
      }

      if (e.target.id === "btn-timer-clear-task") {
        store.mutate(function (st) {
          st.timer.taskId = "";
          st.timer.taskTitle = "";
        });
        showToast("已取消关联（已计时长保留）", { target: "timer-feedback", tone: "info" });
        return;
      }

      if (e.target.id === "btn-reset-date") { store.uiMutate(function (st) { st.selectedDate = ""; }); return; }
      if (e.target.id === "btn-toggle-d1") { ui.d1Expanded = !ui.d1Expanded; render(); return; }

      var preset = e.target.closest("[data-preset-label]");
      if (preset) {
        var pLabel = preset.getAttribute("data-preset-label");
        var pMode = preset.getAttribute("data-preset-mode");
        var pSec = Number(preset.getAttribute("data-preset-sec")) || 0;
        var pTrack = preset.getAttribute("data-preset-track");
        var curTm = store.state.timer;
        // F10 #1: Clicking the exact same active preset is a strict no-op (never resets!)
        if (curTm.presetLabel === pLabel && curTm.mode === pMode && (Number(curTm.targetSeconds) || 0) === pSec) {
          return;
        }
        var applyPresetSwitch = function () {
          ui.deskTimerFinished = false;
          store.mutate(function (st) {
            st.timer.running = false;
            st.timer.startedAt = null;
            st.timer.accumulatedSec = 0;
            st.timer.taskId = "";
            st.timer.taskTitle = "";
            st.timer.presetLabel = pLabel;
            st.timer.mode = pMode;
            st.timer.targetSeconds = pSec;
            st.timer.track = pTrack || st.timer.track;
          });
        };
        guardTimerBeforeChange({
          verb: "切换模式",
          actionDesc: "切换到「" + presetDisplay(pLabel) + "」",
          onSwitch: applyPresetSwitch
        });
        return;
      }

      if (e.target.id === "btn-timer-toggle") {
        toggleTimerRunning();
        return;
      }

      if (e.target.id === "btn-timer-reset") {
        guardTimerBeforeChange({
          verb: "重置",
          hideSave: true,
          actionDesc: "清空当前计时",
          onSwitch: function () {
            ui.deskTimerFinished = false;
            store.mutate(function (st) {
              st.timer.running = false;
              st.timer.startedAt = null;
              st.timer.accumulatedSec = 0;
              st.timer.taskId = "";
              st.timer.taskTitle = "";
            });
            showToast("已清空计时（未形成记录）", { target: "timer-feedback", tone: "info" });
          }
        });
        return;
      }

      // Accurate atomic timer commit: single mutate + flushAndConfirm!
      if (e.target.id === "btn-timer-commit") {
        commitRouteBTimer();
        return;
      }

      var fillBtn = e.target.closest("[data-fill-hours]");
      if (fillBtn) {
        var inp = $("quick-hours");
        if (inp) inp.value = fillBtn.getAttribute("data-fill-hours");
        return;
      }

      if (e.target.id === "btn-quick-log") {
        if (addTimeLog($("quick-track").value, $("quick-hours").value, $("quick-note").value, null, "quick-feedback")) {
          $("quick-note").value = "";
          var logButton = $("btn-quick-log");
          logButton.disabled = true;
          setTimeout(function () { logButton.disabled = false; }, 600);
        }
        return;
      }

      var delLog = e.target.closest("[data-del-log]");
      if (delLog) {
        var logId = delLog.getAttribute("data-del-log");
        store.mutate(function (st) {
          var target = st.timeLogs.filter(function (l) { return l.id === logId; })[0];
          if (target) {
            st.feishuSync.deletedLocalIds.logs.push(target.id);
            if (target.feishuRecordId) st.feishuSync.deletedLocalIds.logs.push(target.feishuRecordId);
          }
          st.timeLogs = st.timeLogs.filter(function (l) { return l.id !== logId; });
        });
        showToast("已从本机移除，飞书原记录仍保留", { tone: "info" });
        return;
      }

      var capBtn = e.target.closest("[data-task-cycle]");
      if (capBtn) {
        var tid = capBtn.getAttribute("data-task-cycle");
        var taskObj = null;
        DATA.weeks.forEach(function (w) { w.tasks.forEach(function (t) { if (t.id === tid) taskObj = t; }); });
        var curState = (store.state.tasks[tid] && store.state.tasks[tid].status) || "todo";
        var nxt = nextCapState(curState);
        if (nxt === "independent" && taskObj && taskObj.requiresIronLaw && !store.state.tasks[tid].ironLawChecked) {
          openIronLawModal(tid, taskDisplayTitle(taskObj));
          return;
        }
        registerGrowthIntent("task", capBtn, { eligible: true });
        store.mutate(function (st) {
          st.tasks[tid].status = nxt;
          st.tasks[tid].updatedAt = new Date().toISOString();
        });
        return;
      }

      var sf = e.target.closest("[data-sched-filter]");
      if (sf) { ui.scheduleFilter = sf.getAttribute("data-sched-filter"); render(); return; }

      var topicBtn = e.target.closest("[data-topic-open]");
      if (topicBtn) { openTopic(topicBtn); return; }

      var unlock = e.target.closest("[data-topic-unlock]");
      if (unlock) {
        var mockId = unlock.getAttribute("data-topic-unlock");
        var pack = ui.topics[mockId];
        if (!pack || !pack.sealed) return;
        openModal("现在查看" + topicEdition(pack) + "试题吗？",
          "请自行断网，预留设计 270 分钟、交卷 30 分钟。点击后只显示本场文件入口，不会自动开卷计时或改动成绩。",
          [
            { label: "取消", cls: "btn-secondary", defaultFocus: true },
            { label: "查看试题", cls: "btn-primary", onClick: function () {
              store.mutate(function (st) { st.unlockedMocks[mockId] = true; });
            } }
          ]);
        return;
      }

      var relock = e.target.closest("[data-topic-relock]");
      if (relock) {
        var sealedId = relock.getAttribute("data-topic-relock");
        store.mutate(function (st) { st.unlockedMocks[sealedId] = false; });
        var unlockBtn = root.querySelector("[data-topic-unlock]");
        if (unlockBtn) unlockBtn.focus({ preventScroll: true });
        showToast("试题已隐藏，成绩和笔记保留", { tone: "info" });
        return;
      }

      var expEx = e.target.closest("[data-expand-exam]");
      if (expEx) {
        var eid = expEx.getAttribute("data-expand-exam");
        ui.expandedExamId = expandedExam() === eid ? null : eid;
        render();
        if (ui.expandedExamId) {
          var opened = root.querySelector('.exam-card[data-exam-id="' + ui.expandedExamId + '"]');
          if (opened) {
            var bounds = opened.getBoundingClientRect();
            if (bounds.top < 0 || bounds.bottom > global.innerHeight) opened.scrollIntoView({ block: "start" });
          }
        }
        return;
      }

      if (e.target.id === "btn-reset-qsg") {
        store.mutate(function (st) {
          Object.keys(st.quickSubmitGuard).forEach(function (k) { st.quickSubmitGuard[k] = false; });
        });
        showToast("通用自查已清空，本场记录未变", { tone: "info" });
        return;
      }

      var rb = e.target.closest("[data-rubric-cycle]");
      if (rb) {
        var rid = rb.getAttribute("data-rubric-cycle");
        var seq = ["unread", "reviewed", "mastered"];
        store.mutate(function (st) {
          var cur = st.rubricMastery[rid] || "unread";
          st.rubricMastery[rid] = seq[(seq.indexOf(cur) + 1) % seq.length];
        });
        return;
      }

      var mkf = e.target.closest("[data-mk-filter]");
      if (mkf) { ui.mistakeFilter = mkf.getAttribute("data-mk-filter"); render(); return; }

      if (e.target.id === "btn-mk-unmastered") {
        ui.mistakeOnlyUnmastered = !ui.mistakeOnlyUnmastered;
        render();
        return;
      }

      if (e.target.closest("[data-mk-reset-filter]")) {
        ui.mistakeFilter = "all";
        ui.mistakeOnlyUnmastered = false;
        render();
        return;
      }

      if (e.target.id === "btn-add-mistake") {
        var mTitle = ($("mk-title").value || "").trim();
        var mReason = ($("mk-reason").value || "").trim();
        var mTopic = $("mk-topic").value;
        if (!mTitle) {
          showToast("先写下哪里做错了", { target: "mistake-feedback", tone: "warn", persist: true });
          if ($("mk-title")) $("mk-title").focus();
          return;
        }
        store.mutate(function (st) {
          st.mistakes.unshift({
            id: "mk_" + Date.now(),
            feishuRecordId: "",
            topicId: mTopic,
            rawTopic: TOPIC_ID_TO_LABEL[mTopic] || "",
            title: mTitle,
            reason: mReason,
            mastered: false,
            archiveDate: S.todayIso(),
            createdAt: new Date().toISOString()
          });
        });
        $("mk-title").value = "";
        $("mk-reason").value = "";
        showToast("错题已记录", { target: "mistake-feedback", tone: "ok" });
        return;
      }

      var mkDel = e.target.closest("[data-mk-del]");
      if (mkDel) {
        var mid = mkDel.getAttribute("data-mk-del");
        store.mutate(function (st) {
          var target = st.mistakes.filter(function (x) { return x.id === mid; })[0];
          if (target) {
            st.feishuSync.deletedLocalIds.mistakes.push(target.id);
            if (target.feishuRecordId) st.feishuSync.deletedLocalIds.mistakes.push(target.feishuRecordId);
          }
          st.mistakes = st.mistakes.filter(function (x) { return x.id !== mid; });
        });
        showToast("已从本机移除这道错题（飞书原记录仍保留）", { target: "mistake-feedback", tone: "info" });
        return;
      }

      var v2q = e.target.closest("[data-v2-quicklog]");
      if (v2q) {
        var v2id = v2q.getAttribute("data-v2-quicklog");
        var v2hrs = Number(v2q.getAttribute("data-v2-hours")) || 0.5;
        var v2t = DATA.v2Tasks.filter(function (x) { return x.id === v2id; })[0];
        var v2Title = v2t ? v2TaskDisplay(v2t).title : v2id;
        var mNow = S.computeMetrics(store.state);
        var inW6Now = !!(mNow.accountingWeek && mNow.accountingWeek.id === "w6");
        var logDate = inW6Now ? mNow.effDate : "2027-02-14";
        var doV2Log = function () {
          addTimeLog("v2", v2hrs, "V2.0 预研 · " + v2Title.slice(0, 18), logDate, "v2-feedback");
        };
        if (!inW6Now) {
          openModal(
            "补记 30 分钟到 2 月 14 日吗？",
            "<p>当前所选日期（<strong>" + esc(formatZhDate(mNow.effDate)) + "</strong>）不在第 6 周（2 月 14–20 日）。确认后会将 30 分钟 V2.0 预研记录在 <strong>2 月 14 日</strong>。</p>",
            [
              { label: "取消", cls: "btn-secondary", defaultFocus: true },
              { label: "确认补记到 2 月 14 日", cls: "btn-primary", onClick: doV2Log }
            ]
          );
          return;
        }
        doV2Log();
        return;
      }

      var gpaBtn = e.target.closest("[data-gpa-level]");
      if (gpaBtn) {
        var nextGpa = gpaBtn.getAttribute("data-gpa-level");
        store.mutate(function (st) { st.gpaLevel = nextGpa; });
        var gRaw = DATA.gpaLevels.filter(function (g) { return g.id === nextGpa; })[0];
        showToast("已调整建议时间 · " + (gRaw ? gpaDisplay(gRaw).cap : nextGpa), { target: "gpa-feedback", tone: "ok" });
        return;
      }

      // Resolve 3-way sync conflicts
      var rc = e.target.closest("[data-resolve-conflict]");
      if (rc) {
        var cp = rc.getAttribute("data-resolve-conflict").split(":");
        var cIdx = Number(cp[0]), choice = cp[1];
        store.mutate(function (st) {
          var cf = st.feishuSync.conflicts[cIdx];
          if (!cf) return;
          var snaps = st.feishuSync.snapshots;
          if (choice === "cloud") {
            if (cf.kind === "log") {
              st.timeLogs.forEach(function (l) {
                if (l.id === cf.localId) {
                  l.date = cf.cloudPayload.date; l.rawDate = cf.cloudPayload.rawDate;
                  l.track = cf.cloudPayload.track; l.rawTrack = cf.cloudPayload.rawTrack;
                  l.hours = cf.cloudPayload.hours; l.note = cf.cloudPayload.note;
                  snaps.logs[cf.key] = logSig(l);
                }
              });
            } else if (cf.kind === "mistake") {
              st.mistakes.forEach(function (mk) {
                if (mk.id === cf.localId) {
                  mk.topicId = cf.cloudPayload.topicId; mk.rawTopic = cf.cloudPayload.rawTopic;
                  mk.title = cf.cloudPayload.title; mk.reason = cf.cloudPayload.reason;
                  mk.mastered = cf.cloudPayload.mastered; mk.archiveDate = cf.cloudPayload.archiveDate;
                  snaps.mistakes[cf.key] = mkSig(mk);
                }
              });
            } else if (cf.kind === "task") {
              applyTaskStatus(st, cf.meta, cf.cloudPayload);
              snaps.tasks[cf.key] = cf.cloudPayload;
            } else if (cf.kind === "exam") {
              var pe = cf.cloudPayload;
              var cur = st.exams[cf.examId];
              cur.completed = (pe.statusLabel === "达标放行" || pe.statusLabel === "触发熔断/待复盘");
              if (pe.bodyMinutes != null) cur.bodyMinutes = Number(pe.bodyMinutes);
              if (pe.checkMinutes != null) cur.checkMinutes = Number(pe.checkMinutes);
              if (pe.objectiveScore != null) cur.objectiveScore = Number(pe.objectiveScore);
              cur.notes = pe.notes || "";
              snaps.exams[cf.key] = [cur.completed ? "1" : "0", cur.bodyMinutes == null ? "" : cur.bodyMinutes, cur.checkMinutes == null ? "" : cur.checkMinutes, cur.objectiveScore == null ? "" : cur.objectiveScore, cur.notes].join("|");
            }
          } else {
            // Keep local: advance snapshot to cloud so next push overwrites cloud with user's chosen local value
            if (cf.kind === "log") snaps.logs[cf.key] = logSig(cf.cloudPayload);
            else if (cf.kind === "mistake") snaps.mistakes[cf.key] = mkSig(cf.cloudPayload);
            else if (cf.kind === "task") snaps.tasks[cf.key] = cf.cloudPayload;
            else if (cf.kind === "exam") {
              var pe2 = cf.cloudPayload;
              var cd2 = (pe2.statusLabel === "达标放行" || pe2.statusLabel === "触发熔断/待复盘");
              snaps.exams[cf.key] = [cd2 ? "1" : "0", pe2.bodyMinutes == null ? "" : pe2.bodyMinutes, pe2.checkMinutes == null ? "" : pe2.checkMinutes, pe2.objectiveScore == null ? "" : pe2.objectiveScore, pe2.notes || ""].join("|");
            }
          }
          st.feishuSync.conflicts.splice(cIdx, 1);
        });
        showToast(choice === "cloud" ? "本机已改用飞书版本" : "已保留电脑版本，待上传", { tone: "ok" });
        return;
      }

      // Feishu View Actions
      if (e.target.id === "btn-toggle-fs-settings") {
        ui.fsSettingsOpen = !ui.fsSettingsOpen;
        if (isPhoneClient() && ui.fsSettingsOpen) ui.fsSettingsTab = hasAndroidNative() ? "team" : "cloud";
        render();
        return;
      }

      if (e.target.id === "btn-open-team-settings") {
        ui.fsSettingsOpen = true;
        ui.fsSettingsTab = (ui.feishu.available || hasAndroidNative()) ? "team" : "cloud";
        render();
        jumpTo(root.querySelector(".settings-panel"));
        return;
      }

      if (e.target.id === "btn-open-cloud-settings") {
        ui.fsSettingsOpen = true;
        ui.fsSettingsTab = "cloud";
        render();
        jumpTo(root.querySelector(".settings-panel"));
        return;
      }

      if (e.target.id === "btn-feishu-refresh") {
        ui.feishu.loaded = false;
        render();
        refreshFeishuStatus().then(function () {
          showToast(ui.feishu.available ? "已重新检查连接" : "未连上电脑端服务，仍可离线使用或复制摘要", { tone: ui.feishu.available ? "ok" : "warn" });
        });
      }

      if (e.target.id === "btn-fs-verify") {
        if (!isLegacyMode()) return;
        var vCapId = appState.ctx.id, vCapEp = appState.ctx.epoch;
        ui.feishuBusy = "verify";
        render();
        fetch("./api/feishu/verify", { method: "POST" })
          .then(function (r) { return r.json(); })
          .then(function (d) {
            if (!isCurrentEpoch(vCapId, vCapEp)) return;
            ui.feishuBusy = "";
            if (d.config) ui.feishu.config = d.config;
            if (d.tables) ui.feishuVerifyTables = d.tables;
            var badTables = Array.isArray(d.tables) ? d.tables.filter(function (t) { return !t.ok; }).map(function (t) { return t.name; }) : [];
            var allTablesOk = !!d.ok && badTables.length === 0;
            ui.feishuLastLogTone = allTablesOk ? "ok" : "danger";
            ui.feishuLastLog = allTablesOk
              ? "表格设置正常（已核对全部数据表）"
              : (badTables.length ? ("表格设置有问题，缺少或异常：" + badTables.join("、") + "，请检查绑定设置") : ("表格设置有问题：" + (d.error || "请检查绑定设置")));
            render();
          })
          .catch(function () {
            if (!isCurrentEpoch(vCapId, vCapEp)) return;
            ui.feishuBusy = "";
            ui.feishuLastLogTone = "danger";
            ui.feishuLastLog = "没能完成检查，请重试";
            render();
          });
        return;
      }

      if (e.target.id === "btn-fs-base-pull") {
        if (!isLegacyMode()) return;
        var plCapId = appState.ctx.id, plCapEp = appState.ctx.epoch;
        ui.feishuBusy = "base_pull";
        render();
        fetch("./api/feishu/base/pull", { method: "POST" })
          .then(function (r) { return r.json(); })
          .then(function (d) {
            if (!isCurrentEpoch(plCapId, plCapEp)) return;
            ui.feishuBusy = "";
            if (d.ok) {
              if (d.config) ui.feishu.config = d.config;
              var st = mergePulledFeishu6Tables(d);
              var addedTotal = st.addedLogs + st.addedMk;
              var updatedTotal = st.updatedLogs + st.updatedMk + st.updatedTasks + st.updatedExams;
              ui.feishuLastLogTone = st.conflicts > 0 ? "warn" : "ok";
              ui.feishuLastLog = "已从飞书更新：新增 " + addedTotal + " 条，更新 " + updatedTotal + " 条" +
                (st.conflicts > 0 ? ("，待选择 " + st.conflicts + " 条") : "") +
                "（记录 +" + st.addedLogs + "/改" + st.updatedLogs + " · 错题 +" + st.addedMk + "/改" + st.updatedMk + " · 任务 改" + st.updatedTasks + " · 模考 改" + st.updatedExams + "）";
              showToast(st.conflicts > 0 ? ("已从飞书更新，有 " + st.conflicts + " 条待选择") : "已从飞书更新", { tone: st.conflicts > 0 ? "warn" : "ok" });
            } else {
              ui.feishuLastLogTone = "danger";
              ui.feishuLastLog = "未能从飞书更新（本机记录未变）：" + (d.error || "请检查连接后重试");
              showToast("未能从飞书更新", { tone: "danger" });
            }
            render();
          })
          .catch(function () {
            if (!isCurrentEpoch(plCapId, plCapEp)) return;
            ui.feishuBusy = "";
            ui.feishuLastLogTone = "danger";
            ui.feishuLastLog = "未能从飞书更新（连接失败，本机记录未变），请重试";
            render();
          });
        return;
      }

      if (e.target.id === "btn-fs-base-push") {
        if (!isLegacyMode()) return;
        var psCapId = appState.ctx.id, psCapEp = appState.ctx.epoch;
        ui.feishuBusy = "base_push";
        render();
        var curM = S.computeMetrics(store.state, DATA);
        var syncBody = buildBase6TablePushPayload(store.state, curM);
        fetch("./api/feishu/base/push", {
          method: "POST",
          headers: { "Content-Type": "application/json; charset=utf-8" },
          body: JSON.stringify(syncBody)
        })
          .then(function (r) { return r.json(); })
          .then(function (d) {
            if (!isCurrentEpoch(psCapId, psCapEp)) return;
            ui.feishuBusy = "";
            if (d.ok) {
              if (d.config) ui.feishu.config = d.config;
              store.mutate(function (st) {
                if (d.idMaps && d.idMaps.logs) {
                  st.timeLogs.forEach(function (l) {
                    if (d.idMaps.logs[l.id]) l.feishuRecordId = d.idMaps.logs[l.id];
                    st.feishuSync.snapshots.logs[l.feishuRecordId || l.id] = logSig(l);
                  });
                }
                if (d.idMaps && d.idMaps.mistakes) {
                  st.mistakes.forEach(function (mk) {
                    if (d.idMaps.mistakes[mk.id]) mk.feishuRecordId = d.idMaps.mistakes[mk.id];
                    st.feishuSync.snapshots.mistakes[mk.feishuRecordId || mk.id] = mkSig(mk);
                  });
                }
                if (Array.isArray(d.cloudWeeks) && d.cloudWeeks.length) st.feishuSync.cloudWeeks = d.cloudWeeks;
                st.feishuSync.lastPushAt = d.lastPushAt || new Date().toISOString();
                st.feishuSync.lastReconcileAt = st.feishuSync.lastPushAt;
              });
              var sm = d.summary || { logs: { created: 0, updated: 0, skipped: 0 }, mistakes: { created: 0, updated: 0, skipped: 0 }, tasks: { updated: 0, skipped: 0 }, exams: { updated: 0, skipped: 0 } };
              var totalCreated = (sm.logs.created || 0) + (sm.mistakes.created || 0);
              var totalUpdated = (sm.logs.updated || 0) + (sm.mistakes.updated || 0) + (sm.tasks.updated || 0) + (sm.exams.updated || 0);
              var totalSkipped = (sm.logs.skipped || 0) + (sm.mistakes.skipped || 0) + (sm.tasks.skipped || 0) + (sm.exams.skipped || 0);
              ui.feishuLastLogTone = "ok";
              ui.feishuLastLog = (totalCreated === 0 && totalUpdated === 0)
                ? "没有需要上传的改动（已跳过 " + totalSkipped + " 条无变化项）"
                : ("本机改动已上传到个人表格：新增 " + totalCreated + " 条，修改 " + totalUpdated + " 条，跳过 " + totalSkipped + " 条");
              showToast(totalCreated === 0 && totalUpdated === 0 ? "没有需要上传的改动" : "已上传到个人表格", { tone: "ok" });
            } else {
              ui.feishuLastLogTone = "danger";
              ui.feishuLastLog = "上传中断，请先核对再重试：" + (d.error || "部分写入可能未完成");
              showToast("上传中断，请先核对再重试", { tone: "danger" });
            }
            render();
          })
          .catch(function () {
            if (!isCurrentEpoch(psCapId, psCapEp)) return;
            ui.feishuBusy = "";
            ui.feishuLastLogTone = "danger";
            ui.feishuLastLog = "上传中断（连接异常），请先从飞书更新核对再重试";
            render();
          });
        return;
      }

      var fsk = e.target.closest("[data-fs-kind]");
      if (fsk) { ui.feishuReportKind = fsk.getAttribute("data-fs-kind"); render(); return; }

      var pickChat = e.target.closest("[data-pick-chat]");
      if (pickChat) {
        var cid = pickChat.getAttribute("data-pick-chat");
        var cname = pickChat.getAttribute("data-pick-chat-name");
        fetch("./api/feishu/config", {
          method: "POST",
          headers: { "Content-Type": "application/json; charset=utf-8" },
          body: JSON.stringify({ chatId: cid, chatName: cname })
        }).then(function (r) { return r.json(); }).then(function (d) {
          if (d.ok) { ui.feishu.config = d.config; render(); showToast("个人报告发往 " + cname, { tone: "ok" }); }
        });
        return;
      }

      if (e.target.id === "btn-fs-load-chats") {
        fetch("./api/feishu/chats", { cache: "no-store" })
          .then(function (r) { return r.json(); })
          .then(function (d) {
            if (d.ok) { ui.feishuChats = d.chats || []; render(); showToast("已找到 " + ui.feishuChats.length + " 个可选群", { tone: "info" }); }
            else { showToast("没能获取群列表，请先登录飞书", { tone: "danger" }); }
          });
        return;
      }

      var pickTeamChat = e.target.closest("[data-pick-team-chat]");
      if (pickTeamChat) {
        var tcid = pickTeamChat.getAttribute("data-pick-team-chat");
        var tcname = pickTeamChat.getAttribute("data-pick-team-chat-name");
        fetch("./api/feishu/config", {
          method: "POST",
          headers: { "Content-Type": "application/json; charset=utf-8" },
          body: JSON.stringify({ teamChatId: tcid, teamGroupName: tcname, teamPushChannel: "lark_im" })
        }).then(function (r) { return r.json(); }).then(function (d) {
          if (d.ok) { ui.feishu.config = d.config; render(); showToast("队友进度发往 " + tcname + "（未立即发消息）", { tone: "ok" }); }
        });
        return;
      }

      if (e.target.id === "btn-team-load-chats") {
        fetch("./api/feishu/chats", { cache: "no-store" })
          .then(function (r) { return r.json(); })
          .then(function (d) {
            if (d.ok) { ui.feishuChats = d.chats || []; render(); showToast("已找到 " + ui.feishuChats.length + " 个可选群，点击选择接收群", { tone: "info" }); }
            else { showToast("没能获取群列表，请先登录飞书", { tone: "danger" }); }
          });
        return;
      }

      if (e.target.id === "btn-team-copy") {
        var curTm = S.computeMetrics(store.state);
        var td = buildTeamDailySummary(store.state, curTm);
        var mName = (($("team-member-name") && $("team-member-name").value) || td.memberName || "成员").trim();
        var mTrack = (($("team-main-track") && $("team-main-track").value) || td.mainTrack || "综合练习").trim();
        var mSum = (($("team-summary") && $("team-summary").value) || td.completedSummary || "（未填写）").trim();
        var mBlk = (($("team-blocker") && $("team-blocker").value) || td.blocker || "暂无").trim();
        var copyTxt = [
          "学习进度 · " + mName + "（" + td.date + "）",
          "学习方向：" + mTrack + " ｜ 计入目标：" + td.effectiveHours + " 小时",
          "完成内容：" + mSum,
          "遇到的问题：" + mBlk
        ].join("\n");
        copyTextWithFeedback(copyTxt, "摘要已复制，未发群", "摘要");
        return;
      }

      if (e.target.id === "btn-team-dryrun") {
        sendTeamPush(true);
        return;
      }

      if (e.target.id === "btn-team-push") {
        sendTeamPush(false);
        return;
      }

      if (e.target.id === "btn-fs-copy-md") {
        var tVal = ($("fs-preview-title") && $("fs-preview-title").value) || "";
        var mVal = ($("fs-preview-md") && $("fs-preview-md").value) || "";
        var fullText = tVal + "\n\n" + mVal;
        copyTextWithFeedback(fullText, "报告已复制（未发送）", "报告");
        return;
      }

      if (e.target.id === "btn-fs-push-now") {
        var chSel = ($("fs-channel") && $("fs-channel").value) || "webhook";
        var pTitle = ($("fs-preview-title") && $("fs-preview-title").value) || "2027 寒假学习报告";
        var pMd = ($("fs-preview-md") && $("fs-preview-md").value) || "";
        var mmNow = S.computeMetrics(store.state);
        var defaultColor = ui.feishuReportKind === "fuse"
          ? (mmNow.fuse.status === "tripped" ? "red" : (mmNow.fuse.status === "passed" ? "green" : "orange"))
          : (ui.feishuReportKind === "weekly" ? "blue" : "indigo");
        sendFeishuPush({ channel: chSel, kind: ui.feishuReportKind, title: pTitle, templateColor: defaultColor, markdown: pMd });
        return;
      }
    });

    // Live input preview for team sync & memory-only draft save for personal reports (never touches password fields!)
    root.addEventListener("input", function (e) {
      var el = e.target;
      if (!el) return;
      if (appState.overlayMode) {
        if (handleOverlayInput(e)) return;
      }
      if (hasActivePlan() && (isGenericMode() || (isRouteBMode() && !isLegacyMode() && store.state.activeView === "feishu"))) {
        if (handleGenericInput(e)) return;
      }
      if (!isRouteBMode()) return;
      if (el.id === "fs-preview-title" || el.id === "fs-preview-md") {
        var effD = S.computeMetrics(store.state).effDate;
        var rKey = effD + ":" + ui.feishuReportKind;
        var prevDraft = ui.reportDrafts[rKey] || {};
        ui.reportDrafts[rKey] = {
          title: el.id === "fs-preview-title" ? el.value : (typeof prevDraft.title === "string" ? prevDraft.title : (($("fs-preview-title") && $("fs-preview-title").value) || "")),
          markdown: el.id === "fs-preview-md" ? el.value : (typeof prevDraft.markdown === "string" ? prevDraft.markdown : (($("fs-preview-md") && $("fs-preview-md").value) || ""))
        };
        return;
      }
      if (el.id !== "team-member-name" && el.id !== "team-main-track" && el.id !== "team-summary" && el.id !== "team-blocker") return;
      if (el.id === "team-main-track") { ui.teamDraftMainTrack = el.value; ui.teamUserEdited.mainTrack = true; }
      else if (el.id === "team-summary") { ui.teamDraftSummary = el.value; ui.teamUserEdited.summary = true; }
      else if (el.id === "team-blocker") { ui.teamDraftBlocker = el.value; ui.teamUserEdited.blocker = true; }
      var box = $("team-card-preview");
      if (box) {
        var mLive = S.computeMetrics(store.state);
        var tLive = buildTeamDailySummary(store.state, mLive);
        if ($("team-member-name")) tLive.memberName = ($("team-member-name").value || "").trim().slice(0, 32);
        box.innerHTML = renderTeamCardPreviewHtml(tLive);
      }
    });

    // Change events
    root.addEventListener("change", function (e) {
      var el = e.target;
      if (!el) return;
      if (appState.overlayMode) {
        if (handleOverlayChange(e)) return;
      }
      if (hasActivePlan() && (isGenericMode() || (isRouteBMode() && !isLegacyMode() && store.state.activeView === "feishu"))) {
        if (handleGenericChange(e)) return;
      }
      if (!isRouteBMode()) return;

      if (el.id === "input-eff-date") {
        store.uiMutate(function (st) { st.selectedDate = el.value; });
        return;
      }
      if (el.id === "timer-track") {
        var nextTrk = el.value;
        var oldTrk = store.state.timer.track;
        if (nextTrk === oldTrk) return;
        guardTimerBeforeChange({
          verb: "换方向",
          actionDesc: "切换计时方向到「" + trackDisplay(nextTrk).name + "」",
          onCancel: function () { render(); },
          onSwitch: function () {
            store.mutate(function (st) {
              st.timer.running = false;
              st.timer.startedAt = null;
              st.timer.accumulatedSec = 0;
              st.timer.taskId = "";
              st.timer.taskTitle = "";
              st.timer.track = nextTrk;
            });
          }
        });
        return;
      }

      if (el.hasAttribute("data-d1-id")) {
        var gId = el.getAttribute("data-d1-id");
        store.mutate(function (st) {
          st.d1Gates[gId] = !!el.checked;
          st.auxTaskStates[gId] = el.checked ? "independent" : "todo";
        });
        return;
      }

      if (el.hasAttribute("data-daily-field")) {
        var df = el.getAttribute("data-daily-field");
        var eff = S.computeMetrics(store.state).effDate;
        commitField(function (st) {
          if (!st.dailyNotes[eff]) st.dailyNotes[eff] = { win: "", blocker: "" };
          st.dailyNotes[eff][df] = el.value;
        });
        return;
      }

      if (el.id === "select-fuse-override") {
        store.mutate(function (st) { st.fuseOverride = el.value === "force_trip" ? "force_trip" : "auto"; });
        showToast(el.value === "force_trip" ? "已手动取消预研，6 小时留给蓝桥" : "已改为按模考 1 实际成绩重新判断", { tone: "info" });
        return;
      }

      if (el.hasAttribute("data-exam-done")) {
        var exId = el.getAttribute("data-exam-done");
        registerGrowthIntent("exam", el, { eligible: !!el.checked });
        store.mutate(function (st) { st.exams[exId].completed = !!el.checked; });
        return;
      }

      if (el.hasAttribute("data-exam-field")) {
        var parts = el.getAttribute("data-exam-field").split(":");
        var eid = parts[0], field = parts[1];
        registerGrowthIntent("exam", el, { eligible: field === "bodyMinutes" || field === "checkMinutes" || field === "date" });
        commitField(function (st) {
          if (field === "bodyMinutes" || field === "checkMinutes" || field === "objectiveScore") {
            st.exams[eid][field] = el.value === "" ? null : Number(el.value);
          } else {
            st.exams[eid][field] = el.value;
          }
        });
        return;
      }

      if (el.hasAttribute("data-exam-flag")) {
        var fp = el.getAttribute("data-exam-flag").split(":");
        registerGrowthIntent("exam", el, { eligible: true });
        store.mutate(function (st) { st.exams[fp[0]][fp[1]] = !!el.checked; });
        return;
      }

      if (el.hasAttribute("data-exam-sg")) {
        var sp = el.getAttribute("data-exam-sg").split(":");
        registerGrowthIntent("exam", el, { eligible: !!el.checked });
        store.mutate(function (st) { st.exams[sp[0]].submitChecklist[sp[1]] = !!el.checked; });
        return;
      }

      if (el.hasAttribute("data-qsg-id")) {
        var qid = el.getAttribute("data-qsg-id");
        store.mutate(function (st) { st.quickSubmitGuard[qid] = !!el.checked; });
        return;
      }

      if (el.hasAttribute("data-mk-toggle")) {
        var mid = el.getAttribute("data-mk-toggle");
        registerGrowthIntent("mistake", el, { eligible: !!el.checked });
        store.mutate(function (st) {
          st.mistakes.forEach(function (x) { if (x.id === mid) x.mastered = !!el.checked; });
        });
        return;
      }

      if (el.hasAttribute("data-v2-done")) {
        var vid = el.getAttribute("data-v2-done");
        var curFuse = S.computeMetrics(store.state).fuse;
        if (!curFuse.v2Unlocked) {
          el.checked = false;
          showToast(curFuse.v2Cancelled ? "本次预研已取消" : (curFuse.status === "incomplete" ? "请先补填模考 1 用时" : "先完成模考 1"), { target: "v2-feedback", tone: "warn" });
          return;
        }
        store.mutate(function (st) {
          st.v2Tasks[vid].done = !!el.checked;
          st.auxTaskStates[vid] = el.checked ? "independent" : "todo";
        });
        return;
      }

      if (el.hasAttribute("data-v2-note")) {
        var vnid = el.getAttribute("data-v2-note");
        commitField(function (st) { st.v2Tasks[vnid].note = el.value; });
        return;
      }

      if (el.hasAttribute("data-mw-id")) {
        var mwid = el.getAttribute("data-mw-id");
        store.mutate(function (st) {
          st.marchWeek1[mwid] = !!el.checked;
          st.auxTaskStates[mwid] = el.checked ? "independent" : "todo";
        });
        return;
      }

      if (el.id === "dec-stage") { store.mutate(function (st) { st.summerDecision.stage = el.value; }); return; }
      if (el.id === "dec-choice") { store.mutate(function (st) { st.summerDecision.choice = el.value; }); return; }
      if (el.id === "dec-v2") { store.mutate(function (st) { st.summerDecision.v2AfterApril = el.value; }); return; }
      if (el.id === "dec-note") { commitField(function (st) { st.summerDecision.note = el.value; }); return; }

      if (el.id === "team-member-name") {
        if (!isLegacyMode()) return;
        var capMem = captureShareContext(++feishuConfigReqSeq);
        var nextName = (el.value || "").trim().slice(0, 32);
        capMem.storeRef.mutate(function (st) { st.teamProfile.memberName = nextName; });
        if (ui.feishu.available) {
          fetch("./api/feishu/config", {
            method: "POST",
            headers: { "Content-Type": "application/json; charset=utf-8" },
            body: JSON.stringify({ memberName: nextName })
          }).then(function (r) { return r.json(); }).then(function (d) {
            if (!isSameShareContext(capMem, feishuConfigReqSeq)) return;
            if (d && d.ok && d.config) { ui.feishu.config = d.config; }
          }).catch(function () {});
        }
        return;
      }
      if (el.id === "team-main-track") { ui.teamDraftMainTrack = el.value; ui.teamUserEdited.mainTrack = true; return; }
      if (el.id === "team-summary") { ui.teamDraftSummary = el.value; ui.teamUserEdited.summary = true; return; }
      if (el.id === "team-blocker") { ui.teamDraftBlocker = el.value; ui.teamUserEdited.blocker = true; return; }
      if (el.id === "team-channel") {
        if (!isLegacyMode()) return;
        if (ui.feishu.config && ui.feishu.config.team) ui.feishu.config.team.pushChannel = el.value;
        if (ui.feishu.available) {
          fetch("./api/feishu/config", {
            method: "POST",
            headers: { "Content-Type": "application/json; charset=utf-8" },
            body: JSON.stringify({ teamPushChannel: el.value })
          }).then(function (r) { return r.json(); }).then(function (d) {
            if (d.ok && d.config) { ui.feishu.config = d.config; }
            render();
          }).catch(function () { render(); });
        } else {
          render();
        }
        return;
      }
      if (el.id === "chk-team-table") { ui.teamSyncToTable = !!el.checked; render(); return; }

      if (el.id === "fs-channel") {
        if (!isLegacyMode()) return;
        ui.feishu.config.defaultPushChannel = el.value;
        if (ui.feishu.available) {
          fetch("./api/feishu/config", {
            method: "POST",
            headers: { "Content-Type": "application/json; charset=utf-8" },
            body: JSON.stringify({ defaultPushChannel: el.value })
          }).catch(function () {});
        }
        render();
        return;
      }
    });
  }

  /* =========================================================================
   * MULTI-PLAN CONTEXT LIFECYCLE, SAFE SWITCHING, BACKUPS & BOOT (P0 + P2)
   * ========================================================================= */

  function triggerDownloadFile(filename, contentStr, mimeType) {
    if (hasAndroidNative() && typeof global.WinterNative.saveExportFile === "function") {
      global.WinterNative.saveExportFile(filename, contentStr);
      return;
    }
    var blob = new Blob([contentStr], { type: mimeType || "application/json;charset=utf-8" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  function isOperationBusy() {
    return !!(appState.switching || ui.feishuBusy || ui.gShareBusy || (appState.draft && appState.draft.stage === "saving"));
  }

  function tryLeaveOverlay(onAllowed) {
    if (appState.draft && appState.draft.dirty && (appState.overlayMode === "onboarding" || appState.overlayMode === "preview")) {
      openModal(
        "放弃未保存的计划草稿吗？",
        "<p>当前输入或修改尚未创建/保存，离开后会丢弃草稿内容。</p>",
        [
          { label: "继续编辑", cls: "btn-secondary", defaultFocus: true },
          { label: "放弃草稿", cls: "btn-danger", onClick: function () { appState.draft = null; onAllowed(); } }
        ]
      );
      return false;
    }
    appState.draft = null;
    onAllowed();
    return true;
  }

  function teardownCurrentContext() {
    invalidateGrowthBinding();
    var prev = appState.ctx;
    if (!prev) return;
    if (ui.timerInterval) { clearInterval(ui.timerInterval); ui.timerInterval = null; }
    (prev.unsubs || []).forEach(function (fn) { try { fn(); } catch (e) {} });
    if (prev.store && typeof prev.store.dispose === "function") prev.store.dispose();
    clearDeskNotice();
    if ($("modal-root") && !$("modal-root").hidden) closeModal();
    appState.ctx = null;
    store = null;
    global.WORKBENCH_DATA = null;
  }

  function activateContext(nextStore, compiledPlan, id, urlViewIntent) {
    teardownCurrentContext();
    appState.epoch++;
    ui = createFreshUiState();
    store = nextStore;
    if (compiledPlan.capabilities.isRouteB) {
      DATA = compiledPlan.definition;
      global.WORKBENCH_DATA = compiledPlan.definition;
    } else {
      global.WORKBENCH_DATA = null;
    }

    var unsubs = [];
    unsubs.push(store.subscribe(render));
    unsubs.push(store.subscribeStatus(renderStorageStatus));

    var sc = getCurrentScope();
    var ctx = {
      id: id,
      workspace: sc.workspace,
      owner: sc.owner,
      epoch: appState.epoch,
      mode: compiledPlan.mode,
      plan: compiledPlan,
      store: store,
      repo: appState.repo,
      permissions: compiledPlan.capabilities,
      unsubs: unsubs
    };
    appState.ctx = ctx;
    appState.overlayMode = "";

    if (urlViewIntent && compiledPlan.visibleViews.indexOf(urlViewIntent) !== -1) {
      store.state.activeView = urlViewIntent;
    } else if (compiledPlan.visibleViews.indexOf(store.state.activeView) === -1) {
      store.state.activeView = "today";
    }

    if (sc.workspace === "guest") {
      var ptrOk = S.setActivePointer(id);
      if (!ptrOk) {
        showToast("已经保存，下次请从「我的计划」打开", { tone: "warn" });
      }
    } else if (cloudRuntime.ledger && sc.owner) {
      cloudRuntime.activePlanId = id;
      cloudRuntime.ledger.getProfile(sc.owner).then(function (prof) {
        var nextProf = Object.assign({ owner: sc.owner, firstReviewVersion: 1 }, prof || {}, { activePlanId: id });
        return cloudRuntime.ledger.putProfile(nextProf);
      }).catch(function () {});
    }

    // Spec 1.3: Never expose live account store or sensitive fields on window.__WORKBENCH__!
    if (sc.workspace === "account") {
      global.__WORKBENCH__ = {
        workspace: "account",
        planId: id,
        mode: compiledPlan.mode,
        selfCheck: compiledPlan.capabilities.isRouteB ? S.runSelfCheck(compiledPlan.definition) : { ok: true, checks: 0, errors: [] }
      };
    } else {
      global.__WORKBENCH__ = {
        ctx: ctx,
        store: store,
        selfCheck: compiledPlan.capabilities.isRouteB ? S.runSelfCheck(compiledPlan.definition) : { ok: true, checks: 0, errors: [] }
      };
    }

    ensureTimerTicker();
    bindGrowthContext(ctx);
    render();

    // Only confirmed legacy context probes local topics & full Feishu status
    if (ctx.id === "legacy" && compiledPlan.capabilities.isLegacy) {
      loadTopics();
      refreshFeishuStatus();
    } else {
      // Non-legacy only reads device-level group channel readiness (never writes config or auto-ticks tables)
      refreshFeishuStatus();
    }
    return ctx;
  }

  function loadAndActivateTarget(targetId, urlViewIntent) {
    if (targetId === "legacy") {
      var leg = appState.probe && appState.probe.legacy;
      if (!leg || leg.status !== "present") {
        return Promise.reject(new Error("原版存档当前不可直接打开"));
      }
      // Spec 3.1 #5: Always re-read fresh disk/local legacy state on activation!
      return S.readFreshLegacy(appState.probe).then(function (fresh) {
        var rawToUse = (fresh && fresh.ok && fresh.exists && fresh.rawObj) ? fresh.rawObj : leg.effectiveRawObj;
        var diskRevToUse = (fresh && fresh.ok && fresh.diskRevision) ? fresh.diskRevision : (leg.diskRevision || "");
        if (fresh && fresh.ok && fresh.exists) {
          leg.effectiveRawObj = rawToUse;
          leg.diskRevision = diskRevToUse;
        }
        var reg = P.getRegisteredPlans();
        var tplKey = (leg.originInfo && leg.originInfo.templateKey) || "route-b-140h";
        var rawDef = reg[tplKey] || P.getBuiltinRouteB();
        var compiled = P.compileRouteB(rawDef, { isLegacy: true, diskAvailable: !!(appState.probe && appState.probe.host.diskAvailable) });
        var localUi = (leg.effectiveSource === "disk" && leg.localRawObj) ? leg.localRawObj : null;
        var linkedOwner = (cloudRuntime.legacyLink && cloudRuntime.legacyLink.owner && cloudRuntime.owner && cloudRuntime.legacyLink.owner === cloudRuntime.owner) ? cloudRuntime.legacyLink.owner : null;
        var linkedPid = linkedOwner ? cloudRuntime.legacyLink.planId : null;
        var legacyStore = new S.LegacyStore({
          definition: rawDef,
          initialState: rawToUse,
          diskAvailable: !!(appState.probe && appState.probe.host.diskAvailable),
          diskExists: !!(fresh && fresh.ok ? fresh.exists : (leg.diskStatus === "present")),
          diskRevision: diskRevToUse,
          initialLocalRaw: (leg && typeof leg.localRawText === "string") ? leg.localRawText : null,
          localUiState: localUi,
          linkedCloudOwner: linkedOwner,
          linkedCloudPlanId: linkedPid
        });
        activateContext(legacyStore, compiled, "legacy", urlViewIntent);
        return appState.ctx;
      });
    }

    if (!appState.repo || appState.repo.readOnlyUnavailable) {
      return Promise.reject(new Error("当前环境无法读取计划库"));
    }
    var sc = getCurrentScope();
    return appState.repo.read(targetId).then(function (inst) {
      var val = P.validatePlan(inst.plan);
      if (!val.ok || !val.plan) {
        throw new Error("计划定义校验失败，已拒绝加载");
      }
      var compiled = P.compilePlan(val.plan, { isLegacy: false, diskAvailable: !!(appState.probe && appState.probe.host.diskAvailable) });
      var progress = inst.progress;
      var orphans = [];
      if (compiled.mode === "builtin") {
        progress = S.normalizeRouteB(inst.progress, compiled.definition);
      } else {
        var r = S.readGenericProgress(inst.progress, compiled);
        if (!r.ok) throw new Error(r.error || "进度结构无效");
        progress = r.progress;
        orphans = r.orphans;
      }
      inst.progress = progress;
      var instStore = new S.InstanceStore({ instance: inst, compiled: compiled, repo: appState.repo, orphans: orphans, scope: sc });
      activateContext(instStore, compiled, inst.id, urlViewIntent);
      return appState.ctx;
    });
  }

  // Spec 3.4 Switch Transaction: freeze -> pause timer prompt -> flush old store -> pre-read & activate new -> pointer
  function requestSwitch(targetId, urlViewIntent) {
    if (isOperationBusy()) {
      showToast("当前操作完成后再切换", { tone: "warn" });
      return Promise.resolve(false);
    }
    if (isSameScopedPlan(targetId) && !appState.overlayMode) {
      return Promise.resolve(true);
    }

    function executeSwitch() {
      appState.switching = true;
      var activeEl = document.activeElement;
      if (activeEl && activeEl.matches("input, textarea, select")) { try { activeEl.blur(); } catch (e) {} }

      var flushPrev = store ? S.flushAndConfirm(store) : Promise.resolve({ ok: true });

      return flushPrev.then(function (res) {
        if (!res.ok) {
          appState.switching = false;
          showToast("切换已中止：" + (res.message || "原计划尚未保存成功，请重试或先导出备份"), { tone: "danger", persist: true });
          return false;
        }
        return loadAndActivateTarget(targetId, urlViewIntent)
          .then(function () {
            appState.switching = false;
            refreshPlanListMeta();
            return true;
          })
          .catch(function (err) {
            appState.switching = false;
            showToast("无法打开目标计划：" + ((err && err.message) || "读取失败"), { tone: "danger", persist: true });
            return false;
          });
      });
    }

    // Running timer guard (Spec 3.4 #2)
    if (store && store.state && store.state.timer && store.state.timer.running) {
      openModal(
        "当前计划正在计时",
        "<p>切换前请选择如何处理当前正在进行的计时（已计 <strong>" + esc(formatHms(getTimerElapsedSeconds(store.state.timer))) + "</strong>）：</p>",
        [
          { label: "取消", cls: "btn-secondary", defaultFocus: true },
          { label: "先去保存这段时间", cls: "btn-secondary", onClick: function () {
            appState.overlayMode = "";
            switchView("today");
            jumpTo($("view-root").querySelector(".timer-card"));
          }},
          { label: "暂停并保留计时后切换", cls: "btn-primary", onClick: function () {
            store.mutate(function (st) {
              st.timer.accumulatedSec = getTimerElapsedSeconds(st.timer);
              st.timer.running = false;
              st.timer.startedAt = null;
            });
            executeSwitch();
          }}
        ]
      );
      return Promise.resolve(false);
    }

    return executeSwitch();
  }

  function refreshPlanListMeta() {
    if (!appState.repo || appState.repo.readOnlyUnavailable) return Promise.resolve([]);
    return appState.repo.list().then(function (items) {
      appState.planItems = items || [];
      return appState.planItems;
    }).catch(function () { return appState.planItems; });
  }

  function exportPersonalBackup(ctx) {
    if (!ctx || !ctx.store) return;
    if (ctx.id === "legacy") {
      var json = ctx.store.exportJson();
      var fn = "winter2027_workbench_backup_" + S.todayIso() + ".json";
      triggerDownloadFile(fn, json);
      showToast("已请求下载个人备份（包含学习记录，请勿发给队友）", { tone: "ok" });
      return;
    }
    var json2 = ctx.store.exportBackupJson();
    var fn2 = "study-" + S.todayIso().replace(/-/g, "") + ".study-backup.json";
    triggerDownloadFile(fn2, json2);
    showToast("已请求下载个人备份（包含学习记录，请勿发给队友）", { tone: "ok" });
  }

  function exportPlanTemplateFlow(planObjOrCompiled) {
    var tpl = P.exportTemplate(planObjOrCompiled);
    var scan = P.scanTemplatePrivacy(tpl);
    var fn = "study-plan-" + S.todayIso().replace(/-/g, "") + ".plan.json";
    var isBuiltinRef = tpl.mode === "builtin";

    var previewHtml = isBuiltinRef
      ? '<p style="margin:0 0 8px;">将导出内置示范引用（版本 <strong>' + esc(tpl.revision) + '</strong>），不含你的学习进度、计时、错题、飞书绑定或任何个人记录。接收方需要同版本工作台打开。</p>'
      : ('<p style="margin:0 0 8px;"><strong>会分享任务名称和日期，请检查里面有没有个人信息。</strong>纯模板绝不含学习时长、完成状态、小结、成绩、错题或连接设置。</p>' +
         (scan.ok
           ? '<div class="banner banner-ok" style="padding:8px 10px;margin-bottom:8px;">已通过敏感路径与飞书内部链接检查。</div>'
           : '<div class="banner banner-danger" style="padding:8px 10px;margin-bottom:8px;"><strong>发现疑似敏感内容，已阻止导出：</strong><ul class="phase-bullets" style="margin:6px 0 0;">' +
               scan.findings.map(function (f) { return '<li>' + esc(f.label) + '：命中' + esc(f.reason) + '（' + esc(f.value.slice(0, 60)) + '）</li>'; }).join("") +
             '</ul></div>') +
         '<details class="details-box" open><summary><span>将分享的全部文本（共 ' + scan.previewTexts.length + ' 项）</span></summary>' +
           '<div style="max-height:200px;overflow:auto;font-size:12.5px;display:flex;flex-direction:column;gap:4px;">' +
             scan.previewTexts.slice(0, 80).map(function (pt) {
               return '<div><span class="muted">' + esc(pt.label) + '：</span>' + esc(pt.value) + '</div>';
             }).join("") +
             (scan.previewTexts.length > 80 ? '<div class="muted">…还有 ' + (scan.previewTexts.length - 80) + ' 项</div>' : '') +
           '</div>' +
         '</details>');

    var buttons = [{ label: "取消", cls: "btn-secondary", defaultFocus: true }];
    if (scan.ok) {
      buttons.push({
        label: "确认导出纯模板",
        cls: "btn-primary",
        onClick: function () {
          triggerDownloadFile(fn, JSON.stringify(tpl, null, 2));
          showToast("已请求下载纯计划模板（不含个人进度）", { tone: "ok" });
        }
      });
    }
    openModal("导出纯计划模板", previewHtml, buttons);
  }

  function handleBackupFileSelected(file) {
    var capEpoch = appState.ctx ? appState.ctx.epoch : appState.epoch;
    var reader = new FileReader();
    reader.onload = function () {
      if ((appState.ctx ? appState.ctx.epoch : appState.epoch) !== capEpoch) return;
      var raw = String(reader.result || "");
      var cls = S.classifyBackupFile(raw);
      if (!cls.ok) {
        if (cls.kind === "template") {
          openModal(
            "这是计划模板，不是个人备份",
            "<p>纯计划模板只包含任务与日期安排，不包含学习进度。请通过「新建计划」导入使用。</p>",
            [
              { label: "取消", cls: "btn-secondary" },
              { label: "用新建计划打开", cls: "btn-primary", onClick: function () { openDraftFromText(raw, "file"); } }
            ]
          );
          return;
        }
        showToast(cls.error || "文件格式不对，请选本工具导出的备份", { tone: "danger", persist: true });
        return;
      }

      if (cls.kind === "study-backup") {
        // Spec 3.5: Restoring a generic/new backup ALWAYS creates a brand-new instance ID and clears push auth
        openModal(
          "从个人备份新建一份恢复副本吗？",
          '<p style="margin:0 0 8px;">恢复会以<strong>全新计划实例</strong>载入你的学习记录（不覆盖现有计划，且自动清除旧推送授权）。</p>' +
          '<ul class="phase-bullets">' +
            '<li>计划名称：<strong>' + esc(cls.summary.title) + '</strong></li>' +
            '<li>学习记录：<strong>' + cls.summary.logsCount + ' 条</strong>' + (typeof cls.summary.creditedMinutes === "number" ? ('（累计 ' + esc(P.formatMinutesZh(cls.summary.creditedMinutes)) + '）') : '') + '</li>' +
            '<li>完成任务：<strong>' + cls.summary.doneTasks + ' / ' + cls.summary.totalTasks + ' 项</strong></li>' +
          '</ul>',
          [
            { label: "取消", cls: "btn-secondary", defaultFocus: true },
            { label: "创建恢复副本", cls: "btn-primary", keepOpen: true, onClick: function (btn) {
              if (!appState.repo || appState.repo.readOnlyUnavailable) {
                $("modal-error").textContent = "当前环境无法持久化保存，请升级本地服务或检查浏览器权限。";
                $("modal-error").hidden = false;
                return;
              }
              btn.disabled = true;
              btn.textContent = "正在恢复…";
              var existingSet = Object.create(null);
              (appState.planItems || []).forEach(function (x) { existingSet[x.id] = true; });
              var built = S.buildNewInstance(cls.plan, existingSet, cls.progress);
              appState.repo.create(built.instance).then(function () {
                closeModal();
                refreshPlanListMeta().then(function () {
                  requestSwitch(built.instance.id);
                  showToast("已恢复为新的计划副本", { tone: "ok" });
                });
              }).catch(function (err) {
                btn.disabled = false;
                btn.textContent = "重试创建";
                $("modal-error").textContent = (err && err.message) || "保存恢复副本失败";
                $("modal-error").hidden = false;
              });
            }}
          ]
        );
        return;
      }

      // Legacy v2 backup: in account mode import as an isolated new built-in copy (never mutates guest legacy or acquires personal 6-table auth!)
      if (isAccountWorkspace()) {
        openModal(
          "将这份寒假备份导入为账号副本吗？",
          '<p style="margin:0 0 8px;">当前在账号工作区，导入会创建一个独立的内置示范副本（全新编号，不改动本机原版存档，也不带入飞书个人表绑定）。</p>' +
          '<ul class="phase-bullets">' +
            '<li>学习记录：<strong>' + cls.summary.logsCount + ' 条</strong>（计入目标 <strong>' + cls.summary.committedLogged + ' 小时</strong>）</li>' +
            '<li>错题记录：<strong>' + cls.summary.mistakesCount + ' 条</strong> · 独立完成任务：<strong>' + cls.summary.doneTasks + ' 项</strong></li>' +
          '</ul>',
          [
            { label: "取消", cls: "btn-secondary", defaultFocus: true },
            { label: "创建账号副本", cls: "btn-primary", keepOpen: true, onClick: function (btn) {
              btn.disabled = true; btn.textContent = "正在创建…";
              var refPlan = { kind: "study-plan", schemaVersion: 1, mode: "builtin", templateId: "route-b-140h", revision: P.getBuiltinRevision("route-b-140h") || "2026-12-26" };
              var existingSet = Object.create(null);
              (appState.planItems || []).forEach(function (x) { existingSet[x.id] = true; });
              var cleanProg = S.normalizeRouteB(cls.normalizedState, P.getBuiltinRouteB());
              cleanProg.teamProfile = { memberName: "", lastPushAt: "" };
              cleanProg.unlockedMocks = {};
              cleanProg.feishuSync = S.createDefaultRouteBState(P.getBuiltinRouteB()).feishuSync;
              var built = S.buildNewInstance(refPlan, existingSet, cleanProg);
              appState.repo.create(built.instance, { origin: "import" }).then(function () {
                closeModal();
                refreshPlanListMeta().then(function () {
                  requestSwitch(built.instance.id);
                  showToast("已导入为独立的账号示范副本", { tone: "ok" });
                });
              }).catch(function (err) {
                btn.disabled = false; btn.textContent = "重试";
                $("modal-error").textContent = (err && err.message) || "保存副本失败";
                $("modal-error").hidden = false;
              });
            }}
          ]
        );
        return;
      }

      // Legacy v2 backup: ONLY allowed to replace legacy archive (never overwrites a generic plan!)
      var warnHtml = cls.hadForceOpen ? '<div class="banner banner-warn" style="margin-top:8px;padding:8px 10px;">旧备份曾直接开放预研，恢复后按模考结果重算。</div>' : '';
      var isLegacyActive = isLegacyMode();
      var titleTxt = isLegacyActive ? "用这份备份替换原版寒假计划进度吗？" : "恢复为原版寒假计划档案吗？";
      var descTxt = isLegacyActive
        ? "恢复会替换当前原版存档上的进度，不会影响其他通用计划。系统会先保留恢复前副本。"
        : "这是一份原版 2027 寒假路线 B 备份，不会覆盖你当前的通用计划。确认后将恢复到独立的原版存档并切换过去。";
      openModal(
        titleTxt,
        '<p style="margin:0 0 8px;">' + esc(descTxt) + '</p>' +
        '<ul class="phase-bullets">' +
          '<li>计划版本：<strong>' + esc(cls.planVersion) + '</strong></li>' +
          '<li>学习记录：<strong>' + cls.summary.logsCount + ' 条</strong>（计入目标 <strong>' + cls.summary.committedLogged + ' 小时</strong>）</li>' +
          '<li>错题记录：<strong>' + cls.summary.mistakesCount + ' 条</strong> · 独立完成任务：<strong>' + cls.summary.doneTasks + ' 项</strong></li>' +
        '</ul>' + warnHtml,
        [
          { label: "取消", cls: "btn-secondary", defaultFocus: true },
          { label: isLegacyActive ? "用备份替换" : "恢复为原版档案", cls: "btn-primary", onClick: function () {
            if (isLegacyActive && store) {
              store.applyImportedState(cls.normalizedState).then(function (diskOk) {
                if (store.syncMode === "disk" && diskOk) showToast("已恢复并保存到电脑", { tone: "ok" });
                else if (store.syncMode === "localStorage" && store.localSaveOk) showToast("已恢复到此设备", { tone: "ok" });
                else showToast("已载入，保存失败，请重试或导出备份", { tone: "danger", persist: true });
              });
              return;
            }
            var rawDef = P.getBuiltinRouteB();
            var compiled = P.compileRouteB(rawDef, { isLegacy: true, diskAvailable: !!(appState.probe && appState.probe.host.diskAvailable) });
            var legStore = new S.LegacyStore({
              definition: rawDef,
              initialState: cls.normalizedState,
              diskAvailable: !!(appState.probe && appState.probe.host.diskAvailable),
              diskRevision: (appState.probe && appState.probe.legacy.diskRevision) || ""
            });
            legStore.applyImportedState(cls.normalizedState).then(function () {
              if (appState.probe) {
                appState.probe.legacy.status = "present";
                appState.probe.legacy.effectiveRawObj = legStore.state;
              }
              activateContext(legStore, compiled, "legacy");
              showToast("已恢复原版寒假档案", { tone: "ok" });
            });
          }}
        ]
      );
    };
    reader.readAsText(file, "utf-8");
  }

  function openResetCurrentPlanModal() {
    var ctx = appState.ctx;
    if (!ctx || !ctx.store) return;
    var planTitle = ctx.plan.title;
    var logsCount = (ctx.store.state.timeLogs || []).length;

    // Spec 3.4: Account plans default to "另开一份空白计划" (new ID) + optional verified cross-device reset!
    if (isAccountWorkspace() && ctx.id !== "legacy") {
      var syncSum = cloudRuntime.sync ? cloudRuntime.sync.getSummary() : null;
      var pSt = syncSum && syncSum.plans ? syncSum.plans[ctx.id] : null;
      var remoteRev = pSt && pSt.remoteRev ? pSt.remoteRev : 0;
      var canCrossReset = !!(cloudRuntime.account && cloudRuntime.account.inspect().phase === "ready" && remoteRev >= 1);
      openModal(
        "重置「" + planTitle + "」的学习进度？",
        '<p style="margin:0 0 8px;">这份计划已开启账号同步。推荐<strong>另开一份空白计划</strong>，原有 ' + logsCount + ' 条学习记录会完整保留。</p>' +
        '<p class="muted" style="margin:0;">如果确实要清空这份计划在所有设备上的进度，必须联网并先保存可回读的恢复副本。</p>',
        [
          { label: "取消", cls: "btn-secondary" },
          { label: "清空所有设备进度…", cls: "btn-danger", disabled: !canCrossReset, keepOpen: true, onClick: function () {
            openAccountModal("confirm_reset_all", null, {
              planId: ctx.id,
              planTitle: planTitle,
              logsCount: logsCount,
              localRev: ctx.store.instance.revision,
              remoteRev: remoteRev
            });
          }},
          { label: "另开一份空白计划（推荐）", cls: "btn-primary", defaultFocus: true, keepOpen: true, onClick: function (btn) {
            btn.disabled = true; btn.textContent = "正在创建…";
            var copyPlan = JSON.parse(JSON.stringify(ctx.store.instance.plan));
            if (copyPlan.mode === "generic") copyPlan.title = (copyPlan.title + "（新开始）").slice(0, 60);
            var existingSet = Object.create(null);
            (appState.planItems || []).forEach(function (x) { existingSet[x.id] = true; });
            var built = S.buildNewInstance(copyPlan, existingSet);
            appState.repo.create(built.instance, { origin: "fork" }).then(function () {
              closeModal();
              refreshPlanListMeta().then(function () {
                requestSwitch(built.instance.id);
                showToast("已另开一份空白计划，原进度保持不变", { tone: "ok" });
              });
            }).catch(function (err) {
              btn.disabled = false; btn.textContent = "另开一份空白计划（推荐）";
              $("modal-error").textContent = (err && err.message) || "创建失败";
              $("modal-error").hidden = false;
            });
          }}
        ]
      );
      return;
    }

    openModal(
      "清空「" + planTitle + "」的学习进度吗？",
      '<p>将清空「<strong>' + esc(planTitle) + '</strong>」的 ' + logsCount + ' 条学习记录、任务状态和笔记，<strong>不会影响其他计划、三套画卷、设备设置或飞书原记录</strong>。清空前会自动保留一份可恢复副本（备份失败将中止清空）。</p>',
      [
        { label: "取消", cls: "btn-secondary", defaultFocus: true },
        { label: "清空进度", cls: "btn-danger", onClick: function () {
          if (ctx.id === "legacy") {
            ctx.store.resetAll().then(function (diskOk) {
              if (ctx.store.syncMode === "disk" && diskOk) showToast("本机进度已清空并保存到电脑（后续从飞书拉取可能带回云端记录）", { tone: "info" });
              else if (ctx.store.syncMode === "localStorage" && ctx.store.localSaveOk) showToast("本机进度已清空", { tone: "info" });
              else showToast("已清空当前页面进度，但保存失败，请重试", { tone: "danger", persist: true });
            });
          } else {
            ctx.store.resetProgress().then(function (res) {
              if (res && res.ok) {
                refreshPlanListMeta();
                showToast("已清空「" + planTitle + "」的进度，并保留了重置前副本", { tone: "info" });
              } else {
                showToast((res && res.message) || "清空前备份失败，原进度保持不变", { tone: "danger", persist: true });
              }
            });
          }
        }}
      ]
    );
  }

  function openInstanceConflictModal() {
    var ctx = appState.ctx;
    if (!ctx || !ctx.store || ctx.store.isLegacy) return;
    openModal(
      "另一个窗口已保存更新",
      "<p>这份计划在另一个窗口已有更新版本，为防止静默覆盖，请选择处理方式：</p>",
      [
        { label: "重新载入最新版本", cls: "btn-secondary", onClick: function () {
          loadAndActivateTarget(ctx.id).then(function () { showToast("已载入最新版本", { tone: "ok" }); });
        }},
        { label: "保留我的内容为新副本", cls: "btn-primary", onClick: function () {
          var existingSet = Object.create(null);
          (appState.planItems || []).forEach(function (x) { existingSet[x.id] = true; });
          var copyPlan = JSON.parse(JSON.stringify(ctx.store.instance.plan));
          if (copyPlan.mode === "generic") copyPlan.title = (copyPlan.title + "（副本）").slice(0, 60);
          var built = S.buildNewInstance(copyPlan, existingSet, JSON.parse(JSON.stringify(ctx.store.state)));
          appState.repo.create(built.instance).then(function () {
            refreshPlanListMeta().then(function () {
              loadAndActivateTarget(built.instance.id);
              showToast("已另存为独立新副本，未覆盖其他窗口", { tone: "ok" });
            });
          }).catch(function (err) {
            showToast((err && err.message) || "另存副本失败，请先导出个人备份", { tone: "danger", persist: true });
          });
        }}
      ]
    );
  }

  function renderLegacyRecoveryView() {
    var leg = appState.probe && appState.probe.legacy;
    if (!leg) return '<div class="card"><div class="empty-state">无异常状态</div></div>';
    if (leg.status === "conflict") {
      var dkM = S.computeMetrics(S.normalizeRouteB(leg.diskRawObj), P.getBuiltinRouteB());
      var lsM = S.computeMetrics(S.normalizeRouteB(leg.localRawObj), P.getBuiltinRouteB());
      return (
        '<div class="plan-start">' +
          '<section class="card">' +
            '<h1 class="view-title" style="margin:0 0 8px;">发现两份不同的原版寒假存档</h1>' +
            '<p class="muted" style="margin:0 0 12px;">电脑磁盘文件与浏览器本地副本包含不同的学习记录。系统未做任何自动覆盖，请分别核对后选择以哪一份为基准（覆盖前会自动保存双方原文快照）。</p>' +
            '<div class="grid-2" style="gap:12px;margin-bottom:12px;">' +
              '<div class="settings-box">' +
                '<div class="settings-box-title">电脑磁盘存档（data/state.json）</div>' +
                '<div class="muted" style="font-size:12.5px;">记录 ' + (leg.diskRawObj.timeLogs || []).length + ' 条 · 计入 ' + dkM.committedLogged + ' h · 完成 ' + dkM.doneTasks + ' 项<br>更新时间：' + esc(formatShortTime(leg.diskRawObj.updatedAt)) + '</div>' +
                '<div class="field-row" style="margin-top:8px;">' +
                  '<button type="button" class="btn btn-primary btn-sm" data-legacy-pick="disk">以电脑存档为基准</button>' +
                  '<button type="button" class="btn btn-secondary btn-sm" data-legacy-dl="disk">下载原文</button>' +
                '</div>' +
              '</div>' +
              '<div class="settings-box">' +
                '<div class="settings-box-title">浏览器本地副本</div>' +
                '<div class="muted" style="font-size:12.5px;">记录 ' + (leg.localRawObj.timeLogs || []).length + ' 条 · 计入 ' + lsM.committedLogged + ' h · 完成 ' + lsM.doneTasks + ' 项<br>更新时间：' + esc(formatShortTime(leg.localRawObj.updatedAt)) + '</div>' +
                '<div class="field-row" style="margin-top:8px;">' +
                  '<button type="button" class="btn btn-primary btn-sm" data-legacy-pick="local">以浏览器副本为基准</button>' +
                  '<button type="button" class="btn btn-secondary btn-sm" data-legacy-dl="local">下载原文</button>' +
                '</div>' +
              '</div>' +
            '</div>' +
            '<button type="button" class="btn btn-ghost btn-sm" data-ov-action="start_new">先去新建或管理其他计划（不改原存档）</button>' +
          '</section>' +
        '</div>'
      );
    }
    return (
      '<div class="plan-start">' +
        '<section class="card">' +
          '<h1 class="view-title" style="margin:0 0 8px;">原版存档读取异常（已进入只读保护）</h1>' +
          '<p class="muted" style="margin:0 0 12px;">' + esc(leg.error || "旧存档 JSON 解析失败") + '。系统不会用空白进度替换原文件，你可以下载可读原文或先新建独立计划。</p>' +
          '<div class="field-row">' +
            '<button type="button" class="btn btn-primary btn-sm" data-legacy-retry="true">重新检测</button>' +
            (leg.diskRawText ? '<button type="button" class="btn btn-secondary btn-sm" data-legacy-dl="disk">下载电脑原文</button>' : '') +
            (leg.localRawText ? '<button type="button" class="btn btn-secondary btn-sm" data-legacy-dl="local">下载浏览器原文</button>' : '') +
            '<button type="button" class="btn btn-ghost btn-sm" data-ov-action="start_new">新建独立通用计划</button>' +
          '</div>' +
        '</section>' +
      '</div>'
    );
  }

  function renderLegacyOriginView() {
    var leg = appState.probe && appState.probe.legacy;
    var info = leg && leg.originInfo;
    if (!info) return '<div class="card"><div class="empty-state">无待确认项</div></div>';
    var isAmbiguous = info.status === "ambiguous";
    return (
      '<div class="plan-start">' +
        '<section class="card">' +
          '<h1 class="view-title" style="margin:0 0 8px;">请确认旧存档对应的计划定义</h1>' +
          '<p class="muted" style="margin:0 0 12px;">' + (isAmbiguous
            ? '检测到本机同时加载了内置寒假示范（route-b-140h）和旧自定义脚本（custom.js），且两者任务编号重合。为防误解析，请指定这份进度原本属于哪一套：'
            : '这份旧存档包含当前内置模板之外的任务/考试编号（未知项 ' + info.builtinScore.unknown + ' 项）。系统已保持原文只读，避免规范化丢数据。') + '</p>' +
          '<div class="field-row">' +
            (isAmbiguous
              ? '<button type="button" class="btn btn-primary btn-sm" data-legacy-origin="route-b-140h">属于内置寒假示范</button>' +
                '<button type="button" class="btn btn-secondary btn-sm" data-legacy-origin="custom">属于旧自定义计划（custom.js）</button>'
              : '<button type="button" class="btn btn-primary btn-sm" data-legacy-dl="effective">下载原始存档</button>' +
                '<button type="button" class="btn btn-secondary btn-sm" data-ov-action="start_new">新建独立通用计划</button>') +
          '</div>' +
        '</section>' +
      '</div>'
    );
  }

  /* =========================================================================
   * GENERIC PLANV1 VIEWS, ACCOUNTING, TIMER & ISOLATED SHARE MODULE (P0-P2)
   * ========================================================================= */

  function renderGenericSidebar(ctx, gm) {
    var plan = ctx.plan;
    var summaryTxt = "共 " + plan.days + " 天 · " + (gm.totals.targetMinutes !== null
      ? ("目标 " + P.formatMinutesZh(gm.totals.targetMinutes))
      : ("已记 " + P.formatMinutesZh(gm.totals.creditedMinutes)));
    syncNavigation(ctx, summaryTxt);

    // Countdown box: next uncompleted event >= effDate, else period/plan countdown
    var cEl = $("sidebar-countdown");
    if (cEl) {
      var row1Label = "", row1Val = "";
      if (gm.nextEvent) {
        var dEv = P.diffIsoDays(gm.date, gm.nextEvent.date);
        row1Label = (gm.nextEvent.type === "exam" ? "距 " : "节点 · ") + gm.nextEvent.title.slice(0, 10);
        row1Val = dEv === 0 ? "就是今天" : ("还有 " + dEv + " 天");
      } else if (gm.phaseStatus === "before") {
        row1Label = "距计划开始";
        row1Val = "还有 " + (1 - gm.dayNumber) + " 天";
      } else if (gm.phaseStatus === "after") {
        row1Label = "计划状态";
        row1Val = "已结束";
      } else {
        var leftD = P.diffIsoDays(gm.date, plan.end);
        row1Label = "距计划结束";
        row1Val = leftD === 0 ? "最后一天" : ("还剩 " + leftD + " 天");
      }
      var dayLabel = gm.inPlan
        ? ("第 " + gm.dayNumber + " 天，共 " + plan.days + " 天")
        : (gm.phaseStatus === "before" ? "尚未开始" : "计划已结束");
      var stageLabel = gm.period ? gm.period.name : (gm.phaseStatus === "before" ? "预览首段" : "已结束");
      cEl.innerHTML =
        '<div class="countdown-row"><span class="countdown-label">' + esc(row1Label) + '</span><span class="countdown-val accent">' + esc(row1Val) + '</span></div>' +
        '<div class="countdown-row"><span class="countdown-label">' + esc(dayLabel) + '</span><span class="countdown-val">' + esc(stageLabel) + '</span></div>';
    }

    // Sidebar focus pill
    var focusPill = $("sidebar-focus-pill");
    if (focusPill) {
      var tm = ctx.store.state.timer;
      var tObj = tm && tm.taskId ? plan.tasksById[tm.taskId] : null;
      var trObj = tm && tm.trackId ? plan.tracksById[tm.trackId] : plan.tracks[0];
      if (tm && (tm.running || tm.accumulatedSec > 0 || tm.taskId || ui.deskTimerFinished)) {
        focusPill.hidden = false;
        focusPill.className = "sidebar-focus-pill" + (tm.running ? " is-running" : (ui.deskTimerFinished ? " is-finished" : ""));
        var pillTask = tObj ? tObj.title : ((trObj ? trObj.name : "专注") + " · " + (tm.mode === "countdown" ? Math.round(tm.targetSeconds / 60) + " 分钟" : "自由计时"));
        var pillState = ui.deskTimerFinished ? "计时结束 · 去保存" : ((tm.running ? "计时中 " : "已暂停 ") + formatHms(getTimerCurrentSeconds(tm)));
        focusPill.innerHTML = '<span class="focus-dot" aria-hidden="true"></span><span class="focus-pill-title">' + esc(pillTask) + '</span><span id="sidebar-focus-time" class="focus-pill-time mono">' + esc(pillState) + '</span>';
      } else {
        focusPill.hidden = true;
      }
    }

    // Nav metas
    if ($("nav-meta-today")) $("nav-meta-today").textContent = gm.inPlan ? ("第 " + gm.dayNumber + " 天") : (gm.phaseStatus === "before" ? "未开始" : "已结束");
    if ($("nav-meta-schedule")) {
      $("nav-meta-schedule").textContent = gm.totals.targetMinutes !== null
        ? (P.formatMinutesCompact(gm.totals.creditedMinutes) + "/" + P.formatMinutesCompact(gm.totals.targetMinutes))
        : (gm.tasks.total > 0 ? (gm.tasks.done + "/" + gm.tasks.total + " 项") : P.formatMinutesCompact(gm.totals.creditedMinutes));
    }
    if ($("nav-meta-exams")) {
      $("nav-meta-exams").textContent = plan.events.length > 0
        ? (gm.events.done + "/" + gm.events.total)
        : (ctx.store.state.mistakes.length + " 错题");
    }
    if ($("nav-meta-feishu")) {
      $("nav-meta-feishu").textContent = ui.gShareChannel ? "已选通道" : "复制/发群";
    }

    // Sidebar tracks progress
    if ($("sidebar-tracks-title")) $("sidebar-tracks-title").textContent = gm.totals.targetMinutes !== null ? "学习目标" : "累计学习";
    if ($("sidebar-goal-summary")) {
      $("sidebar-goal-summary").textContent = gm.totals.targetMinutes !== null
        ? (P.formatMinutesCompact(gm.totals.creditedMinutes) + "/" + P.formatMinutesCompact(gm.totals.targetMinutes))
        : P.formatMinutesCompact(gm.totals.creditedMinutes);
    }
    if ($("sidebar-tracks")) {
      var html = "";
      plan.tracks.forEach(function (tr) {
        var bt = gm.byTrack[tr.id] || { creditedMinutes: 0 };
        var hasT = tr.targetMinutes !== null;
        var pct = hasT && tr.targetMinutes > 0 ? Math.min(100, Math.round((bt.creditedMinutes / tr.targetMinutes) * 100)) : (bt.creditedMinutes > 0 ? 100 : 0);
        var valTxt = hasT ? (P.formatMinutesCompact(bt.creditedMinutes) + "/" + P.formatMinutesCompact(tr.targetMinutes)) : P.formatMinutesCompact(bt.creditedMinutes);
        html +=
          '<div class="mini-track-row">' +
            '<div class="mini-track-head"><span class="mini-track-name">' + esc(tr.name) + '</span><span class="mini-track-val">' + esc(valTxt) + '</span></div>' +
            '<div class="progress-bar"><div class="progress-fill" style="width:' + pct + '%;background:' + tr.color + ';"></div></div>' +
          '</div>';
      });
      if (plan.bufferMinutes > 0) {
        var bPct = Math.min(100, Math.round((gm.totals.bufferMinutes / plan.bufferMinutes) * 100));
        html +=
          '<div class="mini-track-row">' +
            '<div class="mini-track-head"><span class="mini-track-name">备用时间</span><span class="mini-track-val">' + esc(P.formatMinutesCompact(gm.totals.bufferMinutes) + "/" + P.formatMinutesCompact(plan.bufferMinutes)) + '</span></div>' +
            '<div class="progress-bar"><div class="progress-fill" style="width:' + bPct + '%;background:#859691;"></div></div>' +
          '</div>';
      }
      $("sidebar-tracks").innerHTML = html;
    }

    var progBtn = $("phone-progress");
    if (progBtn) {
      progBtn.innerHTML = '<span>' + (gm.totals.targetMinutes !== null ? '学习目标 ' : '累计学习 ') + '<b>' +
        esc(gm.totals.targetMinutes !== null ? (P.formatMinutesCompact(gm.totals.creditedMinutes) + " / " + P.formatMinutesCompact(gm.totals.targetMinutes)) : P.formatMinutesZh(gm.totals.creditedMinutes)) +
        '</b></span><span>' + (gm.tasks.total > 0 ? ('任务 ' + gm.tasks.done + '/' + gm.tasks.total) : '看计划') + ' ›</span>';
    }
    renderStorageStatus();
  }

  function renderGenericTaskRow(t, ctx, gm) {
    var st = ctx.store.state.tasks[t.id];
    var done = !!(st && st.status === "done");
    var tr = ctx.plan.tracksById[t.trackId] || { name: "学习", color: "#68b0b8" };
    var tm = ctx.store.state.timer;
    var isFocusing = !!(tm && tm.running && tm.taskId === t.id);
    var isBound = !!(tm && tm.taskId === t.id);
    var overdue = !done && t.due && t.due < gm.date;
    return (
      '<div class="check-item' + (done ? ' is-done' : '') + (isFocusing ? ' is-focusing' : '') + '" data-task-id="' + esc(t.id) + '">' +
        '<input type="checkbox" data-g-task-toggle="' + esc(t.id) + '" aria-label="' + esc("标记完成：" + t.title) + '"' + (done ? ' checked' : '') + '>' +
        '<div class="check-body">' +
          '<div class="check-title">' +
            '<span class="badge" style="margin-right:6px;border-color:' + tr.color + ';color:' + tr.color + ';">' + esc(tr.name) + '</span>' +
            (t.required ? '<span class="badge badge-warn" style="margin-right:6px;">必做</span>' : '') +
            esc(t.title) +
          '</div>' +
          ((t.due || t.estimateMinutes)
            ? '<div class="check-desc">' +
                (t.due ? ('<span class="' + (overdue ? 'danger' : '') + '">' + (overdue ? '已过截止 ' : '截止 ') + esc(formatZhDate(t.due)) + '</span>') : '') +
                (t.due && t.estimateMinutes ? ' · ' : '') +
                (t.estimateMinutes ? ('预计 ' + esc(P.formatMinutesZh(t.estimateMinutes))) : '') +
              '</div>'
            : '') +
        '</div>' +
        '<div class="task-row-actions">' +
          '<button type="button" class="focus-task-btn' + (isFocusing ? ' is-running' : (isBound ? ' is-bound' : '')) + '" data-g-focus-task="' + esc(t.id) + '">' + (isFocusing ? '暂停' : '开始计时') + '</button>' +
        '</div>' +
      '</div>'
    );
  }

  function renderGenericTodayView(ctx, gm) {
    var plan = ctx.plan;
    var state = ctx.store.state;
    var todayStr = S.todayIso();
    var isToday = gm.date === todayStr;
    var isFuture = gm.date > todayStr;
    var canLogDate = gm.inPlan && !isFuture;
    var timer = state.timer;
    var timerSec = getTimerCurrentSeconds(timer);
    var elapsedSec = getTimerElapsedSeconds(timer);
    var elapsedMin = S.roundElapsedSecondsToMinutes(elapsedSec);
    var noteObj = state.dailyNotes[gm.date] || { win: "", blocker: "" };
    var dateShort = formatZhDate(gm.date);
    var dateCtx = isToday ? "今天" : dateShort;

    var topBanners = "";
    if (ctx.store.orphans && ctx.store.orphans.length > 0) {
      topBanners += '<div class="banner banner-warn"><div><strong>有 ' + ctx.store.orphans.length + ' 条历史记录待核对</strong>（引用的方向/任务/分类已不在当前计划定义中，原数据已保留）。建议先导出个人备份。</div></div>';
    }
    if (!gm.inPlan) {
      topBanners += '<div class="banner banner-info"><div><strong>' + (gm.phaseStatus === "before" ? '计划尚未开始（首日 ' + esc(plan.start) + '）' : '计划已结束（末日 ' + esc(plan.end) + '）') + '</strong>，当前为只读预览，不能开始计时或记时长。</div><div class="field-row"><button type="button" class="btn btn-primary btn-sm" data-g-set-date="' + esc(plan.start) + '">去第 1 天</button><button type="button" class="btn btn-secondary btn-sm" data-goto="schedule">查看计划</button></div></div>';
    } else if (isFuture) {
      topBanners += '<div class="banner banner-warn"><div><strong>所选日期在未来（' + esc(gm.date) + '）</strong>，暂不能提前记时长或计时。</div><button type="button" class="btn btn-secondary btn-sm" data-g-set-date="">回到今天</button></div>';
    } else if (gm.rest) {
      topBanners += '<div class="banner banner-ok"><div><strong>今天是「' + esc(gm.rest.label) + '」</strong>，没有必做催办；' + (gm.rest.countStudy ? '想学也可以记一笔，会计入学习时长。' : '想学也可以记一笔，会单列为自愿学习。') + '</div></div>';
    }

    var todayEvents = plan.eventsByDate[gm.date] || [];
    if (todayEvents.length > 0) {
      topBanners += '<div class="banner banner-info"><div><strong>当日安排：</strong>' + todayEvents.map(function (e) { return (e.type === "exam" ? "考试 " : "节点 ") + esc(e.title); }).join(" · ") + '</div><button type="button" class="btn btn-secondary btn-sm" data-goto="exams">去查看</button></div>';
    }

    var newbieHint = (state.timeLogs.length === 0 && gm.tasks.done === 0)
      ? '<div class="banner banner-info" style="padding:8px 12px;font-size:12.5px;"><div>做完就勾选。计时结束后点保存，才会计入学习时长。</div></div>'
      : '';

    // KPIs (no NaN, no 0/0, dynamic target vs cumulative)
    var kpiList = [];
    if (gm.totals.targetMinutes !== null) {
      kpiList.push(
        '<div class="kpi-tile"><div class="kpi-label">学习目标</div>' +
          '<div class="kpi-value accent">' + esc(P.formatMinutesCompact(gm.totals.creditedMinutes)) + ' <span style="font-size:12px;color:var(--ink-subtle);">/ ' + esc(P.formatMinutesCompact(gm.totals.targetMinutes)) + '</span></div>' +
          '<div class="kpi-foot">还差 ' + esc(P.formatMinutesZh(gm.totals.remainingMinutes)) + ' · ' + gm.totals.pct + '%</div></div>'
      );
    } else {
      kpiList.push(
        '<div class="kpi-tile"><div class="kpi-label">累计学习</div>' +
          '<div class="kpi-value accent">' + esc(P.formatMinutesZh(gm.totals.creditedMinutes)) + '</div>' +
          '<div class="kpi-foot">' + esc(dateCtx) + '计入 ' + esc(P.formatMinutesZh(gm.today.creditedMinutes)) + (gm.totals.voluntaryMinutes > 0 ? (' · 自愿 ' + esc(P.formatMinutesZh(gm.totals.voluntaryMinutes))) : '') + '</div></div>'
      );
    }
    if (gm.tasks.total > 0) {
      kpiList.push(
        '<div class="kpi-tile"><div class="kpi-label">任务进度</div>' +
          '<div class="kpi-value ok">' + gm.tasks.done + ' <span style="font-size:12px;color:var(--ink-subtle);">/ ' + gm.tasks.total + '</span></div>' +
          '<div class="kpi-foot">' + (gm.tasks.requiredTotal > 0 ? ('必做 ' + gm.tasks.requiredDone + '/' + gm.tasks.requiredTotal) : '全部为常规任务') + '</div></div>'
      );
    }
    if (plan.bufferMinutes > 0) {
      kpiList.push(
        '<div class="kpi-tile"><div class="kpi-label">备用时间</div>' +
          '<div class="kpi-value">' + esc(P.formatMinutesCompact(gm.totals.bufferRemaining)) + ' <span style="font-size:12px;color:var(--ink-subtle);">/ ' + esc(P.formatMinutesCompact(plan.bufferMinutes)) + '</span></div>' +
          '<div class="kpi-foot">' + (gm.totals.bufferOver > 0 ? ('已超出 ' + esc(P.formatMinutesZh(gm.totals.bufferOver)) + ' · 另算') : ('已用 ' + esc(P.formatMinutesZh(gm.totals.bufferMinutes)) + ' · 另算')) + '</div></div>'
      );
    }
    kpiList.push(
      '<div class="kpi-tile"><div class="kpi-label">连续记录</div>' +
        '<div class="kpi-value">' + gm.streak.current + ' <span style="font-size:12px;color:var(--ink-subtle);">天</span></div>' +
        '<div class="kpi-foot">最长连续 ' + gm.streak.best + ' 天 · 共 ' + gm.streak.activeDays + ' 天有记录</div></div>'
    );

    // Today's tasks + carryover
    var todayTasks = S.getTodayTasks(plan, state, gm.date);
    var carryover = S.getCarryoverTasks(plan, state, gm.date);
    var visibleTasks = (gm.rest && !ui.gShowAllTodayTasks) ? [] : (ui.gShowAllTodayTasks ? todayTasks : todayTasks.slice(0, 5));
    var firstTrack = plan.tracks[0];
    var quick25Track = (timer.taskId && plan.tasksById[timer.taskId])
      ? plan.tracksById[plan.tasksById[timer.taskId].trackId]
      : (todayTasks[0] ? plan.tracksById[todayTasks[0].trackId] : (plan.tracksById[timer.trackId] || firstTrack));
    var q25TrackId = quick25Track ? quick25Track.id : firstTrack.id;
    var q25TrackName = quick25Track ? quick25Track.name : "学习";
    var q25DateLbl = isToday ? "今天" : gm.date;
    var undoBox = (ui.gQuick25Undo && ui.gQuick25Undo.instanceId === ctx.id)
      ? '<span class="badge badge-success">' + esc(ui.gQuick25Undo.label) + ' <button type="button" class="btn btn-ghost btn-xs" id="btn-g-undo-q25" style="padding:0 4px;">撤销</button></span>'
      : '';

    var tasksCard =
      '<section class="card weekly-tasks">' +
        '<div class="card-header">' +
          '<h2 class="card-title">' + (gm.period ? esc(gm.period.name) + '待办' : '待办任务') + ' <span class="badge badge-mono">剩余 ' + todayTasks.length + ' 项</span></h2>' +
          '<div class="field-row">' +
            (todayTasks.length > 5 || (gm.rest && todayTasks.length > 0)
              ? '<button type="button" id="btn-g-toggle-tasks" class="btn btn-ghost btn-sm">' + (ui.gShowAllTodayTasks ? '收起' : ('展开全部 ' + todayTasks.length + ' 项')) + '</button>'
              : '') +
            '<button type="button" id="btn-g-open-add-task" class="btn btn-secondary btn-sm">＋ 加任务</button>' +
          '</div>' +
        '</div>' +
        (ui.gAddTaskOpen ? (
          '<div class="settings-box" style="margin-bottom:10px;">' +
            '<div class="field-row">' +
              '<input id="g-add-task-title" class="input input-sm" style="flex:1;min-width:160px;" type="text" maxlength="160" placeholder="写下新任务名称…">' +
              '<select id="g-add-task-track" class="select select-sm">' + plan.tracks.map(function (tr) { return '<option value="' + esc(tr.id) + '">' + esc(tr.name) + '</option>'; }).join("") + '</select>' +
              '<input id="g-add-task-due" class="input input-sm mono" type="date" min="' + esc(plan.start) + '" max="' + esc(plan.end) + '" title="可选截止日">' +
              '<label class="badge" style="cursor:pointer;"><input id="g-add-task-req" type="checkbox"> 必做</label>' +
              '<button id="btn-g-save-new-task" class="btn btn-primary btn-sm" type="button">添加</button>' +
            '</div>' +
          '</div>'
        ) : '') +
        (visibleTasks.length > 0
          ? '<div class="check-list">' + visibleTasks.map(function (t) { return renderGenericTaskRow(t, ctx, gm); }).join("") + '</div>'
          : (gm.rest
              ? '<div class="empty-state">今天休息，想学也可以记一笔。</div>'
              : (gm.tasks.total === 0
                  ? '<div class="empty-state">还没有任务，可以直接按方向计时或记时长，也可以点上方「＋ 加任务」。</div>'
                  : '<div class="empty-state">当前阶段待办已全部完成！</div>'))) +
        (carryover.length > 0
          ? '<details class="details-box" data-fold="g-carryover" style="margin-top:10px;margin-bottom:0;"><summary><span>之前未完成（' + carryover.length + ' 项）</span><span class="card-sub">不重复计入总数</span></summary><div class="check-list" style="margin-top:8px;">' + carryover.map(function (t) { return renderGenericTaskRow(t, ctx, gm); }).join("") + '</div></details>'
          : '') +
      '</section>';

    // Quick log + 25m one-tap
    var quickCard =
      '<section class="card quick-card">' +
        '<div class="card-header"><h2 class="card-title">记学习时长</h2><span class="card-sub">' + esc(dateShort) + ' · 支持分钟或小时（如 45、1.5h）</span></div>' +
        '<div class="field-row quick-fields">' +
          '<select id="g-quick-track" aria-label="学习方向" class="select select-sm">' +
            plan.tracks.map(function (tr) { return '<option value="' + esc(tr.id) + '">' + esc(tr.name) + '</option>'; }).join("") +
            (plan.bufferMinutes > 0 ? '<option value="__buffer__">备用时间（另算）</option>' : '') +
          '</select>' +
          '<input id="g-quick-dur" class="input input-sm mono" style="width:110px;" type="text" value="30分钟" aria-label="时长" placeholder="如 45 或 1.5h">' +
          '<input id="g-quick-note" class="input input-sm" type="text" maxlength="500" aria-label="学习备注" placeholder="备注，可不填">' +
          '<button id="btn-g-quick-log" class="btn btn-primary btn-sm" type="button"' + (!canLogDate ? ' disabled' : '') + '>保存记录</button>' +
        '</div>' +
        '<div class="generic-quick25-bar">' +
          '<button id="btn-g-quick25" class="btn btn-secondary btn-sm" type="button" data-q25-track="' + esc(q25TrackId) + '"' + (!canLogDate ? ' disabled' : '') + '>记 25 分钟（' + esc(q25DateLbl + " · " + q25TrackName) + '）</button>' +
          undoBox +
          '<span id="quick-feedback" class="action-result" role="status"></span>' +
        '</div>' +
      '</section>';

    // Timer card (free + first 2 presets visible, extra presets folded)
    var primaryPresets = plan.timerMinutes.slice(0, 2);
    var extraPresets = plan.timerMinutes.slice(2);
    var boundTask = timer.taskId ? plan.tasksById[timer.taskId] : null;
    var timerCard =
      '<section class="card timer-card">' +
        '<div class="card-header"><h2 class="card-title">专注计时</h2><span id="timer-feedback" class="action-result" role="status"></span></div>' +
        (boundTask ? '<div class="timer-focus-tag"><span class="focus-dot' + (timer.running ? ' is-running' : '') + '"></span><span class="timer-focus-name">' + (timer.running ? '正在做：' : '关联任务：') + esc(boundTask.title) + '</span><button id="btn-g-timer-clear-task" class="btn btn-ghost btn-xs" type="button">取消关联</button></div>' : '') +
        '<div class="timer-preset-bar">' +
          '<div class="preset-row">' +
            '<button type="button" class="preset-pill' + (timer.mode === "stopwatch" ? ' active' : '') + '" data-g-preset="free">自由计时</button>' +
            primaryPresets.map(function (min) {
              var on = timer.mode === "countdown" && timer.targetSeconds === min * 60;
              return '<button type="button" class="preset-pill' + (on ? ' active' : '') + '" data-g-preset="' + min + '">' + min + ' 分钟</button>';
            }).join("") +
          '</div>' +
          (extraPresets.length > 0
            ? '<details class="details-box desk-exam-presets" data-fold="g-extra-presets"><summary><span>更多预设</span></summary><div class="preset-row">' +
                extraPresets.map(function (min) {
                  var on = timer.mode === "countdown" && timer.targetSeconds === min * 60;
                  return '<button type="button" class="preset-pill' + (on ? ' active' : '') + '" data-g-preset="' + min + '">' + min + ' 分钟</button>';
                }).join("") + '</div></details>'
            : '') +
        '</div>' +
        '<div id="live-timer-readout" class="timer-display' + (timer.running ? ' running' : '') + '">' + formatHms(timerSec) + '</div>' +
        '<div class="field-row timer-actions">' +
          '<select id="g-timer-track" aria-label="计时方向" class="select select-sm"' + (timer.running ? ' disabled' : '') + '>' +
            plan.tracks.map(function (tr) { return '<option value="' + esc(tr.id) + '"' + (timer.trackId === tr.id ? ' selected' : '') + '>' + esc(tr.name) + '</option>'; }).join("") +
          '</select>' +
          '<button id="btn-g-timer-toggle" class="btn ' + (timer.running || elapsedSec < 60 ? 'btn-primary' : 'btn-secondary') + ' btn-sm" type="button"' + (!gm.inPlan ? ' disabled' : '') + '>' + (timer.running ? '暂停' : (elapsedSec > 0 ? '继续计时' : '开始计时')) + '</button>' +
          '<button id="btn-timer-commit" class="btn ' + (!timer.running && elapsedSec >= 60 ? 'btn-primary' : 'btn-secondary') + ' btn-sm" type="button">' + esc(genericTimerCommitLabel(elapsedSec)) + '</button>' +
          '<button id="btn-g-timer-reset" class="btn btn-ghost btn-sm" type="button">清空计时</button>' +
        '</div>' +
      '</section>';

    // Recent logs & daily notes
    var recentLogs = state.timeLogs.slice().sort(function (a, b) {
      if ((b.date || "") !== (a.date || "")) return (b.date || "").localeCompare(a.date || "");
      return (b.createdAt || "").localeCompare(a.createdAt || "");
    }).slice(0, 10);

    var logsHtml = recentLogs.length === 0
      ? '<div class="empty-state">还没有学习记录，开始第一次计时或点击「记 25 分钟」吧。</div>'
      : '<div class="check-list">' + recentLogs.map(function (l) {
          var cls = S.classifyGenericLog(l, plan);
          var tr = l.kind === "buffer" ? { name: "备用", color: "#859691" } : (plan.tracksById[l.trackId] || { name: "待核对", color: "var(--danger)" });
          var bCls = cls.category === "review" ? "badge-danger" : (cls.category === "voluntary" ? "badge-primary" : "");
          return (
            '<div class="log-row">' +
              '<div class="log-left">' +
                '<span class="badge badge-mono">' + esc(formatLogDateBadge(l.date)) + '</span>' +
                '<span class="badge ' + bCls + '" style="' + (bCls ? '' : ('border-color:' + tr.color + ';color:' + tr.color + ';')) + '">' + esc(tr.name) + '</span>' +
                '<span class="log-note">' + esc(l.note || cls.reason) + '</span>' +
              '</div>' +
              '<span class="log-hours">+' + esc(P.formatMinutesCompact(l.minutes)) + '</span>' +
              '<button class="btn btn-ghost btn-sm" data-g-del-log="' + esc(l.id) + '" type="button">删除</button>' +
            '</div>'
          );
        }).join("") + '</div>';

    var notesCard =
      '<section class="card">' +
        '<div class="card-header"><h2 class="card-title">学习小结（' + esc(dateShort) + '）</h2><button id="btn-g-finish-day" class="btn btn-ghost btn-sm" type="button">整理小结 →</button></div>' +
        '<div class="field-group" style="margin-bottom:8px;"><label class="field-label" for="g-note-win">' + esc(dateCtx) + '完成了什么？</label><textarea id="g-note-win" class="textarea" data-g-daily="win" maxlength="1000" placeholder="写下今天的收获或完成的章节">' + esc(noteObj.win) + '</textarea></div>' +
        '<div class="field-group"><label class="field-label" for="g-note-blocker">卡点或下一步计划</label><textarea id="g-note-blocker" class="textarea" data-g-daily="blocker" maxlength="1000" placeholder="记录明天接着做的事">' + esc(noteObj.blocker) + '</textarea></div>' +
        '<div class="muted" style="font-size:12px;margin-top:6px;">个人小结仅留在本地，不会自动填入群消息。</div>' +
      '</section>';

    return (
      '<div class="view-header">' +
        '<div class="desk-title-copy">' +
          '<div class="eyebrow">' + esc(dateShort + (gm.inPlan ? (" · 第 " + gm.dayNumber + " 天") : "") + (gm.streak.current > 0 ? (" · 连续 " + gm.streak.current + " 天") : "")) + '</div>' +
          '<h1 class="view-title">' + esc(plan.title) + '</h1>' +
          '<p class="view-sub">' + esc(plan.start + " 至 " + plan.end) + ' · ' + esc(dateCtx) + '已记 ' + esc(P.formatMinutesZh(gm.today.totalMinutes)) + '</p>' +
        '</div>' +
        '<div class="header-controls date-controls">' +
          '<label class="field-label" for="g-eff-date">日期</label>' +
          '<input id="g-eff-date" class="input input-sm mono" type="date" value="' + esc(gm.date) + '">' +
          (state.selectedDate ? '<button id="btn-g-reset-date" class="btn btn-secondary btn-sm" type="button">回到今天</button>' : '') +
          '<button id="btn-g-finish-day-top" class="btn btn-secondary btn-sm" type="button">今日小结</button>' +
        '</div>' +
      '</div>' +
      topBanners + newbieHint +
      '<div class="grid-4 desk-stats">' + kpiList.join("") + '</div>' +
      '<div class="desk-today-main">' + quickCard + timerCard + tasksCard + '</div>' +
      '<div class="desk-today-low">' +
        '<div class="desk-today-low-col">' + notesCard + '</div>' +
        '<div class="desk-today-low-col"><section class="card"><div class="card-header"><h2 class="card-title">最近学习记录</h2><span class="card-sub">共 ' + state.timeLogs.length + ' 条</span></div>' + logsHtml + '</section></div>' +
      '</div>'
    );
  }

  function renderGenericCalendarHtml(ctx, gm) {
    var plan = ctx.plan;
    var totalPages = Math.max(1, Math.ceil(plan.days / 42));
    var defaultPage = gm.inPlan ? Math.floor((gm.dayNumber - 1) / 42) : (gm.phaseStatus === "after" ? totalPages - 1 : 0);
    var page = (typeof ui.gCalendarPage === "number" && ui.gCalendarPage >= 0 && ui.gCalendarPage < totalPages) ? ui.gCalendarPage : defaultPage;
    var startOffset = page * 42;
    var endOffset = Math.min(plan.days - 1, startOffset + 41);

    var cells = [];
    for (var i = startOffset; i <= endOffset; i++) {
      var ord = plan.startOrd + i;
      var iso = P.ordinalToDate(ord);
      var b = gm.byDate[iso] || { studyMinutes: 0, voluntaryMinutes: 0, bufferMinutes: 0, totalMinutes: 0, tracks: {} };
      var restIv = plan.restIndex.findAtOrd(ord);
      var evs = plan.eventsByDate[iso] || [];
      var domTrack = "", domMin = -1;
      Object.keys(b.tracks).forEach(function (tid) { if (b.tracks[tid] > domMin) { domMin = b.tracks[tid]; domTrack = tid; } });
      var color = domTrack && plan.tracksById[domTrack] ? plan.tracksById[domTrack].color : "";
      var lvl = b.totalMinutes <= 0 ? 0 : (b.totalMinutes < 45 ? 1 : (b.totalMinutes < 120 ? 2 : (b.totalMinutes < 240 ? 3 : 4)));
      var cls = "hm-cell hm-l" + lvl +
        (iso === gm.date ? " is-selected" : "") +
        (restIv ? " is-rest" : "") +
        (evs.length > 0 ? " is-mock" : "") +
        (b.voluntaryMinutes > 0 && b.studyMinutes === 0 ? " is-voluntary" : "") +
        (b.bufferMinutes > 0 && b.studyMinutes === 0 && b.voluntaryMinutes === 0 ? " is-buffer" : "");
      var tipParts = ["第 " + (i + 1) + " 天 · " + iso];
      if (restIv) tipParts.push(restIv.label + (restIv.countStudy ? "（学习计入目标）" : "（自愿另算）"));
      evs.forEach(function (e) { tipParts.push((e.type === "exam" ? "考试：" : "节点：") + e.title); });
      if (b.studyMinutes > 0) tipParts.push("学习 " + P.formatMinutesZh(b.studyMinutes));
      if (b.voluntaryMinutes > 0) tipParts.push("自愿 " + P.formatMinutesZh(b.voluntaryMinutes));
      if (b.bufferMinutes > 0) tipParts.push("备用 " + P.formatMinutesZh(b.bufferMinutes));
      if (b.totalMinutes === 0) tipParts.push("0 分钟");
      cells.push(
        '<button type="button" class="' + cls + '"' + (lvl > 0 && color ? (' style="--hm-color:' + color + ';"') : '') +
          ' data-g-cal-date="' + esc(iso) + '" title="' + esc(tipParts.join(" · ")) + '">' +
          '<span class="hm-day">' + esc(iso.slice(5)) + '</span>' +
          '<span class="hm-val">' + (b.totalMinutes > 0 ? esc(P.formatMinutesCompact(b.totalMinutes)) : (restIv ? '休' : '·')) + '</span>' +
        '</button>'
      );
    }

    return (
      '<section class="card heatmap-card">' +
        '<div class="card-header">' +
          '<h2 class="card-title">每日记录 <span class="badge badge-mono">' + esc(P.ordinalToDate(plan.startOrd + startOffset) + " – " + P.ordinalToDate(plan.startOrd + endOffset)) + '</span></h2>' +
          '<div class="field-row">' +
            '<span class="badge badge-mono">连续 ' + gm.streak.current + ' 天 · 最长 ' + gm.streak.best + ' 天</span>' +
            (totalPages > 1
              ? '<button type="button" class="btn btn-ghost btn-xs" data-g-cal-page="' + (page - 1) + '"' + (page <= 0 ? ' disabled' : '') + '>上一页</button>' +
                '<span class="mono" style="font-size:12px;">' + (page + 1) + '/' + totalPages + '</span>' +
                '<button type="button" class="btn btn-ghost btn-xs" data-g-cal-page="' + (page + 1) + '"' + (page >= totalPages - 1 ? ' disabled' : '') + '>下一页</button>'
              : '') +
          '</div>' +
        '</div>' +
        '<div class="g-cal-grid">' + cells.join("") + '</div>' +
        '<div class="heatmap-legend">' +
          plan.tracks.map(function (tr) { return '<span class="hm-legend-item"><span class="hm-swatch" style="background:' + tr.color + ';"></span>' + esc(tr.name) + '</span>'; }).join("") +
          '<span class="hm-legend-sep">· 蓝框为不计入目标的自愿学习，灰框为纯备用时间，◆ 为考试/节点，点日期去打卡</span>' +
        '</div>' +
      '</section>'
    );
  }

  function renderGenericScheduleView(ctx, gm) {
    var plan = ctx.plan;
    var state = ctx.store.state;
    var filter = ui.scheduleFilter || "all";

    var filterHtml =
      '<div class="filter-tabs">' +
        '<button type="button" class="tab-btn' + (filter === "all" ? ' active' : '') + '" data-g-sched-filter="all">全部方向</button>' +
        plan.tracks.map(function (tr) {
          var bt = gm.byTrack[tr.id] || { creditedMinutes: 0 };
          var lbl = tr.name + (tr.targetMinutes !== null ? (" (" + P.formatMinutesCompact(tr.targetMinutes) + ")") : (" (" + P.formatMinutesCompact(bt.creditedMinutes) + ")"));
          return '<button type="button" class="tab-btn' + (filter === tr.id ? ' active' : '') + '" data-g-sched-filter="' + esc(tr.id) + '">' + esc(lbl) + '</button>';
        }).join("") +
      '</div>';

    // Current period + anytime tasks + other periods (capped to 24 visible periods with expand for very long multi-year plans)
    var curPid = gm.period ? gm.period.id : (gm.displayPeriod ? gm.displayPeriod.id : null);
    var maxPeriodsShow = ui.folds["g-all-periods"] ? plan.periodCount : Math.min(plan.periodCount, 24);
    var periodCards = [];

    function buildPeriodHtml(p, isCurrent) {
      var pTasks = (plan.tasksByPeriod[p.id] || []).filter(function (t) { return filter === "all" || t.trackId === filter; });
      if (filter !== "all" && pTasks.length === 0) return "";
      var pb = gm.byPeriod[p.id] || { creditedMinutes: 0, voluntaryMinutes: 0, bufferMinutes: 0 };
      var tc = gm.tasks.byPeriod[p.id] || { total: 0, done: 0 };
      var meta = p.targetMinutes !== null
        ? (P.formatMinutesCompact(pb.creditedMinutes) + "/" + P.formatMinutesCompact(p.targetMinutes))
        : (P.formatMinutesCompact(pb.creditedMinutes) + (tc.total > 0 ? (" · " + tc.done + "/" + tc.total + " 项") : ""));
      var inner = pTasks.length > 0
        ? '<div class="check-list">' + pTasks.map(function (t) { return renderGenericTaskRow(t, ctx, gm); }).join("") + '</div>'
        : '<div class="muted" style="font-size:12.5px;">本阶段暂无指定任务</div>';
      if (isCurrent) {
        return '<article class="week-card is-current"><div class="week-head"><div class="week-title-group"><span class="badge badge-mono">' + esc(p.start + " – " + p.end) + '</span><span class="week-code">' + esc(p.name) + '</span><span class="badge badge-primary">当前阶段</span></div><span class="badge badge-mono">' + esc(meta) + '</span></div><div class="week-body">' + inner + '</div></article>';
      }
      return '<details class="week-card desk-week-fold" data-fold="gp-' + esc(p.id) + '"><summary class="week-head"><div class="week-title-group"><span class="badge badge-mono">' + esc(p.start + " – " + p.end) + '</span><span class="week-code">' + esc(p.name) + '</span></div><span class="badge badge-mono">' + esc(meta) + '</span></summary><div class="week-body">' + inner + '</div></details>';
    }

    var featuredHtml = "";
    if (curPid) {
      var cpObj = plan.getPeriodById(curPid);
      if (cpObj) featuredHtml = buildPeriodHtml(cpObj, true);
    }
    for (var pi = 1; pi <= maxPeriodsShow; pi++) {
      var pObj = plan.getPeriodByIndex(pi);
      if (!pObj || pObj.id === curPid) continue;
      var h = buildPeriodHtml(pObj, false);
      if (h) periodCards.push(h);
    }

    var filteredAnytime = plan.anytimeTasks.filter(function (t) { return filter === "all" || t.trackId === filter; });
    var anytimeHtml = filteredAnytime.length > 0
      ? '<section class="card"><div class="card-header"><h2 class="card-title">随时可做（全程待办）</h2><span class="badge badge-mono">' + filteredAnytime.length + ' 项</span></div><div class="check-list">' + filteredAnytime.map(function (t) { return renderGenericTaskRow(t, ctx, gm); }).join("") + '</div></section>'
      : '';

    var moduleEnableBtns = '';
    if (!plan.capabilities.hasEventsView) {
      moduleEnableBtns =
        '<div class="field-row" style="margin-top:8px;">' +
          '<button type="button" class="btn btn-secondary btn-sm" data-g-edit-plan="events">＋ 添加考试或节点</button>' +
          '<button type="button" class="btn btn-secondary btn-sm" data-g-edit-plan="notebook">＋ 开启错题本</button>' +
        '</div>';
    }

    return (
      '<div class="view-header">' +
        '<div class="desk-title-copy">' +
          '<h1 class="view-title">' + esc(plan.title) + ' · 计划总览</h1>' +
          '<p class="view-sub">' + esc(plan.start + " 至 " + plan.end + "（共 " + plan.days + " 天，" + plan.periodCount + " 个阶段）") + '</p>' +
        '</div>' +
        '<div class="header-controls">' +
          '<button type="button" class="btn btn-primary btn-sm" data-g-edit-plan="all">编辑安排</button>' +
          '<button type="button" class="btn btn-secondary btn-sm" id="btn-g-export-tpl">导出纯模板</button>' +
        '</div>' +
      '</div>' +
      filterHtml +
      renderGenericCalendarHtml(ctx, gm) +
      featuredHtml +
      anytimeHtml +
      '<div class="desk-sched-others">' +
        (periodCards.length ? periodCards.join("") : (!featuredHtml && !anytimeHtml ? '<div class="empty-state">当前筛选下没有任务 · <button type="button" class="btn btn-ghost btn-sm" data-g-sched-filter="all">清除筛选</button></div>' : '')) +
        (plan.periodCount > maxPeriodsShow ? '<button type="button" class="btn btn-secondary btn-sm" id="btn-g-show-all-periods">展开其余 ' + (plan.periodCount - maxPeriodsShow) + ' 个阶段</button>' : '') +
      '</div>' +
      moduleEnableBtns
    );
  }

  function renderGenericEventsView(ctx, gm) {
    var plan = ctx.plan;
    var state = ctx.store.state;
    var tabs = [];
    if (plan.exams.length > 0) tabs.push({ id: "exams", label: "考试（" + gm.events.examsDone + "/" + gm.events.examsTotal + "）" });
    if (plan.milestones.length > 0) tabs.push({ id: "milestones", label: "节点（" + gm.events.milestonesDone + "/" + gm.events.milestonesTotal + "）" });
    if (plan.notebook.enabled) tabs.push({ id: "notebook", label: "错题本（" + state.mistakes.length + " 条）" });

    var activeTab = tabs.some(function (t) { return t.id === ui.gEventsTab; }) ? ui.gEventsTab : (tabs[0] ? tabs[0].id : "");
    var tabBar = tabs.length > 1
      ? '<div class="filter-tabs">' + tabs.map(function (t) { return '<button type="button" class="tab-btn' + (activeTab === t.id ? ' active' : '') + '" data-g-ev-tab="' + t.id + '">' + esc(t.label) + '</button>'; }).join("") + '</div>'
      : '';

    var bodyHtml = "";
    if (activeTab === "exams") {
      var defaultExp = ui.gExpandedEventId || (plan.exams.find(function (e) { return !(state.events[e.id] && state.events[e.id].completed); }) || plan.exams[0]).id;
      bodyHtml = '<div class="exam-list">' + plan.exams.map(function (ex) {
        var rec = state.events[ex.id] || { completed: false, actualDate: null, elapsedMinutes: null, score: null, note: "" };
        var isExp = defaultExp === ex.id;
        var tr = ex.trackId && plan.tracksById[ex.trackId] ? plan.tracksById[ex.trackId] : null;
        return (
          '<div class="exam-card' + (isExp ? ' is-expanded' : '') + '">' +
            '<div class="card-header exam-head">' +
              '<div class="exam-title">' +
                '<input type="checkbox" data-g-ev-done="' + esc(ex.id) + '" aria-label="' + esc("标为已完成：" + ex.title) + '"' + (rec.completed ? ' checked' : '') + '>' +
                '<strong>' + esc(ex.title) + '</strong>' +
                '<span class="badge badge-mono">' + esc(ex.date) + '</span>' +
                (tr ? '<span class="badge" style="border-color:' + tr.color + ';color:' + tr.color + ';">' + esc(tr.name) + '</span>' : '') +
              '</div>' +
              '<div class="field-row">' +
                (ex.maxScore !== null && rec.score !== null ? '<span class="badge badge-success badge-mono">' + rec.score + '/' + ex.maxScore + '</span>' : '') +
                (ex.limitMinutes !== null ? '<button type="button" class="btn btn-secondary btn-xs" data-g-exam-timer="' + esc(ex.id) + '">限时 ' + ex.limitMinutes + ' 分钟计时</button>' : '') +
                '<button type="button" class="btn btn-ghost btn-sm" data-g-ev-expand="' + esc(ex.id) + '">' + (isExp ? '收起' : '记录与复盘') + '</button>' +
              '</div>' +
            '</div>' +
            (isExp ? (
              '<div class="exam-editor">' +
                '<div class="exam-inputs">' +
                  '<label class="field-group"><span class="field-label">实际日期</span><input type="date" max="' + esc(S.todayIso()) + '" class="input input-sm mono" data-g-ev-field="' + esc(ex.id) + ':actualDate" value="' + esc(rec.actualDate || "") + '"></label>' +
                  '<label class="field-group"><span class="field-label">实际用时（分钟）</span><input type="number" min="1" max="1440" class="input input-sm mono" data-g-ev-field="' + esc(ex.id) + ':elapsedMinutes" value="' + esc(rec.elapsedMinutes === null ? "" : rec.elapsedMinutes) + '" placeholder="' + (ex.limitMinutes ? ("限时 " + ex.limitMinutes) : "选填") + '"></label>' +
                  (ex.maxScore !== null
                    ? '<label class="field-group"><span class="field-label">得分（满分 ' + ex.maxScore + '）</span><input type="number" step="0.01" min="0" max="' + ex.maxScore + '" class="input input-sm mono" data-g-ev-field="' + esc(ex.id) + ':score" value="' + esc(rec.score === null ? "" : rec.score) + '" placeholder="0–' + ex.maxScore + '"></label>'
                    : '') +
                '</div>' +
                '<div class="field-group"><label class="field-label">复盘笔记</label><textarea class="textarea" maxlength="2000" data-g-ev-field="' + esc(ex.id) + ':note" placeholder="记录薄弱点和改进方法">' + esc(rec.note || "") + '</textarea></div>' +
              '</div>'
            ) : '') +
          '</div>'
        );
      }).join("") + '</div>';
    } else if (activeTab === "milestones") {
      bodyHtml = '<section class="card"><div class="check-list">' + plan.milestones.map(function (ms) {
        var rec = state.events[ms.id] || { completed: false, note: "" };
        return (
          '<div class="check-item v2-item' + (rec.completed ? ' is-done' : '') + '">' +
            '<label class="v2-item-label">' +
              '<input type="checkbox" data-g-ev-done="' + esc(ms.id) + '"' + (rec.completed ? ' checked' : '') + '>' +
              '<div class="check-body"><div class="check-title">' + esc(ms.title) + ' <span class="badge badge-mono">' + esc(ms.date) + '</span></div></div>' +
            '</label>' +
            '<textarea class="textarea" style="min-height:54px;" maxlength="2000" data-g-ev-field="' + esc(ms.id) + ':note" placeholder="节点备注（选填）">' + esc(rec.note || "") + '</textarea>' +
          '</div>'
        );
      }).join("") + '</div></section>';
    } else if (activeTab === "notebook") {
      var topics = plan.notebook.topics || [];
      var filtered = state.mistakes.filter(function (mk) {
        var tOk = ui.gMistakeFilter === "all" || (ui.gMistakeFilter === "__none__" ? !mk.topicId : mk.topicId === ui.gMistakeFilter);
        var uOk = !ui.gMistakeOnlyUnmastered || !mk.mastered;
        return tOk && uOk;
      });
      bodyHtml =
        '<section class="card mistakes">' +
          '<div class="card-header"><h2 class="card-title">错题本 <span class="badge badge-mono">' + state.mistakes.length + ' 条</span></h2><span id="mistake-feedback" class="action-result" role="status"></span></div>' +
          '<div class="field-row mistake-fields" style="margin-bottom:8px;">' +
            (topics.length > 0
              ? '<select id="g-mk-topic" class="select select-sm"><option value="">未归类</option>' + topics.map(function (tp) { return '<option value="' + esc(tp.id) + '">' + esc(tp.name) + '</option>'; }).join("") + '</select>'
              : '') +
            '<input id="g-mk-title" class="input input-sm" type="text" maxlength="160" placeholder="错题或知识点">' +
            '<input id="g-mk-reason" class="input input-sm" type="text" maxlength="2000" placeholder="错因与下次注意">' +
            '<button id="btn-g-add-mistake" class="btn btn-primary btn-sm" type="button">保存错题</button>' +
          '</div>' +
          '<div class="filter-tabs" style="margin-bottom:10px;">' +
            '<button type="button" class="tab-btn' + (ui.gMistakeFilter === "all" ? ' active' : '') + '" data-g-mk-filter="all">全部</button>' +
            topics.map(function (tp) { return '<button type="button" class="tab-btn' + (ui.gMistakeFilter === tp.id ? ' active' : '') + '" data-g-mk-filter="' + esc(tp.id) + '">' + esc(tp.name) + '</button>'; }).join("") +
            '<button type="button" class="btn ' + (ui.gMistakeOnlyUnmastered ? 'btn-primary' : 'btn-secondary') + ' btn-sm" id="btn-g-mk-unmastered">' + (ui.gMistakeOnlyUnmastered ? '只看未掌握 ✓' : '待复习') + '</button>' +
          '</div>' +
          (filtered.length === 0
            ? '<div class="empty-state">暂无符合条件的错题</div>'
            : '<div class="check-list">' + filtered.map(function (mk) {
                var tp = mk.topicId ? plan.notebook.topicsById[mk.topicId] : null;
                return (
                  '<div class="check-item' + (mk.mastered ? ' is-done' : '') + '" data-mistake-id="' + esc(mk.id) + '">' +
                    '<input type="checkbox" data-g-mk-toggle="' + esc(mk.id) + '"' + (mk.mastered ? ' checked' : '') + '>' +
                    '<div class="check-body">' +
                      '<div class="check-title">' + (tp ? ('<span class="badge" style="margin-right:6px;">' + esc(tp.name) + '</span>') : '') + esc(mk.title) + '</div>' +
                      (mk.reason ? '<div class="check-desc">' + esc(mk.reason) + '</div>' : '') +
                    '</div>' +
                    '<button type="button" class="btn btn-ghost btn-sm" data-g-mk-del="' + esc(mk.id) + '">移除</button>' +
                  '</div>'
                );
              }).join("") + '</div>') +
        '</section>';
    }

    return (
      '<div class="view-header">' +
        '<div class="desk-title-copy"><h1 class="view-title">' + esc(plan.eventsTabLabel) + '</h1><p class="view-sub">独立于学习时长统计，完成后可随时复盘。</p></div>' +
        '<div class="header-controls"><button type="button" class="btn btn-secondary btn-sm" data-g-edit-plan="events">编辑考试/错题分类</button></div>' +
      '</div>' +
      tabBar + bodyHtml
    );
  }

  /* ---------- Isolated 6-Field Progress Share View (Generic + Built-in Demo Copies) ---------- */

  function buildSharedSummary(ctx, metrics) {
    var isGen = ctx.plan.mode === "generic";
    var date = isGen ? metrics.date : metrics.effDate;
    var creditedHours = isGen
      ? Math.round((metrics.today.creditedMinutes / 60) * 100) / 100
      : metrics.todayBreakdown.committed;

    // Infer top 2 tracks by credited duration on that date (tie-break by track config order)
    var defaultTrack = "综合练习";
    if (isGen) {
      var dayTracks = metrics.today.tracks || {};
      var ranked = ctx.plan.tracks.filter(function (tr) { return (dayTracks[tr.id] || 0) > 0; }).sort(function (a, b) {
        var diff = (dayTracks[b.id] || 0) - (dayTracks[a.id] || 0);
        return diff !== 0 ? diff : a.order - b.order;
      });
      if (ranked.length > 0) defaultTrack = ranked.slice(0, 2).map(function (t) { return t.name; }).join(" + ").slice(0, 48);
    } else {
      var bt = buildTeamDailySummary(ctx.store.state, metrics);
      defaultTrack = (bt.mainTrack || "综合练习").slice(0, 48);
    }

    if (ui.gShareDate !== date) {
      ui.gShareDate = date;
      ui.gShareMember = (ctx.store.state.teamProfile && ctx.store.state.teamProfile.memberName) || "";
      ui.gShareTrack = defaultTrack;
      // Spec 3.6: summary & blocker default EMPTY; user explicitly clicks "带入今天的小结"
      ui.gShareSummary = "";
      ui.gShareBlocker = "";
      ui.gShareEdited = { track: false, summary: false, blocker: false };
      ui.gShareAttachGrowth = false;
      ui.gShareDrySnapshot = null;
    }

    return {
      memberName: (ui.gShareMember || "").trim().slice(0, 32),
      date: date,
      mainTrack: (ui.gShareEdited.track ? ui.gShareTrack : defaultTrack).trim().slice(0, 48) || "综合练习",
      effectiveHours: creditedHours,
      completedSummary: (ui.gShareSummary || "").trim().slice(0, 360),
      blocker: (ui.gShareBlocker || "").trim().slice(0, 240)
    };
  }

  function resolveShareGrowthAttachment(ctx, summary) {
    var base = {
      allowed: false,
      active: false,
      level: 0,
      localRev: "",
      composedText: summary.completedSummary,
      overLimit: false,
      errorMsg: ""
    };
    if (!G || !ctx || !ctx.store || ctx.id === "legacy" || (ctx.permissions && ctx.permissions.isLegacy)) {
      return base;
    }
    if (growthRuntime.prefs.pure || !growthRuntime.binding || growthRuntime.binding.ctx !== ctx) {
      return base;
    }
    if (summary.date !== S.todayIso()) return base;
    var meta = S.readGrowthCommitMeta(ctx.store);
    if (!meta.available || meta.dirty || meta.saveError || meta.hasConflict || meta.ackedSeq < meta.changeSeq) {
      return base;
    }
    var view = growthRuntime.binding.lastView;
    if (!view || view.quality !== "ok" || view.preview || !view.level || view.level.level < 1) {
      return base;
    }
    base.allowed = true;
    base.level = view.level.level;
    base.localRev = String(meta.localRev || "");
    if (!ui.gShareAttachGrowth) return base;

    var comp = G.composeShareSummaryWithGrowth(summary.completedSummary, view.level.level);
    base.active = true;
    if (!comp.ok && comp.overLimit) {
      base.overLimit = true;
      base.errorMsg = "附上等级后完成摘要共 " + comp.length + " 字，超出 360 字上限；请先缩短原文或取消「这次附上等级」（不会截断原文）。";
      return base;
    }
    base.composedText = comp.text;
    return base;
  }

  function makeShareSnapshotKey(ctx, summary, channel, growthAtt) {
    var ga = growthAtt || resolveShareGrowthAttachment(ctx, summary);
    var finalCompleted = (ga && ga.active && !ga.overLimit) ? ga.composedText : (summary.completedSummary || "未填写");
    var targetKey = channel === "cloud_relay" ? (relayRuntime.url || "") : "";
    var baseKey = [ctx.id, summary.date, channel, targetKey, deviceShareSettingsGeneration, summary.memberName, summary.mainTrack, summary.effectiveHours, finalCompleted || "未填写", summary.blocker || "暂无"];
    if (ga && ga.active) {
      baseKey.push("growth", ctx.epoch, ga.level, ga.localRev, growthRuntime.prefs.pure ? 1 : 0);
    }
    return JSON.stringify(baseKey);
  }

  function renderGenericShareView(ctx, metrics) {
    var summary = buildSharedSummary(ctx, metrics);
    var growthAtt = resolveShareGrowthAttachment(ctx, summary);
    if (!growthAtt.allowed && ui.gShareAttachGrowth) {
      ui.gShareAttachGrowth = false;
      ui.gShareDrySnapshot = null;
    }
    var finalSummaryText = (growthAtt.active && !growthAtt.overLimit) ? growthAtt.composedText : summary.completedSummary;
    var dev = appState.deviceFeishu;
    var anSt = readAndroidNativeStatus();
    var cloudOk = !dev.available && !anSt && hasCloudRelay();

    var channelOptions = [];
    if (dev.available && !dev.configCorrupt) {
      if (dev.teamWebhookReady) channelOptions.push({ id: "webhook", label: "本机队友群机器人" + (dev.teamGroupName ? ("（" + dev.teamGroupName + "）") : "") });
      if (dev.auth && dev.auth.userLoggedIn && dev.teamChatBound) channelOptions.push({ id: "lark_im", label: "本机飞书账号发群" + (dev.teamGroupName ? ("（" + dev.teamGroupName + "）") : "") });
    } else if (anSt && anSt.webhookReady) {
      channelOptions.push({ id: "android_native", label: "安卓群机器人" + (anSt.groupName ? ("（" + anSt.groupName + "）") : "") });
    } else if (cloudOk) {
      channelOptions.push({ id: "cloud_relay", label: "手机云中转（会联网发送到所配 Worker）" });
    }

    var activeCh = channelOptions.some(function (c) { return c.id === ui.gShareChannel; }) ? ui.gShareChannel : "";
    var curSnapKey = activeCh ? makeShareSnapshotKey(ctx, summary, activeCh, growthAtt) : "";
    var preflightValid = !!(activeCh && !growthAtt.overLimit && ui.gShareDrySnapshot && ui.gShareDrySnapshot === curSnapKey);

    var previewText =
      "学习进度 · " + (summary.memberName || "待填名字") + "（" + summary.date + "）\n" +
      "学习方向：" + (summary.mainTrack || "综合练习") + " ｜ 计入时长：" + summary.effectiveHours + " 小时\n" +
      "完成摘要：" + (finalSummaryText || "（未填写）") + "\n" +
      "当前卡点：" + (summary.blocker || "暂无");

    return (
      '<div class="view-header">' +
        '<div class="desk-title-copy">' +
          '<h1 class="view-title">分享进度 <span class="song-seal" aria-hidden="true">传书</span></h1>' +
          '<p class="view-sub">独立隔离分享：默认只本地复制，绝不连接个人多维表格，也不写入团队表格。</p>' +
        '</div>' +
        '<div class="header-controls">' +
          '<button id="btn-g-share-settings" class="btn btn-secondary btn-sm" type="button">' + (ui.gShareSettingsOpen ? '收起设备群设置' : '设备共用群设置') + '</button>' +
        '</div>' +
      '</div>' +
      (ui.gShareSettingsOpen ? (
        '<section class="card settings-panel">' +
          '<div class="banner banner-warn" style="margin-bottom:10px;"><div><strong>此设备共用设置：</strong>修改这里的群机器人或云中转会影响本设备上其他计划的发群目标（不会改动个人表格，也不会携带其他计划的昵称）。</div></div>' +
          renderFeishuSettingsPanel({ teamProfile: { memberName: "" } }, {
            available: dev.available, teamWebhookReady: dev.teamWebhookReady, teamWebhookSigned: dev.teamWebhookSigned,
            webhookReady: false, webhookSigned: false, auth: dev.auth, config: { baseBound: false, team: { groupName: dev.teamGroupName, tableBound: false } }
          }, { baseBound: false, team: { groupName: dev.teamGroupName, tableBound: false } }, { groupName: dev.teamGroupName, tableBound: false }, ui.gShareBusy, { allowLegacyPersonal: false }) +
        '</section>'
      ) : '') +
      '<section class="card">' +
        '<div class="card-header"><h2 class="card-title">今日 6 项脱敏进度</h2><button id="btn-g-import-daily-note" class="btn btn-ghost btn-sm" type="button">带入今天的小结</button></div>' +
        '<div class="grid-2" style="gap:10px;margin-bottom:10px;">' +
          '<div class="field-group"><label class="field-label" for="g-share-member">群里显示的名字（发群必填）</label><input id="g-share-member" class="input input-sm" type="text" maxlength="32" value="' + esc(ui.gShareMember) + '" placeholder="例如：小王">' +
          (function () {
            var gsug = resolveMemberSuggestion(ui.gShareMember, (ctx.store.state.teamProfile && ctx.store.state.teamProfile.memberName) || "");
            return gsug ? ('<div class="profile-suggest-row"><button type="button" class="profile-suggest-btn" data-profile-suggest="gshare">使用用户名：' + esc(gsug) + '</button></div>') : "";
          })() +
          '</div>' +
          '<div class="field-group"><label class="field-label" for="g-share-track">学习方向（1–48 字）</label><input id="g-share-track" class="input input-sm" type="text" maxlength="48" value="' + esc(summary.mainTrack) + '"></div>' +
        '</div>' +
        '<div class="grid-2" style="gap:10px;margin-bottom:10px;">' +
          '<div class="field-group"><label class="field-label" for="g-share-summary">今日完成摘要（选填，不自动带入私人笔记）</label><textarea id="g-share-summary" class="textarea" maxlength="360" placeholder="写下想发给队友的简短摘要">' + esc(ui.gShareSummary) + '</textarea></div>' +
          '<div class="field-group"><label class="field-label" for="g-share-blocker">当前卡点（选填）</label><textarea id="g-share-blocker" class="textarea" maxlength="240" placeholder="不要填写本机路径、私密链接或内部 ID">' + esc(ui.gShareBlocker) + '</textarea></div>' +
        '</div>' +
        (growthAtt.allowed ? (
          '<div class="field-row" style="margin-bottom:10px;">' +
            '<label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;font-size:13px;">' +
              '<input id="chk-g-share-growth" type="checkbox"' + (ui.gShareAttachGrowth ? ' checked' : '') + '> 这次附上等级（仅追加「学习进阶 · 第 ' + growthAtt.level + ' 级」，默认关闭且不记住）' +
            '</label>' +
          '</div>'
        ) : '') +
        (growthAtt.overLimit ? '<div class="banner banner-danger" style="margin-bottom:10px;padding:8px 12px;font-size:12.5px;">' + esc(growthAtt.errorMsg) + '</div>' : '') +
        '<div class="team-card-preview" style="margin-bottom:10px;"><pre style="margin:0;white-space:pre-wrap;font-family:inherit;font-size:13px;">' + esc(previewText) + '</pre></div>' +
        '<div class="field-row" style="margin-bottom:10px;">' +
          '<label class="field-label" for="g-share-channel">发送渠道（本次会话有效）</label>' +
          '<select id="g-share-channel" class="select select-sm">' +
            '<option value="">不发群（仅离线复制）</option>' +
            channelOptions.map(function (c) { return '<option value="' + esc(c.id) + '"' + (activeCh === c.id ? ' selected' : '') + '>' + esc(c.label) + '</option>'; }).join("") +
          '</select>' +
          (channelOptions.length === 0 ? '<span class="muted" style="font-size:12px;">当前设备未配置可用群通道，可直接复制摘要。</span>' : '') +
        '</div>' +
        (ui.gShareLog ? '<div class="banner banner-' + esc(ui.gShareLogTone) + '" style="margin-bottom:10px;padding:8px 12px;font-size:12.5px;">' + esc(ui.gShareLog) + '</div>' : '') +
        '<div class="field-row">' +
          '<button id="btn-g-share-copy" class="btn btn-secondary btn-sm" type="button"' + (growthAtt.overLimit ? ' disabled' : '') + '>复制 6 项摘要</button>' +
          '<button id="btn-g-share-dry" class="btn btn-secondary btn-sm" type="button"' + (!activeCh || growthAtt.overLimit || ui.gShareBusy ? ' disabled' : '') + '>' + (ui.gShareBusy === "dry" ? '预检中…' : '预检（不发送）') + '</button>' +
          '<button id="btn-g-share-send" class="btn btn-primary btn-sm" type="button"' + (!preflightValid || ui.gShareBusy ? ' disabled' : '') + '>' + (ui.gShareBusy === "send" ? '发送中…' : '确认发送到群（不写团队表）') + '</button>' +
        '</div>' +
        '<p class="muted" style="font-size:12px;margin:8px 0 0;">发群前必须先通过预检；修改任何字段、日期或渠道后须重新预检。不包含计划标题、任务全文、成绩或错题。发给队友和个人账号同步分开操作。</p>' +
      '</section>'
    );
  }

  function runGenericShare(dryRun) {
    var ctx = appState.ctx;
    if (!ctx || !ctx.store) return;
    var cap = captureShareContext(++genericShareReqSeq);
    var m = ctx.plan.mode === "generic" ? S.computeGenericMetrics(ctx.plan, ctx.store.state) : S.computeMetrics(ctx.store.state, DATA);
    var s = buildSharedSummary(ctx, m);
    var growthAtt = resolveShareGrowthAttachment(ctx, s);
    if (ui.gShareAttachGrowth && !growthAtt.allowed) {
      ui.gShareAttachGrowth = false;
      ui.gShareDrySnapshot = null;
      ui.gShareLogTone = "warn";
      ui.gShareLog = "进阶状态或日期已变化，已取消附带等级，请重新预检。";
      render();
      return;
    }
    if (growthAtt.overLimit) {
      ui.gShareLogTone = "danger";
      ui.gShareLog = growthAtt.errorMsg;
      ui.gShareDrySnapshot = null;
      render();
      return;
    }
    var finalCompletedSummary = growthAtt.active ? growthAtt.composedText : s.completedSummary;
    var ch = ui.gShareChannel;
    if (!ch) { showToast("请先选择发送渠道", { tone: "warn" }); return; }
    if (!s.memberName) { showToast("请先填写群里显示的名字", { tone: "warn" }); if ($("g-share-member")) $("g-share-member").focus(); return; }

    var combined = [s.memberName, s.mainTrack, finalCompletedSummary, s.blocker].join("\n");
    var leak = P.testSensitiveText(combined);
    if (leak) {
      ui.gShareLogTone = "danger";
      ui.gShareLog = "脱敏拦截：内容疑似包含" + leak + "，已阻止外发。";
      ui.gShareDrySnapshot = null;
      render();
      return;
    }

    var snapKey = makeShareSnapshotKey(ctx, s, ch, growthAtt);
    if (!dryRun && ui.gShareDrySnapshot !== snapKey) {
      ui.gShareLogTone = "warn";
      ui.gShareLog = "内容、渠道或设备群设置已变化，请先重新预检再发送。";
      render();
      return;
    }

    var payload = {
      channel: (ch === "webhook" || ch === "lark_im") ? ch : "webhook",
      memberName: s.memberName,
      date: s.date,
      mainTrack: s.mainTrack || "综合练习",
      effectiveHours: s.effectiveHours,
      completedSummary: finalCompletedSummary || "未填写",
      blocker: s.blocker || "暂无",
      syncToTable: false,
      dryRun: !!dryRun
    };

    ui.gShareBusy = dryRun ? "dry" : "send";
    render();

    var req;
    if (ch === "android_native") {
      req = callAndroidTeamPush(payload);
    } else if (ch === "cloud_relay") {
      var relay = loadCloudRelay();
      var parsedRelay = parseCloudRelayUrl(relay.url);
      if (!parsedRelay.ok || !relay.token) {
        ui.gShareBusy = "";
        ui.gShareDrySnapshot = null;
        ui.gShareLogTone = "warn";
        ui.gShareLog = "中转配置或内存口令已失效，请重新配置后再试。";
        render();
        return;
      }
      req = fetch(parsedRelay.normalized + "/team/push", {
        method: "POST",
        redirect: "error",
        headers: { "Content-Type": "application/json; charset=utf-8", "Authorization": "Bearer " + relay.token },
        body: JSON.stringify(payload)
      }).then(function (r) { return r.json(); });
    } else {
      // Desktop isolated summary endpoint: NEVER writes team table or global feishu-config.json!
      req = fetch("./api/feishu/team/summary", {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify(payload)
      }).then(function (r) { return r.json(); });
    }

    req.then(function (d) {
      if (!isSameShareContext(cap, genericShareReqSeq)) return;
      ui.gShareBusy = "";
      if (deviceShareSettingsGeneration !== cap.devGen) {
        ui.gShareDrySnapshot = null;
        ui.gShareLogTone = "warn";
        ui.gShareLog = "请求期间设备群设置已变更，旧结果已作废，请重新预检。";
        render();
        return;
      }
      if (d && d.ok) {
        if (dryRun) {
          var chReady = ch === "lark_im" ? !!(d.imCheck && d.imCheck.ok) : !!d.webhookReady;
          var recheckM = ctx.plan.mode === "generic" ? S.computeGenericMetrics(ctx.plan, ctx.store.state) : S.computeMetrics(ctx.store.state, DATA);
          var recheckS = buildSharedSummary(ctx, recheckM);
          var recheckKey = makeShareSnapshotKey(ctx, recheckS, ch, resolveShareGrowthAttachment(ctx, recheckS));
          if (chReady && recheckKey === snapKey) {
            ui.gShareDrySnapshot = snapKey;
            ui.gShareLogTone = "ok";
            ui.gShareLog = "预检通过（未发送，不写团队表）：可点击「确认发送到群」。";
          } else if (chReady) {
            ui.gShareDrySnapshot = null;
            ui.gShareLogTone = "warn";
            ui.gShareLog = "预检期间内容已变化，请重新预检。";
          } else {
            ui.gShareDrySnapshot = null;
            ui.gShareLogTone = "warn";
            ui.gShareLog = "通道尚未就绪（未发送）：请先检查设备群设置。";
          }
        } else {
          ui.gShareDrySnapshot = null;
          cap.storeRef.mutate(function (st) {
            st.teamProfile.memberName = s.memberName;
            st.teamProfile.lastPushAt = d.lastPushAt || new Date().toISOString();
          });
          ui.gShareLogTone = "ok";
          ui.gShareLog = s.date + " 的 6 项进度已发送到群（未写团队表）。";
          showToast("已发送 6 项进度到群", { tone: "ok" });
        }
      } else {
        ui.gShareDrySnapshot = null;
        ui.gShareLogTone = "danger";
        ui.gShareLog = (dryRun ? "预检未通过：" : "发送失败：") + ((d && d.error) || "请检查配置");
      }
      render();
    }).catch(function () {
      if (!isSameShareContext(cap, genericShareReqSeq)) return;
      ui.gShareBusy = "";
      ui.gShareDrySnapshot = null;
      ui.gShareLogTone = "danger";
      ui.gShareLog = dryRun ? "预检连接失败，请重试" : "发送结果未知，请先看群聊（不会自动重发）";
      render();
    });
  }

  /* ---------- Generic Timer, Task Focus, Midnight Split & Finish Day ---------- */

  function toggleGenericTimerRunning() {
    var ctx = appState.ctx;
    if (!ctx || !ctx.store) return;
    var gm = S.computeGenericMetrics(ctx.plan, ctx.store.state);
    var today = S.todayIso();
    if (!gm.inPlan) { showToast("计划范围外不能开始计时", { target: "timer-feedback", tone: "warn" }); return; }
    if (gm.date !== today) {
      openModal(
        "当前查看的是 " + gm.date,
        "<p>计时器只能记录今天（<strong>" + esc(today) + "</strong>）的学习时长。是否先回到今天再开始计时？</p>",
        [
          { label: "取消", cls: "btn-secondary" },
          { label: "回到今天", cls: "btn-primary", onClick: function () { ctx.store.uiMutate(function (st) { st.selectedDate = ""; }); } }
        ]
      );
      return;
    }
    var willStart = !ctx.store.state.timer.running;
    if (willStart) ui.deskTimerFinished = false;
    ctx.store.mutate(function (st) {
      if (st.timer.running) {
        st.timer.accumulatedSec = getTimerElapsedSeconds(st.timer);
        st.timer.running = false;
        st.timer.startedAt = null;
      } else {
        if (!st.timer.date) st.timer.date = today;
        st.timer.running = true;
        st.timer.startedAt = Date.now();
      }
    });
    showToast(willStart ? "计时中" : "已暂停计时", { target: "timer-feedback", tone: "info" });
  }

  function commitGenericTimer(onAfterSaved) {
    var ctx = appState.ctx;
    if (!ctx || !ctx.store || timerCommitInFlight) return;
    var capCtx = ctx;
    var capEpoch = appState.epoch;
    var tm = ctx.store.state.timer;
    var elapsedSec = getTimerElapsedSeconds(tm);
    var mins = S.roundElapsedSecondsToMinutes(elapsedSec);
    if (mins < 1) {
      showToast("未满 1 分钟（还差 " + Math.max(1, 60 - elapsedSec) + " 秒），无法记为 0 分钟", { target: "timer-feedback", tone: "warn" });
      return;
    }
    var today = S.todayIso();
    var startDate = (tm.date && P.isValidIsoDate(tm.date)) ? tm.date : today;

    // F11: Multi-day dynamic row split for overnight, multi-day, or >1440m timers (strict integer sum conservation)
    if (startDate !== today || mins > 1440) {
      var splitOpBase = pendingTimerOpId || S.generateId("l_");
      pendingTimerOpId = splitOpBase;
      var rangeDates = [];
      var curD = startDate <= today ? startDate : today;
      var endD = today >= startDate ? today : startDate;
      for (var guardDay = 0; guardDay < 14 && curD <= endD; guardDay++) {
        rangeDates.push(curD);
        curD = addIsoDays(curD, 1);
      }
      if (rangeDates.length === 0) rangeDates = [today];
      if (rangeDates.length === 1 && mins > 1440) {
        var prevDay = addIsoDays(today, -1);
        if (prevDay >= ctx.plan.start) rangeDates.unshift(prevDay);
      }
      var splitRows = [];
      var remMins = mins;
      for (var ri = 0; ri < rangeDates.length; ri++) {
        var alloc = Math.min(remMins, 1440);
        splitRows.push({ date: rangeDates[ri], minutes: alloc });
        remMins -= alloc;
      }
      var overRangeCapacity = remMins > 0;

      function renderSplitRowsHtml() {
        var rowsHtml = splitRows.map(function (row, idx) {
          return (
            '<div class="field-row" data-split-row="' + idx + '" style="gap:8px;align-items:center;margin-bottom:6px;">' +
              '<input type="date" class="input input-sm mono" data-split-date="' + idx + '" min="' + esc(ctx.plan.start) + '" max="' + esc(today) + '" value="' + esc(row.date) + '">' +
              '<input type="number" class="input input-sm mono" data-split-mins="' + idx + '" min="0" max="1440" step="1" value="' + row.minutes + '" style="width:96px;" aria-label="分钟">' +
              '<span class="muted" style="font-size:12px;">分钟</span>' +
              (splitRows.length > 1 ? '<button type="button" class="btn btn-ghost btn-xs" data-split-del="' + idx + '">删</button>' : '') +
            '</div>'
          );
        }).join("");
        return (
          '<p style="margin:0 0 8px;">本轮共计时 <strong>' + mins + ' 分钟</strong>（开始于 ' + esc(startDate) + '）。请按日期分配整数分钟数（日期不可重复、每日 ≤ 1440 分钟，合计须严格等于 <strong>' + mins + '</strong> 分钟）：</p>' +
          (overRangeCapacity ? '<div class="banner banner-warn" style="padding:8px 10px;font-size:12px;margin-bottom:8px;">当前跨度内的默认行未能容纳全部 ' + mins + ' 分钟，请补充计划内其他日期行或点「取消」保留原计时再人工校正（不会自动截断）。</div>' : '') +
          '<div id="g-split-rows-wrap">' + rowsHtml + '</div>' +
          '<div class="field-row" style="margin-top:6px;">' +
            '<button type="button" id="btn-g-split-add" class="btn btn-secondary btn-xs">＋ 添加日期行</button>' +
            '<span id="g-split-sum" class="muted mono" style="font-size:12px;"></span>' +
          '</div>'
        );
      }

      function syncSplitUi() {
        var wrap = $("g-split-rows-wrap");
        var sumEl = $("g-split-sum");
        if (!wrap) return;
        var sum = splitRows.reduce(function (acc, r) { return acc + (Number.isInteger(r.minutes) ? r.minutes : 0); }, 0);
        if (sumEl) {
          sumEl.textContent = "当前合计：" + sum + " / " + mins + " 分钟" + (sum === mins ? "（吻合）" : "（差 " + (mins - sum) + " 分钟）");
        }
      }

      function wireSplitModal() {
        var body = $("modal-body");
        if (!body) return;
        body.innerHTML = renderSplitRowsHtml();
        body.querySelectorAll("[data-split-date]").forEach(function (inp) {
          inp.addEventListener("change", function () {
            var idx = Number(inp.getAttribute("data-split-date"));
            if (splitRows[idx]) splitRows[idx].date = inp.value;
          });
        });
        body.querySelectorAll("[data-split-mins]").forEach(function (inp) {
          inp.addEventListener("input", function () {
            var idx = Number(inp.getAttribute("data-split-mins"));
            if (splitRows[idx]) {
              var v = parseInt(inp.value, 10);
              splitRows[idx].minutes = Number.isInteger(v) ? v : 0;
              syncSplitUi();
            }
          });
        });
        body.querySelectorAll("[data-split-del]").forEach(function (btn) {
          btn.addEventListener("click", function () {
            var idx = Number(btn.getAttribute("data-split-del"));
            if (splitRows.length > 1) {
              splitRows.splice(idx, 1);
              wireSplitModal();
            }
          });
        });
        var addRowBtn = $("btn-g-split-add");
        if (addRowBtn) {
          addRowBtn.addEventListener("click", function () {
            var used = {};
            splitRows.forEach(function (r) { used[r.date] = true; });
            var cand = today;
            for (var k = 0; k < 30; k++) {
              if (!used[cand] && cand >= ctx.plan.start) break;
              cand = addIsoDays(cand, -1);
            }
            splitRows.push({ date: cand >= ctx.plan.start ? cand : today, minutes: 0 });
            wireSplitModal();
          });
        }
        syncSplitUi();
      }

      var splitGen = openModal(
        "确认跨日或长时计时拆分",
        "",
        [
          { label: "取消", cls: "btn-secondary" },
          { label: "确认保存全部", cls: "btn-primary", keepOpen: true, onClick: function (btn) {
            if (timerCommitInFlight) return;
            var seenDates = Object.create(null);
            var sum = 0;
            var entries = [];
            for (var i = 0; i < splitRows.length; i++) {
              var rd = String(splitRows[i].date || "").trim();
              var rm = splitRows[i].minutes;
              if (!P.isValidIsoDate(rd)) {
                $("modal-error").textContent = "第 " + (i + 1) + " 行日期格式无效。";
                $("modal-error").hidden = false;
                return;
              }
              if (seenDates[rd]) {
                $("modal-error").textContent = "日期 " + rd + " 重复，请合并到同一行。";
                $("modal-error").hidden = false;
                return;
              }
              seenDates[rd] = true;
              if (!Number.isInteger(rm) || rm < 0 || rm > 1440) {
                $("modal-error").textContent = rd + " 的分钟数必须为 0–1440 的整数。";
                $("modal-error").hidden = false;
                return;
              }
              sum += rm;
              if (rm > 0) {
                var suffix = String(entries.length + 1).padStart(2, "0");
                var entryId = entries.length === 0 ? splitOpBase : (splitOpBase.slice(0, 32) + suffix);
                entries.push({ id: entryId, date: rd, minutes: rm });
              }
            }
            if (sum !== mins || entries.length === 0) {
              $("modal-error").textContent = "各日分钟数之和必须严格等于 " + mins + " 分钟（当前 " + sum + " 分钟）。";
              $("modal-error").hidden = false;
              return;
            }
            for (var j = 0; j < entries.length; j++) {
              var chk = S.validateNewGenericLog(ctx.plan, ctx.store.state, { date: entries[j].date, kind: "study", trackId: tm.trackId, taskId: tm.taskId, minutes: entries[j].minutes }, today);
              if (!chk.ok) {
                $("modal-error").textContent = chk.error;
                $("modal-error").hidden = false;
                return;
              }
            }
            var nowIso = new Date().toISOString();
            var tObj = tm.taskId ? ctx.plan.tasksById[tm.taskId] : null;
            timerCommitInFlight = true;
            if (btn) btn.disabled = true;
            registerGrowthIntent("time", $("btn-timer-commit"), { eligible: entries.some(function (ent) { return ent.date === today; }) });
            var mutated = ctx.store.mutate(function (st) {
              entries.forEach(function (ent) {
                if (!st.timeLogs.some(function (x) { return x.id === ent.id; })) {
                  st.timeLogs.push({
                    id: ent.id, date: ent.date, kind: "study", trackId: tm.trackId, taskId: tm.taskId || null,
                    minutes: ent.minutes, note: tObj ? ("计时 · " + tObj.title) : "专注计时", createdAt: nowIso, updatedAt: nowIso
                  });
                }
              });
              st.timer.running = false; st.timer.startedAt = null; st.timer.accumulatedSec = 0; st.timer.date = null; st.timer.taskId = null;
            });
            if (mutated === false) {
              timerCommitInFlight = false;
              if (btn) btn.disabled = false;
              $("modal-error").textContent = "正在应用云端更新，请稍后再试。";
              $("modal-error").hidden = false;
              return;
            }
            S.flushAndConfirm(ctx.store).then(function (r) {
              timerCommitInFlight = false;
              if (appState.epoch !== capEpoch || appState.ctx !== capCtx) return;
              if (!r || !r.ok) {
                if (btn) btn.disabled = false;
                $("modal-error").textContent = (r && r.message) || "保存失败，请重试或导出备份。";
                $("modal-error").hidden = false;
                return;
              }
              pendingTimerOpId = "";
              ui.deskTimerFinished = false;
              syncTimerDocumentTitle();
              closeModal(splitGen);
              showToast("已按日拆分保存共 " + P.formatMinutesZh(mins), { target: "timer-feedback", tone: "ok" });
              if (typeof onAfterSaved === "function") onAfterSaved();
            });
          }}
        ]
      );
      wireSplitModal();
      return;
    }

    var v = S.validateNewGenericLog(ctx.plan, ctx.store.state, { date: startDate, kind: "study", trackId: tm.trackId, taskId: tm.taskId, minutes: mins }, today);
    if (!v.ok) { showToast(v.error, { target: "timer-feedback", tone: "danger", persist: true }); return; }

    var tObj2 = tm.taskId ? ctx.plan.tasksById[tm.taskId] : null;
    var nowIso2 = new Date().toISOString();
    var opId2 = pendingTimerOpId || S.generateId("l_");
    pendingTimerOpId = opId2;
    timerCommitInFlight = true;
    registerGrowthIntent("time", $("btn-timer-commit"), { eligible: startDate === today });
    var mutated2 = ctx.store.mutate(function (st) {
      if (!st.timeLogs.some(function (x) { return x.id === opId2; })) {
        st.timeLogs.push({
          id: opId2, date: startDate, kind: "study", trackId: tm.trackId, taskId: tm.taskId || null,
          minutes: mins, note: tObj2 ? ("计时 · " + tObj2.title) : "专注计时", createdAt: nowIso2, updatedAt: nowIso2
        });
      }
      st.timer.running = false; st.timer.startedAt = null; st.timer.accumulatedSec = 0; st.timer.date = null; st.timer.taskId = null;
    });
    if (mutated2 === false) {
      timerCommitInFlight = false;
      showToast("正在应用云端更新，请稍后再试", { target: "timer-feedback", tone: "warn" });
      return;
    }
    S.flushAndConfirm(ctx.store).then(function (r) {
      timerCommitInFlight = false;
      if (appState.epoch !== capEpoch || appState.ctx !== capCtx) return;
      if (r && r.ok) {
        pendingTimerOpId = "";
        ui.deskTimerFinished = false;
        if ($("modal-root") && !$("modal-root").hidden) closeModal();
        showToast("已保存 " + P.formatMinutesZh(mins), { target: "timer-feedback", tone: "ok" });
        if (typeof onAfterSaved === "function") onAfterSaved();
      } else {
        showToast("保存计时失败，请重试保存或导出备份", { target: "timer-feedback", tone: "danger", persist: true });
      }
    });
  }

  function focusGenericTask(taskId) {
    var ctx = appState.ctx;
    if (!ctx || !ctx.store) return;
    var task = ctx.plan.tasksById[taskId];
    if (!task) return;
    var tm = ctx.store.state.timer;
    if (tm.running && tm.taskId === taskId) {
      ctx.store.mutate(function (st) {
        st.timer.accumulatedSec = getTimerElapsedSeconds(st.timer);
        st.timer.running = false; st.timer.startedAt = null;
      });
      showToast("已暂停计时：" + task.title, { target: "timer-feedback", tone: "info" });
      return;
    }
    if (!tm.running && tm.taskId === taskId) {
      var todayResume = S.todayIso();
      if (!ctx.plan.periodAt(todayResume)) { showToast("今天不在计划范围内，不能开始计时", { tone: "warn" }); return; }
      ui.deskTimerFinished = false;
      ctx.store.mutate(function (st) {
        if (!st.timer.date) st.timer.date = todayResume;
        st.timer.running = true; st.timer.startedAt = Date.now();
      });
      showToast("继续计时：" + task.title, { target: "timer-feedback", tone: "ok" });
      return;
    }
    var switchToTask = function () {
      var today = S.todayIso();
      if (!ctx.plan.periodAt(today)) { showToast("今天不在计划范围内，不能开始计时", { tone: "warn" }); return; }
      ui.deskTimerFinished = false;
      ctx.store.mutate(function (st) {
        st.timer.accumulatedSec = 0;
        st.timer.taskId = task.id;
        st.timer.trackId = task.trackId;
        st.timer.date = today;
        st.timer.running = true;
        st.timer.startedAt = Date.now();
      });
      showToast("开始计时：" + task.title, { target: "timer-feedback", tone: "ok" });
    };
    // F10 #1: Guard BOTH bound-task AND unbound non-zero/running timers!
    guardTimerBeforeChange({
      verb: "切换任务",
      actionDesc: "切换到任务「" + task.title + "」",
      onSwitch: switchToTask
    });
  }

  function openGenericFinishDayModal() {
    var ctx = appState.ctx;
    if (!ctx || !ctx.store) return;
    var gm = S.computeGenericMetrics(ctx.plan, ctx.store.state);
    var noteObj = ctx.store.state.dailyNotes[gm.date] || { win: "", blocker: "" };
    var kpiThird = gm.totals.pct !== null
      ? ('<span>累计目标</span><strong class="mono">' + gm.totals.pct + '%</strong>')
      : ('<span>完成任务</span><strong class="mono">' + gm.tasks.done + '/' + gm.tasks.total + '</strong>');
    var html =
      '<div class="fd-kpi-row">' +
        '<div class="fd-kpi"><span>当日计入</span><strong class="mono">' + esc(P.formatMinutesZh(gm.today.creditedMinutes)) + '</strong></div>' +
        '<div class="fd-kpi"><span>连续记录</span><strong class="mono">' + gm.streak.current + ' 天</strong></div>' +
        '<div class="fd-kpi">' + kpiThird + '</div>' +
      '</div>' +
      '<div class="field-group" style="margin-top:10px;"><label class="field-label" for="gfd-win">今天完成了什么？</label><textarea id="gfd-win" class="textarea" maxlength="1000">' + esc(noteObj.win) + '</textarea></div>' +
      '<div class="field-group" style="margin-top:8px;"><label class="field-label" for="gfd-blocker">下一步或卡点</label><textarea id="gfd-blocker" class="textarea" maxlength="1000">' + esc(noteObj.blocker) + '</textarea></div>';
    openModal(formatZhDate(gm.date) + " 学习小结", html, [
      { label: "只保存小结", cls: "btn-secondary", onClick: function () {
        var win = ($("gfd-win") && $("gfd-win").value || "").trim();
        var blk = ($("gfd-blocker") && $("gfd-blocker").value || "").trim();
        ctx.store.mutate(function (st) { st.dailyNotes[gm.date] = { win: win, blocker: blk }; });
        showToast("学习小结已保存", { tone: "ok" });
      }},
      { label: "保存并去分享页", cls: "btn-primary", onClick: function () {
        var win = ($("gfd-win") && $("gfd-win").value || "").trim();
        var blk = ($("gfd-blocker") && $("gfd-blocker").value || "").trim();
        ctx.store.mutate(function (st) { st.dailyNotes[gm.date] = { win: win, blocker: blk }; });
        switchView("feishu");
      }}
    ]);
  }

  function handleGenericClick(e) {
    var ctx = appState.ctx;
    if (!ctx || !ctx.store) return false;
    var plan = ctx.plan;
    var t = e.target;

    // Shared view handlers (work for both generic & builtin_copy)
    var gSugBtn = t.closest ? t.closest('[data-profile-suggest="gshare"]') : null;
    if (gSugBtn) {
      var sugName = resolveMemberSuggestion(ui.gShareMember, (ctx.store.state.teamProfile && ctx.store.state.teamProfile.memberName) || "");
      if (sugName) {
        ui.gShareMember = sugName.slice(0, 32);
        ui.gShareDrySnapshot = null;
        render();
        if ($("g-share-member")) $("g-share-member").focus();
      }
      return true;
    }
    if (t.id === "btn-g-share-settings") { ui.gShareSettingsOpen = !ui.gShareSettingsOpen; render(); return true; }
    if (t.id === "btn-g-import-daily-note") {
      var mNow = plan.mode === "generic" ? S.computeGenericMetrics(plan, ctx.store.state) : S.computeMetrics(ctx.store.state, DATA);
      var dStr = plan.mode === "generic" ? mNow.date : mNow.effDate;
      var dn = ctx.store.state.dailyNotes[dStr] || { win: "", blocker: "" };
      ui.gShareSummary = (dn.win || "").slice(0, 360);
      ui.gShareBlocker = (dn.blocker || "").slice(0, 240);
      ui.gShareEdited.summary = true; ui.gShareEdited.blocker = true;
      ui.gShareDrySnapshot = null;
      render();
      return true;
    }
    if (t.id === "btn-g-share-copy") {
      var mCp = plan.mode === "generic" ? S.computeGenericMetrics(plan, ctx.store.state) : S.computeMetrics(ctx.store.state, DATA);
      var sCp = buildSharedSummary(ctx, mCp);
      var gaCp = resolveShareGrowthAttachment(ctx, sCp);
      if (gaCp.overLimit) {
        showToast(gaCp.errorMsg, { tone: "danger", persist: true });
        return true;
      }
      var finalSumCp = gaCp.active ? gaCp.composedText : sCp.completedSummary;
      var txt = [
        "学习进度 · " + (sCp.memberName || "成员") + "（" + sCp.date + "）",
        "学习方向：" + (sCp.mainTrack || "综合练习") + " ｜ 计入时长：" + sCp.effectiveHours + " 小时",
        "完成摘要：" + (finalSumCp || "（未填写）"),
        "当前卡点：" + (sCp.blocker || "暂无")
      ].join("\n");
      copyTextWithFeedback(txt, "6 项摘要已复制（未发群）", "摘要");
      return true;
    }
    if (t.id === "btn-g-share-dry") { runGenericShare(true); return true; }
    if (t.id === "btn-g-share-send") { runGenericShare(false); return true; }

    if (plan.mode !== "generic") return false;

    if (t.id === "btn-g-reset-date") { ctx.store.uiMutate(function (st) { st.selectedDate = ""; }); return true; }
    var setDateBtn = t.closest("[data-g-set-date]");
    if (setDateBtn) { ctx.store.uiMutate(function (st) { st.selectedDate = setDateBtn.getAttribute("data-g-set-date") || ""; }); return true; }
    if (t.id === "btn-g-finish-day" || t.id === "btn-g-finish-day-top") { openGenericFinishDayModal(); return true; }
    if (t.id === "btn-g-toggle-tasks") { ui.gShowAllTodayTasks = !ui.gShowAllTodayTasks; render(); return true; }
    if (t.id === "btn-g-open-add-task") { ui.gAddTaskOpen = !ui.gAddTaskOpen; render(); if (ui.gAddTaskOpen && $("g-add-task-title")) $("g-add-task-title").focus(); return true; }
    if (t.id === "btn-g-save-new-task") {
      var titleRaw = ($("g-add-task-title") && $("g-add-task-title").value) || "";
      var trId = ($("g-add-task-track") && $("g-add-task-track").value) || plan.tracks[0].id;
      var dueVal = ($("g-add-task-due") && $("g-add-task-due").value) || "";
      var reqVal = !!($("g-add-task-req") && $("g-add-task-req").checked);
      var nextDef = JSON.parse(JSON.stringify(ctx.store.instance.plan));
      var usedIds = Object.create(null);
      nextDef.tasks.forEach(function (x) { usedIds[x.id] = true; });
      var seq = nextDef.tasks.length + 1;
      while (usedIds["t" + seq]) seq++;
      var newTk = { id: "t" + seq, title: titleRaw.trim(), trackId: trId, required: reqVal };
      if (dueVal) newTk.due = dueVal;
      nextDef.tasks.push(newTk);
      var val = P.validatePlan(nextDef);
      if (!val.ok) { showToast(val.issues[0] ? val.issues[0].message : "任务信息有误", { tone: "danger", persist: true }); return true; }
      var nextComp = P.compilePlan(val.plan, ctx.permissions);
      // F02 #3: Keep add-task draft open until persistence succeeds so user can retry on failure!
      ctx.store.updatePlanDefinition(val.plan, nextComp).then(function (r) {
        if (r && r.ok) {
          ui.gAddTaskOpen = false;
          render();
          showToast("已添加新任务", { tone: "ok" });
        } else {
          showToast((r && r.message) || "保存新任务失败，草稿已保留，可重试", { tone: "danger", persist: true });
        }
      });
      return true;
    }

    // Quick 25m one-tap & per-log undo
    if (t.id === "btn-g-quick25") {
      var gmNow = S.computeGenericMetrics(plan, ctx.store.state);
      var trackId25 = t.getAttribute("data-q25-track") || plan.tracks[0].id;
      var chk25 = S.validateNewGenericLog(plan, ctx.store.state, { date: gmNow.date, kind: "study", trackId: trackId25, minutes: 25 }, S.todayIso());
      if (!chk25.ok) { showToast(chk25.error, { target: "quick-feedback", tone: "danger", persist: true }); return true; }
      var lid25 = S.generateId("l_");
      var now25 = new Date().toISOString();
      var trName25 = (plan.tracksById[trackId25] && plan.tracksById[trackId25].name) || "学习";
      registerGrowthIntent("time", t, { eligible: gmNow.date === S.todayIso() });
      ctx.store.mutate(function (st) {
        st.timeLogs.push({ id: lid25, date: gmNow.date, kind: "study", trackId: trackId25, taskId: null, minutes: 25, note: "快速记 25 分钟", createdAt: now25, updatedAt: now25 });
      });
      ctx.store.flushNow().then(function (res) {
        if (res && res.ok) {
          ui.gQuick25Undo = { logId: lid25, instanceId: ctx.id, revision: res.revision, label: gmNow.date + " · " + trName25 + " +25分钟" };
          render();
          showToast("已记录 " + gmNow.date + " · " + trName25 + " · 25 分钟", { target: "quick-feedback", tone: "ok" });
        }
      });
      return true;
    }
    if (t.id === "btn-g-undo-q25") {
      var u = ui.gQuick25Undo;
      if (!u || u.instanceId !== ctx.id) return true;
      ctx.store.mutate(function (st) { st.timeLogs = st.timeLogs.filter(function (l) { return l.id !== u.logId; }); });
      ui.gQuick25Undo = null;
      showToast("已撤销该笔 25 分钟记录（任务状态保留）", { target: "quick-feedback", tone: "info" });
      return true;
    }

    if (t.id === "btn-g-quick-log") {
      var gmQ = S.computeGenericMetrics(plan, ctx.store.state);
      var rawDur = ($("g-quick-dur") && $("g-quick-dur").value) || "";
      var parsedDur = P.parseDurationInputToMinutes(rawDur);
      if (!parsedDur.ok || !parsedDur.value) { showToast(parsedDur.error || "请输入有效时长", { target: "quick-feedback", tone: "danger", persist: true }); return true; }
      var trSel = ($("g-quick-track") && $("g-quick-track").value) || plan.tracks[0].id;
      var isBuf = trSel === "__buffer__";
      var noteVal = (($("g-quick-note") && $("g-quick-note").value) || "").trim().slice(0, 500);
      var chk = S.validateNewGenericLog(plan, ctx.store.state, { date: gmQ.date, kind: isBuf ? "buffer" : "study", trackId: isBuf ? null : trSel, minutes: parsedDur.value }, S.todayIso());
      if (!chk.ok) { showToast(chk.error, { target: "quick-feedback", tone: "danger", persist: true }); return true; }
      var nowQ = new Date().toISOString();
      registerGrowthIntent("time", t, { eligible: gmQ.date === S.todayIso() });
      ctx.store.mutate(function (st) {
        st.timeLogs.push({ id: S.generateId("l_"), date: gmQ.date, kind: isBuf ? "buffer" : "study", trackId: isBuf ? null : trSel, taskId: null, minutes: parsedDur.value, note: noteVal, createdAt: nowQ, updatedAt: nowQ });
      });
      if ($("g-quick-note")) $("g-quick-note").value = "";
      showToast("已保存 " + P.formatMinutesZh(parsedDur.value), { target: "quick-feedback", tone: "ok" });
      return true;
    }

    var delLogBtn = t.closest("[data-g-del-log]");
    if (delLogBtn) {
      var lid = delLogBtn.getAttribute("data-g-del-log");
      ctx.store.mutate(function (st) { st.timeLogs = st.timeLogs.filter(function (l) { return l.id !== lid; }); });
      showToast("已删除该条学习记录", { tone: "info" });
      return true;
    }

    var focusBtn = t.closest("[data-g-focus-task]");
    if (focusBtn) { focusGenericTask(focusBtn.getAttribute("data-g-focus-task")); return true; }
    if (t.id === "btn-g-timer-clear-task") { ctx.store.mutate(function (st) { st.timer.taskId = null; }); return true; }
    if (t.id === "btn-g-timer-toggle") { toggleGenericTimerRunning(); return true; }
    if (t.id === "btn-timer-commit") { commitGenericTimer(); return true; }
    if (t.id === "btn-g-timer-reset") {
      guardTimerBeforeChange({
        verb: "重置",
        hideSave: true,
        actionDesc: "清空当前计时",
        onSwitch: function () {
          ui.deskTimerFinished = false;
          ctx.store.mutate(function (st) { st.timer.running = false; st.timer.startedAt = null; st.timer.accumulatedSec = 0; st.timer.date = null; st.timer.taskId = null; });
          showToast("已清空计时", { target: "timer-feedback", tone: "info" });
        }
      });
      return true;
    }
    var gPreset = t.closest("[data-g-preset]");
    if (gPreset) {
      var pVal = gPreset.getAttribute("data-g-preset");
      var targetMode = pVal === "free" ? "stopwatch" : "countdown";
      var targetSec = pVal === "free" ? 0 : (parseInt(pVal, 10) * 60);
      var curGTm = ctx.store.state.timer;
      if (curGTm.mode === targetMode && (Number(curGTm.targetSeconds) || 0) === targetSec) return true;
      var applyP = function () {
        ui.deskTimerFinished = false;
        ctx.store.mutate(function (st) {
          st.timer.running = false; st.timer.startedAt = null; st.timer.accumulatedSec = 0; st.timer.date = null; st.timer.taskId = null;
          st.timer.mode = targetMode;
          st.timer.targetSeconds = targetSec;
        });
      };
      guardTimerBeforeChange({
        verb: "切换模式",
        actionDesc: "切换到「" + (pVal === "free" ? "自由计时" : (pVal + " 分钟")) + "」",
        onSwitch: applyP
      });
      return true;
    }

    // Schedule / Calendar / Plan Edit
    var schedF = t.closest("[data-g-sched-filter]");
    if (schedF) { ui.scheduleFilter = schedF.getAttribute("data-g-sched-filter"); render(); return true; }
    var calPage = t.closest("[data-g-cal-page]");
    if (calPage) { ui.gCalendarPage = parseInt(calPage.getAttribute("data-g-cal-page"), 10); render(); return true; }
    var calDate = t.closest("[data-g-cal-date]");
    if (calDate) { ctx.store.uiMutate(function (st) { st.selectedDate = calDate.getAttribute("data-g-cal-date"); st.activeView = "today"; }); return true; }
    if (t.id === "btn-g-show-all-periods") { ui.folds["g-all-periods"] = true; render(); return true; }
    if (t.id === "btn-g-export-tpl") { exportPlanTemplateFlow(ctx.plan); return true; }
    var editPlanBtn = t.closest("[data-g-edit-plan]");
    if (editPlanBtn) { openPlanEditorForActive(editPlanBtn.getAttribute("data-g-edit-plan")); return true; }

    // Events & Notebook
    var evTab = t.closest("[data-g-ev-tab]");
    if (evTab) { ui.gEventsTab = evTab.getAttribute("data-g-ev-tab"); render(); return true; }
    var evExp = t.closest("[data-g-ev-expand]");
    if (evExp) { var eid = evExp.getAttribute("data-g-ev-expand"); ui.gExpandedEventId = ui.gExpandedEventId === eid ? null : eid; render(); return true; }
    var exTimer = t.closest("[data-g-exam-timer]");
    if (exTimer) {
      var exObj = plan.eventsById[exTimer.getAttribute("data-g-exam-timer")];
      if (exObj && exObj.limitMinutes) {
        guardTimerBeforeChange({
          verb: "设为模考限时",
          actionDesc: "设为「" + exObj.title + "」限时 " + exObj.limitMinutes + " 分钟",
          onSwitch: function () {
            ui.deskTimerFinished = false;
            ctx.store.mutate(function (st) {
              st.timer.mode = "countdown"; st.timer.targetSeconds = exObj.limitMinutes * 60;
              st.timer.running = false; st.timer.startedAt = null; st.timer.accumulatedSec = 0; st.timer.date = null; st.timer.taskId = null;
              if (exObj.trackId && plan.tracksById[exObj.trackId]) st.timer.trackId = exObj.trackId;
              st.activeView = "today";
            });
            showToast("已设为「" + exObj.title + "」限时 " + exObj.limitMinutes + " 分钟", { tone: "ok" });
          }
        });
      }
      return true;
    }
    var mkF = t.closest("[data-g-mk-filter]");
    if (mkF) { ui.gMistakeFilter = mkF.getAttribute("data-g-mk-filter"); render(); return true; }
    if (t.id === "btn-g-mk-unmastered") { ui.gMistakeOnlyUnmastered = !ui.gMistakeOnlyUnmastered; render(); return true; }
    if (t.id === "btn-g-add-mistake") {
      var mkTitle = (($("g-mk-title") && $("g-mk-title").value) || "").trim();
      var mkReason = (($("g-mk-reason") && $("g-mk-reason").value) || "").trim();
      var mkTopic = ($("g-mk-topic") && $("g-mk-topic").value) || null;
      if (!mkTitle) { showToast("请先填写错题名称", { target: "mistake-feedback", tone: "warn" }); return true; }
      var nowM = new Date().toISOString();
      ctx.store.mutate(function (st) {
        st.mistakes.unshift({ id: S.generateId("m_"), topicId: mkTopic || null, eventId: null, title: mkTitle.slice(0, 160), reason: mkReason.slice(0, 2000), mastered: false, createdAt: nowM, updatedAt: nowM });
      });
      showToast("错题已保存", { target: "mistake-feedback", tone: "ok" });
      return true;
    }
    var mkDel = t.closest("[data-g-mk-del]");
    if (mkDel) {
      var mid = mkDel.getAttribute("data-g-mk-del");
      ctx.store.mutate(function (st) { st.mistakes = st.mistakes.filter(function (m) { return m.id !== mid; }); });
      return true;
    }
    return false;
  }

  function handleGenericInput(e) {
    var el = e.target;
    if (el.id === "g-share-member") { ui.gShareMember = el.value; ui.gShareDrySnapshot = null; return true; }
    if (el.id === "g-share-track") { ui.gShareTrack = el.value; ui.gShareEdited.track = true; ui.gShareDrySnapshot = null; return true; }
    if (el.id === "g-share-summary") { ui.gShareSummary = el.value; ui.gShareEdited.summary = true; ui.gShareDrySnapshot = null; return true; }
    if (el.id === "g-share-blocker") { ui.gShareBlocker = el.value; ui.gShareEdited.blocker = true; ui.gShareDrySnapshot = null; return true; }
    return false;
  }

  function handleGenericChange(e) {
    var ctx = appState.ctx;
    if (!ctx || !ctx.store) return false;
    var el = e.target;

    if (el.id === "g-share-channel") { ui.gShareChannel = el.value; ui.gShareDrySnapshot = null; render(); return true; }
    if (el.id === "chk-g-share-growth") { ui.gShareAttachGrowth = !!el.checked; ui.gShareDrySnapshot = null; render(); return true; }
    if (ctx.plan.mode !== "generic") return false;

    if (el.id === "g-eff-date") { ctx.store.uiMutate(function (st) { st.selectedDate = el.value; }); return true; }
    if (el.id === "g-timer-track") {
      var nextGTrk = el.value;
      if (nextGTrk === ctx.store.state.timer.trackId) return true;
      var trLabel = (ctx.plan.tracksById[nextGTrk] && ctx.plan.tracksById[nextGTrk].name) || nextGTrk;
      guardTimerBeforeChange({
        verb: "换方向",
        actionDesc: "切换计时方向到「" + trLabel + "」",
        onCancel: function () { render(); },
        onSwitch: function () {
          ctx.store.mutate(function (st) {
            st.timer.running = false; st.timer.startedAt = null; st.timer.accumulatedSec = 0; st.timer.date = null; st.timer.taskId = null;
            st.timer.trackId = nextGTrk;
          });
        }
      });
      return true;
    }
    if (el.hasAttribute("data-g-task-toggle")) {
      var tid = el.getAttribute("data-g-task-toggle");
      registerGrowthIntent("task", el, { eligible: !!el.checked });
      ctx.store.mutate(function (st) { st.tasks[tid] = { status: el.checked ? "done" : "todo", updatedAt: new Date().toISOString() }; });
      return true;
    }
    if (el.hasAttribute("data-g-daily")) {
      var df = el.getAttribute("data-g-daily");
      var dCur = S.computeGenericMetrics(ctx.plan, ctx.store.state).date;
      commitField(function (st) {
        if (!st.dailyNotes[dCur]) st.dailyNotes[dCur] = { win: "", blocker: "" };
        st.dailyNotes[dCur][df] = el.value.slice(0, 1000);
      });
      return true;
    }
    if (el.hasAttribute("data-g-ev-done")) {
      var eid = el.getAttribute("data-g-ev-done");
      registerGrowthIntent("exam", el, { eligible: !!el.checked });
      ctx.store.mutate(function (st) {
        if (!st.events[eid]) st.events[eid] = { completed: false, actualDate: null, elapsedMinutes: null, score: null, note: "" };
        st.events[eid].completed = !!el.checked;
      });
      return true;
    }
    if (el.hasAttribute("data-g-ev-field")) {
      var parts = el.getAttribute("data-g-ev-field").split(":");
      var evId = parts[0], field = parts[1];
      var evDef = ctx.plan.eventsById[evId];
      registerGrowthIntent("exam", el, { eligible: field === "score" || field === "elapsedMinutes" || field === "actualDate" });
      commitField(function (st) {
        if (!st.events[evId]) st.events[evId] = { completed: false, actualDate: null, elapsedMinutes: null, score: null, note: "" };
        if (field === "score") {
          if (el.value === "") st.events[evId].score = null;
          else {
            var sc = Number(el.value);
            if (Number.isFinite(sc) && sc >= 0 && (evDef.maxScore === null || sc <= evDef.maxScore)) {
              st.events[evId].score = Math.round(sc * 100) / 100;
            }
          }
        } else if (field === "elapsedMinutes") {
          if (el.value === "") st.events[evId].elapsedMinutes = null;
          else {
            var em = parseInt(el.value, 10);
            if (Number.isInteger(em) && em >= 1 && em <= 1440) st.events[evId].elapsedMinutes = em;
          }
        } else if (field === "actualDate") {
          st.events[evId].actualDate = (el.value && P.isValidIsoDate(el.value) && el.value <= S.todayIso()) ? el.value : null;
        } else {
          st.events[evId][field] = el.value.slice(0, 2000);
        }
      });
      return true;
    }
    if (el.hasAttribute("data-g-mk-toggle")) {
      var mid = el.getAttribute("data-g-mk-toggle");
      registerGrowthIntent("mistake", el, { eligible: !!el.checked });
      ctx.store.mutate(function (st) { st.mistakes.forEach(function (m) { if (m.id === mid) m.mastered = !!el.checked; }); });
      return true;
    }
    return false;
  }

  /* =========================================================================
   * P1 ZERO-FRICTION IMPORT, 3-LAYER PREVIEW/EDITOR & PLAN PICKER (P1 + P2)
   * ========================================================================= */

  var SAMPLE_SYNTAX_TEXT = "# 期末复习\n## 高数\n- [ ] ! 重做积分错题\n- [x] 整理公式卡\n## 英语\n1. 阅读一篇真题 @2028-02-29";

  function nextSeqId(items, prefix) {
    var used = Object.create(null);
    (items || []).forEach(function (x) { if (x && x.id) used[x.id] = true; });
    var n = (items || []).length + 1;
    while (used[prefix + n]) n++;
    return prefix + n;
  }

  function createEmptyDraft(opts) {
    var o = opts || {};
    var frozenToday = S.todayIso();
    return {
      stage: "input", // "input" | "preview" | "saving"
      source: o.source || "text", // "text" | "file" | "edit"
      editingInstanceId: o.editingInstanceId || null,
      focusSection: o.focusSection || "",
      frozenToday: frozenToday,
      rawText: o.rawText || "",
      lastParsedRaw: null,
      allowEmptyTasks: !!o.allowEmptyTasks,
      parserOpts: {
        tabAsSingleRow: false,
        h3Modes: Object.create(null),
        skipDuplicateLines: Object.create(null),
        dateLiteralLines: Object.create(null),
        lineDateOverrides: Object.create(null)
      },
      plan: o.plan || null,
      rows: [],
      lineMap: Object.create(null),
      parserIssues: [],
      issues: [],
      taskPage: 0,
      selectedTaskIds: Object.create(null),
      expandedTaskId: null,
      pendingInstanceId: null,
      dirty: !!o.dirty,
      persistError: ""
    };
  }

  function revalidateDraft(d) {
    if (!d || !d.plan) return;
    if (d.plan.mode === "builtin") {
      var vb = P.validatePlan(d.plan);
      d.issues = vb.issues;
      return;
    }
    var val = P.validatePlan(d.plan, { lineMap: d.lineMap });
    var warnings = (d.parserIssues || []).filter(function (x) { return x.severity === "warning"; });
    var parseErrors = (d.parserIssues || []).filter(function (x) { return x.severity === "error"; });
    d.issues = parseErrors.concat(val.issues).concat(warnings);
  }

  function parseRawIntoDraft(d) {
    var res = P.parseChecklist(d.rawText, {
      today: d.frozenToday,
      start: d.frozenToday,
      end: P.addIsoDays(d.frozenToday, 6),
      allowEmptyTasks: d.allowEmptyTasks,
      tabAsSingleRow: d.parserOpts.tabAsSingleRow,
      h3Modes: d.parserOpts.h3Modes,
      skipDuplicateLines: d.parserOpts.skipDuplicateLines,
      dateLiteralLines: d.parserOpts.dateLiteralLines,
      lineDateOverrides: d.parserOpts.lineDateOverrides
    });
    d.lastParsedRaw = d.rawText;
    if (res.kind === "json_error") {
      d.plan = null;
      d.rows = [];
      d.parserIssues = res.issues;
      d.issues = res.issues;
      return { ok: false, isBackupFile: !!res.isBackupFile };
    }
    if (res.kind === "json") {
      if (res.draft && res.draft.mode === "builtin") {
        appState.draft = null;
        appState.overlayMode = "preview_builtin";
        render();
        return { ok: true, isBuiltin: true };
      }
      d.plan = res.draft || res.rawJson;
      d.rows = [];
      d.lineMap = Object.create(null);
      d.parserIssues = [];
      d.issues = res.issues;
      return { ok: true };
    }
    if (res.kind === "error") {
      d.plan = null;
      d.rows = res.rows || [];
      d.parserIssues = res.issues;
      d.issues = res.issues;
      return { ok: false };
    }
    d.plan = res.draft;
    d.rows = res.rows || [];
    d.lineMap = res.lineMap || Object.create(null);
    d.parserIssues = (res.issues || []).filter(function (x) {
      return x.code === "ALREADY_CHECKED" || x.code === "DUPLICATE" || x.code === "H3_AS_TASK" || x.code === "MULTI_COLUMN" || x.code === "BAD_DATE" || x.code === "EMPTY_TASK" || x.code === "EMPTY_HEADING" || x.code === "EMPTY_TRACK" || x.code === "DUPLICATE_TITLE" || x.code === "NO_TASKS";
    });
    d.issues = res.issues || [];
    return { ok: true };
  }

  function startNewPlanFlow(isInitialFresh) {
    if (isOperationBusy()) { showToast("当前操作完成后再新建", { tone: "warn" }); return; }
    appState.draft = createEmptyDraft({ source: "text", dirty: false });
    appState.overlayMode = "onboarding";
    render();
    if (!isInitialFresh && $("plan-raw-input")) $("plan-raw-input").focus();
  }

  function openDraftFromText(rawText, source) {
    var d = createEmptyDraft({ source: source || "file", rawText: rawText, dirty: true });
    var r = parseRawIntoDraft(d);
    if (r.isBuiltin) return;
    appState.draft = d;
    if (d.plan) {
      d.stage = "preview";
      appState.overlayMode = "preview";
    } else {
      d.stage = "input";
      appState.overlayMode = "onboarding";
    }
    render();
  }

  function openPlanEditorForActive(focusSection) {
    var ctx = appState.ctx;
    if (!ctx || !ctx.store || ctx.plan.mode !== "generic") {
      showToast("内置示范定义不可修改，请新建空白副本或通用计划", { tone: "warn" });
      return;
    }
    var planCopy = JSON.parse(JSON.stringify(ctx.store.instance.plan));
    var d = createEmptyDraft({ source: "edit", editingInstanceId: ctx.id, focusSection: focusSection || "", plan: planCopy, dirty: false });
    d.stage = "preview";
    if (focusSection === "notebook") {
      d.plan.notebook = d.plan.notebook || { enabled: true, topics: [] };
      d.plan.notebook.enabled = true;
      d.dirty = true;
    }
    revalidateDraft(d);
    appState.draft = d;
    appState.overlayMode = "preview";
    render();
  }

  function handlePlanFileSelected(file) {
    if (file.size > P.MAX_TEMPLATE_BYTES) {
      showToast("文件太大（上限 512 KiB，当前 " + Math.ceil(file.size / 1024) + " KiB）", { tone: "danger", persist: true });
      return;
    }
    var capEpoch = appState.ctx ? appState.ctx.epoch : appState.epoch;
    var reader = new FileReader();
    reader.onload = function () {
      if ((appState.ctx ? appState.ctx.epoch : appState.epoch) !== capEpoch) return;
      var buf = reader.result;
      var text = "";
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(buf));
      } catch (e) {
        showToast("文件不是有效的 UTF-8 编码，请重新保存后再试", { tone: "danger", persist: true });
        return;
      }
      var isJsonExt = /\.json$/i.test(file.name || "");
      if (isJsonExt) {
        var dec = P.decodePlanFile(text);
        if (!dec.ok) {
          if (dec.isBackupFile) {
            openModal("这是个人备份，不是计划模板", "<p>这份文件包含个人学习记录。请去「从备份恢复」重新选择（不会自动覆盖现有计划）。</p>", [
              { label: "知道了", cls: "btn-primary" }
            ]);
          } else {
            showToast((dec.issues[0] && dec.issues[0].message) || "JSON 模板格式错误", { tone: "danger", persist: true });
          }
          return;
        }
        openDraftFromText(text, "file");
        return;
      }
      openDraftFromText(text, "file");
    };
    reader.readAsArrayBuffer(file);
  }

  function openPlanPicker() {
    if (isOperationBusy()) { showToast("当前操作完成后再切换", { tone: "warn" }); return; }
    if (appState.overlayMode === "onboarding" || appState.overlayMode === "preview") {
      tryLeaveOverlay(function () {
        refreshPlanListMeta().then(function () { appState.overlayMode = "picker"; render(); });
      });
      return;
    }
    refreshPlanListMeta().then(function () {
      appState.overlayMode = "picker";
      render();
    });
  }

  function renderOnboardingView() {
    var d = appState.draft || createEmptyDraft();
    var hasBack = hasActivePlan();
    var errIssues = (d.issues || []).filter(function (x) { return x.severity === "error"; });
    var issueHtml = errIssues.length > 0
      ? '<div class="plan-issues">' + errIssues.map(function (iss) {
          var fixBtn = iss.action === "goto_restore"
            ? '<button type="button" class="btn btn-secondary btn-xs" data-ov-action="open_restore">去从备份恢复</button>'
            : (iss.action === "tab_as_row"
                ? '<button type="button" class="btn btn-secondary btn-xs" data-ov-action="tab_as_row">把整行当任务</button>'
                : (iss.action === "allow_empty"
                    ? '<button type="button" class="btn btn-secondary btn-xs" data-ov-action="toggle_empty_go">只记时长，先不加任务</button>'
                    : ''));
          return '<div class="plan-issue-item is-error"><span class="plan-issue-msg">' + (iss.line ? ('第 ' + iss.line + ' 行：') : '') + esc(iss.message) + '</span>' + fixBtn + '</div>';
        }).join("") + '</div>'
      : '';

    return (
      '<div class="plan-start">' +
        '<section class="card">' +
          '<div class="card-header">' +
            '<div><h1 class="view-title" style="margin:0;">把要做的事粘进来，每行一件</h1><p class="view-sub" style="margin:4px 0 0;">从备忘录、聊天记录或 Markdown 直接粘贴，零门槛开始计时和打卡（完全离线）。</p></div>' +
            (hasBack ? '<button type="button" class="btn btn-ghost btn-sm" data-ov-action="cancel_overlay">返回当前计划</button>' : '') +
          '</div>' +
          '<textarea id="plan-raw-input" class="textarea plan-start-textarea" placeholder="示例：\n背完 30 个英语单词\n刷完高数第 3 章错题\n整理实验报告">' + esc(d.rawText) + '</textarea>' +
          issueHtml +
          '<div class="plan-start-actions">' +
            '<label class="field-row" style="cursor:pointer;font-size:13px;"><input id="chk-allow-empty" type="checkbox"' + (d.allowEmptyTasks ? ' checked' : '') + '><span>只记时长，先不加任务</span></label>' +
            '<div class="field-row">' +
              '<button id="btn-plan-preview" type="button" class="btn btn-primary">看一下安排</button>' +
            '</div>' +
          '</div>' +
          '<details class="details-box" data-fold="syntax-help" style="margin-top:6px;margin-bottom:0;">' +
            '<summary><span>可选标记写法（不写也能直接用）</span><span class="card-sub">分类、必做、截止日</span></summary>' +
            '<pre class="mono" style="margin:6px 0 0;font-size:12px;white-space:pre-wrap;color:var(--ink-muted);">' + esc(SAMPLE_SYNTAX_TEXT) + '</pre>' +
            '<button type="button" class="btn btn-ghost btn-xs" style="margin-top:6px;" data-ov-action="fill_sample">填入示例试试</button>' +
          '</details>' +
          '<div class="plan-start-secondary">' +
            '<button type="button" class="btn btn-secondary btn-sm" data-ov-action="pick_template_file">选队友发来的模板</button>' +
            '<button type="button" class="btn btn-secondary btn-sm" data-ov-action="preview_builtin">体验寒假示范</button>' +
            '<button type="button" class="btn btn-secondary btn-sm" data-ov-action="open_restore">从备份恢复</button>' +
            '<button type="button" class="btn btn-secondary btn-sm" data-ov-action="account_open">已有账号？登录找回计划</button>' +
            ((appState.planItems.length > 0 || (appState.probe && appState.probe.legacy.status === "present"))
              ? '<button type="button" class="btn btn-ghost btn-sm" data-ov-action="open_picker">查看已有计划</button>'
              : '') +
          '</div>' +
          (isAccountWorkspace()
            ? '<p class="muted" style="font-size:12px;margin:8px 0 0;">当前在账号工作区，创建的新计划将保存到这个账号并自动同步。</p>'
            : '') +
        '</section>' +
      '</div>'
    );
  }

  function renderPlanPreviewView() {
    var d = appState.draft;
    if (!d || !d.plan) return renderOnboardingView();
    var plan = d.plan;
    var days = P.daysInclusive(plan.start, plan.end);
    var daysVal = Number.isInteger(days) && days > 0 ? days : 1;
    var reqCount = (plan.tasks || []).filter(function (t) { return !!t.required; }).length;
    var errCount = d.issues.filter(function (x) { return x.severity === "error"; }).length;
    var warnCount = d.issues.filter(function (x) { return x.severity === "warning"; }).length;
    var isEditing = !!d.editingInstanceId;
    var isPastTemplate = !isEditing && P.isValidIsoDate(plan.end) && plan.end < d.frozenToday;

    // Issue list with one-click fixes
    var issuesHtml = d.issues.length > 0
      ? '<section class="card"><div class="card-header"><h2 class="card-title">' + (errCount > 0 ? ('还有 ' + errCount + ' 处要改') : ('有 ' + warnCount + ' 条提醒（可直接创建）')) + '</h2></div><div class="plan-issues">' +
          d.issues.map(function (iss, idx) {
            var fixHtml = "";
            if (iss.action === "extend_end" || iss.action === "extend_start") fixHtml = '<button type="button" class="btn btn-secondary btn-xs" data-ov-fix="' + idx + '">顺延计划范围</button>';
            else if (iss.action === "sync_target_from_tracks") fixHtml = '<button type="button" class="btn btn-secondary btn-xs" data-ov-fix="' + idx + '">按分类合计同步总目标</button>';
            else if (iss.action === "sync_target_from_periods") fixHtml = '<button type="button" class="btn btn-secondary btn-xs" data-ov-fix="' + idx + '">按阶段合计同步总目标</button>';
            else if (iss.action === "enable_notebook") fixHtml = '<button type="button" class="btn btn-secondary btn-xs" data-ov-fix="' + idx + '">开启错题本</button>';
            else if (iss.action === "skip_duplicate") fixHtml = '<button type="button" class="btn btn-secondary btn-xs" data-ov-fix="' + idx + '">跳过第 ' + iss.line + ' 行</button>';
            else if (iss.action === "h3_toggle") fixHtml = '<button type="button" class="btn btn-secondary btn-xs" data-ov-fix="' + idx + '">作为分类</button>';
            else if (iss.action === "fix_line_date") fixHtml = '<button type="button" class="btn btn-secondary btn-xs" data-ov-fix="' + idx + '">保留为文字</button>';
            else if (iss.action === "fix_required_rest") fixHtml = '<button type="button" class="btn btn-secondary btn-xs" data-ov-fix="' + idx + '">取消必做</button>';
            else if (iss.action === "tab_as_row") fixHtml = '<button type="button" class="btn btn-secondary btn-xs" data-ov-fix="' + idx + '">整行当任务</button>';
            return '<div class="plan-issue-item' + (iss.severity === "error" ? ' is-error' : '') + '">' +
              '<button type="button" class="btn btn-ghost btn-xs plan-issue-msg" style="text-align:left;justify-content:flex-start;" data-ov-jump-issue="' + idx + '">' +
                (iss.line ? ('[第 ' + iss.line + ' 行] ') : '') + esc(iss.message) +
              '</button>' + fixHtml + '</div>';
          }).join("") +
        '</div></section>'
      : '';

    // Paginated task rows (50/page)
    var totalTasks = (plan.tasks || []).length;
    var pageSize = 50;
    var totalPages = Math.max(1, Math.ceil(totalTasks / pageSize));
    if (d.taskPage >= totalPages) d.taskPage = totalPages - 1;
    var startIdx = d.taskPage * pageSize;
    var pageTasks = (plan.tasks || []).slice(startIdx, startIdx + pageSize);
    var selectedCount = Object.keys(d.selectedTaskIds).filter(function (k) { return d.selectedTaskIds[k]; }).length;
    var periodOpts = (plan.periods && plan.periods.length > 0)
      ? plan.periods.map(function (p) { return { id: p.id, name: p.name }; })
      : Array.from({ length: Math.min(Math.ceil(daysVal / 7), 52) }, function (_, i) { return { id: "auto_" + (i + 1), name: "第 " + (i + 1) + " 周" }; });

    var lineByTaskId = Object.create(null);
    var warnByTaskId = Object.create(null);
    (d.rows || []).forEach(function (r) {
      if (r.taskId) { lineByTaskId[r.taskId] = r.sourceLine; if (r.warning) warnByTaskId[r.taskId] = r.warning; }
    });

    var tasksHtml =
      '<section class="card">' +
        '<div class="card-header">' +
          '<h2 class="card-title">任务清单（' + totalTasks + ' 项 · ' + reqCount + ' 项必做）</h2>' +
          '<button type="button" class="btn btn-secondary btn-sm" data-ov-action="add_task">＋ 添加任务</button>' +
        '</div>' +
        (selectedCount > 0 ? (
          '<div class="field-row" style="margin-bottom:8px;padding:8px;background:var(--surface-2);border-radius:var(--radius-sm);">' +
            '<span class="badge badge-primary">已选 ' + selectedCount + ' 项</span>' +
            '<select id="batch-track-sel" class="select select-sm">' + plan.tracks.map(function (tr) { return '<option value="' + esc(tr.id) + '">' + esc(tr.name) + '</option>'; }).join("") + '</select>' +
            '<button type="button" class="btn btn-secondary btn-xs" data-ov-action="batch_track">批量改方向</button>' +
            '<select id="batch-period-sel" class="select select-sm"><option value="">随时可做</option>' + periodOpts.map(function (po) { return '<option value="' + esc(po.id) + '">' + esc(po.name) + '</option>'; }).join("") + '</select>' +
            '<button type="button" class="btn btn-secondary btn-xs" data-ov-action="batch_period">批量改阶段</button>' +
          '</div>'
        ) : '') +
        (totalTasks === 0
          ? '<div class="empty-state">当前没有任务（将按纯计时/节点模式创建），也可点上方「＋ 添加任务」。</div>'
          : '<div style="display:flex;flex-direction:column;gap:8px;">' + pageTasks.map(function (tk, offset) {
              var idx = startIdx + offset;
              var sl = lineByTaskId[tk.id];
              var wr = warnByTaskId[tk.id];
              var isExp = d.expandedTaskId === tk.id;
              return (
                '<div class="plan-row' + (wr ? ' has-warn' : '') + '" data-ov-task-idx="' + idx + '">' +
                  '<div class="plan-row-top">' +
                    '<input type="checkbox" data-ov-sel-task="' + esc(tk.id) + '"' + (d.selectedTaskIds[tk.id] ? ' checked' : '') + ' title="多选批量分配">' +
                    (sl ? '<span class="badge badge-mono">L' + sl + '</span>' : '<span class="badge badge-mono">#' + (idx + 1) + '</span>') +
                    '<input class="input input-sm plan-row-title" type="text" maxlength="160" data-ov-tk-field="' + idx + ':title" value="' + esc(tk.title) + '">' +
                    '<select class="select select-sm" data-ov-tk-field="' + idx + ':trackId">' +
                      plan.tracks.map(function (tr) { return '<option value="' + esc(tr.id) + '"' + (tk.trackId === tr.id ? ' selected' : '') + '>' + esc(tr.name) + '</option>'; }).join("") +
                    '</select>' +
                    '<label class="badge" style="cursor:pointer;"><input type="checkbox" data-ov-tk-field="' + idx + ':required"' + (tk.required ? ' checked' : '') + '> 必做</label>' +
                    '<button type="button" class="btn btn-ghost btn-xs" data-ov-tk-expand="' + esc(tk.id) + '">' + (isExp ? '收起' : '日期/阶段') + '</button>' +
                    '<button type="button" class="btn btn-ghost btn-xs" data-ov-tk-del="' + idx + '">删</button>' +
                  '</div>' +
                  (wr ? '<div class="muted" style="font-size:12px;color:var(--warn-text);">提示：' + esc(wr) + '</div>' : '') +
                  (isExp ? (
                    '<div class="plan-row-meta">' +
                      '<label>截止日 <input type="date" class="input input-sm mono" data-ov-tk-field="' + idx + ':due" value="' + esc(tk.due || "") + '"></label>' +
                      '<label>阶段 <select class="select select-sm" data-ov-tk-field="' + idx + ':periodId"><option value="">随时可做</option>' +
                        periodOpts.map(function (po) { return '<option value="' + esc(po.id) + '"' + (tk.periodId === po.id ? ' selected' : '') + '>' + esc(po.name) + '</option>'; }).join("") +
                      '</select></label>' +
                      '<label>估时 <input type="text" class="input input-sm mono" style="width:92px;" data-ov-tk-field="' + idx + ':estimateMinutes" value="' + esc(tk.estimateMinutes ? (tk.estimateMinutes + "分钟") : "") + '" placeholder="如 45 或 1h"></label>' +
                    '</div>'
                  ) : '') +
                '</div>'
              );
            }).join("") + '</div>') +
        (totalPages > 1 ? (
          '<div class="plan-pager">' +
            '<button type="button" class="btn btn-secondary btn-xs" data-ov-page="' + (d.taskPage - 1) + '"' + (d.taskPage <= 0 ? ' disabled' : '') + '>上一页</button>' +
            '<span class="mono" style="font-size:12px;">第 ' + (d.taskPage + 1) + ' / ' + totalPages + ' 页（共 ' + totalTasks + ' 项）</span>' +
            '<button type="button" class="btn btn-secondary btn-xs" data-ov-page="' + (d.taskPage + 1) + '"' + (d.taskPage >= totalPages - 1 ? ' disabled' : '') + '>下一页</button>' +
          '</div>'
        ) : '') +
      '</section>';

    // Layer 3: More arrangements (targets, buffer, tracks, periods, rest, events, notebook, timer presets)
    var moreOpen = !!(d.focusSection || (plan.events && plan.events.length) || (plan.notebook && plan.notebook.enabled) || plan.targetMinutes || plan.bufferMinutes);
    var moreHtml =
      '<details class="details-box" data-fold="ov-more"' + (moreOpen ? ' open' : '') + '>' +
        '<summary><span>更多安排（目标时长、分类、阶段、休息日、考试/节点、错题本、计时预设）</span></summary>' +
        '<div style="display:flex;flex-direction:column;gap:12px;margin-top:10px;">' +
          '<div class="grid-3" style="gap:8px;">' +
            '<label class="field-group"><span class="field-label">总目标时长（选填，如 10h 或 600）</span><input class="input input-sm mono" data-ov-root="targetMinutes" value="' + esc(plan.targetMinutes ? P.formatMinutesZh(plan.targetMinutes) : "") + '" placeholder="留空表示不设总目标"></label>' +
            '<label class="field-group"><span class="field-label">备用时间（选填，默认 0）</span><input class="input input-sm mono" data-ov-root="bufferMinutes" value="' + esc(plan.bufferMinutes ? P.formatMinutesZh(plan.bufferMinutes) : "") + '" placeholder="如 1h 或留空"></label>' +
            '<label class="field-group"><span class="field-label">计时预设（分钟，逗号隔开）</span><input class="input input-sm mono" data-ov-root="timerMinutes" value="' + esc((plan.timerMinutes || []).join(",")) + '" placeholder="如 25,50"></label>' +
          '</div>' +

          '<div class="settings-box">' +
            '<div class="card-header" style="margin-bottom:6px;"><strong style="font-size:13px;">学习方向（' + plan.tracks.length + ' 个）</strong><button type="button" class="btn btn-secondary btn-xs" data-ov-action="add_track">＋ 加方向</button></div>' +
            plan.tracks.map(function (tr, i) {
              return '<div class="field-row" style="margin-bottom:4px;">' +
                '<input type="color" value="' + esc(tr.color || "#68b0b8") + '" data-ov-tr="' + i + ':color" style="width:28px;height:28px;border:0;background:transparent;">' +
                '<input class="input input-sm" style="flex:1;" maxlength="24" data-ov-tr="' + i + ':name" value="' + esc(tr.name) + '">' +
                '<input class="input input-sm mono" style="width:105px;" data-ov-tr="' + i + ':targetMinutes" value="' + esc(tr.targetMinutes ? (tr.targetMinutes + "m") : "") + '" placeholder="方向目标(选填)">' +
                (plan.tracks.length > 1 ? '<button type="button" class="btn btn-ghost btn-xs" data-ov-tr-del="' + i + '">删</button>' : '') +
              '</div>';
            }).join("") +
          '</div>' +

          '<div class="settings-box">' +
            '<div class="card-header" style="margin-bottom:6px;"><strong style="font-size:13px;">阶段划分（' + (plan.periods.length ? ('自定义 ' + plan.periods.length + ' 段') : '自动按 7 天分周') + '）</strong>' +
              '<div class="field-row">' +
                '<button type="button" class="btn btn-secondary btn-xs" data-ov-action="add_period">＋ 加自定义阶段</button>' +
                (plan.periods.length > 0 ? '<button type="button" class="btn btn-ghost btn-xs" data-ov-action="clear_periods">改回自动分周</button>' : '') +
              '</div>' +
            '</div>' +
            plan.periods.map(function (p, i) {
              return '<div class="field-row" style="margin-bottom:4px;">' +
                '<input class="input input-sm" style="width:120px;" maxlength="40" data-ov-pd="' + i + ':name" value="' + esc(p.name) + '">' +
                '<input type="date" class="input input-sm mono" data-ov-pd="' + i + ':start" value="' + esc(p.start) + '">' +
                '<input type="date" class="input input-sm mono" data-ov-pd="' + i + ':end" value="' + esc(p.end) + '">' +
                '<input class="input input-sm mono" style="width:92px;" data-ov-pd="' + i + ':targetMinutes" value="' + esc(p.targetMinutes ? (p.targetMinutes + "m") : "") + '" placeholder="阶段目标">' +
                '<button type="button" class="btn btn-ghost btn-xs" data-ov-pd-del="' + i + '">删</button>' +
              '</div>';
            }).join("") +
          '</div>' +

          '<div class="settings-box">' +
            '<div class="card-header" style="margin-bottom:6px;"><strong style="font-size:13px;">休息日（' + (plan.rest || []).length + ' 段）</strong><button type="button" class="btn btn-secondary btn-xs" data-ov-action="add_rest">＋ 加休息日</button></div>' +
            (plan.rest || []).map(function (r, i) {
              return '<div class="field-row" style="margin-bottom:4px;">' +
                '<input type="date" class="input input-sm mono" data-ov-rs="' + i + ':start" value="' + esc(r.start) + '">' +
                '<input type="date" class="input input-sm mono" data-ov-rs="' + i + ':end" value="' + esc(r.end) + '">' +
                '<input class="input input-sm" style="width:96px;" maxlength="24" data-ov-rs="' + i + ':label" value="' + esc(r.label || "休息") + '">' +
                '<label class="badge" style="cursor:pointer;"><input type="checkbox" data-ov-rs="' + i + ':countStudy"' + (r.countStudy !== false ? ' checked' : '') + '> 自愿计入目标</label>' +
                '<button type="button" class="btn btn-ghost btn-xs" data-ov-rs-del="' + i + '">删</button>' +
              '</div>';
            }).join("") +
          '</div>' +

          '<div class="settings-box">' +
            '<div class="card-header" style="margin-bottom:6px;"><strong style="font-size:13px;">考试与里程碑节点（' + (plan.events || []).length + ' 项）</strong>' +
              '<div class="field-row"><button type="button" class="btn btn-secondary btn-xs" data-ov-action="add_exam">＋ 加考试</button><button type="button" class="btn btn-secondary btn-xs" data-ov-action="add_milestone">＋ 加节点</button></div>' +
            '</div>' +
            (plan.events || []).map(function (ev, i) {
              return '<div class="field-row" style="margin-bottom:4px;">' +
                '<span class="badge">' + (ev.type === "exam" ? "考试" : "节点") + '</span>' +
                '<input class="input input-sm" style="flex:1;min-width:120px;" maxlength="80" data-ov-ev="' + i + ':title" value="' + esc(ev.title) + '">' +
                '<input type="date" class="input input-sm mono" data-ov-ev="' + i + ':date" value="' + esc(ev.date) + '">' +
                (ev.type === "exam"
                  ? '<input type="number" class="input input-sm mono" style="width:76px;" min="1" max="1440" data-ov-ev="' + i + ':limitMinutes" value="' + esc(ev.limitMinutes || "") + '" placeholder="限时分">' +
                    '<input type="number" class="input input-sm mono" style="width:76px;" step="0.01" min="0.01" max="10000" data-ov-ev="' + i + ':maxScore" value="' + esc(ev.maxScore || "") + '" placeholder="满分">'
                  : '') +
                '<button type="button" class="btn btn-ghost btn-xs" data-ov-ev-del="' + i + '">删</button>' +
              '</div>';
            }).join("") +
          '</div>' +

          '<div class="settings-box">' +
            '<div class="card-header" style="margin-bottom:6px;">' +
              '<label class="field-row" style="cursor:pointer;"><input type="checkbox" id="ov-nb-enabled"' + (plan.notebook && plan.notebook.enabled ? ' checked' : '') + '><strong style="font-size:13px;">开启错题本</strong></label>' +
              (plan.notebook && plan.notebook.enabled ? '<button type="button" class="btn btn-secondary btn-xs" data-ov-action="add_nb_topic">＋ 加错题分类</button>' : '') +
            '</div>' +
            (plan.notebook && plan.notebook.enabled
              ? (plan.notebook.topics || []).map(function (tp, i) {
                  return '<div class="field-row" style="margin-bottom:4px;">' +
                    '<input class="input input-sm" style="flex:1;" maxlength="32" data-ov-nbt="' + i + '" value="' + esc(tp.name) + '">' +
                    '<button type="button" class="btn btn-ghost btn-xs" data-ov-nbt-del="' + i + '">删</button>' +
                  '</div>';
                }).join("")
              : '<div class="muted" style="font-size:12px;">开启后可单独记录错题，无需强制建考试。</div>') +
          '</div>' +
        '</div>' +
      '</details>';

    var topCard =
      '<section class="card">' +
        '<div class="grid-2" style="gap:10px;margin-bottom:10px;">' +
          '<label class="field-group"><span class="field-label">计划名称</span><input id="ov-plan-title" class="input input-sm" type="text" maxlength="60" value="' + esc(plan.title) + '"></label>' +
          '<div class="grid-3" style="gap:8px;">' +
            '<label class="field-group"><span class="field-label">开始日</span><input id="ov-plan-start" class="input input-sm mono" type="date" value="' + esc(plan.start) + '"></label>' +
            '<label class="field-group"><span class="field-label">结束日</span><input id="ov-plan-end" class="input input-sm mono" type="date" value="' + esc(plan.end) + '"></label>' +
            '<label class="field-group"><span class="field-label">共几天</span><input id="ov-plan-days" class="input input-sm mono" type="number" min="1" max="3650" value="' + daysVal + '"></label>' +
          '</div>' +
        '</div>' +
        (isPastTemplate
          ? '<div class="banner banner-warn" style="padding:8px 10px;"><div>这份模板的日期在过去（' + esc(plan.start + " – " + plan.end) + '）。</div><button type="button" class="btn btn-secondary btn-xs" data-ov-action="shift_to_today">从今天重新开始</button></div>'
          : '') +
      '</section>';

    var sideCard =
      '<aside class="plan-preview-side">' +
        '<section class="card">' +
          '<h2 class="card-title" style="margin-bottom:8px;">' + (isEditing ? '保存计划调整' : '确认安排') + '</h2>' +
          '<div class="muted" style="font-size:13px;line-height:1.65;margin-bottom:10px;">' +
            '<strong>' + esc(plan.title || "我的学习计划") + '</strong><br>' +
            esc(plan.start + " 至 " + plan.end) + '（共 ' + daysVal + ' 天）<br>' +
            totalTasks + ' 项任务 · ' + reqCount + ' 项必做 · ' + plan.tracks.length + ' 个方向' +
            (plan.targetMinutes ? ('<br>目标：' + esc(P.formatMinutesZh(plan.targetMinutes))) : '<br>目标时长：未设（随时可补）') +
          '</div>' +
          (d.persistError
            ? '<div class="banner banner-danger" style="padding:8px 10px;margin-bottom:8px;font-size:12.5px;">' + esc(d.persistError) + '</div>'
            : '') +
          '<p class="muted" style="font-size:12px;margin:0 0 8px;">' + (isEditing ? '保留原任务与记录编号；涉及已有数据的破坏性删除将提示新建空白副本。' : (isAccountWorkspace() ? '将保存到这个账号并纳入云同步，现有记录不变。' : '会新建一份本机计划，现有记录不变。')) + '</p>' +
          '<div class="plan-preview-confirm-bar" style="display:flex;flex-direction:column;gap:8px;">' +
            '<button id="btn-ov-commit" type="button" class="btn btn-primary"' + (errCount > 0 || d.stage === "saving" ? ' disabled' : '') + '>' +
              (d.stage === "saving" ? '正在保存…' : (isEditing ? '保存修改' : '创建并开始')) +
            '</button>' +
            (d.persistError
              ? '<button type="button" class="btn btn-secondary btn-sm" data-ov-action="export_draft_fallback">' + (errCount === 0 ? '下载当前有效模板' : '复制原文') + '</button>'
              : '') +
            (d.source === "text" ? '<button type="button" class="btn btn-secondary btn-sm" data-ov-action="back_to_input">返回修改原文</button>' : '') +
            '<button type="button" class="btn btn-ghost btn-sm" data-ov-action="cancel_overlay">取消</button>' +
          '</div>' +
        '</section>' +
      '</aside>';

    return (
      '<div class="plan-preview">' +
        '<div class="plan-preview-main">' + topCard + issuesHtml + tasksHtml + moreHtml + '</div>' +
        sideCard +
      '</div>'
    );
  }

  function renderBuiltinPreviewView() {
    var inAcc = isAccountWorkspace();
    var hasLegacy = !inAcc && !!(appState.probe && appState.probe.legacy && appState.probe.legacy.status === "present");
    var rev = P.getBuiltinRevision("route-b-140h") || "2026-12-26";
    return (
      '<div class="plan-start">' +
        '<section class="card">' +
          '<div class="card-header"><h1 class="view-title" style="margin:0;">2027 寒假 50 天示范（路线 B 修订版）</h1><span class="badge badge-mono">版本 ' + esc(rev) + '</span></div>' +
          '<p class="muted" style="margin:8px 0 12px;">这是原作者的工科竞赛寒假完整示范（<strong>2027-01-10 至 2027-02-28</strong>，不自动把历史日期移动到今年）：</p>' +
          '<ul class="phase-bullets" style="margin-bottom:14px;">' +
            '<li><strong>140 小时承诺 + 24 小时单列备用</strong>（蓝桥 70h + STM32 50h + 成图 14h + V2.0 ≤6h）</li>' +
            '<li><strong>专属模块与规则</strong>：1/31 模考 1 熔断判定、V2.0 6h 硬上限、春节 2/5–2/13 零强制、4 态能力验收、全年赛程与 GPA 红线</li>' +
            '<li><strong>严格隔离</strong>：新建空白副本拥有独立 ID，不继承原版个人飞书 6 表、群授权或本地题库</li>' +
          '</ul>' +
          '<div class="field-row">' +
            (hasLegacy
              ? '<button type="button" class="btn btn-primary" data-ov-action="open_legacy">打开原计划</button>' +
                '<button type="button" class="btn btn-secondary" data-ov-action="create_builtin_copy">新建空白进度副本</button>'
              : (inAcc
                  ? '<button type="button" class="btn btn-primary" data-ov-action="create_builtin_copy">在账号中新建空白示范副本</button>'
                  : '<button type="button" class="btn btn-primary" data-ov-action="create_builtin_copy">使用本机示范，新建空白副本</button>' +
                    '<button type="button" class="btn btn-secondary" data-ov-action="init_legacy_demo">建立原版示范存档</button>')) +
            '<button type="button" class="btn btn-ghost" data-ov-action="cancel_overlay">返回</button>' +
          '</div>' +
        '</section>' +
      '</div>'
    );
  }

  function renderPlanPickerView() {
    var inAccount = isAccountWorkspace();
    var accSnap = cloudRuntime.account ? cloudRuntime.account.inspect() : null;
    var signedIn = !!(accSnap && (accSnap.signedIn || accSnap.phase === "reauthRequired"));
    var syncSum = cloudRuntime.sync ? cloudRuntime.sync.getSummary() : null;
    // Spec 1.4 & 3.1: NEVER unconditionally mix guest legacy into account list (only show legacy in guest OR when explicitly linked to this owner!)
    var legacyLinkedHere = !!(inAccount && cloudRuntime.legacyLink && cloudRuntime.legacyLink.owner === cloudRuntime.owner && cloudRuntime.legacyLink.planId);
    var hasLegacy = !!(appState.probe && appState.probe.legacy && appState.probe.legacy.status === "present") && (!inAccount || legacyLinkedHere);
    var activeId = appState.ctx ? appState.ctx.id : "";
    var list = (appState.planItems || []).slice();
    // Sort: active first, then updatedAt desc, then id
    list.sort(function (a, b) {
      if (a.id === activeId) return -1;
      if (b.id === activeId) return 1;
      var ta = String(a.updatedAt || ""), tb = String(b.updatedAt || "");
      if (tb !== ta) return tb.localeCompare(ta);
      return a.id.localeCompare(b.id);
    });
    var titleCounts = Object.create(null);
    list.forEach(function (x) { titleCounts[x.title] = (titleCounts[x.title] || 0) + 1; });
    var storageLbl = (appState.repo && appState.repo.label) || "仅此浏览器";

    var accountToolbarHtml = signedIn
      ? ('<div class="account-toolbar">' +
           '<div class="account-toolbar-info">' +
             '<strong>' + esc(inAccount ? '账号计划' : '仅本机计划（游客）') + '</strong>' +
             '<span>' + esc(accSnap.emailMasked || '') + '</span>' +
             (!inAccount ? '<span class="badge">正在看本机计划</span>' : '') +
           '</div>' +
           '<div class="account-toolbar-actions">' +
             '<button type="button" class="btn btn-secondary btn-xs" data-ov-action="account_switch_space">' + (inAccount ? '切到仅本机计划' : '切回账号计划') + '</button>' +
             '<button id="cloud-sync-now" type="button" class="btn btn-secondary btn-xs" data-ov-action="account_sync"' + (syncSum && syncSum.state === "syncing" ? ' disabled' : '') + '>立即同步</button>' +
             '<button type="button" class="btn btn-secondary btn-xs" data-ov-action="account_import_local">从本机加入</button>' +
             '<button type="button" class="btn btn-ghost btn-xs" data-ov-action="account_open">账号与同步</button>' +
           '</div>' +
         '</div>')
      : ('<div class="account-toolbar">' +
           '<div class="account-toolbar-info"><span>仅保存在这台设备 · 登录后可换设备继续</span></div>' +
           '<div class="account-toolbar-actions">' +
             '<button type="button" class="btn btn-secondary btn-xs" data-ov-action="account_open">登录同步</button>' +
           '</div>' +
         '</div>');

    var rowsHtml = "";
    if (hasLegacy) {
      var legCloudPid = legacyLinkedHere ? cloudRuntime.legacyLink.planId : "";
      var legCloudSt = legCloudPid && syncSum && syncSum.plans ? syncSum.plans[legCloudPid] : null;
      rowsHtml +=
        '<div class="plan-picker-item' + (activeId === "legacy" ? ' is-active' : '') + '">' +
          '<div class="plan-picker-info">' +
            '<div class="plan-picker-title">2027 寒假学习计划 <span class="song-seal song-seal-xs">丙午</span>' +
              (activeId === "legacy" ? '<span class="badge badge-primary">当前</span>' : '') +
              '<span class="badge">' + (legacyLinkedHere ? '原版（已关联同步）' : '原版存档') + '</span>' +
            '</div>' +
            '<div class="plan-picker-sub"><span>2027-01-10 至 2027-02-28</span><span>保留个人 6 表同步与全部专属规则</span>' +
              (legCloudPid ? ('<span class="cloud-plan-tag" data-cloud-plan="' + esc(legCloudPid) + '"></span>') : '') +
            '</div>' +
          '</div>' +
          '<div class="field-row">' +
            '<button type="button" class="btn btn-primary btn-sm" data-pick-open="legacy">' + (activeId === "legacy" ? '继续使用' : '打开') + '</button>' +
            (legCloudSt && legCloudSt.state === "conflict" ? '<button type="button" class="btn btn-secondary btn-sm" data-cloud-resolve="' + esc(legCloudPid) + '">处理不同的记录</button>' : '') +
            '<button type="button" class="btn btn-secondary btn-sm" data-pick-tpl="legacy">导出纯模板</button>' +
          '</div>' +
        '</div>';
    }

    list.forEach(function (item) {
      // Hide frozen duplicate disk instance when legacy is linked to the same planId on this computer (Spec 3.3 #3)
      if (legacyLinkedHere && item.id === cloudRuntime.legacyLink.planId) return;
      var tail = titleCounts[item.title] > 1 ? (" #" + item.id.slice(-4)) : "";
      var pCloudSt = inAccount && syncSum && syncSum.plans ? syncSum.plans[item.id] : null;
      rowsHtml +=
        '<div class="plan-picker-item' + (activeId === item.id ? ' is-active' : '') + (item.damaged ? ' is-damaged' : '') + '">' +
          '<div class="plan-picker-info">' +
            '<div class="plan-picker-title">' + esc(item.title + tail) +
              (activeId === item.id ? '<span class="badge badge-primary">当前</span>' : '') +
              (item.mode === "builtin" ? '<span class="badge">示范副本</span>' : '') +
              (item.damaged ? '<span class="badge badge-danger">文件损坏</span>' : '') +
            '</div>' +
            '<div class="plan-picker-sub">' +
              (item.start && item.end ? ('<span>' + esc(item.start + " 至 " + item.end) + '</span>') : '') +
              '<span>' + esc(storageLbl) + '</span>' +
              (item.updatedAt ? ('<span>最近修改：' + esc(formatShortTime(item.updatedAt)) + '</span>') : '') +
              (inAccount ? ('<span class="cloud-plan-tag" data-cloud-plan="' + esc(item.id) + '"></span>') : '') +
            '</div>' +
          '</div>' +
          '<div class="field-row">' +
            (!item.damaged ? '<button type="button" class="btn btn-primary btn-sm" data-pick-open="' + esc(item.id) + '">' + (activeId === item.id ? '继续使用' : '打开') + '</button>' : '') +
            (pCloudSt && pCloudSt.state === "conflict" ? '<button type="button" class="btn btn-secondary btn-sm" data-cloud-resolve="' + esc(item.id) + '">处理不同的记录</button>' : '') +
            (!item.damaged && item.mode === "generic" ? '<button type="button" class="btn btn-secondary btn-sm" data-pick-tpl="' + esc(item.id) + '">导出纯模板</button>' : '') +
            (item.hasPreReset ? '<button type="button" class="btn btn-ghost btn-sm" data-pick-prereset="' + esc(item.id) + '">恢复前一份进度</button>' : '') +
          '</div>' +
        '</div>';
    });

    return (
      '<div class="plan-start">' +
        '<section class="card">' +
          '<div class="card-header">' +
            '<div><h1 class="view-title" style="margin:0;">我的学习计划</h1><p class="view-sub" style="margin:4px 0 0;">每份计划独立保存，互不干扰。首版不做物理删除以防误删。</p></div>' +
            (hasActivePlan() ? '<button type="button" class="btn btn-ghost btn-sm" data-ov-action="cancel_overlay">返回当前计划</button>' : '') +
          '</div>' +
          accountToolbarHtml +
          (cloudRuntime.libraryWarning ? '<div class="banner banner-warn" style="margin-bottom:10px;">' + esc(cloudRuntime.libraryWarning) + '</div>' : '') +
          (cloudRuntime.portNotice ? '<div class="banner banner-warn" style="margin-bottom:10px;">' + esc(cloudRuntime.portNotice) + '</div>' : '') +
          '<div class="field-row" style="margin-bottom:12px;">' +
            '<button type="button" class="btn btn-primary btn-sm" data-ov-action="start_new">＋ 新建计划</button>' +
            '<button type="button" class="btn btn-secondary btn-sm" data-ov-action="pick_template_file">导入模板文件</button>' +
            '<button type="button" class="btn btn-secondary btn-sm" data-ov-action="preview_builtin">体验寒假示范</button>' +
            '<button type="button" class="btn btn-secondary btn-sm" data-ov-action="open_restore">从备份恢复</button>' +
          '</div>' +
          '<div class="plan-picker">' + (rowsHtml || '<div class="empty-state">还没有已保存的计划，点上方「＋ 新建计划」立刻开始。</div>') + '</div>' +
        '</section>' +
      '</div>'
    );
  }

  function commitPlanDraft() {
    var d = appState.draft;
    if (!d || !d.plan || d.stage === "saving") return;
    revalidateDraft(d);
    if (d.issues.some(function (x) { return x.severity === "error"; })) {
      render();
      showToast("请先解决标红的错误项", { tone: "danger" });
      return;
    }
    var val = P.validatePlan(d.plan, { lineMap: d.lineMap });
    if (!val.ok || !val.plan) {
      d.issues = val.issues;
      render();
      return;
    }

    if (appState.probe && appState.probe.host && appState.probe.host.legacyBackendOutdated) {
      d.persistError = "请先重启更新后的电脑服务（当前旧后端不支持多计划接口），或点击下方导出纯模板。";
      render();
      return;
    }
    if (!appState.repo || appState.repo.readOnlyUnavailable) {
      d.persistError = "此环境无法保存进度，原计划未变。可点击下方下载纯模板。";
      render();
      return;
    }

    // Edit-in-place impact check (Spec 3.5)
    if (d.editingInstanceId && appState.ctx && appState.ctx.id === d.editingInstanceId) {
      var impact = S.assessPlanEditImpact(appState.ctx.plan, val.plan, appState.ctx.store.state);
      if (!impact.safeInPlace) {
        openModal(
          "这些调整会影响已有学习记录",
          '<p style="margin:0 0 8px;">为防静默截断或改写历史数据，检测到以下影响：</p><ul class="phase-bullets">' +
            impact.impacts.map(function (m) { return '<li>' + esc(m) + '</li>'; }).join("") +
          '</ul><p class="muted" style="margin:8px 0 0;">首版不覆盖历史，请按新安排新建一份空白副本，或返回修改。</p>',
          [
            { label: "返回修改", cls: "btn-secondary", defaultFocus: true },
            { label: "按新安排建空白副本", cls: "btn-primary", onClick: function () {
              d.editingInstanceId = null;
              commitCreateNewInstance(d, val.plan, true);
            }}
          ]
        );
        return;
      }
      d.stage = "saving";
      d.persistError = "";
      render();
      var nextComp = P.compilePlan(val.plan, appState.ctx.permissions);
      appState.ctx.store.updatePlanDefinition(val.plan, nextComp).then(function (r) {
        if (r && r.ok) {
          appState.draft = null;
          appState.overlayMode = "";
          refreshPlanListMeta();
          render();
          showToast("已保存计划安排", { tone: "ok" });
        } else {
          d.stage = "preview";
          d.persistError = (r && r.message) || "还没保存成功，原计划没变。";
          render();
        }
      });
      return;
    }

    // Duplicate plan check on new creation (Spec 3.5)
    var newSig = P.canonicalPlanSignature(val.plan);
    var dupChecks = (appState.planItems || []).filter(function (x) { return !x.damaged && x.mode === "generic"; });
    Promise.all(dupChecks.map(function (item) {
      return appState.repo.read(item.id).then(function (inst) {
        return { id: item.id, title: item.title, sig: P.canonicalPlanSignature(inst.plan) };
      }).catch(function () { return null; });
    })).then(function (loaded) {
      var exact = loaded.find(function (x) { return x && x.sig === newSig; });
      if (exact) {
        openModal(
          "已有这份计划",
          '<p>本机已经有一份内容完全相同的计划「<strong>' + esc(exact.title) + '</strong>」。要打开原进度还是重新开始一份空白计划？</p>',
          [
            { label: "打开原进度", cls: "btn-primary", defaultFocus: true, onClick: function () {
              appState.draft = null;
              appState.overlayMode = "";
              requestSwitch(exact.id);
            }},
            { label: "重新开始（新建空白副本）", cls: "btn-secondary", onClick: function () {
              commitCreateNewInstance(d, val.plan, true);
            }}
          ]
        );
        return;
      }
      commitCreateNewInstance(d, val.plan, false);
    });
  }

  function commitCreateNewInstance(d, validatedPlan, skipDup) {
    d.stage = "saving";
    d.persistError = "";
    render();
    var existingSet = Object.create(null);
    (appState.planItems || []).forEach(function (x) { existingSet[x.id] = true; });
    var built = S.buildNewInstance(validatedPlan, existingSet);
    // Reuse stable pendingInstanceId across retries / double-clicks so only ONE instance is ever created!
    if (d.pendingInstanceId) built.instance.id = d.pendingInstanceId;
    else d.pendingInstanceId = built.instance.id;

    appState.repo.create(built.instance).then(function () {
      var createdId = built.instance.id;
      appState.draft = null;
      appState.overlayMode = "";
      refreshPlanListMeta().then(function () {
        requestSwitch(createdId).then(function () {
          showToast("计划已创建，可以开始学习了", { tone: "ok" });
        });
      });
    }).catch(function (err) {
      if (err && err.code === "CONFLICT" && d.pendingInstanceId) {
        // Previous timeout actually succeeded -> activate that instance cleanly!
        var cid = d.pendingInstanceId;
        appState.draft = null;
        appState.overlayMode = "";
        refreshPlanListMeta().then(function () { requestSwitch(cid); });
        return;
      }
      d.stage = "preview";
      d.persistError = "还没保存成功，原计划没变。" + ((err && err.message) ? ("（" + err.message + "）") : "");
      render();
    });
  }

  function createBuiltinCopyAndSwitch() {
    if (!appState.repo || appState.repo.readOnlyUnavailable) {
      showToast("此环境无法保存新计划，请先检查本地服务或浏览器存储", { tone: "danger", persist: true });
      return;
    }
    var refPlan = {
      kind: "study-plan",
      schemaVersion: 1,
      mode: "builtin",
      templateId: "route-b-140h",
      revision: P.getBuiltinRevision("route-b-140h") || "2026-12-26"
    };
    var existingSet = Object.create(null);
    (appState.planItems || []).forEach(function (x) { existingSet[x.id] = true; });
    var built = S.buildNewInstance(refPlan, existingSet);
    appState.repo.create(built.instance).then(function () {
      appState.overlayMode = "";
      refreshPlanListMeta().then(function () {
        requestSwitch(built.instance.id);
        showToast("已新建独立的寒假示范空白副本（不连接个人 6 表）", { tone: "ok" });
      });
    }).catch(function (err) {
      showToast((err && err.message) || "创建示范副本失败", { tone: "danger", persist: true });
    });
  }

  function applyDraftFix(idx) {
    var d = appState.draft;
    if (!d || !d.issues[idx]) return;
    var iss = d.issues[idx];
    var p = d.plan;
    if (iss.action === "tab_as_row") {
      d.parserOpts.tabAsSingleRow = true;
      parseRawIntoDraft(d);
    } else if (iss.action === "skip_duplicate" && iss.line) {
      d.parserOpts.skipDuplicateLines[iss.line] = true;
      parseRawIntoDraft(d);
    } else if (iss.action === "h3_toggle" && iss.line) {
      d.parserOpts.h3Modes[iss.line] = "track";
      parseRawIntoDraft(d);
    } else if (iss.action === "fix_line_date" && iss.line) {
      d.parserOpts.dateLiteralLines[iss.line] = true;
      parseRawIntoDraft(d);
    } else if (p && iss.action === "extend_end") {
      var mEnd = /^\/tasks\/(\d+)/.exec(iss.path || "");
      if (mEnd && p.tasks[Number(mEnd[1])] && p.tasks[Number(mEnd[1])].due) p.end = p.tasks[Number(mEnd[1])].due;
      revalidateDraft(d);
    } else if (p && iss.action === "extend_start") {
      var mStart = /^\/tasks\/(\d+)/.exec(iss.path || "");
      if (mStart && p.tasks[Number(mStart[1])] && p.tasks[Number(mStart[1])].due) p.start = p.tasks[Number(mStart[1])].due;
      revalidateDraft(d);
    } else if (p && iss.action === "sync_target_from_tracks") {
      var sumT = (p.tracks || []).reduce(function (a, x) { return a + (Number(x.targetMinutes) || 0); }, 0);
      if (sumT > 0) p.targetMinutes = sumT;
      revalidateDraft(d);
    } else if (p && iss.action === "sync_target_from_periods") {
      var sumP = (p.periods || []).reduce(function (a, x) { return a + (Number(x.targetMinutes) || 0); }, 0);
      if (sumP > 0) p.targetMinutes = sumP;
      revalidateDraft(d);
    } else if (p && iss.action === "enable_notebook") {
      p.notebook.enabled = true;
      revalidateDraft(d);
    } else if (p && iss.action === "fix_required_rest") {
      var mReq = /^\/tasks\/(\d+)/.exec(iss.path || "");
      if (mReq && p.tasks[Number(mReq[1])]) p.tasks[Number(mReq[1])].required = false;
      revalidateDraft(d);
    }
    d.dirty = true;
    render();
  }

  function handleOverlayClick(e) {
    var t = e.target;
    var d = appState.draft;

    // Account & Cloud Sync overlay actions (MUST run BEFORE any draft-dependent early returns! Spec 4.1)
    var cloudResBtn = t.closest("[data-cloud-resolve]");
    if (cloudResBtn) {
      openSyncConflict(cloudResBtn.getAttribute("data-cloud-resolve"), cloudResBtn);
      return true;
    }
    var preAct = t.closest("[data-ov-action]");
    if (preAct) {
      var paName = preAct.getAttribute("data-ov-action");
      if (paName === "account_open") { openAccountModal(null, preAct); return true; }
      if (paName === "account_sync") { triggerManualCloudSync(); return true; }
      if (paName === "account_import_local") { openAccountModal("import_local", preAct); return true; }
      if (paName === "account_switch_space") {
        switchWorkspace(isAccountWorkspace() ? "guest" : "account");
        return true;
      }
    }

    // Legacy recovery / origin actions
    var legPick = t.closest("[data-legacy-pick]");
    if (legPick) {
      var src = legPick.getAttribute("data-legacy-pick");
      var leg = appState.probe.legacy;
      var bakDisk = S.createLegacyConflictBackup("disk", leg.diskRawText || JSON.stringify(leg.diskRawObj));
      var bakLocal = S.createLegacyConflictBackup("local", leg.localRawText || JSON.stringify(leg.localRawObj));
      if (!bakDisk.ok || !bakLocal.ok) {
        showToast("无法写入冲突保护快照（空间不足），已中止覆盖，请先点击下载原文", { tone: "danger", persist: true });
        return true;
      }
      leg.effectiveRawObj = src === "disk" ? leg.diskRawObj : leg.localRawObj;
      leg.effectiveSource = src;
      leg.status = "present";
      leg.originInfo = S.inspectLegacyOrigin(leg.effectiveRawObj);
      loadAndActivateTarget("legacy").then(function () {
        if (src === "local" && store && store.isLegacy) store.mutate(function () {});
        showToast("已按所选基准打开，并保留双方原文快照", { tone: "ok" });
      });
      return true;
    }
    var legDl = t.closest("[data-legacy-dl]");
    if (legDl) {
      var which = legDl.getAttribute("data-legacy-dl");
      var leg2 = appState.probe.legacy;
      var rawOut = which === "disk" ? leg2.diskRawText : (which === "local" ? leg2.localRawText : JSON.stringify(leg2.effectiveRawObj, null, 2));
      if (rawOut) triggerDownloadFile("legacy_" + which + "_" + S.todayIso() + ".json", rawOut);
      return true;
    }
    if (t.closest("[data-legacy-retry]")) { bootWorkbench(); return true; }
    var legOrig = t.closest("[data-legacy-origin]");
    if (legOrig) {
      var chosen = legOrig.getAttribute("data-legacy-origin");
      S.saveLegacyOriginChoice(chosen);
      appState.probe.legacy.originInfo.templateKey = chosen;
      appState.probe.legacy.originInfo.status = chosen === "custom" ? "custom" : "builtin";
      loadAndActivateTarget("legacy");
      return true;
    }

    // Plan picker actions
    var pickOpen = t.closest("[data-pick-open]");
    if (pickOpen) {
      var pid = pickOpen.getAttribute("data-pick-open");
      appState.overlayMode = "";
      requestSwitch(pid);
      return true;
    }
    var pickTpl = t.closest("[data-pick-tpl]");
    if (pickTpl) {
      var tid = pickTpl.getAttribute("data-pick-tpl");
      if (tid === "legacy") { exportPlanTemplateFlow({ mode: "builtin" }); return true; }
      appState.repo.read(tid).then(function (inst) { exportPlanTemplateFlow(inst.plan); });
      return true;
    }
    var pickPre = t.closest("[data-pick-prereset]");
    if (pickPre) {
      var prid = pickPre.getAttribute("data-pick-prereset");
      appState.repo.readPreReset(prid).then(function (oldInst) {
        var existingSet = Object.create(null);
        (appState.planItems || []).forEach(function (x) { existingSet[x.id] = true; });
        var built = S.buildNewInstance(oldInst.plan, existingSet, oldInst.progress);
        return appState.repo.create(built.instance).then(function () {
          refreshPlanListMeta().then(function () {
            appState.overlayMode = "";
            requestSwitch(built.instance.id);
            showToast("已将重置前进度另存为新副本并打开", { tone: "ok" });
          });
        });
      }).catch(function () { showToast("未能读取重置前副本", { tone: "danger" }); });
      return true;
    }

    // Onboarding & Preview actions
    if (t.id === "btn-plan-preview" && d) {
      if ($("plan-raw-input")) d.rawText = $("plan-raw-input").value;
      if ($("chk-allow-empty")) d.allowEmptyTasks = !!$("chk-allow-empty").checked;
      var changed = d.lastParsedRaw !== null && d.lastParsedRaw !== d.rawText;
      if (d.plan && !changed) {
        d.stage = "preview";
        appState.overlayMode = "preview";
        render();
        return true;
      }
      if (d.plan && changed) {
        openModal("重新识别原文吗？", "<p>重新识别会替换你在预览里的调整。</p>", [
          { label: "保留预览调整", cls: "btn-secondary", onClick: function () { d.rawText = d.lastParsedRaw; d.stage = "preview"; appState.overlayMode = "preview"; render(); } },
          { label: "重新识别", cls: "btn-primary", onClick: function () {
            var r2 = parseRawIntoDraft(d);
            if (!r2.isBuiltin && d.plan) { d.stage = "preview"; appState.overlayMode = "preview"; }
            render();
          }}
        ]);
        return true;
      }
      var r = parseRawIntoDraft(d);
      if (r.isBuiltin) return true;
      if (d.plan) { d.stage = "preview"; appState.overlayMode = "preview"; }
      render();
      return true;
    }

    if (t.id === "btn-ov-commit") { commitPlanDraft(); return true; }

    var fixBtn = t.closest("[data-ov-fix]");
    if (fixBtn) { applyDraftFix(parseInt(fixBtn.getAttribute("data-ov-fix"), 10)); return true; }

    var jumpIss = t.closest("[data-ov-jump-issue]");
    if (jumpIss && d) {
      var ii = d.issues[parseInt(jumpIss.getAttribute("data-ov-jump-issue"), 10)];
      if (ii && ii.path) {
        var tm = /^\/tasks\/(\d+)/.exec(ii.path);
        if (tm) {
          var tIdx = Number(tm[1]);
          d.taskPage = Math.floor(tIdx / 50);
          if (d.plan && d.plan.tasks[tIdx]) d.expandedTaskId = d.plan.tasks[tIdx].id;
          render();
          var rowEl = $("view-root").querySelector('[data-ov-task-idx="' + tIdx + '"] input');
          if (rowEl) { rowEl.scrollIntoView({ block: "center" }); rowEl.focus(); }
        } else if (ii.path === "/title" && $("ov-plan-title")) $("ov-plan-title").focus();
        else if (ii.path === "/start" && $("ov-plan-start")) $("ov-plan-start").focus();
        else if (ii.path === "/end" && $("ov-plan-end")) $("ov-plan-end").focus();
      }
      return true;
    }

    var pageBtn = t.closest("[data-ov-page]");
    if (pageBtn && d) { d.taskPage = parseInt(pageBtn.getAttribute("data-ov-page"), 10); render(); return true; }

    var expTk = t.closest("[data-ov-tk-expand]");
    if (expTk && d) { var tid2 = expTk.getAttribute("data-ov-tk-expand"); d.expandedTaskId = d.expandedTaskId === tid2 ? null : tid2; render(); return true; }

    var delTk = t.closest("[data-ov-tk-del]");
    if (delTk && d && d.plan) { d.plan.tasks.splice(parseInt(delTk.getAttribute("data-ov-tk-del"), 10), 1); d.dirty = true; revalidateDraft(d); render(); return true; }

    var delTr = t.closest("[data-ov-tr-del]");
    if (delTr && d && d.plan && d.plan.tracks.length > 1) { d.plan.tracks.splice(parseInt(delTr.getAttribute("data-ov-tr-del"), 10), 1); d.dirty = true; revalidateDraft(d); render(); return true; }
    var delPd = t.closest("[data-ov-pd-del]");
    if (delPd && d && d.plan) { d.plan.periods.splice(parseInt(delPd.getAttribute("data-ov-pd-del"), 10), 1); d.dirty = true; revalidateDraft(d); render(); return true; }
    var delRs = t.closest("[data-ov-rs-del]");
    if (delRs && d && d.plan) { d.plan.rest.splice(parseInt(delRs.getAttribute("data-ov-rs-del"), 10), 1); d.dirty = true; revalidateDraft(d); render(); return true; }
    var delEv = t.closest("[data-ov-ev-del]");
    if (delEv && d && d.plan) { d.plan.events.splice(parseInt(delEv.getAttribute("data-ov-ev-del"), 10), 1); d.dirty = true; revalidateDraft(d); render(); return true; }
    var delNbt = t.closest("[data-ov-nbt-del]");
    if (delNbt && d && d.plan) { d.plan.notebook.topics.splice(parseInt(delNbt.getAttribute("data-ov-nbt-del"), 10), 1); d.dirty = true; revalidateDraft(d); render(); return true; }

    var act = t.closest("[data-ov-action]");
    if (!act) return false;
    var aName = act.getAttribute("data-ov-action");

    if (aName === "start_new") { startNewPlanFlow(false); return true; }
    if (aName === "open_picker") { openPlanPicker(); return true; }
    if (aName === "pick_template_file") { $("file-plan-import").value = ""; $("file-plan-import").click(); return true; }
    if (aName === "open_restore") { $("file-import").value = ""; $("file-import").click(); return true; }
    if (aName === "preview_builtin") { appState.overlayMode = "preview_builtin"; render(); return true; }
    if (aName === "open_legacy") { appState.overlayMode = ""; requestSwitch("legacy"); return true; }
    if (aName === "create_builtin_copy") { createBuiltinCopyAndSwitch(); return true; }
    if (aName === "init_legacy_demo") {
      var rawDef = P.getBuiltinRouteB();
      var comp = P.compileRouteB(rawDef, { isLegacy: true, diskAvailable: !!(appState.probe && appState.probe.host.diskAvailable) });
      var ls = new S.LegacyStore({ definition: rawDef, diskAvailable: !!(appState.probe && appState.probe.host.diskAvailable), diskExists: false });
      ls.mutate(function () {});
      if (appState.probe) { appState.probe.legacy.status = "present"; appState.probe.legacy.effectiveRawObj = ls.state; }
      activateContext(ls, comp, "legacy");
      showToast("已建立原版寒假示范存档", { tone: "ok" });
      return true;
    }
    if (aName === "cancel_overlay") {
      if (hasActivePlan()) tryLeaveOverlay(function () { appState.overlayMode = ""; render(); });
      else { appState.draft = null; appState.overlayMode = (appState.planItems.length > 0 || (appState.probe && appState.probe.legacy.status === "present")) ? "picker" : "onboarding"; render(); }
      return true;
    }
    if (aName === "fill_sample" && d) { d.rawText = SAMPLE_SYNTAX_TEXT; d.dirty = true; render(); return true; }
    if (aName === "tab_as_row" && d) { d.parserOpts.tabAsSingleRow = true; parseRawIntoDraft(d); if (d.plan) { d.stage = "preview"; appState.overlayMode = "preview"; } render(); return true; }
    if (aName === "toggle_empty_go" && d) { d.allowEmptyTasks = true; parseRawIntoDraft(d); if (d.plan) { d.stage = "preview"; appState.overlayMode = "preview"; } render(); return true; }
    if (aName === "back_to_input" && d) { d.stage = "input"; appState.overlayMode = "onboarding"; render(); return true; }
    if (aName === "export_draft_fallback" && d) {
      var valF = d.plan ? P.validatePlan(d.plan) : { ok: false };
      if (valF.ok && valF.plan) exportPlanTemplateFlow(valF.plan);
      else copyTextWithFeedback(d.rawText || "", "已复制原始清单文字", "原文");
      return true;
    }
    if (aName === "shift_to_today" && d && d.plan) {
      var diff = P.diffIsoDays(d.plan.start, d.frozenToday);
      if (Number.isInteger(diff) && diff !== 0) { d.plan = P.shiftPlanDates(d.plan, diff); d.dirty = true; revalidateDraft(d); render(); }
      return true;
    }
    if (aName === "add_task" && d && d.plan) {
      d.plan.tasks.push({ id: nextSeqId(d.plan.tasks, "t"), title: "新任务", trackId: d.plan.tracks[0].id, required: false });
      d.dirty = true; revalidateDraft(d); render(); return true;
    }
    if (aName === "batch_track" && d && d.plan && $("batch-track-sel")) {
      var btId = $("batch-track-sel").value;
      d.plan.tasks.forEach(function (tk) { if (d.selectedTaskIds[tk.id]) tk.trackId = btId; });
      d.selectedTaskIds = Object.create(null); d.dirty = true; revalidateDraft(d); render(); return true;
    }
    if (aName === "batch_period" && d && d.plan && $("batch-period-sel")) {
      var bpId = $("batch-period-sel").value || null;
      d.plan.tasks.forEach(function (tk) { if (d.selectedTaskIds[tk.id]) tk.periodId = bpId; });
      d.selectedTaskIds = Object.create(null); d.dirty = true; revalidateDraft(d); render(); return true;
    }
    if (aName === "add_track" && d && d.plan) {
      var trId = nextSeqId(d.plan.tracks, "c");
      d.plan.tracks.push({ id: trId, name: "方向 " + (d.plan.tracks.length + 1), color: P.DEFAULT_TRACK_COLORS[d.plan.tracks.length % P.DEFAULT_TRACK_COLORS.length] });
      d.dirty = true; revalidateDraft(d); render(); return true;
    }
    if (aName === "add_period" && d && d.plan) {
      var lastP = d.plan.periods[d.plan.periods.length - 1];
      var ps = lastP ? P.addIsoDays(lastP.end, 1) : d.plan.start;
      if (ps > d.plan.end) ps = d.plan.end;
      d.plan.periods.push({ id: nextSeqId(d.plan.periods, "p"), name: "阶段 " + (d.plan.periods.length + 1), start: ps, end: d.plan.end });
      d.dirty = true; revalidateDraft(d); render(); return true;
    }
    if (aName === "clear_periods" && d && d.plan) {
      d.plan.periods = [];
      d.plan.tasks.forEach(function (tk) { if (tk.periodId && tk.periodId.indexOf("auto_") !== 0) tk.periodId = null; });
      d.dirty = true; revalidateDraft(d); render(); return true;
    }
    if (aName === "add_rest" && d && d.plan) {
      d.plan.rest.push({ start: d.plan.end, end: d.plan.end, label: "休息", countStudy: true });
      d.dirty = true; revalidateDraft(d); render(); return true;
    }
    if (aName === "add_exam" && d && d.plan) {
      d.plan.events.push({ id: nextSeqId(d.plan.events, "e"), type: "exam", title: "模拟测验", date: d.plan.end, trackId: d.plan.tracks[0].id });
      d.dirty = true; revalidateDraft(d); render(); return true;
    }
    if (aName === "add_milestone" && d && d.plan) {
      d.plan.events.push({ id: nextSeqId(d.plan.events, "e"), type: "milestone", title: "阶段节点", date: d.plan.end });
      d.dirty = true; revalidateDraft(d); render(); return true;
    }
    if (aName === "add_nb_topic" && d && d.plan) {
      d.plan.notebook.enabled = true;
      d.plan.notebook.topics.push({ id: nextSeqId(d.plan.notebook.topics, "k"), name: "分类 " + (d.plan.notebook.topics.length + 1) });
      d.dirty = true; revalidateDraft(d); render(); return true;
    }
    return false;
  }

  function handleOverlayInput(e) {
    var d = appState.draft;
    if (!d) return false;
    if (e.target.id === "plan-raw-input") { d.rawText = e.target.value; d.dirty = true; return true; }
    return false;
  }

  function handleOverlayChange(e) {
    var d = appState.draft;
    if (!d) return false;
    var el = e.target;
    if (el.id === "chk-allow-empty") { d.allowEmptyTasks = !!el.checked; return true; }
    if (!d.plan) return false;
    var p = d.plan;

    if (el.id === "ov-plan-title") { p.title = el.value; d.dirty = true; revalidateDraft(d); render(); return true; }
    if (el.id === "ov-plan-start" || el.id === "ov-plan-end" || el.id === "ov-plan-days") {
      var oldStart = p.start, oldEnd = p.end;
      var oldDays = P.daysInclusive(oldStart, oldEnd) || 1;
      var newStart = oldStart, newEnd = oldEnd;
      if (el.id === "ov-plan-start" && P.isValidIsoDate(el.value)) {
        newStart = el.value;
        newEnd = P.addIsoDays(newStart, oldDays - 1);
      } else if (el.id === "ov-plan-end" && P.isValidIsoDate(el.value)) {
        newEnd = el.value;
      } else if (el.id === "ov-plan-days") {
        var nd = parseInt(el.value, 10);
        if (Number.isInteger(nd) && nd >= 1 && nd <= 3650) newEnd = P.addIsoDays(oldStart, nd - 1);
      }
      var hasDatedItems = (p.tasks || []).some(function (t) { return !!t.due; }) || (p.periods && p.periods.length > 0) || (p.events && p.events.length > 0) || (p.rest && p.rest.length > 0);
      var delta = P.diffIsoDays(oldStart, newStart);
      if (el.id === "ov-plan-start" && hasDatedItems && Number.isInteger(delta) && delta !== 0) {
        openModal(
          "已修改开始日期（移动 " + delta + " 天）",
          "<p>计划内包含显式截止日、阶段、休息日或考试节点，请选择日期处理方式：</p>",
          [
            { label: "取消", cls: "btn-secondary", onClick: function () { render(); } },
            { label: "只改计划范围", cls: "btn-secondary", onClick: function () { p.start = newStart; p.end = newEnd; d.dirty = true; revalidateDraft(d); render(); } },
            { label: "全部顺延相同天数", cls: "btn-primary", onClick: function () { d.plan = P.shiftPlanDates(p, delta); d.dirty = true; revalidateDraft(d); render(); } }
          ]
        );
        return true;
      }
      p.start = newStart; p.end = newEnd;
      d.dirty = true; revalidateDraft(d); render(); return true;
    }

    if (el.hasAttribute("data-ov-sel-task")) { d.selectedTaskIds[el.getAttribute("data-ov-sel-task")] = !!el.checked; render(); return true; }

    if (el.hasAttribute("data-ov-tk-field")) {
      var tp = el.getAttribute("data-ov-tk-field").split(":");
      var tk = p.tasks[Number(tp[0])];
      if (!tk) return true;
      var fld = tp[1];
      if (fld === "required") tk.required = !!el.checked;
      else if (fld === "due") tk.due = el.value || null;
      else if (fld === "periodId") tk.periodId = el.value || null;
      else if (fld === "estimateMinutes") {
        var pe = P.parseDurationInputToMinutes(el.value);
        if (!pe.ok) { showToast(pe.error, { tone: "danger" }); return true; }
        tk.estimateMinutes = pe.value;
      } else tk[fld] = el.value;
      d.dirty = true; revalidateDraft(d); render(); return true;
    }

    if (el.hasAttribute("data-ov-root")) {
      var rf = el.getAttribute("data-ov-root");
      if (rf === "targetMinutes" || rf === "bufferMinutes") {
        var pr = P.parseDurationInputToMinutes(el.value);
        if (!pr.ok) { showToast(pr.error, { tone: "danger" }); return true; }
        p[rf] = rf === "bufferMinutes" ? (pr.value || 0) : pr.value;
      } else if (rf === "timerMinutes") {
        p.timerMinutes = el.value.trim() ? el.value.split(/[,，\s]+/).filter(Boolean).map(function (s) { return Number(s); }) : [];
      }
      d.dirty = true; revalidateDraft(d); render(); return true;
    }

    if (el.hasAttribute("data-ov-tr")) {
      var trp = el.getAttribute("data-ov-tr").split(":");
      var trObj = p.tracks[Number(trp[0])];
      if (trObj) {
        if (trp[1] === "targetMinutes") {
          var ptr = P.parseDurationInputToMinutes(el.value);
          if (!ptr.ok) { showToast(ptr.error, { tone: "danger" }); return true; }
          trObj.targetMinutes = ptr.value;
        } else trObj[trp[1]] = el.value;
      }
      d.dirty = true; revalidateDraft(d); render(); return true;
    }

    if (el.hasAttribute("data-ov-pd")) {
      var pdp = el.getAttribute("data-ov-pd").split(":");
      var pdObj = p.periods[Number(pdp[0])];
      if (pdObj) {
        if (pdp[1] === "targetMinutes") {
          var ppd = P.parseDurationInputToMinutes(el.value);
          if (!ppd.ok) { showToast(ppd.error, { tone: "danger" }); return true; }
          pdObj.targetMinutes = ppd.value;
        } else pdObj[pdp[1]] = el.value;
      }
      d.dirty = true; revalidateDraft(d); render(); return true;
    }

    if (el.hasAttribute("data-ov-rs")) {
      var rsp = el.getAttribute("data-ov-rs").split(":");
      var rsObj = p.rest[Number(rsp[0])];
      if (rsObj) rsObj[rsp[1]] = rsp[1] === "countStudy" ? !!el.checked : el.value;
      d.dirty = true; revalidateDraft(d); render(); return true;
    }

    if (el.hasAttribute("data-ov-ev")) {
      var evp = el.getAttribute("data-ov-ev").split(":");
      var evObj = p.events[Number(evp[0])];
      if (evObj) {
        if (evp[1] === "limitMinutes") evObj.limitMinutes = el.value === "" ? null : parseInt(el.value, 10);
        else if (evp[1] === "maxScore") evObj.maxScore = el.value === "" ? null : Number(el.value);
        else evObj[evp[1]] = el.value;
      }
      d.dirty = true; revalidateDraft(d); render(); return true;
    }

    if (el.id === "ov-nb-enabled") { p.notebook.enabled = !!el.checked; d.dirty = true; revalidateDraft(d); render(); return true; }
    if (el.hasAttribute("data-ov-nbt")) {
      var nbi = Number(el.getAttribute("data-ov-nbt"));
      if (p.notebook.topics[nbi]) p.notebook.topics[nbi].name = el.value;
      d.dirty = true; revalidateDraft(d); render(); return true;
    }
    return false;
  }

  function hasActiveTimerRunning() {
    if (!store || !store.state || !store.state.timer) return false;
    return !!(store.state.timer.running || getTimerElapsedSeconds(store.state.timer) > 0);
  }

  function isUserCurrentlyEditing() {
    var active = document.activeElement;
    if (active && active.matches("input, textarea, select") && $("view-root") && $("view-root").contains(active)) return true;
    if (store && store.state && store.state.timer && store.state.timer.running) return true;
    if ($("modal-root") && !$("modal-root").hidden) return true;
    if (appState.draft && appState.draft.dirty) return true;
    if (ui.feishuBusy || ui.gShareBusy) return true;
    if (store && (store.dirty || store.saveError || store.lastConflict || store._conflictDetected)) return true;
    return false;
  }

  function renderAccountChip() {
    var btn = $("btn-account");
    var lbl = $("account-label");
    var pill = $("cloud-pill");
    if (!btn || !lbl || !pill) return;

    var hasLocalErr = !!(store && (store.saveError || store.lastConflict || store._conflictDetected || (!store.isLegacy && store.syncMode === "memory") || (store.isLegacy && !store.localSaveOk && store.syncMode !== "disk")));
    var accSnap = cloudRuntime.account ? cloudRuntime.account.inspect() : null;
    var syncSum = cloudRuntime.sync ? cloudRuntime.sync.getSummary() : null;

    var state = "guest";
    var pillText = "仅本机";
    var labelText = "登录同步";

    if (cloudRuntime.unavailableReason) {
      labelText = "登录同步";
      pillText = "需更新";
      state = "blocked";
    } else if (!accSnap || (!accSnap.signedIn && accSnap.phase !== "reauthRequired")) {
      labelText = "登录同步";
      pillText = hasLocalErr ? "还没存好" : "仅本机";
      state = hasLocalErr ? "local-error" : "guest";
    } else {
      labelText = accSnap.emailMasked || "已登录";
      if (hasLocalErr) {
        state = "local-error"; pillText = "还没存好";
      } else if (accSnap.phase === "reauthRequired") {
        state = "reauth"; pillText = "需重新登录";
      } else if (syncSum && syncSum.hasFirstReview) {
        state = "review"; pillText = "先选计划";
      } else if (syncSum && syncSum.conflictCount > 0) {
        state = "conflict"; pillText = "需核对 " + syncSum.conflictCount + " 份";
      } else if (syncSum && syncSum.blockedCount > 0) {
        state = "blocked"; pillText = "同步暂停";
      } else if (syncSum && syncSum.paused) {
        state = "paused"; pillText = "已暂停";
      } else if (syncSum && syncSum.state === "offline") {
        state = "offline"; pillText = "离线待同步";
      } else if (syncSum && syncSum.state === "offline-clean") {
        state = "offline-clean"; pillText = "当前离线";
      } else if (syncSum && syncSum.state === "syncing") {
        state = "syncing"; pillText = "同步中";
      } else if (syncSum && syncSum.state === "queued") {
        state = "queued"; pillText = "待同步";
      } else {
        state = "clean"; pillText = "已同步";
      }
    }

    lbl.textContent = labelText;
    pill.textContent = pillText;
    pill.dataset.state = state;
    btn.setAttribute("aria-label", "账号与同步，" + labelText + "，" + pillText);

    // Subtle accessible dot indicator on mobile "More" tab when conflict/reauth needs attention
    var moreBtn = $("mobile-nav") && $("mobile-nav").querySelector('[data-mobile="more"]');
    if (moreBtn) {
      var needsAttn = (state === "conflict" || state === "reauth" || state === "review");
      moreBtn.classList.toggle("has-cloud-dot", needsAttn);
      moreBtn.setAttribute("aria-label", needsAttn ? ("更多（账号同步" + pillText + "）") : "更多");
    }
  }

  /* =========================================================================
   * Phase 3 P1 + P2-01: Account Modal, First-Sync Review, Conflict Resolver,
   * Recovery Center, Workspace Switcher & Voluntary Windows Legacy Link
   * ========================================================================= */

  function announceCloudStatus(text) {
    var el = $("cloud-announcer");
    if (!el || !text) return;
    el.textContent = "";
    setTimeout(function () {
      if ($("cloud-announcer")) $("cloud-announcer").textContent = String(text);
    }, 30);
  }

  function formatCloudPlanTag(st) {
    if (!st) return { text: "等待检查", state: "queued" };
    if (st.state === "clean") return { text: "已同步", state: "clean" };
    if (st.state === "checking" || st.state === "pulling" || st.state === "uploading") return { text: "同步中…", state: "syncing" };
    if (st.state === "conflict") return { text: "需核对", state: "conflict" };
    if (st.state === "waitNetwork") return { text: "离线待同步", state: "waitNetwork" };
    if (st.state === "blocked") return { text: "同步暂停", state: "blocked" };
    if (st.state === "queued" || st.state === "unknownCommit") return { text: "待同步", state: "queued" };
    return { text: "仅本机", state: "localOnly" };
  }

  function patchCloudIndicators(root) {
    if (!root) return;
    var sum = cloudRuntime.sync ? cloudRuntime.sync.getSummary() : null;
    var tags = root.querySelectorAll("[data-cloud-plan]");
    for (var i = 0; i < tags.length; i++) {
      var pid = tags[i].getAttribute("data-cloud-plan");
      var info = formatCloudPlanTag(sum && sum.plans ? sum.plans[pid] : null);
      if (tags[i].textContent !== info.text) tags[i].textContent = info.text;
      tags[i].dataset.state = info.state;
    }
    var syncBtn = $("cloud-sync-now");
    if (syncBtn && sum) {
      var busy = sum.state === "syncing";
      syncBtn.disabled = busy;
      syncBtn.textContent = busy ? "同步中…" : "立即同步";
    }
  }

  function formatLocalDateTime(iso) {
    if (!iso) return "尚未同步";
    var d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "尚未同步";
    var pad = function (n) { return n < 10 ? "0" + n : String(n); };
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes());
  }

  function ensureCloudReadyForInteractive(ackRebuild) {
    if (!A || !CS) {
      return Promise.reject({ code: "MISSING_MODULES", message: "请更新工作台后再同步。" });
    }
    var env = A.checkCloudEnvironment();
    if (!env.supported) {
      return Promise.reject({ code: "ENV_UNSUPPORTED", message: env.reason });
    }
    var host = appState.probe && appState.probe.host;
    if (host && host.diskAvailable) {
      if ((host.accountPlansApi || 0) < 1) {
        return Promise.reject({ code: "SERVER_OUTDATED", message: "当前电脑端服务版本较旧，请先关闭并重新启动新版工作台。" });
      }
      var initP = host.libraryId
        ? Promise.resolve({ ok: true, libraryId: host.libraryId })
        : S.initDiskAccountLibrary(!!ackRebuild).then(function (r) {
            host.libraryId = r.libraryId;
            host.libraryIdMissingWithFiles = false;
            return r;
          });
      return initP.then(function (r) {
        return S.writeCloudBootRecord({
          key: "libraryBinding",
          libraryId: r.libraryId,
          updatedAt: new Date().toISOString()
        }).catch(function () {}).then(function () {
          cloudRuntime.libraryWarning = "";
          return attachCloudDbAndEngines(r.libraryId, appState.probe, false);
        });
      });
    }
    return attachCloudDbAndEngines("", appState.probe, false);
  }

  // F15 #3: Surface any guest repo list/read or legacy read errors explicitly instead of silently swallowing to []!
  function collectGuestPlanSources() {
    var guestRepo = appState.probe && appState.probe.host && appState.probe.host.repo;
    var readErrors = [];
    var itemsP = (guestRepo && !guestRepo.readOnlyUnavailable)
      ? guestRepo.list().then(function (list) {
          var arr = list || [];
          arr.forEach(function (x) {
            if (x && x.damaged) readErrors.push("本机计划「" + (x.id || "未知") + "」已损坏，无法参与自动核对");
          });
          return Promise.all(arr.filter(function (x) { return !x.damaged; }).map(function (it) {
            return guestRepo.read(it.id).then(function (inst) {
              return { id: inst.id, isLegacy: false, plan: inst.plan, progress: inst.progress, updatedAt: inst.updatedAt || "" };
            }).catch(function () {
              readErrors.push("读取本机计划「" + (it.title || it.id) + "」失败");
              return null;
            });
          })).then(function (resArr) { return resArr.filter(Boolean); });
        }).catch(function () {
          readErrors.push("读取本机游客计划列表失败");
          return [];
        })
      : Promise.resolve([]);

    var legacyP = (appState.probe && appState.probe.legacy && appState.probe.legacy.status === "present")
      ? S.readFreshLegacy(appState.probe).then(function (r) {
          if (r && r.ok && r.exists && r.rawObj) {
            var norm = S.normalizeRouteB(r.rawObj, P.getBuiltinRouteB());
            return [{ id: "legacy", isLegacy: true, state: norm, updatedAt: norm.updatedAt || "" }];
          }
          if (!r || !r.ok) readErrors.push("读取本机原版存档失败");
          return [];
        }).catch(function () {
          readErrors.push("读取本机原版存档失败");
          return [];
        })
      : Promise.resolve([]);

    return Promise.all([legacyP, itemsP]).then(function (pair) {
      return {
        ok: readErrors.length === 0,
        items: pair[0].concat(pair[1]),
        errors: readErrors
      };
    });
  }

  function loadDiskLegacyLinkSafe(targetOwner) {
    var effOwner = (targetOwner !== undefined) ? targetOwner : cloudRuntime.owner;
    if (!(appState.probe && appState.probe.host && appState.probe.host.diskAvailable && appState.probe.host.accountPlansApi >= 1)) {
      cloudRuntime.legacyLink = null;
      return Promise.resolve({ ok: true, link: null, linkedPlanId: null });
    }
    return S.readDiskLegacyLink().then(function (res) {
      if (!res || !res.ok) {
        return { ok: false, link: null, linkedPlanId: null, error: (res && res.error) || "读取原版关联状态失败，已暂停关联判定" };
      }
      cloudRuntime.legacyLink = res.link || null;
      var pid = (cloudRuntime.legacyLink && effOwner && cloudRuntime.legacyLink.owner === effOwner) ? cloudRuntime.legacyLink.planId : null;
      if (cloudRuntime.sync && effOwner && effOwner === cloudRuntime.owner) {
        cloudRuntime.sync.setLinkedLegacyPlanId(pid);
      }
      return { ok: true, link: cloudRuntime.legacyLink, linkedPlanId: pid };
    }).catch(function () {
      return { ok: false, link: null, linkedPlanId: null, error: "读取原版关联状态失败，已暂停关联判定" };
    });
  }

  function switchWorkspace(targetSpace, preferredPlanId) {
    if (isOperationBusy()) {
      showToast("当前操作完成后再切换工作区", { tone: "warn" });
      return Promise.resolve(false);
    }
    var accSnap = cloudRuntime.account ? cloudRuntime.account.inspect() : null;
    if (targetSpace === "account" && (!accSnap || (!accSnap.signedIn && accSnap.phase !== "reauthRequired"))) {
      openAccountModal("login");
      return Promise.resolve(false);
    }

    function executeSpaceSwitch() {
      appState.switching = true;
      var activeEl = document.activeElement;
      if (activeEl && activeEl.matches("input, textarea, select")) { try { activeEl.blur(); } catch (e) {} }
      var flushP = store ? S.flushAndConfirm(store) : Promise.resolve({ ok: true });
      return flushP.then(function (res) {
        if (!res.ok) {
          appState.switching = false;
          showToast("切换已中止：" + (res.message || "原计划尚未保存成功，请先重试或导出备份"), { tone: "danger", persist: true });
          return false;
        }
        var targetOwner = targetSpace === "account" ? accSnap.owner : null;
        // F03: Compute target legacy link WITH targetOwner BEFORE binding/listing; never treat read failure as unlinked!
        return loadDiskLegacyLinkSafe(targetOwner).then(function (linkRes) {
          if (targetSpace === "account" && (!linkRes || !linkRes.ok)) {
            appState.switching = false;
            showToast((linkRes && linkRes.error) || "无法核对本机原版关联状态，已中止切换以防重复建档", { tone: "danger", persist: true });
            return false;
          }
          cloudRuntime.workspace = targetSpace;
          cloudRuntime.owner = targetOwner;
          cloudRuntime.workspaceGeneration++;
          clearCloudRelayMemory();
          if (cloudRuntime.sync) {
            if (targetSpace === "account") {
              cloudRuntime.sync.setLinkedLegacyPlanId(linkRes.linkedPlanId || null);
            } else {
              cloudRuntime.sync.setLinkedLegacyPlanId(null);
            }
          }
          clearProfileMemoryAndDom();
          try {
            appState.repo = S.openScopedRepo(getCurrentScope(), appState.probe, cloudRuntime.db);
          } catch (err) {
            cloudRuntime.workspace = "guest";
            cloudRuntime.owner = null;
            appState.repo = appState.probe ? appState.probe.host.repo : null;
            appState.switching = false;
            showToast((err && err.message) || "无法打开目标工作区存储", { tone: "danger", persist: true });
            return false;
          }
          teardownCurrentContext();
          return refreshPlanListMeta().then(function (items) {
            appState.switching = false;
            var valid = (items || []).filter(function (x) { return !x.damaged; });
            var openTarget = preferredPlanId || "";
            if (!openTarget && targetSpace === "account" && cloudRuntime.ledger) {
              return cloudRuntime.ledger.getProfile(cloudRuntime.owner).then(function (prof) {
                var savedId = prof && prof.activePlanId ? prof.activePlanId : "";
                if (savedId && valid.some(function (x) { return x.id === savedId; })) {
                  return loadAndActivateTarget(savedId);
                }
                if (valid.length === 1) return loadAndActivateTarget(valid[0].id);
                if (valid.length > 1) { appState.overlayMode = "picker"; render(); return true; }
                startNewPlanFlow(false);
                return true;
              });
            }
            if (openTarget && (openTarget === "legacy" || valid.some(function (x) { return x.id === openTarget; }))) {
              return loadAndActivateTarget(openTarget);
            }
            if (targetSpace === "guest") {
              var dec = S.resolveActive(Object.assign({}, appState.probe, { plans: { status: "ok", items: items } }), {});
              if (dec.action === "open") return loadAndActivateTarget(dec.id);
              if (dec.action === "picker") { appState.overlayMode = "picker"; render(); return true; }
              startNewPlanFlow(true);
              return true;
            }
            if (valid.length === 1) return loadAndActivateTarget(valid[0].id);
            if (valid.length > 1) { appState.overlayMode = "picker"; render(); return true; }
            startNewPlanFlow(false);
            return true;
          }).then(function () {
            renderAccountChip();
            reloadProfileForCurrentScope({ syncIfAccount: true });
            return true;
          });
        });
      }).catch(function (err) {
        appState.switching = false;
        showToast("切换工作区失败：" + ((err && err.message) || "未知错误"), { tone: "danger", persist: true });
        return false;
      });
    }

    if (store && store.state && store.state.timer && store.state.timer.running) {
      openModal(
        "当前计划正在计时",
        "<p>切换工作区前，请先暂停或保存当前正在进行的计时。</p>",
        [
          { label: "取消", cls: "btn-secondary", defaultFocus: true },
          { label: "暂停并切换", cls: "btn-primary", onClick: function () {
            store.mutate(function (st) {
              st.timer.accumulatedSec = getTimerElapsedSeconds(st.timer);
              st.timer.running = false;
              st.timer.startedAt = null;
            });
            executeSpaceSwitch();
          }}
        ]
      );
      return Promise.resolve(false);
    }

    return tryLeaveOverlay(function () { executeSpaceSwitch(); });
  }

  function triggerManualCloudSync() {
    if (!cloudRuntime.sync || !cloudRuntime.account) {
      openAccountModal();
      return;
    }
    var snap = cloudRuntime.account.inspect();
    if (!snap.signedIn) {
      openAccountModal(snap.phase === "reauthRequired" ? "login" : null);
      return;
    }
    var flushP = (store && isAccountWorkspace()) ? S.flushAndConfirm(store) : Promise.resolve({ ok: true });
    flushP.then(function (fl) {
      if (!fl.ok) {
        showToast("本机还没存好，请先解决本机保存错误再同步", { tone: "danger", persist: true });
        return;
      }
      return cloudRuntime.sync.reconcile({ manual: true, retryBlocked: true }).then(function (r) {
        if (!r || !r.ok) {
          var msg = (r && r.message) || "暂时连不上，已保存在本机。";
          showToast(msg, { tone: "warn" });
          announceCloudStatus(msg);
          return;
        }
        var summaryText = r.conflicted > 0
          ? (r.synced + " 份已同步，" + r.conflicted + " 份需要核对")
          : ("已同步 " + r.synced + " 份计划" + (r.pending > 0 ? ("，" + r.pending + " 份待重试") : ""));
        showToast(summaryText, { tone: r.conflicted > 0 ? "warn" : "ok" });
        announceCloudStatus(summaryText);
        if (isAccountWorkspace()) {
          refreshPlanListMeta().then(function () {
            if (appState.overlayMode === "picker") { render(); }
          });
        }
        syncUserProfile("manual");
      });
    });
  }

  function openSyncConflict(planId, triggerEl) {
    openAccountModal("conflict", triggerEl, { planId: planId });
  }

  function openFirstSyncReview(reviewModel, triggerEl) {
    openAccountModal("review", triggerEl, { reviewModel: reviewModel });
  }

  function openAccountModal(initialStep, triggerEl, stepData) {
    if (cloudRuntime.unavailableReason) {
      openModal("暂无法使用账号同步", "<p>" + esc(cloudRuntime.unavailableReason) + "</p>", [
        { label: "知道了", cls: "btn-primary", defaultFocus: true }
      ]);
      return;
    }
    if (A) {
      var env = A.checkCloudEnvironment();
      if (!env.supported) {
        openModal("当前环境仅支持本机学习", "<p>" + esc(env.reason) + "</p>", [
          { label: "继续只用本机", cls: "btn-primary", defaultFocus: true }
        ]);
        return;
      }
    }

    var flow = {
      step: initialStep || "",
      email: "",
      busy: false,
      needsReauth: false,
      cooldownTimer: null,
      reviewModel: (stepData && stepData.reviewModel) || null,
      conflictPlanId: (stepData && stepData.planId) || "",
      perItemMode: false,
      replaceSpec: null,
      resetSpec: stepData || null,
      pendingConfig: null,
      vvHandler: null
    };

    var savedTrigger = triggerEl || document.activeElement;

    function clearStepResources() {
      if (flow.cooldownTimer) { clearInterval(flow.cooldownTimer); flow.cooldownTimer = null; }
      var body = $("modal-body");
      if (body) {
        body.querySelectorAll('input[type="password"], #account-code, #account-public-key').forEach(function (inp) {
          inp.value = "";
        });
      }
    }

    function disposeModalSession() {
      clearStepResources();
      if (flow.vvHandler && global.visualViewport) {
        global.visualViewport.removeEventListener("resize", flow.vvHandler);
        flow.vvHandler = null;
      }
      var panel = $("modal-root") && $("modal-root").querySelector(".modal-panel");
      if (panel) {
        panel.style.maxHeight = "";
        panel.removeAttribute("data-account-size");
      }
      if (cloudRuntime.account && cloudRuntime.account.inspect().hasRecoverySession) {
        cloudRuntime.account.cancelRecovery();
      }
      if ($("modal-body")) $("modal-body").innerHTML = "";
    }

    function setModalError(msg, fieldId) {
      var errEl = $("modal-error");
      if (!errEl) return;
      if (!msg) {
        errEl.textContent = "";
        errEl.hidden = true;
        return;
      }
      errEl.textContent = msg;
      errEl.hidden = false;
      if (fieldId && $(fieldId)) {
        $(fieldId).setAttribute("aria-invalid", "true");
        $(fieldId).focus();
      }
    }

    function setDialogSize(wide) {
      var panel = $("modal-root") && $("modal-root").querySelector(".modal-panel");
      if (!panel) return;
      panel.setAttribute("data-dialog-kind", "account");
      if (wide) panel.setAttribute("data-account-size", "wide");
      else panel.removeAttribute("data-account-size");
    }

    function attachViewportFit() {
      // F12: Handled globally by openModal()/closeModal() for all dialogs
      attachGlobalModalViewportFit();
    }

    function wirePasswordToggles(root) {
      root.querySelectorAll("[data-pw-toggle]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          var targetId = btn.getAttribute("data-pw-toggle");
          var inp = $(targetId);
          if (!inp) return;
          var show = inp.type === "password";
          inp.type = show ? "text" : "password";
          btn.setAttribute("aria-pressed", String(show));
          btn.textContent = show ? "隐藏" : "显示";
        });
      });
    }

    function afterSignedInFlow(loginRes) {
      cloudRuntime.owner = loginRes.owner;
      var sessEpoch = cloudRuntime.account.inspect().sessionEpoch;
      if (loginRes.warning) showToast(loginRes.warning, { tone: "warn", persist: true });

      return loadDiskLegacyLinkSafe(loginRes.owner).then(function (linkRes) {
        if (!linkRes || !linkRes.ok) {
          showToast((linkRes && linkRes.error) || "无法核对本机原版关联状态，已暂停账号同步", { tone: "danger", persist: true });
          closeModal();
          return null;
        }
        cloudRuntime.sync.bindOwner(loginRes.owner, sessEpoch, { linkedLegacyPlanId: linkRes.linkedPlanId || null });
        return collectGuestPlanSources();
      }).then(function (guestRes) {
        if (guestRes === null) return null;
        if (!guestRes.ok) {
          showToast("无法完整读取本机计划（" + guestRes.errors.join("；") + "），已中止首次自动核对以防误判为空，本机学习和导出不受影响。", { tone: "danger", persist: true });
          closeModal();
          return null;
        }
        return cloudRuntime.sync.prepareLogin(guestRes.items);
      }).then(function (review) {
        if (review === null) return;
        if (!review || !review.ok) {
          showToast((review && review.message) || "暂时没法核对两边的计划，先在本机学习。", { tone: "warn", persist: true });
          closeModal();
          return;
        }
        if (review.scenario === "existing_account") {
          closeModal();
          switchWorkspace("account").then(function () {
            cloudRuntime.sync.reconcile({ manual: false }).catch(function () {});
          });
          return;
        }
        if (review.scenario === "empty_both") {
          return cloudRuntime.sync.decideFirstSync({ action: "keep_both", selectedGuests: [], remoteIdsToPull: [] }).then(function () {
            closeModal();
            switchWorkspace("account");
            showToast("账号已就绪，粘贴清单即可开始学习", { tone: "ok" });
          });
        }
        if (review.scenario === "remote_only") {
          var rIds = review.remotePlans.map(function (r) { return r.planId; });
          return cloudRuntime.sync.decideFirstSync({ action: "use_cloud", selectedGuests: [], remoteIdsToPull: rIds }).then(function (dec) {
            closeModal();
            var openPid = rIds.length === 1 ? rIds[0] : "";
            switchWorkspace("account", openPid);
            showToast("已同步 " + rIds.length + " 份云端计划", { tone: "ok" });
            announceCloudStatus("已同步 " + rIds.length + " 份云端计划");
          });
        }
        flow.reviewModel = review;
        renderStep("review");
      });
    }

    function renderStep(stepName) {
      clearStepResources();
      flow.step = stepName;
      flow.busy = false;
      setModalError("");

      var acc = cloudRuntime.account;
      var snap = acc ? acc.inspect() : null;
      var syncSum = cloudRuntime.sync ? cloudRuntime.sync.getSummary() : null;

      if (!stepName) {
        if (!snap || !snap.configured) stepName = "setup";
        else if (snap.signedIn) stepName = "manage";
        else stepName = "login";
        flow.step = stepName;
      }

      if (stepName === "import_local") {
        collectGuestPlanSources().then(function (gRes) {
          if (!gRes || !gRes.ok) {
            return { ok: false, message: "本机部分计划读取失败（" + ((gRes && gRes.errors && gRes.errors.join("；")) || "读取异常") + "），无法安全核对。" };
          }
          return cloudRuntime.sync.prepareLogin(gRes.items);
        }).then(function (rev) {
          if (!rev || !rev.ok) {
            setModalError((rev && rev.message) || "暂时没法核对本机与云端计划。");
            return;
          }
          flow.reviewModel = rev;
          renderStep("review");
        });
        openModal("正在读取本机与云端计划…", '<div class="account-panel" data-step="loading"><p class="account-lead">正在核对两边计划摘要，请稍候…</p></div>', [
          { label: "取消", cls: "btn-secondary" }
        ]);
        cloudRuntime.modalDisposeHook = disposeModalSession;
        setDialogSize(false);
        return;
      }

      /* ---------- STEP: SETUP (No public project configured OR switching server) ---------- */
      if (stepName === "setup") {
        var hostHint = flow.pendingConfig
          ? '<div class="banner banner-ok" style="padding:8px 10px;">已读取连接文件，目标同步服务：<strong>' + esc(flow.pendingConfig.projectHost) + '</strong>。请确认与管理员提供的地址一致。</div>'
          : '';
        var htmlSetup =
          '<div class="account-panel" data-step="setup">' +
            '<p class="account-lead">不登录也能学习。车队发过连接文件的话，选一次就好。</p>' +
            hostHint +
            '<div class="field-row">' +
              '<button id="btn-pick-cloud-cfg" type="button" class="btn btn-primary btn-sm">选择连接文件</button>' +
              '<input id="account-config-file" type="file" accept=".json,application/json" hidden>' +
            '</div>' +
            '<details id="account-advanced" class="details-box"' + (flow.pendingConfig ? '' : '') + '>' +
              '<summary><span>自建服务器高级设置</span></summary>' +
              '<form id="account-form" class="account-form" style="margin-top:8px;" novalidate>' +
                '<div class="field-group">' +
                  '<label class="field-label" for="account-project-url">项目地址（Project URL）</label>' +
                  '<input id="account-project-url" class="input input-sm" type="url" inputmode="url" autocapitalize="none" spellcheck="false" placeholder="https://你的项目.supabase.co 或自建 HTTPS 域名" value="' + esc(flow.pendingConfig ? flow.pendingConfig.projectUrl : (snap && snap.projectUrl ? snap.projectUrl : "")) + '">' +
                '</div>' +
                '<div class="field-group">' +
                  '<label class="field-label" for="account-public-key">公开连接码（Publishable Key 或旧版 Anon Key）</label>' +
                  '<input id="account-public-key" class="input input-sm" type="text" autocapitalize="none" spellcheck="false" placeholder="sb_publishable_... 或旧版 anon key">' +
                  '<span class="muted" style="font-size:12px;">只填公开连接码，不要填管理员密钥（Secret / service_role）。保存后不回显全文。</span>' +
                '</div>' +
                '<button id="btn-save-cloud-cfg" type="submit" class="btn btn-secondary btn-sm">核对主机并保存</button>' +
              '</form>' +
            '</details>' +
          '</div>';

        var setupBtns = [{ label: "继续只用本机", cls: "btn-secondary", defaultFocus: !flow.pendingConfig }];
        if (flow.pendingConfig) {
          setupBtns.push({
            label: "确认连接到此服务",
            cls: "btn-primary",
            defaultFocus: true,
            keepOpen: true,
            onClick: function () {
              var cfg = flow.pendingConfig;
              acc.configurePublicProject({
                projectUrl: cfg.projectUrl,
                publishableKey: cfg.publicKey,
                provider: cfg.provider,
                inviteRequired: cfg.inviteRequired
              }).then(function (r) {
                if (!r.ok) { setModalError(r.message); return; }
                flow.pendingConfig = null;
                renderStep("login");
              });
            }
          });
        }
        openModal("连接你的同步服务", htmlSetup, setupBtns);
        cloudRuntime.modalDisposeHook = disposeModalSession;
        setDialogSize(false);
        attachViewportFit();

        var pickBtn = $("btn-pick-cloud-cfg");
        var fileInp = $("account-config-file");
        if (pickBtn && fileInp) {
          pickBtn.addEventListener("click", function () { fileInp.value = ""; fileInp.click(); });
          fileInp.addEventListener("change", function (e) {
            var f = e.target.files && e.target.files[0];
            if (!f) return;
            var reader = new FileReader();
            reader.onload = function () {
              var parsed = A.parsePublicConfigFile(String(reader.result || ""));
              if (!parsed.ok) { setModalError(parsed.error); return; }
              flow.pendingConfig = parsed.config;
              renderStep("setup");
            };
            reader.readAsText(f, "utf-8");
          });
        }
        var formS = $("account-form");
        if (formS) {
          formS.addEventListener("submit", function (e) {
            e.preventDefault();
            if (flow.busy) return;
            setModalError("");
            var uVal = $("account-project-url") ? $("account-project-url").value : "";
            var kVal = $("account-public-key") ? $("account-public-key").value : "";
            var uCheck = A.normalizeProjectUrl(uVal);
            if (!uCheck.ok) { setModalError(uCheck.error, "account-project-url"); return; }
            var kCheck = A.validatePublicKey(kVal, uCheck.projectRef);
            if (!kCheck.ok) { setModalError(kCheck.error, "account-public-key"); return; }
            flow.pendingConfig = { projectUrl: uCheck.origin, projectHost: uCheck.host, projectRef: uCheck.projectRef, provider: uCheck.provider, publicKey: kCheck.key };
            if ($("account-public-key")) $("account-public-key").value = "";
            renderStep("setup");
          });
        }
        return;
      }

      /* ---------- STEP: LOGIN ---------- */
      if (stepName === "login") {
        var htmlLogin =
          '<div class="account-panel" data-step="login">' +
            '<p class="account-lead">用同一个邮箱登录，计划和已记学时就能同步。</p>' +
            '<div class="account-host-bar">' +
              '<span>同步服务：<strong>' + esc(snap.projectHost) + '</strong></span>' +
              '<button type="button" class="btn btn-ghost btn-xs" data-acc-go="setup">更换服务</button>' +
            '</div>' +
            '<form id="account-form" class="account-form" novalidate>' +
              '<div class="field-group">' +
                '<label class="field-label" for="account-email">邮箱</label>' +
                '<input id="account-email" class="input" type="email" autocomplete="username" inputmode="email" autocapitalize="none" spellcheck="false" value="' + esc(flow.email) + '" placeholder="name@example.com">' +
              '</div>' +
              '<div class="field-group">' +
                '<label class="field-label" for="account-password">密码</label>' +
                '<div class="account-pw-row">' +
                  '<input id="account-password" class="input" type="password" autocomplete="current-password" placeholder="输入密码">' +
                  '<button type="button" class="btn btn-ghost btn-sm" data-pw-toggle="account-password" aria-pressed="false">显示</button>' +
                '</div>' +
              '</div>' +
              '<label class="account-remember-label">' +
                '<input id="account-remember" type="checkbox">' +
                '<span>记住这台设备<span class="account-remember-sub">私人设备可选。下次离线也能打开账号计划。</span></span>' +
              '</label>' +
            '</form>' +
            '<div class="account-links">' +
              '<button type="button" class="btn btn-ghost btn-xs" data-acc-go="signup">注册账号</button>' +
              '<button type="button" class="btn btn-ghost btn-xs" data-acc-go="recover">忘记密码</button>' +
            '</div>' +
          '</div>';

        openModal("登录后换设备接着学", htmlLogin, [
          { label: "继续只用本机", cls: "btn-secondary" },
          { label: "登录", cls: "btn-primary", defaultFocus: true, keepOpen: true, onClick: function () {
            var f = $("account-form");
            if (f) f.requestSubmit();
          }}
        ]);
        cloudRuntime.modalDisposeHook = disposeModalSession;
        setDialogSize(false);
        attachViewportFit();
        wirePasswordToggles($("modal-body"));
        $("modal-body").querySelectorAll("[data-acc-go]").forEach(function (b) {
          b.addEventListener("click", function () {
            if ($("account-email")) flow.email = $("account-email").value.trim();
            renderStep(b.getAttribute("data-acc-go"));
          });
        });
        $("account-form").addEventListener("submit", function (e) {
          e.preventDefault();
          if (flow.busy) return;
          setModalError("");
          var em = $("account-email").value.trim();
          var pw = $("account-password").value;
          var rem = !!$("account-remember").checked;
          flow.email = em;
          flow.busy = true;
          var subBtn = $("modal-footer").querySelector(".btn-primary");
          if (subBtn) { subBtn.disabled = true; subBtn.setAttribute("aria-busy", "true"); subBtn.textContent = "正在登录…"; }
          acc.signIn(em, pw, { remember: rem }).then(function (res) {
            if (!res.ok) {
              flow.busy = false;
              if (subBtn) { subBtn.disabled = false; subBtn.removeAttribute("aria-busy"); subBtn.textContent = "登录"; }
              setModalError(res.message);
              return;
            }
            if ($("account-password")) $("account-password").value = "";
            return afterSignedInFlow(res);
          });
        });
        if ($("account-email") && !flow.email) $("account-email").focus();
        return;
      }

      /* ---------- STEP: SIGNUP ---------- */
      if (stepName === "signup") {
        var isSelfHostedSign = snap && snap.provider === "selfhosted";
        var needInvite = !!(snap && snap.inviteRequired);
        var signSubmitLabel = isSelfHostedSign ? "注册并立即登录" : "注册并验证邮箱";
        var inviteFieldHtml = isSelfHostedSign
          ? ('<div class="field-group">' +
               '<label class="field-label" for="account-invite-code">' + (needInvite ? '邀请码（必填）' : '邀请码（如服务器有设置）') + '</label>' +
               '<input id="account-invite-code" class="input mono" type="text" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="' + (needInvite ? '输入车队/管理员提供的邀请码' : '无邀请码可留空') + '">' +
             '</div>')
          : '';
        var signRememberHtml = isSelfHostedSign
          ? ('<label class="account-remember-label">' +
               '<input id="account-remember" type="checkbox">' +
               '<span>记住这台设备<span class="account-remember-sub">私人设备可选。下次离线也能打开账号计划。</span></span>' +
             '</label>')
          : '';
        var htmlSign =
          '<div class="account-panel" data-step="signup">' +
            '<p class="account-lead">' + (isSelfHostedSign ? '用邮箱和密码直接注册，注册完立即进入个人云同步空间。' : '每个人用自己的邮箱，学习记录互相独立。') + '</p>' +
            '<div class="account-host-bar"><span>同步服务：<strong>' + esc(snap.projectHost) + '</strong></span></div>' +
            '<form id="account-form" class="account-form" novalidate>' +
              '<div class="field-group">' +
                '<label class="field-label" for="account-email">邮箱</label>' +
                '<input id="account-email" class="input" type="email" autocomplete="username" inputmode="email" autocapitalize="none" spellcheck="false" value="' + esc(flow.email) + '" placeholder="name@example.com">' +
              '</div>' +
              '<div class="field-group">' +
                '<label class="field-label" for="account-new-password">设置密码</label>' +
                '<div class="account-pw-row">' +
                  '<input id="account-new-password" class="input" type="password" autocomplete="new-password" placeholder="至少 8 个字符">' +
                  '<button type="button" class="btn btn-ghost btn-sm" data-pw-toggle="account-new-password" aria-pressed="false">显示</button>' +
                '</div>' +
                '<span class="muted" style="font-size:12px;">至少 8 个字符，建议使用长且独立的密码。</span>' +
              '</div>' +
              '<div class="field-group">' +
                '<label class="field-label" for="account-confirm-password">再输一次密码</label>' +
                '<div class="account-pw-row">' +
                  '<input id="account-confirm-password" class="input" type="password" autocomplete="new-password">' +
                  '<button type="button" class="btn btn-ghost btn-sm" data-pw-toggle="account-confirm-password" aria-pressed="false">显示</button>' +
                '</div>' +
              '</div>' +
              inviteFieldHtml +
              signRememberHtml +
            '</form>' +
            '<div class="account-links"><button type="button" class="btn btn-ghost btn-xs" data-acc-go="login">已有账号，去登录</button></div>' +
          '</div>';

        openModal("注册个人账号", htmlSign, [
          { label: "取消", cls: "btn-secondary" },
          { label: signSubmitLabel, cls: "btn-primary", defaultFocus: true, keepOpen: true, onClick: function () {
            var f = $("account-form");
            if (f) f.requestSubmit();
          }}
        ]);
        cloudRuntime.modalDisposeHook = disposeModalSession;
        setDialogSize(false);
        attachViewportFit();
        wirePasswordToggles($("modal-body"));
        $("modal-body").querySelector("[data-acc-go='login']").addEventListener("click", function () {
          flow.email = $("account-email").value.trim();
          renderStep("login");
        });
        $("account-form").addEventListener("submit", function (e) {
          e.preventDefault();
          if (flow.busy) return;
          setModalError("");
          var em = $("account-email").value.trim();
          var pw1 = $("account-new-password").value;
          var pw2 = $("account-confirm-password").value;
          var invCode = $("account-invite-code") ? $("account-invite-code").value.trim() : "";
          var remSign = $("account-remember") ? !!$("account-remember").checked : false;
          flow.email = em;
          if (pw1 !== pw2) { setModalError("两次密码不一样，请再输一次。", "account-confirm-password"); return; }
          if (needInvite && !invCode) { setModalError("请先填写邀请码。", "account-invite-code"); return; }
          flow.busy = true;
          var subBtn = $("modal-footer").querySelector(".btn-primary");
          if (subBtn) { subBtn.disabled = true; subBtn.setAttribute("aria-busy", "true"); subBtn.textContent = "正在提交…"; }
          acc.signUp(em, pw1, { inviteCode: invCode, remember: remSign }).then(function (res) {
            if (!res.ok) {
              flow.busy = false;
              if (subBtn) { subBtn.disabled = false; subBtn.removeAttribute("aria-busy"); subBtn.textContent = signSubmitLabel; }
              setModalError(res.message, res.code === "INVALID_INVITE_CODE" ? "account-invite-code" : undefined);
              return;
            }
            if ($("account-new-password")) $("account-new-password").value = "";
            if ($("account-confirm-password")) $("account-confirm-password").value = "";
            if ($("account-invite-code")) $("account-invite-code").value = "";
            if (!res.needsVerification) {
              return afterSignedInFlow(res);
            }
            renderStep("verify");
          });
        });
        return;
      }

      /* ---------- STEP: VERIFY SIGNUP OTP ---------- */
      if (stepName === "verify") {
        var htmlVer =
          '<div class="account-panel" data-step="verify">' +
            '<p class="account-lead">请把邮件里的数字填在这里。没找到可看看垃圾邮件。</p>' +
            '<form id="account-form" class="account-form" novalidate>' +
              '<div class="field-group">' +
                '<label class="field-label" for="account-code">邮箱验证码（数字）</label>' +
                '<input id="account-code" class="input mono" type="text" inputmode="numeric" autocomplete="one-time-code" placeholder="输入邮件里的数字验证码">' +
              '</div>' +
            '</form>' +
            '<div class="account-links">' +
              '<button id="btn-resend-otp" type="button" class="btn btn-secondary btn-xs">重新发送</button>' +
              '<button type="button" class="btn btn-ghost btn-xs" data-acc-go="signup">改用其他邮箱</button>' +
            '</div>' +
          '</div>';

        openModal("查看邮箱里的验证码", htmlVer, [
          { label: "取消", cls: "btn-secondary" },
          { label: "确认邮箱", cls: "btn-primary", defaultFocus: true, keepOpen: true, onClick: function () {
            var f = $("account-form");
            if (f) f.requestSubmit();
          }}
        ]);
        cloudRuntime.modalDisposeHook = disposeModalSession;
        setDialogSize(false);
        attachViewportFit();

        function updateCooldownBtn() {
          var b = $("btn-resend-otp");
          if (!b) return;
          var rem = Math.ceil(((acc.inspect().resendCooldownUntil || 0) - Date.now()) / 1000);
          if (rem > 0) { b.disabled = true; b.textContent = "重新发送（还需 " + rem + " 秒）"; }
          else { b.disabled = flow.busy; b.textContent = "重新发送"; }
        }
        updateCooldownBtn();
        flow.cooldownTimer = setInterval(updateCooldownBtn, 1000);

        $("btn-resend-otp").addEventListener("click", function () {
          setModalError("");
          acc.resendSignup(flow.email).then(function (r) {
            if (!r.ok) setModalError(r.message);
            else showToast(r.message, { tone: "info" });
            updateCooldownBtn();
          });
        });
        $("modal-body").querySelector("[data-acc-go='signup']").addEventListener("click", function () { renderStep("signup"); });
        $("account-form").addEventListener("submit", function (e) {
          e.preventDefault();
          if (flow.busy) return;
          setModalError("");
          var code = $("account-code").value.trim();
          if (!/^\d{4,12}$/.test(code)) { setModalError("请输入邮件里的纯数字验证码（保留前导 0）。", "account-code"); return; }
          flow.busy = true;
          var subBtn = $("modal-footer").querySelector(".btn-primary");
          if (subBtn) { subBtn.disabled = true; subBtn.setAttribute("aria-busy", "true"); subBtn.textContent = "正在验证…"; }
          acc.verifySignup(flow.email, code, { remember: false }).then(function (res) {
            if (!res.ok) {
              flow.busy = false;
              if (subBtn) { subBtn.disabled = false; subBtn.removeAttribute("aria-busy"); subBtn.textContent = "确认邮箱"; }
              setModalError(res.message, "account-code");
              return;
            }
            if ($("account-code")) $("account-code").value = "";
            return afterSignedInFlow(res);
          });
        });
        if ($("account-code")) $("account-code").focus();
        return;
      }

      /* ---------- STEP: RECOVER / RECOVERY-CODE / RESET ---------- */
      if (stepName === "recover") {
        if (snap && snap.provider === "selfhosted") {
          openModal("找回密码（自建同步服务）",
            '<div class="account-panel" data-step="recover">' +
              '<p class="account-lead">当前连接的同步服务（<strong>' + esc(snap.projectHost) + '</strong>）未开启外部自动发信，无法发送邮件验证码。</p>' +
              '<div class="banner banner-info" style="padding:8px 10px;font-size:12.5px;">' +
                '• <strong>已登录状态</strong>：可在「账号与同步 → 修改密码」验证当前密码后直接改密。<br>' +
                '• <strong>忘记密码</strong>：请联系管理员核验身份后重置，请勿发送密码。' +
              '</div>' +
            '</div>',
            [{ label: "返回登录", cls: "btn-primary", defaultFocus: true, keepOpen: true, onClick: function () { renderStep("login"); } }]
          );
          cloudRuntime.modalDisposeHook = disposeModalSession;
          setDialogSize(false);
          return;
        }
        openModal("找回密码",
          '<div class="account-panel" data-step="recover">' +
            '<p class="account-lead">填入注册时用的邮箱。</p>' +
            '<form id="account-form" class="account-form" novalidate>' +
              '<div class="field-group"><label class="field-label" for="account-email">邮箱</label>' +
              '<input id="account-email" class="input" type="email" autocomplete="username" inputmode="email" autocapitalize="none" spellcheck="false" value="' + esc(flow.email) + '"></div>' +
            '</form>' +
          '</div>',
          [
            { label: "返回登录", cls: "btn-secondary", keepOpen: true, onClick: function () { renderStep("login"); } },
            { label: "发送验证码", cls: "btn-primary", defaultFocus: true, keepOpen: true, onClick: function () { $("account-form").requestSubmit(); } }
          ]
        );
        cloudRuntime.modalDisposeHook = disposeModalSession;
        setDialogSize(false);
        attachViewportFit();
        $("account-form").addEventListener("submit", function (e) {
          e.preventDefault();
          if (flow.busy) return;
          setModalError("");
          flow.email = $("account-email").value.trim();
          flow.busy = true;
          acc.requestRecovery(flow.email).then(function (r) {
            flow.busy = false;
            if (!r.ok) { setModalError(r.message); return; }
            renderStep("recovery-code");
          });
        });
        return;
      }

      if (stepName === "recovery-code") {
        openModal("输入找回密码的验证码",
          '<div class="account-panel" data-step="recovery-code">' +
            '<p class="account-lead">如果这个邮箱能用来找回密码，请查看验证码。</p>' +
            '<form id="account-form" class="account-form" novalidate>' +
              '<div class="field-group"><label class="field-label" for="account-code">找回验证码（数字）</label>' +
              '<input id="account-code" class="input mono" type="text" inputmode="numeric" autocomplete="one-time-code"></div>' +
            '</form>' +
            '<div class="account-links"><button type="button" class="btn btn-ghost btn-xs" data-acc-go="recover">重新填写邮箱</button></div>' +
          '</div>',
          [
            { label: "取消", cls: "btn-secondary" },
            { label: "下一步", cls: "btn-primary", defaultFocus: true, keepOpen: true, onClick: function () { $("account-form").requestSubmit(); } }
          ]
        );
        cloudRuntime.modalDisposeHook = disposeModalSession;
        setDialogSize(false);
        attachViewportFit();
        $("modal-body").querySelector("[data-acc-go='recover']").addEventListener("click", function () { renderStep("recover"); });
        $("account-form").addEventListener("submit", function (e) {
          e.preventDefault();
          if (flow.busy) return;
          setModalError("");
          var code = $("account-code").value.trim();
          flow.busy = true;
          acc.verifyRecovery(flow.email, code).then(function (r) {
            flow.busy = false;
            if (!r.ok) { setModalError(r.message, "account-code"); return; }
            if ($("account-code")) $("account-code").value = "";
            renderStep("reset");
          });
        });
        return;
      }

      if (stepName === "reset") {
        openModal("设置新密码",
          '<div class="account-panel" data-step="reset">' +
            '<p class="account-lead">保存后，请用新密码重新登录。</p>' +
            '<form id="account-form" class="account-form" novalidate>' +
              '<div class="field-group"><label class="field-label" for="account-new-password">新密码</label>' +
                '<div class="account-pw-row"><input id="account-new-password" class="input" type="password" autocomplete="new-password"><button type="button" class="btn btn-ghost btn-sm" data-pw-toggle="account-new-password" aria-pressed="false">显示</button></div>' +
              '</div>' +
              '<div class="field-group"><label class="field-label" for="account-confirm-password">确认新密码</label>' +
                '<div class="account-pw-row"><input id="account-confirm-password" class="input" type="password" autocomplete="new-password"><button type="button" class="btn btn-ghost btn-sm" data-pw-toggle="account-confirm-password" aria-pressed="false">显示</button></div>' +
              '</div>' +
            '</form>' +
          '</div>',
          [
            { label: "取消", cls: "btn-secondary", onClick: function () { acc.cancelRecovery(); } },
            { label: "保存新密码", cls: "btn-primary", defaultFocus: true, keepOpen: true, onClick: function () { $("account-form").requestSubmit(); } }
          ]
        );
        cloudRuntime.modalDisposeHook = disposeModalSession;
        setDialogSize(false);
        attachViewportFit();
        wirePasswordToggles($("modal-body"));
        $("account-form").addEventListener("submit", function (e) {
          e.preventDefault();
          if (flow.busy) return;
          setModalError("");
          var p1 = $("account-new-password").value;
          var p2 = $("account-confirm-password").value;
          if (p1 !== p2) { setModalError("两次密码不一样，请再输一次。", "account-confirm-password"); return; }
          flow.busy = true;
          acc.resetPassword(p1).then(function (r) {
            flow.busy = false;
            if (!r.ok) { setModalError(r.message); return; }
            showToast(r.message, { tone: "ok" });
            renderStep("login");
          });
        });
        return;
      }

      /* ---------- STEP: CHANGE PASSWORD (Signed-in) ---------- */
      if (stepName === "change") {
        openModal("修改密码",
          '<div class="account-panel" data-step="change">' +
            '<p class="account-lead">先输入现在的密码，再设置新密码。</p>' +
            '<form id="account-form" class="account-form" novalidate>' +
              '<div class="field-group"><label class="field-label" for="account-password">现在的密码</label>' +
                '<div class="account-pw-row"><input id="account-password" class="input" type="password" autocomplete="current-password"><button type="button" class="btn btn-ghost btn-sm" data-pw-toggle="account-password" aria-pressed="false">显示</button></div>' +
              '</div>' +
              '<div class="field-group"><label class="field-label" for="account-new-password">新密码</label>' +
                '<div class="account-pw-row"><input id="account-new-password" class="input" type="password" autocomplete="new-password"><button type="button" class="btn btn-ghost btn-sm" data-pw-toggle="account-new-password" aria-pressed="false">显示</button></div>' +
              '</div>' +
              '<div class="field-group"><label class="field-label" for="account-confirm-password">确认新密码</label>' +
                '<div class="account-pw-row"><input id="account-confirm-password" class="input" type="password" autocomplete="new-password"><button type="button" class="btn btn-ghost btn-sm" data-pw-toggle="account-confirm-password" aria-pressed="false">显示</button></div>' +
              '</div>' +
              (flow.needsReauth ? (
                '<div class="settings-box">' +
                  '<p class="account-lead" style="margin-bottom:6px;">为了保护账号，再验证一次邮箱。</p>' +
                  '<div class="field-row" style="margin-bottom:6px;"><button id="btn-send-reauth" type="button" class="btn btn-secondary btn-xs">发送验证码</button></div>' +
                  '<input id="account-code" class="input mono" type="text" inputmode="numeric" autocomplete="one-time-code" placeholder="输入邮箱里的数字验证码">' +
                '</div>'
              ) : '') +
            '</form>' +
          '</div>',
          [
            { label: "取消", cls: "btn-secondary", keepOpen: true, onClick: function () { flow.needsReauth = false; renderStep("manage"); } },
            { label: "保存新密码", cls: "btn-primary", defaultFocus: true, keepOpen: true, onClick: function () { $("account-form").requestSubmit(); } }
          ]
        );
        cloudRuntime.modalDisposeHook = disposeModalSession;
        setDialogSize(false);
        attachViewportFit();
        wirePasswordToggles($("modal-body"));
        if ($("btn-send-reauth")) {
          $("btn-send-reauth").addEventListener("click", function () {
            acc.requestReauth().then(function (r) {
              if (!r.ok) setModalError(r.message);
              else showToast(r.message, { tone: "info" });
            });
          });
        }
        $("account-form").addEventListener("submit", function (e) {
          e.preventDefault();
          if (flow.busy) return;
          setModalError("");
          var cur = $("account-password").value;
          var p1 = $("account-new-password").value;
          var p2 = $("account-confirm-password").value;
          var nonce = $("account-code") ? $("account-code").value.trim() : "";
          if (p1 !== p2) { setModalError("两次密码不一样，请再输一次。", "account-confirm-password"); return; }
          flow.busy = true;
          acc.changePassword(cur, p1, nonce).then(function (r) {
            flow.busy = false;
            if (!r.ok) {
              if (r.needsReauth) { flow.needsReauth = true; renderStep("change"); setModalError(r.message); return; }
              setModalError(r.message);
              return;
            }
            flow.needsReauth = false;
            cloudRuntime.sync.bindOwner(null, 0);
            switchWorkspace("guest");
            showToast(r.message, { tone: "ok" });
            renderStep("login");
          });
        });
        return;
      }

      /* ---------- STEP: MANAGE (Account & Sync Hub) ---------- */
      if (stepName === "manage") {
        var counts = syncSum ? syncSum.counts : { clean: 0, queued: 0, conflict: 0, offline: 0 };
        var pendingTotal = syncSum ? syncSum.pendingCount : 0;
        var hasDiskLegacy = !!(appState.probe && appState.probe.host && appState.probe.host.diskAvailable && appState.probe.legacy && appState.probe.legacy.status === "present" && appState.probe.legacy.originInfo && appState.probe.legacy.originInfo.templateKey === "route-b-140h");
        var isLegacyLinkedToMe = !!(cloudRuntime.legacyLink && cloudRuntime.legacyLink.owner === snap.owner && cloudRuntime.legacyLink.planId);
        var isLegacyLinkedToOther = !!(cloudRuntime.legacyLink && cloudRuntime.legacyLink.owner && cloudRuntime.legacyLink.owner !== snap.owner);

        var primaryLabel = "立即同步";
        var primaryAction = function () { triggerManualCloudSync(); closeModal(); };
        if (snap.phase === "reauthRequired") {
          primaryLabel = "重新登录";
          primaryAction = function () { renderStep("login"); };
        } else if (syncSum && syncSum.conflictCount > 0) {
          primaryLabel = "核对记录";
          primaryAction = function () {
            var firstCid = Object.keys(syncSum.plans).find(function (k) { return syncSum.plans[k].state === "conflict"; });
            flow.conflictPlanId = firstCid || "";
            renderStep("conflict");
          };
        }

        var htmlManage =
          '<div class="account-panel" data-step="manage">' +
            '<div class="account-host-bar">' +
              '<span><strong>' + esc(snap.emailMasked) + '</strong> · ' + esc(snap.projectHost) + '</span>' +
              '<span class="badge">' + esc(isAccountWorkspace() ? '账号计划' : '正在看本机计划') + '</span>' +
            '</div>' +
            '<p class="account-lead">同步只保存在你的账号，不会发到队友群。上次同步：' + esc(formatLocalDateTime(syncSum && syncSum.lastSuccessAt)) + '</p>' +
            '<div class="account-stat-grid">' +
              '<div class="account-stat-box"><div class="account-stat-num">' + counts.clean + '</div><div class="account-stat-lbl">已同步</div></div>' +
              '<div class="account-stat-box"><div class="account-stat-num">' + pendingTotal + '</div><div class="account-stat-lbl">待同步</div></div>' +
              '<div class="account-stat-box"><div class="account-stat-num">' + counts.conflict + '</div><div class="account-stat-lbl">需核对</div></div>' +
            '</div>' +
            '<div class="field-row">' +
              '<button type="button" class="btn btn-secondary btn-sm" data-mgr="switch_space">' + (isAccountWorkspace() ? '返回仅本机计划' : '切到账号计划') + '</button>' +
              '<button type="button" class="btn btn-secondary btn-sm" data-mgr="import_local">从本机加入</button>' +
              '<button type="button" class="btn btn-secondary btn-sm" data-mgr="recovery">查看替换前的记录</button>' +
              '<button type="button" class="btn btn-secondary btn-sm" data-mgr="toggle_pause">' + (syncSum && syncSum.paused ? '恢复自动同步' : '暂停自动同步') + '</button>' +
            '</div>' +
            (hasDiskLegacy ? (
              '<div class="settings-box">' +
                '<div class="settings-box-title">本机原版寒假计划（2027 路线 B）</div>' +
                '<p class="account-lead" style="margin-bottom:8px;">' +
                  (isLegacyLinkedToMe
                    ? '已开启原版关联同步。飞书个人 6 表、配置和本地题库仍只留在这台电脑。'
                    : (isLegacyLinkedToOther ? '本机原版当前已关联另一个账号，不能直接接管。' : '默认关闭。开启后，这台电脑的原版打卡会与账号同步，其他设备只接收学习内容、不获得飞书个人表权限。')) +
                '</p>' +
                (!isLegacyLinkedToOther ? '<button type="button" class="btn btn-secondary btn-xs" data-mgr="legacy_link">' + (isLegacyLinkedToMe ? '解除原版关联…' : '让这台电脑的原版也跟着同步…') + '</button>' : '') +
              '</div>'
            ) : '') +
            (profileRuntime.pendingConflict ? (
              '<div class="banner banner-warn" style="padding:8px 10px;font-size:12.5px;display:flex;align-items:center;justify-content:space-between;gap:8px;">' +
                '<span>个人资料（头像/用户名）在两端有不同修改，需要核对选择。</span>' +
                '<button type="button" class="btn btn-secondary btn-xs" data-mgr="profile_edit">去核对</button>' +
              '</div>'
            ) : '') +
            '<div class="account-links">' +
              '<button type="button" class="btn btn-ghost btn-xs" data-mgr="profile_edit">编辑资料</button>' +
              (snap.provider === "selfhosted" ? '<button type="button" class="btn btn-ghost btn-xs" data-mgr="sessions">在线设备</button>' : '') +
              '<button type="button" class="btn btn-ghost btn-xs" data-mgr="change_pw">修改密码</button>' +
              '<button type="button" class="btn btn-ghost btn-xs" data-mgr="export_pub">导出公开连接文件</button>' +
              '<button type="button" class="btn btn-ghost btn-xs" data-mgr="change_srv">更换服务</button>' +
              '<button type="button" class="btn btn-ghost btn-xs" style="color:var(--danger-text);" data-mgr="logout">退出这台设备</button>' +
            '</div>' +
          '</div>';

        openModal("账号与同步", htmlManage, [
          { label: "关闭", cls: "btn-secondary" },
          { label: primaryLabel, cls: "btn-primary", defaultFocus: true, keepOpen: primaryLabel !== "立即同步", onClick: primaryAction }
        ]);
        cloudRuntime.modalDisposeHook = disposeModalSession;
        setDialogSize(false);
        attachViewportFit();

        $("modal-body").querySelectorAll("[data-mgr]").forEach(function (btn) {
          btn.addEventListener("click", function () {
            var act = btn.getAttribute("data-mgr");
            if (act === "switch_space") { closeModal(); switchWorkspace(isAccountWorkspace() ? "guest" : "account"); }
            else if (act === "import_local") renderStep("import_local");
            else if (act === "recovery") renderStep("recovery");
            else if (act === "toggle_pause") {
              if (syncSum && syncSum.paused) cloudRuntime.sync.resumeSync();
              else cloudRuntime.sync.pause();
              renderStep("manage");
            }
            else if (act === "profile_edit") { closeModal(); openProfileModal(savedTrigger); }
            else if (act === "sessions") renderStep("sessions");
            else if (act === "change_pw") renderStep("change");
            else if (act === "export_pub") {
              try {
                triggerDownloadFile("workbench-cloud.public.json", acc.exportPublicConfig());
                showToast("已导出公开连接文件（不含账号密码或学习记录）", { tone: "ok" });
              } catch (e) { setModalError(e.message); }
            }
            else if (act === "change_srv") {
              if (pendingTotal > 0) {
                setModalError("还有 " + pendingTotal + " 份计划未同步，请先同步或退出当前账号后再更换服务。");
                return;
              }
              acc.signOutLocal().then(function () {
                cloudRuntime.sync.bindOwner(null, 0);
                switchWorkspace("guest");
                renderStep("setup");
              });
            }
            else if (act === "legacy_link") renderStep("legacy_link");
            else if (act === "logout") renderStep("logout");
          });
        });
        return;
      }

      /* ---------- STEP: SESSIONS (S08: Active Login Sessions with hasMore & neutral labels) ---------- */
      if (stepName === "sessions") {
        openModal("登录会话管理",
          '<div class="account-panel" data-step="sessions">' +
            '<p class="account-lead">查看当前账号仍持有有效登录凭证的会话（不代表对方此刻在线），可随时下线其他会话。</p>' +
            '<div id="account-sessions-box" class="account-sessions-list"><div class="muted" style="font-size:12.5px;">正在读取登录会话…</div></div>' +
          '</div>',
          [
            { label: "返回账号中心", cls: "btn-secondary", keepOpen: true, onClick: function () { renderStep("manage"); } },
            { label: "退出其他设备", cls: "btn-primary", keepOpen: true, onClick: function (btn) {
              btn.disabled = true;
              acc.signOutOtherDevices().then(function (r) {
                btn.disabled = false;
                if (!r.ok) { setModalError(r.message); return; }
                showToast("已下线其他全部登录会话", { tone: "ok" });
                renderStep("sessions");
              });
            }}
          ]
        );
        cloudRuntime.modalDisposeHook = disposeModalSession;
        setDialogSize(false);
        attachViewportFit();
        acc.listSessions().then(function (res) {
          var box = $("account-sessions-box");
          if (!box) return;
          if (!res.ok) {
            box.innerHTML = '<div class="muted" style="font-size:12.5px;">' + esc(res.unsupported ? "当前同步服务不支持登录会话列表。" : (res.message || "暂无法读取登录会话。")) + '</div>';
            return;
          }
          var list = res.sessions || [];
          if (list.length === 0) {
            box.innerHTML = '<div class="muted" style="font-size:12.5px;">暂无其他有效登录会话。</div>';
            return;
          }
          var moreNote = res.hasMore
            ? '<div class="muted" style="font-size:11.5px;margin-bottom:6px;">当前仅显示本机及最近 50 条有效登录会话；如需一次性清理更早会话，可点击「退出其他设备」。</div>'
            : '';
          box.innerHTML = moreNote + list.map(function (s) {
            return '<div class="account-session-row">' +
              '<div><div><strong>' + (s.current ? '当前登录会话' : '登录会话') + '</strong>' + (s.current ? ' <span class="badge">本机</span>' : '') + '</div>' +
              '<div class="muted mono" style="font-size:11.5px;">登录于 ' + esc(formatLocalDateTime(s.created_at)) + '</div></div>' +
              (s.current ? '' : '<button type="button" class="btn btn-secondary btn-xs" data-revoke-sid="' + esc(s.id) + '">下线</button>') +
            '</div>';
          }).join("");
          box.querySelectorAll("[data-revoke-sid]").forEach(function (rb) {
            rb.addEventListener("click", function () {
              var sid = rb.getAttribute("data-revoke-sid");
              rb.disabled = true;
              acc.revokeSession(sid).then(function (rr) {
                if (!rr.ok) { rb.disabled = false; setModalError(rr.message); return; }
                showToast("已下线该登录会话", { tone: "ok" });
                renderStep("sessions");
              });
            });
          });
        });
        return;
      }

      /* ---------- STEP: FIRST-SYNC REVIEW (Section 3.2) ---------- */
      if (stepName === "review") {
        var rm = flow.reviewModel;
        if (!rm) { renderStep("manage"); return; }
        var gList = rm.guestPlans || [];
        var rList = rm.remotePlans || [];

        var guestCardsHtml = gList.length > 0
          ? gList.map(function (g, idx) {
              var sameRemote = rList.find(function (r) {
                return CS.stableStringify(r.payload) === CS.stableStringify(g.payload);
              });
              return (
                '<div class="sync-plan-card">' +
                  '<label>' +
                    '<input type="checkbox" class="rev-guest-chk" data-g-idx="' + idx + '">' +
                    '<span><strong>' + esc(g.summary.title) + '</strong>' + (g.isLegacy ? ' <span class="badge">本机原版</span>' : '') + '</span>' +
                  '</label>' +
                  '<div class="sync-plan-meta">' +
                    esc(g.summary.start + " 至 " + g.summary.end) + '<br>' +
                    '打卡 ' + g.summary.logsCount + ' 条（' + esc(g.summary.timeText) + '）· 任务 ' + g.summary.doneTasks + '/' + g.summary.totalTasks + ' · 错题 ' + g.summary.mistakesCount + '<br>' +
                    '本机修改：' + esc(formatLocalDateTime(g.updatedAt)) +
                    (sameRemote ? '<br><strong style="color:var(--success-text);">内容与云端一份完全相同，可只用云端这份</strong>' : '') +
                  '</div>' +
                '</div>'
              );
            }).join("")
          : '<div class="muted" style="font-size:12.5px;">这台设备目前没有未加入的游客计划。</div>';

        var remoteCardsHtml = rList.length > 0
          ? rList.map(function (r) {
              return (
                '<div class="sync-plan-card">' +
                  '<div><strong>' + esc(r.summary.title) + '</strong> <span class="badge">原有云端</span></div>' +
                  '<div class="sync-plan-meta">' +
                    esc(r.summary.start + " 至 " + r.summary.end) + '<br>' +
                    '打卡 ' + r.summary.logsCount + ' 条（' + esc(r.summary.timeText) + '）· 任务 ' + r.summary.doneTasks + '/' + r.summary.totalTasks + ' · 错题 ' + r.summary.mistakesCount + '<br>' +
                    '云端更新：' + esc(formatLocalDateTime(r.updatedAt)) + '（版本 ' + r.revision + '）' +
                  '</div>' +
                '</div>'
              );
            }).join("")
          : '<div class="muted" style="font-size:12.5px;">云端账号目前还是空的。</div>';

        var replacePairHtml = (gList.length > 0 && rList.length > 0)
          ? ('<div id="rev-replace-box" class="settings-box" hidden>' +
               '<div class="settings-box-title">选择要替换的一对计划（需同类型）</div>' +
               '<div class="grid-2" style="gap:8px;margin-top:6px;">' +
                 '<label class="field-group"><span class="field-label">本机计划</span><select id="rev-pair-guest" class="select select-sm">' +
                   gList.map(function (g, i) { return '<option value="' + i + '">' + esc(g.summary.title + "（" + g.summary.logsCount + " 条）") + '</option>'; }).join("") +
                 '</select></label>' +
                 '<label class="field-group"><span class="field-label">被替换的云端计划</span><select id="rev-pair-remote" class="select select-sm">' +
                   rList.map(function (r, i) { return '<option value="' + i + '">' + esc(r.summary.title + "（" + r.summary.logsCount + " 条）") + '</option>'; }).join("") +
                 '</select></label>' +
               '</div>' +
             '</div>')
          : '';

        var htmlRev =
          '<div class="account-panel" data-step="review">' +
            '<p class="account-lead">你这台设备有 ' + gList.length + ' 份计划，账号里有 ' + rList.length + ' 份。先选要带走的内容，原文件会保留。</p>' +
            '<div class="banner banner-info" style="padding:8px 10px;font-size:12.5px;">会同步计划、打卡、笔记、成绩和错题。飞书连接、题库文件和背景留在本机。服务管理者有数据库管理权限。</div>' +
            '<div class="sync-compare">' +
              '<div class="sync-col"><div class="sync-col-title">这台设备（勾选要复制到账号的计划）</div>' + guestCardsHtml + '</div>' +
              '<div class="sync-col"><div class="sync-col-title">账号云端</div>' + remoteCardsHtml + '</div>' +
            '</div>' +
            '<div class="sync-choice-group" role="radiogroup" aria-label="同步方式">' +
              '<label class="sync-choice-item"><input type="radio" name="rev-mode" value="keep_both" checked><span><strong>两边都保留（推荐）</strong>：把上面勾选的本机计划复制为账号新计划，同时保留所有云端计划与本机原文件。</span></label>' +
              (rList.length > 0 ? '<label class="sync-choice-item"><input type="radio" name="rev-mode" value="use_cloud"><span><strong>仅使用云端计划</strong>：打开云端计划，本机原文件继续留在“仅本机计划”。</span></label>' : '') +
              (gList.length > 0 && rList.length > 0 ? '<label class="sync-choice-item"><input type="radio" name="rev-mode" value="replace_cloud"><span><strong>用本机替换指定云端计划</strong>：先保存云端旧记录到恢复中心，再二次确认替换。</span></label>' : '') +
            '</div>' +
            replacePairHtml +
          '</div>';

        openModal("核对两边的计划", htmlRev, [
          { label: "稍后决定", cls: "btn-secondary", onClick: function () {
            cloudRuntime.sync.decideFirstSync({ action: "defer" });
          }},
          { label: "按选择继续", cls: "btn-primary", defaultFocus: true, keepOpen: true, onClick: function (btn) {
            if (flow.busy) return;
            setModalError("");
            var modeEl = $("modal-body").querySelector('input[name="rev-mode"]:checked');
            var mode = modeEl ? modeEl.value : "keep_both";
            var checkedGuests = [];
            $("modal-body").querySelectorAll(".rev-guest-chk:checked").forEach(function (c) {
              var g = gList[Number(c.getAttribute("data-g-idx"))];
              if (g) checkedGuests.push(g);
            });
            var allRemoteIds = rList.map(function (r) { return r.planId; });

            if (mode === "replace_cloud") {
              var gi = Number($("rev-pair-guest").value);
              var ri = Number($("rev-pair-remote").value);
              var gItem = gList[gi], rItem = rList[ri];
              if (!gItem || !rItem) { setModalError("请选择要替换的一对计划。"); return; }
              if (gItem.payload.plan.mode !== rItem.payload.plan.mode) {
                setModalError("只能用同类型计划替换（通用计划与内置示范不能互相替换）。");
                return;
              }
              flow.replaceSpec = {
                kind: "first_sync_replace",
                title: rItem.summary.title,
                directionText: "将用本机《" + gItem.summary.title + "》（" + gItem.summary.logsCount + " 条打卡、" + gItem.summary.mistakesCount + " 条错题）替换云端《" + rItem.summary.title + "》（" + rItem.summary.logsCount + " 条打卡、" + rItem.summary.mistakesCount + " 条错题）。原来的云端记录会先保存在这台设备，可从「查看替换前的记录」找回。",
                confirmLabel: "确认替换云端",
                execute: function () {
                  return cloudRuntime.sync.decideFirstSync({
                    action: "replace_cloud",
                    selectedGuests: [],
                    replacePairs: [{ guest: gItem, targetRemotePlanId: rItem.planId, expectedRemoteRev: rItem.revision }],
                    remoteIdsToPull: allRemoteIds.filter(function (id) { return id !== rItem.planId; })
                  });
                }
              };
              renderStep("replace");
              return;
            }

            if (mode === "keep_both" && gList.length > 0 && rList.length === 0 && checkedGuests.length === 0) {
              setModalError("请先勾选至少一份要复制到账号的本机计划，或点击「稍后决定」。");
              return;
            }

            flow.busy = true;
            btn.disabled = true; btn.textContent = "正在处理…";
            cloudRuntime.sync.decideFirstSync({
              action: mode,
              selectedGuests: mode === "keep_both" ? checkedGuests : [],
              remoteIdsToPull: allRemoteIds
            }).then(function (res) {
              flow.busy = false;
              if (!res || !res.ok) {
                btn.disabled = false; btn.textContent = "按选择继续";
                setModalError((res && res.message) || "处理失败，请重试。");
                return;
              }
              closeModal();
              switchWorkspace("account", res.openedPlanId || "");
              showToast("已完成核对并进入账号工作区（原文件仍保留在本机）", { tone: "ok" });
              announceCloudStatus("已完成计划核对并开启云同步");
            }).catch(function (err) {
              flow.busy = false;
              btn.disabled = false; btn.textContent = "按选择继续";
              setModalError((err && err.message) || "处理失败，请重试。");
            });
          }}
        ]);
        cloudRuntime.modalDisposeHook = disposeModalSession;
        setDialogSize(true);
        attachViewportFit();

        $("modal-body").querySelectorAll('input[name="rev-mode"]').forEach(function (radio) {
          radio.addEventListener("change", function () {
            var box = $("rev-replace-box");
            if (box) box.hidden = radio.value !== "replace_cloud";
          });
        });
        return;
      }

      /* ---------- STEP: CONFLICT DIFF & PER-ITEM RESOLVER (Section 3.4 & 4.2) ---------- */
      if (stepName === "conflict") {
        var pidC = flow.conflictPlanId;
        var pSt = syncSum && syncSum.plans ? syncSum.plans[pidC] : null;
        var model = pSt && pSt.conflictModel;
        if (!model) {
          openModal("当前没有待核对的差异", "<p>这份计划已恢复一致或已被处理。</p>", [{ label: "关闭", cls: "btn-primary", defaultFocus: true }]);
          cloudRuntime.modalDisposeHook = disposeModalSession;
          return;
        }

        var diffs = model.conflicts || [];
        var allowPerItem = isConflictModelPerItemEligible(model);
        if (!allowPerItem) flow.perItemMode = false;
        var diffCardsHtml = diffs.map(function (c, i) {
          var isNote = c.kind === "dailyNote";
          var perItemControls = (flow.perItemMode && allowPerItem)
            ? ('<div class="field-row" style="margin-top:6px;">' +
                 '<label style="cursor:pointer;font-size:12.5px;"><input type="radio" name="ci-' + i + '" value="local" checked> 用本机</label>' +
                 '<label style="cursor:pointer;font-size:12.5px;"><input type="radio" name="ci-' + i + '" value="remote"> 用云端</label>' +
                 (isNote ? '<label style="cursor:pointer;font-size:12.5px;"><input type="radio" name="ci-' + i + '" value="manual"> 手动整理（≤1000字）</label>' : '') +
               '</div>' +
               (isNote ? '<textarea id="ci-note-' + i + '" class="textarea" maxlength="1000" style="margin-top:6px;" hidden>' + esc((c.localValue || "") + "\n---\n" + (c.remoteValue || "")) + '</textarea>' : ''))
            : '';
          return (
            '<div class="sync-diff-card">' +
              '<div class="sync-diff-head">' + esc(c.label) + '</div>' +
              '<div class="sync-compare">' +
                '<div class="sync-col"><div class="sync-col-title">这台设备</div><div class="sync-diff-val">' + esc(c.localSummary) + '</div></div>' +
                '<div class="sync-col"><div class="sync-col-title">另一台设备（云端）</div><div class="sync-diff-val">' + esc(c.remoteSummary) + '</div></div>' +
              '</div>' +
              perItemControls +
            '</div>'
          );
        }).join("");

        var htmlConf =
          '<div class="account-panel" data-step="conflict">' +
            '<p class="account-lead">《' + esc(model.title) + '》共有 ' + diffs.length + ' 处不同（本机 ' + model.localSummary.logsCount + ' 条打卡 / ' + esc(model.localSummary.timeText) + '，云端 ' + model.remoteSummary.logsCount + ' 条打卡 / ' + esc(model.remoteSummary.timeText) + '）。同一条记录不会自动相加。' + (!allowPerItem ? '当前含整组或版本阻断项，请使用下方整份处理选项。' : '') + '</p>' +
            '<div class="sync-diff-list">' + diffCardsHtml + '</div>' +
            '<div class="account-links">' +
              (allowPerItem ? '<button type="button" class="btn btn-secondary btn-xs" data-cf-act="toggle_per_item">' + (flow.perItemMode ? '收起逐条选择' : '逐条核对') + '</button>' : '') +
              '<button type="button" class="btn btn-secondary btn-xs" data-cf-act="keep_local">用这台设备的记录…</button>' +
              '<button type="button" class="btn btn-secondary btn-xs" data-cf-act="use_remote">采用云端记录…</button>' +
            '</div>' +
          '</div>';

        var cfButtons = [{ label: "稍后处理", cls: "btn-secondary" }];
        if (flow.perItemMode && allowPerItem && model.candidateMerged) {
          cfButtons.push({
            label: "保存逐条核对结果",
            cls: "btn-primary",
            defaultFocus: true,
            keepOpen: true,
            onClick: function (btn) {
              if (flow.busy) return;
              var built = JSON.parse(JSON.stringify(model.candidateMerged));
              var notePresence = Object.create(null);
              for (var i = 0; i < diffs.length; i++) {
                var c = diffs[i];
                var pickEl = $("modal-body").querySelector('input[name="ci-' + i + '"]:checked');
                var pick = pickEl ? pickEl.value : "local";
                var resPick = applySingleConflictPick(built, c, pick, $("ci-note-" + i) ? $("ci-note-" + i).value : "", notePresence);
                if (!resPick || !resPick.ok) {
                  setModalError((resPick && resPick.error) || "该冲突项不支持逐条提交，请改用整份保留或替换。");
                  return;
                }
              }
              finalizeDailyNotePresence(built, notePresence);
              flow.busy = true; btn.disabled = true; btn.textContent = "正在保存…";
              cloudRuntime.sync.resolveConflict(pidC, { choice: "custom_merged", payload: built }).then(function (r) {
                flow.busy = false;
                if (!r || !r.ok) { btn.disabled = false; btn.textContent = "保存逐条核对结果"; setModalError((r && r.message) || "提交失败"); return; }
                closeModal();
                showToast("已保存逐条核对结果并同步", { tone: "ok" });
                announceCloudStatus("冲突已解决并同步");
              });
            }
          });
        } else {
          cfButtons.push({
            label: "两份都保留（推荐）",
            cls: "btn-primary",
            defaultFocus: true,
            keepOpen: true,
            onClick: function (btn) {
              if (flow.busy) return;
              flow.busy = true; btn.disabled = true; btn.textContent = "正在保存…";
              cloudRuntime.sync.resolveConflict(pidC, { choice: "keep_both" }).then(function (r) {
                flow.busy = false;
                if (!r || !r.ok) { btn.disabled = false; btn.textContent = "两份都保留（推荐）"; setModalError((r && r.message) || "处理失败"); return; }
                closeModal();
                refreshPlanListMeta().then(function () { if (appState.overlayMode === "picker") render(); });
                showToast("已将本机版本另存为独立副本，原计划已跟随云端", { tone: "ok" });
                announceCloudStatus("两份记录均已保留");
              });
            }
          });
        }

        openModal("两台设备都改了这份计划", htmlConf, cfButtons);
        cloudRuntime.modalDisposeHook = disposeModalSession;
        setDialogSize(true);
        attachViewportFit();

        if (flow.perItemMode) {
          diffs.forEach(function (c, i) {
            if (c.kind === "dailyNote") {
              $("modal-body").querySelectorAll('input[name="ci-' + i + '"]').forEach(function (rad) {
                rad.addEventListener("change", function () {
                  var ta = $("ci-note-" + i);
                  if (ta) ta.hidden = rad.value !== "manual";
                });
              });
            }
          });
        }

        $("modal-body").querySelectorAll("[data-cf-act]").forEach(function (b) {
          b.addEventListener("click", function () {
            var a = b.getAttribute("data-cf-act");
            if (a === "toggle_per_item") { flow.perItemMode = !flow.perItemMode; renderStep("conflict"); }
            else if (a === "keep_local") {
              flow.replaceSpec = {
                kind: "conflict_keep_local",
                title: model.title,
                directionText: "将用本机 " + model.localSummary.logsCount + " 条打卡替换云端 " + model.remoteSummary.logsCount + " 条打卡。原来的云端记录会保存在这台设备，可从「查看替换前的记录」找回。",
                confirmLabel: "确认替换云端",
                execute: function () { return cloudRuntime.sync.resolveConflict(pidC, { choice: "keep_local" }); }
              };
              renderStep("replace");
            } else if (a === "use_remote") {
              flow.replaceSpec = {
                kind: "conflict_use_remote",
                title: model.title,
                directionText: "将用云端 " + model.remoteSummary.logsCount + " 条打卡替换这台设备的 " + model.localSummary.logsCount + " 条打卡。原来的本机记录会保存在这台设备，可从「查看替换前的记录」找回。",
                confirmLabel: "确认替换本机",
                execute: function () { return cloudRuntime.sync.resolveConflict(pidC, { choice: "use_remote" }); }
              };
              renderStep("replace");
            }
          });
        });
        return;
      }

      /* ---------- STEP: REPLACE DOUBLE-CONFIRM (Section 4.2, default focus BACK!) ---------- */
      if (stepName === "replace" && flow.replaceSpec) {
        var sp = flow.replaceSpec;
        openModal("确认替换《" + sp.title + "》吗？",
          '<div class="account-panel" data-step="replace">' +
            '<p class="account-lead">' + esc(sp.directionText) + '</p>' +
            '<div class="banner banner-warn" style="padding:8px 10px;font-size:12.5px;">系统会先写入恢复快照并回读校验，校验失败将中止替换。</div>' +
          '</div>',
          [
            { label: "返回核对", cls: "btn-secondary", defaultFocus: true, keepOpen: true, onClick: function () {
              renderStep(sp.kind === "first_sync_replace" ? "review" : "conflict");
            }},
            { label: sp.confirmLabel, cls: "btn-danger", keepOpen: true, onClick: function (btn) {
              if (flow.busy) return;
              flow.busy = true; btn.disabled = true; btn.textContent = "正在备份并替换…";
              sp.execute().then(function (r) {
                flow.busy = false;
                if (!r || !r.ok) {
                  btn.disabled = false; btn.textContent = sp.confirmLabel;
                  setModalError((r && r.message) || "替换未完成，原数据已保护。");
                  return;
                }
                closeModal();
                if (sp.kind === "first_sync_replace") {
                  switchWorkspace("account", r.openedPlanId || "");
                } else {
                  refreshPlanListMeta().then(function () { if (appState.overlayMode === "picker") render(); });
                }
                showToast("已完成替换，旧记录已保存在恢复中心", { tone: "ok" });
              }).catch(function (err) {
                flow.busy = false; btn.disabled = false; btn.textContent = sp.confirmLabel;
                setModalError((err && err.message) || "替换失败，已保留原记录。");
              });
            }}
          ]
        );
        cloudRuntime.modalDisposeHook = disposeModalSession;
        setDialogSize(false);
        return;
      }

      /* ---------- STEP: RECOVERY CENTER ---------- */
      if (stepName === "recovery") {
        cloudRuntime.sync.listRecoverySnapshots().then(function (snaps) {
          var listHtml = snaps.length > 0
            ? snaps.map(function (s, idx) {
                return (
                  '<div class="sync-plan-card">' +
                    '<div><strong>' + esc(s.title) + '</strong> <span class="badge">' + esc(s.source === "remote_before_replace" ? "替换前云端" : (s.source === "before_reset" ? "清空前" : "替换前本机")) + '</span></div>' +
                    '<div class="sync-plan-meta">' + esc(formatLocalDateTime(s.createdAt)) + ' · 打卡 ' + (s.summary ? s.summary.logsCount : 0) + ' 条（' + esc(s.summary ? s.summary.timeText : "") + '）</div>' +
                    '<div class="field-row" style="margin-top:6px;">' +
                      '<button type="button" class="btn btn-primary btn-xs" data-rec-restore="' + idx + '">恢复为新计划</button>' +
                      '<button type="button" class="btn btn-secondary btn-xs" data-rec-export="' + idx + '">导出备份</button>' +
                      '<button type="button" class="btn btn-ghost btn-xs" data-rec-del="' + idx + '">清理</button>' +
                    '</div>' +
                  '</div>'
                );
              }).join("")
            : '<div class="muted" style="font-size:13px;">还没有替换或清空前的恢复记录。</div>';

          openModal("替换前的记录（恢复中心）",
            '<div class="account-panel" data-step="recovery">' +
              '<p class="account-lead">恢复总是创建一份独立的新计划，不会覆盖其他设备正在修改的记录。</p>' +
              listHtml +
            '</div>',
            [{ label: "返回", cls: "btn-secondary", defaultFocus: true, keepOpen: true, onClick: function () { renderStep("manage"); } }]
          );
          cloudRuntime.modalDisposeHook = disposeModalSession;
          setDialogSize(true);
          $("modal-body").querySelectorAll("[data-rec-restore]").forEach(function (b) {
            b.addEventListener("click", function () {
              var s = snaps[Number(b.getAttribute("data-rec-restore"))];
              if (!s) return;
              b.disabled = true; b.textContent = "恢复中…";
              cloudRuntime.sync.restoreRecoverySnapshot(s.planId, s.snapshotId).then(function (r) {
                closeModal();
                switchWorkspace("account", r.newPlanId);
                showToast("已恢复为独立新计划，原记录仍保留", { tone: "ok" });
              }).catch(function (err) { b.disabled = false; b.textContent = "恢复为新计划"; setModalError((err && err.message) || "恢复失败"); });
            });
          });
          $("modal-body").querySelectorAll("[data-rec-export]").forEach(function (b) {
            b.addEventListener("click", function () {
              var s = snaps[Number(b.getAttribute("data-rec-export"))];
              if (!s) return;
              var out = JSON.stringify({ kind: "study-backup", backupVersion: 1, exportedAt: new Date().toISOString(), plan: s.payload.plan, progress: s.payload.progress }, null, 2);
              triggerDownloadFile("recovery-" + S.todayIso().replace(/-/g, "") + ".study-backup.json", out);
              showToast("已导出恢复备份", { tone: "ok" });
            });
          });
          $("modal-body").querySelectorAll("[data-rec-del]").forEach(function (b) {
            b.addEventListener("click", function () {
              var s = snaps[Number(b.getAttribute("data-rec-del"))];
              if (!s) return;
              cloudRuntime.sync.deleteRecoverySnapshot(s.planId, s.snapshotId).then(function () { renderStep("recovery"); });
            });
          });
        });
        return;
      }

      /* ---------- STEP: CONFIRM CROSS-DEVICE RESET (Account Plan) ---------- */
      if (stepName === "confirm_reset_all" && flow.resetSpec) {
        var rs = flow.resetSpec;
        openModal("确认清空所有设备的进度吗？",
          '<div class="account-panel" data-step="confirm_reset_all">' +
            '<p class="account-lead">即将清空《' + esc(rs.planTitle) + '》在所有同步设备上的 ' + rs.logsCount + ' 条学习记录、任务状态和笔记。</p>' +
            '<div class="banner banner-warn" style="padding:8px 10px;font-size:12.5px;">清空前会先保存可回读的恢复副本；如果期间其他设备有新改动，本次确认将自动失效。</div>' +
          '</div>',
          [
            { label: "返回", cls: "btn-secondary", defaultFocus: true },
            { label: "确认清空所有设备进度", cls: "btn-danger", keepOpen: true, onClick: function (btn) {
              if (flow.busy) return;
              flow.busy = true; btn.disabled = true; btn.textContent = "正在备份并清空…";
              cloudRuntime.sync.resetAccountPlanEverywhere(rs.planId, rs.localRev, rs.remoteRev).then(function (r) {
                flow.busy = false;
                if (!r || !r.ok) { btn.disabled = false; btn.textContent = "确认清空所有设备进度"; setModalError((r && r.message) || "清空失败，原数据已保留。"); return; }
                closeModal();
                showToast("已清空该计划进度，旧记录已保存在恢复中心", { tone: "info" });
              }).catch(function (err) {
                flow.busy = false; btn.disabled = false; btn.textContent = "确认清空所有设备进度";
                setModalError((err && err.message) || "清空失败，原数据已保留。");
              });
            }}
          ]
        );
        cloudRuntime.modalDisposeHook = disposeModalSession;
        setDialogSize(false);
        return;
      }

      /* ---------- STEP: VOLUNTARY WINDOWS LEGACY LINK (P2-01, Section 3.3) ---------- */
      if (stepName === "legacy_link") {
        var isLinked = !!(cloudRuntime.legacyLink && cloudRuntime.legacyLink.owner === snap.owner && cloudRuntime.legacyLink.planId);
        openModal(isLinked ? "解除本机原版同步关联" : "让这台电脑的原版也跟着同步",
          '<div class="account-panel" data-step="legacy_link">' +
            (isLinked
              ? '<p class="account-lead">解除关联前，系统会先把当前学习内容保存成一份独立的账号计划副本，再解除本机原版绑定。本机原版与云端原件都会完整保留。</p>'
              : ('<p class="account-lead">这份原版退出后仍可在本机打开，其他设备同步来的学习内容也会留在这里。飞书连接、个人 6 表和本地题库只留这台电脑。</p>' +
                 '<label class="account-remember-label"><input id="chk-legacy-link-ack" type="checkbox"><span>我已确认这是个人电脑，自愿将本机原版学习记录接入当前账号同步。</span></label>')) +
          '</div>',
          [
            { label: "返回", cls: "btn-secondary", defaultFocus: true, keepOpen: true, onClick: function () { renderStep("manage"); } },
            { label: isLinked ? "安全解除关联" : "确认开启原版同步", cls: "btn-primary", keepOpen: true, onClick: function (btn) {
              if (!isLinked && (!$("chk-legacy-link-ack") || !$("chk-legacy-link-ack").checked)) {
                setModalError("请先勾选确认这是个人电脑并了解同步边界。");
                return;
              }
              btn.disabled = true; btn.textContent = "处理中…";
              toggleLegacyVoluntaryLink(!isLinked).then(function (r) {
                if (!r.ok) { btn.disabled = false; btn.textContent = isLinked ? "安全解除关联" : "确认开启原版同步"; setModalError(r.message); return; }
                showToast(isLinked ? "已安全解除本机原版关联，副本与原版均已保留" : "已开启本机原版关联同步", { tone: "ok" });
                renderStep("manage");
              });
            }}
          ]
        );
        cloudRuntime.modalDisposeHook = disposeModalSession;
        setDialogSize(false);
        return;
      }

      /* ---------- STEP: LOGOUT (Section 3.6 & 4.2) ---------- */
      if (stepName === "logout") {
        var pend = syncSum ? syncSum.pendingCount : 0;
        var confC = syncSum ? syncSum.conflictCount : 0;
        var isOff = typeof navigator !== "undefined" && navigator.onLine === false;
        var legNote = (cloudRuntime.legacyLink && cloudRuntime.legacyLink.owner === snap.owner)
          ? '<p class="account-lead" style="color:var(--warn-text);">本机原版退出期间将暂停同步，下次重新登录此账号时会提示核对改动。</p>'
          : '';
        var htmlOut =
          '<div class="account-panel" data-step="logout">' +
            '<p class="account-lead">' +
              (pend > 0 ? ('还有 ' + pend + ' 份计划没同步。') : '当前账号计划已同步。') +
              (confC > 0 ? ('另有 ' + confC + ' 份计划待核对。') : '') +
              '退出后仍保存在这台设备，再登录这个账号可以继续。' +
            '</p>' +
            (isOff ? '<p class="account-lead" style="color:var(--warn-text);">目前只能退出本机，联网后请留意账号安全。</p>' : '') +
            legNote +
          '</div>';

        var outBtns = [{ label: "取消", cls: "btn-secondary", defaultFocus: true, keepOpen: true, onClick: function () { renderStep("manage"); } }];
        if (pend > 0 && !isOff) {
          outBtns.push({
            label: "先同步",
            cls: "btn-secondary",
            keepOpen: true,
            onClick: function (btn) {
              btn.disabled = true; btn.textContent = "正在同步…";
              cloudRuntime.sync.reconcile({ manual: true }).then(function () { renderStep("logout"); });
            }
          });
        }
        outBtns.push({
          label: "保留在本机并退出",
          cls: "btn-danger",
          keepOpen: true,
          onClick: function (btn) {
            if (flow.busy) return;
            flow.busy = true; btn.disabled = true; btn.textContent = "正在保存并退出…";
            var flushP = store ? S.flushAndConfirm(store) : Promise.resolve({ ok: true });
            flushP.then(function (fl) {
              if (!fl.ok) {
                flow.busy = false; btn.disabled = false; btn.textContent = "保留在本机并退出";
                setModalError("当前还有未保存的本机修改，请先重试保存或导出备份再退出。");
                return;
              }
              cloudRuntime.sync.bindOwner(null, 0);
              return acc.signOutLocal().then(function (res) {
                closeModal();
                switchWorkspace("guest");
                var msg = (res && res.warning)
                  ? res.warning
                  : (res && !res.remoteRevoked ? "已退出这台设备（联网后请留意账号安全），本机副本已保留" : "已退出这台设备，本机副本已保留");
                showToast(msg, { tone: (res && res.warning) ? "warn" : "ok", persist: !!(res && res.warning) });
                announceCloudStatus("已退出账号");
              });
            });
          }
        });

        openModal("退出这台设备？", htmlOut, outBtns);
        cloudRuntime.modalDisposeHook = disposeModalSession;
        setDialogSize(false);
        return;
      }
    }

    ensureCloudReadyForInteractive(false).then(function () {
      if (savedTrigger) modalTrigger = savedTrigger;
      renderStep(initialStep);
    }).catch(function (err) {
      if (err && err.code === "MISSING_LIBRARY_ID") {
        openModal("需要重新核对本机账号库",
          "<p>检测到电脑上已有账号计划文件，但缺少库标识（library-id.json）。确认重新建立标识后，系统会先对比本机与云端内容，绝不自动覆盖。</p>",
          [
            { label: "取消", cls: "btn-secondary", defaultFocus: true },
            { label: "确认并重新核对", cls: "btn-primary", keepOpen: true, onClick: function () {
              ensureCloudReadyForInteractive(true).then(function () { renderStep(initialStep); })
                .catch(function (e2) { setModalError((e2 && e2.message) || "初始化失败"); });
            }}
          ]
        );
        return;
      }
      openModal("暂时无法打开同步设置", "<p>" + esc((err && err.message) || "本地存储不可用，请先导出备份。") + "</p>", [
        { label: "知道了", cls: "btn-primary", defaultFocus: true }
      ]);
    });
  }

  function isConflictModelPerItemEligible(model) {
    return CS ? CS.isConflictModelPerItemEligible(model) : false;
  }

  function finalizeDailyNotePresence(targetPayload, notePresence) {
    if (CS) CS.finalizeDailyNotePresence(targetPayload, notePresence);
  }

  function applySingleConflictPick(targetPayload, conflict, pick, manualText, notePresence) {
    if (!CS) return { ok: false, error: "云同步模块不可用。" };
    return CS.applySingleConflictPick(targetPayload, conflict, pick, manualText, notePresence);
  }

  function toggleLegacyVoluntaryLink(enable) {
    var snap = cloudRuntime.account ? cloudRuntime.account.inspect() : null;
    if (!snap || !snap.signedIn || !snap.owner) return Promise.resolve({ ok: false, message: "请先登录账号。" });
    var flushP = (store && store.isLegacy) ? S.flushAndConfirm(store) : Promise.resolve({ ok: true });
    return flushP.then(function (fRes) {
      if (!fRes || !fRes.ok) throw { message: "本机原版仍有未保存修改，请先重试保存后再操作。" };
      return S.readDiskLegacyLink();
    }).then(function (curRes) {
      if (!curRes || !curRes.ok) throw { message: (curRes && curRes.error) || "无法读取原版关联状态，已中止。" };
      var curLink = curRes.link || { version: 1, owner: null, planId: null, linkGeneration: 0 };
      if (enable) {
        if (curLink.owner && curLink.owner !== snap.owner) {
          throw { message: "本机原版已关联其他账号，不能直接覆盖。" };
        }
        if (curLink.owner === snap.owner && curLink.planId) {
          cloudRuntime.legacyLink = curLink;
          if (cloudRuntime.sync) cloudRuntime.sync.setLinkedLegacyPlanId(curLink.planId);
          return { ok: true, idempotent: true, link: curLink };
        }
        var newPlanId = S.generateId("p_");
        return S.writeDiskLegacyLink({
          expectedGeneration: curLink.linkGeneration,
          owner: snap.owner,
          planId: newPlanId
        }).then(function (wRes) {
          cloudRuntime.legacyLink = wRes.link;
          if (cloudRuntime.sync) cloudRuntime.sync.setLinkedLegacyPlanId(newPlanId);
          if (store && store.isLegacy) {
            store.linkedCloudOwner = snap.owner;
            store.linkedCloudPlanId = newPlanId;
            if (appState.ctx) bindGrowthContext(appState.ctx);
          }
          if (cloudRuntime.sync) cloudRuntime.sync.syncPlan(newPlanId, null).catch(function () {});
          return { ok: true, link: wRes.link };
        });
      }
      // F03 Unlink safely: check owner & pending outbox, encode WITH persistent aliases, verify digest conflict, log decision, read-back verify BEFORE clearing link!
      var linkedPid = curLink.planId;
      if (!curLink.owner || !linkedPid) {
        return { ok: true, idempotent: true, link: curLink };
      }
      if (curLink.owner !== snap.owner) {
        throw { message: "只能由原关联账号解除本机原版关联。" };
      }
      var pendingCheckP = (cloudRuntime.sync && typeof cloudRuntime.sync.hasPendingOutbox === "function")
        ? cloudRuntime.sync.hasPendingOutbox(snap.owner, linkedPid)
        : Promise.resolve(false);
      return pendingCheckP.then(function (hasOutbox) {
        if (hasOutbox) {
          throw { message: "该原版计划仍有待确认的云端写入，请先完成同步核对后再解除关联。" };
        }
        return S.readFreshLegacy(appState.probe);
      }).then(function (fresh) {
        if (!fresh || !fresh.ok || !fresh.exists) throw { message: "无法读取本机原版存档，已中止解绑。" };
        var norm = S.normalizeRouteB(fresh.rawObj, P.getBuiltinRouteB());
        var encP = (cloudRuntime.sync && typeof cloudRuntime.sync.encodeLegacyWithAliases === "function")
          ? cloudRuntime.sync.encodeLegacyWithAliases(snap.owner, linkedPid, norm)
          : Promise.resolve(CS.encodeLearning({ isLegacy: true, state: norm })).then(function (e) {
              if (!e.ok) return e;
              return CS.computePayloadDigest(e.payload).then(function (dig) { return { ok: true, payload: e.payload, digest: dig }; });
            });
        return encP.then(function (enc) {
          if (!enc || !enc.ok) throw { message: (enc && enc.message) || "原版学习内容校验失败，已中止解绑。" };
          var combined = CS.combineLocalOnly(enc.payload, null, { isLegacyTarget: false });
          if (!combined.ok) throw { message: combined.error || "生成独立副本失败" };
          var accRepo = S.openScopedRepo({ workspace: "account", owner: snap.owner, libraryId: cloudRuntime.libraryId }, appState.probe, cloudRuntime.db);
          var nowIso = new Date().toISOString();
          var decisionId = "unlink_" + linkedPid + "_" + curLink.linkGeneration;
          var saveDecision = function (phase) {
            if (!cloudRuntime.ledger || typeof cloudRuntime.ledger.putDecision !== "function") return Promise.resolve();
            return cloudRuntime.ledger.putDecision({
              owner: snap.owner,
              decisionId: decisionId,
              kind: "legacy_unlink",
              planId: linkedPid,
              linkGeneration: curLink.linkGeneration,
              expectedDigest: enc.digest,
              phase: phase,
              updatedAt: new Date().toISOString()
            });
          };
          var instObj = { instanceVersion: 1, id: linkedPid, revision: 1, createdAt: nowIso, updatedAt: nowIso, plan: combined.plan, progress: combined.progress };
          return saveDecision("prepared").then(function () {
            return accRepo.read(linkedPid).then(function (existingInst) {
              // F03: Never blindly overwrite an existing independent account instance with differing content!
              var existingEnc = CS.encodeLearning({ isLegacy: false, plan: existingInst.plan, progress: existingInst.progress });
              if (!existingEnc.ok) {
                throw { message: "账号目录中已有同编号副本且无法校验，已保留分支并中止覆盖。" };
              }
              return CS.computePayloadDigest(existingEnc.payload).then(function (existDig) {
                if (existDig !== enc.digest) {
                  throw { message: "账号目录中已有同编号独立副本且内容与原版不同，已中止覆盖以防数据丢失。" };
                }
                return existingInst;
              });
            }, function (readErr) {
              if (readErr && readErr.code === "NOT_FOUND") {
                return accRepo.create(instObj, { origin: "fork", suppressCommitEvent: true });
              }
              throw readErr;
            });
          }).then(function () {
            // Read back and verify identical canonical learning digest BEFORE clearing disk legacy link
            return accRepo.read(linkedPid).then(function (rbInst) {
              var rbEnc = CS.encodeLearning({ isLegacy: false, plan: rbInst.plan, progress: rbInst.progress });
              if (!rbEnc.ok) throw { message: "独立副本回读校验失败，已保留原版关联。" };
              return CS.computePayloadDigest(rbEnc.payload).then(function (rbDig) {
                if (rbDig !== enc.digest) throw { message: "独立副本回读摘要不一致，已保留原版关联。" };
                return saveDecision("localReady");
              });
            });
          }).then(function () {
            return S.writeDiskLegacyLink({
              expectedGeneration: curLink.linkGeneration,
              owner: null,
              planId: null,
              actorOwner: snap.owner
            });
          }).then(function (wRes) {
            cloudRuntime.legacyLink = wRes.link;
            if (cloudRuntime.sync) cloudRuntime.sync.setLinkedLegacyPlanId(null);
            if (store && store.isLegacy) {
              store.linkedCloudOwner = null;
              store.linkedCloudPlanId = null;
              if (appState.ctx) bindGrowthContext(appState.ctx);
            }
            return saveDecision("done").then(function () { return { ok: true, link: wRes.link }; });
          });
        });
      });
    }).catch(function (err) {
      return { ok: false, message: (err && err.message) || "操作失败" };
    });
  }

  function initCloudRuntimeAsync(probe) {
    if (!A || !CS) {
      cloudRuntime.unavailableReason = "请更新工作台后再同步";
      renderAccountChip();
      return Promise.resolve();
    }
    var env = A.checkCloudEnvironment();
    if (!env.supported) {
      cloudRuntime.ready = false;
      renderAccountChip();
      return Promise.resolve();
    }

    // Windows disk mode: check libraryId binding passively (NEVER creates folders on guest boot!)
    var host = probe && probe.host;
    var libPromise;
    if (host && host.diskAvailable) {
      if (host.accountPlansApi < 1) {
        cloudRuntime.unavailableReason = "请重启更新后的电脑端服务再使用账号同步";
        renderAccountChip();
        return Promise.resolve();
      }
      if (host.port && host.preferredPort && host.port !== host.preferredPort) {
        var portMsg = "当前本机服务运行在回退端口 127.0.0.1:" + host.port + "（默认端口为 " + host.preferredPort + "）。浏览器本地登录态、头像和奖励账本按端口隔离；如需找回原端口状态请从原入口重新打开。";
        cloudRuntime.portNotice = portMsg;
        if (!cloudRuntime.libraryWarning) showToast(portMsg, { tone: "warn", persist: true });
      }
      if (host.libraryIdCorrupt || host.libraryIdMissingWithFiles) {
        cloudRuntime.libraryWarning = "本机账号库标识异常或缺失，请重新登录核对后再同步。";
        renderAccountChip();
        return Promise.resolve();
      }
      if (!host.libraryId) {
        // Guest user on Windows who has never enabled cloud sync -> zero directory creation, zero IDB open, zero network!
        cloudRuntime.ready = true;
        renderAccountChip();
        return Promise.resolve();
      }
      cloudRuntime.libraryId = host.libraryId;
      libPromise = S.readCloudBootRecord("libraryBinding").then(function (prev) {
        if (prev && prev.libraryId && prev.libraryId !== host.libraryId) {
          cloudRuntime.libraryWarning = "本次打开的位置变了。原计划仍在电脑上，请用原入口打开，或重新登录核对。";
        }
        return host.libraryId;
      }).catch(function () { return host.libraryId; });
    } else {
      libPromise = Promise.resolve("");
    }

    return libPromise.then(function (libId) {
      return attachCloudDbAndEngines(libId, probe, true);
    }).catch(function () {
      renderAccountChip();
    });
  }

  function attachCloudDbAndEngines(libId, probe, allowAutoResume) {
    var normLib = libId || "";
    if (cloudRuntime.attachPromise && cloudRuntime.libraryId === normLib) {
      return cloudRuntime.attachPromise;
    }
    if (cloudRuntime.account && cloudRuntime.db && cloudRuntime.libraryId === normLib) {
      return Promise.resolve(true);
    }
    if (cloudRuntime.sync) { try { cloudRuntime.sync.dispose(); } catch (e) {} }
    if (cloudRuntime.db) { try { cloudRuntime.db.close(); } catch (e) {} }

    cloudRuntime.libraryId = normLib;
    var p = S.openCloudDb(normLib).then(function (db) {
      cloudRuntime.db = db;
      cloudRuntime.vault = A.createIdbVault(db);
      cloudRuntime.ledger = CS.createCloudLedger(db);
      cloudRuntime.account = A.createAccountClient({ vault: cloudRuntime.vault });
      cloudRuntime.sync = CS.createCloudSync({
        account: cloudRuntime.account,
        ledger: cloudRuntime.ledger,
        getScopeRepo: function (owner) {
          return S.openScopedRepo({ workspace: "account", owner: owner, libraryId: cloudRuntime.libraryId }, appState.probe || probe, cloudRuntime.db);
        },
        getActiveStore: function () { return store; },
        readLegacyState: function () { return S.readFreshLegacy(appState.probe || probe); },
        applyLegacyState: function (nextState, expectedDiskRev, opts) {
          if (store && store.isLegacy) return store.applyFromCloud(nextState, expectedDiskRev, opts);
          var rawDef = P.getBuiltinRouteB();
          var tmp = new S.LegacyStore({
            definition: rawDef,
            initialState: nextState,
            diskAvailable: !!(appState.probe && appState.probe.host.diskAvailable),
            diskExists: !!expectedDiskRev,
            diskRevision: expectedDiskRev || ""
          });
          return tmp.applyFromCloud(nextState, expectedDiskRev, opts).then(function (r) { tmp.dispose(); return r; }, function (e) { tmp.dispose(); throw e; });
        },
        isEditingBlocked: function (planId) {
          if (!appState.ctx) return false;
          var activeId = appState.ctx.id === "legacy" ? (cloudRuntime.legacyLink && cloudRuntime.legacyLink.planId) : appState.ctx.id;
          if (activeId !== planId) return false;
          return isUserCurrentlyEditing();
        },
        onPlanListChanged: function () {
          if (isAccountWorkspace()) {
            refreshPlanListMeta().then(function () {
              if (appState.overlayMode === "picker") render();
            });
          }
        }
      });

      cloudRuntime.account.onSessionChange(function (snap) {
        cloudRuntime.accountPhase = snap.phase;
        cloudRuntime.sessionEpoch = snap.sessionEpoch;
        if (!snap.signedIn) {
          stopGrowthFeedbackAndAudio();
          if (growthRuntime.ledgerClient) growthRuntime.ledgerClient.close();
          if (appState.ctx && appState.ctx.workspace === "account") {
            invalidateGrowthBinding();
          }
        }
        renderAccountChip();
        reloadProfileForCurrentScope({ syncIfAccount: !!(snap && snap.signedIn && snap.phase === "ready") });
      });
      cloudRuntime.sync.subscribeSummary(function () {
        renderAccountChip();
        if (typeof patchCloudIndicators === "function") patchCloudIndicators($("view-root"));
      });
      cloudRuntime.ready = true;
      renderAccountChip();

      function tryAutoConfigurePublicCloud() {
        if (!A || typeof global.fetch !== "function" || !global.location) return Promise.resolve(false);
        var proto = global.location.protocol;
        var hname = global.location.hostname;
        var isLocalLoopback = proto === "http:" && (hname === "127.0.0.1" || hname === "localhost");
        var isAndroidAssetHost = proto === "https:" && hname === "appassets.androidplatform.net";
        var canProbeOrigin = proto === "https:" || isLocalLoopback;
        if (!canProbeOrigin) return Promise.resolve(false);

        function fetchValidatedPublicConfig(relUrl, allowWindowsOk) {
          return global.fetch(relUrl, {
            method: "GET",
            cache: "no-store",
            credentials: "omit",
            redirect: "error",
            headers: { "Accept": "application/json" }
          }).then(function (resp) {
            if (!resp || !resp.ok) return null;
            return resp.text().catch(function () { return null; });
          }).then(function (rawText) {
            if (typeof rawText !== "string" || !rawText.trim()) return null;
            // S03: Enforce 4 KiB cap + duplicate-key JSON safety BEFORE parsing; never discard unknown fields!
            if (P.utf8ByteLength(rawText) > 4096) return null;
            var safe = P.scanJsonSafety(rawText, 8);
            if (!safe.ok) return null;
            var rawObj;
            try { rawObj = JSON.parse(rawText); } catch (e) { return null; }
            if (!rawObj || typeof rawObj !== "object" || Array.isArray(rawObj)) return null;
            if (Object.prototype.hasOwnProperty.call(rawObj, "ok")) {
              if (!allowWindowsOk || rawObj.ok !== true) return null;
              delete rawObj.ok;
            }
            var checked = A.parsePublicConfigFile(JSON.stringify(rawObj));
            return (checked && checked.ok) ? checked : null;
          }).catch(function () { return null; });
        }

        return cloudRuntime.account.loadStoredConfig().then(function (existing) {
          var probeP = isAndroidAssetHost
            ? fetchValidatedPublicConfig("./public-cloud.json", false)
            : fetchValidatedPublicConfig("./api/public-config", isLocalLoopback).then(function (found) {
                return found || fetchValidatedPublicConfig("./public-cloud.json", false);
              });
          return probeP.then(function (checked) {
            if (!checked || !checked.ok) return false;
            // Never silently switch existing projectUrl or provider; only auto-apply when unconfigured or refreshing inviteRequired on exact same project+provider
            var canApply = !existing || (
              existing.projectUrl === checked.config.projectUrl &&
              existing.publicKey === checked.config.publicKey &&
              existing.provider === checked.config.provider &&
              existing.inviteRequired !== checked.config.inviteRequired
            );
            if (canApply) {
              return cloudRuntime.account.configurePublicProject({
                projectUrl: checked.config.projectUrl,
                publishableKey: checked.config.publicKey,
                provider: checked.config.provider,
                inviteRequired: checked.config.inviteRequired
              }).then(function (r) { return !!(r && r.ok); });
            }
            return false;
          }).catch(function () { return false; });
        });
      }

      return tryAutoConfigurePublicCloud().then(function () {
        if (!allowAutoResume || cloudRuntime.libraryWarning) {
          return cloudRuntime.account.loadStoredConfig().then(function () { return true; });
        }
        return cloudRuntime.account.resume().then(function (res) {
          if (res && res.ok && (res.action === "ready" || res.action === "offline")) {
            var sessEpoch = cloudRuntime.account.inspect().sessionEpoch;
            // F03: Load & verify disk legacy link BEFORE binding owner & starting cold reconcile!
            return loadDiskLegacyLinkSafe(res.owner).then(function (linkRes) {
              cloudRuntime.owner = res.owner;
              if (!linkRes || !linkRes.ok) {
                cloudRuntime.libraryWarning = (linkRes && linkRes.error) || "无法核对本机原版关联状态，已暂停账号同步。";
                renderAccountChip();
                return true;
              }
              cloudRuntime.sync.bindOwner(res.owner, sessEpoch, { linkedLegacyPlanId: linkRes.linkedPlanId || null });
              if (res.action === "ready") {
                cloudRuntime.sync.reconcile({ manual: false }).catch(function () {});
              }
              renderAccountChip();
              return true;
            });
          }
          renderAccountChip();
          return true;
        });
      });
    }).catch(function (err) {
      if (cloudRuntime.attachPromise === p) cloudRuntime.attachPromise = null;
      throw err;
    });
    cloudRuntime.attachPromise = p;
    return p;
  }

  /* =========================================================================
   * Phase 4 P0: Gamification Runtime Binding, Commit Acceptance & Isolation
   * ========================================================================= */

  function stopGrowthFeedbackAndAudio() {
    if (growthRuntime.soundEngine) {
      try { growthRuntime.soundEngine.stopNow(); } catch (e) {}
    }
    if (growthRuntime.activeFloatTimer) {
      clearTimeout(growthRuntime.activeFloatTimer);
      growthRuntime.activeFloatTimer = null;
    }
    var b = growthRuntime.binding;
    if (b && b.mergeTimer) {
      clearTimeout(b.mergeTimer);
      b.mergeTimer = null;
      b.mergeBaselineView = null;
      b.mergeIntent = null;
    }
  }

  function invalidateGrowthBinding() {
    stopGrowthFeedbackAndAudio();
    if (growthRuntime.resizeObserver) {
      try { growthRuntime.resizeObserver.disconnect(); } catch (e) {}
      growthRuntime.resizeObserver = null;
    }
    if (growthRuntime.rafResizeId) {
      try { cancelAnimationFrame(growthRuntime.rafResizeId); } catch (e) {}
      growthRuntime.rafResizeId = 0;
    }
    growthRuntime.binding = null;
  }

  function resolveGrowthLedgerScope(binding) {
    var b = binding || growthRuntime.binding;
    if (!G || !b || !appState.probe || !appState.probe.host) {
      return { ok: false, reason: "UNAVAILABLE", K: null };
    }
    var host = appState.probe.host;
    if (host.isFile) {
      return { ok: false, reason: "FILE_UNSUPPORTED", K: null };
    }
    if (host.storageUnavailable) {
      return { ok: false, reason: "STORAGE_UNAVAILABLE", K: null };
    }
    var meta = S.readGrowthCommitMeta(b.store);
    if (!meta.available || !meta.writable) {
      return { ok: false, reason: "READ_ONLY", K: null };
    }

    var libraryScope = "";
    if (b.workspace === "account") {
      if (host.diskAvailable) {
        if (!cloudRuntime.libraryId || !S.LIBRARY_ID_RE.test(cloudRuntime.libraryId) || cloudRuntime.libraryWarning) {
          return { ok: false, reason: "MISSING_LIBRARY_ID", K: null };
        }
        libraryScope = "disk-account/" + cloudRuntime.libraryId;
      } else {
        libraryScope = host.isAndroid ? "android/v1" : "web/v1";
      }
      if (!b.owner || b.owner !== cloudRuntime.owner) {
        return { ok: false, reason: "OWNER_MISMATCH", K: null };
      }
      if (meta.isLegacy) {
        var ll = cloudRuntime.legacyLink;
        if (!ll || ll.owner !== b.owner || !ll.planId || ll.planId !== meta.linkedCloudPlanId) {
          return { ok: false, reason: "LEGACY_UNLINKED", K: null };
        }
        return { ok: true, reason: "", K: [libraryScope, "account", b.owner, ll.planId] };
      }
      return { ok: true, reason: "", K: [libraryScope, "account", b.owner, b.planId] };
    }

    // Guest workspace (NEVER reads account ledger even if legacy is linked!)
    if (host.diskAvailable) {
      if (!host.growthRootTag || !/^[0-9a-f]{32}$/.test(host.growthRootTag)) {
        return { ok: false, reason: "MISSING_ROOT_TAG", K: null };
      }
      libraryScope = "disk-guest/" + host.growthRootTag;
    } else {
      libraryScope = host.isAndroid ? "android/v1" : "web/v1";
    }
    return { ok: true, reason: "", K: [libraryScope, "guest", "guest", meta.isLegacy ? "legacy" : b.planId] };
  }

  function getGrowthLedgerClientLazy() {
    if (!G) return null;
    if (!growthRuntime.ledgerClient) {
      growthRuntime.ledgerClient = G.createRewardsLedgerClient();
    }
    return growthRuntime.ledgerClient;
  }

  function safeComputeGrowthView(compiledPlan, savedState, asOf) {
    if (!G) return null;
    try {
      var facts = G.project(compiledPlan, savedState, asOf, S, P);
      return G.derive(facts, G.RULE_VERSION);
    } catch (e) {
      return {
        version: G.RULE_VERSION,
        asOf: asOf || "",
        quality: "unavailable",
        reasonCodes: ["DERIVE_ERROR"],
        unavailableMessage: "进阶模块暂时不可用，原有学习功能不受影响",
        preview: false,
        score: { T: 0, U0: 0, U: 0, M0: 0, M: 0, X: 0 },
        level: null,
        trackRows: [],
        unassignedRow: null,
        currentPeriod: null,
        historyPeriods: [],
        rhythm: { run: 0, best: 0 },
        stampIds: [],
        stamps: [],
        nextRef: null,
        breakdown: { days: [], pairedGroups: [], unpairedTasks: [], unpairedEvents: [], masteredMistakesCount: 0 }
      };
    }
  }

  function registerGrowthIntent(kind, anchor, opts) {
    if (!G || growthRuntime.prefs.pure) return;
    var b = growthRuntime.binding;
    if (!b || !b.store || b.store !== store || !appState.ctx || appState.ctx.epoch !== b.epoch) return;
    var o = opts || {};
    var nextSeq = (b.store.changeSeq || 0) + 1;
    b.pendingIntents.push({
      epoch: b.epoch,
      expectedSeq: nextSeq,
      kind: kind || "edit",
      anchor: anchor || null,
      eligible: o.eligible !== false,
      at: Date.now()
    });
    if (b.pendingIntents.length > 32) {
      b.pendingIntents = b.pendingIntents.slice(-16);
    }
  }

  function patchGrowthUiSafe() {
    if (!growthRuntime.uiEnabled) return;
    try {
      patchGrowthStrip();
      patchGrowthViewAugments();
    } catch (e) {
      // Fail closed: hide growth strip on UI error without disturbing workbench
      if ($("growth-strip")) $("growth-strip").hidden = true;
      if ($("btn-growth-restore")) $("btn-growth-restore").hidden = true;
    }
  }

  function isReducedMotionPreferred() {
    return !!(global.matchMedia && global.matchMedia("(prefers-reduced-motion: reduce)").matches);
  }

  function announceGrowthStatus(text) {
    var el = $("growth-announcer");
    if (!el || !text || growthRuntime.prefs.pure) return;
    el.textContent = "";
    setTimeout(function () {
      if ($("growth-announcer") && !growthRuntime.prefs.pure) {
        $("growth-announcer").textContent = String(text);
      }
    }, 30);
  }

  function patchGrowthStrip() {
    var strip = $("growth-strip");
    var restoreBtn = $("btn-growth-restore");
    var annEl = $("growth-announcer");
    if (!strip || !restoreBtn) return;

    var hasPlan = hasActivePlan() && !appState.overlayMode && !!growthRuntime.binding;
    if (!G || !growthRuntime.uiEnabled || !hasPlan) {
      strip.hidden = true;
      restoreBtn.hidden = true;
      if (annEl) annEl.textContent = "";
      return;
    }

    if (growthRuntime.prefs.pure) {
      strip.hidden = true;
      restoreBtn.hidden = false;
      restoreBtn.setAttribute("aria-pressed", "true");
      if (annEl) annEl.textContent = "";
      return;
    }

    restoreBtn.hidden = true;
    var b = growthRuntime.binding;
    var view = b.lastView;
    if (!view || view.quality === "unavailable") {
      strip.hidden = true;
      return;
    }

    strip.hidden = false;
    var mainBtn = $("btn-growth");
    var lvlEl = $("growth-strip-level");
    var tierEl = $("growth-strip-tier");
    var leftEl = $("growth-strip-left");
    var fillEl = $("growth-strip-fill");
    var pureBtn = $("btn-growth-toggle");
    if (pureBtn) pureBtn.setAttribute("aria-pressed", "false");

    var stripWidth = strip ? strip.clientWidth : 240;
    if (stripWidth > 0 && stripWidth < 178) {
      strip.setAttribute("data-compact", "tight");
    } else if (stripWidth > 0 && stripWidth < 220) {
      strip.setAttribute("data-compact", "mid");
    } else {
      strip.removeAttribute("data-compact");
    }

    if (view.preview) {
      if (lvlEl) lvlEl.textContent = "进阶预览";
      if (tierEl) { tierEl.textContent = "未开始"; tierEl.hidden = false; }
      if (leftEl) leftEl.textContent = "开始后计分";
      if (fillEl) fillEl.style.width = "0%";
      if (mainBtn) mainBtn.setAttribute("aria-label", "学习进阶，计划尚未开始，点击查看说明");
      return;
    }

    if (b.pendingSave && !view.level) {
      if (lvlEl) lvlEl.textContent = "—";
      if (tierEl) tierEl.hidden = true;
      if (leftEl) leftEl.textContent = G.COPY.pendingSave;
      if (fillEl) fillEl.style.width = "0%";
      if (mainBtn) mainBtn.setAttribute("aria-label", "学习进阶，等待本机保存完成");
      return;
    }

    var lv = view.level;
    if (lvlEl) lvlEl.textContent = "第 " + lv.level + " 级";
    if (tierEl) {
      tierEl.textContent = view.quality === "review" ? "待核对" : lv.title;
      tierEl.hidden = false;
    }
    var compactMid = strip.getAttribute("data-compact") === "mid";
    var leftText = b.pendingSave
      ? G.COPY.pendingSave
      : (view.quality === "review"
          ? "数据待核对"
          : (compactMid ? (lv.left + " XP") : ("还差 " + lv.left + " XP")));
    if (leftEl) leftEl.textContent = leftText;
    if (fillEl) {
      var prevLvl = Number(fillEl.dataset.prevLevel || 0);
      var crossLevel = prevLvl > 0 && prevLvl !== lv.level;
      fillEl.classList.toggle("no-anim", crossLevel || isReducedMotionPreferred());
      fillEl.style.width = lv.bar + "%";
      fillEl.dataset.prevLevel = String(lv.level);
    }
    if (mainBtn) {
      mainBtn.setAttribute(
        "aria-label",
        "学习进阶，第 " + lv.level + " 级 " + lv.title + "，累计 " + view.score.X + " XP，距下一级还差 " + lv.left + " XP，点击展开详情"
      );
    }
  }

  function removeGrowthViewAugments(root) {
    if (!root) return;
    root.querySelectorAll(".growth-eyebrow-trial, .growth-task-hint, #btn-growth-phone").forEach(function (n) { n.remove(); });
  }

  function patchGrowthViewAugments() {
    var root = $("view-root");
    if (!root) return;
    removeGrowthViewAugments(root);

    if (!G || !growthRuntime.uiEnabled || growthRuntime.prefs.pure || appState.overlayMode || !hasActivePlan()) return;
    var b = growthRuntime.binding;
    if (!b || !b.lastView || b.lastView.quality === "unavailable") return;
    var view = b.lastView;
    var ctx = appState.ctx;
    var state = store && store.state;
    if (!ctx || !state) return;

    var rootW = root.clientWidth || 0;
    var isDesktopWide = !phoneScreen.matches && (global.innerWidth || 0) >= 961 && rootW >= 880;
    var isTodayView = state.activeView === "today";
    var isRealToday = !state.selectedDate || state.selectedDate === S.todayIso();

    // 1. Desktop wide eyebrow trial suffix (real today only, active/complete trial, zero line-wrap!)
    if (isDesktopWide && isTodayView && isRealToday && !view.preview && view.quality === "ok" && view.currentPeriod && (view.currentPeriod.state === "active" || view.currentPeriod.state === "complete")) {
      var eyebrow = root.querySelector(".view-header .desk-title-copy .eyebrow");
      if (eyebrow) {
        var baseH = eyebrow.getBoundingClientRect().height;
        var span = document.createElement("span");
        span.className = "growth-eyebrow-trial";
        span.textContent = " · " + view.currentPeriod.kindLabel + " " + view.currentPeriod.progress + "%";
        eyebrow.appendChild(span);
        if (eyebrow.getBoundingClientRect().height > baseH + 4) {
          span.remove();
        }
      }
    }

    // 2. Desktop wide non-interactive task row hint (only when zero extra line wrap)
    if (isDesktopWide && ctx.plan.mode === "builtin" && !view.preview) {
      var hinted = root.querySelectorAll(".check-title[data-growth-task-hint]");
      for (var i = 0; i < hinted.length; i++) {
        var titleEl = hinted[i];
        var kind = titleEl.getAttribute("data-growth-task-hint");
        var prevH = titleEl.getBoundingClientRect().height;
        var hSpan = document.createElement("span");
        hSpan.className = "growth-task-hint";
        hSpan.textContent = kind === "confirm" ? "待确认" : "可独立复做";
        titleEl.appendChild(hSpan);
        if (titleEl.getBoundingClientRect().height > prevH + 4) {
          hSpan.remove();
        }
      }
    }

    // 3. Phone Today compact level entry inside .phone-guide (only if zero extra line wrap!)
    if (phoneScreen.matches && isTodayView) {
      var guide = root.querySelector(".phone-guide");
      var guideText = guide && guide.querySelector(".phone-guide-text");
      if (guide && guideText) {
        var beforeTextH = guideText.getBoundingClientRect().height;
        var btn = document.createElement("button");
        btn.id = "btn-growth-phone";
        btn.type = "button";
        btn.className = "growth-phone-pill";
        btn.setAttribute("aria-haspopup", "dialog");
        btn.setAttribute("aria-controls", "modal-root");
        var lblTxt = view.preview ? "预览 ›" : (view.quality === "review" ? "核对 ›" : (view.level.level + " 级 ›"));
        var pctBar = (!view.preview && view.level) ? view.level.bar : 0;
        btn.innerHTML = '<span>' + esc(lblTxt) + '</span><span class="growth-phone-pill-bar" aria-hidden="true"><span class="growth-phone-pill-fill" style="width:' + pctBar + '%"></span></span>';
        btn.setAttribute("aria-label", view.preview ? "学习进阶预览" : ("学习进阶，第 " + (view.level ? view.level.level : 1) + " 级，点击查看详情"));
        btn.addEventListener("click", function () { openGrowthModal(btn); });
        guide.appendChild(btn);
        var afterTextH = guideText.getBoundingClientRect().height;
        if (afterTextH > beforeTextH + 4 || guide.scrollWidth > guide.clientWidth + 1) {
          btn.remove();
        }
      }
    }
  }

  function dispatchGrowthCelebration(decision, intentRef) {
    if (!decision || decision.action !== "celebrate" || growthRuntime.prefs.pure) return;

    // 1. Single polite screen-reader announcement
    if (decision.announceText) {
      announceGrowthStatus(decision.announceText);
    }

    // 2. Optional sound (P2 enables unlocking; strictly silent unless unlocked + visible + not pure)
    if (growthRuntime.prefs.sound && growthRuntime.soundUnlocked && growthRuntime.soundEngine && !document.hidden) {
      growthRuntime.soundEngine.play(decision.soundKind || "normal");
    }

    // 3. Visual float or fallback highlight (never cover modals, toasts, keyboard, or buttons!)
    var modalOpen = $("modal-root") && !$("modal-root").hidden;
    var toastActive = $("toast-container") && $("toast-container").children.length > 0;
    var reduced = isReducedMotionPreferred();

    function flashLevelFallback() {
      var target = $("growth-strip-level") || $("btn-growth-phone");
      if (!target) return;
      target.classList.add("is-flash");
      setTimeout(function () { if (target) target.classList.remove("is-flash"); }, 700);
    }

    if (reduced || modalOpen || toastActive) {
      flashLevelFallback();
      return;
    }

    var layer = $("growth-float-layer");
    if (!layer) {
      flashLevelFallback();
      return;
    }

    // Resolve safe anchor coordinates
    var anchorEl = null;
    if (phoneScreen.matches) {
      anchorEl = $("btn-growth-phone");
    } else if (intentRef && intentRef.anchor && intentRef.anchor.isConnected) {
      anchorEl = intentRef.anchor;
    } else {
      anchorEl = $("btn-growth");
    }
    if (!anchorEl || !anchorEl.isConnected) {
      flashLevelFallback();
      return;
    }

    var rect = anchorEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      flashLevelFallback();
      return;
    }

    layer.replaceChildren();
    var chip = document.createElement("div");
    chip.className = "growth-float-chip";
    chip.textContent = decision.label;
    if (decision.leveledUp && growthRuntime.binding && growthRuntime.binding.lastView && growthRuntime.binding.lastView.level) {
      var seal = document.createElement("span");
      seal.className = "growth-float-seal";
      seal.textContent = growthRuntime.binding.lastView.level.title;
      chip.appendChild(seal);
    }
    layer.appendChild(chip);

    var chipRect = chip.getBoundingClientRect();
    var vw = global.innerWidth || 390;
    var vh = global.innerHeight || 800;
    var safeTop = phoneScreen.matches ? 64 : 16;
    var safeBottom = phoneScreen.matches ? (vh - 82) : (vh - 20);
    var left = Math.max(12, Math.min(vw - chipRect.width - 12, rect.left + (rect.width - chipRect.width) / 2));
    var top = phoneScreen.matches ? (rect.bottom + 8) : (rect.top - chipRect.height - 8);
    if (top < safeTop || top + chipRect.height > safeBottom) {
      layer.replaceChildren();
      flashLevelFallback();
      return;
    }
    chip.style.left = Math.round(left) + "px";
    chip.style.top = Math.round(top) + "px";

    if (growthRuntime.activeFloatTimer) clearTimeout(growthRuntime.activeFloatTimer);
    growthRuntime.activeFloatTimer = setTimeout(function () {
      growthRuntime.activeFloatTimer = null;
      if ($("growth-float-layer")) $("growth-float-layer").replaceChildren();
    }, 1050);
  }

  function focusElementTitleNonMutating(containerEl) {
    if (!containerEl) return;
    containerEl.scrollIntoView({ block: "center" });
    var titleEl = containerEl.querySelector(".check-title, .exam-title strong, h2, h3, strong") || containerEl;
    if (!titleEl.hasAttribute("tabindex")) titleEl.setAttribute("tabindex", "-1");
    try { titleEl.focus({ preventScroll: true }); } catch (e) {}
  }

  function revealParentDetails(el) {
    var cur = el ? el.parentElement : null;
    while (cur) {
      if (cur.tagName === "DETAILS") cur.open = true;
      cur = cur.parentElement;
    }
  }

  // F06: Accurate Growth Next-Ref navigation (valid tab IDs, filter reset, targeted expand, non-mutating title focus)
  function navigateToGrowthNextRef(nextRef) {
    if (!nextRef || !nextRef.kind || nextRef.kind === "done" || !appState.ctx || !store) return;
    var ctx = appState.ctx;
    var isGen = ctx.plan.mode === "generic";
    closeModal();

    if (nextRef.kind === "exam") {
      if (store.state.activeView !== "exams") switchView("exams");
      if (!isGen) {
        ui.deskExamPane = "papers";
        ui.phonePanel.exams = "papers";
        if (nextRef.id) ui.expandedExamId = nextRef.id;
        render();
        var exCard = nextRef.id ? document.querySelector('.exam-card[data-exam-id="' + CSS.escape(nextRef.id) + '"]') : document.querySelector(".exam-card");
        if (exCard) { revealParentDetails(exCard); focusElementTitleNonMutating(exCard); }
      } else {
        var isMs = !!(nextRef.id && ctx.plan.milestones && ctx.plan.milestones.some(function (ms) { return ms.id === nextRef.id; }));
        ui.gEventsTab = isMs ? "milestones" : "exams";
        if (nextRef.id) ui.gExpandedEventId = nextRef.id;
        render();
        var gEx = document.querySelector(".exam-card.is-expanded, .exam-card, .v2-item");
        if (gEx) { revealParentDetails(gEx); focusElementTitleNonMutating(gEx); }
      }
      return;
    }

    if (nextRef.kind === "mistake") {
      if (store.state.activeView !== "exams") switchView("exams");
      if (isGen) {
        ui.gEventsTab = "notebook";
        ui.gMistakeFilter = "all";
        ui.gMistakeOnlyUnmastered = false;
        render();
      } else {
        ui.deskExamPane = "mistakes";
        ui.phonePanel.exams = "mistakes";
        ui.mistakeFilter = "all";
        ui.mistakeOnlyUnmastered = false;
        render();
      }
      var mkRow = nextRef.id
        ? document.querySelector('[data-mistake-id="' + CSS.escape(nextRef.id) + '"]')
        : document.querySelector("[data-mistake-id]");
      if (mkRow) { revealParentDetails(mkRow); focusElementTitleNonMutating(mkRow); }
      return;
    }

    if (nextRef.kind === "task") {
      if (store.state.activeView !== "today") switchView("today");
      var taskRow = nextRef.id ? document.querySelector('[data-task-id="' + CSS.escape(nextRef.id) + '"]') : null;
      if (!taskRow) {
        switchView("schedule");
        ui.scheduleFilter = "all";
        if (isGen) {
          ui.folds["g-all-periods"] = true;
        } else if (nextRef.id && DATA && Array.isArray(DATA.weeks)) {
          DATA.weeks.forEach(function (w) {
            if (w.tasks && w.tasks.some(function (tk) { return tk.id === nextRef.id; })) {
              ui.folds["week-" + w.id] = true;
              ui.folds["desk-week-" + w.id] = true;
            }
          });
        }
        render();
        taskRow = nextRef.id ? document.querySelector('[data-task-id="' + CSS.escape(nextRef.id) + '"]') : null;
      }
      if (taskRow) {
        revealParentDetails(taskRow);
        focusElementTitleNonMutating(taskRow);
      }
    }
  }

  function openGrowthModal(triggerEl) {
    if (!G || !hasActivePlan() || !growthRuntime.binding) return;
    refreshGrowthOnDateRollover();

    var modalState = {
      showAllTracks: false,
      historyLimit: 4,
      daysLimit: 5,
      rewardReceiptsLimit: 5,
      ledgerData: null,
      ledgerLoading: false,
      ledgerError: "",
      pendingSpendItem: null,
      pendingSpendOpId: "",
      editingItemId: "",
      editingCostDraft: ""
    };

    var ctx = appState.ctx;
    var planShort = (ctx.plan.title || "当前计划").slice(0, 20);

    function formatTrackFactsHtml(r, isBuiltin) {
      var parts = [];
      if (isBuiltin) {
        var loggedH = Math.round((r.loggedCentiHours || 0)) / 100;
        if (r.targetHours !== null && r.targetHours > 0) parts.push("投入 " + loggedH + " / " + r.targetHours + " h");
        else if (loggedH > 0) parts.push("投入 " + loggedH + " h");
        if (r.tasksTotal > 0) {
          var tStr = "独立 " + r.tasksQualified + "/" + r.tasksTotal;
          if (r.tasksPrompted > 0) tStr += " · 提示 " + r.tasksPrompted;
          if (r.tasksToolOnly > 0) tStr += " · 工具 " + r.tasksToolOnly;
          if (r.tasksNeedsConfirm > 0) tStr += " · 待确认 " + r.tasksNeedsConfirm;
          parts.push(tStr);
        }
        if (r.examsTotal > 0) parts.push("验收有记录 " + r.examsRecorded + "/" + r.examsTotal);
      } else {
        if (r.targetMinutes !== null && r.targetMinutes > 0) parts.push("已练 " + r.loggedMinutes + " / " + r.targetMinutes + " 分钟");
        else if (r.loggedMinutes > 0) parts.push("已练 " + r.loggedMinutes + " 分钟");
        if (r.tasksTotal > 0) parts.push("任务完成 " + r.tasksQualified + "/" + r.tasksTotal);
        if (r.examsTotal > 0) parts.push("验收有记录 " + r.examsRecorded + "/" + r.examsTotal);
        if (r.milestonesTotal > 0) parts.push("节点 " + r.milestonesDone + "/" + r.milestonesTotal);
        if (r.mistakesTotal > 0) parts.push("已标掌握 " + r.mistakesMastered + "/" + r.mistakesTotal);
      }
      return parts.length > 0 ? parts.join(" · ") : "暂无记录";
    }

    function resolveNextTargetTitle(nextRef) {
      if (!nextRef || !nextRef.id) return "";
      if (nextRef.kind === "task") {
        var t = ctx.plan.tasksById && ctx.plan.tasksById[nextRef.id];
        return t ? t.title : "";
      }
      if (nextRef.kind === "exam") {
        var ex = ctx.plan.mode === "builtin"
          ? (ctx.plan.examsById && ctx.plan.examsById[nextRef.id])
          : (ctx.plan.eventsById && ctx.plan.eventsById[nextRef.id]);
        return ex ? (ex.name || ex.title || "") : "";
      }
      if (nextRef.kind === "mistake") {
        var mk = (store.state.mistakes || []).find(function (m) { return m.id === nextRef.id; });
        return mk ? mk.title : "";
      }
      return "";
    }

    function buildGrowthModalHtml() {
      var b = growthRuntime.binding;
      var view = b && b.lastView;
      if (!view || view.quality === "unavailable") {
        return '<div class="growth-panel"><div class="growth-section"><p class="growth-note-muted">' +
          esc((view && view.unavailableMessage) || G.COPY.unsupportedTemplate) + '</p></div></div>';
      }

      var isBuiltin = ctx.plan.mode === "builtin";
      var html = '<div class="growth-panel">';

      // 1. Hero section: Optional mini-avatar + displayName above Level & cumulative XP
      html += '<section class="growth-section">';
      var pCur = getActiveProfileSnapshot();
      if (pCur && pCur.displayName) {
        var gMiniAv = pCur.avatarDataUrl
          ? '<img class="profile-mini-avatar" src="' + esc(pCur.avatarDataUrl) + '" alt="" width="28" height="28">'
          : '<span class="profile-mini-seal" aria-hidden="true">' + esc(firstGrapheme(pCur.displayName)) + '</span>';
        html += '<div class="profile-growth-head">' + gMiniAv + '<span class="profile-growth-name">' + esc(pCur.displayName) + '</span></div>';
      }
      if (view.preview) {
        html += '<div class="growth-hero-title"><span>' + esc(G.COPY.previewText) + '</span></div>' +
          '<p class="growth-note-muted">计划开始日期：' + esc(ctx.plan.start) + '。开始后的真实练习记录将自动累计进阶经验。</p>';
      } else {
        var lv = view.level;
        html += '<div class="growth-hero-row">' +
            '<div class="growth-hero-title">' +
              '<span>第 ' + lv.level + ' 级</span>' +
              '<span class="song-seal song-seal-xs">' + esc(lv.title) + '</span>' +
              (view.quality === "review" ? '<span class="badge badge-warn">待核对</span>' : '') +
              (b.pendingSave ? '<span class="badge">' + esc(G.COPY.pendingSave) + '</span>' : '') +
            '</div>' +
            '<span class="growth-hero-xp">累计 ' + view.score.X + ' XP</span>' +
          '</div>' +
          '<div class="growth-bar-lg" aria-hidden="true"><div class="growth-bar-fill" style="width:' + lv.bar + '%"></div></div>' +
          '<div class="growth-hero-meta">' +
            '<span>本级进度 ' + lv.into + '/' + lv.span + ' XP（' + lv.bar + '%）</span>' +
            '<span>距下一级还差 ' + lv.left + ' XP</span>' +
          '</div>';
        if (b.lastActionNote) {
          html += '<p class="growth-note-muted">' + esc(b.lastActionNote) + '</p>';
        }
        if (view.quality === "review") {
          html += '<p class="growth-note-muted" style="color:var(--warn-text);">' + esc(G.COPY.reviewText) + '：存在异常或超限记录，已跳过对应条目并暂停本机奖励兑换。</p>';
        }
      }
      html += '</section>';

      // 2. Current Period Trial
      var pv = view.currentPeriod;
      if (pv && pv.state !== "preview") {
        html += '<section class="growth-section">' +
          '<div class="growth-sec-head">' +
            '<h4 class="growth-sec-title">' + esc(pv.kindLabel + (pv.name ? (" · " + pv.name) : "")) + '</h4>' +
            (pv.state === "rest"
              ? '<span class="growth-sec-sub">' + esc(G.COPY.restPeriodText) + '</span>'
              : (pv.state === "empty"
                  ? '<span class="growth-sec-sub">无试炼分母</span>'
                  : ('<span class="growth-sec-sub">' + pv.progress + '%' + (pv.stampEarned ? ' · <span class="song-seal song-seal-xs">本段完成</span>' : (pv.state === "review" ? ' · 待核对' : '')) + '</span>'))) +
          '</div>';
        if (pv.state === "active" || pv.state === "complete" || pv.state === "review") {
          html += '<div class="growth-bar-lg" aria-hidden="true"><div class="growth-bar-fill" style="width:' + pv.progress + '%"></div></div>';
          if (pv.gaps && pv.gaps.length > 0) {
            html += '<p class="growth-note-muted">' + esc(pv.gaps.join(" · ")) + '</p>';
          } else if (pv.stampEarned) {
            html += '<p class="growth-note-muted">本阶段所有存在项已全部达成。</p>';
          }
          if (pv.ratios) {
            html += '<details class="growth-trial-details"><summary>查看本段三项实际数</summary><div class="growth-kv-list">';
            if (pv.ratios.q) {
              html += '<div class="growth-kv-row"><span>' + esc(pv.ratios.q.label) + '</span><span>' + pv.ratios.q.done + ' / ' + pv.ratios.q.total + (pv.ratios.q.prompted > 0 ? ('（提示 ' + pv.ratios.q.prompted + '）') : '') + '</span></div>';
            }
            if (pv.ratios.v) {
              html += '<div class="growth-kv-row"><span>考试与节点验收</span><span>' + esc(pv.ratios.v.summaryText) + '（' + pv.ratios.v.done + '/' + pv.ratios.v.total + '）</span></div>';
            }
            if (pv.ratios.h) {
              var hTxt = isBuiltin
                ? ((pv.ratios.h.loggedCentiHours / 100) + ' / ' + (pv.ratios.h.targetCentiHours / 100) + ' 小时')
                : (pv.ratios.h.loggedMinutes + ' / ' + pv.ratios.h.targetMinutes + ' 分钟' + (pv.ratios.h.prorated ? '（按总目标折算）' : ''));
              html += '<div class="growth-kv-row"><span>有效投入</span><span>' + esc(hTxt) + '</span></div>';
            }
            html += '</div></details>';
          }
        } else if (pv.gaps && pv.gaps.length > 0) {
          html += '<p class="growth-note-muted">' + esc(pv.gaps[0]) + '</p>';
        }
        html += '</section>';
      }

      // 3. Single Actionable Next Suggestion (suppressed if timer running)
      var timerRunning = !!(store && store.state && store.state.timer && store.state.timer.running);
      if (!timerRunning && view.nextRef) {
        if (view.nextRef.kind === "done") {
          html += '<div class="growth-next-card"><div class="growth-next-copy"><span class="growth-next-label">' + esc(view.nextRef.label) + '</span></div></div>';
        } else {
          var targetName = resolveNextTargetTitle(view.nextRef);
          html += '<div class="growth-next-card">' +
            '<div class="growth-next-copy">' +
              '<span class="growth-next-label">' + esc(view.nextRef.label) + '</span>' +
              (targetName ? '<span class="growth-next-target">' + esc(targetName) + '</span>' : '') +
            '</div>' +
            '<button id="btn-growth-next-go" class="btn btn-primary btn-sm" type="button">' + (view.nextRef.kind === "exam" ? "去查看" : "去练习") + '</button>' +
          '</div>';
        }
      }

      // 4. Practice Rhythm (hidden if no effective study minutes)
      if (!view.preview && view.breakdown.days.length > 0) {
        html += '<section class="growth-section">' +
          '<div class="growth-sec-head">' +
            '<h4 class="growth-sec-title">练习节奏</h4>' +
            '<span class="growth-sec-sub">这段练了 ' + view.rhythm.run + ' 天 · 最长 ' + view.rhythm.best + ' 天</span>' +
          '</div>' +
          '<p class="growth-note-muted">按应学日满 15 分钟计，跳过排定休息日，近 7 个应学日允许 1 个空白日。不影响 XP。</p>' +
        '</section>';
      }

      // 5. Direction Progress (top 3 + expand all N)
      if (!view.preview && (view.trackRows.length > 0 || view.unassignedRow)) {
        var visibleRows = modalState.showAllTracks ? view.trackRows : view.trackRows.slice(0, 3);
        html += '<section class="growth-section">' +
          '<div class="growth-sec-head"><h4 class="growth-sec-title">方向进度</h4><span class="growth-sec-sub">共 ' + view.trackRows.length + ' 个方向</span></div>' +
          '<div class="growth-track-list">';
        visibleRows.forEach(function (r) {
          var dotStyle = /^#[0-9a-fA-F]{3,8}$/.test(r.color || "") ? ('background:' + r.color + ';') : 'background:var(--gold-accent);';
          html += '<div class="growth-track-item">' +
            '<div class="growth-track-head">' +
              '<span class="growth-track-name"><span class="growth-track-dot" style="' + dotStyle + '" aria-hidden="true"></span>' + esc(r.name) + '</span>' +
              '<span class="growth-track-scale">' + (r.hasBar ? (esc(r.scaleLabel) + ' ' + r.pct + '%') : esc(r.statusNote)) + '</span>' +
            '</div>' +
            (r.hasBar ? '<div class="growth-bar-md" aria-hidden="true"><div class="growth-bar-fill" style="width:' + r.pct + '%"></div></div>' : '') +
            '<div class="growth-track-facts">' + esc(formatTrackFactsHtml(r, isBuiltin)) + '</div>' +
          '</div>';
        });
        if (view.unassignedRow) {
          var u = view.unassignedRow;
          var uParts = [];
          if (u.examsTotal > 0) uParts.push("验收有记录 " + u.examsRecorded + "/" + u.examsTotal);
          if (u.milestonesTotal > 0) uParts.push("节点 " + u.milestonesDone + "/" + u.milestonesTotal);
          if (u.mistakesTotal > 0) uParts.push("已标掌握 " + u.mistakesMastered + "/" + u.mistakesTotal);
          html += '<div class="growth-track-item">' +
            '<div class="growth-track-head"><span class="growth-track-name">' + esc(u.name) + '</span></div>' +
            '<div class="growth-track-facts">' + esc(uParts.join(" · ")) + '</div>' +
          '</div>';
        }
        html += '</div>';
        if (view.trackRows.length > 3) {
          html += '<button id="btn-growth-toggle-tracks" class="btn btn-ghost btn-sm" type="button">' +
            (modalState.showAllTracks ? '收起方向' : ('展开全部 ' + view.trackRows.length + ' 个方向')) + '</button>';
        }
        html += '</section>';
      }

      // 6. Six Stamps
      if (!view.preview && view.stamps.length > 0) {
        html += '<section class="growth-section">' +
          '<div class="growth-sec-head"><h4 class="growth-sec-title">印记</h4><span class="growth-sec-sub">已满足 ' + view.stampIds.length + ' / ' + view.stamps.length + '</span></div>' +
          '<div class="growth-stamps-grid">';
        view.stamps.forEach(function (st) {
          html += '<div class="growth-stamp-card' + (st.earned ? ' is-earned' : '') + '">' +
            '<div class="growth-stamp-head"><span class="growth-stamp-seal">' + esc(st.title) + '</span><span style="font-size:12px;">' + (st.earned ? '已达成' : '未达成') + '</span></div>' +
            '<div class="growth-stamp-desc">' + esc(st.detail) + '</div>' +
          '</div>';
        });
        html += '</div></section>';
      }

      // 7. Historical Trials (latest 4, +8 per click)
      var histAll = view.historyPeriods || [];
      if (!view.preview && histAll.length > 0) {
        var histSlice = histAll.slice(-modalState.historyLimit);
        html += '<section class="growth-section">' +
          '<div class="growth-sec-head"><h4 class="growth-sec-title">历史试炼</h4><span class="growth-sec-sub">按当前记录回看</span></div>' +
          '<div class="growth-history-list">';
        histSlice.forEach(function (hp) {
          var statusTxt = hp.stampEarned ? "已完成" : (hp.state === "review" ? "待核对" : ("记录到 " + hp.progress + "%"));
          html += '<div class="growth-history-row"><span>' + esc(hp.name) + '（' + esc(hp.start) + '～' + esc(hp.end) + '）</span><span class="mono">' + esc(statusTxt) + '</span></div>';
        });
        html += '</div>';
        if (histAll.length > modalState.historyLimit) {
          html += '<button id="btn-growth-more-history" class="btn btn-ghost btn-sm" type="button">向前再看 8 段</button>';
        }
        html += '</section>';
      }

      // 8. Score Breakdown ("为什么是这个分")
      if (!view.preview) {
        var sc = view.score;
        var daysDesc = view.breakdown.days.slice().reverse();
        var shownDays = daysDesc.slice(0, modalState.daysLimit);
        html += '<section class="growth-section">' +
          '<details class="growth-trial-details" style="border-top:0;padding-top:0;"><summary>为什么是这个分（计分明细）</summary>' +
            '<div class="growth-kv-list">' +
              '<div class="growth-kv-row"><span>学习时长（T）</span><span>' + sc.T + ' XP</span></div>' +
              '<div class="growth-kv-row"><span>任务与验收（U0=' + sc.U0 + '，额度基数 ' + sc.taskCapBase + '）</span><span>' + sc.U + ' XP</span></div>' +
              '<div class="growth-kv-row"><span>错题掌握（M0=' + sc.M0 + '，' + view.breakdown.masteredMistakesCount + ' 题，基数 ' + sc.mistakeCapBase + '）</span><span>' + sc.M + ' XP</span></div>' +
              '<div class="growth-kv-row"><strong>本计划累计（X = T + U + M）</strong><strong>' + sc.X + ' XP</strong></div>' +
            '</div>';
        if (shownDays.length > 0) {
          html += '<div class="growth-kv-list" style="margin-top:8px;border-top:1px solid var(--hairline);padding-top:6px;">' +
            '<div class="growth-sec-sub">每日有效分钟 → 当日时间经验（同日合并，满 150 分钟封顶 40 XP）</div>';
          shownDays.forEach(function (d) {
            html += '<div class="growth-kv-row"><span>' + esc(d.date) + ' · ' + d.minutes + ' 分钟</span><span>+' + d.xp + ' XP</span></div>';
          });
          if (daysDesc.length > modalState.daysLimit) {
            html += '<button id="btn-growth-more-days" class="btn btn-ghost btn-xs" type="button">再看 20 天</button>';
          }
          html += '</div>';
        }
        if (view.breakdown.pairedGroups.length > 0) {
          html += '<div class="growth-kv-list" style="margin-top:8px;border-top:1px solid var(--hairline);padding-top:6px;">' +
            '<div class="growth-sec-sub">周任务与考试配对取大（避免同一成果重复计分）</div>';
          view.breakdown.pairedGroups.forEach(function (pg) {
            html += '<div class="growth-kv-row"><span>' + esc(pg.id) + '（任务 ' + pg.taskXp + ' / 考试 ' + pg.examXp + '）</span><span>取 ' + pg.xp + ' XP</span></div>';
          });
          html += '</div>';
        }
        html += '</details></section>';
      }

      // 9. Local Reality Rewards section (wired in P2 when growthRuntime.rewardsUiEnabled === true)
      if (growthRuntime.rewardsUiEnabled && typeof buildGrowthRewardsSectionHtml === "function") {
        html += buildGrowthRewardsSectionHtml(view, modalState);
      }

      // 10. Sound (P2) & Pure Mode Controls
      html += '<section class="growth-section">' +
        '<div class="growth-sec-head"><h4 class="growth-sec-title">反馈控制</h4></div>' +
        '<div class="growth-controls-row">';
      if (growthRuntime.rewardsUiEnabled) {
        html += '<button id="btn-growth-sound-toggle" class="btn btn-secondary btn-sm" type="button" aria-pressed="' + String(!!(growthRuntime.prefs.sound && growthRuntime.soundUnlocked)) + '">' +
          ((growthRuntime.prefs.sound && growthRuntime.soundUnlocked) ? '关闭轻提示音' : '开启轻提示音（默认静音）') + '</button>';
      }
      html += '<button id="btn-growth-modal-pure" class="btn btn-ghost btn-sm" type="button">进入纯粹模式（隐藏进阶）</button>' +
        '</div>' +
        '<p class="growth-note-muted">关掉进阶后所有学习、计时、保存和备份均照常运行；随时可从侧栏底部或「背景」弹窗恢复。</p>' +
      '</section>';

      html += '</div>';
      return html;
    }

    function renderModalContent() {
      var body = $("modal-body");
      if (!body) return;
      body.innerHTML = buildGrowthModalHtml();

      var nextBtn = $("btn-growth-next-go");
      if (nextBtn && growthRuntime.binding && growthRuntime.binding.lastView && growthRuntime.binding.lastView.nextRef) {
        nextBtn.addEventListener("click", function () {
          navigateToGrowthNextRef(growthRuntime.binding.lastView.nextRef);
        });
      }
      var tracksBtn = $("btn-growth-toggle-tracks");
      if (tracksBtn) {
        tracksBtn.addEventListener("click", function () {
          modalState.showAllTracks = !modalState.showAllTracks;
          renderModalContent();
        });
      }
      var moreHist = $("btn-growth-more-history");
      if (moreHist) {
        moreHist.addEventListener("click", function () {
          modalState.historyLimit += 8;
          renderModalContent();
        });
      }
      var moreDays = $("btn-growth-more-days");
      if (moreDays) {
        moreDays.addEventListener("click", function () {
          modalState.daysLimit += 20;
          renderModalContent();
        });
      }
      var pureModalBtn = $("btn-growth-modal-pure");
      if (pureModalBtn) {
        pureModalBtn.addEventListener("click", function () {
          toggleGrowthPureMode(true);
        });
      }
      if (growthRuntime.rewardsUiEnabled && typeof wireGrowthModalP2Controls === "function") {
        wireGrowthModalP2Controls(modalState, renderModalContent);
      }
    }

    var footerBtns = [];
    if (store && store.state && store.state.activeView !== "today") {
      footerBtns.push({ label: "回到任务", cls: "btn-secondary", onClick: function () { switchView("today"); } });
    }
    footerBtns.push({ label: "关闭", cls: "btn-primary", defaultFocus: true });

    openModal(planShort + " · " + G.COPY.panelTitle, "", footerBtns);
    if (triggerEl && triggerEl.isConnected) modalTrigger = triggerEl;
    var panel = $("modal-root") && $("modal-root").querySelector(".modal-panel");
    if (panel) panel.setAttribute("data-dialog-kind", "growth");
    growthRuntime.activeModalRefresh = function () {
      if (growthRuntime.prefs.pure || $("modal-root").hidden) return;
      modalState.pendingSpendItem = null;
      modalState.pendingSpendOpId = "";
      modalState.editingItemId = "";
      modalState.editingCostDraft = "";
      if (growthRuntime.rewardsUiEnabled && typeof loadGrowthLedgerForModal === "function") {
        loadGrowthLedgerForModal(modalState, renderModalContent);
      }
    };
    growthRuntime.modalDisposeHook = function () {
      stopGrowthFeedbackAndAudio();
      growthRuntime.activeModalRefresh = null;
      modalState.pendingSpendItem = null;
      modalState.pendingSpendOpId = "";
      modalState.editingItemId = "";
      modalState.editingCostDraft = "";
    };
    renderModalContent();

    if (growthRuntime.rewardsUiEnabled && typeof loadGrowthLedgerForModal === "function") {
      loadGrowthLedgerForModal(modalState, renderModalContent);
    }
  }

  // F09(P1): Listen to cross-tab ledger_updated & window focus to refresh open rewards modal and drop stale quotes
  if (growthRuntime.ledgerChannel && typeof growthRuntime.ledgerChannel.addEventListener === "function") {
    growthRuntime.ledgerChannel.addEventListener("message", function (ev) {
      if (ev && ev.data && ev.data.kind === "ledger_updated" && typeof growthRuntime.activeModalRefresh === "function") {
        growthRuntime.activeModalRefresh();
      }
    });
  }
  try {
    global.addEventListener("focus", function () {
      if (typeof growthRuntime.activeModalRefresh === "function") {
        growthRuntime.activeModalRefresh();
      }
    });
    document.addEventListener("visibilitychange", function () {
      syncTimerDocumentTitle();
    });
  } catch (e) {}

  /* =========================================================================
   * Phase 4 P2: Custom Reality Rewards Ledger UI, Atomic Spend & Audio Toggle
   * ========================================================================= */

  function broadcastGrowthLedgerChange() {
    if (growthRuntime.ledgerChannel) {
      try { growthRuntime.ledgerChannel.postMessage({ kind: "ledger_updated" }); } catch (e) {}
    }
  }

  function loadGrowthLedgerForModal(modalState, onUpdated) {
    var b = growthRuntime.binding;
    var scope = resolveGrowthLedgerScope(b);
    if (!scope.ok) {
      modalState.ledgerData = { ok: false, unavailable: true, reason: scope.reason, message: G.COPY.ledgerUnavailable };
      onUpdated();
      return;
    }
    var client = getGrowthLedgerClientLazy();
    if (!client || !client.isAvailable()) {
      modalState.ledgerData = { ok: false, unavailable: true, reason: "NO_IDB", message: G.COPY.ledgerUnavailable };
      onUpdated();
      return;
    }
    modalState.ledgerLoading = true;
    modalState.ledgerError = "";
    onUpdated();
    var capEpoch = b.epoch;
    var capWsGen = cloudRuntime.workspaceGeneration;
    client.getBook(scope.K).then(function (res) {
      if (!growthRuntime.binding || growthRuntime.binding.epoch !== capEpoch || cloudRuntime.workspaceGeneration !== capWsGen) return;
      modalState.ledgerLoading = false;
      modalState.ledgerData = Object.assign({ scopeK: scope.K }, res);
      onUpdated();
    }).catch(function (err) {
      if (!growthRuntime.binding || growthRuntime.binding.epoch !== capEpoch) return;
      modalState.ledgerLoading = false;
      modalState.ledgerData = { ok: false, unavailable: true, message: (err && err.message) || G.COPY.ledgerUnavailable };
      onUpdated();
    });
  }

  function buildGrowthRewardsSectionHtml(view, modalState) {
    var b = growthRuntime.binding;
    var html = '<section class="growth-section">' +
      '<div class="growth-sec-head"><h4 class="growth-sec-title">自选现实奖励（本机记账）</h4>' +
      '<span class="growth-sec-sub">每净增 25 XP 得 1 分 · 不降级</span></div>';

    if (view.preview) {
      html += '<p class="growth-note-muted">计划开始后可选择启用本机奖励。</p></section>';
      return html;
    }
    if (view.quality !== "ok") {
      html += '<p class="growth-note-muted" style="color:var(--warn-text);">当前存在待核对记录，已暂停本机奖励兑换。</p></section>';
      return html;
    }
    if (b && b.pendingSave) {
      html += '<p class="growth-note-muted">' + esc(G.COPY.pendingSave) + '后再启用或兑换奖励。</p></section>';
      return html;
    }
    if (modalState.ledgerLoading) {
      html += '<p class="growth-note-muted">正在读取本机奖励账本…</p></section>';
      return html;
    }
    var ld = modalState.ledgerData;
    if (!ld || ld.unavailable || !ld.ok) {
      html += '<p class="growth-note-muted">' + esc((ld && ld.message) || G.COPY.ledgerUnavailable) + '（所有学习进度、等级与印记不受影响）。</p></section>';
      return html;
    }

    if (!ld.exists || !ld.book) {
      html += '<p style="margin:0;font-size:13px;font-weight:600;color:var(--ink);">' + esc(G.COPY.rewardPromptTitle) + '</p>' +
        '<p class="growth-note-muted">' + esc(G.COPY.rewardPromptDesc) + '。随时可以自由休息，永远不需要花积分才能放松。</p>' +
        (modalState.ledgerError ? '<p class="growth-note-muted" style="color:var(--danger-text);">' + esc(modalState.ledgerError) + '</p>' : '') +
        '<div class="growth-controls-row">' +
          '<button id="btn-growth-enable-rewards" class="btn btn-primary btn-sm" type="button">' + esc(G.COPY.rewardEnableBtn) + '</button>' +
          '<button id="btn-growth-enable-sample" class="btn btn-secondary btn-sm" type="button">启用并加入示例（' + esc(G.COPY.rewardSampleLabel) + ' · ' + G.COPY.rewardSampleCost + ' 分）</button>' +
        '</div>' +
      '</section>';
      return html;
    }

    var book = ld.book;
    var receipts = ld.receipts || [];
    var q = G.quote(view, { baseX: book.baseX, receipts: receipts });
    if (q.corrupt) {
      html += '<p class="growth-note-muted" style="color:var(--warn-text);">本机回执校验异常，已暂停兑换并保留原始记录。</p></section>';
      return html;
    }

    html += '<div class="growth-kv-list">' +
      '<div class="growth-kv-row"><span>当前可用</span><strong class="mono">' + q.available + ' 分</strong></div>' +
      '<div class="growth-kv-row"><span>启用后累计获得 / 已兑换</span><span class="mono">' + q.earned + ' / ' + q.spent + ' 分（起算基数 ' + book.baseX + ' XP）</span></div>' +
      '<div class="growth-kv-row"><span>距离下次可用 +1 分</span><span class="mono">还差 ' + q.untilNext + ' XP</span></div>' +
    '</div>';

    if (q.gap > 0) {
      html += '<p class="growth-note-muted">已按现有记录重新计算，下次可用 1 分还差 ' + q.untilNext + ' XP。</p>';
    }
    if (modalState.ledgerError) {
      html += '<p class="growth-note-muted" style="color:var(--danger-text);">' + esc(modalState.ledgerError) + '</p>';
    }

    // Two-step confirmation card (bound snapshot + single-flight confirm)
    if (modalState.pendingSpendItem) {
      var sp = modalState.pendingSpendItem;
      var afterBal = Math.max(0, q.available - sp.cost);
      html += '<div class="growth-next-card" style="flex-direction:column;align-items:stretch;">' +
        '<div class="growth-next-label">确认兑换「' + esc(sp.label) + '」吗？</div>' +
        '<div class="growth-note-muted">单价 ' + sp.cost + ' 分 · 当前可用 ' + q.available + ' 分 · 兑换后剩余 ' + afterBal + ' 分。仅记录在本机账本，不可撤销或跨端转移。</div>' +
        '<div class="growth-controls-row" style="margin-top:6px;">' +
          '<button id="btn-growth-spend-confirm" class="btn btn-primary btn-sm" type="button"' + (q.available < sp.cost ? ' disabled' : '') + '>确认兑换（-' + sp.cost + ' 分）</button>' +
          '<button id="btn-growth-spend-cancel" class="btn btn-secondary btn-sm" type="button">取消</button>' +
        '</div>' +
      '</div>';
    }

    // Active reward items
    var activeItems = (book.items || []).filter(function (it) { return it.active; });
    if (activeItems.length === 0) {
      html += '<p class="growth-note-muted">还没有奖励项，可在下方自定义，或一键加入示例。</p>' +
        '<div class="growth-controls-row"><button id="btn-growth-add-sample-item" class="btn btn-secondary btn-sm" type="button">加入示例：' + esc(G.COPY.rewardSampleLabel) + '（' + G.COPY.rewardSampleCost + ' 分）</button></div>';
    } else {
      html += '<div class="growth-reward-list">';
      activeItems.forEach(function (it) {
        var canAfford = q.available >= it.cost;
        var isEditingThis = modalState.editingItemId === it.id;
        html += '<div class="growth-reward-item">' +
          '<div style="min-width:0;flex:1 1 160px;">' +
            '<div class="growth-reward-name">' + esc(it.label) + '</div>' +
            (isEditingThis
              ? '<div class="field-row" style="margin-top:4px;gap:6px;">' +
                  '<input id="growth-edit-cost-input" class="input input-sm mono" type="number" min="1" max="999" step="1" value="' + esc(modalState.editingCostDraft || String(it.cost)) + '" style="width:84px;" aria-label="新所需积分（1-999）">' +
                  '<button type="button" class="btn btn-primary btn-xs" id="btn-growth-edit-save" data-growth-edit-save="' + esc(it.id) + '">保存</button>' +
                  '<button type="button" class="btn btn-ghost btn-xs" id="btn-growth-edit-cancel">取消</button>' +
                '</div>'
              : '<div class="growth-sec-sub">' + it.cost + ' 分</div>') +
          '</div>' +
          '<div class="growth-controls-row">' +
            '<button type="button" class="btn btn-primary btn-xs" data-growth-spend="' + esc(it.id) + '"' + (!canAfford || isEditingThis ? ' disabled' : '') + '>兑换</button>' +
            (!isEditingThis ? '<button type="button" class="btn btn-ghost btn-xs" data-growth-edit-item="' + esc(it.id) + '">改价</button>' : '') +
            '<button type="button" class="btn btn-ghost btn-xs" data-growth-disable-item="' + esc(it.id) + '">停用</button>' +
          '</div>' +
        '</div>';
      });
      html += '</div>';
    }

    // Add custom reward form (max 12 active)
    if (activeItems.length < G.CONSTANTS.REWARD_MAX_ACTIVE_ITEMS) {
      html += '<div class="growth-reward-form">' +
        '<input id="growth-rw-name" class="input input-sm" type="text" maxlength="32" placeholder="奖励名称（如：看一集番）" aria-label="奖励名称">' +
        '<input id="growth-rw-cost" class="input input-sm mono" type="number" min="1" max="999" step="1" value="4" aria-label="所需积分">' +
        '<button id="btn-growth-add-item" class="btn btn-secondary btn-sm" type="button">添加</button>' +
      '</div>';
    } else {
      html += '<p class="growth-note-muted">已达 12 个在用奖励上限，停用旧项后可继续添加。</p>';
    }

    // Immutable redemption receipts (top 5, +20 expand)
    if (receipts.length > 0) {
      var shownRecs = receipts.slice(0, modalState.rewardReceiptsLimit);
      html += '<div class="growth-kv-list" style="margin-top:6px;border-top:1px solid var(--hairline);padding-top:8px;">' +
        '<div class="growth-sec-sub">兑换记录（共 ' + receipts.length + ' 笔，仅存本机）</div>';
      shownRecs.forEach(function (r) {
        html += '<div class="growth-kv-row"><span>' + esc(r.labelAtSpend) + '</span><span class="mono">-' + r.costAtSpend + ' 分 · ' + esc((r.createdAt || "").slice(0, 10)) + '</span></div>';
      });
      if (receipts.length > modalState.rewardReceiptsLimit) {
        html += '<button id="btn-growth-more-receipts" class="btn btn-ghost btn-xs" type="button">展开更多 20 笔</button>';
      }
      html += '</div>';
    }

    html += '<p class="growth-note-muted">说明：本机账本不随云同步或备份迁移；清理站点数据、换浏览器或换目录可能看不到旧记录。</p></section>';
    return html;
  }

  function wireGrowthModalP2Controls(modalState, renderModalContent) {
    var body = $("modal-body");
    if (!body) return;

    // 1. Web Audio Soft Chime toggle (explicit gesture only!)
    var soundBtn = $("btn-growth-sound-toggle");
    if (soundBtn) {
      soundBtn.addEventListener("click", function () {
        var currentlyOn = !!(growthRuntime.prefs.sound && growthRuntime.soundUnlocked);
        if (currentlyOn) {
          stopGrowthFeedbackAndAudio();
          growthRuntime.soundUnlocked = false;
          var wrOff = growthRuntime.prefsAdapter
            ? growthRuntime.prefsAdapter.write({ pure: growthRuntime.prefs.pure, sound: false })
            : { prefs: { v: 1, pure: growthRuntime.prefs.pure, sound: false } };
          growthRuntime.prefs = wrOff.prefs;
          renderModalContent();
          return;
        }
        if (!growthRuntime.soundEngine || !growthRuntime.soundEngine.isSupported()) {
          showToast(G.COPY.audioUnsupported, { tone: "warn" });
          return;
        }
        growthRuntime.soundEngine.unlockFromGesture().then(function (uRes) {
          if (!uRes || !uRes.ok) {
            growthRuntime.soundUnlocked = false;
            showToast((uRes && uRes.message) || G.COPY.audioUnsupported, { tone: "warn" });
            return;
          }
          growthRuntime.soundUnlocked = true;
          var wrOn = growthRuntime.prefsAdapter
            ? growthRuntime.prefsAdapter.write({ pure: growthRuntime.prefs.pure, sound: true })
            : { prefs: { v: 1, pure: growthRuntime.prefs.pure, sound: true } };
          growthRuntime.prefs = wrOn.prefs;
          growthRuntime.soundEngine.play("normal");
          renderModalContent();
        });
      });
    }

    var client = getGrowthLedgerClientLazy();
    var ld = modalState.ledgerData;
    if (!client || !ld || !ld.ok || !ld.scopeK) return;

    function doEnable(withSample) {
      var b = growthRuntime.binding;
      var meta = b ? S.readGrowthCommitMeta(b.store) : null;
      if (!b || !b.lastView || b.lastView.quality !== "ok" || !meta || meta.dirty || meta.saveError || meta.hasConflict) {
        modalState.ledgerError = "请先等当前学习记录保存完成再启用。";
        renderModalContent();
        return;
      }
      var initItems = withSample ? [{ label: G.COPY.rewardSampleLabel, cost: G.COPY.rewardSampleCost }] : [];
      client.enableBook(ld.scopeK, b.lastView.score.X, initItems).then(function () {
        broadcastGrowthLedgerChange();
        loadGrowthLedgerForModal(modalState, renderModalContent);
      }).catch(function (err) {
        modalState.ledgerError = (err && err.message) || G.COPY.ledgerUnavailable;
        renderModalContent();
      });
    }

    var enBtn = $("btn-growth-enable-rewards");
    if (enBtn) enBtn.addEventListener("click", function () { doEnable(false); });
    var enSample = $("btn-growth-enable-sample");
    if (enSample) enSample.addEventListener("click", function () { doEnable(true); });

    if (!ld.exists || !ld.book) return;

    var addSampleItem = $("btn-growth-add-sample-item");
    if (addSampleItem) {
      addSampleItem.addEventListener("click", function () {
        client.updateItems(ld.scopeK, ld.book.rev, function (items, genId) {
          var id = genId();
          if (!id) return { ok: false, error: G.COPY.ledgerUnavailable };
          items.push({ id: "rw_" + id, label: G.COPY.rewardSampleLabel, cost: G.COPY.rewardSampleCost, active: true });
          return { ok: true, items: items };
        }).then(function (r) {
          modalState.ledgerError = r.ok ? "" : (r.message || "添加失败");
          broadcastGrowthLedgerChange();
          loadGrowthLedgerForModal(modalState, renderModalContent);
        });
      });
    }

    var addBtn = $("btn-growth-add-item");
    if (addBtn) {
      addBtn.addEventListener("click", function () {
        var nv = G.validateRewardName(($("growth-rw-name") && $("growth-rw-name").value) || "");
        var cv = G.validateRewardCost(($("growth-rw-cost") && $("growth-rw-cost").value) || "");
        if (!nv.ok) { modalState.ledgerError = nv.error; renderModalContent(); return; }
        if (!cv.ok) { modalState.ledgerError = cv.error; renderModalContent(); return; }
        client.updateItems(ld.scopeK, ld.book.rev, function (items, genId) {
          var activeN = items.filter(function (x) { return x.active; }).length;
          if (activeN >= G.CONSTANTS.REWARD_MAX_ACTIVE_ITEMS) return { ok: false, error: "最多允许 12 个在用奖励" };
          var id = genId();
          if (!id) return { ok: false, error: G.COPY.ledgerUnavailable };
          items.push({ id: "rw_" + id, label: nv.value, cost: cv.value, active: true });
          return { ok: true, items: items };
        }).then(function (r) {
          modalState.ledgerError = r.ok ? "" : (r.message || "添加失败");
          broadcastGrowthLedgerChange();
          loadGrowthLedgerForModal(modalState, renderModalContent);
        });
      });
    }

    body.querySelectorAll("[data-growth-disable-item]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var itemId = btn.getAttribute("data-growth-disable-item");
        client.updateItems(ld.scopeK, ld.book.rev, function (items) {
          items.forEach(function (it) { if (it.id === itemId) it.active = false; });
          return { ok: true, items: items };
        }).then(function (r) {
          modalState.pendingSpendItem = null;
          modalState.ledgerError = r.ok ? "" : (r.message || "停用失败");
          broadcastGrowthLedgerChange();
          loadGrowthLedgerForModal(modalState, renderModalContent);
        });
      });
    });

    // F12: Inline reward price editor without browser prompt dialog (strict 1..999 decimal int + CAS rev)
    body.querySelectorAll("[data-growth-edit-item]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var itemId = btn.getAttribute("data-growth-edit-item");
        var curIt = (ld.book.items || []).find(function (x) { return x.id === itemId; });
        if (!curIt) return;
        modalState.editingItemId = curIt.id;
        modalState.editingCostDraft = String(curIt.cost);
        modalState.pendingSpendItem = null;
        modalState.ledgerError = "";
        renderModalContent();
        var inp = $("growth-edit-cost-input");
        if (inp) { inp.focus(); try { inp.select(); } catch (e) {} }
      });
    });

    var editCancelBtn = $("btn-growth-edit-cancel");
    if (editCancelBtn) {
      editCancelBtn.addEventListener("click", function () {
        modalState.editingItemId = "";
        modalState.editingCostDraft = "";
        modalState.ledgerError = "";
        renderModalContent();
      });
    }

    var editSaveBtn = $("btn-growth-edit-save");
    if (editSaveBtn) {
      editSaveBtn.addEventListener("click", function () {
        var itemId = editSaveBtn.getAttribute("data-growth-edit-save");
        var rawVal = ($("growth-edit-cost-input") && $("growth-edit-cost-input").value || "").trim();
        modalState.editingCostDraft = rawVal;
        if (!/^[1-9]\d{0,2}$/.test(rawVal)) {
          modalState.ledgerError = "请输入 1–999 之间的十进制整数积分。";
          renderModalContent();
          return;
        }
        var cv = G.validateRewardCost(rawVal);
        if (!cv.ok) { modalState.ledgerError = cv.error; renderModalContent(); return; }
        client.updateItems(ld.scopeK, ld.book.rev, function (items) {
          items.forEach(function (it) { if (it.id === itemId) it.cost = cv.value; });
          return { ok: true, items: items };
        }).then(function (r) {
          modalState.pendingSpendItem = null;
          if (r && r.ok) {
            modalState.editingItemId = "";
            modalState.editingCostDraft = "";
            modalState.ledgerError = "";
          } else {
            modalState.ledgerError = (r && r.message) || "改价失败（账本可能已在其他标签更新，已为你刷新）";
          }
          broadcastGrowthLedgerChange();
          loadGrowthLedgerForModal(modalState, renderModalContent);
        });
      });
    }

    body.querySelectorAll("[data-growth-spend]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var itemId = btn.getAttribute("data-growth-spend");
        var it = (ld.book.items || []).find(function (x) { return x.id === itemId && x.active; });
        var b = growthRuntime.binding;
        var meta = b ? S.readGrowthCommitMeta(b.store) : null;
        if (!it || !b || !b.lastView || !meta) return;
        var opId = client.generateId();
        if (!opId) { modalState.ledgerError = G.COPY.ledgerUnavailable; renderModalContent(); return; }
        modalState.pendingSpendItem = {
          id: it.id,
          label: it.label,
          cost: it.cost,
          expectedBookRev: ld.book.rev,
          boundEpoch: b.epoch,
          boundWsGen: cloudRuntime.workspaceGeneration,
          boundAsOf: b.lastView.asOf,
          boundLocalRev: meta.localRev,
          boundConfirmedX: b.lastView.score.X,
          boundScopeK: ld.scopeK
        };
        modalState.pendingSpendOpId = "op_" + opId;
        modalState.ledgerError = "";
        renderModalContent();
      });
    });

    var cancelSpend = $("btn-growth-spend-cancel");
    if (cancelSpend) {
      cancelSpend.addEventListener("click", function () {
        modalState.pendingSpendItem = null;
        modalState.pendingSpendOpId = "";
        renderModalContent();
      });
    }

    var confirmSpend = $("btn-growth-spend-confirm");
    if (confirmSpend && modalState.pendingSpendItem) {
      confirmSpend.addEventListener("click", function () {
        confirmSpend.disabled = true;
        var sp = modalState.pendingSpendItem;
        var opId = modalState.pendingSpendOpId;
        var b = growthRuntime.binding;
        var meta = b ? S.readGrowthCommitMeta(b.store) : null;
        var curScope = resolveGrowthLedgerScope(b);
        if (!b || !b.lastView || !meta || !curScope.ok ||
            b.epoch !== sp.boundEpoch ||
            cloudRuntime.workspaceGeneration !== sp.boundWsGen ||
            b.lastView.asOf !== sp.boundAsOf ||
            b.lastView.quality !== "ok" ||
            meta.dirty || meta.saveError || meta.hasConflict ||
            meta.localRev !== sp.boundLocalRev ||
            JSON.stringify(curScope.K) !== JSON.stringify(sp.boundScopeK)) {
          modalState.pendingSpendItem = null;
          modalState.pendingSpendOpId = "";
          modalState.ledgerError = "学习记录、日期或作用域已变化，请重新核对后再确认兑换。";
          loadGrowthLedgerForModal(modalState, renderModalContent);
          return;
        }
        client.spend({
          K: sp.boundScopeK,
          confirmedX: sp.boundConfirmedX,
          expectedRev: sp.expectedBookRev,
          itemId: sp.id,
          expectedCost: sp.cost,
          operationId: opId
        }).then(function (r) {
          modalState.pendingSpendItem = null;
          modalState.pendingSpendOpId = "";
          if (!r || !r.ok) {
            modalState.ledgerError = (r && r.message) || "兑换未完成，请刷新确认";
          } else {
            modalState.ledgerError = "";
            broadcastGrowthLedgerChange();
            showToast("已记录兑换：" + sp.label + "（-" + sp.cost + " 分）", { tone: "ok" });
          }
          loadGrowthLedgerForModal(modalState, renderModalContent);
        }).catch(function (err) {
          modalState.pendingSpendItem = null;
          modalState.pendingSpendOpId = "";
          modalState.ledgerError = (err && err.message) || G.COPY.ledgerUnavailable;
          loadGrowthLedgerForModal(modalState, renderModalContent);
        });
      });
    }

    var moreRecs = $("btn-growth-more-receipts");
    if (moreRecs) {
      moreRecs.addEventListener("click", function () {
        modalState.rewardReceiptsLimit += 20;
        renderModalContent();
      });
    }
  }

  function toggleGrowthPureMode(nextPure, opts) {
    var o = opts || {};
    var targetPure = typeof nextPure === "boolean" ? nextPure : !growthRuntime.prefs.pure;
    if (targetPure) {
      ui.gShareAttachGrowth = false;
      ui.gShareDrySnapshot = null;
      stopGrowthFeedbackAndAudio();
      growthRuntime.soundUnlocked = false;
      if ($("modal-root") && !$("modal-root").hidden) {
        var panel = $("modal-root").querySelector(".modal-panel");
        if (panel && panel.getAttribute("data-dialog-kind") === "growth") {
          closeModal();
        }
      }
      if (growthRuntime.binding) {
        growthRuntime.binding.pendingIntents = [];
        growthRuntime.binding.needsSilentRebuild = true;
      }
    }
    var nextSound = false; // Spec 3.4: pure mode turns sound off; restoring from pure mode keeps sound OFF until explicitly re-enabled
    var res = growthRuntime.prefsAdapter
      ? growthRuntime.prefsAdapter.write({ pure: targetPure, sound: nextSound })
      : { ok: false, sessionOnly: true, prefs: { v: 1, pure: targetPure, sound: nextSound }, message: "本次打开有效" };
    growthRuntime.prefs = res.prefs;
    if (!targetPure && growthRuntime.binding) {
      rebuildGrowthSilentBaseline(growthRuntime.binding);
    }
    patchGrowthUiSafe();
    if (!o.silentToast && res.sessionOnly && res.message) {
      showToast(res.message, { tone: "info" });
    }
    return res;
  }

  function handleExternalGrowthPrefsSync() {
    if (!growthRuntime.prefsAdapter) return;
    var latest = growthRuntime.prefsAdapter.read();
    if (latest.pure) {
      stopGrowthFeedbackAndAudio();
      growthRuntime.soundUnlocked = false;
      if ($("modal-root") && !$("modal-root").hidden) {
        var panel = $("modal-root").querySelector(".modal-panel");
        if (panel && panel.getAttribute("data-dialog-kind") === "growth") closeModal();
      }
    }
    if (!latest.sound) {
      stopGrowthFeedbackAndAudio();
      growthRuntime.soundUnlocked = false;
    }
    // Never auto-enable sound across tabs even if another tab turned sound on
    growthRuntime.prefs = { v: 1, pure: !!latest.pure, sound: false, degraded: !!latest.degraded };
    if (!latest.pure && growthRuntime.binding) {
      rebuildGrowthSilentBaseline(growthRuntime.binding);
    }
    patchGrowthUiSafe();
  }

  function rebuildGrowthSilentBaseline(b) {
    if (!G || !b || b !== growthRuntime.binding || growthRuntime.prefs.pure) return;
    var meta = S.readGrowthCommitMeta(b.store);
    if (!meta.available || meta.dirty || meta.saveError || meta.hasConflict || meta.ackedSeq < meta.changeSeq) {
      b.pendingSave = true;
      return;
    }
    var planToUse = b.store.isLegacy ? b.ctx.plan : (b.store.compiled || b.ctx.plan);
    var view = safeComputeGrowthView(planToUse, b.store.state, S.todayIso());
    b.lastView = view;
    b.lastAcceptedSeq = meta.changeSeq;
    b.lastAcceptedRev = meta.localRev;
    b.lastHandledKey = meta.storeEpoch + ":" + meta.changeSeq + ":" + meta.localRev;
    b.sessionPeakX = (view && view.score) ? view.score.X : 0;
    b.pendingSave = false;
    b.needsSilentRebuild = false;
    b.pendingIntents = [];
    b.batchSilent = false;
  }

  function refreshGrowthOnDateRollover() {
    var b = growthRuntime.binding;
    if (!G || !b || growthRuntime.prefs.pure || !b.lastView) return;
    var today = S.todayIso();
    if (b.lastView.asOf === today) return;
    var meta = S.readGrowthCommitMeta(b.store);
    if (!meta.available || meta.dirty || meta.saveError || meta.hasConflict || meta.ackedSeq < meta.changeSeq) return;
    rebuildGrowthSilentBaseline(b);
    patchGrowthUiSafe();
  }

  function acceptGrowthCommit(evt, binding) {
    if (!G || !evt || !binding || binding !== growthRuntime.binding) return;
    if (!appState.ctx || appState.ctx !== binding.ctx || appState.epoch !== binding.epoch) return;
    if (!store || store !== binding.store || evt.storeEpoch !== binding.storeEpoch) return;
    if (cloudRuntime.workspace !== binding.workspace ||
        cloudRuntime.owner !== binding.owner ||
        cloudRuntime.workspaceGeneration !== binding.workspaceGeneration ||
        cloudRuntime.sessionEpoch !== binding.sessionEpoch) {
      return;
    }
    var curLinkGen = (cloudRuntime.legacyLink && cloudRuntime.legacyLink.linkGeneration) || 0;
    if (binding.legacyLinkGen !== curLinkGen) return;

    var meta = S.readGrowthCommitMeta(binding.store);
    var expectedOwner = meta.isLegacy
      ? (meta.linkedCloudOwner || "guest")
      : (binding.workspace === "account" ? binding.owner : "guest");
    var expectedId = meta.isLegacy
      ? (meta.linkedCloudPlanId || "legacy")
      : binding.planId;
    if (evt.ownerOrGuest !== expectedOwner || evt.id !== expectedId) return;

    // External/non-edit origins ALWAYS silence this batch and invalidate share preflight, even if seq is superseded!
    if (evt.origin !== "edit") {
      binding.batchSilent = true;
      binding.pendingIntents = [];
      ui.gShareDrySnapshot = null;
      if (binding.mergeTimer) {
        clearTimeout(binding.mergeTimer);
        binding.mergeTimer = null;
        binding.mergeBaselineView = null;
        binding.mergeIntent = null;
      }
    }

    // Never project newer in-flight memory on an older commit receipt
    if (evt.seq !== meta.changeSeq || evt.seq !== meta.ackedSeq) {
      binding.pendingSave = true;
      patchGrowthUiSafe();
      return;
    }

    if (meta.dirty || meta.saveError || meta.hasConflict || meta.localRev !== evt.localRev) {
      binding.pendingSave = true;
      patchGrowthUiSafe();
      return;
    }

    var dedupKey = evt.storeEpoch + ":" + evt.seq + ":" + evt.localRev;
    if (binding.lastHandledKey === dedupKey) return;
    binding.lastHandledKey = dedupKey;

    var prevSeq = binding.lastAcceptedSeq;
    binding.lastAcceptedSeq = evt.seq;
    binding.lastAcceptedRev = evt.localRev;
    binding.pendingSave = false;

    if (growthRuntime.prefs.pure) {
      binding.pendingIntents = [];
      binding.batchSilent = false;
      binding.needsSilentRebuild = true;
      return;
    }

    // Consume intents in (prevSeq, evt.seq]
    var consumed = [];
    var remaining = [];
    for (var i = 0; i < binding.pendingIntents.length; i++) {
      var it = binding.pendingIntents[i];
      if (it.expectedSeq <= evt.seq) {
        if (it.expectedSeq > prevSeq) consumed.push(it);
      } else {
        remaining.push(it);
      }
    }
    binding.pendingIntents = remaining;

    var isExternalBatch = binding.batchSilent || evt.origin !== "edit";
    binding.batchSilent = false;

    var planToUse = binding.store.isLegacy ? binding.ctx.plan : (binding.store.compiled || binding.ctx.plan);
    var prevView = binding.lastView;
    var nextView = safeComputeGrowthView(planToUse, binding.store.state, S.todayIso());
    binding.lastView = nextView;

    // Pick best eligible local intent if batch is purely local edits
    var eligibleIntent = null;
    if (!isExternalBatch && consumed.length > 0) {
      for (var ci = consumed.length - 1; ci >= 0; ci--) {
        if (consumed[ci].eligible) { eligibleIntent = consumed[ci]; break; }
      }
    }

    var deltaX = (prevView && prevView.score && nextView && nextView.score) ? (nextView.score.X - prevView.score.X) : 0;

    if (isExternalBatch || !eligibleIntent || deltaX <= 0) {
      // External write or non-positive delta cancels pending celebration and updates statically
      if (binding.mergeTimer) {
        clearTimeout(binding.mergeTimer);
        binding.mergeTimer = null;
        binding.mergeBaselineView = null;
        binding.mergeIntent = null;
      }
      var decSilent = G.planFeedback(prevView, nextView, eligibleIntent, {
        pure: growthRuntime.prefs.pure,
        sessionPeakX: binding.sessionPeakX,
        lastCelebrateAt: binding.lastCelebrateAt,
        externalResetPeak: isExternalBatch,
        now: Date.now()
      });
      binding.sessionPeakX = decSilent.nextPeakX;
      binding.lastActionNote = decSilent.label || "";
      patchGrowthUiSafe();
      return;
    }

    // Positive eligible local change: start/extend 250ms merge window (first old -> last new)
    if (!binding.mergeBaselineView) {
      binding.mergeBaselineView = prevView;
      binding.mergeIntent = eligibleIntent;
    } else {
      binding.mergeIntent = eligibleIntent;
    }
    binding.lastActionNote = "";
    patchGrowthUiSafe();

    if (binding.mergeTimer) clearTimeout(binding.mergeTimer);
    binding.mergeTimer = setTimeout(function () {
      binding.mergeTimer = null;
      if (binding !== growthRuntime.binding || growthRuntime.prefs.pure) return;
      var baseV = binding.mergeBaselineView;
      var intentRef = binding.mergeIntent;
      binding.mergeBaselineView = null;
      binding.mergeIntent = null;
      var curV = binding.lastView;
      var nowMs = Date.now();
      var decision = G.planFeedback(baseV, curV, intentRef, {
        pure: growthRuntime.prefs.pure,
        sessionPeakX: binding.sessionPeakX,
        lastCelebrateAt: binding.lastCelebrateAt,
        now: nowMs
      });
      binding.sessionPeakX = decision.nextPeakX;
      if (decision.action === "celebrate") {
        binding.lastCelebrateAt = nowMs;
        if (growthRuntime.uiEnabled && typeof dispatchGrowthCelebration === "function") {
          dispatchGrowthCelebration(decision, intentRef);
        }
      }
    }, G.CONSTANTS.FEEDBACK_MERGE_MS);
  }

  function bindGrowthContext(ctx) {
    invalidateGrowthBinding();
    if (!G || !ctx || !ctx.store) return;
    var meta = S.readGrowthCommitMeta(ctx.store);
    var binding = {
      ctx: ctx,
      epoch: ctx.epoch,
      store: ctx.store,
      storeEpoch: meta.storeEpoch,
      workspace: ctx.workspace,
      owner: ctx.owner || null,
      planId: ctx.id,
      libraryId: cloudRuntime.libraryId || "",
      workspaceGeneration: cloudRuntime.workspaceGeneration,
      sessionEpoch: cloudRuntime.sessionEpoch,
      legacyLinkGen: (cloudRuntime.legacyLink && cloudRuntime.legacyLink.linkGeneration) || 0,
      lastAcceptedSeq: meta.ackedSeq,
      lastAcceptedRev: meta.localRev,
      lastHandledKey: "",
      lastView: null,
      sessionPeakX: 0,
      lastCelebrateAt: -999999,
      pendingIntents: [],
      batchSilent: false,
      pendingSave: false,
      needsSilentRebuild: false,
      mergeTimer: null,
      mergeBaselineView: null,
      mergeIntent: null,
      lastActionNote: ""
    };
    growthRuntime.binding = binding;

    if (!growthRuntime.prefs.pure) {
      rebuildGrowthSilentBaseline(binding);
    } else {
      binding.needsSilentRebuild = true;
    }

    var unsubCommit = S.onLocalCommit(function (evt) {
      acceptGrowthCommit(evt, binding);
    });
    var unsubStatus = ctx.store.subscribeStatus(function () {
      if (binding !== growthRuntime.binding) return;
      var stMeta = S.readGrowthCommitMeta(binding.store);
      if (stMeta.saveError || stMeta.hasConflict) {
        binding.pendingSave = true;
        binding.pendingIntents = [];
        if (binding.mergeTimer) {
          clearTimeout(binding.mergeTimer);
          binding.mergeTimer = null;
          binding.mergeBaselineView = null;
          binding.mergeIntent = null;
        }
        patchGrowthUiSafe();
      }
    });
    ctx.unsubs.push(unsubCommit);
    ctx.unsubs.push(unsubStatus);
  }

  /* =========================================================================
   * User Profile Module: Native Avatar Processor, Isolated Persistence & Sync
   * ========================================================================= */

  var profileRuntime = {
    scopeKey: null,
    scopeKeyStr: "",
    previewOnly: false,
    row: null, // { profile: { displayName, avatarDataUrl, updatedAt }, localRev, baseRev, dirty }
    syncState: "idle", // idle | syncing | synced | offline | missing_table | conflict | error
    syncMessage: "",
    pendingConflict: null, // { scopeKeyStr, remoteRow }
    inFlightSync: null,
    inFlightKey: "",
    resyncQueued: false,
    loadSeq: 0,
    avatarTaskSeq: 0,
    modalOpen: false,
    modalDisposeHook: null
  };

  function firstGrapheme(str) {
    var s = String(str || "").trim();
    if (!s) return "";
    if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
      try {
        var seg = new Intl.Segmenter("zh", { granularity: "grapheme" });
        var it = seg.segment(s)[Symbol.iterator]().next();
        if (it && !it.done && it.value && it.value.segment) return it.value.segment;
      } catch (e) {}
    }
    return Array.from(s)[0] || "";
  }

  function getActiveProfileSnapshot() {
    if (profileRuntime.row && profileRuntime.row.profile) {
      return profileRuntime.row.profile;
    }
    return { displayName: "", avatarDataUrl: "", updatedAt: "" };
  }

  function resolveMemberSuggestion(currentInputVal, savedTeamName) {
    if (String(currentInputVal || "").trim()) return "";
    if (String(savedTeamName || "").trim()) return "";
    var p = getActiveProfileSnapshot();
    return (p && p.displayName) ? p.displayName : "";
  }

  function resolveProfileScope() {
    var sc = getCurrentScope();
    var host = appState.probe && appState.probe.host;
    var ws = sc.workspace === "account" ? "account" : "guest";
    var ownerKey = ws === "account" ? String(sc.owner || "") : "guest";
    if (!host) {
      return { ok: false, previewOnly: true, keyTuple: null, keyStr: "" };
    }
    if (host.isFile) {
      var fk = ["file-local", "guest", "guest"];
      return { ok: true, previewOnly: false, keyTuple: fk, keyStr: JSON.stringify(fk), workspace: "guest", ownerKey: "guest" };
    }
    if (host.diskAvailable) {
      if (ws === "guest") {
        if (!host.growthRootTag || !/^[0-9a-f]{32}$/.test(host.growthRootTag)) {
          return { ok: false, previewOnly: true, keyTuple: null, keyStr: "" };
        }
        var gk = ["disk-guest:" + host.growthRootTag, "guest", "guest"];
        return { ok: true, previewOnly: false, keyTuple: gk, keyStr: JSON.stringify(gk), workspace: "guest", ownerKey: "guest" };
      }
      var libId = cloudRuntime.libraryId || host.libraryId || "";
      if (!libId || !/^[0-9a-f]{32}$/.test(libId) || cloudRuntime.libraryWarning || !ownerKey) {
        return { ok: false, previewOnly: true, keyTuple: null, keyStr: "" };
      }
      var ak = ["disk-acct:" + libId, "account", ownerKey];
      return { ok: true, previewOnly: false, keyTuple: ak, keyStr: JSON.stringify(ak), workspace: "account", ownerKey: ownerKey };
    }
    if (ws === "account" && !ownerKey) {
      return { ok: false, previewOnly: true, keyTuple: null, keyStr: "" };
    }
    var originStr = global.location ? global.location.origin : "local";
    var isAndroid = !!host.isAndroid;
    var originTag = (isAndroid ? "android:" : "web:") + originStr;
    var wk = [originTag, ws, ownerKey];
    var compatTuple = isAndroid ? ["web:" + originStr, ws, ownerKey] : null;
    return {
      ok: true,
      previewOnly: false,
      keyTuple: wk,
      keyStr: JSON.stringify(wk),
      legacyCompatTuple: compatTuple,
      workspace: ws,
      ownerKey: ownerKey
    };
  }

  function getDefaultBrandIconSrc() {
    if (global.__INLINE_BG_MAP__ && $("profile-avatar-img")) {
      var orig = $("profile-avatar-img").getAttribute("data-default-src");
      if (orig) return orig;
    }
    var img = $("profile-avatar-img");
    if (img) {
      if (!img.getAttribute("data-default-src")) {
        img.setAttribute("data-default-src", img.getAttribute("src") || "./src/icon-192.png");
      }
      return img.getAttribute("data-default-src");
    }
    return "./src/icon-192.png";
  }

  function patchProfileUI() {
    var p = getActiveProfileSnapshot();
    var img = $("profile-avatar-img");
    var seal = $("profile-avatar-seal");
    var nameBtn = $("btn-profile-name");
    var avBtn = $("btn-profile-avatar");
    var defaultSrc = getDefaultBrandIconSrc();

    if (img && seal) {
      if (p.avatarDataUrl) {
        img.src = p.avatarDataUrl;
        img.alt = p.displayName ? (p.displayName + "的头像") : "用户头像";
        img.hidden = false;
        seal.hidden = true;
        seal.textContent = "";
      } else if (p.displayName) {
        img.hidden = true;
        seal.textContent = firstGrapheme(p.displayName);
        seal.hidden = false;
      } else {
        img.src = defaultSrc;
        img.alt = "学习工作台";
        img.hidden = false;
        seal.hidden = true;
        seal.textContent = "";
      }
    }
    if (nameBtn) {
      var label = p.displayName || "设置用户名";
      nameBtn.textContent = label;
      nameBtn.title = p.displayName ? (p.displayName + "（点击编辑个人资料）") : "设置用户名与头像";
      nameBtn.classList.toggle("is-named", !!p.displayName);
    }
    if (avBtn) {
      avBtn.title = p.displayName ? (p.displayName + " · 编辑头像与用户名") : "编辑头像与用户名";
      avBtn.setAttribute("aria-label", avBtn.title);
    }
  }

  function clearProfileMemoryAndDom() {
    profileRuntime.avatarTaskSeq++;
    profileRuntime.row = null;
    profileRuntime.pendingConflict = null;
    profileRuntime.syncState = "idle";
    profileRuntime.syncMessage = "";
    profileRuntime.inFlightSync = null;
    profileRuntime.inFlightKey = "";
    profileRuntime.resyncQueued = false;
    if (profileRuntime.modalOpen) {
      closeModal();
    }
    patchProfileUI();
  }

  function reloadProfileForCurrentScope(opts) {
    var o = opts || {};
    var resolved = resolveProfileScope();
    var nextKeyStr = resolved.keyStr || "";
    var scopeChanged = nextKeyStr !== profileRuntime.scopeKeyStr || resolved.previewOnly !== profileRuntime.previewOnly;

    if (scopeChanged) {
      clearProfileMemoryAndDom();
      profileRuntime.scopeKey = resolved.keyTuple;
      profileRuntime.scopeKeyStr = nextKeyStr;
      profileRuntime.previewOnly = !!resolved.previewOnly;
    }
    if (!resolved.ok || !resolved.keyTuple) {
      patchProfileUI();
      return Promise.resolve(false);
    }

    var capSeq = ++profileRuntime.loadSeq;
    var capKeyStr = nextKeyStr;
    return S.readUserProfile(resolved.keyTuple).then(function (res) {
      if (profileRuntime.loadSeq !== capSeq || profileRuntime.scopeKeyStr !== capKeyStr) return false;
      if (!res || !res.ok) {
        // F05: Read failure must NOT be treated as empty! Keep existing UI safe and surface read warning.
        profileRuntime.syncState = "error";
        profileRuntime.syncMessage = (res && res.error) || "读取本机资料失败，已暂停覆盖";
        patchProfileUI();
        return false;
      }
      if (res.exists && res.row) {
        profileRuntime.row = res.row;
        // F05: On Android, if legacy web:<origin> compat key also exists with different content, preserve legacy untouched & note mismatch
        if (resolved.legacyCompatTuple) {
          S.readUserProfile(resolved.legacyCompatTuple).then(function (oldRes) {
            if (profileRuntime.loadSeq !== capSeq || profileRuntime.scopeKeyStr !== capKeyStr) return;
            if (oldRes && oldRes.ok && oldRes.exists && oldRes.row && !profilesContentEqual(oldRes.row.profile, res.row.profile)) {
              profileRuntime.legacyCompatNotice = "检测到安卓旧版键位中留有另一份本机资料，当前优先使用新版键位且已保留旧档。";
            }
          }).catch(function () {});
        }
        patchProfileUI();
        if (o.syncIfAccount && resolved.workspace === "account") syncUserProfile("scope_load");
        return true;
      }
      // Primary key authoritatively absent: on Android only, read-only fallback to legacy web:<origin> key (never auto-delete or mutate cloud!)
      if (resolved.legacyCompatTuple) {
        return S.readUserProfile(resolved.legacyCompatTuple).then(function (oldRes) {
          if (profileRuntime.loadSeq !== capSeq || profileRuntime.scopeKeyStr !== capKeyStr) return false;
          if (oldRes && oldRes.ok && oldRes.exists && oldRes.row) {
            profileRuntime.row = {
              profile: oldRes.row.profile,
              localRev: 0,
              baseRev: oldRes.row.baseRev || 0,
              dirty: false,
              fromLegacyCompatKey: true
            };
          } else {
            profileRuntime.row = null;
          }
          patchProfileUI();
          if (o.syncIfAccount && resolved.workspace === "account") syncUserProfile("scope_load");
          return true;
        });
      }
      profileRuntime.row = null;
      patchProfileUI();
      if (o.syncIfAccount && resolved.workspace === "account") {
        syncUserProfile("scope_load");
      }
      return true;
    }).catch(function () {
      if (profileRuntime.loadSeq === capSeq && profileRuntime.scopeKeyStr === capKeyStr) {
        patchProfileUI();
      }
      return false;
    });
  }

  function profilesContentEqual(a, b) {
    if (!a || !b) return false;
    return String(a.displayName || "") === String(b.displayName || "") &&
      String(a.avatarDataUrl || "") === String(b.avatarDataUrl || "");
  }

  function syncUserProfile(reason) {
    var acc = cloudRuntime.account;
    if (!acc || !S) return Promise.resolve({ ok: false, skipped: true });
    var snap = acc.inspect();
    if (!snap || !snap.signedIn || snap.phase !== "ready") {
      if (profileRuntime.row && profileRuntime.row.dirty) {
        profileRuntime.syncState = "offline";
        profileRuntime.syncMessage = "已保存在本机，联网并登录后将自动同步";
      }
      return Promise.resolve({ ok: false, skipped: true });
    }
    var resolved = resolveProfileScope();
    if (!resolved.ok || resolved.workspace !== "account" || !resolved.keyTuple) {
      return Promise.resolve({ ok: false, skipped: true });
    }
    var capKeyStr = resolved.keyStr;
    var capTuple = resolved.keyTuple;
    var capEpoch = snap.sessionEpoch;

    if (profileRuntime.inFlightSync && profileRuntime.inFlightKey === capKeyStr) {
      profileRuntime.resyncQueued = true;
      return profileRuntime.inFlightSync;
    }

    function isStillCurrent() {
      var curSnap = cloudRuntime.account ? cloudRuntime.account.inspect() : null;
      return profileRuntime.scopeKeyStr === capKeyStr &&
        curSnap && curSnap.signedIn && curSnap.sessionEpoch === capEpoch;
    }

    function applyRemoteClean(remoteRow, expectedLocalRev) {
      if (!isStillCurrent()) return Promise.resolve({ ok: false, stale: true });
      if (profileRuntime.modalOpen) return Promise.resolve({ ok: true, deferredForDraft: true });
      var curLocalRev = profileRuntime.row ? profileRuntime.row.localRev : 0;
      if (curLocalRev !== expectedLocalRev) return Promise.resolve({ ok: false, stale: true });
      var v = S.validateUserProfile(remoteRow.profile, { strictKeys: true, lenientAvatarFallback: true });
      if (!v.ok) {
        profileRuntime.syncState = "error";
        profileRuntime.syncMessage = "云端资料格式异常，已保留本机显示";
        return Promise.resolve({ ok: false, code: "REMOTE_PROFILE_INVALID" });
      }
      var nextRow = {
        profile: v.profile,
        localRev: expectedLocalRev,
        baseRev: Number(remoteRow.rev) || 1,
        dirty: false
      };
      return S.saveUserProfile(capTuple, nextRow, { expectedLocalRev: expectedLocalRev, expectedDirty: false }).then(function (sr) {
        if (!isStillCurrent()) return { ok: false, stale: true };
        if (sr && sr.ok) {
          profileRuntime.row = sr.row;
          profileRuntime.pendingConflict = null;
          profileRuntime.syncState = "synced";
          profileRuntime.syncMessage = "资料已与账号同步";
          patchProfileUI();
        } else {
          profileRuntime.syncState = "error";
          profileRuntime.syncMessage = (sr && sr.error) || "本机写入资料失败，未标为已同步";
        }
        return sr;
      });
    }

    var runP = S.readUserProfile(capTuple).then(function (localRes) {
      if (!isStillCurrent()) return { ok: false, stale: true };
      if (!localRes || !localRes.ok) {
        // F05: Local storage read failure MUST NOT be treated as empty!
        profileRuntime.syncState = "error";
        profileRuntime.syncMessage = (localRes && localRes.error) || "读取本机资料失败，已暂停资料同步";
        return { ok: false, code: (localRes && localRes.code) || "LOCAL_READ_FAILED" };
      }
      var localRow = (localRes.exists && localRes.row) ? localRes.row : null;
      if (localRow) profileRuntime.row = localRow;
      var capLocalRev = localRow ? localRow.localRev : 0;
      var isDirty = !!(localRow && localRow.dirty);

      // Clean local: pull remote; if remote absent, do NOT create empty row!
      if (!isDirty) {
        profileRuntime.syncState = "syncing";
        return acc.getProfileRow().then(function (gr) {
          if (!isStillCurrent()) return { ok: false, stale: true };
          if (!gr.ok) {
            if (gr.missingTable) {
              profileRuntime.syncState = "missing_table";
              profileRuntime.syncMessage = "已保存在本机，资料尚未同步";
            } else if (gr.blocked) {
              profileRuntime.syncState = "error";
              profileRuntime.syncMessage = "云端资料响应异常（已阻断覆盖，保留本机显示）";
            } else {
              profileRuntime.syncState = "offline";
              profileRuntime.syncMessage = "暂未同步资料，本机显示不受影响";
            }
            return gr;
          }
          if (!gr.row) {
            if (localRow && localRow.baseRev > 0) {
              profileRuntime.syncState = "error";
              profileRuntime.syncMessage = "云端未找到既有资料记录，已保留本机显示";
              return { ok: false, blocked: true, code: "REMOTE_PROFILE_MISSING" };
            }
            profileRuntime.pendingConflict = null;
            profileRuntime.syncState = "synced";
            profileRuntime.syncMessage = "";
            return { ok: true, empty: true };
          }
          var remoteRev = Number(gr.row.rev);
          if (!Number.isSafeInteger(remoteRev) || remoteRev < 1) {
            profileRuntime.syncState = "error";
            profileRuntime.syncMessage = "云端资料版本异常，已阻断同步";
            return { ok: false, blocked: true, code: "REMOTE_REV_INVALID" };
          }
          var localBase = localRow ? (localRow.baseRev || 0) : 0;
          if (localRow && localBase > 0 && remoteRev < localBase) {
            profileRuntime.syncState = "error";
            profileRuntime.syncMessage = "云端资料版本回退，已阻断同步并保留本机资料";
            return { ok: false, blocked: true, code: "REMOTE_REV_REGRESSION" };
          }
          if (localRow && localBase > 0 && remoteRev === localBase && !profilesContentEqual(gr.row.profile, localRow.profile)) {
            profileRuntime.syncState = "error";
            profileRuntime.syncMessage = "云端资料同版本内容不一致，已阻断同步并保留本机资料";
            return { ok: false, blocked: true, code: "REMOTE_SAME_REV_DIFF" };
          }
          if (!localRow || remoteRev > localBase) {
            return applyRemoteClean(gr.row, capLocalRev);
          }
          profileRuntime.syncState = "synced";
          profileRuntime.syncMessage = "资料已同步";
          return { ok: true, upToDate: true };
        });
      }

      // Dirty local: insert when baseRev === 0, else conditional PATCH rev === baseRev
      profileRuntime.syncState = "syncing";
      var uploadP = (localRow.baseRev === 0)
        ? acc.createProfileRow(localRow.profile)
        : acc.patchProfileRow(localRow.baseRev, localRow.profile);

      return uploadP.then(function (ur) {
        if (!isStillCurrent()) return { ok: false, stale: true };
        if (ur.ok && ur.row) {
          var newBase = Number(ur.row.rev);
          if (!Number.isSafeInteger(newBase) || newBase < 1) {
            profileRuntime.syncState = "error";
            profileRuntime.syncMessage = "云端回执版本异常，资料仍待同步";
            return { ok: false, blocked: true, code: "INVALID_ACK_REV" };
          }
          var ackNext = {
            profile: localRow.profile,
            localRev: capLocalRev,
            baseRev: newBase,
            dirty: false
          };
          return S.saveUserProfile(capTuple, ackNext, {
            remoteAckAdvanceOnly: { expectedLocalRev: capLocalRev, newBaseRev: newBase }
          }).then(function (sr) {
            if (!isStillCurrent()) return { ok: false, stale: true };
            if (!sr || !sr.ok) {
              profileRuntime.syncState = "error";
              profileRuntime.syncMessage = (sr && sr.error) || "回写资料基线失败，仍保留待同步";
              return sr || { ok: false, code: "ACK_PERSIST_FAILED" };
            }
            profileRuntime.row = sr.row;
            profileRuntime.pendingConflict = null;
            if (sr.advancedOnly || sr.row.dirty) {
              profileRuntime.syncState = "syncing";
              profileRuntime.syncMessage = "本机已有更新，正在继续同步最新资料";
              profileRuntime.resyncQueued = true;
              return { ok: true, rev: newBase, advancedOnly: true };
            }
            profileRuntime.syncState = "synced";
            profileRuntime.syncMessage = "资料已与账号同步";
            return { ok: true, rev: newBase };
          });
        }
        if (ur.missingTable) {
          profileRuntime.syncState = "missing_table";
          profileRuntime.syncMessage = "已保存在本机，资料尚未同步";
          if (reason === "save") showToast("已保存在本机，资料尚未同步", { tone: "info" });
          return ur;
        }
        if (ur.blocked) {
          profileRuntime.syncState = "error";
          profileRuntime.syncMessage = "云端资料回执异常，已暂停同步并保留本机改动";
          return ur;
        }
        if (ur.conflict) {
          // Re-read remote row: if content equal, confirm cleanly via atomic remoteAckAdvanceOnly; else ask user to pick!
          return acc.getProfileRow().then(function (gr2) {
            if (!isStillCurrent()) return { ok: false, stale: true };
            if (!gr2.ok || !gr2.row) {
              profileRuntime.syncState = gr2 && gr2.blocked ? "error" : "offline";
              profileRuntime.syncMessage = gr2 && gr2.blocked ? "云端资料异常，已保留本机改动" : "已保存在本机，资料稍后重试同步";
              return gr2;
            }
            var remRev2 = Number(gr2.row.rev);
            if (!Number.isSafeInteger(remRev2) || remRev2 < 1 || (localRow.baseRev > 0 && remRev2 < localRow.baseRev)) {
              profileRuntime.syncState = "error";
              profileRuntime.syncMessage = "云端资料版本异常，已阻断同步";
              return { ok: false, blocked: true, code: "REMOTE_REV_INVALID" };
            }
            var rv = S.validateUserProfile(gr2.row.profile, { strictKeys: true, lenientAvatarFallback: true });
            if (rv.ok && profilesContentEqual(rv.profile, localRow.profile)) {
              var confirmed = {
                profile: localRow.profile,
                localRev: capLocalRev,
                baseRev: remRev2,
                dirty: false
              };
              return S.saveUserProfile(capTuple, confirmed, {
                remoteAckAdvanceOnly: { expectedLocalRev: capLocalRev, newBaseRev: remRev2 }
              }).then(function (sr) {
                if (!isStillCurrent()) return { ok: false, stale: true };
                if (!sr || !sr.ok) {
                  profileRuntime.syncState = "error";
                  profileRuntime.syncMessage = (sr && sr.error) || "回写资料状态失败，仍保留待同步";
                  return sr || { ok: false, code: "ACK_PERSIST_FAILED" };
                }
                profileRuntime.row = sr.row;
                profileRuntime.pendingConflict = null;
                if (sr.advancedOnly || sr.row.dirty) {
                  profileRuntime.syncState = "syncing";
                  profileRuntime.syncMessage = "本机已有新修改，正在继续同步";
                  profileRuntime.resyncQueued = true;
                  return { ok: true, resolvedIdentical: true, advancedOnly: true };
                }
                profileRuntime.syncState = "synced";
                profileRuntime.syncMessage = "资料已与账号同步";
                return { ok: true, resolvedIdentical: true };
              });
            }
            profileRuntime.pendingConflict = {
              scopeKeyStr: capKeyStr,
              remoteRow: {
                owner_id: gr2.row.owner_id,
                profile: rv.ok ? rv.profile : { displayName: "", avatarDataUrl: "", updatedAt: "" },
                rev: remRev2
              }
            };
            profileRuntime.syncState = "conflict";
            profileRuntime.syncMessage = "两端的个人资料有不同修改，请打开「编辑个人资料」选择保留哪一份。";
            showToast("个人资料存在冲突，请点击头像选择保留哪一份", { tone: "warn" });
            return { ok: false, conflict: true };
          });
        }
        profileRuntime.syncState = "offline";
        profileRuntime.syncMessage = "已保存在本机，资料尚未同步";
        return ur;
      });
    }).catch(function () {
      if (isStillCurrent()) {
        profileRuntime.syncState = "offline";
        profileRuntime.syncMessage = "已保存在本机，资料尚未同步";
      }
      return { ok: false, code: "SYNC_ERROR" };
    }).then(function (finalRes) {
      if (profileRuntime.inFlightSync === runP) {
        profileRuntime.inFlightSync = null;
        profileRuntime.inFlightKey = "";
        if (profileRuntime.resyncQueued && isStillCurrent()) {
          profileRuntime.resyncQueued = false;
          syncUserProfile("queued");
        } else {
          profileRuntime.resyncQueued = false;
        }
      }
      return finalRes;
    });

    profileRuntime.inFlightSync = runP;
    profileRuntime.inFlightKey = capKeyStr;
    return runP;
  }

  function canvasToBlobAsync(canvas, mime, quality) {
    return new Promise(function (resolve) {
      try {
        canvas.toBlob(function (blob) { resolve(blob || null); }, mime, quality);
      } catch (e) {
        resolve(null);
      }
    });
  }

  function blobToDataUrlAsync(blob) {
    return new Promise(function (resolve, reject) {
      var fr = new FileReader();
      fr.onload = function () { resolve(String(fr.result || "")); };
      fr.onerror = function () { reject(new Error("BLOB_READ_FAILED")); };
      fr.readAsDataURL(blob);
    });
  }

  function prepareAvatar(file, draftNameForBudget) {
    var taskId = ++profileRuntime.avatarTaskSeq;
    function stale() { return profileRuntime.avatarTaskSeq !== taskId; }

    if (!file || typeof file.size !== "number" || file.size <= 0) {
      return Promise.resolve({ ok: false, error: "读不到图片，请重选。" });
    }
    if (file.size > 10 * 1024 * 1024) {
      return Promise.resolve({ ok: false, error: "图片不能超过 10 MiB，请换一张小一点的图片。" });
    }
    var declType = String(file.type || "").trim().toLowerCase();
    if (declType === "image/svg+xml") {
      return Promise.resolve({ ok: false, error: "不支持 SVG 矢量图，请选择 JPG、PNG 或静态 WebP 图片。" });
    }
    if (declType === "image/gif") {
      return Promise.resolve({ ok: false, error: "不支持 GIF 动图，请选择 JPG、PNG 或静态 WebP 图片。" });
    }

    var headSlice = file.slice(0, Math.min(file.size, 512 * 1024));
    var readHeadP = typeof headSlice.arrayBuffer === "function"
      ? headSlice.arrayBuffer()
      : new Promise(function (resolve, reject) {
          var fr = new FileReader();
          fr.onload = function () { resolve(fr.result); };
          fr.onerror = function () { reject(new Error("HEAD_READ_FAILED")); };
          fr.readAsArrayBuffer(headSlice);
        });

    var bitmap = null;
    var objectUrl = "";
    var canvas = null;

    function cleanup() {
      if (bitmap && typeof bitmap.close === "function") {
        try { bitmap.close(); } catch (e) {}
      }
      bitmap = null;
      if (objectUrl && global.URL && typeof global.URL.revokeObjectURL === "function") {
        try { global.URL.revokeObjectURL(objectUrl); } catch (e) {}
      }
      objectUrl = "";
      if (canvas) {
        try { canvas.width = 0; canvas.height = 0; } catch (e) {}
      }
      canvas = null;
    }

    return readHeadP.then(function (buf) {
      if (stale()) return { ok: false, superseded: true };
      var hdr = S.inspectImageBinaryHeader(new Uint8Array(buf), declType);
      if (!hdr.ok) return { ok: false, error: hdr.error };
      if (hdr.width > 8192 || hdr.height > 8192) {
        return { ok: false, error: "图片单边尺寸超过 8192 px，请先缩图后再选。" };
      }
      var pixels = hdr.width * hdr.height;
      if (pixels > 20000000) {
        return { ok: false, error: "图片总像素超过 2000 万，请先缩图后再选。" };
      }

      var maxEdge = Math.max(hdr.width, hdr.height);
      var decodeP;
      if (typeof global.createImageBitmap === "function") {
        var bmOpts = { imageOrientation: "from-image" };
        if (maxEdge > 768) {
          var scale = 768 / maxEdge;
          bmOpts.resizeWidth = Math.max(1, Math.round(hdr.width * scale));
          bmOpts.resizeHeight = Math.max(1, Math.round(hdr.height * scale));
          bmOpts.resizeQuality = "high";
        }
        decodeP = global.createImageBitmap(file, bmOpts).catch(function () {
          if (pixels > 8000000) {
            return Promise.reject({ userMessage: "当前环境不支持大图缩小解码，请先将图片缩至 800 万像素以内再选。" });
          }
          return global.createImageBitmap(file);
        }).then(function (bm) {
          bitmap = bm;
          return { img: bm, w: bm.width, h: bm.height };
        });
      } else {
        if (pixels > 8000000) {
          return { ok: false, error: "当前浏览器不支持大图缩小解码，请先将图片缩至 800 万像素以内再选。" };
        }
        decodeP = new Promise(function (resolve, reject) {
          objectUrl = global.URL.createObjectURL(file);
          var im = new Image();
          im.onload = function () { resolve({ img: im, w: im.naturalWidth || im.width, h: im.naturalHeight || im.height }); };
          im.onerror = function () { reject({ userMessage: "读不到图片，请重选。" }); };
          im.src = objectUrl;
        });
      }

      return decodeP.then(function (decoded) {
        if (stale()) return { ok: false, superseded: true };
        var w = decoded.w, h = decoded.h;
        if (!w || !h) return { ok: false, error: "读不到图片，请重选。" };
        var s = Math.min(w, h);
        var sx = (w - s) / 2;
        var sy = (h - s) / 2;
        canvas = document.createElement("canvas");
        var ctx2d = canvas.getContext("2d");
        if (!ctx2d) return { ok: false, error: "当前浏览器画布不可用，无法裁剪头像。" };

        var sizes = [192, 160];
        var qualities = [0.84, 0.72, 0.60];
        var attempts = [];
        for (var si = 0; si < sizes.length; si++) {
          for (var qi = 0; qi < qualities.length; qi++) {
            attempts.push({ n: sizes[si], q: qualities[qi] });
          }
        }

        var idx = 0;
        var lastN = 0;
        function tryNext() {
          if (stale()) return Promise.resolve({ ok: false, superseded: true });
          if (idx >= attempts.length) {
            return Promise.resolve({ ok: false, error: "图片太复杂，请换一张。" });
          }
          var step = attempts[idx++];
          if (step.n !== lastN) {
            canvas.width = step.n;
            canvas.height = step.n;
            ctx2d.fillStyle = "#F4EFE3";
            ctx2d.fillRect(0, 0, step.n, step.n);
            ctx2d.drawImage(decoded.img, sx, sy, s, s, 0, 0, step.n, step.n);
            lastN = step.n;
          }
          return canvasToBlobAsync(canvas, "image/webp", step.q).then(function (blob) {
            if (!blob || blob.type !== "image/webp") {
              return canvasToBlobAsync(canvas, "image/jpeg", step.q).then(function (jBlob) {
                if (!jBlob || jBlob.type !== "image/jpeg") return null;
                return jBlob;
              });
            }
            return blob;
          }).then(function (blob) {
            if (stale()) return { ok: false, superseded: true };
            if (blob && blob.size > 0 && blob.size <= S.PROFILE_MAX_AVATAR_BLOB_BYTES) {
              return blobToDataUrlAsync(blob).then(function (dataUrl) {
                if (stale()) return { ok: false, superseded: true };
                var budgetChk = S.validateUserProfile({
                  displayName: String(draftNameForBudget || "").normalize("NFC").trim().slice(0, 20),
                  avatarDataUrl: dataUrl,
                  updatedAt: new Date().toISOString()
                });
                if (budgetChk.ok) {
                  return { ok: true, dataUrl: dataUrl, width: step.n, bytes: blob.size, mime: blob.type };
                }
                return tryNext();
              });
            }
            return tryNext();
          });
        }
        return tryNext();
      });
    }).catch(function (err) {
      if (stale()) return { ok: false, superseded: true };
      return { ok: false, error: (err && err.userMessage) || "读不到图片，请重选。" };
    }).then(function (res) {
      cleanup();
      return res;
    });
  }

  function openProfileModal(triggerEl) {
    var savedTrigger = triggerEl || document.activeElement;
    var resolved = resolveProfileScope();
    var existing = getActiveProfileSnapshot();
    var hadExistingName = !!existing.displayName;
    var draft = {
      displayName: existing.displayName || "",
      avatarDataUrl: existing.avatarDataUrl || "",
      processing: false
    };
    var fileInp = $("file-avatar");
    if (fileInp) fileInp.value = "";

    function setErr(msg) {
      var el = $("modal-error");
      if (!el) return;
      if (!msg) { el.textContent = ""; el.hidden = true; return; }
      el.textContent = msg;
      el.hidden = false;
    }

    function updatePreviewAndCount() {
      var prev = $("profile-preview-circle");
      if (prev) {
        if (draft.avatarDataUrl) {
          prev.innerHTML = '<img src="' + esc(draft.avatarDataUrl) + '" alt="头像预览" width="88" height="88">';
        } else if (draft.displayName.trim()) {
          prev.innerHTML = '<span class="profile-preview-seal" aria-hidden="true">' + esc(firstGrapheme(draft.displayName.trim())) + '</span>';
        } else {
          prev.innerHTML = '<img src="' + esc(getDefaultBrandIconSrc()) + '" alt="默认头像" width="88" height="88">';
        }
      }
      var cnt = $("profile-name-count");
      if (cnt) {
        var nfc = typeof draft.displayName.normalize === "function" ? draft.displayName.normalize("NFC") : draft.displayName;
        cnt.textContent = Array.from(nfc.trim()).length + " / " + S.PROFILE_NAME_MAX_CP;
      }
      var saveBtn = $("modal-footer") && $("modal-footer").querySelector(".btn-primary");
      if (saveBtn) {
        saveBtn.disabled = draft.processing;
        saveBtn.textContent = draft.processing ? "正在处理图片…" : "保存";
      }
      var rstBtn = $("btn-profile-reset-avatar");
      if (rstBtn) rstBtn.disabled = draft.processing || !draft.avatarDataUrl;
    }

    function handlePickedFile(file) {
      if (!file) return;
      setErr("");
      draft.processing = true;
      updatePreviewAndCount();
      prepareAvatar(file, draft.displayName).then(function (res) {
        if (!profileRuntime.modalOpen) return;
        if (res && res.superseded) return;
        draft.processing = false;
        if (fileInp) fileInp.value = "";
        if (!res || !res.ok) {
          setErr((res && res.error) || "读不到图片，请重选。");
          updatePreviewAndCount();
          return;
        }
        draft.avatarDataUrl = res.dataUrl;
        updatePreviewAndCount();
      });
    }

    var conflictHtml = "";
    var conf = profileRuntime.pendingConflict && profileRuntime.pendingConflict.scopeKeyStr === profileRuntime.scopeKeyStr
      ? profileRuntime.pendingConflict.remoteRow
      : null;
    if (conf && conf.profile) {
      var rp = conf.profile;
      conflictHtml =
        '<div class="profile-conflict-box">' +
          '<div><strong>检测到云端有另一份较新的个人资料</strong>（版本 ' + esc(String(conf.rev)) + '）：</div>' +
          '<div class="profile-conflict-preview">' +
            (rp.avatarDataUrl
              ? '<img class="profile-mini-avatar" src="' + esc(rp.avatarDataUrl) + '" alt="" width="28" height="28">'
              : (rp.displayName ? '<span class="profile-mini-seal">' + esc(firstGrapheme(rp.displayName)) + '</span>' : '')) +
            '<span>云端用户名：<strong>' + esc(rp.displayName || "（未设置）") + '</strong></span>' +
          '</div>' +
          '<div class="field-row">' +
            '<button id="btn-profile-pick-local" type="button" class="btn btn-secondary btn-xs">用本机资料</button>' +
            '<button id="btn-profile-pick-remote" type="button" class="btn btn-primary btn-xs">用云端资料</button>' +
          '</div>' +
        '</div>';
    }

    var syncHint = "";
    if (resolved.previewOnly) {
      syncHint = '<p class="muted" style="font-size:12px;margin:0;">当前本机标识不可靠，仅在本次会话预览，不会写入磁盘。</p>';
    } else if (resolved.workspace === "account") {
      syncHint = '<p class="muted" style="font-size:12px;margin:0;">保存后会同步到当前登录账号（' + esc(profileRuntime.syncMessage || "跨设备一致，不改变学习进度或飞书昵称") + '）。</p>';
    } else {
      syncHint = '<p class="muted" style="font-size:12px;margin:0;">游客资料仅保存在本机，登录后不会自动带入账号。</p>';
    }

    var bodyHtml =
      '<div class="profile-modal">' +
        conflictHtml +
        '<div id="profile-avatar-stage" class="profile-avatar-stage">' +
          '<div id="profile-preview-circle" class="profile-preview-circle"></div>' +
          '<div class="profile-avatar-actions">' +
            '<button id="btn-profile-pick-avatar" type="button" class="btn btn-secondary btn-sm">选择图片</button>' +
            '<button id="btn-profile-reset-avatar" type="button" class="btn btn-ghost btn-sm">恢复默认头像</button>' +
          '</div>' +
          '<div class="profile-drop-hint">支持 JPG、PNG、静态 WebP（≤10 MiB），自动居中裁为方图，也可直接拖入</div>' +
        '</div>' +
        '<div class="field-group">' +
          '<div class="profile-name-head">' +
            '<label class="field-label" for="profile-display-name">用户名（仅作显示名）</label>' +
            '<span id="profile-name-count" class="profile-name-count mono">0 / 20</span>' +
          '</div>' +
          '<input id="profile-display-name" class="input" type="text" maxlength="40" autocomplete="nickname" placeholder="1–20 个字，未取名也可只改头像">' +
        '</div>' +
        syncHint +
      '</div>';

    var onFileChange = function (e) {
      var f = e.target && e.target.files && e.target.files[0];
      if (f) handlePickedFile(f);
    };

    profileRuntime.modalOpen = true;
    profileRuntime.modalDisposeHook = function () {
      profileRuntime.modalOpen = false;
      profileRuntime.avatarTaskSeq++;
      if (fileInp) {
        fileInp.removeEventListener("change", onFileChange);
        fileInp.value = "";
      }
    };

    openModal("编辑个人资料", bodyHtml, [
      { label: "取消", cls: "btn-secondary" },
      {
        label: "保存",
        cls: "btn-primary",
        defaultFocus: true,
        keepOpen: true,
        onClick: function () {
          if (draft.processing) return;
          setErr("");
          var nextProfile = {
            displayName: draft.displayName,
            avatarDataUrl: draft.avatarDataUrl,
            updatedAt: new Date().toISOString()
          };
          var vChk = S.validateUserProfile(nextProfile, { hadName: hadExistingName, strictKeys: true });
          if (!vChk.ok) {
            setErr(vChk.error);
            if ($("profile-display-name")) $("profile-display-name").focus();
            return;
          }
          if (resolved.previewOnly || !resolved.ok || !resolved.keyTuple) {
            profileRuntime.row = { profile: vChk.profile, localRev: 1, baseRev: 0, dirty: false };
            patchProfileUI();
            closeModal();
            showToast("仅本次会话生效（本机标识暂不可写）", { tone: "warn" });
            return;
          }
          var prevRow = profileRuntime.row;
          var expLocalRev = prevRow ? prevRow.localRev : 0;
          var nextRow = {
            profile: vChk.profile,
            localRev: expLocalRev + 1,
            baseRev: prevRow ? prevRow.baseRev : 0,
            dirty: resolved.workspace === "account"
          };
          S.saveUserProfile(resolved.keyTuple, nextRow, { hadName: hadExistingName, expectedLocalRev: expLocalRev }).then(function (sr) {
            if (!sr || !sr.ok) {
              if (sr && sr.code === "REV_MISMATCH" && sr.currentRow) {
                profileRuntime.row = sr.currentRow;
                patchProfileUI();
              }
              setErr((sr && sr.error) || "本机保存失败，原资料已保留。");
              return;
            }
            profileRuntime.row = sr.row;
            profileRuntime.pendingConflict = null;
            patchProfileUI();
            closeModal();
            showToast("资料已保存", { tone: "ok" });
            if (resolved.workspace === "account") {
              syncUserProfile("save");
            }
          });
        }
      }
    ]);

    var panel = $("modal-root") && $("modal-root").querySelector(".modal-panel");
    if (panel) panel.setAttribute("data-dialog-kind", "profile");
    if (savedTrigger) modalTrigger = savedTrigger;

    var nameInp = $("profile-display-name");
    if (nameInp) {
      nameInp.value = draft.displayName;
      nameInp.addEventListener("input", function () {
        draft.displayName = nameInp.value;
        setErr("");
        updatePreviewAndCount();
      });
    }
    if (fileInp) {
      fileInp.addEventListener("change", onFileChange);
    }
    if ($("btn-profile-pick-avatar")) {
      $("btn-profile-pick-avatar").addEventListener("click", function () {
        if (draft.processing || !fileInp) return;
        fileInp.value = "";
        fileInp.click();
      });
    }
    if ($("btn-profile-reset-avatar")) {
      $("btn-profile-reset-avatar").addEventListener("click", function () {
        if (draft.processing) return;
        setErr("");
        draft.avatarDataUrl = "";
        updatePreviewAndCount();
      });
    }
    var stage = $("profile-avatar-stage");
    if (stage) {
      stage.addEventListener("dragover", function (ev) {
        ev.preventDefault();
        stage.classList.add("is-dragover");
      });
      stage.addEventListener("dragleave", function () {
        stage.classList.remove("is-dragover");
      });
      stage.addEventListener("drop", function (ev) {
        ev.preventDefault();
        stage.classList.remove("is-dragover");
        var dt = ev.dataTransfer;
        var f = dt && dt.files && dt.files[0];
        if (!f) { setErr("请拖入本地图片文件（不支持网页链接）。"); return; }
        handlePickedFile(f);
      });
    }
    if ($("btn-profile-pick-local") && conf) {
      $("btn-profile-pick-local").addEventListener("click", function () {
        var curRow = profileRuntime.row;
        if (!curRow || !resolved.keyTuple) return;
        var expRev = curRow.localRev;
        var forced = {
          profile: curRow.profile,
          localRev: expRev + 1,
          baseRev: conf.rev,
          dirty: true
        };
        S.saveUserProfile(resolved.keyTuple, forced, { expectedLocalRev: expRev }).then(function (sr) {
          if (!sr || !sr.ok) { setErr((sr && sr.error) || "保存失败"); return; }
          profileRuntime.row = sr.row;
          profileRuntime.pendingConflict = null;
          patchProfileUI();
          closeModal();
          showToast("已选择保留本机资料，正在同步到云端", { tone: "ok" });
          syncUserProfile("resolve_local");
        });
      });
    }
    if ($("btn-profile-pick-remote") && conf) {
      $("btn-profile-pick-remote").addEventListener("click", function () {
        if (!resolved.keyTuple) return;
        var expRev = profileRuntime.row ? profileRuntime.row.localRev : 0;
        var adopted = {
          profile: conf.profile,
          localRev: expRev + 1,
          baseRev: conf.rev,
          dirty: false
        };
        S.saveUserProfile(resolved.keyTuple, adopted, { expectedLocalRev: expRev }).then(function (sr) {
          if (!sr || !sr.ok) { setErr((sr && sr.error) || "保存失败"); return; }
          profileRuntime.row = sr.row;
          profileRuntime.pendingConflict = null;
          patchProfileUI();
          closeModal();
          showToast("已采用云端资料", { tone: "ok" });
        });
      });
    }

    updatePreviewAndCount();
  }

  /* ---------- Boot (strictly read-only probe before activating any Store!) ---------- */

  function bootWorkbench() {
    bindGlobalEvents();
    renderAccountChip();
    if (typeof ResizeObserver === "function" && $("view-root")) {
      var lastWide = $("view-root").clientWidth >= 880;
      new ResizeObserver(function () {
        var nowWide = $("view-root") && $("view-root").clientWidth >= 880;
        if (nowWide !== lastWide) {
          lastWide = nowWide;
          syncDeskWideSlots();
        }
        if (growthRuntime.uiEnabled) {
          if (growthRuntime.rafResizeId) cancelAnimationFrame(growthRuntime.rafResizeId);
          growthRuntime.rafResizeId = requestAnimationFrame(function () {
            growthRuntime.rafResizeId = 0;
            patchGrowthStrip();
            patchGrowthViewAugments();
          });
        }
      }).observe($("view-root"));
    }

    S.onExternalPlanChanged(function (msg) {
      if (isAccountWorkspace()) return;
      if (!appState.ctx || appState.ctx.id !== msg.id || appState.ctx.store.isLegacy) return;
      if (msg.revision > appState.ctx.store.instance.revision) {
        var busyExt = appState.ctx.store.dirty || isUserCurrentlyEditing() || hasActiveTimerRunning() || ($("modal-root") && !$("modal-root").hidden);
        if (!busyExt) {
          loadAndActivateTarget(msg.id).then(function () {
            showToast("另一个窗口已更新此计划，已自动刷新", { tone: "info" });
          });
        } else {
          appState.ctx.store.lastConflict = { code: "CONFLICT", currentRevision: msg.revision };
          renderStorageStatus();
          showToast("另一个窗口已保存更新，请完成当前操作后处理或刷新", { tone: "warn", persist: true });
        }
      }
    });

    var urlIntent = P.parseStartupUrlIntent();
    S.probeStorage().then(function (probe) {
      appState.probe = probe;
      appState.repo = probe.host.repo;
      appState.planItems = (probe.plans && probe.plans.items) || [];

      var decision = S.resolveActive(probe, urlIntent);
      var firstFrameP;
      if (decision.action === "open") {
        firstFrameP = loadAndActivateTarget(decision.id, urlIntent.view).catch(function () {
          appState.overlayMode = "picker";
          render();
        });
      } else if (decision.action === "legacy_recovery") {
        appState.overlayMode = "legacy_recovery";
        render();
        firstFrameP = Promise.resolve();
      } else if (decision.action === "legacy_origin") {
        appState.overlayMode = "legacy_origin";
        render();
        firstFrameP = Promise.resolve();
      } else if (decision.action === "preview_builtin") {
        appState.overlayMode = "preview_builtin";
        render();
        firstFrameP = Promise.resolve();
      } else if (decision.action === "picker") {
        appState.overlayMode = "picker";
        render();
        firstFrameP = Promise.resolve();
      } else {
        // Fresh start -> zero-friction onboarding input screen!
        startNewPlanFlow(true);
        firstFrameP = Promise.resolve();
      }
      // Local first frame ALWAYS completes before passive background cloud resume!
      return Promise.resolve(firstFrameP).then(function () {
        return reloadProfileForCurrentScope({ syncIfAccount: false });
      }).then(function () {
        return initCloudRuntimeAsync(probe);
      });
    });
  }

  document.addEventListener("DOMContentLoaded", bootWorkbench);
})(window);
