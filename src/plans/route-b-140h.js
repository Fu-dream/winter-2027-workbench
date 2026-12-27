/* Built-in Plan Template: 2027 Winter 50-Day Route B Revised (140h + 24h Buffer)
 * Open-source sanitized template: ZERO personal Feishu record IDs, tokens, or local paths.
 * To customize for your own schedule, copy src/plans/custom.example.js -> src/plans/custom.js
 * and include it in index.html before ./src/data.js.
 */
(function (global) {
  "use strict";

  global.WORKBENCH_PLANS = global.WORKBENCH_PLANS || {};
  global.WORKBENCH_PLANS["route-b-140h"] = {
    meta: {
      templateId: "route-b-140h",
      title: "2027 寒假 50 天与年度竞赛执行工作台",
      version: "路线 B 修订版（140h）",
      revisedDate: "2026-12-26",
      planSource: "路线 B 修订版模板（140h 承诺 + 24h 机动）",
      winterStart: "2027-01-10",
      winterEnd: "2027-02-28",
      cnyStart: "2027-02-05",
      cnyEnd: "2027-02-13",
      w7RestDay: "2027-02-24",
      returnStart: "2027-02-27",
      schoolStart: "2027-03-01",
      lanqiaoExamDate: "2027-04-11",
      lanqiaoFinalsDate: "2027-06-12",
      summerBreakStart: "2027-07-10",
      totalCommittedHours: 140,
      bufferHours: 24,
      activeWorkDays: 33,
      dailyRangeLabel: "4.2–4.8 h/日"
    },

    tracks: [
      { id: "lanqiao", name: "蓝桥杯 EDA", short: "蓝桥", baseHours: 70, fuseBonusHours: 6, color: "#68b0b8", desc: "第18届 V4 · 客观15%+设计85% · 4/11 省赛" },
      { id: "stm32",   name: "STM32 复健", short: "STM32", baseHours: 50, fuseBonusHours: 0, color: "#7ba372", desc: "50h 降载路线 · 独立手敲 + 改参验真" },
      { id: "chengtu", name: "成图电子",   short: "成图", baseHours: 14, fuseBonusHours: 0, color: "#9c94b0", desc: "180min 四层板闭卷 · 关注 3 月底校选" },
      { id: "v2",      name: "V2.0 预研",  short: "V2.0", baseHours: 6,  fuseBonusHours: -6, color: "#d4ad63", desc: "229 必装件 · 寒假硬上限 ≤6h · 3月全月禁投板" },
      { id: "buffer",  name: "机动缓冲",   short: "机动", baseHours: 24, fuseBonusHours: 0, color: "#859691", desc: "专兜环境报错、封装返工、家务与波动（单列，不计入140h）", isBuffer: true }
    ],

    capabilityStates: [
      { id: "todo",        label: "未开始",     short: "未开始", countsDone: false },
      { id: "tool_only",   label: "工具代办",   short: "工具代办", countsDone: false },
      { id: "prompted",    label: "提示后完成", short: "提示完成", countsDone: false },
      { id: "independent", label: "独立完成",   short: "独立完成", countsDone: true }
    ],

    d1Gates: [
      { id: "d1_board",   title: "核清开发板型号与下载器", desc: "确认手头 STM32 现板芯片型号、SWD 下载器可用性及万用表状态。" },
      { id: "d1_uart",    title: "核清虚拟串口 / USB-TTL 与模拟输入源", desc: "确认下载器是否带 VCP 或另备 USB-TTL；确认电位器/分压模拟输入源。" },
      { id: "d1_enc",     title: "确认编码器验证方案与逻辑分析仪", desc: "无物理编码器则准备好双 GPIO 模拟正交方波接线；建议备好 24MHz 8 通道逻辑分析仪。" },
      { id: "d1_offline", title: "下齐第 18 届官方资源包并断网实测立创 V4", desc: "拔网线实测嘉立创 EDA 专业版 V4（以官方指定离线版为准）新建工程 → 建库绑定 → 导出提交包全流程。" },
      { id: "d1_c_warm",  title: "安排 W1 前 2–3h 嵌入式 C 语法热身", desc: "集中过一遍位运算、stdint.h 定宽整型、结构体指针与 16 位有符号/无符号溢出回绕。" }
    ],

    stm32IronLaw: [
      { step: "①", title: "先自己动手", desc: "CubeMX 引脚配置与主控逻辑先自己手敲，严禁让 AI 直接生成整份工程复制粘贴。" },
      { step: "②", title: "卡 20 min 再问思路", desc: "只问报错定位方向或数据手册查哪一页，关键 HAL 回调与定时器参数自己亲手敲完。" },
      { step: "③", title: "改参验真才打钩", desc: "改 PWM 频率/占空比/目标值/PI 参数，看万用表/逻辑分析仪/串口真实变化并能口述原理，才标「独立完成」。" }
    ],

    weeks: [
      {
        id: "w1",
        code: "W1 · 封环境",
        dateLabel: "1/10–1/16",
        startDate: "2027-01-10",
        endDate: "2027-01-16",
        restNote: "休 1 天",
        plannedHours: 25,
        trackPlan: { lanqiao: 14, chengtu: 0, stm32: 11, v2: 0 },
        milestone: null,
        summary: {
          eda: "D1 封口：核 V4 客户端断网建工程与数据包导出；按手册建 10 个高频封装；做第 1 套真题（拆题学建库交卷）；补客观基础。",
          stm32: "D1 核清板子/串口/模块；2–3h 补 C 语法（位运算/stdint/指针/溢出）；CubeMX 零起建工程、GPIO、按键、定时中断、串口打印。"
        },
        tasks: [
          { id: "w1_t1", track: "lanqiao", isGate: true,  title: "断网跑通立创 V4 建库 → 原理图 → PCB → 导出全流程" },
          { id: "w1_t2", track: "lanqiao", isGate: false, title: "关商城云库，按数据手册手建 10 个高频器件符号与封装" },
          { id: "w1_t3", track: "lanqiao", isGate: false, title: "第 1 套蓝桥真题拆题学习（重点吃透建库与交卷结构）" },
          { id: "w1_t4", track: "stm32",   isGate: false, title: "完成 2–3h 嵌入式 C 语法热身（位运算 / stdint / 指针 / 溢出）" },
          { id: "w1_t5", track: "stm32",   isGate: true,  title: "空白工程独立实现：按键切模式 + 1ms 定时中断 + 串口输出", requiresIronLaw: true }
        ]
      },
      {
        id: "w2",
        code: "W2 · 跑通",
        dateLabel: "1/17–1/23",
        startDate: "2027-01-17",
        endDate: "2027-01-23",
        restNote: "休 1 天",
        plannedHours: 25,
        trackPlan: { lanqiao: 14, chengtu: 0, stm32: 11, v2: 0 },
        milestone: { date: "2027-01-23", label: "1/23 验收", desc: "独立基础 EDA 工程 + 串口控 PWM 实测通过" },
        summary: {
          eda: "完成第 2 套真题（允许查资料、记录各步耗时）+ 客观题高频扫盲（数制/ADC/KCL/开关管/运放/仪表），每套必过交卷 6 项表。",
          stm32: "定时器 PWM 输出（调频/调占空比）+ 串口中断收发，实现上位机指令控制占空比并用万用表/逻辑分析仪实测波形。"
        },
        tasks: [
          { id: "w2_t1", track: "lanqiao", isGate: true,  title: "独立完成第 2 套蓝桥基础 EDA 工程并过交卷 6 项硬核查表" },
          { id: "w2_t2", track: "lanqiao", isGate: false, title: "客观题高频扫盲：数制编码 / ADC / KCL-KVL / 开关管 / 运放 / 仪表" },
          { id: "w2_t3", track: "stm32",   isGate: false, title: "定时器 PWM 输出并实测改变 ARR/PSC/CCR 的真实频率与占空比", requiresIronLaw: true },
          { id: "w2_t4", track: "stm32",   isGate: true,  title: "串口中断收发指令控 PWM 占空比，万用表/逻辑分析仪验真", requiresIronLaw: true }
        ]
      },
      {
        id: "w3",
        code: "W3 · 专攻",
        dateLabel: "1/24–1/30",
        startDate: "2027-01-24",
        endDate: "2027-01-30",
        restNote: "休 1 天",
        plannedHours: 26,
        trackPlan: { lanqiao: 14, chengtu: 2, stm32: 10, v2: 0 },
        milestone: null,
        summary: {
          eda: "第 3 套真题计时完成 + 第 4 套攻薄弱与国赛难度模块；客观题补齐可行性检查/滤波器/器件容差；成图 2h：四层叠层与平面规则。",
          stm32: "整周专攻编码器模式（10h）：正反转判向、16 位计数回绕防溢出、低速测速误差（无物理编码器用双 GPIO 模拟正交方波喂入验证）。"
        },
        tasks: [
          { id: "w3_t1", track: "lanqiao", isGate: false, title: "第 3 套蓝桥真题计时完成 + 第 4 套攻薄弱项与国赛难度模块" },
          { id: "w3_t2", track: "lanqiao", isGate: true,  title: "4 套真题 + 官方大纲 6 大核心客观考点首轮闭环" },
          { id: "w3_t3", track: "chengtu", isGate: false, title: "成图 2h：四层板叠层结构、参考平面与布线规则起步" },
          { id: "w3_t4", track: "stm32",   isGate: true,  title: "编码器模式正反转判向与 16 位计数回绕实测无跳变（可双 GPIO 模拟）", requiresIronLaw: true }
        ]
      },
      {
        id: "w4",
        code: "W4 · 首考",
        dateLabel: "1/31–2/4",
        startDate: "2027-01-31",
        endDate: "2027-02-04",
        restNote: "节前 5 天",
        plannedHours: 17,
        trackPlan: { lanqiao: 8, chengtu: 4, stm32: 5, v2: 0 },
        milestone: { date: "2027-01-31", label: "1/31 模考1（熔断判定）", desc: "陌生题连续 5h 断网模考：决定 W6 是否放行 V2.0 6h" },
        summary: {
          eda: "1/31 蓝桥模考 1（陌生题 5h 断网）→ 2/1 逐项复盘（3h）；成图 4h：四层平面 + QFN/复杂封装出线训练。",
          stm32: "ADC 单通道起步（5h）：采样配置、码值换算电压解释、整理当前工程已用驱动并做独立复现测试。"
        },
        tasks: [
          { id: "w4_t1", track: "lanqiao", isGate: true,  title: "1/31 蓝桥模考 1（5h 断网）：270+30min 交卷复验（次日复盘 3h）" },
          { id: "w4_t2", track: "chengtu", isGate: false, title: "成图 4h：四层平面处理 + QFN/复杂封装绘制与扇出出线" },
          { id: "w4_t3", track: "stm32",   isGate: true,  title: "ADC 单通道采样配置、码值手工换算电压验真 + 已用驱动复现", requiresIronLaw: true }
        ]
      },
      {
        id: "cny",
        code: "春节休整",
        dateLabel: "2/5–2/13",
        startDate: "2027-02-05",
        endDate: "2027-02-13",
        restNote: "共 9 天 · 0h 强制",
        plannedHours: 0,
        isHoliday: true,
        trackPlan: { lanqiao: 0, chengtu: 0, stm32: 0, v2: 0 },
        milestone: null,
        summary: {
          eda: "除夕–初五彻底纯放假！初六–初八可完全自愿翻 15min 客观题错题本，绝不设硬指标。",
          stm32: "除夕–初五不碰代码；初六–初八自愿重烧一次现成工程防手生，不计入 140h。"
        },
        tasks: [
          { id: "cny_t1", track: "buffer", isGate: false, isHolidayTask: true, title: "除夕 2/5 至初五 2/10 彻底休息回血，无内耗焦虑（零强制）" }
        ]
      },
      {
        id: "w6",
        code: "W6 · 进阶",
        dateLabel: "2/14–2/20",
        startDate: "2027-02-14",
        endDate: "2027-02-20",
        restNote: "休 1 天",
        plannedHours: 26,
        trackPlan: { lanqiao: 9, chengtu: 4, stm32: 7, v2: 6 },
        milestone: null,
        summary: {
          eda: "蓝桥 9h：针对模考 1 失分项专项补强 + 刷客观错题；成图 4h：总线、模块复用、电源线宽与时钟处理。",
          stm32: "STM32 7h：ADC DMA + 位置式 PI 闭环（一阶仿真对象，解释超调/振荡/积分饱和）；【熔断】仅 1/31 模考 1 放行后执行 V2.0 6h 预研。"
        },
        tasks: [
          { id: "w6_t1", track: "lanqiao", isGate: false, title: "蓝桥 9h：针对模考 1 失分项逐点补强 + 滚刷客观错题本" },
          { id: "w6_t2", track: "chengtu", isGate: false, title: "成图 4h：总线、模块复用、电源线宽计算与时钟布线处理" },
          { id: "w6_t3", track: "stm32",   isGate: true,  title: "ADC DMA + 一阶仿真对象位置式 PI 闭环调稳，讲清超调/振荡/积分饱和", requiresIronLaw: true },
          { id: "w6_t4", track: "v2",      isGate: true,  title: "【受熔断控制】完成 V2.0 6h 工程预研闭环（不产整板 Gerber）", fuseControlled: true }
        ]
      },
      {
        id: "w7",
        code: "W7 · 终验",
        dateLabel: "2/21–2/26",
        startDate: "2027-02-21",
        endDate: "2027-02-26",
        restNote: "休 1 天（2/24 休）",
        plannedHours: 21,
        trackPlan: { lanqiao: 11, chengtu: 4, stm32: 6, v2: 0 },
        milestone: { date: "2027-02-25", label: "2/21 成图 · 2/25 蓝桥2", desc: "双赛全真模拟交卷零硬伤 + STM32 闭环工程交付" },
        summary: {
          eda: "2/21 成图 180min 模拟(3h) → 2/22 复盘(1h) + 蓝桥薄弱补强(3h)；2/24 休；2/25 蓝桥模考 2（陌生题 5h 断网）→ 2/26 复盘封账(3h)。",
          stm32: "2/22–2/23 STM32 收尾（6h）：串口设目标值 + PI 闭环 + 波形记录整合为 1 个可解释修改的完整工程（有余力与屏幕再挂 OLED）。"
        },
        tasks: [
          { id: "w7_t1", track: "chengtu", isGate: true,  title: "2/21 成图 180min 四层板闭卷模拟（3h）+ 2/22 复盘（1h）" },
          { id: "w7_t2", track: "stm32",   isGate: true,  title: "2/22–2/23 整合串口设目标 + PI 闭环 + 波形记录完整工程", requiresIronLaw: true },
          { id: "w7_t3", track: "lanqiao", isGate: true,  title: "2/25 蓝桥模考 2（陌生题 5h 断网）+ 2/26 复盘封账，交卷零硬伤" }
        ]
      },
      {
        id: "ret",
        code: "返校准备",
        dateLabel: "2/27–2/28",
        startDate: "2027-02-27",
        endDate: "2027-02-28",
        restNote: "0h · 3/1 上课",
        plannedHours: 0,
        isReturn: true,
        trackPlan: { lanqiao: 0, chengtu: 0, stm32: 0, v2: 0 },
        milestone: null,
        summary: {
          eda: "按校历返校、整理宿舍、备齐 3/1 开学资料（不排新学习任务，24h 机动缓冲亦在此前清零）。",
          stm32: "打包寒假代码仓库、错题本与 3/1–3/7 返校核查清单，轻松返校。"
        },
        tasks: [
          { id: "ret_t1", track: "buffer", isGate: true, isReturnTask: true, title: "完成寒假数据导出备份与返校整理，3/1 轻松开学" }
        ]
      }
    ],

    exams: [
      { id: "ex_lq1", type: "lanqiao", kind: "真题训练", name: "蓝桥真题 1（拆题学建库交卷）", targetDate: "2027-01-15", timeLimitMin: 300, isMock: false, isFuseGate: false },
      { id: "ex_lq2", type: "lanqiao", kind: "真题训练", name: "蓝桥真题 2（查资料记耗时）",   targetDate: "2027-01-22", timeLimitMin: 300, isMock: false, isFuseGate: false },
      { id: "ex_lq3", type: "lanqiao", kind: "计时真题", name: "蓝桥真题 3（全流程计时）",     targetDate: "2027-01-27", timeLimitMin: 300, isMock: false, isFuseGate: false },
      { id: "ex_lq4", type: "lanqiao", kind: "专项真题", name: "蓝桥真题 4（薄弱+国赛模块）", targetDate: "2027-01-30", timeLimitMin: 300, isMock: false, isFuseGate: false },
      { id: "ex_m1",  type: "lanqiao", kind: "全真模考", name: "1/31 蓝桥模考 1（熔断判定）",  targetDate: "2027-01-31", timeLimitMin: 300, isMock: true,  isFuseGate: true  },
      { id: "ex_ct1", type: "chengtu", kind: "闭卷模拟", name: "2/21 成图 180min 四层板模拟",  targetDate: "2027-02-21", timeLimitMin: 180, isMock: true,  isFuseGate: false },
      { id: "ex_m2",  type: "lanqiao", kind: "全真模考", name: "2/25 蓝桥模考 2（陌生题终验）", targetDate: "2027-02-25", timeLimitMin: 300, isMock: true,  isFuseGate: false }
    ],

    submitGuardSteps: [
      { id: "sg1", title: "1. 设计规则重设", desc: "每题必按本题题面重设线宽、间距、过孔参数，禁沿用旧默认规则。" },
      { id: "sg2", title: "2. 符号封装对应", desc: "原理图引脚号、PCB 焊盘号、1 脚方向与机械尺寸 100% 绑定无误。" },
      { id: "sg3", title: "3. 原理图与板框", desc: "核查跨页网络与隐藏电源脚；严禁擅自改动题面指定的板框尺寸与定位孔。" },
      { id: "sg4", title: "4. 装配与布线",   desc: "接插件朝向无实际机械干涉，无遗漏网络/残余飞线，DRC 错误清零。" },
      { id: "sg5", title: "5. 特殊要求逐条核", desc: "逐条勾选确认电源线宽、差分对、铺铜、挖空与禁布区域要求。" },
      { id: "sg6", title: "6. 交付副本重打开", desc: "核对文件名、数量、格式与目录，从最终交付副本重新打开工程复查！" }
    ],

    rubricTopics: [
      {
        id: "rb1", num: "1", priority: "P0", title: "数制 / ADC / 测量仪表",
        points: "二/十六进制、补码、位运算；ADC/DAC 分辨率、参考电压与码值换算；万用表与示波器基本读数测法。",
        correction: null
      },
      {
        id: "rb2", num: "2", priority: "P0", title: "电路基础与局部补全",
        points: "KCL/KVL、串并联、分压与功率；RC 截止频率与高/低通；看懂缺失原理图判断正确连接方式；器件极限参数与容差。",
        correction: null
      },
      {
        id: "rb3", num: "3", priority: "P0", title: "开关管与二极管选型",
        points: "NPN/PNP 与 NMOS/PMOS 开关导通截止判别；硅管 ~0.7V / 肖特基 ~0.3V；LED 限流与 TVS/稳压管基础。",
        correction: "纠偏：1N4148 仅属小信号开关二极管（适于 ~30mA 蜂鸣器），大感性负载续流必须按电流、反压与脉冲能力另选。"
      },
      {
        id: "rb4", num: "4", priority: "P0", title: "运放经典与电源基础",
        points: "电压跟随器、同相放大、反相放大、电压比较器；LDO（AMS1117）压差发热 vs Buck（TPS54302）电感续流与功率热环。",
        correction: "纠偏：运放「虚短」仅在线性负反馈条件下成立，电压比较器（开环/正反馈）严禁直接套用虚短！"
      },
      {
        id: "rb5", num: "5", priority: "P0", title: "数字逻辑与封装常识",
        points: "与/或/非/异或门真值表、D 触发器锁存、RC 复位、开漏(OD)+外部上拉(I2C)；1mm≈39.37mil、0402–1206、阻值 103/4701。",
        correction: null
      },
      {
        id: "rb6", num: "6", priority: "P0", title: "高速规范与工程可行性",
        points: "阻焊/助焊/丝印/禁布层；3W 原则、晶振包地、参考平面与回流路径；大纲专项：封装绑定、装配间隙、特殊布局布线。",
        correction: null
      }
    ],

    v2Tasks: [
      {
        id: "v2_1",
        hours: 1.0,
        title: "闭合规格矛盾（J_STOP 拔销 vs 旧急停/钥匙表述）",
        detail: "对照主控板硬件规格书，统一拔插安全销表述，厘清「逻辑撤扭矩滑行 ≠ 动力母线物理切断」。"
      },
      {
        id: "v2_2",
        hours: 1.5,
        title: "CubeMX 实跑 100 脚资源分配核验",
        detail: "按规格书 100 脚表在 CubeMX 中完整点通所有外设/DMA/定时器/时钟树，实测零引脚冲突与零外设撞车。"
      },
      {
        id: "v2_3",
        hours: 2.0,
        title: "脱 AI 独立手画并讲透 1 个 Buck 模块",
        detail: "任选 TPS54302 或 TLV62569，独立绘制原理图与局部布局，脱离 AI 用大白话讲清：反馈分压计算、输入/输出电容摆放、SW 功率热环面积与测试点。"
      },
      {
        id: "v2_4",
        hours: 1.0,
        title: "核对高风险封装（Type-C / MTS-202 / XH / GH）",
        detail: "逐一核对 C165948 4 壳脚、C545197 6 孔槽孔尺寸、XH2.54 真 2.50mm 脚距（尤其 10P）及 GH1.25 卧贴侧插方向空间。"
      },
      {
        id: "v2_5",
        hours: 0.5,
        title: "整理 3/1–3/7 车队返校核查清单",
        detail: "写清返校首周待测项：真车架尺寸、外置驱动睡眠态 nFAULT、车队第 22 届实际组别与平台确认（寒假不产整板 Gerber、不买尾货）。"
      }
    ],

    annualPhases: [
      {
        id: "ph1", period: "1/10–2/26", tag: "寒假 140h", tone: "blue",
        title: "寒假 50 天打底与双赛模考",
        bullets: ["蓝桥 70h + STM32 50h + 成图 14h + V2.0 预研 6h（+24h 机动）", "2/5–2/13 春节 0h 强制休整，2/27–2/28 返校准备", "交付 3 份硬成果：模考达标流程 + STM32 闭环工程 + V2.0 预研包"]
      },
      {
        id: "ph2", period: "3/1–4/11", tag: "3 月全期隔离保护（6 周）", tone: "red",
        title: "全月禁 V2.0 投板焊调 · 保蓝桥与校选",
        bullets: ["3/1–4/11 全期严禁启动 V2.0 投板与焊调、不提前结尾货", "3/1–3/7 仅测车架、核驱动、查车队 22 届平台与成图校选日期", "3 月底完成暑期重线（智能车 vs 电赛）初步选择"]
      },
      {
        id: "ph3", period: "4/11 省赛", tag: "上半年第一硬仗", tone: "blue",
        title: "第 18 届蓝桥杯 EDA 省赛（已报名）",
        bullets: ["09:00–14:00 连续 5h · 嘉立创 EDA Pro V4 · 省一原则 10% 晋级", "4/12 之后结合成绩、成图校选与课业负担重评 V2.0 投板", "4 月底正式锁定暑期唯一重型团队竞赛主线"]
      },
      {
        id: "ph4", period: "5 下旬 / 6/12", tag: "成图省赛 & 蓝桥国赛", tone: "blue",
        title: "成图电子省赛 · 蓝桥国赛 · 保期末 GPA",
        bullets: ["成图电子类 180min 四层板闭卷实战冲晋级", "计划 6/12 蓝桥杯全国总决赛（晋级后冲击国奖）", "6 月期末集中复习严格暂停非必要竞赛，守住均学分绩"]
      },
      {
        id: "ph5", period: "7/10 暑假起", tag: "单一暑期重线", tone: "amber",
        title: "智能车 或 全国电赛（奇数年国赛大年）",
        bullets: ["二选一作为唯一重型团队主线，防三赛（电赛/智能车/成图国赛）撞车烧干", "成图国赛若晋级则错峰安排 2–3 天参赛", "满足全部硬件前置条件后，暑假集中完成整板落地"]
      },
      {
        id: "ph6", period: "9–12 月", tag: "大二上默认观摩", tone: "neutral",
        title: "AIC 全球校园 AI 算法精英大赛观摩入门",
        bullets: ["大一寒假与春季不碰视觉/ROS/大模型，避免摊大饼", "下半年观摩了解 AIC 无人驾驶赛制与技术栈", "年底做 1 个小型视觉入门项目，为大二/大三升级铺路"]
      }
    ],

    gpaLevels: [
      { id: "normal",   label: "课程全跟上，作业正常完成",   cap: "10–12 h / 周", maxHours: 12, tone: "ok",     action: "正常推进既定竞赛主线，每周仍须保留至少半天纯自由时间。" },
      { id: "lag1",     label: "1 门核心专业课明显掉队",     cap: "降为 6–8 h / 周", maxHours: 8,  tone: "warn",   action: "暂停低优先级硬件折腾，优先补齐掉队课程作业与习题。" },
      { id: "lag2",     label: "连续两周欠作业 / 测验下滑",   cap: "压至 3–4 h / 周", maxHours: 4,  tone: "danger", action: "仅保留最低限度手感维持（如每周刷 1 套客观错题），全力抢救 GPA。" },
      { id: "finals",   label: "期末集中复习阶段",           cap: "暂停非必要竞赛",  maxHours: 0,  tone: "danger", action: "除不可改期的国赛/省赛正赛日外，全面暂停竞赛备赛，保零挂科与学业排名。" }
    ],

    marchWeek1Checklist: [
      { id: "mw1", text: "测量车队真实车架尺寸与固定孔位，核对主控板 1:1 纸样干涉" },
      { id: "mw2", text: "核实车队第 22 届智能车实际所选组别与指定 MCU 平台（确认是否真用 STM32F407）" },
      { id: "mw3", text: "向学院/指导老师确认本校 2027 成图大赛电子类校选时间与子赛道" },
      { id: "mw4", text: "盘点电赛（2027 国赛大年）潜在队友与导师资源，为 3 月底初定暑期主线做依据" }
    ],

    subtractionRules: {
      winterDrop: [
        "V2.0 整板出图交付承诺（229 必装件，寒假仅限 ≤6h 预研）",
        "在家无钢网、无示波器、无可调电源环境下硬焊排错",
        "STM32 降级项：UART DMA 空闲中断、增量式 PID、非必要 OLED、通用驱动库重构",
        "AIC 视觉 / OpenCV / ROS2 / 大模型、600 页厚教材、盲目折腾多套 EDA 工具"
      ],
      marchDrop: [
        "3/1–4/11 全期严禁启动 V2.0 投板与实验室焊调（3/1–3/7 仅限测车架与核车队平台，保护蓝桥最后 6 周冲刺）",
        "严禁寒假或 3 月提前结算 V2.0 尾货（优惠券不应绑架工程进度）",
        "严禁为多凑同级别省奖而牺牲大一下专业课绩点"
      ]
    }
  };
})(window);
