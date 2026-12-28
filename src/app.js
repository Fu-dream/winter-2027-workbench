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
    today:    { title: "今日执行", seal: "日课", guide: "选任务计时，记下学时，睡前收尾。" },
    schedule: { title: "周计划",   seal: "伍拾", guide: "看每周目标，点热力图上的日期去打卡。" },
    exams:    { title: "考场错题", seal: "试剑", guide: "练真题、记成绩，集中复盘错题。" },
    v2:       { title: "V2.0 预研", seal: "格物", guide: "先看首考是否放行，再记录预研结论。" },
    roadmap:  { title: "全年与红线", seal: "宏图", guide: "查比赛时间，按成绩调整每周竞赛投入。" },
    feishu:   { title: "飞书同步", seal: "传书", guide: "核对今日摘要，脱敏后发到队友群。" }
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
    return { passed: "已放行", tripped: "已熔断", incomplete: "缺用时" }[m.fuse.status] || "待首考";
  }

  var store = new S.Store();
  var ui = {
    phonePanel: {},
    showWeekTasks: false,
    folds: Object.create(null),
    scheduleFilter: "all",
    mistakeFilter: "all",
    d1Expanded: true,
    expandedExamId: undefined,
    topics: {},
    timerInterval: null,
    feishuReportKind: "daily",
    feishuBusy: "",
    feishuChats: [],
    feishuLastLog: "",
    feishuLastLogTone: "info",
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
      showToast("自定义壁纸体积偏大，浏览器缓存保存失败，请换一张或调低分辨率");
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
    if (btn) btn.textContent = cfg.customBg ? "自定义画卷" : tObj.name;
    if (persist) saveAppearance(cfg);
  }

  function openAppearanceModal() {
    var cur = loadAppearance();

    function buildBody(c) {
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
        '<div class="field-label" style="margin-bottom:6px;">内置高清中国画卷（本地 WebP · 零外链）</div>' +
        '<div class="theme-picker-grid">' + cardsHtml + '</div>' +
        '<div class="appearance-section">' +
          '<div class="field-label" style="margin-bottom:6px;">自定义本地壁纸（仅存本机浏览器，不进导出备份）</div>' +
          '<div class="field-row custom-bg-row">' +
            '<button id="btn-upload-wallpaper" class="btn btn-secondary btn-sm" type="button">选择本地图片…</button>' +
            (c.customBg
              ? '<button id="btn-tone-dark" class="btn ' + (c.customTone !== 'light' ? 'btn-primary' : 'btn-secondary') + ' btn-sm" type="button">深色毛玻璃</button>' +
                '<button id="btn-tone-light" class="btn ' + (c.customTone === 'light' ? 'btn-primary' : 'btn-secondary') + ' btn-sm" type="button">宣纸浅玻璃</button>' +
                '<button id="btn-clear-wallpaper" class="btn btn-ghost btn-sm" type="button">恢复内置画卷</button>'
              : '<span class="muted" style="font-size:12px;">刷到好看的中式壁纸随时可换，自动压缩保流畅</span>') +
          '</div>' +
        '</div>' +
        '<div class="appearance-section">' +
          '<div class="slider-group">' +
            '<div class="slider-head"><label class="field-label" for="slider-glass-blur">卡片毛玻璃模糊度</label><span id="val-glass-blur" class="mono">' + c.blur + 'px</span></div>' +
            '<input id="slider-glass-blur" class="range-input" type="range" min="4" max="24" step="1" value="' + c.blur + '">' +
          '</div>' +
          '<div class="slider-group">' +
            '<div class="slider-head"><label class="field-label" for="slider-bg-scrim">背景画卷遮罩深度</label><span id="val-bg-scrim" class="mono">' + Math.round(c.scrim * 100) + '%</span></div>' +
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
          applyAppearance(cur, true);
          body.innerHTML = buildBody(cur);
          wireModalControls();
          showToast("已切换画卷：「" + t.name + "」");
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
        applyAppearance(cur, true);
        body.innerHTML = buildBody(cur);
        wireModalControls();
      });
      var tlBtn = $("btn-tone-light");
      if (tlBtn) tlBtn.addEventListener("click", function () {
        cur.customTone = "light";
        applyAppearance(cur, true);
        body.innerHTML = buildBody(cur);
        wireModalControls();
      });
      var clrBtn = $("btn-clear-wallpaper");
      if (clrBtn) clrBtn.addEventListener("click", function () {
        var t = SCROLL_THEMES[cur.theme] || SCROLL_THEMES.qinglv;
        cur.customBg = "";
        cur.blur = t.defaultBlur;
        cur.scrim = t.defaultScrim;
        applyAppearance(cur, true);
        body.innerHTML = buildBody(cur);
        wireModalControls();
        showToast("已恢复内置画卷：「" + t.name + "」");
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

    openModal("画卷主题与磨砂工坊", buildBody(cur), [
      {
        label: "恢复默认参数",
        cls: "btn-secondary",
        keepOpen: true,
        onClick: function () {
          var t = SCROLL_THEMES[cur.theme] || SCROLL_THEMES.qinglv;
          cur.blur = t.defaultBlur;
          cur.scrim = t.defaultScrim;
          applyAppearance(cur, true);
          $("modal-body").innerHTML = buildBody(cur);
          wireModalControls();
          showToast("已恢复当前画卷默认磨砂与遮罩参数");
        }
      },
      { label: "完成", cls: "btn-primary" }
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

  var MOCK_EXAM_DATES = { "2027-01-31": "模考1·首考熔断", "2027-02-21": "成图全真模考", "2027-02-25": "蓝桥模考2终验" };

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
    var parts = ["D" + d.index + " · " + d.iso + (d.weekCode ? (" (" + d.weekCode + ")") : "")];
    if (d.mockLabel) parts.push("◆ " + d.mockLabel);
    if (d.isHoliday) parts.push("春节零强制");
    if (d.isRest) parts.push("指定休整日");
    if (d.isReturn) parts.push("返校准备期");
    if (d.hours > 0) {
      var breakdown = Object.keys(d.tracks).map(function (tid) { return getTrackMeta(tid).short + " " + d.tracks[tid] + "h"; }).join(" + ");
      parts.push("合计 " + d.hours + "h（" + breakdown + "）");
    } else {
      parts.push("0h");
    }
    parts.push("点击切换至该日");
    return parts.join(" · ");
  }

  function renderHeatmapCard(state, m) {
    var hm = computeHeatmapData(state, m);
    return (
      '<section class="card heatmap-card">' +
        '<div class="card-header">' +
          '<h2 class="card-title">50 天分类节奏热力图 <span class="badge badge-mono">1/10–2/28</span></h2>' +
          '<div class="heatmap-stats">' +
            '<span class="badge ' + (hm.currentStreak > 0 ? 'badge-success' : '') + ' badge-mono">连续 ' + hm.currentStreak + ' 天</span>' +
            '<span class="badge badge-mono">最长 ' + hm.bestStreak + ' 天</span>' +
            '<span class="badge badge-mono">主力日 ' + hm.activeWorkdays + '/33</span>' +
          '</div>' +
        '</div>' +
        '<div class="heatmap-grid" role="group" aria-label="50 天寒假学习热力图">' +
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
            return '<span class="hm-legend-item"><span class="hm-swatch" style="background:' + tr.color + ';"></span>' + esc(tr.short) + '</span>';
          }).join("") +
          '<span class="hm-legend-sep">· 虚线=春节(不断签) · ◆=硬模考 · 点击直达该日</span>' +
        '</div>' +
      '</section>'
    );
  }

  function openShortcutsModal() {
    var rows = [
      ["1 – 6", "快速切换 6 个主视图（今日 / 50天 / 考场 / V2.0 / 全年 / 飞书）"],
      ["T", "随时启动 / 暂停当前专注计时器"],
      ["N", "跳到「今日执行」并聚焦学时快记输入框（5 秒打卡）"],
      ["E", "打开「今日收尾」复盘与一键推飞书弹层"],
      ["?", "打开 / 查看本快捷键速查表"],
      ["Esc", "关闭当前弹窗或收起侧边抽屉"]
    ];
    var html =
      '<div class="shortcut-list">' +
        rows.map(function (r) {
          return '<div class="shortcut-row"><kbd class="kbd">' + esc(r[0]) + '</kbd><span>' + esc(r[1]) + '</span></div>';
        }).join("") +
      '</div>' +
      '<div class="muted" style="font-size:12px;margin-top:10px;">在输入框、下拉框或中文输入法组合态下自动暂停快捷键，绝不误触。</div>';
    openModal("键盘快捷键速查", html, [{ label: "知道了", cls: "btn-primary" }]);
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
    var channelNote = localTeamReady
      ? ("✅ 本机飞书已就绪（" + (teamChannel === "lark_im" ? ("群直推:" + esc(cfgTeam.groupName || "队友群")) : "群机器人 Webhook") + "）")
      : (androidTeamReady
          ? ("📱 安卓原生直连已就绪（4G/5G 免云中转直推队友群" + (androidStatus.webhookSigned ? "·已验签" : "") + "）")
          : (cloudReady
              ? "☁ 手机云中转已就绪（方案 C · 4G/5G 可直推飞书队友群）"
              : "⚪ 未连接飞书通道（仍可保存复盘或一键复制脱敏日报）"));

    var todayLogs = state.timeLogs.filter(function (l) { return l.date === m.effDate; });
    var logsHtml = todayLogs.length
      ? '<div class="fd-logs">' + todayLogs.slice(0, 4).map(function (l) {
          var tr = getTrackMeta(l.track);
          return '<div class="fd-log-item"><span class="badge" style="border-color:' + tr.color + ';color:' + tr.color + ';">' + esc(tr.short) + '</span><span class="fd-log-text">' + esc(l.note || "学时记录") + '</span><span class="mono">+' + l.hours + 'h</span></div>';
        }).join("") + (todayLogs.length > 4 ? ('<div class="muted" style="font-size:11.5px;">…另有 ' + (todayLogs.length - 4) + ' 条今日学时</div>') : '') + '</div>'
      : '<div class="muted" style="font-size:12px;">今日暂未记录学时，也可直接记录复盘收获或明日接手点。</div>';

    var bodyHtml =
      '<div class="fd-kpi-row">' +
        '<div class="fd-kpi"><span>今日有效</span><strong class="mono">' + m.todayBreakdown.committed + 'h</strong></div>' +
        '<div class="fd-kpi"><span>连续执行</span><strong class="mono">' + hm.currentStreak + '天</strong></div>' +
        '<div class="fd-kpi"><span>140h 总进度</span><strong class="mono">' + m.committedPct + '%</strong></div>' +
      '</div>' +
      logsHtml +
      '<div class="field-group" style="margin-top:10px;">' +
        '<label class="field-label" for="fd-member">成员昵称（推送队友群时使用）</label>' +
        '<input id="fd-member" class="input input-sm" type="text" maxlength="32" placeholder="如：001 / 阿明" value="' + esc(team.memberName) + '">' +
      '</div>' +
      '<div class="field-group" style="margin-top:8px;">' +
        '<label class="field-label" for="fd-win">今日独立跑通 / 完成摘要</label>' +
        '<textarea id="fd-win" class="textarea" maxlength="360" placeholder="例：完成第 2 套蓝桥真题 6 项核查；STM32 编码器测速稳定读数">' + esc(noteObj.win || team.completedSummary) + '</textarea>' +
      '</div>' +
      '<div class="field-group" style="margin-top:8px;">' +
        '<label class="field-label" for="fd-blocker">当前卡点 / 明日第一件事</label>' +
        '<textarea id="fd-blocker" class="textarea" maxlength="240" placeholder="例：明天先核对电源地回流路径，切勿写本地文件路径">' + esc(noteObj.blocker) + '</textarea>' +
      '</div>' +
      '<div class="muted" style="font-size:12px;margin-top:8px;">' + channelNote + '</div>';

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
        label: "仅保存复盘",
        cls: "btn-secondary",
        onClick: function () {
          persistFinishInputs();
          showToast("今日收尾复盘已保存！");
        }
      },
      {
        label: "复制脱敏日报",
        cls: "btn-secondary",
        onClick: function () {
          var v = persistFinishInputs();
          var text = [
            "📌 学习进度同步 · " + (v.memberName || "成员") + "（" + m.effDate + "）",
            "主线方向：" + (v.mainTrack || "综合推进") + " ｜ 今日有效学时：" + m.todayBreakdown.committed + "h",
            "今日完成：" + (v.summary || "今日按计划推进中"),
            "当前卡点：" + (v.blocker || "暂无阻塞")
          ].join("\n");
          copyTextWithFeedback(text, "已保存复盘并复制脱敏日报！");
        }
      }
    ];

    if (canPushNow) {
      buttons.push({
        label: androidTeamReady ? "保存并直推队友群" : (cloudReady ? "保存并云推队友群" : "保存并推队友群"),
        cls: "btn-primary",
        keepOpen: true,
        onClick: function () {
          var v = persistFinishInputs();
          if (!v.memberName) {
            var errEl = $("modal-error");
            errEl.textContent = "请先填写成员昵称，再推送到队友群。";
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
        label: hasAndroidNative() ? "去配队友群 Webhook" : "去配飞书/云中转",
        cls: "btn-primary",
        onClick: function () {
          persistFinishInputs();
          ui.fsSettingsOpen = true;
          ui.fsSettingsTab = (fs.available || hasAndroidNative()) ? "team" : "cloud";
          switchView("feishu");
        }
      });
    }

    openModal("今日收尾 · " + m.effDate + (phoneScreen.matches ? "" : "（" + m.phaseInfo.label + "）"), bodyHtml, buttons);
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
    if (!iso) return "尚未记录";
    return String(iso).slice(0, 19).replace("T", " ");
  }

  function getTrackMeta(trackId) {
    for (var i = 0; i < DATA.tracks.length; i++) {
      if (DATA.tracks[i].id === trackId) return DATA.tracks[i];
    }
    return { id: trackId || "unknown", name: "待核对主线", short: "待核", color: "var(--danger)" };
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

  function copyTextWithFeedback(text, okMsg) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text)
        .then(function () { showToast(okMsg || "已复制到剪贴板！"); })
        .catch(function () { fallbackCopyText(text, okMsg); });
      return;
    }
    fallbackCopyText(text, okMsg);
  }

  function fallbackCopyText(text, okMsg) {
    try {
      var ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
      showToast(okMsg || "已复制到剪贴板！");
    } catch (e) {
      showToast("剪贴板不可用，请手动复制文本内容");
    }
  }

  function showToast(msg) {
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
    footerButtons.forEach(function (cfg) {
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn " + (cfg.cls || "btn-secondary");
      btn.textContent = cfg.label;
      btn.addEventListener("click", function () {
        if (cfg.onClick) cfg.onClick();
        if (!cfg.keepOpen) closeModal();
      });
      footer.appendChild(btn);
    });
    $("modal-root").hidden = false;
    document.querySelector(".app-shell").inert = true;
    document.body.classList.add("modal-open");
    (footer.firstElementChild || $("modal-root").querySelector(".icon-btn")).focus();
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
      '<p style="margin:0 0 10px;">将 STM32 任务标为「<strong>独立完成</strong>」前，请确认已满足防 AI 依赖三步铁律：</p>' +
      '<div class="check-list">' +
      DATA.stm32IronLaw.map(function (item, i) {
        return (
          '<label class="check-item" style="cursor:pointer;">' +
            '<input type="checkbox" class="iron-check" data-idx="' + i + '">' +
            '<div class="check-body">' +
              '<div class="check-title">' + esc(item.step + " " + item.title) + '</div>' +
              '<div class="check-desc">' + esc(item.desc) + '</div>' +
            '</div>' +
          '</label>'
        );
      }).join("") +
      '</div>' +
      '<p class="muted" style="font-size:12px;margin:10px 0 0;">任务：' + esc(taskTitle) + '</p>';

    openModal("STM32 防 AI 依赖三步核验", html, [
      { label: "先记为提示后完成", cls: "btn-secondary", onClick: function () {
        store.mutate(function (st) {
          st.tasks[taskId].status = "prompted";
          st.tasks[taskId].updatedAt = new Date().toISOString();
        });
        showToast("已标为「提示后完成」，独立复现后再升级。");
      }},
      { label: "三步全部确认 · 标记独立完成", cls: "btn-primary", keepOpen: true, onClick: function () {
        var boxes = $("modal-body").querySelectorAll(".iron-check");
        var allChecked = true;
        for (var i = 0; i < boxes.length; i++) {
          if (!boxes[i].checked) allChecked = false;
        }
        if (!allChecked) {
          $("modal-error").textContent = "请先勾齐防 AI 依赖的全部 3 步。";
          $("modal-error").hidden = false;
          $("modal-body").querySelector(".iron-check:not(:checked)").focus();
          return;
        }
        store.mutate(function (st) {
          st.tasks[taskId].status = "independent";
          st.tasks[taskId].ironLawChecked = true;
          st.tasks[taskId].updatedAt = new Date().toISOString();
        });
        closeModal();
        showToast("已通过三步核验：标记为「独立完成」！");
      }}
    ]);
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
    if (store.syncMode === "error") {
      stEl.className = "storage-status mode-error";
      stEl.innerHTML =
        '<span class="status-dot"></span>' +
        '<span class="status-text" style="flex:1;">磁盘未保存 · <button id="btn-retry-disk" type="button" class="btn btn-ghost btn-xs" style="padding:1px 6px;display:inline;color:var(--danger-text);">重试</button></span>';
      if (mobPill) mobPill.textContent = "未落盘·重试";
    } else if (store.syncMode === "disk") {
      stEl.className = "storage-status mode-disk";
      stEl.innerHTML = '<span class="status-dot"></span><span class="status-text">' + (store.dirty ? "同步磁盘中…" : "已落盘 data/state.json") + '</span>';
      if (mobPill) mobPill.textContent = store.dirty ? "保存中…" : "磁盘已同步";
    } else {
      stEl.className = "storage-status mode-local";
      stEl.innerHTML = '<span class="status-dot"></span><span class="status-text">浏览器离线存储 (可导出备份)</span>';
      if (mobPill) mobPill.textContent = "离线缓存";
    }
  }

  /* ---------- Sidebar Rendering ---------- */

  function renderSidebar(state, m) {
    var dayLabel = m.dayNumber < 1
      ? ("距开营 " + (1 - m.dayNumber) + " 天")
      : (m.dayNumber <= 50 ? ("寒假 D" + m.dayNumber + " / 50") : "寒假已收官");
    var lqLabel = m.daysToLanqiao > 0
      ? ("还剩 " + m.daysToLanqiao + " 天")
      : (m.daysToLanqiao === 0 ? "今日省赛！" : "已开赛");

    var sideStage = m.phaseInfo.status === "before"
      ? "预备 · W1"
      : (m.phaseInfo.status === "after" ? "已收官" : m.phaseInfo.label);

    $("sidebar-countdown").innerHTML =
      '<div class="countdown-row"><span class="countdown-label">4/11 蓝桥省赛</span><span class="countdown-val accent">' + esc(lqLabel) + '</span></div>' +
      '<div class="countdown-row"><span class="countdown-label">当前阶段</span><span class="countdown-val" title="' + esc(m.phaseInfo.label) + '">' + esc(sideStage) + '</span></div>' +
      '<div class="countdown-row"><span class="countdown-label">日期坐标</span><span class="countdown-val">' + esc(dayLabel) + '</span></div>';

    var focusPill = $("sidebar-focus-pill");
    if (focusPill) {
      var tm = state.timer;
      if (tm && (tm.running || tm.taskTitle)) {
        focusPill.hidden = false;
        focusPill.className = "sidebar-focus-pill" + (tm.running ? " is-running" : "");
        focusPill.innerHTML =
          '<span class="focus-dot" aria-hidden="true"></span>' +
          '<span class="focus-pill-title">' + esc(tm.taskTitle || (getTrackMeta(tm.track).short + " · " + tm.presetLabel)) + '</span>' +
          '<span id="sidebar-focus-time" class="focus-pill-time mono">' + formatHms(getTimerCurrentSeconds(tm)) + '</span>';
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
        $("mobile-view-title").textContent = phoneScreen.matches ? phonePages[state.activeView].title : navItems[i].querySelector(".nav-label").textContent;
      } else {
        navItems[i].removeAttribute("aria-current");
      }
    }

    $("nav-meta-today").textContent = (m.dayNumber >= 1 && m.dayNumber <= 50) ? ("D" + m.dayNumber) : (m.phaseInfo.status === "before" ? "预备" : "开学");
    $("nav-meta-schedule").textContent = m.committedLogged + "/" + m.committedTarget + "h";
    $("nav-meta-exams").textContent = m.examsDone + "/" + m.examsTotal;
    $("nav-meta-v2").textContent = m.fuse.v2Cancelled ? "已熔断" : (m.fuse.v2Unlocked ? (m.v2RawLogged + "/6h") : "待放行");

    var gpaObj = DATA.gpaLevels.filter(function (g) { return g.id === state.gpaLevel; })[0] || DATA.gpaLevels[0];
    $("nav-meta-roadmap").textContent = gpaObj.maxHours > 0 ? ("≤" + gpaObj.maxHours + "h/周") : "期末停";

    var fsMeta = $("nav-meta-feishu");
    if (fsMeta) {
      var conflictCnt = (state.feishuSync && state.feishuSync.conflicts) ? state.feishuSync.conflicts.length : 0;
      if (conflictCnt > 0) {
        fsMeta.textContent = "冲突" + conflictCnt;
      } else if (!ui.feishu.loaded) {
        fsMeta.textContent = "检测中";
      } else if (!ui.feishu.available) {
        var anSt = readAndroidNativeStatus();
        fsMeta.textContent = anSt ? (anSt.webhookReady ? "直推就绪" : "APK待配") : (hasCloudRelay() ? "云中转" : "离线");
      } else if (ui.feishu.auth && ui.feishu.auth.userLoggedIn && ui.feishu.config.baseBound) {
        fsMeta.textContent = ui.feishu.config.tablesReadyCount + "/6表";
      } else {
        fsMeta.textContent = "待核";
      }
    }

    var html = "";
    DATA.tracks.forEach(function (tr) {
      var target = m.targetByTrack[tr.id];
      var logged = tr.id === "v2" ? m.v2CountableLogged : m.loggedByTrack[tr.id];
      var pct = target > 0 ? Math.min(100, Math.round((logged / target) * 100)) : (logged > 0 ? 100 : 0);
      var suffix = tr.isBuffer
        ? ("已用 " + logged + "/" + target + "h")
        : (tr.id === "v2" && m.v2RawLogged !== m.v2CountableLogged
            ? (m.v2CountableLogged + "/" + target + "h (实" + m.v2RawLogged + ")")
            : (logged + "/" + target + "h"));
      html +=
        '<div class="mini-track-row">' +
          '<div class="mini-track-head">' +
            '<span class="mini-track-name">' + esc(tr.short) + (tr.id === "v2" && !m.fuse.v2Unlocked ? (m.fuse.v2Cancelled ? " (熔断)" : " (锁)") : "") + '</span>' +
            '<span class="mini-track-val">' + esc(suffix) + '</span>' +
          '</div>' +
          '<div class="progress-bar"><div class="progress-fill" style="width:' + pct + '%;background:' + tr.color + ';"></div></div>' +
        '</div>';
    });
    $("sidebar-tracks").innerHTML = html;
    var progress = $("phone-progress");
    progress.innerHTML = '<span>主线 <b>' + m.committedLogged + ' / ' + m.committedTarget + 'h</b></span>' +
      '<span class="' + (m.fuse.v2Cancelled ? 'danger' : '') + '">V2.0 ' + esc(fuseLabel(m)) + '  ›</span>';
    progress.setAttribute("aria-label", progress.textContent + "，查看周计划");

    var fuseEl = $("sidebar-fuse-card");
    fuseEl.className = "sidebar-fuse " + (m.fuse.status === "tripped" ? "fuse-tripped" : (m.fuse.status === "passed" ? "fuse-passed" : ""));
    if (m.fuse.status === "tripped") {
      fuseEl.innerHTML =
        '<div class="sidebar-fuse-title" style="color:var(--danger-text);">🔴 首考熔断 · V2.0 取消</div>' +
        '<div class="sidebar-fuse-desc">1/31 模考 1 未过线，已取消 V2.0 6h（本地调配策略并入蓝桥 76h）。</div>';
    } else if (m.fuse.status === "passed") {
      fuseEl.innerHTML =
        '<div class="sidebar-fuse-title" style="color:var(--success-text);">🟢 首考达标 · V2.0 放行</div>' +
        '<div class="sidebar-fuse-desc">W6 可按全局 ≤6h 预研（剩余 ' + m.v2Remaining + 'h；3 月全月禁投板）。</div>';
    } else if (m.fuse.status === "incomplete") {
      fuseEl.innerHTML =
        '<div class="sidebar-fuse-title" style="color:var(--warn-text);">⚠ 首考缺用时证据 · 未放行</div>' +
        '<div class="sidebar-fuse-desc">已标完成但未填主体/核查分钟，补齐前不解锁 V2.0。</div>';
    } else {
      fuseEl.innerHTML =
        '<div class="sidebar-fuse-title">⏳ 1/31 首考待判定 · V2.0 锁定</div>' +
        '<div class="sidebar-fuse-desc">仅 1/31 模考 1 实测过线才解锁 W6 V2.0 6h。</div>';
    }

    renderStorageStatus();
  }

  /* ---------- View 1: Today & Focus Timer ---------- */

  function renderTodayView(state, m) {
    var w = m.currentWeek;
    var noteObj = state.dailyNotes[m.effDate] || { win: "", blocker: "" };
    var timer = state.timer;
    var timerSec = getTimerCurrentSeconds(timer);
    var elapsedSec = getTimerElapsedSeconds(timer);
    var elapsedMin = Math.floor(elapsedSec / 60);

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

    var mockDay = MOCK_EXAM_DATES[m.effDate];
    var topAlert = "";
    if (!m.phaseInfo.inPlan) {
      topAlert = '<div class="banner banner-info"><div><strong>当前日期不在计划内（1/10–2/28）</strong>，学时不计入 140h。点「跳至 D1」可预览或补录。</div></div>';
    } else if (w.isHoliday) {
      topAlert = '<div class="banner banner-warn"><div><strong>春节休整期（2/5–2/13 · 0h 强制任务）</strong>：除夕至初五彻底放假回血；初六至初八仅自愿热身，不计入 140h。</div></div>';
    } else if (w.isReturn) {
      topAlert = '<div class="banner banner-info"><div><strong>返校准备期（2/27–2/28 · 0h）</strong>：整理宿舍、导出备份、核对 3/1–3/7 车队核查单，不排新学习任务，不计入 140h。</div></div>';
    } else if (m.effDate === DATA.meta.w7RestDay) {
      topAlert = '<div class="banner banner-ok"><div><strong>🌿 W7 指定休整日（2/24）</strong>：2/25 是蓝桥模考 2 终验，今天按计划休整养神；如自愿补学，学时仍正常计入 W7。</div></div>';
    } else if (mockDay) {
      topAlert = '<div class="banner banner-danger"><div><strong>⚡ 硬验收模考日（' + esc(m.effDate) + '）</strong>：按规则，模考当日停其他学习任务，断网限时完卷并过 6 项交卷核查，次日复盘！</div><button class="btn btn-primary btn-sm" data-goto="exams" type="button">进入考场页</button></div>';
    }

    var reviewBanner = "";
    if (m.reviewLogs.length > 0) {
      reviewBanner = '<div class="banner banner-warn"><div><strong>⚠ 发现 ' + m.reviewLogs.length + ' 条待核对学时流水</strong>（日期在计划外、主线未知或时长异常），已自动隔离不计入 140h，请在下方流水列表中核对或清理。</div></div>';
    }

    // Sort recent logs strictly by (accounting date desc, createdAt desc)
    var sortedLogs = state.timeLogs.slice().sort(function (a, b) {
      if ((b.date || "") !== (a.date || "")) return (b.date || "").localeCompare(a.date || "");
      return (b.createdAt || "").localeCompare(a.createdAt || "");
    }).slice(0, 10);

    var tb = m.todayBreakdown;
    var todayLabel = tb.committed + "h" + (tb.buffer > 0 ? (" · 机动 " + tb.buffer + "h") : "") + (tb.other > 0 ? (" · 未计入 " + tb.other + "h") : "");
    var hm = computeHeatmapData(state, m);
    var weekDays = hm.days.filter(function (d) { return d.weekId === w.id; });

    var phone = phoneScreen.matches;
    var dateFields =
      '<label class="field-label" for="input-eff-date">日期</label>' +
      '<input id="input-eff-date" class="input input-sm mono" type="date" value="' + esc(m.effDate) + '" min="2026-12-26" max="2027-12-31">' +
      (state.selectedDate ? '<button id="btn-reset-date" class="btn btn-secondary btn-sm" type="button">回今天</button>' : '') +
      '<button class="btn btn-secondary btn-sm" data-set-date="2027-01-10" type="button" title="跳至 1 月 10 日">跳至 D1</button>';
    var finish =
      '<button id="btn-finish-day" class="btn btn-primary btn-sm" type="button" title="今日复盘收尾并一键推飞书 (E)">✦ 今日收尾</button>';
    var kpis =
      '<div class="grid-4">' +
        '<div class="kpi-tile">' +
          '<div class="kpi-label">承诺学时</div>' +
          '<div class="kpi-value accent">' + m.committedLogged + ' <span style="font-size:13px;color:var(--ink-subtle);">/ ' + m.committedTarget + 'h</span></div>' +
          '<div class="kpi-foot">剩 ' + m.committedRemaining + 'h · ' + m.committedPct + '% · 今日 ' + esc(todayLabel) + '</div>' +
        '</div>' +
        '<div class="kpi-tile">' +
          '<div class="kpi-label">机动余额</div>' +
          '<div class="kpi-value ' + (m.bufferRemaining < 6 ? 'warn' : '') + '">' + m.bufferRemaining + ' <span style="font-size:13px;color:var(--ink-subtle);">/ 24h</span></div>' +
          '<div class="kpi-foot">已用 ' + m.loggedByTrack.buffer + 'h' + (m.bufferOver > 0 ? ('（超支 +' + m.bufferOver + 'h）') : ' · 不计 140h') + '</div>' +
        '</div>' +
        '<div class="kpi-tile">' +
          '<div class="kpi-label">独立完成</div>' +
          '<div class="kpi-value ok">' + m.doneTasks + ' <span style="font-size:13px;color:var(--ink-subtle);">/ ' + m.totalTasks + '</span></div>' +
          '<div class="kpi-foot">其中硬门槛 ' + m.gateDone + '/' + m.gateTotal + '</div>' +
        '</div>' +
        '<div class="kpi-tile">' +
          '<div class="kpi-label">' + (phone ? '首考判定' : '1/31 熔断判定') + '</div>' +
          '<div class="kpi-value ' + (m.fuse.status === 'tripped' ? 'danger' : (m.fuse.status === 'passed' ? 'ok' : 'warn')) + '">' +
            fuseLabel(m) +
          '</div>' +
          '<div class="kpi-foot">3/1–4/11 禁 V2 投板</div>' +
        '</div>' +
      '</div>';

    var quick =
      '<section class="card quick-card">' +
      (phone ? '' : (
        '<div class="card-header">' +
          '<h2 class="card-title">学时快记</h2>' +
          '<button type="button" class="btn btn-secondary btn-sm timer-jump" data-jump=".timer-card">' + (timer.running ? '计时中 ↓' : '专注计时 ↓') + '</button>' +
          '<span class="card-sub">' + esc(m.effDate) + ' · ' + esc(m.accountingWeek ? m.accountingWeek.code : "计划外 · 不计 140h") + '</span>' +
        '</div>'
      )) +
      '<div class="field-row quick-fields">' +
        '<select id="quick-track" aria-label="记账主线" class="select select-sm">' +
          DATA.tracks.map(function (tr) {
            var suffix = tr.id === "v2" && !m.fuse.v2Unlocked ? "（锁定）" : "";
            return '<option value="' + tr.id + '">' + esc(tr.name + suffix) + '</option>';
          }).join("") +
        '</select>' +
        '<label class="hours-input"><input id="quick-hours" class="input input-sm mono" type="number" step="0.25" min="0.05" max="24" value="1" aria-label="小时数"><span aria-hidden="true">h</span></label>' +
        '<input id="quick-note" class="input input-sm" type="text" aria-label="学习内容" placeholder="做了什么？选填">' +
        '<button id="btn-quick-log" class="btn btn-primary btn-sm" type="button">记一笔</button>' +
      '</div>' +
      '<div class="field-row hour-presets">' +
        '<span class="muted" style="font-size:12px;">时长</span>' +
        '<button class="btn btn-secondary btn-sm" data-fill-hours="0.5" type="button">0.5h</button>' +
        '<button class="btn btn-secondary btn-sm" data-fill-hours="1" type="button">1.0h</button>' +
        '<button class="btn btn-secondary btn-sm" data-fill-hours="2" type="button">2.0h</button>' +
        '<button class="btn btn-secondary btn-sm" data-fill-hours="2.5" type="button">2.5h</button>' +
      '</div>' +
      '</section>';

    function presetRow(items) {
      return '<div class="preset-row">' + items.map(function (p) {
        var active = timer.presetLabel === p.label ? " active" : "";
        var label = phone ? ({ p25: "25m", p50: "50m" }[p.id] || p.label) : p.label;
        return '<button type="button" class="preset-pill' + active + '" data-preset-label="' + esc(p.label) + '" data-preset-mode="' + p.mode + '" data-preset-sec="' + p.sec + '" data-preset-track="' + p.track + '">' + esc(label) + '</button>';
      }).join("") + '</div>';
    }
    var examPreset = presets.slice(3).some(function (p) { return timer.presetLabel === p.label; });
    var focus =
      '<section class="card timer-card">' +
      (phone ? '' : (
        '<div class="card-header">' +
          '<h2 class="card-title">专注计时</h2>' +
          '<span class="badge badge-mono">' + esc(timer.presetLabel) + '</span>' +
        '</div>'
      )) +
      (timer.taskTitle
        ? '<div class="timer-focus-tag">' +
            '<span class="focus-dot' + (timer.running ? ' is-running' : '') + '" aria-hidden="true"></span>' +
            '<span class="timer-focus-name">聚焦任务：' + esc(timer.taskTitle) + '</span>' +
            '<button id="btn-timer-clear-task" class="btn btn-ghost btn-xs" type="button" aria-label="解除任务聚焦">✕</button>' +
          '</div>'
        : '') +
      presetRow(phone ? [presets[0], presets[2], presets[1]] : presets) +
      '<div id="live-timer-readout" class="timer-display' + (timer.running ? ' running' : '') + '">' + formatHms(timerSec) + '</div>' +
      '<div class="field-row timer-actions">' +
        '<select id="timer-track" aria-label="专注主线" class="select select-sm">' +
          DATA.tracks.map(function (tr) {
            var suffix = tr.id === "v2" && !m.fuse.v2Unlocked ? (m.fuse.v2Cancelled ? "（已熔断禁记）" : "（待1/31放行）") : "";
            return '<option value="' + tr.id + '"' + (timer.track === tr.id ? ' selected' : '') + '>' + esc(tr.name + suffix) + '</option>';
          }).join("") +
        '</select>' +
        '<button id="btn-timer-toggle" class="btn btn-secondary btn-sm" type="button">' + (timer.running ? '暂停计时' : '开始专注') + '</button>' +
        '<button id="btn-timer-commit" class="btn btn-secondary btn-sm" type="button">写入学时 (' + elapsedMin + 'm)</button>' +
        '<button id="btn-timer-reset" class="btn btn-ghost btn-sm" type="button">清零</button>' +
      '</div>' +
      (phone ? phoneFold("presets", examPreset ? "模考计时 · " + timer.presetLabel : "更多模考计时", presetRow(presets.slice(3))) : '') +
      '</section>';

    var gates =
      (showD1Body ? (
        '<div class="check-list">' +
        DATA.d1Gates.map(function (g) {
          var checked = !!state.d1Gates[g.id];
          var aux = state.auxTaskStates[g.id] || (checked ? "independent" : "todo");
          return (
            '<label class="check-item' + (checked ? ' is-done' : '') + '" style="cursor:pointer;">' +
              '<input type="checkbox" data-d1-id="' + g.id + '"' + (checked ? ' checked' : '') + '>' +
              '<div class="check-body">' +
                '<div class="check-title">' + esc(g.title) + (aux !== "todo" && aux !== "independent" ? (' <span class="badge badge-warn">' + esc(CAP_TO_LABEL[aux]) + '</span>') : '') + '</div>' +
                '<div class="check-desc">' + esc(g.desc) + '</div>' +
              '</div>' +
            '</label>'
          );
        }).join("") +
        '</div>'
      ) : '<div class="card-sub">' + (d1AllDone ? '环境、硬件与离线包已全部核查。' : '还有 ' + (m.d1Total - m.d1Done) + ' 项待核查。') + '</div>');
    var notes =
      '<div class="field-group" style="margin-bottom:10px;">' +
        '<label class="field-label" for="note-win">今天独立跑通 / 掌握了什么？</label>' +
        '<textarea id="note-win" class="textarea" data-daily-field="win" placeholder="例：独立按手册建出 LQFP48 封装；串口改 PWM 占空比在逻辑分析仪实测生效">' + esc(noteObj.win) + '</textarea>' +
      '</div>' +
      '<div class="field-group">' +
        '<label class="field-label" for="note-blocker">卡点 / 明天第一件事接哪里？</label>' +
        '<textarea id="note-blocker" class="textarea" data-daily-field="blocker" placeholder="例：编码器 16 位溢出换算还有点糊，明天先写 signed int16 差值验证">' + esc(noteObj.blocker) + '</textarea>' +
      '</div>';
    var logs =
      (sortedLogs.length === 0
        ? '<div class="empty-state">暂无学时。用「学时快记」记一笔，或从飞书拉取打卡。</div>'
        : '<div class="check-list">' + sortedLogs.map(function (log) {
            var tr = getTrackMeta(log.track);
            var cls = S.classifyTimeLog(log, m.fuse);
            var badgeCls = cls.kind === "review" ? "badge-danger" : (cls.kind === "v2_ineligible" ? "badge-warn" : "");
            return (
              '<div class="log-row">' +
                '<div class="log-left">' +
                  '<span class="badge badge-mono">' + esc((log.date || "无日期").slice(5)) + '</span>' +
                  '<span class="badge ' + badgeCls + '" style="' + (badgeCls ? '' : ('border-color:' + tr.color + ';color:' + tr.color + ';')) + '">' + esc(tr.short) + '</span>' +
                  '<span class="log-note" title="' + esc(log.note + " | " + cls.reason) + '">' + esc(log.note || cls.reason) + '</span>' +
                '</div>' +
                '<span class="log-hours">+' + log.hours + 'h</span>' +
                '<button class="btn btn-ghost btn-sm" data-del-log="' + esc(log.id) + '" type="button" title="仅删除本地记录">✕</button>' +
              '</div>'
            );
          }).join("") + '</div>');
    var rhythm =
      (weekDays.length ? (
        '<div class="week-rhythm-strip" role="group" aria-label="本周每日学时节奏">' +
          weekDays.map(function (d) {
            var cls = "rhythm-pill hm-l" + d.level + (d.iso === m.effDate ? " is-selected" : "") + (d.isHoliday ? " is-holiday" : "") + (d.mockLabel ? " is-mock" : "");
            var st = d.level > 0 && d.color ? (' style="--hm-color:' + d.color + ';"') : "";
            return '<button type="button" class="' + cls + '"' + st + ' data-heatmap-date="' + esc(d.iso) + '" title="' + esc(formatHeatmapTooltip(d)) + '"><span>' + esc(d.shortDate) + '</span><span class="mono">' + (d.hours > 0 ? (d.hours + 'h') : (d.isRest ? '休' : (d.isHoliday ? '春' : '·'))) + '</span></button>';
          }).join("") +
        '</div>'
      ) : '');

    if (phone) {
      var day = !m.phaseInfo.inPlan ? "计划外 · 不计 140h" : (w.isHoliday ? "春节 · 零强制" :
        (w.isReturn ? "返校 · 零强制" : (m.effDate === DATA.meta.w7RestDay ? "休整日" : "D" + m.dayNumber + " · 已记 " + tb.committed + "h")));
      var calendar = phoneFold("date", m.effDate.slice(5).replace("-", "/") + " · " + day,
        '<div class="header-controls date-controls">' + dateFields + '</div>' +
        '<p class="muted">' + esc(m.phaseInfo.label) + ' · ' + (m.daysToLanqiao > 0 ? '距蓝桥省赛 ' + m.daysToLanqiao + ' 天' :
          (m.daysToLanqiao === 0 ? '今天省赛' : '蓝桥省赛已开始')) + '</p>' + topAlert);
      var pending = w.tasks.filter(function (t) {
        return (!state.tasks[t.id] || state.tasks[t.id].status !== "independent") && !(t.fuseControlled && m.fuse.v2Cancelled);
      });
      var mock = mockDay && DATA.exams.find(function (ex) { return ex.isMock && ex.targetDate === m.effDate; });
      var restDay = w.isHoliday || w.isReturn || m.effDate === DATA.meta.w7RestDay;
      var upcoming = restDay ? [] : pending.slice(0, 2);
      if (mock) upcoming = pending.filter(function (t) { return t.track === mock.type; }).slice(0, 1);
      var canExpand = w.tasks.length > upcoming.length;
      var visibleTasks = canExpand && ui.showWeekTasks ? w.tasks : upcoming;
      var weeklyTitle = !m.phaseInfo.inPlan ? "本周待办 · 预览" : (mock ? "今日模考" : (restDay ? "休整安排" : "本周待办"));
      var emptyLabel = w.isHoliday ? "春节休息，今天没有必做任务。" :
        (w.isReturn ? "返校整理，记得备份进度。" : (restDay ? "今天休息，为明天的模考留足精力。" : "本周没有待办任务"));
      return (
        '<section class="card day-overview" aria-label="进度总览">' +
          '<div class="day-line">' + calendar + finish + '</div>' + kpis +
        '</section>' +
        '<section class="card weekly-tasks">' +
          '<div class="card-header"><h2 class="card-title">' + weeklyTitle + '</h2>' +
            '<button class="btn btn-ghost btn-sm" data-goto="schedule" type="button" aria-label="查看周计划">' +
              (w.plannedHours ? esc(w.code.split(" · ")[0]) + ' · ' + m.loggedByWeek[w.id].total + '/' + w.plannedHours + 'h' : '查看周计划') + '  ›</button>' +
            (canExpand ? '<button type="button" id="btn-week-tasks" class="btn btn-ghost btn-sm" aria-controls="week-task-list" aria-expanded="' + ui.showWeekTasks + '">' +
              (ui.showWeekTasks ? '收起' : '全部 ' + w.tasks.length + ' 项') + '</button>' : '') +
          '</div>' +
          '<div class="check-list" id="week-task-list">' +
            (visibleTasks.length ? visibleTasks.map(function (t) { return renderTaskRow(t, state, m); }).join("") :
              (mock ? '' : '<div class="empty-state">' + emptyLabel + '</div>')) +
            (mock ? '<button type="button" class="btn btn-secondary" data-jump-exam="' + esc(mock.id) + '">今天只做模考 · 去录入与核查 →</button>' : '') +
          '</div>' +
          (canExpand && ui.showWeekTasks ? '<p class="muted">点右侧状态，按实际完成方式切换。</p>' : '') +
        '</section>' +
        '<section class="card day-entry">' +
          phonePanels("记录方式", ui.phonePanel.today || (timer.running ? "timer" : "quick"), [
            { id: "quick", label: "快速记学时", html: quick },
            { id: "timer", label: "专注计时", html: focus }
          ]) +
        '</section>' +
        phoneFold("daily", "今日复盘快记", notes +
          '<button class="btn btn-secondary" type="button" data-open-finish-day="true">查看收尾汇总</button>') +
        phoneFold("logs", "近期学时流水 · " + state.timeLogs.length + " 条" + (m.reviewLogs.length ? " · " + m.reviewLogs.length + " 条待核对" : ""), reviewBanner + logs) +
        phoneFold("gates", "D1 准备检查 · " + m.d1Done + " / " + m.d1Total, gates) +
        (rhythm ? phoneFold("rhythm", "本周每日学时", rhythm) : '')
      );
    }

    return (
      '<div class="view-header">' +
        '<div>' +
          '<div class="eyebrow">岁次丙午 · ' + esc(m.effDate) + ' · ' + esc(m.phaseInfo.label) + (hm.currentStreak > 0 ? (' · 连续 ' + hm.currentStreak + ' 天') : '') + '</div>' +
          '<h1 class="view-title">今日执行与学时打卡 <span class="song-seal" aria-hidden="true">日课</span></h1>' +
          '<p class="view-sub">上午 EDA 2.3–2.5h · 下午 STM32 1.7–2h · 睡前客观题 20min · 每周自选休 1 天</p>' +
        '</div>' +
        '<div class="header-controls date-controls">' +
          dateFields + finish +
        '</div>' +
      '</div>' +

      topAlert +
      reviewBanner +
      kpis +
      '<div class="grid-65 today-grid">' +
        '<div class="today-column">' +
          quick + focus +
          '<section class="card">' +
            '<div class="card-header">' +
              '<h2 class="card-title">D1 前置闭环门禁 <span class="badge ' + (d1AllDone ? 'badge-success' : 'badge-warn') + '">' + m.d1Done + '/' + m.d1Total + '</span></h2>' +
              '<button id="btn-toggle-d1" aria-expanded="' + showD1Body + '" class="btn btn-ghost btn-sm" type="button">' + (showD1Body ? '收起' : '展开') + '</button>' +
            '</div>' +
            gates +
          '</section>' +
        '</div>' +

        '<div class="today-column">' +
          '<section class="card weekly-tasks">' +
            '<div class="card-header">' +
              '<h2 class="card-title">本周任务 · ' + esc(w.code) + ' <span class="badge badge-mono">' + m.loggedByWeek[w.id].total + '/' + w.plannedHours + 'h</span></h2>' +
              '<button class="btn btn-ghost btn-sm" data-goto="schedule" type="button">查看周计划 →</button>' +
            '</div>' +
            rhythm +
            '<div class="check-list">' +
              w.tasks.map(function (t) { return renderTaskRow(t, state, m); }).join("") +
            '</div>' +
            '<div class="muted" style="font-size:11.5px;margin-top:10px;">点 <strong>▶</strong> 直连计时器专注该项；点状态胶囊切换：未开始 → 工具代办 → 提示后完成 → <strong>独立完成</strong>。</div>' +
          '</section>' +

          '<section class="card">' +
            '<div class="card-header">' +
              '<h2 class="card-title">今日复盘快记（' + esc(m.effDate) + '）</h2>' +
              '<button class="btn btn-ghost btn-sm" data-open-finish-day="true" type="button">收尾汇总 →</button>' +
            '</div>' +
            notes +
          '</section>' +

          '<section class="card">' +
            '<div class="card-header">' +
              '<h2 class="card-title">近期学时流水</h2>' +
              '<span class="card-sub">按核算日倒序 · 共 ' + state.timeLogs.length + ' 条</span>' +
            '</div>' +
            logs +
          '</section>' +
        '</div>' +
      '</div>'
    );
  }

  function renderTaskRow(t, state, m) {
    var stObj = state.tasks[t.id] || { status: "todo" };
    var cap = getCapMeta(stObj.status);
    var tr = getTrackMeta(t.track);
    var cancelled = !!(t.fuseControlled && m.fuse.v2Cancelled);
    var lockedPending = !!(t.fuseControlled && !m.fuse.v2Unlocked && !m.fuse.v2Cancelled);
    var isFocusing = !!(state.timer && state.timer.running && state.timer.taskId === t.id);
    var isBound = !!(state.timer && state.timer.taskId === t.id);
    var cls = "check-item" + (cancelled ? " is-cancelled" : (stObj.status === "independent" ? " is-done" : "")) + (isFocusing ? " is-focusing" : "");

    return (
      '<div class="' + cls + '">' +
        '<div class="check-body">' +
          '<div class="check-title">' +
            '<span class="badge" style="margin-right:6px;border-color:' + tr.color + ';color:' + tr.color + ';">' + esc(tr.short) + '</span>' +
            (t.isGate ? '<span class="badge badge-warn" style="margin-right:6px;">硬门槛</span>' : '') +
            esc(t.title) +
          '</div>' +
          (cancelled ? '<div class="check-desc" style="color:var(--danger-text);">已因 1/31 首考熔断取消，不计入分母。</div>' : '') +
          (lockedPending ? '<div class="check-desc" style="color:var(--warn-text);">待 1/31 模考 1 放行后才允许执行与验收。</div>' : '') +
        '</div>' +
        (cancelled
          ? '<span class="badge badge-danger">已熔断</span>'
          : (lockedPending
              ? '<span class="badge badge-warn">待首考放行</span>'
              : '<div class="task-row-actions">' +
                  '<button type="button" class="focus-task-btn' + (isFocusing ? ' is-running' : (isBound ? ' is-bound' : '')) + '" data-focus-task="' + esc(t.id) + '" aria-label="' + esc((isFocusing ? "暂停专注：" : "专注计时：") + t.title) + '" title="' + (isFocusing ? "暂停当前专注" : "直连专注计时器") + '">' + (phoneScreen.matches ? (isFocusing ? 'Ⅱ 暂停' : '▶ 计时') : (isFocusing ? '■' : '▶')) + '</button>' +
                  '<button type="button" class="cap-btn" data-task-cycle="' + esc(t.id) + '" aria-label="' + esc(t.title + "，当前" + cap.label + "，切换状态") + '" data-state="' + esc(stObj.status) + '" title="点击切换能力归因状态">' + esc(cap.label) + '</button>' +
                '</div>')) +
      '</div>'
    );
  }

  /* ---------- View 2: 50-Day Weekly Schedule ---------- */

  function renderScheduleView(state, m) {
    var filters = [
      { id: "all",     label: "全部主线 (140h)" },
      { id: "lanqiao", label: "蓝桥杯 (" + m.targetByTrack.lanqiao + "h)" },
      { id: "stm32",   label: "STM32 (" + m.targetByTrack.stm32 + "h)" },
      { id: "chengtu", label: "成图 (" + m.targetByTrack.chengtu + "h)" },
      { id: "v2",      label: "V2.0 (" + m.targetByTrack.v2 + "h)" }
    ];

    var hasCurrent = false;
    var weekCards = DATA.weeks.map(function (w) {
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
        planBadges.push("蓝 " + (w.trackPlan.lanqiao + 6) + "h(调配+6)");
        planBadges.push("成 " + w.trackPlan.chengtu + "h");
        planBadges.push("STM32 " + w.trackPlan.stm32 + "h");
        planBadges.push("V2 0h(熔断)");
      } else {
        if (w.trackPlan.lanqiao) planBadges.push("蓝 " + w.trackPlan.lanqiao + "h");
        if (w.trackPlan.chengtu) planBadges.push("成 " + w.trackPlan.chengtu + "h");
        if (w.trackPlan.stm32)   planBadges.push("STM32 " + w.trackPlan.stm32 + "h");
        if (w.trackPlan.v2)      planBadges.push("V2 " + w.trackPlan.v2 + "h" + (m.fuse.v2Unlocked ? "" : "(待放行)"));
      }

      var rawPct = w.plannedHours > 0 ? Math.round((wl.total / w.plannedHours) * 1000) / 10 : 0;
      var barPct = Math.min(100, rawPct);

      var body =
        '<div class="week-body">' +
          (w.plannedHours > 0
            ? '<div class="progress-bar"><div class="progress-fill" style="width:' + barPct + '%;background:var(--primary);"></div></div>'
            : '') +
          '<div class="week-summary-grid">' +
            '<div class="week-summary-box"><div class="week-summary-label">EDA &amp; 成图主线</div>' + esc(w.summary.eda) + '</div>' +
            '<div class="week-summary-box"><div class="week-summary-label">STM32 &amp; V2.0 主线</div>' + esc(w.summary.stm32) + '</div>' +
          '</div>' +
          '<div class="check-list">' +
            tasks.map(function (t) { return renderTaskRow(t, state, m); }).join("") +
          '</div>' +
        '</div>';
      if (phoneScreen.matches) {
        return '<details class="' + cardCls + ' phone-week" data-fold="week-' + esc(w.id) + '"' + (isCurr ? ' open' : '') + '>' +
          '<summary><span>' + esc(w.code) + '<small>' + esc(w.dateLabel) + (isCurr ? ' · 本周' : '') + '</small></span>' +
            '<span>' + (w.plannedHours ? wl.total + ' / ' + w.plannedHours + 'h' : '零强制') + '</span></summary>' +
          '<div class="week-info">' + esc(w.restNote) + (w.milestone ? ' · ' + esc(w.milestone.label) : '') +
            '<br>' + esc(planBadges.join(" · ")) + (wtc.total ? ' · 独立 ' + wtc.done + '/' + wtc.total : '') +
          '</div>' + body + '</details>';
      }
      return (
        '<article class="' + cardCls + '">' +
          '<div class="week-head">' +
            '<div class="week-title-group">' +
              '<span class="week-code">' + esc(w.code) + '</span>' +
              '<span class="badge badge-mono">' + esc(w.dateLabel) + '</span>' +
              '<span class="badge">' + esc(w.restNote) + '</span>' +
              (isCurr ? '<span class="badge badge-primary">当前周</span>' : '') +
              (w.milestone ? '<span class="badge badge-warn">★ ' + esc(w.milestone.label) + '</span>' : '') +
            '</div>' +
            '<div class="field-row">' +
              '<span class="mono" style="font-size:12px;color:var(--ink-subtle);">' + esc(planBadges.join(" · ") || "0h 强制") + '</span>' +
              '<span class="badge badge-mono">学时 ' + wl.total + '/' + w.plannedHours + 'h' + (w.plannedHours > 0 ? (' (' + rawPct + '%)') : '') + '</span>' +
              '<span class="badge badge-mono">' + (wtc.total === 0 ? '零强制' : ('独立 ' + wtc.done + '/' + wtc.total)) + '</span>' +
            '</div>' +
          '</div>' +
          body +
        '</article>'
      );
    }).join("");

    var filterButtons =
      filters.map(function (f) {
        return '<button type="button" class="tab-btn' + (ui.scheduleFilter === f.id ? ' active' : '') + '" data-sched-filter="' + f.id + '">' + esc(f.label) + '</button>';
      }).join("");
    var locate = (hasCurrent ? '<button class="btn btn-secondary btn-sm" data-jump=".week-card.is-current" type="button">定位本周 ↓</button>' : '');
    var progress =
      '<div class="grid-4">' +
        DATA.tracks.slice(0, 4).map(function (tr) {
          var target = m.targetByTrack[tr.id];
          var logged = tr.id === "v2" ? m.v2CountableLogged : m.loggedByTrack[tr.id];
          var pct = target > 0 ? Math.min(100, Math.round((logged / target) * 100)) : 0;
          return (
            '<div class="kpi-tile">' +
              '<div class="kpi-label">' + esc(tr.name) + '</div>' +
              '<div class="kpi-value" style="color:' + tr.color + ';">' + logged + ' <span style="font-size:13px;color:var(--ink-subtle);">/ ' + target + 'h</span></div>' +
              '<div class="progress-bar" style="margin:4px 0;"><div class="progress-fill" style="width:' + pct + '%;background:' + tr.color + ';"></div></div>' +
              '<div class="kpi-foot">' + esc(tr.desc) + '</div>' +
            '</div>'
          );
        }).join("") +
      '</div>';
    var weeks =
      '<div style="display:flex;flex-direction:column;gap:12px;">' + (weekCards || '<div class="empty-state">该主线暂无周任务，可切换到全部主线。</div>') + '</div>';

    if (phoneScreen.matches) {
      var track = filters.find(function (f) { return f.id === ui.scheduleFilter; });
      return renderHeatmapCard(state, m) +
        '<div class="card plan-progress">' + progress + '</div>' +
        '<div class="week-filters">' + phoneFold("week-filter", "按主线筛选 · " + track.label,
          '<div class="filter-tabs">' + filterButtons + '</div>') + locate + '</div>' + weeks;
    }
    return (
      '<div class="view-header">' +
        '<div>' +
          '<div class="eyebrow">五十日规划 · 140H 承诺 + 24H 机动</div>' +
          '<h1 class="view-title">50 天分周执行矩阵 <span class="song-seal" aria-hidden="true">伍拾</span></h1>' +
          '<p class="view-sub">承诺 140h，机动 24h 另计。春节与返校零强制，学时与独立验收分开核算。</p>' +
        '</div>' +
        '<div class="filter-tabs">' +
          locate + filterButtons +
        '</div>' +
      '</div>' +
      progress + renderHeatmapCard(state, m) + weeks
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
    var labels = { objective: "客观题", design: "设计题", project: "工程", datasheet: "数据手册", image: "图片", archive: "压缩包" };
    var papers = [], extras = [], groups = {};
    pack.files.forEach(function (file) {
      var ext = file.name.split(".").pop().toUpperCase();
      if (!/^(PDF|PNG|JPE?G|EPRO|EPRJ2?|ZIP|JSON|TXT)$/.test(ext)) return;
      var paper = file.kind === "objective" || file.kind === "design";
      if (papersOnly && !(paper && ext === "PDF")) return;
      var label = (labels[file.kind] || "资料") + " " + ext;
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
    papers.push('<button type="button" class="btn btn-secondary btn-sm" data-topic-open="' + esc(pack.examId) + '">打开工程目录</button>');
    return '<div class="field-row">' + papers.join("") + '</div>' +
      (extras.length ? '<div class="field-row topic-extras">' + extras.join("") + '</div>' : '');
  }

  function topicToolbar(pack, locked) {
    if (!pack) return "";
    if (locked) {
      return '<div class="topic-tools topic-sealed">' +
        '<span>试题已隐藏，请预留 5 小时独立作答。</span>' +
        '<button type="button" class="btn btn-primary btn-sm" data-topic-unlock="' + esc(pack.examId) +
        '">🔓 确认开启 5h 断网模考（解封试题）</button></div>';
    }
    return '<div class="topic-tools"><div class="field-row topic-heading"><strong>本地真题</strong>' +
      (pack.sealed ? '<button type="button" class="btn btn-ghost btn-sm" data-topic-relock="' + esc(pack.examId) + '">🔒 重新封存</button>' : '') +
      '</div>' + topicButtons(pack, false) + '</div>';
  }

  function topicArchive() {
    var rows = ["extra_13f", "extra_16f", "extra_06f"].map(function (id) {
      var pack = ui.topics[id];
      if (!pack || pack.sealed) return "";
      return '<div class="topic-archive-row"><strong>' + esc(pack.title) + '</strong>' + topicButtons(pack, true) + '</div>';
    }).join("");
    return rows ? '<details class="details-box topic-archive"><summary><span>历届国赛加练归档<span class="topic-years">（13 届 / 16 届专业版 / 6 届）</span></span></summary>' + rows + '</details>' : "";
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
        showToast(result.ok ? "已请求系统打开" + (request.relPath ? "文件" : "目录") : (result.error || "资料打开失败"));
      })
      .catch(function () { showToast("无法连接本地工作台，请检查服务是否运行"); })
      .finally(function () { button.disabled = false; });
  }

  function examFuseBanner(m) {
    var fuseBannerCls = m.fuse.status === "tripped" ? "banner-danger" : (m.fuse.status === "passed" ? "banner-ok" : "banner-warn");
    var fuseMsg = m.fuse.status === "tripped"
      ? ('<strong>🔴 首考熔断已触发（已取消 W6 V2.0 6h）</strong>：' + esc(m.fuse.reasons.join("；")))
      : (m.fuse.status === "passed"
          ? ('<strong>🟢 1/31 首考达标（放行 W6 V2.0 ≤6h）</strong>：6 项核查全过、零硬伤、主体 ≤270 且总计 ≤300min。' + (m.fuse.warnings.length ? (' 注意：' + esc(m.fuse.warnings.join("；"))) : ''))
          : (m.fuse.status === "incomplete"
              ? ('<strong>⚠ 1/31 首考证据不全（暂不放行 V2.0）</strong>：' + esc(m.fuse.reasons.join("；")))
              : '<strong>1/31 首考待考 · V2.0 锁定</strong>。交卷 6 项全过、零硬伤，主体 ≤270min，核查 >0min，合计 ≤300min。客观题 ≥12/15 单独追踪。'));
    return '<div class="banner exam-fuse ' + fuseBannerCls + '"><div>' + fuseMsg + '</div><button class="btn btn-secondary btn-sm" data-goto="feishu" type="button">飞书同步</button></div>';
  }

  function examStatus(ex, rec, m) {
    var totalMin = (Number(rec.bodyMinutes) || 0) + (Number(rec.checkMinutes) || 0);
    var sgCount = ["sg1","sg2","sg3","sg4","sg5","sg6"].filter(function (k) { return !!(rec.submitChecklist && rec.submitChecklist[k]); }).length;
    var hasRisk = rec.hasSubmitFailure || rec.hasMajorRuleError || rec.hasMajorFootprintError;
    return !rec.completed
      ? '<span class="badge">未考</span>'
      : (ex.isFuseGate
          ? '<span class="badge ' + (m.fuse.status === "passed" ? 'badge-success' : (m.fuse.status === "tripped" ? 'badge-danger' : 'badge-warn')) + '">' +
              (m.fuse.status === "passed" ? "首考放行" : (m.fuse.status === "tripped" ? "触发熔断" : "待补用时")) + ' · 交卷' + sgCount + '/6</span>'
          : '<span class="badge ' + (hasRisk || sgCount < 6 ? 'badge-danger' : 'badge-success') + '">' +
              (totalMin > 0 ? (totalMin + 'm · ') : '') + '交卷' + sgCount + '/6</span>');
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
      var rec = state.exams[ex.id];
      var isExp = expandedExam() === ex.id;
      var pack = ex.type === "lanqiao" ? ui.topics[ex.id] : null;
      var locked = pack && pack.sealed && !state.unlockedMocks[ex.id];

      return (
        '<div class="exam-card' + (ex.isFuseGate ? ' is-fuse-gate' : '') + '">' +
          '<div class="card-header exam-head">' +
            '<div class="field-row exam-meta">' +
              '<div class="exam-title">' +
                '<input type="checkbox" aria-label="' + esc(ex.name + '已完成') + '" data-exam-done="' + ex.id + '"' + (rec.completed ? ' checked' : '') + ' style="width:16px;height:16px;accent-color:var(--primary);cursor:pointer;">' +
                '<span style="font-weight:600;color:var(--ink);">' + esc(ex.name) + '</span>' +
                '<span class="badge badge-mono">' + esc(ex.targetDate.slice(5)) + '</span>' +
              '</div>' +
              '<div class="exam-tags">' +
                (pack ? '<span class="badge topic-badge ' + (locked ? 'badge-warn' : 'badge-primary') + '">' +
                  (locked ? '🔒 封存·' : (pack.sealed ? '🔓 已解封·' : '📁 ')) + esc(topicEdition(pack)) + '</span>' : '') +
                (ex.isFuseGate ? '<span class="badge badge-warn">唯一熔断门禁</span>' : '<span class="badge">' + esc(ex.kind) + '</span>') +
              '</div>' +
            '</div>' +
            '<div class="field-row exam-actions">' +
              examStatus(ex, rec, m) +
              '<button type="button" class="btn btn-secondary btn-sm" data-expand-exam="' + ex.id + '" aria-expanded="' + isExp + '">' +
                (isExp ? '收起' : (pack ? '真题与复盘' : '录入/复盘')) + '</button>' +
            '</div>' +
          '</div>' +

          (isExp ? (
            '<div class="exam-editor">' +
              topicToolbar(pack, locked) +
              '<div class="exam-inputs">' +
                '<label class="field-group">' +
                  '<span class="field-label">实考日期（目标 ' + esc(ex.targetDate.slice(5)) + '）</span>' +
                  '<input type="date" class="input input-sm mono" data-exam-field="' + ex.id + ':date" value="' + esc(rec.date || "") + '">' +
                '</label>' +
                '<label class="field-group">' +
                  '<span class="field-label">主体 (min) ' + (ex.type === "lanqiao" ? "≤270" : "≤150") + '</span>' +
                  '<input type="number" min="0" max="400" class="input input-sm mono" data-exam-field="' + ex.id + ':bodyMinutes" value="' + esc(rec.bodyMinutes == null ? "" : rec.bodyMinutes) + '" placeholder="必填>0">' +
                '</label>' +
                '<label class="field-group">' +
                  '<span class="field-label">核查 (min) 建议 ≤30</span>' +
                  '<input type="number" min="0" max="120" class="input input-sm mono" data-exam-field="' + ex.id + ':checkMinutes" value="' + esc(rec.checkMinutes == null ? "" : rec.checkMinutes) + '" placeholder="必填>0">' +
                '</label>' +
                '<label class="field-group">' +
                  '<span class="field-label">' + (ex.type === "lanqiao" ? "客观题 /15 · 目标 ≥12" : "成图自评(分, 仅本地)") + '</span>' +
                  '<input type="number" min="0" max="' + (ex.type === "lanqiao" ? "15" : "100") + '" class="input input-sm mono" data-exam-field="' + ex.id + ':objectiveScore" value="' + esc(rec.objectiveScore == null ? "" : rec.objectiveScore) + '" placeholder="' + (ex.type === "lanqiao" ? "0-15" : "0-100") + '">' +
                '</label>' +
              '</div>' +

              '<div class="field-row exam-flags">' +
                '<label class="badge" style="cursor:pointer;"><input type="checkbox" data-exam-flag="' + ex.id + ':hasSubmitFailure"' + (rec.hasSubmitFailure ? ' checked' : '') + '> 交卷失败（第14条）</label>' +
                '<label class="badge" style="cursor:pointer;"><input type="checkbox" data-exam-flag="' + ex.id + ':hasMajorRuleError"' + (rec.hasMajorRuleError ? ' checked' : '') + '> 重大设计规则错</label>' +
                '<label class="badge" style="cursor:pointer;"><input type="checkbox" data-exam-flag="' + ex.id + ':hasMajorFootprintError"' + (rec.hasMajorFootprintError ? ' checked' : '') + '> 重大封装/机械错</label>' +
                '<label class="badge" style="cursor:pointer;"><input type="checkbox" data-exam-flag="' + ex.id + ':nextDayFixed"' + (rec.nextDayFixed ? ' checked' : '') + '> 次日独立修完失分项</label>' +
              '</div>' +

              '<div>' +
                '<div class="field-label" style="margin-bottom:5px;">本题交卷 6 项核查（需全部通过，云端 3 项汇总不回填）</div>' +
                '<div class="field-row exam-checks">' +
                  DATA.submitGuardSteps.map(function (s) {
                    var on = !!(rec.submitChecklist && rec.submitChecklist[s.id]);
                    return '<label class="badge ' + (on ? 'badge-success' : '') + '" style="cursor:pointer;"><input type="checkbox" data-exam-sg="' + ex.id + ':' + s.id + '"' + (on ? ' checked' : '') + '> ' + esc(s.title) + '</label>';
                  }).join("") +
                '</div>' +
              '</div>' +

              '<div class="field-group">' +
                '<label class="field-label">次日复盘与失分修正记录</label>' +
                '<textarea class="textarea" aria-label="复盘与失分修正" data-exam-field="' + ex.id + ':notes" placeholder="记录哪一步最耗时间、漏了什么规则、第二天是否已独立修正…">' + esc(rec.notes) + '</textarea>' +
              '</div>' +
            '</div>'
          ) : '') +
        '</div>'
      );
    }).join("");

    var filteredMistakes = state.mistakes.filter(function (mk) {
      return ui.mistakeFilter === "all" || mk.topicId === ui.mistakeFilter;
    });

    var strategy =
      '<div class="header-controls">' +
        '<label class="field-label" for="select-fuse-override">熔断策略</label>' +
        '<select id="select-fuse-override" class="select select-sm">' +
          '<option value="auto"' + (state.fuseOverride === "auto" ? " selected" : "") + '>自动按 1/31 首考实证判定</option>' +
          '<option value="force_trip"' + (state.fuseOverride === "force_trip" ? " selected" : "") + '>手动从严熔断（强制取消 V2.0 6h）</option>' +
        '</select>' +
      '</div>';
    var papers =
      '<section class="exam-list">' +
        '<div class="card-header exam-tools">' +
          '<h2 class="card-title">' + (phoneScreen.matches ? '勾选已考' : '真题与模考') + ' <span class="badge badge-mono">' +
            m.examsDone + ' / ' + m.examsTotal + (phoneScreen.matches ? '' : ' 完成') + '</span></h2>' +
          '<div class="field-row">' +
            '<button type="button" class="btn btn-secondary btn-sm" data-jump-exam="ex_m1">模考 1</button>' +
            '<button type="button" class="btn btn-secondary btn-sm" data-jump-exam="ex_m2">模考 2</button>' +
            '<button type="button" class="btn btn-ghost btn-sm" data-jump=".submit-guard">交卷核查</button>' +
            '<button type="button" class="btn btn-ghost btn-sm" data-jump=".mistakes">错题本</button>' +
          '</div>' +
        '</div>' +
        examListHtml +
      '</section>';
    var guard =
      '<section class="card submit-guard" style="align-self:start;border-color:' + (qsgDone === 6 ? 'var(--success-border)' : 'var(--danger-border)') + ';">' +
        '<div class="card-header">' +
          '<h2 class="card-title" style="color:' + (qsgDone === 6 ? 'var(--success-text)' : 'var(--danger-text)') + ';">⚠ 第 14 条防零分交卷核查</h2>' +
          '<button id="btn-reset-qsg" class="btn btn-ghost btn-sm" type="button">重置</button>' +
        '</div>' +
        '<p class="card-sub" style="margin:-6px 0 10px;">每套题必留最后 30 分钟逐条钩清，6/6 全亮绿方可交卷。</p>' +
        '<div class="check-list">' +
          DATA.submitGuardSteps.map(function (s) {
            var on = !!qsg[s.id];
            return (
              '<label class="check-item' + (on ? ' is-done' : '') + '" style="cursor:pointer;">' +
                '<input type="checkbox" data-qsg-id="' + s.id + '"' + (on ? ' checked' : '') + '>' +
                '<div class="check-body">' +
                  '<div class="check-title">' + esc(s.title) + '</div>' +
                  '<div class="check-desc">' + esc(s.desc) + '</div>' +
                '</div>' +
              '</label>'
            );
          }).join("") +
        '</div>' +
        '<div style="margin-top:12px;">' +
          (qsgDone === 6
            ? '<div class="banner banner-ok" style="padding:8px 12px;">✓ 6/6 核查闭环 · 准予提交！</div>'
            : '<div class="banner banner-danger" style="padding:8px 12px;">未完成核查（' + qsgDone + '/6）· 严禁直接交卷</div>') +
        '</div>' +
      '</section>';
    var rubric =
      '<section class="card">' +
        '<div class="card-header">' +
          '<h2 class="card-title">蓝桥杯 V4 官方大纲 6 大 P0 考点（含 2 处电路纠偏）</h2>' +
          '<span class="card-sub">点击右上掌握度标签循环切换</span>' +
        '</div>' +
        '<div class="grid-3">' +
          DATA.rubricTopics.map(function (r) {
            var lv = state.rubricMastery[r.id] || "unread";
            var lvLabel = lv === "mastered" ? "已熟练" : (lv === "reviewed" ? "一轮过" : "未看");
            var lvCls = lv === "mastered" ? "badge-success" : (lv === "reviewed" ? "badge-primary" : "");
            return (
              '<div class="rubric-card">' +
                '<div class="card-header" style="margin-bottom:0;">' +
                  '<span style="font-weight:600;font-size:13.5px;">' + esc(r.num + ". " + r.title) + '</span>' +
                  '<button type="button" class="badge ' + lvCls + '" data-rubric-cycle="' + r.id + '" style="cursor:pointer;">' + lvLabel + '</button>' +
                '</div>' +
                '<div style="font-size:12.5px;color:var(--ink-muted);line-height:1.5;">' + esc(r.points) + '</div>' +
                (r.correction ? '<div class="rubric-correction">' + esc(r.correction) + '</div>' : '') +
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
      '</div>';
    var mistakes =
      '<section class="card mistakes">' +
        '<div class="card-header">' +
          '<h2 class="card-title">' + (phoneScreen.matches ? '错题本' : '客观题 &amp; 画板失分错题本') +
            ' <span class="badge badge-mono">' + state.mistakes.length + ' 条</span></h2>' +
          (phoneScreen.matches ? phoneFold("mistake-filter", ui.mistakeFilter === "all" ? "按考点筛选" : "筛选 · " + TOPIC_ID_TO_LABEL[ui.mistakeFilter], mistakeFilters) : mistakeFilters) +
        '</div>' +
        '<div class="field-row mistake-fields" style="margin-bottom:12px;">' +
          '<select id="mk-topic" aria-label="错题分类" class="select select-sm">' +
            DATA.rubricTopics.map(function (r) {
              return '<option value="' + r.id + '">' + esc(r.num + ". " + r.title) + '</option>';
            }).join("") +
          '</select>' +
          '<input id="mk-title" aria-label="错题考点" class="input input-sm" type="text" placeholder="错题考点（如比较器误套虚短）">' +
          '<input id="mk-reason" aria-label="防错结论" class="input input-sm" type="text" placeholder="防错结论 / 下次具体怎么做">' +
          '<button id="btn-add-mistake" class="btn btn-primary btn-sm" type="button">加入错题本</button>' +
        '</div>' +
        (filteredMistakes.length === 0
          ? (isPhoneClient() ? '<div class="empty-state">暂无错题，记下第一道易错题吧。</div>' : '<div class="empty-state">该分类暂无错题。可在上方记录，或从飞书拉取手机错题。</div>')
          : '<div class="check-list">' + filteredMistakes.map(function (mk) {
              var topic = DATA.rubricTopics.filter(function (r) { return r.id === mk.topicId; })[0];
              var topicTxt = topic ? (topic.num + "." + topic.title) : (mk.rawTopic ? ("待核:" + mk.rawTopic) : "待核对分类");
              return (
                '<div class="check-item' + (mk.mastered ? ' is-done' : '') + '">' +
                  '<input type="checkbox" aria-label="' + esc("已掌握 " + mk.title) + '" data-mk-toggle="' + esc(mk.id) + '"' + (mk.mastered ? ' checked' : '') + '>' +
                  '<div class="check-body">' +
                    '<div class="check-title">' +
                      '<span class="badge ' + (topic ? '' : 'badge-warn') + '" style="margin-right:6px;">' + esc(topicTxt) + '</span>' +
                      esc(mk.title) +
                    '</div>' +
                    (mk.reason ? '<div class="check-desc">防错结论：' + esc(mk.reason) + '</div>' : '') +
                  '</div>' +
                  '<button class="btn btn-ghost btn-sm" data-mk-del="' + esc(mk.id) + '" type="button" title="仅删除本地记录">✕</button>' +
                '</div>'
              );
            }).join("") + '</div>') +
      '</section>';

    if (phoneScreen.matches) {
      var gate = phoneFold("fuse", "1/31 熔断规则 · " + fuseLabel(m), strategy + examFuseBanner(m));
      return phonePanels("考场功能", ui.phonePanel.exams || "papers", [
        { id: "papers", label: "真题模考", html: gate + papers + topicArchive() },
        { id: "mistakes", label: "错题本", html: mistakes + phoneFold("rubric", "蓝桥六大考点与掌握度", rubric) },
        { id: "guard", label: "交卷核查", html: guard }
      ]);
    }
    return (
      '<div class="view-header">' +
        '<div>' +
          '<div class="eyebrow">闭卷实战 · LANQIAO EDA · 成图 180min</div>' +
          '<h1 class="view-title">考场与模考 <span class="song-seal" aria-hidden="true">试剑</span></h1>' +
          '<p class="view-sub">第 18 届蓝桥杯 · 嘉立创 EDA Pro V4 · 客观题 15%（不定项零/满分）· 设计题 85% 机阅与人工复核</p>' +
        '</div>' +
        strategy +
      '</div>' +
      examFuseBanner(m) +
      '<div class="grid-65">' + papers + guard + '</div>' +
      rubric + mistakes + topicArchive()
    );
  }

  /* ---------- View 4: V2.0 6h Pre-Research ---------- */

  function renderV2View(state, m) {
    var doneCount = DATA.v2Tasks.filter(function (t) { return !!(state.v2Tasks[t.id] && state.v2Tasks[t.id].done); }).length;
    var locked = !m.fuse.v2Unlocked;
    var canLogMore = m.fuse.v2Unlocked && m.v2Remaining > 0;

    return (
      '<div class="view-header">' +
        '<div>' +
          '<div class="eyebrow">熔断控时 · STM32F407VGT6 · 全局上限 ≤6H</div>' +
          '<h1 class="view-title">V2.0 寒假 6h 工程预研台 <span class="song-seal" aria-hidden="true">格物</span></h1>' +
          '<p class="view-sub">取消寒假整板交付与 3 月全月投板焊调 · 只做关键风险闭环与单模块独立吃透 · 4/11 蓝桥后再重评投板</p>' +
        '</div>' +
        '<div class="header-controls">' +
          '<span class="badge ' + (m.v2OverCap > 0 ? 'badge-danger' : 'badge-warn') + ' badge-mono">实投 ' + m.v2RawLogged + 'h · 计入 ' + m.v2CountableLogged + '/6h · 剩 ' + m.v2Remaining + 'h</span>' +
          '<span class="badge badge-mono">完成 ' + doneCount + ' / ' + DATA.v2Tasks.length + '</span>' +
        '</div>' +
      '</div>' +

      (phoneScreen.matches
        ? '<div class="banner ' + (m.fuse.v2Cancelled ? 'banner-danger' : (locked ? 'banner-warn' : 'banner-ok')) + '">' +
            '<div><strong>V2.0 ' + esc(fuseLabel(m)) + '</strong> · ' +
              (m.fuse.v2Cancelled ? '预研已取消' : (locked ? '暂不能记学时或勾选任务' : '仅限 W6，总计不超过 6h')) +
              '<br>3/1–4/11 禁投板焊调，不买尾货。</div>' +
            (locked ? '<button class="btn btn-secondary btn-sm" data-jump-exam="ex_m1" type="button">查看首考</button>' : '') +
          '</div>'
        : (m.fuse.v2Cancelled
        ? '<div class="banner banner-danger"><div><strong>🔴 首考熔断锁定</strong>：1/31 模考 1 未过线，已取消 V2.0 6h 配额并禁止新增计划内预研投入与完成声明。</div><button class="btn btn-secondary btn-sm" data-goto="exams" type="button">去考场页查看</button></div>'
        : (!m.fuse.v2Unlocked
            ? '<div class="banner banner-warn"><div><strong>🔒 待 1/31 蓝桥首考放行</strong>：首考未完成或缺少用时证据前，禁止提前消耗 V2.0 配额或标记完成；3/1–4/11 全期禁投板焊调、不买尾货。</div><button class="btn btn-secondary btn-sm" data-goto="exams" type="button">去录入首考</button></div>'
            : '<div class="banner banner-ok"><div><strong>🟢 首考已放行 · W6 可用额度 ' + m.v2Remaining + ' / 6.0h</strong>：三条红线仍有效——① 寒假全局严控 ≤6h，不产整板 Gerber；② 不提前买淘宝尾货；③ <strong>3/1–4/11 全期严禁投板焊调</strong>。</div></div>'))) +

      (m.v2OverCap > 0 ? '<div class="banner banner-danger"><div><strong>⚠ 已超出 6.0h 全局硬上限（实投 ' + m.v2RawLogged + 'h，超限 +' + m.v2OverCap + 'h）</strong>：已锁定新增 V2.0 学时，原始流水保留留痕，请把精力拉回蓝桥杯与 STM32！</div></div>' : '') +

      '<div class="card">' +
        '<div class="card-header">' +
          '<h2 class="card-title">W6 预研任务 · 5 项共 6h</h2>' +
          '<span class="card-sub">若连 1 个 Buck 模块都无法脱 AI 讲清，就继续吃透该模块，不要机械连整板</span>' +
        '</div>' +
        '<div class="check-list">' +
          DATA.v2Tasks.map(function (t, idx) {
            var rec = state.v2Tasks[t.id] || { done: false, note: "" };
            return (
              '<div class="check-item' + (rec.done ? ' is-done' : '') + (m.fuse.v2Cancelled ? ' is-cancelled' : '') + '" style="flex-direction:column;gap:8px;">' +
                '<div style="display:flex;align-items:flex-start;justify-content:space-between;gap:10px;width:100%;">' +
                  '<label style="display:flex;align-items:flex-start;gap:10px;cursor:pointer;flex:1;min-width:0;">' +
                    '<input type="checkbox" data-v2-done="' + t.id + '"' + (rec.done ? ' checked' : '') + (locked ? ' disabled' : '') + '>' +
                    '<div class="check-body">' +
                      '<div class="check-title">' + '①②③④⑤'.charAt(idx) + ' ' + esc(t.title) + ' <span class="badge badge-mono" style="margin-left:6px;">预算 ' + t.hours + 'h</span></div>' +
                      (phoneScreen.matches ? '' : '<div class="check-desc">' + esc(t.detail) + '</div>') +
                    '</div>' +
                  '</label>' +
                  (canLogMore
                    ? '<button class="btn btn-secondary btn-sm" data-v2-quicklog="' + t.id + '" data-v2-hours="0.5" type="button">+0.5h</button>'
                    : '') +
                '</div>' +
                foldOnPhone("risk-" + t.id, rec.note ? "查看核查结论" : "核查要点与记录",
                  (phoneScreen.matches ? '<p class="check-desc">' + esc(t.detail) + '</p>' : '') +
                  '<textarea class="textarea" style="min-height:52px;" aria-label="' + esc(t.title + '核查结论') + '" data-v2-note="' + t.id + '" placeholder="记录核查结论（例：已核清 §3.1/§8 矛盾改法；已脱离 AI 手算 TPS54302 88.7k/12k 反馈分压…）"' + (m.fuse.v2Cancelled ? ' disabled' : '') + '>' + esc(rec.note) + '</textarea>') +
              '</div>'
            );
          }).join("") +
        '</div>' +
      '</div>' +

      foldOnPhone("specs", "投板前必须核对的硬件规格",
        '<div class="card card-compact">' +
          '<div class="card-header">' +
            '<h2 class="card-title">待闭环硬件规格矛盾速查</h2>' +
            '<span class="badge badge-danger">投板前必闭合</span>' +
          '</div>' +
          '<div class="table-wrap">' +
            '<table class="data-table">' +
              '<thead><tr><th>位置</th><th>现状冲突</th><th>预研核对结论要求</th></tr></thead>' +
              '<tbody>' +
                '<tr><td class="mono">§1 L39 / §5.1 L272</td><td>已定型为 ¥0 3P 短接拔销（J_STOP），替代蘑菇头急停与钥匙</td><td>统一保留安全拔销口径，避免新旧两套机械件混写</td></tr>' +
                '<tr><td class="mono">§3.1 L111 / §8 L358</td><td>仍残留“串接 NC 急停 + RUN 钥匙 + 动力硬停辅助触点”与“测拔钥匙/硬停”</td><td>明确区分：拔销仅切断逻辑许可（撤扭矩滑行），不物理切断电机动力母线</td></tr>' +
                '<tr><td class="mono">§7.1 L327–332</td><td>保留 5 项发板前实物放行项（真车架/驱动睡眠态/开关孔距/CubeMX/制造包）</td><td>3/1–3/7 回车队仅核平台是否真用 F407，3 月全月禁投板，4/12 后重评</td></tr>' +
              '</tbody>' +
            '</table>' +
          '</div>' +
        '</div>')
    );
  }

  /* ---------- View 5: 2027 Annual Roadmap & GPA Redline ---------- */

  function renderRoadmapView(state, m) {
    var gpaObj = DATA.gpaLevels.filter(function (g) { return g.id === state.gpaLevel; })[0] || DATA.gpaLevels[0];
    var dec = state.summerDecision;
    var mwDone = DATA.marchWeek1Checklist.filter(function (x) { return !!state.marchWeek1[x.id]; }).length;

    return (
      '<div class="view-header">' +
        '<div>' +
          '<div class="eyebrow">全年赛程 · 路线 B 修订版 · GPA 红线</div>' +
          '<h1 class="view-title">全年赛程与 GPA 红线 <span class="song-seal" aria-hidden="true">宏图</span></h1>' +
          '<p class="view-sub">推免硬底线（2026 细则口径）：零挂科/补考重修 + 四级 ≥425 + 均学分绩前 50%（同级别省奖不叠加，GPA 永远排第一）</p>' +
        '</div>' +
        '<div class="header-controls">' +
          '<span class="badge ' + (gpaObj.tone === "ok" ? "badge-success" : (gpaObj.tone === "warn" ? "badge-warn" : "badge-danger")) + '">当前竞赛上限：' + esc(gpaObj.cap) + '</span>' +
          (phoneScreen.matches ? '<button type="button" class="btn btn-secondary btn-sm" data-jump=".gpa-option.selected">调整竞赛上限 ↓</button>' : '') +
        '</div>' +
      '</div>' +

      '<section>' +
        '<div class="card-header" style="margin-bottom:10px;">' +
          '<h2 class="card-title">2027 六阶段赛程</h2><span class="card-sub">核验于 2026-12-26，未发赛程以当年官方通知为准</span>' +
        '</div>' +
        '<div class="timeline-grid">' +
          DATA.annualPhases.map(function (p, idx) {
            var badgeCls = p.tone === "red" ? "badge-danger" : (p.tone === "blue" ? "badge-primary" : (p.tone === "amber" ? "badge-warn" : ""));
            var steps =
              '<ul class="phase-bullets">' +
                p.bullets.map(function (b) { return '<li>' + esc(b) + '</li>'; }).join("") +
              '</ul>';
            if (phoneScreen.matches) return phoneFold("phase-" + idx, p.period + " · " + p.title,
              '<span class="badge ' + badgeCls + '">' + esc(p.tag) + '</span>' + steps);
            return (
              '<div class="phase-card tone-' + p.tone + '">' +
                '<div class="field-row" style="justify-content:space-between;">' +
                  '<span class="mono" style="font-size:12px;font-weight:600;color:var(--ink);">' + esc(p.period) + '</span>' +
                  '<span class="badge ' + badgeCls + '">' + esc(p.tag) + '</span>' +
                '</div>' +
                '<div style="font-size:14px;font-weight:600;color:var(--ink);">' + esc(p.title) + '</div>' +
                steps +
              '</div>'
            );
          }).join("") +
        '</div>' +
      '</section>' +

      '<div class="grid-2">' +
        '<section class="card">' +
          '<div class="card-header">' +
            '<h2 class="card-title">开学 GPA 保护红线（个人自管）</h2>' +
            '<span class="badge badge-mono">均学分绩权重 1.0</span>' +
          '</div>' +
          (phoneScreen.matches ? '<p class="card-sub">按 2026 细则，零挂科、无补考重修，四级 ≥425，均学分绩前 50%。</p>' : '') +
          '<div class="check-list" style="margin-bottom:12px;">' +
            DATA.gpaLevels.map(function (g) {
              var sel = state.gpaLevel === g.id;
              var bCls = g.tone === "ok" ? "badge-success" : (g.tone === "warn" ? "badge-warn" : "badge-danger");
              return (
                '<button type="button" class="gpa-option' + (sel ? ' selected' : '') + '" data-gpa-level="' + g.id + '">' +
                  '<span>' + esc(g.label) + '</span>' +
                  '<span class="badge ' + bCls + '">' + esc(g.cap) + '</span>' +
                '</button>'
              );
            }).join("") +
          '</div>' +
          '<div class="banner ' + (gpaObj.tone === "ok" ? "banner-ok" : (gpaObj.tone === "warn" ? "banner-warn" : "banner-danger")) + '">' +
            '<div><strong>当前执行指令：</strong>' + esc(gpaObj.action) + '</div>' +
          '</div>' +
        '</section>' +

        foldOnPhone("summer", "开学核查与暑期方向 · " + mwDone + "/" + DATA.marchWeek1Checklist.length,
          '<section class="card">' +
            '<div class="card-header">' +
              '<h2 class="card-title">3 月首周核查 &amp; 暑期单一重线拍板</h2>' +
              '<span class="badge badge-mono">' + mwDone + '/' + DATA.marchWeek1Checklist.length + '</span>' +
            '</div>' +
            '<div class="check-list" style="margin-bottom:12px;">' +
              DATA.marchWeek1Checklist.map(function (item) {
                var on = !!state.marchWeek1[item.id];
                return (
                  '<label class="check-item' + (on ? ' is-done' : '') + '" style="cursor:pointer;">' +
                    '<input type="checkbox" data-mw-id="' + item.id + '"' + (on ? ' checked' : '') + '>' +
                    '<div class="check-body"><div class="check-title" style="font-size:12.5px;">' + esc(item.text) + '</div></div>' +
                  '</label>'
                );
              }).join("") +
            '</div>' +
            '<div class="divider"></div>' +
            '<div class="grid-2" style="margin-top:10px;gap:8px;">' +
              '<div class="field-group">' +
                '<label for="dec-stage" class="field-label">暑期主线状态（3月底初定/4月底锁）</label>' +
                '<select id="dec-stage" class="select select-sm">' +
                  '<option value="undecided"' + (dec.stage === "undecided" ? " selected" : "") + '>寒假暂不定死（只打共通底座）</option>' +
                  '<option value="preliminary"' + (dec.stage === "preliminary" ? " selected" : "") + '>3 月底已初定方向</option>' +
                  '<option value="locked"' + (dec.stage === "locked" ? " selected" : "") + '>4 月底已锁定暑期唯一重线</option>' +
                '</select>' +
              '</div>' +
              '<div class="field-group">' +
                '<label for="dec-choice" class="field-label">暑期唯一重型团队主线</label>' +
                '<select id="dec-choice" class="select select-sm">' +
                  '<option value=""' + (dec.choice === "" ? " selected" : "") + '>待 3–4 月核实后选择</option>' +
                  '<option value="smartcar"' + (dec.choice === "smartcar" ? " selected" : "") + '>全国大学生智能汽车竞赛（第22届）</option>' +
                  '<option value="nuedc"' + (dec.choice === "nuedc" ? " selected" : "") + '>全国大学生电子设计竞赛（国赛大年）</option>' +
                '</select>' +
              '</div>' +
            '</div>' +
            '<div class="field-group" style="margin-top:8px;">' +
              '<label for="dec-v2" class="field-label">4/12 蓝桥后 V2.0 投板重评结论</label>' +
              '<select id="dec-v2" class="select select-sm">' +
                '<option value="pending"' + (dec.v2AfterApril === "pending" ? " selected" : "") + '>3/1–4/11 全期禁投板，4/12 后再重评</option>' +
                '<option value="approve"' + (dec.v2AfterApril === "approve" ? " selected" : "") + '>4/12 后重评通过：启动补齐放行项与投板</option>' +
                '<option value="defer_summer"' + (dec.v2AfterApril === "defer_summer" ? " selected" : "") + '>保护成图/国赛/期末，推迟至暑假集中做整板</option>' +
              '</select>' +
            '</div>' +
            '<div class="field-group" style="margin-top:8px;">' +
              '<label for="dec-note" class="field-label">组队 / 车队组别核查备注</label>' +
              '<textarea id="dec-note" class="textarea" style="min-height:54px;" placeholder="记录车队 22 届组别、指导老师反馈、电赛队友情况…">' + esc(dec.note) + '</textarea>' +
            '</div>' +
          '</section>') +
      '</div>' +

      foldOnPhone("rules", "寒假与三月的取舍",
        '<div class="grid-2">' +
          '<section class="card">' +
            '<div class="card-header"><h2 class="card-title" style="color:var(--danger-text);">✕ 寒假果断砍掉的事（防贪多烂尾）</h2></div>' +
            '<ul class="phase-bullets">' +
              DATA.subtractionRules.winterDrop.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join("") +
            '</ul>' +
          '</section>' +
          '<section class="card">' +
            '<div class="card-header"><h2 class="card-title" style="color:var(--danger-text);">✕ 3 月全期禁止的事（保蓝桥与 GPA）</h2></div>' +
            '<ul class="phase-bullets">' +
              DATA.subtractionRules.marchDrop.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join("") +
            '</ul>' +
          '</section>' +
        '</div>')
    );
  }

  /* ---------- View 6: Feishu 6-Table Sync First, Report Push Second ---------- */

  function buildFeishuReport(kind, state, m) {
    var w = m.currentWeek;
    var noteObj = state.dailyNotes[m.effDate] || { win: "", blocker: "" };
    var tb = m.todayBreakdown;
    var fuseText = m.fuse.status === "tripped" ? "🔴 已熔断（V2.0 6h 取消）"
      : (m.fuse.status === "passed" ? "🟢 已放行 V2.0 (≤6h)"
      : (m.fuse.status === "incomplete" ? "⚠ 首考缺用时证据（未放行）" : "⏳ 待 1/31 首考判定"));

    if (kind === "fuse") {
      var m1 = state.exams.ex_m1;
      var totalMin = (Number(m1.bodyMinutes) || 0) + (Number(m1.checkMinutes) || 0);
      var color = m.fuse.status === "tripped" ? "red" : (m.fuse.status === "passed" ? "green" : "orange");
      var lines = [
        "**判定结果**：" + fuseText,
        "**1/31 蓝桥模考 1 证据**：主体 `" + (m1.bodyMinutes == null ? "-" : m1.bodyMinutes) + "m` + 核查 `" + (m1.checkMinutes == null ? "-" : m1.checkMinutes) + "m`（合计 `" + totalMin + "m`）｜客观 `" + (m1.objectiveScore == null ? "-" : m1.objectiveScore) + "/15`｜交卷 6 项 `" + m.fuse.submitCount + "/6`",
        "**当前 140h 分配**：蓝桥 `" + m.targetByTrack.lanqiao + "h` · STM32 `" + m.targetByTrack.stm32 + "h` · 成图 `" + m.targetByTrack.chengtu + "h` · V2.0 `" + m.targetByTrack.v2 + "h`"
      ];
      if (m.fuse.reasons.length) lines.push("**说明**：" + m.fuse.reasons.join("；"));
      if (m1.notes) lines.push("**模考复盘**：" + m1.notes);
      return {
        title: (m.fuse.status === "tripped" ? "🔴 寒假首考熔断告警" : "📋 1/31 蓝桥首考判定") + " · " + m.effDate,
        templateColor: color,
        markdown: lines.join("\n")
      };
    }

    if (kind === "weekly") {
      var wl = m.loggedByWeek[w.id];
      var wtc = m.weekTaskCounts[w.id] || { done: 0, total: 0 };
      var taskLines = w.tasks.map(function (t) {
        var st = (state.tasks[t.id] && state.tasks[t.id].status) || "todo";
        return (st === "independent" ? "✅" : "▫️") + " [" + getCapMeta(st).label + "] " + t.title;
      });
      return {
        title: "📅 " + w.code + " 阶段周报（" + w.dateLabel + "）",
        templateColor: "blue",
        markdown: [
          "**本周合格学时**：`" + wl.total + " / " + w.plannedHours + "h`（机动 `" + wl.buffer + "h`）｜ **本周独立验收**：`" + wtc.done + "/" + wtc.total + "`",
          "**140h 总进度**：`" + m.committedLogged + " / 140h (" + m.committedPct + "%)` ｜ **24h 机动剩**：`" + m.bufferRemaining + "h` ｜ **熔断**：" + fuseText,
          "**本周任务（仅独立完成打勾）**：\n" + taskLines.join("\n")
        ].join("\n")
      };
    }

    return {
      title: "⚡ 寒假执行战报 · " + m.effDate + " (" + m.phaseInfo.label + ")",
      templateColor: m.fuse.status === "tripped" ? "red" : "indigo",
      markdown: [
        "**日期与阶段**：`" + m.effDate + "` · `" + m.phaseInfo.label + "`（距 4/11 蓝桥省赛 `" + m.daysToLanqiao + "` 天）",
        "**今日投入**：合格 `" + tb.committed + "h` · 机动 `" + tb.buffer + "h` ｜ **140h 总进度**：`" + m.committedLogged + "/140h (" + m.committedPct + "%)` ｜ **机动剩**：`" + m.bufferRemaining + "h`",
        "**四线明细**：蓝桥 `" + m.loggedByTrack.lanqiao + "/" + m.targetByTrack.lanqiao + "h` · STM32 `" + m.loggedByTrack.stm32 + "/" + m.targetByTrack.stm32 + "h` · 成图 `" + m.loggedByTrack.chengtu + "/" + m.targetByTrack.chengtu + "h` · V2 计入 `" + m.v2CountableLogged + "/" + m.targetByTrack.v2 + "h`",
        "**独立验收门禁**：`" + m.doneTasks + "/" + m.totalTasks + "` ｜ **首考熔断**：" + fuseText,
        "**今日跑通/收获**：" + (noteObj.win || "（尚未填写）"),
        "**今日卡点/明日接手**：" + (noteObj.blocker || "（无阻塞）")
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
      ? sortedTracks.slice(0, 2).map(function (tid) { return getTrackMeta(tid).name; }).join(" + ")
      : ((m.currentWeek && m.currentWeek.trackPlan)
          ? Object.keys(m.currentWeek.trackPlan).filter(function (k) { return m.currentWeek.trackPlan[k] > 0; }).slice(0, 2).map(function (k) { return getTrackMeta(k).short; }).join(" / ") || "综合推进"
          : "综合推进");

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
    if (isPhoneClient()) {
      return '<div class="team-card-title"><span>' + esc(team.memberName || "待填昵称") + ' · ' + esc(team.date) +
        '</span><strong>' + team.effectiveHours + ' h</strong></div>' +
        '<div class="team-card-row"><span>主线</span><b>' + esc(team.mainTrack || "综合推进") + '</b></div>' +
        '<div class="team-card-row"><span>完成</span><b>' + esc(team.completedSummary || "今日按计划推进中") + '</b></div>' +
        '<div class="team-card-row"><span>卡点</span><b>' + esc(team.blocker || "暂无阻塞") + '</b></div>';
    }
    return (
      '<div class="team-card-title">📌 队友学习进度同步 · ' + esc(team.memberName || "（请先填成员昵称）") + '（' + esc(team.date) + '）</div>' +
      '<div class="team-card-meta">' +
        '<span>主线方向：<strong>' + esc(team.mainTrack || "综合推进") + '</strong></span>' +
        '<span>今日有效学时：<strong class="mono">' + team.effectiveHours + ' h</strong></span>' +
      '</div>' +
      '<div class="team-card-row"><strong>今日完成摘要：</strong>' + esc(team.completedSummary || "今日按计划推进中") + '</div>' +
      '<div class="team-card-row"><strong>当前卡点：</strong>' + esc(team.blocker || "暂无阻塞") + '</div>' +
      '<div class="team-card-note">单向脱敏同步预览 · 不含个人错题本、首考熔断细节、个人 6 表链接与本地文件路径</div>'
    );
  }

  function renderFeishuView(state, m) {
    var fs = ui.feishu;
    var cfg = fs.config || {};
    var cfgTeam = cfg.team || {};
    var rep = buildFeishuReport(ui.feishuReportKind, state, m);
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

    var teamFields =
      '<div class="grid-2" style="gap:10px;margin-bottom:10px;">' +
        '<div class="field-group">' +
          '<label class="field-label" for="team-member-name">成员昵称（必填）</label>' +
          '<input id="team-member-name" class="input input-sm" type="text" maxlength="32" placeholder="例：阿明 / 硬件组-小王" value="' + esc(team.memberName) + '">' +
        '</div>' +
        '<div class="field-group">' +
          '<label class="field-label" for="team-main-track">今日主线（可调整）</label>' +
          '<input id="team-main-track" class="input input-sm" type="text" maxlength="48" value="' + esc(team.mainTrack) + '">' +
        '</div>' +
      '</div>' +

      '<div class="grid-2" style="gap:10px;margin-bottom:10px;">' +
        '<div class="field-group">' +
          '<label class="field-label" for="team-summary">完成摘要（默认按计划推进）</label>' +
          '<textarea id="team-summary" class="textarea" style="min-height:68px;" maxlength="360" placeholder="例：完成第 2 套蓝桥真题交卷核查 + 串口控制 PWM 占空比实测">' + esc(team.completedSummary) + '</textarea>' +
        '</div>' +
        '<div class="field-group">' +
          '<label class="field-label" for="team-blocker">卡点 / 明日接手（可选）</label>' +
          '<textarea id="team-blocker" class="textarea" style="min-height:68px;" maxlength="240" placeholder="例：QFN 扇出过孔间距还需明天复核（切勿填写本地路径或私密链接）">' + esc(team.blocker) + '</textarea>' +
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
        '<button type="button" class="tab-btn' + (ui.feishuReportKind === "daily" ? " active" : "") + '" data-fs-kind="daily">今日战报</button>' +
        '<button type="button" class="tab-btn' + (ui.feishuReportKind === "fuse" ? " active" : "") + '" data-fs-kind="fuse">首考熔断</button>' +
        '<button type="button" class="tab-btn' + (ui.feishuReportKind === "weekly" ? " active" : "") + '" data-fs-kind="weekly">本周周报</button>' +
      '</div>';
    var reportFields =
      '<div class="field-group" style="margin-bottom:10px;">' +
        '<input id="fs-preview-title" aria-label="战报标题" class="input input-sm" type="text" value="' + esc(rep.title) + '" style="margin-bottom:6px;">' +
        '<textarea id="fs-preview-md" aria-label="战报正文" class="textarea mono" style="min-height:110px;font-size:12px;">' + esc(rep.markdown) + '</textarea>' +
      '</div>';
    var copyReport =
      '<button id="btn-fs-copy-md" class="btn btn-secondary btn-sm" type="button">复制战报 Markdown</button>';
    var settings = ui.fsSettingsOpen ? renderFeishuSettingsPanel(state, fs, cfg, cfgTeam, busy) : "";

    if (isPhoneClient()) {
      var native = hasAndroidNative();
      var ready = native ? androidReady : cloudReady;
      var channel = native ? "安卓直推" : "云中转";
      var destination = androidReady && androidStatus.groupName ? androidStatus.groupName : "队友群";
      var status = !fs.loaded ? "检查中…" : (ready ? "已配置" : "待配置");
      if (native && !androidStatus) status = "原生连接不可用";
      return (
        '<section class="card phone-connect">' +
          '<div role="status" class="phone-connection' + (ready ? ' ready' : '') + '">' +
            '<span class="status-dot"></span>' + channel + ' · ' + status +
          '</div>' +
          '<button id="btn-toggle-fs-settings" type="button" aria-expanded="' + ui.fsSettingsOpen +
            '" class="btn btn-sm ' + (ready || ui.fsSettingsOpen ? 'btn-secondary' : 'btn-primary') + '"' + (busy ? ' disabled' : '') + '>' +
            (ui.fsSettingsOpen ? '收起配置' : (native ? '⚙ 配置 Webhook' : '⚙ 配置云中转')) + '</button>' +
        '</section>' + settings +
        '<section class="card team-sync phone-team">' +
          '<div class="card-header"><h2 class="card-title">今日进度</h2><span class="card-sub">仅发下方摘要</span></div>' +
          preview + phoneFold("team-edit", "编辑昵称与摘要", teamFields) + lastResult +
          '<div class="field-row team-actions">' +
            '<button id="btn-team-push" class="btn btn-primary" type="button"' + (!canTeamPush ? ' disabled' : '') + '>' +
              (busy === "team_push" ? "推送中…" : "推送今日进度到" + esc(destination)) + '</button>' +
            '<button id="btn-team-dryrun" class="btn btn-secondary btn-sm" type="button"' + (!canTeamDry ? ' disabled' : '') + '>' +
              (busy === "team_dry" ? "预检中…" : "预检（不发送）") + '</button>' +
            '<button id="btn-team-copy" class="btn btn-secondary btn-sm" type="button">复制摘要</button>' +
          '</div>' +
          '<div class="phone-push-hint">' + (ready ? '最近推送 · ' + esc(formatShortTime(state.teamProfile.lastPushAt)) :
            '先配置' + (native ? '队友群 Webhook' : '云中转') + '，也可直接复制摘要。') + '</div>' +
        '</section>' +
        phoneFold("personal", "电脑版专属 · 个人私有 6 表同步",
          '<div class="personal-sync"><p>在电脑启动本地工作台，打开「飞书联动」拉取和核对个人 6 表。群推送不会同步这些记录。</p>' +
          (conflicts.length ? '<p>还有 ' + conflicts.length + ' 项冲突，请在电脑端核对。</p>' : '') + '</div>') +
        phoneFold("report", "查看与复制个人战报", reportTabs + reportFields + copyReport)
      );
    }

    return (
      '<div class="view-header">' +
        '<div>' +
          '<div class="eyebrow">云端对账 · 隐私物理隔离</div>' +
          '<h1 class="view-title">飞书联动 <span class="song-seal" aria-hidden="true">传书</span></h1>' +
          '<p class="view-sub">个人 6 表双向同步。队友群只收脱敏摘要，支持电脑本机、安卓原生直推与手机云中转。</p>' +
        '</div>' +
        '<div class="header-controls">' +
          '<button id="btn-toggle-fs-settings" aria-expanded="' + ui.fsSettingsOpen + '" class="btn ' + (ui.fsSettingsOpen ? 'btn-primary' : 'btn-secondary') + ' btn-sm" type="button">' + (ui.fsSettingsOpen ? '收起连接配置' : '⚙ 连接配置') + '</button>' +
          '<button id="btn-feishu-refresh" class="btn btn-secondary btn-sm" type="button"' + (busy ? ' disabled' : '') + '>' + (busy === 'refresh' ? '刷新中…' : '刷新状态') + '</button>' +
          (cfg.hasAppUrl ? '<a class="btn btn-secondary btn-sm" href="./api/feishu/open/app" target="_blank" rel="noopener">飞书应用 ↗</a>' : '') +
          (cfg.hasBaseUrl ? '<a class="btn btn-secondary btn-sm" href="./api/feishu/open/base" target="_blank" rel="noopener">个人多维表格 ↗</a>' : '') +
        '</div>' +
      '</div>' +

      (!fs.loaded
        ? '<div class="banner banner-info" role="status">正在读取连接状态…</div>'
        : (!fs.available
          ? (useAndroidNative
              ? (androidReady
                  ? '<div class="banner banner-ok"><div><strong>📱 安卓原生直连已就绪（免云中转）</strong>：4G/5G 下可直接预检并直推今日脱敏进度到飞书队友群' + (androidStatus.webhookSigned ? '（已开启签名校验）' : '') + '；个人 6 表双向同步仍需回电脑本机运行。</div></div>'
                  : '<div class="banner banner-info"><div><strong>📱 安卓原生客户端已就绪</strong>：点「⚙ 连接配置」填入队友群自定义机器人 Webhook，即可 4G/5G 免云中转直推飞书群！</div><button id="btn-open-team-settings" class="btn btn-primary btn-sm" type="button">配队友群 Webhook</button></div>')
              : (cloudReady
                  ? '<div class="banner banner-ok"><div><strong>☁ 手机云中转已就绪（方案 C）</strong>：4G/5G 下可直接预检并推送今日脱敏进度到飞书队友群；个人 6 表双向同步仍需回电脑本机运行。</div></div>'
                  : '<div class="banner banner-warn"><div><strong>' + (global.location.protocol === "file:" ? '离线单文件模式' : '本机飞书服务未连接') + '</strong>：电脑端运行桌面应用、安卓端安装 APK 可直推飞书；iPhone/网页端可配置 <strong>云中转</strong> 推队友群。</div><button id="btn-open-cloud-settings" class="btn btn-secondary btn-sm" type="button">配手机云中转</button></div>'))
          : '')) +
      (cfg.configCorrupt
        ? '<div class="banner banner-danger"><div><strong>⚠ 配置文件损坏保护</strong>：' + esc(cfg.configError) + '</div></div>'
        : '') +

      settings +

      // PRIMARY CARD ①: Private Personal 6-Table Sync & Reconciliation
      '<section class="card card-lift personal-sync">' +
        '<div class="card-header">' +
          '<h2 class="card-title">① 个人 6 表 · 双向同步</h2>' +
          '<span class="badge ' + (cfg.baseBound && fs.auth && fs.auth.userLoggedIn ? 'badge-success' : 'badge-warn') + '">' +
            (cfg.baseBound
              ? ((fs.auth && fs.auth.userLoggedIn ? ('已登录 · ' + esc(fs.auth.userName || "user")) : '待登录') + ' · ' + (cfg.tablesReadyCount || 0) + '/' + (cfg.tablesTotalCount || 6) + ' 表就绪')
              : '未绑定（可选 · 个人私有）') +
          '</span>' +
        '</div>' +

        (!cfg.baseBound
          ? '<div class="muted connect-hint">仅向队友群发进度无需绑定个人 6 表。需同步手机打卡时，点「连接配置」绑定个人多维表格。</div>'
          : '') +

        '<div class="field-row sync-actions">' +
          '<button id="btn-fs-base-pull" class="btn btn-primary btn-sm" type="button"' + (!canSync ? ' disabled' : '') + '>' + (busy === "base_pull" ? "拉取对账中…" : "↓ 拉取并核对 6 表") + '</button>' +
          '<button id="btn-fs-base-push" class="btn btn-secondary btn-sm" type="button"' + (!canSync || conflicts.length > 0 ? ' disabled' : '') + '>' + (busy === "base_push" ? "差异推送中…" : "↑ 推送本地变更") + '</button>' +
          '<button id="btn-fs-verify" class="btn btn-ghost btn-sm" type="button"' + (!fs.available || !cfg.baseBound || busy ? ' disabled' : '') + '>' + (busy === "verify" ? "核对中…" : "检查绑定") + '</button>' +
        '</div>' +

        '<div class="muted sync-history">' +
          '<span>最近拉取 ' + esc(formatShortTime(state.feishuSync.lastPullAt || cfg.lastPullAt)) +
          '</span><span>最近推送 ' + esc(formatShortTime(state.feishuSync.lastPushAt || cfg.lastPushAt)) +
          '</span><span>仅本人可见</span>' +
        '</div>' +

        (ui.feishuLastLog
          ? '<div class="banner banner-' + esc(ui.feishuLastLogTone) + '" style="padding:8px 12px;font-size:12.5px;margin-bottom:10px;">' + esc(ui.feishuLastLog) + '</div>'
          : '') +

        (conflicts.length > 0 ? (
          '<div style="display:flex;flex-direction:column;gap:8px;margin-bottom:12px;">' +
            '<div class="field-label" style="color:var(--warn-text);font-weight:600;">⚠ 检测到 ' + conflicts.length + ' 项双端冲突（解决前禁止推送防误覆盖）：</div>' +
            conflicts.map(function (cf, idx) {
              return (
                '<div class="conflict-card">' +
                  '<div style="font-size:12.5px;font-weight:600;color:var(--ink);">[' + esc(cf.table) + '] ' + esc(cf.label) + '</div>' +
                  '<div style="font-size:12px;color:var(--ink-muted);">本地值：<code>' + esc(cf.localSummary) + '</code> ｜ 云端值：<code>' + esc(cf.cloudSummary) + '</code></div>' +
                  '<div class="field-row">' +
                    '<button type="button" class="btn btn-secondary btn-sm" data-resolve-conflict="' + idx + ':local">保留本地</button>' +
                    '<button type="button" class="btn btn-primary btn-sm" data-resolve-conflict="' + idx + ':cloud">采用云端</button>' +
                  '</div>' +
                '</div>'
              );
            }).join("") +
          '</div>'
        ) : '') +

        (ui.feishuVerifyTables ? (
          '<div class="field-row" style="margin-bottom:10px;">' +
            ui.feishuVerifyTables.map(function (t) {
              return '<span class="badge ' + (t.ok ? 'badge-success' : 'badge-danger') + '">' + (t.ok ? '✓ ' : '✕ ') + esc(t.name) + ' (' + t.recordsCount + ')</span>';
            }).join("") +
          '</div>'
        ) : '') +

        (cloudWeeks && cloudWeeks.length ? (
          '<div class="table-wrap" style="margin-top:8px;">' +
            '<table class="data-table">' +
              '<thead><tr><th>阶段</th><th>云端实时h</th><th>本地计算h</th><th>差额</th><th>云端独立</th><th>首考/V2云端状态</th></tr></thead>' +
              '<tbody>' +
                cloudWeeks.map(function (cw) {
                  var lw = m.loggedByWeek[cw.weekId];
                  var locH = lw ? lw.total : 0;
                  var cldH = Number(cw.liveHours) || 0;
                  var diff = S.round2(locH - cldH);
                  return (
                    '<tr>' +
                      '<td>' + esc(cw.stage) + '</td>' +
                      '<td class="mono">' + cldH + ' / ' + (cw.plannedHours || 0) + 'h</td>' +
                      '<td class="mono">' + locH + 'h</td>' +
                      '<td class="mono" style="color:' + (Math.abs(diff) > 0.01 ? 'var(--warn-text)' : 'var(--success-text)') + ';">' + (diff === 0 ? '一致' : ((diff > 0 ? '+' : '') + diff + 'h')) + '</td>' +
                      '<td class="mono">' + (cw.liveDone || 0) + '/' + (cw.validTotal || 0) + '</td>' +
                      '<td style="font-size:12px;">' + esc((cw.mock1Status || '-') + ' · ' + (cw.v2Hint || '-')) + '</td>' +
                    '</tr>'
                  );
                }).join("") +
              '</tbody>' +
            '</table>' +
          '</div>'
        ) : '') +
      '</section>' +

      // CARD ②: Teammate Study Group One-Way Sanitized Sync (Webhook card OR lark-cli IM + optional isolated team table)
      '<section class="card team-sync">' +
        '<div class="card-header">' +
          '<h2 class="card-title">② 队友群 · 今日进度</h2>' +
          '<div class="field-row">' +
            (cfgTeam.hasBaseUrl ? '<a class="btn btn-secondary btn-xs" href="./api/feishu/open/team-base" target="_blank" rel="noopener">打开独立团队进度表 ↗</a>' : '') +
            '<span class="badge ' + ((teamChannelReady || androidReady || useCloudForTeam) ? 'badge-success' : 'badge-warn') + '">' +
              (useAndroidNative
                ? (androidReady ? ('📱 安卓原生直推' + (androidStatus.webhookSigned ? '·验签' : '')) : '待配队友群 Webhook')
                : (useCloudForTeam
                    ? '☁ 手机云中转就绪'
                    : (teamChannel === "webhook"
                        ? (fs.teamWebhookReady ? ('群 Webhook 就绪' + (fs.teamWebhookSigned ? '·验签' : '')) : '待配队友群 Webhook')
                        : (cfgTeam.chatBound ? ('直推群：' + esc(cfgTeam.groupName || "已绑定")) : '待选队友群')))) +
            '</span>' +
            '<span class="badge">🔒 隐私隔离</span>' +
          '</div>' +
        '</div>' +

        '<div class="field-row channel-row" style="margin-bottom:10px;">' +
          '<label class="field-label" for="team-channel">队友群通道</label>' +
          '<select id="team-channel" class="select select-sm">' +
            '<option value="webhook"' + (teamChannel === "webhook" ? " selected" : "") + '>群机器人 Webhook（' + (fs.teamWebhookReady ? (fs.teamWebhookSigned ? '已就绪·验签' : '已就绪') : '未配置') + '）</option>' +
            '<option value="lark_im"' + (teamChannel === "lark_im" ? " selected" : "") + '>lark-cli 群聊（' + (cfgTeam.chatBound ? ('已绑:' + esc(cfgTeam.groupName || "队友群")) : '未选群') + '）</option>' +
          '</select>' +
          (teamChannel === "lark_im" ? '<button id="btn-team-load-chats" class="btn btn-ghost btn-sm" type="button"' + (!fs.available || busy ? ' disabled' : '') + '>切换目标群</button>' : '') +
        '</div>' +

        (teamChannel === "lark_im" && ui.feishuChats.length ? (
          '<div class="field-row" style="margin-bottom:10px;">' +
            '<span class="muted" style="font-size:12px;">点击绑定队友群：</span>' +
            ui.feishuChats.slice(0, 6).map(function (c) {
              return '<button type="button" class="preset-pill" data-pick-team-chat="' + esc(c.chatId) + '" data-pick-team-chat-name="' + esc(c.name) + '">' + esc(c.name) + '</button>';
            }).join("") +
          '</div>'
        ) : '') +

        '<div class="muted" style="font-size:12px;margin-bottom:10px;">' +
          '只发送成员昵称、日期、主线、有效学时、摘要和卡点，不发送个人错题与熔断记录。' +
          ' 最近群同步：' + esc(formatShortTime(cfgTeam.lastPushAt || (state.teamProfile && state.teamProfile.lastPushAt))) +
        '</div>' +

        teamFields + preview +

        (cfgTeam.tableBound
          ? '<label class="field-row" style="margin-bottom:10px;cursor:pointer;font-size:12.5px;">' +
              '<input id="chk-team-table" type="checkbox"' + (ui.teamSyncToTable ? ' checked' : '') + '>' +
              '<span>同时写入已绑定的独立团队进度多维表格（与个人 6 表物理隔离，强制 --dry-run 预检）</span>' +
            '</label>'
          : '<div class="muted" style="font-size:12px;margin-bottom:10px;">可选扩展：如需同步汇总到独立团队多维表格，可在 <code>配置飞书连接.bat</code> 选 [2] 绑定。</div>') +

        lastResult +

        '<div class="field-row team-actions">' +
          '<button id="btn-team-copy" class="btn btn-secondary btn-sm" type="button">复制脱敏摘要</button>' +
          '<button id="btn-team-dryrun" class="btn btn-secondary btn-sm" type="button"' + (!canTeamDry ? ' disabled' : '') + '>' + (busy === "team_dry" ? "预检中…" : "预检（Dry-Run）") + '</button>' +
          '<button id="btn-team-push" class="btn btn-primary btn-sm" type="button"' + (!canTeamPush ? ' disabled' : '') + '>' + (busy === "team_push" ? "推送中…" : (androidReady ? ("📱 直推今日进度到" + ((androidStatus && androidStatus.groupName) ? (" " + esc(androidStatus.groupName)) : "队友群")) : (useCloudForTeam ? "☁ 云推今日进度到队友群" : (teamChannelReady ? ("推送今日进度到" + (cfgTeam.groupName ? (" " + esc(cfgTeam.groupName)) : "队友群")) : (teamChannel === "webhook" ? "未配置队友群" : "未绑定队友群"))))) + '</button>' +
          (!canTeamPush ? '<button id="btn-open-team-settings" class="btn btn-ghost btn-sm" type="button">' + ((fs.available || useAndroidNative) ? '配置队友群 ↑' : '配置云中转 ↑') + '</button>' : '') +
        '</div>' +
      '</section>' +

      // CARD ③: Personal Private Report Push & Copy
      '<section class="card">' +
        '<div class="card-header">' +
          '<h2 class="card-title">③ 个人私密战报</h2>' +
          reportTabs +
        '</div>' +

        '<div class="field-row channel-row" style="margin-bottom:10px;">' +
          '<label class="field-label" for="fs-channel">个人推送通道</label>' +
          '<select id="fs-channel" class="select select-sm">' +
            '<option value="webhook"' + (activeChannel === "webhook" ? " selected" : "") + '>个人群机器人 Webhook（' + (fs.webhookReady ? (fs.webhookSigned ? '已就绪·验签' : '已就绪') : '未配置') + '）</option>' +
            '<option value="lark_im"' + (activeChannel === "lark_im" ? " selected" : "") + '>官方 lark-cli IM 群消息（' + (cfg.chatConfigured ? ('已选:' + esc(cfg.chatName)) : '未选群') + '）</option>' +
          '</select>' +
        '</div>' +

        (activeChannel === "lark_im" ? (
          '<div class="field-row" style="margin-bottom:10px;">' +
            '<button id="btn-fs-load-chats" class="btn btn-secondary btn-sm" type="button"' + (!fs.available || busy ? ' disabled' : '') + '>拉取我的群列表</button>' +
            (ui.feishuChats.length ? ui.feishuChats.slice(0, 6).map(function (c) {
              return '<button type="button" class="preset-pill" data-pick-chat="' + esc(c.chatId) + '" data-pick-chat-name="' + esc(c.name) + '">' + esc(c.name) + '</button>';
            }).join("") : '<span class="muted" style="font-size:12px;">点击拉取后选定接收群聊</span>') +
          '</div>'
        ) : '') +

        reportFields +

        '<div class="field-row">' +
          copyReport +
          '<button id="btn-fs-push-now" class="btn btn-primary btn-sm" type="button"' + (!fs.available || !channelReady || busy ? ' disabled' : '') + '>' + (busy === "push" ? "发送中…" : (channelReady ? "确认推送到个人通道" : "当前通道未配置")) + '</button>' +
        '</div>' +
      '</section>' +

      // COLLAPSED MAINTENANCE GUIDE
      '<details class="details-box">' +
        '<summary><span>开源配置与安全边界说明（点击展开）</span><span class="badge">零密钥落盘</span></summary>' +
        '<div class="grid-3">' +
          '<div class="rubric-card">' +
            '<div style="font-weight:600;font-size:13px;">① 队友群 1 分钟接入</div>' +
            '<div class="muted" style="font-size:12.5px;">在飞书队友群添加「自定义机器人」拿 Webhook，双击 <code>配置飞书连接.bat</code> 选 [1] 即可启用，无需安装 <code>lark-cli</code>。</div>' +
          '</div>' +
          '<div class="rubric-card">' +
            '<div style="font-weight:600;font-size:13px;">② 个人 6 表严格私有</div>' +
            '<div class="muted" style="font-size:12.5px;">个人 6 表绑定保存在被 <code>.gitignore</code> 忽略的本地配置中，且团队同步接口物理禁止写入个人 6 表。</div>' +
          '</div>' +
          '<div class="rubric-card">' +
            '<div style="font-weight:600;font-size:13px;">③ 规划模板可自由替换</div>' +
            '<div class="muted" style="font-size:12.5px;">复制 <code>src/plans/custom.example.js</code> 为 <code>src/plans/custom.js</code> 即可按自己赛程自定义周计划与主线。</div>' +
          '</div>' +
        '</div>' +
      '</details>'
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
        (phone ? '<h2 class="card-title">' + (tab === "cloud" ? '配置云中转' : '配置队友群 Webhook') + '</h2>' : (
          '<div class="card-header">' +
            '<h2 class="card-title">飞书连接配置</h2>' +
            '<div class="filter-tabs">' +
              '<button type="button" class="tab-btn' + (tab === "team" ? " active" : "") + '" data-fs-cfg-tab="team">队友群与团队表</button>' +
              '<button type="button" class="tab-btn' + (tab === "personal" ? " active" : "") + '" data-fs-cfg-tab="personal">个人 6 表与战报</button>' +
              '<button type="button" class="tab-btn' + (tab === "cloud" ? " active" : "") + '" data-fs-cfg-tab="cloud">☁ 手机云中转</button>' +
            '</div>' +
          '</div>'
        )) +

        (ui.fsSettingsLog
          ? '<div class="banner banner-' + esc(ui.fsSettingsLogTone) + '" style="padding:8px 12px;font-size:12.5px;margin-bottom:10px;">' + esc(ui.fsSettingsLog) + '</div>'
          : '') +

        (tab === "cloud" ? (
          '<div class="settings-box">' +
            (phone ? '' : (
              '<div class="settings-box-title">☁ 手机 4G/5G 云中转配置（方案 C · Cloudflare Worker）</div>' +
              '<div class="muted" style="font-size:12px;">状态：' + (cloudReady ? '✅ 本设备浏览器已保存云中转配置' : '⚪ 未配置（按仓库 cloud/README.md 2 分钟部署后填入即可）') + '</div>'
            )) +
            '<div class="grid-2" style="gap:8px;">' +
              '<div class="field-group"><label class="field-label" for="cfg-cloud-url">Cloudflare Worker 地址（HTTPS）</label><input id="cfg-cloud-url" class="input input-sm mono" type="url" autocomplete="off" placeholder="https://winter2027-relay.xxx.workers.dev" value="' + esc(relay.url) + '"></div>' +
              '<div class="field-group"><label class="field-label" for="cfg-cloud-member">成员昵称</label><input id="cfg-cloud-member" class="input input-sm" type="text" maxlength="32" placeholder="如：001 / 阿明" value="' + esc(curMember) + '"></div>' +
            '</div>' +
            '<div class="field-group"><label class="field-label" for="cfg-cloud-token">' + (phone ? '个人访问口令' : '云中转个人访问口令（RELAY_ACCESS_TOKEN，密码掩码）') + '</label><input id="cfg-cloud-token" class="input input-sm mono" type="password" autocomplete="off" placeholder="' + (relay.token ? '已保存在本机浏览器（留空保持不变，填新值则覆盖）' : '输入你在 Cloudflare 设置的访问口令') + '"></div>' +
            '<div class="field-row">' +
              '<button id="btn-cfg-save-cloud" class="btn btn-primary btn-sm" type="button"' + (busy ? ' disabled' : '') + '>保存云中转</button>' +
              '<button id="btn-cfg-test-cloud" class="btn btn-secondary btn-sm" type="button"' + (busy ? ' disabled' : '') + '>' + (busy === "cloud_test" ? "连通测试中…" : "测试连通性") + '</button>' +
              (cloudReady ? '<button id="btn-cfg-clear-cloud" class="btn btn-ghost btn-sm" type="button"' + (busy ? ' disabled' : '') + '>清除本机云中转</button>' : '') +
            '</div>' +
            (phone ? '<p class="muted">地址与口令仅保存在此浏览器，不随备份导出。</p>' :
              '<div class="muted" style="font-size:11.5px;">🔒 隔离约定：Worker 地址与口令仅保存在当前浏览器独立键（<code>winter2027_cloud_relay_v1</code>），<strong>绝不写入 <code>state.json</code> 或 JSON 导出备份</strong>；真正的飞书 Webhook 与 Secret 仅存在 Cloudflare 加密环境变量中。</div>') +
          '</div>'
        ) : (tab === "team" ? (
          '<div class="grid-2" style="gap:12px;">' +
            '<div class="settings-box">' +
              (phone ? '' : (
                '<div class="settings-box-title">A. 队友群自定义机器人 Webhook（' + (anSt ? '📱 安卓原生直连 · 免云中转' : '推荐全队共用') + '）</div>' +
                '<div class="muted" style="font-size:12px;">状态：' + (whReadyEff ? ('✅ 已就绪' + (whSignedEff ? '（已开启签名校验）' : '（未设签名校验）')) : '⚪ 未配置') + '</div>'
              )) +
              '<div class="grid-2" style="gap:8px;">' +
                '<div class="field-group"><label class="field-label" for="cfg-team-member">成员昵称</label><input id="cfg-team-member" class="input input-sm" type="text" maxlength="32" placeholder="如：001 / 阿明" value="' + esc(curMember) + '"></div>' +
                '<div class="field-group"><label class="field-label" for="cfg-team-group">队友群备注名</label><input id="cfg-team-group" class="input input-sm" type="text" maxlength="48" placeholder="如：寒假打卡群" value="' + esc(curGroup) + '"></div>' +
              '</div>' +
              '<div class="field-group"><label class="field-label" for="cfg-team-wh-url">Webhook 地址（密码掩码，不回显）</label><input id="cfg-team-wh-url" class="input input-sm mono" type="password" autocomplete="off" placeholder="' + (whReadyEff ? '已配置（留空保持不变，填新地址则覆盖）' : '粘贴 https://open.feishu.cn/open-apis/bot/v2/hook/...') + '"></div>' +
              '<div class="field-group"><label class="field-label" for="cfg-team-wh-sec">签名校验 Secret（可选，密码掩码）</label><input id="cfg-team-wh-sec" class="input input-sm mono" type="password" autocomplete="off" placeholder="' + (whSignedEff ? '已配置（留空保持不变）' : '若机器人开了签名校验请粘贴 Secret') + '"></div>' +
              '<label class="field-row" style="font-size:12px;cursor:pointer;"><input id="cfg-team-clear-sec" type="checkbox"><span>同时清除已保存的签名 Secret</span></label>' +
              '<div class="field-row">' +
                '<button id="btn-cfg-save-team-wh" class="btn btn-primary btn-sm" type="button"' + (!canSaveTeamWh || busy ? ' disabled' : '') + '>' + (busy === "cfg" ? "保存中…" : "保存队友群 Webhook") + '</button>' +
                (whReadyEff ? '<button id="btn-cfg-clear-team-wh" class="btn btn-ghost btn-sm" type="button"' + (busy ? ' disabled' : '') + '>清除本机 Webhook</button>' : '') +
              '</div>' +
            '</div>' +

            (phone ? '' : (
              '<div class="settings-box">' +
                '<div class="settings-box-title">B. 独立团队多维表格（可选 · 与个人 6 表物理隔离）</div>' +
                '<div class="muted" style="font-size:12px;">状态：' + (cfgTeam.tableBound ? '✅ 已绑定独立团队进度表' : '⚪ 未启用（仅推群卡片）') + '</div>' +
                '<div class="field-group"><label class="field-label" for="cfg-team-base">独立团队多维表格链接或 Base Token</label><input id="cfg-team-base" class="input input-sm mono" type="text" autocomplete="off" placeholder="粘贴飞书多维表格完整链接（含 ?table=tbl... 可自动识别）"></div>' +
                '<div class="field-group"><label class="field-label" for="cfg-team-tid">数据表 Table ID（链接已含 ?table= 可留空）</label><input id="cfg-team-tid" class="input input-sm mono" type="text" autocomplete="off" placeholder="tbl 开头的表 ID"></div>' +
                '<div class="muted" style="font-size:11.5px;">字段约定：<code>成员 / 日期 / 主线方向 / 有效学时 / 今日完成摘要 / 当前卡点</code>；系统硬拦截指向个人 6 表。</div>' +
                '<div class="field-row">' +
                  '<button id="btn-cfg-save-team-tbl" class="btn btn-secondary btn-sm" type="button"' + (!fs.available || busy ? ' disabled' : '') + '>绑定独立团队表</button>' +
                  (cfgTeam.tableBound ? '<button id="btn-cfg-clear-team-tbl" class="btn btn-ghost btn-sm" type="button"' + (busy ? ' disabled' : '') + '>解绑团队表</button>' : '') +
                '</div>' +
              '</div>'
            )) +
          '</div>'
        ) : (
          '<div class="grid-2" style="gap:12px;">' +
            '<div class="settings-box">' +
              '<div class="settings-box-title">A. 绑定个人私有 6 表多维表格（可选）</div>' +
              '<div class="muted" style="font-size:12px;">状态：' + (cfg.baseBound ? ('✅ 已绑定（' + (cfg.tablesReadyCount || 0) + '/' + (cfg.tablesTotalCount || 6) + ' 表就绪）') : '⚪ 未绑定（需本机 lark-cli 登录）') + '</div>' +
              '<div class="field-group"><label class="field-label" for="cfg-pers-base">个人 6 表多维表格链接或 Base Token</label><input id="cfg-pers-base" class="input input-sm mono" type="text" autocomplete="off" placeholder="粘贴个人多维表格 URL 或 Base Token"></div>' +
              '<div class="field-group"><label class="field-label" for="cfg-pers-app">可选：飞书原生 BaseApp 链接</label><input id="cfg-pers-app" class="input input-sm mono" type="text" autocomplete="off" placeholder="https://.../app/...（留空跳过）"></div>' +
              '<div class="field-row">' +
                '<button id="btn-cfg-save-pers-base" class="btn btn-primary btn-sm" type="button"' + (!fs.available || busy ? ' disabled' : '') + '>保存并自动识别 6 表</button>' +
              '</div>' +
            '</div>' +

            '<div class="settings-box">' +
              '<div class="settings-box-title">B. 个人私密战报 Webhook（与队友群独立）</div>' +
              '<div class="muted" style="font-size:12px;">状态：' + (fs.webhookReady ? ('✅ 已就绪' + (fs.webhookSigned ? '（已验签）' : '')) : '⚪ 未配置') + '</div>' +
              '<div class="field-group"><label class="field-label" for="cfg-pers-wh-url">个人群 Webhook 地址（密码掩码）</label><input id="cfg-pers-wh-url" class="input input-sm mono" type="password" autocomplete="off" placeholder="' + (fs.webhookReady ? '已配置（留空保持不变）' : '粘贴个人学习群 Webhook URL') + '"></div>' +
              '<div class="field-group"><label class="field-label" for="cfg-pers-wh-sec">签名校验 Secret（可选）</label><input id="cfg-pers-wh-sec" class="input input-sm mono" type="password" autocomplete="off" placeholder="没开签名校验可留空"></div>' +
              '<div class="field-row">' +
                '<button id="btn-cfg-save-pers-wh" class="btn btn-secondary btn-sm" type="button"' + (!fs.available || busy ? ' disabled' : '') + '>保存个人 Webhook</button>' +
                (fs.webhookReady ? '<button id="btn-cfg-clear-pers-wh" class="btn btn-ghost btn-sm" type="button"' + (busy ? ' disabled' : '') + '>清除个人 Webhook</button>' : '') +
              '</div>' +
            '</div>' +
          '</div>'
        ))) +

        (phone ? (tab === "team" ? '<p class="muted">连接信息保存在此应用内，不随备份导出。</p>' : '') :
          '<div class="muted" style="font-size:11.5px;margin-top:10px;">🔒 安全边界：密码框仅通过本机 <code>127.0.0.1</code> 写入 Windows 用户级环境变量（云中转口令仅存本设备独立浏览器存储），绝不写入源码或导出备份 JSON。</div>') +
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
        ui.fsSettingsLog = res.ok ? "✅ 安卓本机私有配置已保存（绝不写入导出备份 JSON）" : ("❌ " + (res.error || "保存失败"));
        showToast(res.ok ? "队友群 Webhook 已保存至本机 App！" : "保存未通过，请查看提示");
      } catch (e) {
        ui.fsSettingsLogTone = "danger";
        ui.fsSettingsLog = "❌ 安卓原生保存异常：" + e.message;
      }
      render();
      return;
    }
    if (!ui.feishu.available) { showToast("请先双击「2027寒假执行台」应用图标启动本地服务"); return; }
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
        ui.fsSettingsLog = d.ok ? ("✅ " + (d.message || "配置已保存")) : ("❌ " + (d.error || "保存失败"));
        showToast(d.ok ? "飞书连接配置已保存！" : "保存未通过，请查看提示");
        render();
      })
      .catch(function (err) {
        ui.feishuBusy = "";
        ui.fsSettingsLogTone = "danger";
        ui.fsSettingsLog = "❌ 请求失败：" + err.message;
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
      showToast("未连接本机服务或云中转：电脑端请用桌面应用启动，手机端请先配「☁ 手机云中转」");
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
      if (isPhoneClient() && $("team-member-name")) {
        $("team-member-name").closest("details").open = true;
        $("team-member-name").focus();
      }
      showToast("请先填写成员昵称再" + (dryRun ? "预检" : "推送"));
      return;
    }

    var teamCh = ($("team-channel") && $("team-channel").value) || ((ui.feishu.config && ui.feishu.config.team && ui.feishu.config.team.pushChannel) || "webhook");
    ui.feishuBusy = dryRun ? "team_dry" : "team_push";
    render();

    var bodyObj = {
      channel: teamCh,
      memberName: memberName,
      date: tData.date,
      mainTrack: mainTrack || "综合推进",
      effectiveHours: tData.effectiveHours,
      completedSummary: summary,
      blocker: blocker,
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
            var chStatus = d.channel === "android_native"
              ? (d.webhookReady ? (d.webhookSigned ? "📱 安卓原生直连就绪（含飞书验签）" : "📱 安卓原生直连就绪") : "📱 安卓原生就绪，请先点「⚙ 连接配置」填入队友群 Webhook")
              : (d.channel === "cloud_relay"
                  ? (d.webhookReady ? (d.webhookSigned ? "☁ 云中转就绪（含飞书验签）" : "☁ 云中转就绪") : "☁ 云中转已连通，但 Worker 尚未配置 FEISHU_TEAM_WEBHOOK_URL")
                  : (d.channel === "lark_im"
                      ? ((d.imCheck && d.imCheck.detail) || "IM 预检完成")
                      : (d.webhookReady ? (d.webhookSigned ? "队友群 Webhook 就绪（含验签）" : "队友群 Webhook 就绪") : "队友群 Webhook 尚未配置（可切到本机 lark-cli 直推或运行 配置飞书连接.bat）")));
            var chOk = d.channel === "lark_im" ? (d.imCheck && d.imCheck.ok) : d.webhookReady;
            var tbNote = (d.tableCheck && d.tableCheck.enabled) ? (" ｜ 团队表：" + d.tableCheck.detail) : "";
            ui.teamLastLogTone = chOk && (!d.tableCheck || !d.tableCheck.enabled || d.tableCheck.ok) ? "ok" : "warn";
            ui.teamLastLog = "✅ Dry-Run 脱敏预检通过（未发送真消息）：" + chStatus + tbNote;
            showToast("队友群预检通过（未发送真实消息）");
          } else {
            if (d.config) ui.feishu.config = d.config;
            store.mutate(function (st) {
              st.teamProfile.memberName = memberName;
              st.teamProfile.lastPushAt = d.lastPushAt || new Date().toISOString();
            });
            ui.teamLastLogTone = "ok";
            var viaLabel = d.channel === "android_native"
              ? ("📱 安卓原生直推" + (d.signed ? "·已验签" : ""))
              : (d.channel === "cloud_relay"
                  ? ("☁ 手机云中转" + (d.signed ? "·已验签" : ""))
                  : (d.channel === "lark_im" ? "lark-cli 群直推" : ("Webhook 卡片" + (d.signed ? "·已验签" : ""))));
            ui.teamLastLog = "✅ 今日脱敏进度已推送到队友群（" + viaLabel + "）" + (d.tableMessage ? (" ｜ " + d.tableMessage) : "");
            showToast("已推送今日进度到队友群！");
          }
        } else {
          ui.teamLastLogTone = "danger";
          ui.teamLastLog = "❌ " + (d.error || "操作失败");
          showToast(dryRun ? "预检未通过" : "推送失败");
        }
        render();
      })
      .catch(function (err) {
        ui.feishuBusy = "";
        ui.teamLastLogTone = "danger";
        ui.teamLastLog = "❌ 请求异常：" + err.message;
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
            table: "核心任务与能力台账", kind: "task", key: meta.id, meta: meta,
            label: meta.label,
            localSummary: CAP_TO_LABEL[localCap] || localCap,
            cloudSummary: CAP_TO_LABEL[cloudCap] || cloudCap,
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
            table: "真题模考与熔断判定", kind: "exam", key: ex.id, examId: ex.id,
            label: ex.name,
            localSummary: (cur.completed ? "已考" : "未考") + " / 主体" + (cur.bodyMinutes == null ? "-" : cur.bodyMinutes) + "m / 核查" + (cur.checkMinutes == null ? "-" : cur.checkMinutes) + "m",
            cloudSummary: pe.statusLabel + " / 主体" + (pe.bodyMinutes == null ? "-" : pe.bodyMinutes) + "m / 核查" + (pe.checkMinutes == null ? "-" : pe.checkMinutes) + "m",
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
      showToast("请先用「启动工作台.bat」打开以启用飞书推送");
      return;
    }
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
          ui.feishu.config.lastPushAt = d.lastPushAt || new Date().toISOString();
          ui.feishuLastLogTone = "ok";
          ui.feishuLastLog = "✅ 战报推送成功（渠道：" + d.channel + (d.signed ? "，已验签" : "") + "）";
          showToast("已推送到飞书！");
        } else {
          ui.feishuLastLogTone = "danger";
          ui.feishuLastLog = "❌ 推送失败：" + (d.error || "未知错误");
          showToast("推送失败");
        }
        render();
      })
      .catch(function (err) {
        ui.feishuBusy = "";
        ui.feishuLastLogTone = "danger";
        ui.feishuLastLog = "❌ 网络异常：" + err.message;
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

  function render() {
    var state = store.state;
    var m = S.computeMetrics(state);
    renderSidebar(state, m);
    updateMobileNav();

    var root = $("view-root");
    if (committingField) {
      if (state.activeView === "exams") {
        var exam = DATA.exams.find(function (ex) { return ex.id === expandedExam(); });
        var editor = root.querySelector(".exam-editor");
        var badge = editor && editor.closest(".exam-card").querySelector(".exam-actions .badge");
        if (badge && exam) badge.outerHTML = examStatus(exam, state.exams[exam.id], m);
        root.querySelector(".exam-fuse").outerHTML = examFuseBanner(m);
        var fuseTitle = root.querySelector('[data-fold="fuse"] summary span');
        if (fuseTitle) fuseTitle.textContent = "1/31 熔断规则 · " + fuseLabel(m);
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
        page.seal + '</span>' + esc(state.activeView === "feishu" && !isPhoneClient() ? "核对个人六张表，或发进度给队友。" : page.guide) + '</p>');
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
          commitBtn.textContent = "写入学时 (" + Math.floor(getTimerElapsedSeconds(t) / 60) + "m)";
        }
      }
      var sideTime = $("sidebar-focus-time");
      if (sideTime) sideTime.textContent = formatted;
      if (t.mode === "countdown" && cur === 0) {
        store.mutate(function (st) {
          st.timer.accumulatedSec = st.timer.targetSeconds;
          st.timer.running = false;
          st.timer.startedAt = null;
        });
        showToast("⏱ 倒计时结束！请回「今日执行」点击「写入学时」记录本次投入。");
      }
    }, 500);
  }

  function toggleTimerRunning() {
    var willStart = !store.state.timer.running;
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
    showToast(willStart ? "▶ 专注计时已开始" : "⏸ 专注计时已暂停");
  }

  function toggleTaskFocus(taskId) {
    var taskObj = null;
    DATA.weeks.forEach(function (w) { w.tasks.forEach(function (t) { if (t.id === taskId) taskObj = t; }); });
    if (!taskObj) return;
    var m = S.computeMetrics(store.state);
    if (taskObj.track === "v2" && !m.fuse.v2Unlocked) {
      showToast(m.fuse.v2Cancelled ? "1/31 首考已熔断，禁止聚焦 V2.0 任务" : "待 1/31 首考放行后才允许聚焦 V2.0 任务");
      return;
    }
    var cur = store.state.timer;
    if (cur.running && cur.taskId === taskId) {
      store.mutate(function (st) {
        st.timer.accumulatedSec = getTimerElapsedSeconds(st.timer);
        st.timer.running = false;
        st.timer.startedAt = null;
      });
      showToast("⏸ 已暂停专注：" + taskObj.title);
      return;
    }
    store.mutate(function (st) {
      if (st.timer.running) st.timer.accumulatedSec = getTimerElapsedSeconds(st.timer);
      st.timer.taskId = taskObj.id;
      st.timer.taskTitle = taskObj.title;
      st.timer.track = taskObj.track;
      st.timer.running = true;
      st.timer.startedAt = Date.now();
    });
    showToast("▶ 开始专注：" + taskObj.title);
  }

  /* ---------- Validated Time Log Entry (single-caliber guard) ---------- */

  function addTimeLog(track, hours, note, explicitDate) {
    var h = S.round2(hours);
    if (!isFinite(h) || h <= 0 || h > 24) {
      showToast("请输入有效学时（0.02–24 小时）");
      return false;
    }
    var m = S.computeMetrics(store.state);
    var date = explicitDate || m.effDate;
    if (!S.isValidIsoDate(date)) {
      showToast("日期格式无效，请检查日期后再记账");
      return false;
    }
    var accWeek = S.getAccountingWeekForDate(date);

    // Strict V2.0 guard: block planned V2 additions unless Mock 1 passed, in W6, and within 6h global cap
    if (track === "v2") {
      if (!m.fuse.v2Unlocked) {
        showToast(m.fuse.v2Cancelled ? "1/31 首考已熔断，禁止新增 V2.0 计划学时！" : "1/31 首考尚未放行，暂禁止提前记录 V2.0 预研学时！");
        return false;
      }
      if (!accWeek || accWeek.id !== "w6") {
        showToast("按修订版规则，V2.0 6h 预研仅限在 W6（2/14–2/20）执行！");
        return false;
      }
      if (m.v2Remaining <= 0) {
        showToast("V2.0 全局 6.0h 硬上限已用满，禁止继续投入！");
        return false;
      }
      if (h > m.v2Remaining + 1e-6) {
        showToast("本次 +" + h + "h 将超过 V2.0 剩余额度（仅剩 " + m.v2Remaining + "h）！");
        return false;
      }
    }

    store.mutate(function (st) {
      st.timeLogs.push({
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
      });
    });

    if (!accWeek) {
      showToast("已记录 +" + h + "h（注：日期在 1/10–2/28 计划外，不计入 140h）");
    } else if (accWeek.isHoliday || accWeek.isReturn) {
      showToast("已记录 +" + h + "h（注：休整/返校期零强制，不计入 140h）");
    } else {
      showToast("已记录 +" + h + "h 到「" + getTrackMeta(track).name + "」");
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
    if (target.matches("details")) target.open = true;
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
      shortcutsBtn.addEventListener("click", function () { openShortcutsModal(); });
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
              showToast("已换上自定义壁纸！（可拖动滑块微调磨砂与遮罩）");
            }
          };
          img.onerror = function () { showToast("图片读取失败，请换一张常见格式图片"); };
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
          showToast(ok ? "磁盘同步已恢复！" : "仍无法连接本地服务，请确认控制台窗口未关闭");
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
      showToast("已导出 JSON 备份文件！");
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
          var warnHtml = prev.hadForceOpen ? '<div class="banner banner-warn" style="margin-top:8px;padding:8px 10px;">检测到旧存档含已废止的 force_open 绕过标记，导入后将自动降级为实证判定。</div>' : '';
          openModal(
            "确认导入备份恢复？",
            '<p style="margin:0 0 8px;">导入前将自动在本地缓存保留当前存档副本：</p>' +
            '<ul class="phase-bullets">' +
              '<li>规划版本：<strong>' + esc(prev.planVersion) + '</strong></li>' +
              '<li>学时流水：<strong>' + prev.logsCount + ' 条</strong>（有效承诺 <strong>' + prev.committedLogged + 'h</strong>）</li>' +
              '<li>错题记录：<strong>' + prev.mistakesCount + ' 条</strong> ｜ 独立完成任务：<strong>' + prev.doneTasks + ' 项</strong></li>' +
            '</ul>' + warnHtml,
            [
              { label: "取消", cls: "btn-secondary" },
              { label: "确认覆盖恢复", cls: "btn-primary", onClick: function () {
                store.applyImportedState(prev.normalizedState).then(function () {
                  showToast("备份恢复成功并已同步存档！");
                });
              }}
            ]
          );
        } catch (err) {
          showToast("导入校验失败：" + err.message);
        }
      };
      reader.readAsText(file, "utf-8");
    });

    $("btn-reset").addEventListener("click", function () {
      openModal(
        "确认清空全部本地进度？",
        "<p>此操作将清空本地学时、打卡、模考与错题（不会删除云端飞书记录，且自动保留一份重置前缓存副本）。</p>",
        [
          { label: "取消", cls: "btn-secondary" },
          { label: "确认清空", cls: "btn-danger", onClick: function () {
            store.resetAll().then(function () {
              showToast("本地工作台已重置为初始状态。");
            });
          }}
        ]
      );
    });

    var shutdownBtn = $("btn-shutdown-app");
    if (shutdownBtn) {
      shutdownBtn.addEventListener("click", function () {
        openModal(
          "关闭 2027 寒假执行台？",
          "<p>将立即落盘当前进度并停止后台本地服务，随后可随时双击应用图标重新打开。</p>",
          [
            { label: "取消", cls: "btn-secondary" },
            { label: "保存并关闭", cls: "btn-primary", onClick: function () {
              store._pushDiskNow().then(function () {
                return fetch("./api/shutdown", { method: "POST" }).catch(function () {});
              }).then(function () {
                showToast("数据已落盘，后台服务已关闭。");
                setTimeout(function () { try { global.close(); } catch (e) {} }, 250);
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
      var examJump = e.target.closest("[data-jump-exam]");
      if (examJump) {
        ui.expandedExamId = examJump.getAttribute("data-jump-exam");
        if (store.state.activeView !== "exams") switchView("exams");
        else render();
        var editor = root.querySelector(".exam-editor");
        if (editor) jumpTo(editor.closest(".exam-card"));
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
        showToast("已切换至 " + targetDate);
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
        return;
      }

      if (e.target.id === "btn-reset-date") { store.uiMutate(function (st) { st.selectedDate = ""; }); return; }
      if (e.target.id === "btn-toggle-d1") { ui.d1Expanded = !ui.d1Expanded; render(); return; }

      var preset = e.target.closest("[data-preset-label]");
      if (preset) {
        store.mutate(function (st) {
          st.timer.running = false;
          st.timer.startedAt = null;
          st.timer.accumulatedSec = 0;
          st.timer.presetLabel = preset.getAttribute("data-preset-label");
          st.timer.mode = preset.getAttribute("data-preset-mode");
          st.timer.targetSeconds = Number(preset.getAttribute("data-preset-sec")) || 0;
          st.timer.track = preset.getAttribute("data-preset-track") || st.timer.track;
        });
        return;
      }

      if (e.target.id === "btn-timer-toggle") {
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
        return;
      }

      if (e.target.id === "btn-timer-reset") {
        store.mutate(function (st) {
          st.timer.running = false;
          st.timer.startedAt = null;
          st.timer.accumulatedSec = 0;
          st.timer.taskId = "";
          st.timer.taskTitle = "";
        });
        return;
      }

      // Accurate timer commit: validate & commit FIRST, only reset timer on success!
      if (e.target.id === "btn-timer-commit") {
        var elapsed = getTimerElapsedSeconds(store.state.timer);
        if (elapsed < 60) {
          showToast("累计不足 1 分钟（" + elapsed + " 秒），继续专注或用学时快记。");
          return;
        }
        var hrs = Math.max(0.02, Math.round((elapsed / 3600) * 100) / 100);
        var trk = store.state.timer.track;
        var lbl = store.state.timer.presetLabel;
        var tTitle = store.state.timer.taskTitle || "";
        var noteStr = tTitle
          ? ("专注 · " + tTitle + " (" + Math.round(elapsed / 60) + "m)")
          : ("计时器 · " + lbl + " (" + Math.round(elapsed / 60) + "m)");
        if (addTimeLog(trk, hrs, noteStr)) {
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
        if (addTimeLog($("quick-track").value, $("quick-hours").value, $("quick-note").value)) {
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
        showToast("已仅从本地删除此条记录（云端需在飞书手动删，下次拉取不会复活）");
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
          openIronLawModal(tid, taskObj.title);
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
        openModal("确认解封" + topicEdition(pack) + "？",
          "请先断开网络，按 270 分钟设计、30 分钟交卷安排时间。解封后可查看本场文件，不会自动计时或更改模考成绩。",
          [
            { label: "取消" },
            { label: "确认解封", cls: "btn-primary", onClick: function () {
              store.mutate(function (st) { st.unlockedMocks[mockId] = true; });
            } }
          ]);
        return;
      }

      var relock = e.target.closest("[data-topic-relock]");
      if (relock) {
        var sealedId = relock.getAttribute("data-topic-relock");
        store.mutate(function (st) { st.unlockedMocks[sealedId] = false; });
        root.querySelector("[data-topic-unlock]").focus({ preventScroll: true });
        showToast("已重新封存，模考记录保留");
        return;
      }

      var expEx = e.target.closest("[data-expand-exam]");
      if (expEx) {
        var eid = expEx.getAttribute("data-expand-exam");
        ui.expandedExamId = expandedExam() === eid ? null : eid;
        render();
        if (ui.expandedExamId) {
          var opened = root.querySelector(".exam-editor").closest(".exam-card");
          var bounds = opened.getBoundingClientRect();
          if (bounds.top < 0 || bounds.bottom > global.innerHeight) opened.scrollIntoView({ block: "start" });
        }
        return;
      }

      if (e.target.id === "btn-reset-qsg") {
        store.mutate(function (st) {
          Object.keys(st.quickSubmitGuard).forEach(function (k) { st.quickSubmitGuard[k] = false; });
        });
        showToast("已重置防零分交卷核查表");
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

      if (e.target.id === "btn-add-mistake") {
        var mTitle = ($("mk-title").value || "").trim();
        var mReason = ($("mk-reason").value || "").trim();
        var mTopic = $("mk-topic").value;
        if (!mTitle) { showToast("请先填写错题考点描述"); return; }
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
        showToast("已收入错题本！");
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
        showToast("已仅从本地移除该错题");
        return;
      }

      var v2q = e.target.closest("[data-v2-quicklog]");
      if (v2q) {
        var v2id = v2q.getAttribute("data-v2-quicklog");
        var v2hrs = Number(v2q.getAttribute("data-v2-hours")) || 0.5;
        var v2t = DATA.v2Tasks.filter(function (x) { return x.id === v2id; })[0];
        var mNow = S.computeMetrics(store.state);
        var logDate = (mNow.accountingWeek && mNow.accountingWeek.id === "w6") ? mNow.effDate : "2027-02-14";
        addTimeLog("v2", v2hrs, "V2.0 预研 · " + (v2t ? v2t.title.slice(0, 18) : v2id), logDate);
        return;
      }

      var gpaBtn = e.target.closest("[data-gpa-level]");
      if (gpaBtn) {
        store.mutate(function (st) { st.gpaLevel = gpaBtn.getAttribute("data-gpa-level"); });
        showToast("已更新开学 GPA 保护档位");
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
        showToast(choice === "cloud" ? "已采用云端版本" : "已保留本地版本（推送时将同步到飞书）");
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

      if (e.target.id === "btn-cfg-save-cloud") {
        var existingRelay = loadCloudRelay();
        var cUrl = ($("cfg-cloud-url") && $("cfg-cloud-url").value || "").trim();
        var cTokInput = ($("cfg-cloud-token") && $("cfg-cloud-token").value || "").trim();
        var cTok = cTokInput || existingRelay.token;
        var cMem = ($("cfg-cloud-member") && $("cfg-cloud-member").value || "").trim();
        if (!isValidCloudUrl(cUrl)) {
          ui.fsSettingsLogTone = "danger";
          ui.fsSettingsLog = "❌ 请输入合法的 HTTPS Worker 地址（如 https://xxx.workers.dev）";
          render();
          return;
        }
        if (!cTok) {
          ui.fsSettingsLogTone = "danger";
          ui.fsSettingsLog = "❌ 请输入云中转访问口令（RELAY_ACCESS_TOKEN）";
          render();
          return;
        }
        saveCloudRelay(cUrl, cTok);
        if (cMem) store.mutate(function (st) { st.teamProfile.memberName = cMem; });
        ui.fsSettingsLogTone = "ok";
        ui.fsSettingsLog = "✅ 手机云中转已保存至当前设备浏览器（绝不写入导出备份 JSON），现在可点「测试连通性」或直接 Dry-Run 预检！";
        showToast("云中转配置已保存");
        render();
        return;
      }

      if (e.target.id === "btn-cfg-test-cloud") {
        var rNow = loadCloudRelay();
        var tUrl = normalizeCloudUrl(($("cfg-cloud-url") && $("cfg-cloud-url").value) || rNow.url);
        var tTok = (($("cfg-cloud-token") && $("cfg-cloud-token").value) || rNow.token || "").trim();
        if (!isValidCloudUrl(tUrl) || !tTok) {
          ui.fsSettingsLogTone = "warn";
          ui.fsSettingsLog = "请先填写合法的 HTTPS Worker 地址与访问口令再测试。";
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
                ? ("✅ 云中转连通成功！（飞书 Webhook 已就绪" + (d.signed ? "·已验签" : "") + "）")
                : "⚠ Worker 已连通且口令通过，但尚未在 Cloudflare 配置 FEISHU_TEAM_WEBHOOK_URL";
              showToast(d.webhookReady ? "云中转连通成功！" : "Worker 已连通，请补配 Webhook 环境变量");
            } else {
              ui.fsSettingsLogTone = "danger";
              ui.fsSettingsLog = "❌ 云中转校验未通过：" + (d.error || "口令或服务异常");
              showToast("云中转测试失败");
            }
            render();
          })
          .catch(function (err) {
            ui.feishuBusy = "";
            ui.fsSettingsLogTone = "danger";
            ui.fsSettingsLog = "❌ 无法访问 Worker 地址：" + err.message;
            render();
          });
        return;
      }

      if (e.target.id === "btn-cfg-clear-cloud") {
        clearCloudRelay();
        ui.fsSettingsLogTone = "info";
        ui.fsSettingsLog = "已清除当前设备浏览器的云中转配置。";
        showToast("已清除本机云中转配置");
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
          showToast(ui.feishu.available ? "飞书连接状态已刷新" : "本机服务未连接，仍可使用离线功能");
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
            ui.feishuLastLogTone = d.ok ? "ok" : "danger";
            ui.feishuLastLog = d.ok ? "✅ 已核对全部 6 张绑定数据表结构正常！" : ("❌ 核对失败：" + (d.error || "未知错误"));
            render();
          })
          .catch(function (err) {
            ui.feishuBusy = "";
            ui.feishuLastLogTone = "danger";
            ui.feishuLastLog = "❌ 核对异常：" + err.message;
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
              ui.feishuLastLogTone = st.conflicts > 0 ? "warn" : "ok";
              ui.feishuLastLog = (st.conflicts > 0 ? "⚠ 拉取完成但存在 " + st.conflicts + " 项双端冲突：" : "✅ 6 表拉取对账完成：") +
                "学时(+" + st.addedLogs + "/改" + st.updatedLogs + ") · 错题(+" + st.addedMk + "/改" + st.updatedMk + ") · 任务(改" + st.updatedTasks + ") · 模考(改" + st.updatedExams + ") · 全年基准(" + (d.annualCount || 0) + "条只读)";
              showToast(st.conflicts > 0 ? ("拉取完成，请先处理 " + st.conflicts + " 项冲突") : "6 表拉取与对账完成！");
            } else {
              ui.feishuLastLogTone = "danger";
              ui.feishuLastLog = "❌ 拉取失败（未修改本地数据）：" + (d.error || "未知错误");
              showToast("拉取失败");
            }
            render();
          })
          .catch(function (err) {
            ui.feishuBusy = "";
            ui.feishuLastLogTone = "danger";
            ui.feishuLastLog = "❌ 拉取异常：" + err.message;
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
              var sm = d.summary || {};
              ui.feishuLastLogTone = "ok";
              ui.feishuLastLog = "✅ 差异推送完成（均已过 dry-run）：学时(+" + sm.logs.created + "/改" + sm.logs.updated + "/跳" + sm.logs.skipped + ") · 错题(+" + sm.mistakes.created + "/改" + sm.mistakes.updated + "/跳" + sm.mistakes.skipped + ") · 任务(改" + sm.tasks.updated + "/跳" + sm.tasks.skipped + ") · 模考(改" + sm.exams.updated + "/跳" + sm.exams.skipped + ")";
              showToast("本地变更已同步到飞书！");
            } else {
              ui.feishuLastLogTone = "danger";
              ui.feishuLastLog = "❌ 推送中断：" + (d.error || "未知错误");
              showToast("推送失败，请查看详情");
            }
            render();
          })
          .catch(function (err) {
            ui.feishuBusy = "";
            ui.feishuLastLogTone = "danger";
            ui.feishuLastLog = "❌ 推送异常：" + err.message;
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
          if (d.ok) { ui.feishu.config = d.config; render(); showToast("已选定飞书群：" + cname); }
        });
        return;
      }

      if (e.target.id === "btn-fs-load-chats") {
        fetch("./api/feishu/chats", { cache: "no-store" })
          .then(function (r) { return r.json(); })
          .then(function (d) {
            if (d.ok) { ui.feishuChats = d.chats || []; render(); showToast("已拉取 " + ui.feishuChats.length + " 个群聊"); }
            else { showToast("拉取群列表失败：" + (d.error || "")); }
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
          if (d.ok) { ui.feishu.config = d.config; render(); showToast("已绑定队友群：" + tcname); }
        });
        return;
      }

      if (e.target.id === "btn-team-load-chats") {
        fetch("./api/feishu/chats", { cache: "no-store" })
          .then(function (r) { return r.json(); })
          .then(function (d) {
            if (d.ok) { ui.feishuChats = d.chats || []; render(); showToast("已拉取 " + ui.feishuChats.length + " 个群聊，点击即可绑定为队友群"); }
            else { showToast("拉取群列表失败：" + (d.error || "")); }
          });
        return;
      }

      if (e.target.id === "btn-team-copy") {
        var curTm = S.computeMetrics(store.state);
        var td = buildTeamDailySummary(store.state, curTm);
        var mName = (($("team-member-name") && $("team-member-name").value) || td.memberName || "成员").trim();
        var mTrack = (($("team-main-track") && $("team-main-track").value) || td.mainTrack || "综合推进").trim();
        var mSum = (($("team-summary") && $("team-summary").value) || td.completedSummary || "今日按计划推进中").trim();
        var mBlk = (($("team-blocker") && $("team-blocker").value) || td.blocker || "暂无阻塞").trim();
        var copyTxt = [
          "📌 队友学习进度同步 · " + mName + "（" + td.date + "）",
          "主线方向：" + mTrack + " ｜ 今日有效学时：" + td.effectiveHours + "h",
          "今日完成摘要：" + mSum,
          "当前卡点：" + mBlk
        ].join("\n");
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(copyTxt).then(function () { showToast("脱敏进度摘要已复制！"); }).catch(function () { showToast("剪贴板不可用，请手动复制卡片内容"); });
        } else {
          showToast("请手动复制卡片预览内容");
        }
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
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(fullText).then(function () { showToast("战报 Markdown 已复制！"); }).catch(function () { showToast("剪贴板不可用，请从文本框复制"); });
        } else {
          showToast("请从文本框 Ctrl+C 复制");
        }
        return;
      }

      if (e.target.id === "btn-fs-push-now") {
        var chSel = ($("fs-channel") && $("fs-channel").value) || "webhook";
        var pTitle = ($("fs-preview-title") && $("fs-preview-title").value) || "2027 寒假战报";
        var pMd = ($("fs-preview-md") && $("fs-preview-md").value) || "";
        var mmNow = S.computeMetrics(store.state);
        var defaultColor = ui.feishuReportKind === "fuse"
          ? (mmNow.fuse.status === "tripped" ? "red" : (mmNow.fuse.status === "passed" ? "green" : "orange"))
          : (ui.feishuReportKind === "weekly" ? "blue" : "indigo");
        sendFeishuPush({ channel: chSel, kind: ui.feishuReportKind, title: pTitle, templateColor: defaultColor, markdown: pMd });
        return;
      }
    });

    // Live input preview for team sync form (updates preview card in-place without swallowing button clicks)
    root.addEventListener("input", function (e) {
      var el = e.target;
      if (!el || (el.id !== "team-member-name" && el.id !== "team-main-track" && el.id !== "team-summary" && el.id !== "team-blocker")) return;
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
        showToast(el.value === "force_trip" ? "已开启手动从严熔断保护" : "已恢复按 1/31 首考实证自动判定");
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
        if (!S.computeMetrics(store.state).fuse.v2Unlocked) {
          el.checked = false;
          showToast("1/31 首考未放行，暂禁止标记 V2.0 任务完成！");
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
      if (el.id === "chk-team-table") { ui.teamSyncToTable = !!el.checked; return; }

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
