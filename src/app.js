/* Winter 2027 Workbench — Hardened Interactive UI Controller (v2)
 * Single-caliber 140h+24h accounting, 6-table Feishu sync with 3-way conflict resolution,
 * accurate focus timer, draft-preserving disk save, and mobile-first responsive layout.
 */
(function (global) {
  "use strict";

  var DATA = global.WORKBENCH_DATA;
  var S = global.WorkbenchStore;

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
    if (!phoneScreen.matches || !$("panel-" + id)) return;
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

  var store = new S.Store();
  var ui = {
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

  function timerCommitLabel(elapsedSec) {
    return "记入 " + Math.floor(elapsedSec / 60) + " 分钟";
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

  function updateDocumentTitle(viewId) {
    var label = DESKTOP_PAGE_TITLES[viewId] || "今日学习";
    document.title = "2027 寒假学习计划｜" + label;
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

  function loadAppearance() {
    var def = { theme: "qinglv", blur: 16, scrim: 0.36, customBg: "", customTone: "dark" };
    try {
      var raw = global.localStorage.getItem(APPEARANCE_KEY);
      if (!raw) return def;
      var p = JSON.parse(raw);
      var theme = SCROLL_THEMES[p.theme] ? p.theme : "qinglv";
      var tObj = SCROLL_THEMES[theme];
      return {
        theme: theme,
        blur: typeof p.blur === "number" && isFinite(p.blur) ? Math.max(4, Math.min(24, Math.round(p.blur))) : tObj.defaultBlur,
        scrim: typeof p.scrim === "number" && isFinite(p.scrim) ? Math.max(0.10, Math.min(0.75, Math.round(p.scrim * 100) / 100)) : tObj.defaultScrim,
        customBg: typeof p.customBg === "string" && p.customBg.indexOf("data:image/") === 0 ? p.customBg : "",
        customTone: p.customTone === "light" ? "light" : "dark"
      };
    } catch (e) {
      return def;
    }
  }

  function saveAppearance(cfg) {
    try {
      global.localStorage.setItem(APPEARANCE_KEY, JSON.stringify(cfg));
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
        '</div>'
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

  var CLOUD_RELAY_KEY = "winter2027_cloud_relay_v1";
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

  function loadCloudRelay() {
    try {
      var raw = global.localStorage.getItem(CLOUD_RELAY_KEY);
      if (!raw) return { url: "", token: "" };
      var p = JSON.parse(raw);
      return {
        url: typeof p.url === "string" ? p.url.trim() : "",
        token: typeof p.token === "string" ? p.token.trim() : ""
      };
    } catch (e) {
      return { url: "", token: "" };
    }
  }

  function normalizeCloudUrl(url) {
    return String(url || "").trim().replace(/\/+$/, "");
  }

  function isValidCloudUrl(url) {
    var u = normalizeCloudUrl(url);
    return /^https:\/\/[A-Za-z0-9.-]+(:\d+)?(\/[^\s]*)?$/.test(u) || /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/[^\s]*)?$/.test(u);
  }

  function saveCloudRelay(url, token) {
    try {
      global.localStorage.setItem(CLOUD_RELAY_KEY, JSON.stringify({
        url: normalizeCloudUrl(url),
        token: String(token || "").trim()
      }));
      return true;
    } catch (e) {
      return false;
    }
  }

  function clearCloudRelay() {
    try { global.localStorage.removeItem(CLOUD_RELAY_KEY); } catch (e) {}
  }

  function hasCloudRelay() {
    var r = loadCloudRelay();
    return isValidCloudUrl(r.url) && r.token.length > 0;
  }

  function addIsoDays(iso, delta) {
    var p = iso.split("-");
    var d = new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]) + delta);
    var m = d.getMonth() + 1;
    var day = d.getDate();
    return d.getFullYear() + "-" + (m < 10 ? "0" + m : m) + "-" + (day < 10 ? "0" + day : day);
  }

  var MOCK_EXAM_DATES = { "2027-01-31": "蓝桥模考 1（5 小时）", "2027-02-21": "成图四层板模拟（3 小时）", "2027-02-25": "蓝桥模考 2（5 小时）" };

  function computeHeatmapData(state, m) {
    var byDate = {};
    state.timeLogs.forEach(function (log) {
      var cls = S.classifyTimeLog(log, m.fuse);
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
    var startIso = DATA.meta.startDate || "2027-01-10";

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
    var rows = [
      ["1 – 6", "切换页面（今日学习 / 50 天计划 / 真题与错题 / V2.0 电路板 / 全年赛程与学业 / 飞书同步）"],
      ["T", "开始或暂停计时"],
      ["N", "去填写学习备注"],
      ["E", "打开学习小结（不会自动发群）"],
      ["?", "看快捷键"],
      ["Esc", "关闭当前弹窗、工具栏或导航抽屉"]
    ];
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

    function persistFinishInputs() {
      var member = ($("fd-member") && $("fd-member").value || "").trim();
      var win = ($("fd-win") && $("fd-win").value || "").trim();
      var blocker = ($("fd-blocker") && $("fd-blocker").value || "").trim();
      store.mutate(function (st) {
        if (!st.dailyNotes[m.effDate]) st.dailyNotes[m.effDate] = { win: "", blocker: "" };
        st.dailyNotes[m.effDate].win = win;
        st.dailyNotes[m.effDate].blocker = blocker;
        if (member) st.teamProfile.memberName = member;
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

  function openModal(title, bodyHtml, footerButtons) {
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
        if (!cfg.keepOpen) closeModal();
      });
      footer.appendChild(btn);
      if (cfg.defaultFocus && !btn.disabled) defaultFocusBtn = btn;
    });
    $("modal-root").hidden = false;
    document.querySelector(".app-shell").inert = true;
    document.body.classList.add("modal-open");
    var firstSafe = Array.from(footer.children).find(function (b) { return !b.disabled && !b.classList.contains("btn-danger"); });
    (defaultFocusBtn || firstSafe || $("modal-root").querySelector(".icon-btn")).focus();
  }

  function closeModal() {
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
    if (shutdownBtn) {
      shutdownBtn.hidden = !(store.syncMode === "disk" || store.syncMode === "error");
    }
    if (!stEl) return;
    if (!store.localSaveOk && store.syncMode !== "disk") {
      stEl.className = "storage-status mode-error";
      stEl.innerHTML =
        '<span class="status-dot"></span>' +
        '<span class="status-text" style="flex:1;" title="请立即导出备份以免关闭页面后丢失">浏览器没能保存，请先导出备份</span>';
      if (mobPill) mobPill.textContent = "保存失败";
    } else if (store.syncMode === "error") {
      stEl.className = "storage-status mode-error";
      stEl.innerHTML =
        '<span class="status-dot"></span>' +
        '<span class="status-text" style="flex:1;" title="请检查本地服务，先导出备份">未保存到电脑 · <button id="btn-retry-disk" type="button" class="btn btn-ghost btn-xs" style="padding:1px 6px;display:inline;color:var(--danger-text);">重试保存</button></span>';
      if (mobPill) mobPill.textContent = "保存失败";
    } else if (store.syncMode === "disk") {
      stEl.className = "storage-status mode-disk";
      stEl.innerHTML =
        '<span class="status-dot"></span>' +
        '<span class="status-text" title="本机文件：data/state.json（仅本机保存，与飞书同步无关）">' + (store.dirty ? "正在保存到电脑…" : "已保存到电脑") + '</span>';
      if (mobPill) mobPill.textContent = store.dirty ? "保存中…" : "已保存";
    } else {
      var isApp = hasAndroidNative();
      stEl.className = "storage-status mode-local";
      stEl.innerHTML =
        '<span class="status-dot"></span>' +
        '<span class="status-text" title="换设备前请导出备份">' + (isApp ? "仅此应用（换设备请备份）" : "保存在此浏览器（换设备请备份）") + '</span>';
      if (mobPill) mobPill.textContent = isApp ? "仅此应用" : "仅此浏览器";
    }
  }

  /* ---------- Sidebar Rendering ---------- */

  function renderSidebar(state, m) {
    updateDocumentTitle(state.activeView);
    syncDesktopSidebarTools();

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

    return (
      '<div class="' + cls + '">' +
        '<div class="check-body">' +
          '<div class="check-title">' +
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
    if (hasAndroidNative() || !/^https?:$/.test(global.location.protocol)) return;
    fetch("./api/topics", { cache: "no-store" })
      .then(function (res) { return res.ok ? res.json() : null; })
      .catch(function () { return null; }) // The local library is optional.
      .then(function (data) {
        if (!data || !data.ok || !data.available || !data.packs) return;
        ui.topics = data.packs;
        if (store.state.activeView === "exams") render();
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
                '<div class="check-item' + (mk.mastered ? ' is-done' : '') + '">' +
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

    var teamFields =
      '<div class="grid-2" style="gap:10px;margin-bottom:10px;">' +
        '<div class="field-group">' +
          '<label class="field-label" for="team-member-name">群里显示的名字（必填）</label>' +
          '<input id="team-member-name" class="input input-sm" type="text" maxlength="32" placeholder="例如：阿明 / 小王" value="' + esc(team.memberName) + '">' +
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

  /* In-app Graphical Feishu Settings Panel (no black CMD needed; secrets written only to User Env Vars) */
  function renderFeishuSettingsPanel(state, fs, cfg, cfgTeam, busy) {
    var tab = ui.fsSettingsTab === "personal" ? "personal" : (ui.fsSettingsTab === "cloud" ? "cloud" : "team");
    var anSt = readAndroidNativeStatus();
    var phone = isPhoneClient();
    if (phone) tab = hasAndroidNative() ? "team" : "cloud";
    var canSaveTeamWh = fs.available || !!anSt;
    var whReadyEff = anSt ? !!anSt.webhookReady : fs.teamWebhookReady;
    var whSignedEff = anSt ? !!anSt.webhookSigned : fs.teamWebhookSigned;
    var curMember = (state.teamProfile && state.teamProfile.memberName) || (anSt && anSt.memberName) || cfgTeam.memberName || "";
    var curGroup = (anSt && anSt.groupName) || cfgTeam.groupName || "";
    var relay = loadCloudRelay();
    var cloudReady = hasCloudRelay();

    return (
      '<section class="card settings-panel">' +
        (phone ? '<h2 class="card-title">' + (tab === "cloud" ? '设置手机中转' : '设置群机器人') + '</h2>' : (
          '<div class="card-header">' +
            '<h2 class="card-title">连接设置</h2>' +
            '<div class="field-row">' +
              '<div class="filter-tabs">' +
                '<button type="button" class="tab-btn' + (tab === "team" ? " active" : "") + '" data-fs-cfg-tab="team">队友群</button>' +
                '<button type="button" class="tab-btn' + (tab === "personal" ? " active" : "") + '" data-fs-cfg-tab="personal">我的记录与报告</button>' +
                '<button type="button" class="tab-btn' + (tab === "cloud" ? " active" : "") + '" data-fs-cfg-tab="cloud">手机中转</button>' +
              '</div>' +
              '<button id="btn-close-fs-settings" class="btn btn-ghost btn-sm" type="button">返回同步</button>' +
            '</div>' +
          '</div>'
        )) +

        (ui.fsSettingsLog
          ? '<div class="banner banner-' + esc(ui.fsSettingsLogTone) + '" style="padding:8px 12px;font-size:12.5px;margin-bottom:10px;">' + esc(ui.fsSettingsLog) + '</div>'
          : '') +

        (tab === "cloud" ? (
          '<div class="settings-box">' +
            (phone ? '' : (
              '<div class="settings-box-title">手机发群设置（中转服务）</div>' +
              '<div class="muted" style="font-size:12.5px;">状态：' + (cloudReady ? '此浏览器已保存中转设置' : '未设置（没有服务地址时可先复制摘要）') + '</div>'
            )) +
            '<div class="grid-2" style="gap:8px;">' +
              '<div class="field-group"><label class="field-label" for="cfg-cloud-url">中转服务地址</label><input id="cfg-cloud-url" class="input input-sm mono" type="url" autocomplete="off" placeholder="https://your-relay.workers.dev" value="' + esc(relay.url) + '"></div>' +
              '<div class="field-group"><label class="field-label" for="cfg-cloud-member">群里显示的名字</label><input id="cfg-cloud-member" class="input input-sm" type="text" maxlength="32" placeholder="例如：阿明 / 小王" value="' + esc(curMember) + '"></div>' +
            '</div>' +
            '<div class="field-group"><label class="field-label" for="cfg-cloud-token">访问口令</label><input id="cfg-cloud-token" class="input input-sm mono" type="password" autocomplete="off" placeholder="' + (relay.token ? '已保存（留空保留原值，填新值会替换）' : '输入中转服务访问口令') + '"></div>' +
            '<div class="field-row">' +
              '<button id="btn-cfg-save-cloud" class="btn btn-primary btn-sm" type="button"' + (busy ? ' disabled' : '') + '>保存到本浏览器</button>' +
              '<button id="btn-cfg-test-cloud" class="btn btn-secondary btn-sm" type="button"' + (busy ? ' disabled' : '') + '>' + (busy === "cloud_test" ? "正在测试…" : "测试连接") + '</button>' +
              (cloudReady ? '<button id="btn-cfg-clear-cloud" class="btn btn-ghost btn-sm" type="button"' + (busy ? ' disabled' : '') + ' title="移除后此浏览器不再通过中转发群，不影响群聊记录">移除此浏览器的中转设置…</button>' : '') +
            '</div>' +
            '<p class="muted" style="font-size:12px;margin:2px 0 0;">地址和口令只保存在当前浏览器，不随学习备份导出。' + (!phone ? ' 如需自建，参考仓库 <code>cloud/README.md</code>（Cloudflare Worker）。' : '') + '</p>' +
          '</div>'
        ) : (tab === "team" ? (
          '<div class="grid-2" style="gap:12px;">' +
            '<div class="settings-box">' +
              (phone ? '' : (
                '<div class="settings-box-title">连接群机器人（Webhook）</div>' +
                '<div class="muted" style="font-size:12.5px;">状态：' + (whReadyEff ? ('已保存设置（' + (whSignedEff ? '已设置签名' : '未设置签名') + '）') : '未设置') + '</div>'
              )) +
              '<div class="grid-2" style="gap:8px;">' +
                '<div class="field-group"><label class="field-label" for="cfg-team-member">群里显示的名字</label><input id="cfg-team-member" class="input input-sm" type="text" maxlength="32" placeholder="例如：阿明 / 小王" value="' + esc(curMember) + '"></div>' +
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

            (phone ? '' : (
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
    if (!ui.feishu.available && hasAndroidNative() && (payload.action === "save_team_webhook" || payload.action === "clear_team_webhook")) {
      try {
        var raw = payload.action === "clear_team_webhook"
          ? global.WinterNative.clearConfig()
          : global.WinterNative.saveConfig(payload.memberName || "", payload.groupName || "", payload.webhookUrl || "", payload.webhookSecret || "", !!payload.clearSecret);
        var res = JSON.parse(raw);
        if (res.ok && res.status && res.status.memberName) {
          store.mutate(function (st) { st.teamProfile.memberName = res.status.memberName; });
        }
        ui.fsSettingsLogTone = res.ok ? "ok" : "danger";
        ui.fsSettingsLog = res.ok ? "设置已保存到本应用（不随学习备份导出）" : ("设置没能保存：" + (res.error || "请检查标出的项目"));
        showToast(res.ok ? "设置已保存到本应用" : "设置没能保存，请检查标出的项目", { tone: res.ok ? "ok" : "danger" });
      } catch (e) {
        ui.fsSettingsLogTone = "danger";
        ui.fsSettingsLog = "设置没能保存，请重试";
      }
      render();
      return;
    }
    if (!ui.feishu.available) { showToast("请从电脑桌面打开工作台", { tone: "warn" }); return; }
    ui.feishuBusy = "cfg";
    render();
    fetch("./api/feishu/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(payload)
    })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        ui.feishuBusy = "";
        if (d.status) {
          ui.feishu.webhookReady = !!d.status.webhookReady;
          ui.feishu.webhookSigned = !!d.status.webhookSigned;
          ui.feishu.teamWebhookReady = !!d.status.teamWebhookReady;
          ui.feishu.teamWebhookSigned = !!d.status.teamWebhookSigned;
          ui.feishu.auth = d.status.auth || ui.feishu.auth;
          ui.feishu.config = d.status.config || ui.feishu.config;
          if (d.status.config && d.status.config.team && d.status.config.team.memberName) {
            store.state.teamProfile.memberName = d.status.config.team.memberName;
            store._saveLocal();
          }
        }
        if (d.tables) ui.feishuVerifyTables = d.tables;
        ui.fsSettingsLogTone = d.ok ? "ok" : "danger";
        ui.fsSettingsLog = d.ok ? (d.message || "设置已保存") : ("设置没能保存：" + (d.error || "请检查标出的项目"));
        showToast(d.ok ? "设置已保存" : "设置没能保存，请检查标出的项目", { tone: d.ok ? "ok" : "danger" });
        render();
      })
      .catch(function () {
        ui.feishuBusy = "";
        ui.fsSettingsLogTone = "danger";
        ui.fsSettingsLog = "连接失败，请重试";
        render();
      });
  }

  /* ---------- Feishu Bridge Sync Helpers (6-table, 3-way conflict aware) ---------- */

  function refreshFeishuStatus() {
    if (hasAndroidNative()) {
      ui.feishu.loaded = true;
      ui.feishu.available = false;
      var an = readAndroidNativeStatus();
      if (an && an.memberName && !(store.state.teamProfile && store.state.teamProfile.memberName)) {
        store.uiMutate(function (st) { st.teamProfile.memberName = an.memberName; });
      } else {
        render();
      }
      return Promise.resolve();
    }
    if (isPhoneClient() || (global.location.protocol !== "http:" && global.location.protocol !== "https:")) {
      ui.feishu.loaded = true;
      ui.feishu.available = false;
      render();
      return Promise.resolve();
    }
    return fetch("./api/feishu/status", { cache: "no-store" })
      .then(function (r) { if (!r.ok) throw new Error("status err"); return r.json(); })
      .then(function (d) {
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
        if (!ui.teamSyncToTableInit && d.config && d.config.team && d.config.team.tableBound) {
          ui.teamSyncToTable = true;
          ui.teamSyncToTableInit = true;
        }
        if (d.config && d.config.team && d.config.team.memberName && !(store.state.teamProfile && store.state.teamProfile.memberName)) {
          store.uiMutate(function (st) { st.teamProfile.memberName = d.config.team.memberName; });
        } else {
          render();
        }
      })
      .catch(function () {
        ui.feishu.loaded = true;
        ui.feishu.available = false;
        render();
      });
  }

  function sendTeamPush(dryRun, overrideFields) {
    var useAndroid = !ui.feishu.available && hasAndroidNative();
    var useCloud = !ui.feishu.available && !useAndroid && hasCloudRelay();
    if (!ui.feishu.available && !useAndroid && !useCloud) {
      showToast("未连上电脑端服务，也未设置手机中转：可先复制摘要，或点“连接设置”配置发群", { tone: "warn" });
      return;
    }
    var m = S.computeMetrics(store.state);
    var tData = buildTeamDailySummary(store.state, m);
    var ov = overrideFields || {};
    var memberName = ((ov.memberName !== undefined ? ov.memberName : ($("team-member-name") && $("team-member-name").value)) || tData.memberName || "").trim();
    var mainTrack = ((ov.mainTrack !== undefined ? ov.mainTrack : ($("team-main-track") && $("team-main-track").value)) || tData.mainTrack || "").trim();
    var summary = (ov.summary !== undefined ? ov.summary : (($("team-summary") && $("team-summary").value) || tData.completedSummary || "")).trim();
    var blocker = (ov.blocker !== undefined ? ov.blocker : (($("team-blocker") && $("team-blocker").value) || tData.blocker || "")).trim();
    if (!memberName) {
      if ($("team-member-name")) {
        var det = $("team-member-name").closest("details");
        if (det) det.open = true;
        $("team-member-name").focus();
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
      if (useCloud) {
        var relay = loadCloudRelay();
        endpoint = normalizeCloudUrl(relay.url) + "/team/push";
        headers.Authorization = "Bearer " + relay.token;
      }
      reqPromise = fetch(endpoint, {
        method: "POST",
        headers: headers,
        body: JSON.stringify(bodyObj)
      }).then(function (r) { return r.json(); });
    }

    reqPromise
      .then(function (d) {
        ui.feishuBusy = "";
        if (d.ok) {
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
            store.mutate(function (st) {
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
          ui.teamLastLog = (dryRun ? "发送检查没通过：" : "未能发群：") + (d.error || "请检查设置后重试");
          showToast(dryRun ? "发送检查没通过" : "未能发群，请查看原因", { tone: "danger" });
        }
        render();
      })
      .catch(function () {
        ui.feishuBusy = "";
        ui.teamLastLogTone = "danger";
        ui.teamLastLog = dryRun ? "检查未完成，请检查网络连接后重试" : "未确认是否发出，先查看群聊（不会自动重发）";
        showToast(dryRun ? "检查未完成，请重试" : "未确认是否发出，请先查看群聊", { tone: "danger", persist: true });
        render();
      });
  }

  function buildBase6TablePushPayload(state, m) {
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
    });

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
    if (!ui.feishu.available) {
      showToast("请从电脑桌面打开工作台后再发送个人报告", { tone: "warn" });
      return;
    }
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
    committingField = true;
    try { store.mutate(write); }
    finally { committingField = false; }
  }

  function syncDeskWideSlots() {
    var root = $("view-root");
    if (!root || phoneScreen.matches) return;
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
    var state = store.state;
    var m = S.computeMetrics(state);
    renderSidebar(state, m);
    updateMobileNav();

    var root = $("view-root");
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

    var sameView = root.dataset.page === state.activeView;
    var sameDate = !$("input-eff-date") || $("input-eff-date").defaultValue === m.effDate;
    if (!sameDate || !sameView) {
      ui.showWeekTasks = false;
      ui.folds = Object.create(null);
    }
    var key = sameView && root.contains(document.activeElement) ? focusKey(document.activeElement) : "";
    // A mobile disclosure can temporarily disappear when rotating into the desktop layout.
    var folds = ui.folds;
    if (sameView && sameDate) root.querySelectorAll("details").forEach(function (el) {
      folds[el.dataset.fold || "default"] = el.open;
    });
    var draft = {};
    if (sameView && sameDate) {
      // Short-lived, unsaved entry fields only. No passwords or connection settings.
      root.querySelectorAll("#quick-track, #quick-hours, #quick-note, #mk-topic, #mk-title, #mk-reason")
        .forEach(function (field) { draft[field.id] = field.value; });
    }
    root.dataset.page = state.activeView;
    if (state.activeView === "today") root.innerHTML = renderTodayView(state, m);
    else if (state.activeView === "schedule") root.innerHTML = renderScheduleView(state, m);
    else if (state.activeView === "exams") root.innerHTML = renderExamsView(state, m);
    else if (state.activeView === "v2") root.innerHTML = renderV2View(state, m);
    else if (state.activeView === "roadmap") root.innerHTML = renderRoadmapView(state, m);
    else if (state.activeView === "feishu") root.innerHTML = renderFeishuView(state, m);

    Object.keys(draft).forEach(function (id) { if ($(id)) $(id).value = draft[id]; });
    if (phoneScreen.matches && phonePages[state.activeView]) {
      var page = phonePages[state.activeView];
      root.insertAdjacentHTML("afterbegin", '<p class="phone-guide"><span class="song-seal" aria-hidden="true">' +
        page.seal + '</span>' + esc(state.activeView === "feishu" && !isPhoneClient() ? "同步我的记录，或把进度发到群里。" : page.guide) + '</p>');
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
    if (state.activeView === "feishu") {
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
  }

  /* ---------- Live Timer Tick (independent of current tab!) ---------- */

  function ensureTimerTicker() {
    if (ui.timerInterval) return;
    ui.timerInterval = setInterval(function () {
      var t = store.state.timer;
      if (!t.running) return;
      var cur = getTimerCurrentSeconds(t);
      var formatted = formatHms(cur);
      var readout = $("live-timer-readout");
      if (readout) {
        readout.textContent = formatted;
        var commitBtn = $("btn-timer-commit");
        if (commitBtn) {
          commitBtn.textContent = timerCommitLabel(getTimerElapsedSeconds(t));
        }
      }
      var sideTime = $("sidebar-focus-time");
      if (sideTime) sideTime.textContent = "计时中 " + formatted;
      if (t.mode === "countdown" && cur === 0) {
        ui.deskTimerFinished = true;
        store.mutate(function (st) {
          st.timer.accumulatedSec = st.timer.targetSeconds;
          st.timer.running = false;
          st.timer.startedAt = null;
        });
        showToast("时间到，别忘了记入时长", { target: "timer-feedback", tone: "ok", persist: true });
      }
    }, 500);
  }

  function toggleTimerRunning() {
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
    var prevElapsed = getTimerElapsedSeconds(cur);
    var switchedWithTime = !!(cur.taskId && cur.taskId !== taskId && prevElapsed > 0);
    ui.deskTimerFinished = false;
    store.mutate(function (st) {
      if (st.timer.running) st.timer.accumulatedSec = getTimerElapsedSeconds(st.timer);
      st.timer.taskId = taskObj.id;
      st.timer.taskTitle = dispTitle;
      st.timer.track = taskObj.track;
      st.timer.running = true;
      st.timer.startedAt = Date.now();
    });
    showToast(
      switchedWithTime
        ? ("已切换关联任务（沿用已计 " + formatHms(prevElapsed) + "，分开记时请先保存上一项）")
        : ("计时中：" + dispTitle),
      { target: "timer-feedback", tone: "info" }
    );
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
    var page = store.state.activeView;
    var tab = page === "roadmap" || page === "v2" ? "more" : page;
    nav.dataset.active = tab;
    nav.querySelectorAll("button").forEach(function (button) {
      if (button.dataset.mobile === tab) button.setAttribute("aria-current", "page");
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
      sidebar.querySelector(".nav-item.active").focus({ preventScroll: phoneScreen.matches });
    }
    else if (wasOpen && narrowScreen.matches) {
      var trigger = drawerReturn && drawerReturn.offsetWidth && drawerReturn.closest("button") ? drawerReturn : $("btn-menu");
      trigger.focus({ preventScroll: true });
    }
  }

  function switchView(view) {
    setDrawer(false);
    setDeskMoreTools(false);
    clearDeskNotice();
    $("toast-container").replaceChildren();
    if (view === "exams" && store.state.activeView !== view) ui.phonePanel.exams = "papers";
    if (view === "today" && store.state.activeView !== view) ui.phonePanel.today = store.state.timer.running ? "timer" : "quick";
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
    // Unload flush so last 280ms edit is never lost
    global.addEventListener("pagehide", function () { store.flushOnUnload(); });
    global.addEventListener("beforeunload", function () { store.flushOnUnload(); });

    // Sidebar nav (pure UI mutation — does not bump learning updatedAt!)
    $("nav-list").addEventListener("click", function (e) {
      var btn = e.target.closest(".nav-item");
      if (!btn) return;
      switchView(btn.getAttribute("data-view"));
    });

    $("phone-progress").addEventListener("click", function () { switchView("schedule"); });

    var focusPillEl = $("sidebar-focus-pill");
    if (focusPillEl) {
      focusPillEl.addEventListener("click", function () {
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
        if (!file) return;
        var reader = new FileReader();
        reader.onload = function () {
          var img = new Image();
          img.onload = function () {
            var maxSide = 1920;
            var w = img.width, h = img.height;
            if (w > maxSide || h > maxSide) {
              var scale = maxSide / Math.max(w, h);
              w = Math.round(w * scale);
              h = Math.round(h * scale);
            }
            var c = document.createElement("canvas");
            c.width = w; c.height = h;
            c.getContext("2d").drawImage(img, 0, 0, w, h);
            var dataUrl = c.toDataURL("image/webp", 0.80);
            if (!dataUrl || dataUrl.indexOf("data:image/webp") !== 0) {
              dataUrl = c.toDataURL("image/jpeg", 0.82);
            }
            var cur = loadAppearance();
            cur.customBg = dataUrl;
            cur.customTone = SCROLL_THEMES[cur.theme].tone;
            if (saveAppearance(cur)) {
              applyAppearance(cur, false);
              if (!$("modal-root").hidden) openAppearanceModal();
              showToast("已应用自选图片", { tone: "ok" });
            }
          };
          img.onerror = function () { showToast("读不到图片，请换一张", { tone: "danger", persist: true }); };
          img.src = String(reader.result || "");
        };
        reader.readAsDataURL(file);
      });
    }

    var mobileNavEl = $("mobile-nav");
    if (mobileNavEl) {
      mobileNavEl.addEventListener("click", function (e) {
        var button = e.target.closest("[data-mobile]");
        if (!button || !phoneScreen.matches) return;
        var tab = button.dataset.mobile;
        if (tab === "more") { setDrawer(true); return; }
        if (store.state.activeView !== tab) switchView(tab);
        else global.scrollTo(0, 0);
      });
    }
    phoneScreen.addEventListener("change", function () {
      // Commit a focused edit before rebuilding its view, including an in-progress review.
      var active = document.activeElement;
      if (active && active.matches("[data-daily-field], [data-exam-field], [data-v2-note], #dec-note, #team-member-name")) active.blur();
      // Reuse the controls across the breakpoint without serializing any connection settings.
      var settings = $("view-root").querySelectorAll(".settings-panel input[id], #fs-preview-title, #fs-preview-md");
      applyAppearance(loadAppearance(), false);
      render();
      settings.forEach(function (field) {
        var next = $(field.id);
        if (next && next.type === field.type) next.replaceWith(field);
      });
    });

    // Retry disk sync button inside sidebar status
    $("storage-status").addEventListener("click", function (e) {
      if (e.target && e.target.id === "btn-retry-disk") {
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

    // Export / Import (with preview modal!) / Reset
    $("btn-export").addEventListener("click", function () {
      var json = store.exportJson();
      var filename = "winter2027_workbench_backup_" + S.todayIso() + ".json";
      if (hasAndroidNative() && typeof global.WinterNative.saveExportFile === "function") {
        global.WinterNative.saveExportFile(filename, json);
        return;
      }
      var blob = new Blob([json], { type: "application/json;charset=utf-8" });
      var url = URL.createObjectURL(blob);
      var a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      showToast("已请求下载备份，请检查下载目录", { tone: "ok" });
    });

    $("btn-import").addEventListener("click", function () {
      $("file-import").value = "";
      $("file-import").click();
    });

    $("file-import").addEventListener("change", function (e) {
      var file = e.target.files && e.target.files[0];
      if (!file) return;
      var reader = new FileReader();
      reader.onload = function () {
        try {
          var prev = store.parseImportPreview(String(reader.result || ""));
          var warnHtml = prev.hadForceOpen ? '<div class="banner banner-warn" style="margin-top:8px;padding:8px 10px;">旧备份曾直接开放预研，恢复后按模考结果重算。</div>' : '';
          openModal(
            "用这份备份替换本机进度吗？",
            '<p style="margin:0 0 8px;">恢复会替换当前设备上的进度，不会自动合并。请先导出当前进度；系统会尝试保留一份恢复前副本（空间不足时可能失败）。</p>' +
            '<ul class="phase-bullets">' +
              '<li>计划版本：<strong>' + esc(prev.planVersion) + '</strong></li>' +
              '<li>学习记录：<strong>' + prev.logsCount + ' 条</strong>（计入目标的时长 <strong>' + prev.committedLogged + ' 小时</strong>）</li>' +
              '<li>错题记录：<strong>' + prev.mistakesCount + ' 条</strong> · 独立完成任务：<strong>' + prev.doneTasks + ' 项</strong></li>' +
            '</ul>' + warnHtml,
            [
              { label: "取消", cls: "btn-secondary", defaultFocus: true },
              { label: "用备份替换", cls: "btn-primary", onClick: function () {
                store.applyImportedState(prev.normalizedState).then(function (diskOk) {
                  if (store.syncMode === "disk" && diskOk) {
                    showToast("已恢复并保存到电脑", { tone: "ok" });
                  } else if (store.syncMode === "localStorage" && store.localSaveOk) {
                    showToast(hasAndroidNative() ? "已恢复到此应用" : "已恢复到此浏览器", { tone: "ok" });
                  } else {
                    showToast("已载入，保存失败，请重试或导出备份", { tone: "danger", persist: true });
                  }
                });
              }}
            ]
          );
        } catch (err) {
          var safeErr = (err && err.message && /文件格式|本工具|任务或模考/.test(err.message)) ? err.message : "文件格式不对，请选本工具导出的备份";
          showToast(safeErr, { tone: "danger", persist: true });
        }
      };
      reader.readAsText(file, "utf-8");
    });

    $("btn-reset").addEventListener("click", function () {
      setDeskMoreTools(false);
      openModal(
        "清空这台设备上的进度吗？",
        "<p>将清空本机上的学习记录、任务状态、模考成绩和错题，不会删除飞书原记录。建议先导出备份。</p>",
        [
          { label: "取消", cls: "btn-secondary", defaultFocus: true },
          { label: "清空本机进度", cls: "btn-danger", onClick: function () {
            store.resetAll().then(function (diskOk) {
              if (store.syncMode === "disk" && diskOk) {
                showToast("本机进度已清空并保存到电脑", { tone: "info" });
              } else if (store.syncMode === "localStorage" && store.localSaveOk) {
                showToast("本机进度已清空", { tone: "info" });
              } else {
                showToast("已清空当前页面进度，但保存失败，请重试", { tone: "danger", persist: true });
              }
            });
          }}
        ]
      );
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
              store._pushDiskNow().then(function (saved) {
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

    // Keyboard shortcuts 1-6 + T/N/E/? (paused on inputs, modal open, or IME composition!)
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
      var map = { "1": "today", "2": "schedule", "3": "exams", "4": "v2", "5": "roadmap", "6": "feishu" };
      if (map[e.key]) {
        switchView(map[e.key]);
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
        var qNote = $("quick-note");
        if (qNote) { qNote.scrollIntoView({ block: "center" }); qNote.focus(); }
      } else if (e.key === "e" || e.key === "E") {
        e.preventDefault();
        openFinishDayModal();
      }
    });

    // Main view click delegation
    var root = $("view-root");
    root.addEventListener("click", function (e) {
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
        var applyPresetSwitch = function () {
          ui.deskTimerFinished = false;
          store.mutate(function (st) {
            st.timer.running = false;
            st.timer.startedAt = null;
            st.timer.accumulatedSec = 0;
            st.timer.presetLabel = pLabel;
            st.timer.mode = pMode;
            st.timer.targetSeconds = pSec;
            st.timer.track = pTrack || st.timer.track;
          });
        };
        var curElapsed = getTimerElapsedSeconds(store.state.timer);
        if (curElapsed > 0 && store.state.timer.presetLabel !== pLabel) {
          openModal(
            "切换计时模式会清空本轮计时吗？",
            "<p>当前已计时 <strong>" + esc(formatHms(curElapsed)) + "</strong> 尚未记入。切换到「" + esc(presetDisplay(pLabel)) + "」会清零本轮计时。</p>",
            [
              { label: "取消", cls: "btn-secondary", defaultFocus: true },
              { label: "清空并切换", cls: "btn-primary", onClick: applyPresetSwitch }
            ]
          );
          return;
        }
        applyPresetSwitch();
        return;
      }

      if (e.target.id === "btn-timer-toggle") {
        var willRun = !store.state.timer.running;
        if (willRun) ui.deskTimerFinished = false;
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
        showToast(willRun ? "计时中" : "已暂停", { target: "timer-feedback", tone: "info" });
        return;
      }

      if (e.target.id === "btn-timer-reset") {
        ui.deskTimerFinished = false;
        store.mutate(function (st) {
          st.timer.running = false;
          st.timer.startedAt = null;
          st.timer.accumulatedSec = 0;
          st.timer.taskId = "";
          st.timer.taskTitle = "";
        });
        showToast("已清空计时（未形成记录）", { target: "timer-feedback", tone: "info" });
        return;
      }

      // Accurate timer commit: validate & commit FIRST, only reset timer on success!
      if (e.target.id === "btn-timer-commit") {
        var elapsed = getTimerElapsedSeconds(store.state.timer);
        if (elapsed < 60) {
          var leftSec = Math.max(1, 60 - elapsed);
          showToast("还差 " + leftSec + " 秒满 1 分钟（也可改用手动记录）", { target: "timer-feedback", tone: "warn" });
          return;
        }
        var hrs = Math.max(0.02, Math.round((elapsed / 3600) * 100) / 100);
        var trk = store.state.timer.track;
        var lbl = presetDisplay(store.state.timer.presetLabel);
        var tTitle = store.state.timer.taskTitle || "";
        var noteStr = tTitle
          ? ("计时 · " + tTitle + "（" + Math.round(elapsed / 60) + " 分钟）")
          : ("计时 · " + lbl + "（" + Math.round(elapsed / 60) + " 分钟）");
        if (addTimeLog(trk, hrs, noteStr, null, "timer-feedback")) {
          ui.deskTimerFinished = false;
          store.mutate(function (st) {
            st.timer.running = false;
            st.timer.startedAt = null;
            st.timer.accumulatedSec = 0;
            st.timer.taskId = "";
            st.timer.taskTitle = "";
          });
        }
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

      if (e.target.id === "btn-close-fs-settings") {
        ui.fsSettingsOpen = false;
        render();
        if ($("btn-toggle-fs-settings")) $("btn-toggle-fs-settings").focus({ preventScroll: true });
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

      if (e.target.id === "btn-cfg-save-cloud") {
        var existingRelay = loadCloudRelay();
        var cUrl = ($("cfg-cloud-url") && $("cfg-cloud-url").value || "").trim();
        var cTokInput = ($("cfg-cloud-token") && $("cfg-cloud-token").value || "").trim();
        var cTok = cTokInput || existingRelay.token;
        var cMem = ($("cfg-cloud-member") && $("cfg-cloud-member").value || "").trim();
        if (!isValidCloudUrl(cUrl)) {
          ui.fsSettingsLogTone = "danger";
          ui.fsSettingsLog = "请填写有效的服务地址（例如 https://xxx.workers.dev）";
          render();
          if ($("cfg-cloud-url")) $("cfg-cloud-url").focus();
          return;
        }
        if (!cTok) {
          ui.fsSettingsLogTone = "danger";
          ui.fsSettingsLog = "请填写访问口令";
          render();
          if ($("cfg-cloud-token")) $("cfg-cloud-token").focus();
          return;
        }
        saveCloudRelay(cUrl, cTok);
        if (cMem) store.mutate(function (st) { st.teamProfile.memberName = cMem; });
        ui.fsSettingsLogTone = "ok";
        ui.fsSettingsLog = "已保存到本浏览器（不随学习备份导出），现在可以点“测试连接”。";
        showToast("已保存到本浏览器", { tone: "ok" });
        render();
        return;
      }

      if (e.target.id === "btn-cfg-test-cloud") {
        var rNow = loadCloudRelay();
        var tUrl = normalizeCloudUrl(($("cfg-cloud-url") && $("cfg-cloud-url").value) || rNow.url);
        var tTok = (($("cfg-cloud-token") && $("cfg-cloud-token").value) || rNow.token || "").trim();
        if (!isValidCloudUrl(tUrl)) {
          ui.fsSettingsLogTone = "warn";
          ui.fsSettingsLog = "请填写有效的服务地址后再测试。";
          render();
          return;
        }
        if (!tTok) {
          ui.fsSettingsLogTone = "warn";
          ui.fsSettingsLog = "请填写访问口令后再测试。";
          render();
          return;
        }
        ui.feishuBusy = "cloud_test";
        render();
        fetch(tUrl + "/health", { headers: { "Authorization": "Bearer " + tTok } })
          .then(function (r) { return r.json(); })
          .then(function (d) {
            ui.feishuBusy = "";
            if (d.ok) {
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
            ui.feishuBusy = "";
            ui.fsSettingsLogTone = "danger";
            ui.fsSettingsLog = "无法连接，请检查地址和网络";
            render();
          });
        return;
      }

      if (e.target.id === "btn-cfg-clear-cloud") {
        clearCloudRelay();
        ui.fsSettingsLogTone = "info";
        ui.fsSettingsLog = "中转设置已移除（仅影响当前浏览器）";
        showToast("中转设置已移除", { tone: "info" });
        render();
        return;
      }

      var cfgTab = e.target.closest("[data-fs-cfg-tab]");
      if (cfgTab) {
        ui.fsSettingsTab = cfgTab.getAttribute("data-fs-cfg-tab");
        render();
        return;
      }

      if (e.target.id === "btn-cfg-save-team-wh") {
        submitFeishuSettings({
          action: "save_team_webhook",
          memberName: ($("cfg-team-member") && $("cfg-team-member").value) || "",
          groupName: ($("cfg-team-group") && $("cfg-team-group").value) || "",
          webhookUrl: ($("cfg-team-wh-url") && $("cfg-team-wh-url").value) || "",
          webhookSecret: ($("cfg-team-wh-sec") && $("cfg-team-wh-sec").value) || "",
          clearSecret: !!($("cfg-team-clear-sec") && $("cfg-team-clear-sec").checked)
        });
        return;
      }

      if (e.target.id === "btn-cfg-clear-team-wh") {
        submitFeishuSettings({ action: "clear_team_webhook" });
        return;
      }

      if (e.target.id === "btn-cfg-save-team-tbl") {
        submitFeishuSettings({
          action: "save_team_table",
          baseUrlOrToken: ($("cfg-team-base") && $("cfg-team-base").value) || "",
          tableId: ($("cfg-team-tid") && $("cfg-team-tid").value) || ""
        });
        return;
      }

      if (e.target.id === "btn-cfg-clear-team-tbl") {
        submitFeishuSettings({ action: "save_team_table", clear: true });
        return;
      }

      if (e.target.id === "btn-cfg-save-pers-base") {
        submitFeishuSettings({
          action: "save_personal_base",
          baseUrlOrToken: ($("cfg-pers-base") && $("cfg-pers-base").value) || "",
          appUrlOrToken: ($("cfg-pers-app") && $("cfg-pers-app").value) || ""
        });
        return;
      }

      if (e.target.id === "btn-cfg-save-pers-wh") {
        submitFeishuSettings({
          action: "save_personal_webhook",
          webhookUrl: ($("cfg-pers-wh-url") && $("cfg-pers-wh-url").value) || "",
          webhookSecret: ($("cfg-pers-wh-sec") && $("cfg-pers-wh-sec").value) || ""
        });
        return;
      }

      if (e.target.id === "btn-cfg-clear-pers-wh") {
        submitFeishuSettings({ action: "save_personal_webhook", clearUrl: true });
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
        ui.feishuBusy = "verify";
        render();
        fetch("./api/feishu/verify", { method: "POST" })
          .then(function (r) { return r.json(); })
          .then(function (d) {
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
            ui.feishuBusy = "";
            ui.feishuLastLogTone = "danger";
            ui.feishuLastLog = "没能完成检查，请重试";
            render();
          });
        return;
      }

      if (e.target.id === "btn-fs-base-pull") {
        ui.feishuBusy = "base_pull";
        render();
        fetch("./api/feishu/base/pull", { method: "POST" })
          .then(function (r) { return r.json(); })
          .then(function (d) {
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
            ui.feishuBusy = "";
            ui.feishuLastLogTone = "danger";
            ui.feishuLastLog = "未能从飞书更新（连接失败，本机记录未变），请重试";
            render();
          });
        return;
      }

      if (e.target.id === "btn-fs-base-push") {
        ui.feishuBusy = "base_push";
        render();
        var curM = S.computeMetrics(store.state);
        var syncBody = buildBase6TablePushPayload(store.state, curM);
        fetch("./api/feishu/base/push", {
          method: "POST",
          headers: { "Content-Type": "application/json; charset=utf-8" },
          body: JSON.stringify(syncBody)
        })
          .then(function (r) { return r.json(); })
          .then(function (d) {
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

      if (el.id === "input-eff-date") {
        store.uiMutate(function (st) { st.selectedDate = el.value; });
        return;
      }
      if (el.id === "timer-track") { store.mutate(function (st) { st.timer.track = el.value; }); return; }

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
        store.mutate(function (st) { st.exams[exId].completed = !!el.checked; });
        return;
      }

      if (el.hasAttribute("data-exam-field")) {
        var parts = el.getAttribute("data-exam-field").split(":");
        var eid = parts[0], field = parts[1];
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
        store.mutate(function (st) { st.exams[fp[0]][fp[1]] = !!el.checked; });
        return;
      }

      if (el.hasAttribute("data-exam-sg")) {
        var sp = el.getAttribute("data-exam-sg").split(":");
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
        var nextName = (el.value || "").trim().slice(0, 32);
        store.state.teamProfile.memberName = nextName;
        store._saveLocal();
        store._scheduleDiskSync();
        if (ui.feishu.available) {
          fetch("./api/feishu/config", {
            method: "POST",
            headers: { "Content-Type": "application/json; charset=utf-8" },
            body: JSON.stringify({ memberName: nextName })
          }).then(function (r) { return r.json(); }).then(function (d) {
            if (d.ok && d.config) { ui.feishu.config = d.config; }
          }).catch(function () {});
        }
        return;
      }
      if (el.id === "team-main-track") { ui.teamDraftMainTrack = el.value; ui.teamUserEdited.mainTrack = true; return; }
      if (el.id === "team-summary") { ui.teamDraftSummary = el.value; ui.teamUserEdited.summary = true; return; }
      if (el.id === "team-blocker") { ui.teamDraftBlocker = el.value; ui.teamUserEdited.blocker = true; return; }
      if (el.id === "team-channel") {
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

  /* ---------- Boot ---------- */

  document.addEventListener("DOMContentLoaded", function () {
    var selfCheck = S.runSelfCheck();
    if (!selfCheck.ok) {
      console.error("[Workbench SelfCheck FAILED]", selfCheck.errors);
    }
    global.__WORKBENCH__ = { store: store, selfCheck: selfCheck };

    // Support direct ?view=feishu deep link (used by desktop tray menu)
    try {
      var vm = (global.location && global.location.search || "").match(/[?&]view=(today|schedule|exams|v2|roadmap|feishu)/);
      if (vm && vm[1]) { store.state.activeView = vm[1]; }
    } catch (e) {}

    store.subscribe(render);
    store.subscribeStatus(renderStorageStatus);
    bindGlobalEvents();
    if (typeof ResizeObserver === "function" && $("view-root")) {
      var lastWide = $("view-root").clientWidth >= 880;
      new ResizeObserver(function () {
        var nowWide = $("view-root") && $("view-root").clientWidth >= 880;
        if (nowWide !== lastWide) {
          lastWide = nowWide;
          syncDeskWideSlots();
        }
      }).observe($("view-root"));
    }
    ensureTimerTicker();
    render();
    // Static PWA and Android assets have no desktop PowerShell endpoints.
    if (isPhoneClient() || hasAndroidNative()) {
      renderStorageStatus();
      refreshFeishuStatus();
    } else {
      store.initDiskSync().then(function () {
        loadTopics();
        refreshFeishuStatus();
      });
    }
  });
})(window);
