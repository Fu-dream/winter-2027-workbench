/* Zero-Dependency Optional Account & Supabase Auth Client (Phase 3 P0-06)
 * - Strictly native fetch against allowlisted Supabase Auth & PostgREST endpoints.
 * - Never exposes live sessions, tokens, or arbitrary authed fetch on window.
 * - Enforces HTTPS single-label *.supabase.co origin, publishable/anon key checks,
 *   non-extractable Web Crypto AES-GCM vault for optional remember-device,
 *   single-flight refresh rotation with Web Locks / IDB lease fencing, and
 *   scope=local sign-out.
 */
(function (global) {
  "use strict";

  var P = global.WorkbenchPlans;
  var S = global.WorkbenchStore;

  var MAX_PUBLIC_CONFIG_BYTES = 4096;
  var MAX_META_RESPONSE_BYTES = 256 * 1024;
  var MAX_PLAN_RESPONSE_BYTES = 4 * 1024 * 1024;
  var AUTH_TIMEOUT_MS = 15000;
  var LIST_TIMEOUT_MS = 12000;
  var BODY_TIMEOUT_MS = 25000;
  var LOGOUT_TIMEOUT_MS = 5000;
  var REFRESH_EARLY_SEC = 60;
  var RESEND_MIN_COOLDOWN_MS = 60000;
  var LEASE_TTL_MS = 45000;
  var LEASE_RENEW_MS = 10000;

  var SUPABASE_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.supabase\.co$/;
  var PUBLIC_FQDN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
  var PRIVATE_TLD_RE = /\.(?:local|internal|lan|home|arpa|localhost|localdomain|home\.arpa)$/i;
  var IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
  var PUBLISHABLE_KEY_RE = /^sb_publishable_[A-Za-z0-9_-]{16,}$/;
  var SECRET_KEY_RE = /^sb_secret_/i;
  var UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  var PLAN_ID_RE = /^p_[0-9a-f]{32}$/;
  var SELECT_META_COLS = "user_id,plan_id,revision,updated_at,write_id";
  var SELECT_DETAIL_COLS = "user_id,plan_id,revision,updated_at,write_id,payload";

  function isPlainObject(v) {
    return v !== null && typeof v === "object" && !Array.isArray(v);
  }

  function hasOwn(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
  }

  function randomHex(byteCount) {
    var bytes = new Uint8Array(byteCount);
    if (global.crypto && typeof global.crypto.getRandomValues === "function") {
      global.crypto.getRandomValues(bytes);
    } else {
      throw new Error("SECURE_RANDOM_UNAVAILABLE");
    }
    var hex = "";
    for (var i = 0; i < bytes.length; i++) {
      var h = bytes[i].toString(16);
      hex += h.length === 1 ? "0" + h : h;
    }
    return hex;
  }

  function maskEmail(email) {
    var s = String(email || "").trim();
    var at = s.indexOf("@");
    if (at <= 0) return s ? "***" : "";
    var local = s.slice(0, at);
    var domain = s.slice(at + 1);
    var head = local.length <= 2 ? local.slice(0, 1) : local.slice(0, 2);
    return head + "***@" + domain;
  }

  function normalizeEmail(raw) {
    return String(raw || "").trim();
  }

  function isValidEmailShape(email) {
    var s = normalizeEmail(email);
    return s.length >= 5 && s.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
  }

  function decodeBase64UrlJson(segment) {
    if (typeof segment !== "string" || !/^[A-Za-z0-9_-]+$/.test(segment)) return null;
    var b64 = segment.replace(/-/g, "+").replace(/_/g, "/");
    var pad = b64.length % 4;
    if (pad === 2) b64 += "==";
    else if (pad === 3) b64 += "=";
    else if (pad === 1) return null;
    try {
      var bin = global.atob(b64);
      var bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      var text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      var parsed = JSON.parse(text);
      return isPlainObject(parsed) ? parsed : null;
    } catch (e) {
      return null;
    }
  }

  function normalizeProjectUrl(rawUrl) {
    if (typeof rawUrl !== "string") {
      return { ok: false, error: "项目地址必须是文字，格式如 https://你的项目.supabase.co" };
    }
    var trimmed = rawUrl.trim();
    if (!trimmed) {
      return { ok: false, error: "请填写项目地址（Project URL）。" };
    }
    if (trimmed.indexOf("\\") !== -1 || /[\s\x00-\x1f]/.test(trimmed)) {
      return { ok: false, error: "项目地址包含非法空白或反斜杠，请只填写 https://项目编号.supabase.co。" };
    }
    if (!/^https:\/\//i.test(trimmed)) {
      return { ok: false, error: "项目地址必须使用 HTTPS 协议（https://项目编号.supabase.co）。" };
    }
    // Reject explicit port or userinfo in raw authority before URL parsing normalizes :443
    var afterProto = trimmed.slice(8);
    var slashIdx = afterProto.indexOf("/");
    var authority = slashIdx === -1 ? afterProto : afterProto.slice(0, slashIdx);
    if (!authority || authority.indexOf("@") !== -1 || authority.indexOf(":") !== -1) {
      return { ok: false, error: "项目地址不能包含账号信息或自定义端口。" };
    }
    var u;
    try {
      u = new URL(trimmed);
    } catch (e) {
      return { ok: false, error: "项目地址格式无效，请检查是否完整复制。" };
    }
    if (u.protocol !== "https:" || u.username || u.password || u.port) {
      return { ok: false, error: "项目地址仅允许标准 HTTPS 域名。" };
    }
    if (u.pathname !== "/" || u.search !== "" || u.hash !== "") {
      return { ok: false, error: "项目地址不能包含子路径、查询参数或锚点，只保留根域名即可。" };
    }
    var host = u.hostname.toLowerCase();
    if (SUPABASE_HOST_RE.test(host)) {
      var projectRef = host.slice(0, -".supabase.co".length);
      return {
        ok: true,
        origin: "https://" + host,
        host: host,
        projectRef: projectRef,
        provider: "supabase"
      };
    }
    if (
      host === "localhost" ||
      host.indexOf(":") !== -1 ||
      IPV4_RE.test(host) ||
      PRIVATE_TLD_RE.test(host) ||
      !PUBLIC_FQDN_RE.test(host)
    ) {
      return { ok: false, error: "项目地址必须是公网 HTTPS 域名（Supabase 项目地址或自建同步 HTTPS 域名），拒绝内网或 IP 地址。" };
    }
    var tld = host.slice(host.lastIndexOf(".") + 1);
    if (!/^[a-z]{2,24}$/.test(tld)) {
      return { ok: false, error: "项目地址域名格式无效，请检查是否填写了完整的 HTTPS 域名。" };
    }
    return {
      ok: true,
      origin: "https://" + host,
      host: host,
      projectRef: host,
      provider: "selfhosted"
    };
  }

  function validatePublicKey(rawKey, expectedRef) {
    if (typeof rawKey !== "string") {
      return { ok: false, error: "请填写公开连接码（Publishable Key 或旧版 Anon Key）。" };
    }
    var key = rawKey.trim();
    if (!key) {
      return { ok: false, error: "请填写公开连接码（Publishable Key 或旧版 Anon Key）。" };
    }
    if (key.length > 2048 || /[\s\x00-\x1f\x7f]/.test(key)) {
      return { ok: false, error: "公开连接码包含空白或非法字符，请重新完整复制。" };
    }
    if (SECRET_KEY_RE.test(key)) {
      return { ok: false, error: "这是管理员密钥（Secret Key），不能填入学习工作台，请改填公开连接码（Publishable Key）。" };
    }
    if (/^(postgres|postgresql|smtp|smtps|mysql|redis):\/\//i.test(key) || /BEGIN [A-Z ]*PRIVATE KEY/i.test(key)) {
      return { ok: false, error: "这是数据库或服务端私钥，不能填入学习工作台。" };
    }
    if (PUBLISHABLE_KEY_RE.test(key)) {
      return { ok: true, key: key, keyKind: "publishable" };
    }
    // Check legacy anon JWT strictly
    var parts = key.split(".");
    if (parts.length === 3) {
      var hdr = decodeBase64UrlJson(parts[0]);
      var pl = decodeBase64UrlJson(parts[1]);
      if (!hdr || !pl || !parts[2] || !/^[A-Za-z0-9_-]{16,}$/.test(parts[2])) {
        return { ok: false, error: "公开连接码格式无法识别，请检查是否复制完整。" };
      }
      var role = typeof pl.role === "string" ? pl.role : "";
      if (role === "service_role" || role === "supabase_admin" || role === "postgres") {
        return { ok: false, error: "这是管理员密钥（service_role），不能填入学习工作台，请改填公开连接码。" };
      }
      if (role !== "anon") {
        return { ok: false, error: "这看起来不是项目公开连接码（例如误填了个人访问令牌），请改填 Publishable Key 或旧版 Anon Key。" };
      }
      if (hasOwn(pl, "sub") && pl.sub) {
        return { ok: false, error: "不能把个人会话令牌当作项目公开连接码使用。" };
      }
      if (typeof pl.iss === "string" && pl.iss !== "supabase" && pl.iss.indexOf(".supabase.co") === -1) {
        return { ok: false, error: "该连接码不是合法的 Supabase 公开连接码。" };
      }
      if (typeof pl.ref === "string" && expectedRef && pl.ref.toLowerCase() !== String(expectedRef).toLowerCase()) {
        return { ok: false, error: "公开连接码对应的项目与上面填写的项目地址不匹配，请核对是否来自同一个项目。" };
      }
      return { ok: true, key: key, keyKind: "anon_jwt" };
    }
    return { ok: false, error: "公开连接码格式不受支持，请填写以 sb_publishable_ 开头的新版公开连接码或旧版 anon key。" };
  }

  function parsePublicConfigFile(rawText) {
    if (typeof rawText !== "string") {
      return { ok: false, error: "连接文件必须是文本格式。" };
    }
    var bytes = P.utf8ByteLength(rawText);
    if (bytes === 0 || bytes > MAX_PUBLIC_CONFIG_BYTES) {
      return { ok: false, error: "连接文件大小无效（须不超过 4 KiB）。" };
    }
    var safety = P.scanJsonSafety(rawText, 8);
    if (!safety.ok) {
      return { ok: false, error: "连接文件 JSON 安全检查未通过：" + (safety.error || "格式异常") };
    }
    var obj;
    try {
      obj = JSON.parse(rawText);
    } catch (e) {
      return { ok: false, error: "连接文件不是合法的 JSON。" };
    }
    if (!isPlainObject(obj)) {
      return { ok: false, error: "连接文件顶层必须是 JSON 对象。" };
    }
    var allowed = { configVersion: true, projectUrl: true, publishableKey: true, anonKey: true, provider: true, inviteRequired: true };
    var keys = Object.keys(obj);
    for (var i = 0; i < keys.length; i++) {
      if (!allowed[keys[i]]) {
        return { ok: false, error: "连接文件包含不允许的多余字段（" + keys[i] + "），已拒绝读取。" };
      }
    }
    if (obj.configVersion !== 1) {
      return { ok: false, error: "连接文件版本不受支持（仅支持 configVersion: 1）。" };
    }
    if (hasOwn(obj, "provider") && obj.provider !== undefined && obj.provider !== "supabase" && obj.provider !== "selfhosted") {
      return { ok: false, error: "连接文件服务类型字段无效。" };
    }
    if (hasOwn(obj, "inviteRequired") && obj.inviteRequired !== undefined && typeof obj.inviteRequired !== "boolean") {
      return { ok: false, error: "连接文件邀请码标记格式无效。" };
    }
    var hasPub = hasOwn(obj, "publishableKey") && obj.publishableKey !== undefined && obj.publishableKey !== null && obj.publishableKey !== "";
    var hasAnon = hasOwn(obj, "anonKey") && obj.anonKey !== undefined && obj.anonKey !== null && obj.anonKey !== "";
    if (hasPub === hasAnon) {
      return { ok: false, error: "连接文件必须且只能包含 publishableKey 或 anonKey 其中一项。" };
    }
    var urlCheck = normalizeProjectUrl(obj.projectUrl);
    if (!urlCheck.ok) return urlCheck;
    var keyCheck = validatePublicKey(hasPub ? obj.publishableKey : obj.anonKey, urlCheck.projectRef);
    if (!keyCheck.ok) return keyCheck;

    return {
      ok: true,
      config: {
        configVersion: 1,
        projectUrl: urlCheck.origin,
        projectHost: urlCheck.host,
        projectRef: urlCheck.projectRef,
        provider: obj.provider || urlCheck.provider || "supabase",
        inviteRequired: obj.inviteRequired === true,
        publicKey: keyCheck.key,
        keyKind: keyCheck.keyKind
      }
    };
  }

  function exportPublicConfigJson(config) {
    if (!config || !config.projectUrl || !config.publicKey) {
      throw new Error("当前还没有已保存的公开连接配置。");
    }
    var u = normalizeProjectUrl(config.projectUrl);
    if (!u.ok) throw new Error(u.error);
    var k = validatePublicKey(config.publicKey, u.projectRef);
    if (!k.ok) throw new Error(k.error);
    var out = {
      configVersion: 1,
      projectUrl: u.origin,
      publishableKey: k.key
    };
    if ((config.provider || u.provider) === "selfhosted") {
      out.provider = "selfhosted";
      if (typeof config.inviteRequired === "boolean") out.inviteRequired = config.inviteRequired;
    }
    return JSON.stringify(out, null, 2);
  }

  function checkCloudEnvironment() {
    if (global.location && global.location.protocol === "file:") {
      return { supported: false, reason: "请用电脑版、安装版或安全网址打开，再登录同步。" };
    }
    if (global.isSecureContext === false) {
      return { supported: false, reason: "当前页面不是安全上下文（需 HTTPS 或本机回环地址），暂不支持账号登录。" };
    }
    if (!global.crypto || !global.crypto.subtle || typeof global.crypto.getRandomValues !== "function") {
      return { supported: false, reason: "当前浏览器不支持安全加密接口（Web Crypto），暂不支持账号登录。" };
    }
    if (!global.indexedDB) {
      return { supported: false, reason: "当前浏览器不可用本地数据库（IndexedDB），暂不支持账号同步。" };
    }
    return { supported: true, reason: "" };
  }

  function decodeJwtExpirySec(jwt) {
    if (typeof jwt !== "string") return null;
    var parts = jwt.split(".");
    if (parts.length !== 3) return null;
    var pl = decodeBase64UrlJson(parts[1]);
    if (!pl || typeof pl.exp !== "number" || !Number.isFinite(pl.exp)) return null;
    return pl.exp;
  }

  function parseRetryAfterMs(headerVal, nowMs) {
    if (!headerVal) return 0;
    var s = String(headerVal).trim();
    if (/^\d+$/.test(s)) {
      return Math.min(3600000, parseInt(s, 10) * 1000);
    }
    var ts = Date.parse(s);
    if (Number.isFinite(ts) && ts > nowMs) {
      return Math.min(3600000, ts - nowMs);
    }
    return 0;
  }

  function readResponseTextWithCap(res, maxBytes) {
    var cl = res.headers && typeof res.headers.get === "function" ? res.headers.get("content-length") : null;
    if (cl && /^\d+$/.test(cl.trim()) && parseInt(cl.trim(), 10) > maxBytes) {
      return Promise.reject({ code: "RESPONSE_TOO_LARGE", message: "服务端返回数据过大，已保护性中止。" });
    }
    if (res.body && typeof res.body.getReader === "function") {
      var reader = res.body.getReader();
      var chunks = [];
      var total = 0;
      function pump() {
        return reader.read().then(function (step) {
          if (step.done) {
            var merged = new Uint8Array(total);
            var offset = 0;
            for (var i = 0; i < chunks.length; i++) {
              merged.set(chunks[i], offset);
              offset += chunks[i].length;
            }
            return new TextDecoder("utf-8").decode(merged);
          }
          var val = step.value;
          if (val) {
            total += val.byteLength;
            if (total > maxBytes) {
              try { reader.cancel(); } catch (e) {}
              throw { code: "RESPONSE_TOO_LARGE", message: "服务端返回数据超出安全上限。" };
            }
            chunks.push(val);
          }
          return pump();
        });
      }
      return pump();
    }
    return res.text().then(function (txt) {
      if (P.utf8ByteLength(txt) > maxBytes) {
        throw { code: "RESPONSE_TOO_LARGE", message: "服务端返回数据超出安全上限。" };
      }
      return txt;
    });
  }

  function looksLikeHtmlGateway(res, text) {
    var ct = res.headers && typeof res.headers.get === "function" ? String(res.headers.get("content-type") || "") : "";
    if (/text\/html/i.test(ct)) return true;
    var t = String(text || "").trim();
    return t.indexOf("<!DOCTYPE") === 0 || t.indexOf("<!doctype") === 0 || t.indexOf("<html") === 0 || t.indexOf("<HTML") === 0;
  }

  function classifyAuthError(status, payload, retryAfterMs, contextKind) {
    var errCode = String((payload && (payload.error_code || payload.code || payload.error)) || "").toLowerCase();
    var rawMsg = String((payload && (payload.msg || payload.message || payload.error_description || payload.error)) || "");
    var low = rawMsg.toLowerCase();

    if (status === 429 || errCode.indexOf("rate_limit") !== -1 || errCode === "over_email_send_rate_limit" || errCode === "over_request_rate_limit") {
      var secs = retryAfterMs > 0 ? Math.ceil(retryAfterMs / 1000) : 0;
      return {
        code: "RATE_LIMITED",
        retryAfterMs: retryAfterMs,
        message: secs > 0 ? ("操作有点频繁，请约 " + secs + " 秒后再试。") : "操作有点频繁，请过一会儿再试。"
      };
    }
    if (errCode === "captcha_failed" || low.indexOf("captcha") !== -1 || errCode === "mfa_required" || low.indexOf("mfa") !== -1) {
      return { code: "UNSUPPORTED_SECURITY_CHALLENGE", message: "这个服务还需要额外验证，请联系管理者。" };
    }
    if (errCode === "invalid_invite_code") {
      return { code: "INVALID_INVITE_CODE", message: "邀请码不对，请向管理员确认后再试。" };
    }
    if (errCode === "user_already_exists" || low.indexOf("already registered") !== -1) {
      return { code: "USER_ALREADY_EXISTS", message: "这个邮箱已经注册过了，请直接切到登录页登录。" };
    }
    if (errCode === "current_password_invalid") {
      return { code: "CURRENT_PASSWORD_INVALID", message: "现在的密码不对，请重新输入。" };
    }
    if (errCode === "recovery_manual_only") {
      return { code: "RECOVERY_MANUAL_ONLY", message: "自建同步服务未开启自动发信，如忘记密码请联系管理员在服务器重置。" };
    }
    if (errCode === "email_not_confirmed" || low.indexOf("email not confirmed") !== -1) {
      return { code: "EMAIL_NOT_CONFIRMED", message: "请先验证邮箱。可以重新发送验证码。" };
    }
    if (errCode === "invalid_credentials" || low.indexOf("invalid login credentials") !== -1) {
      return { code: "INVALID_CREDENTIALS", message: "邮箱或密码不对，请检查后再试。" };
    }
    if (errCode === "otp_expired" || errCode === "otp_disabled" || low.indexOf("token has expired") !== -1 || low.indexOf("invalid token") !== -1 || low.indexOf("expired or is invalid") !== -1) {
      return { code: "INVALID_OTP", message: "验证码无效或已过期，请检查或重新获取。" };
    }
    if (errCode === "reauthentication_needed" || errCode === "reauthentication_not_valid" || low.indexOf("reauthentication") !== -1) {
      return { code: "REAUTH_NEEDED", needsReauth: true, message: "为了保护账号，再验证一次邮箱。" };
    }
    if (errCode === "email_address_not_authorized" || errCode === "email_provider_disabled" || low.indexOf("not authorized") !== -1 || low.indexOf("smtp") !== -1 || low.indexOf("error sending") !== -1) {
      return { code: "EMAIL_DELIVERY_BLOCKED", message: "这个服务暂时无法发邮件，请联系管理者。你仍可以只用本机。" };
    }
    if (errCode === "weak_password" || low.indexOf("password should be at least") !== -1 || low.indexOf("weak") !== -1) {
      return { code: "WEAK_PASSWORD", message: "密码强度未达到服务要求（建议至少 8 位且包含不同字符），请换一个更长的密码。" };
    }
    if (errCode === "same_password" || low.indexOf("different from the old password") !== -1) {
      return { code: "SAME_PASSWORD", message: "新密码不能与原密码相同。" };
    }
    if (errCode === "refresh_token_not_found" || errCode === "refresh_token_already_used" || errCode === "session_not_found" || errCode === "session_expired" || errCode === "bad_jwt" || errCode === "user_banned") {
      return { code: "SESSION_REVOKED", reauthRequired: true, message: "登录状态已失效，记录还在这台设备，重新登录后继续同步。" };
    }
    if (status === 401 && (low.indexOf("invalid api key") !== -1 || low.indexOf("no api key") !== -1 || errCode === "no_authorization")) {
      return { code: "PUBLIC_CONFIG_REJECTED", message: "连接信息不匹配，请核对项目地址和公开连接码。" };
    }
    if (status === 401 || status === 403) {
      if (contextKind === "login") {
        return { code: "INVALID_CREDENTIALS", message: "邮箱或密码不对，请检查后再试。" };
      }
      return { code: "AUTH_REJECTED", reauthRequired: status === 401, message: "身份验证未通过，请重新登录。" };
    }
    if (status >= 500) {
      return { code: "SERVICE_UNAVAILABLE", transient: true, message: "暂时连不上同步服务，你可以先在本机学习。" };
    }
    return { code: "AUTH_ERROR", message: "请求未能完成，请稍后重试。" };
  }

  /* =========================================================================
   * IDB VAULT & LOCK ADAPTER (over winter2027_cloud_v1*)
   * ========================================================================= */

  function createIdbVault(cloudDb, opts) {
    var options = opts || {};
    var cryptoObj = options.cryptoImpl || global.crypto;
    var locksObj = options.locks !== undefined ? options.locks : (global.navigator && global.navigator.locks ? global.navigator.locks : null);
    var clock = options.clock || { now: function () { return Date.now(); }, setTimeout: global.setTimeout.bind(global), clearTimeout: global.clearTimeout.bind(global) };
    var holderId = "h_" + randomHex(8);

    function idbGet(storeName, key) {
      return new Promise(function (resolve, reject) {
        try {
          var tx = cloudDb.transaction([storeName], "readonly");
          var req = tx.objectStore(storeName).get(key);
          req.onsuccess = function () { resolve(req.result !== undefined ? req.result : null); };
          req.onerror = function () { reject(req.error || new Error("IDB_GET_FAILED")); };
        } catch (e) { reject(e); }
      });
    }

    function idbPut(storeName, value) {
      return new Promise(function (resolve, reject) {
        try {
          var tx = cloudDb.transaction([storeName], "readwrite");
          tx.objectStore(storeName).put(value);
          tx.oncomplete = function () { resolve(true); };
          tx.onerror = function () { reject(tx.error || new Error("IDB_PUT_FAILED")); };
          tx.onabort = function () { reject(tx.error || new Error("IDB_PUT_ABORTED")); };
        } catch (e) { reject(e); }
      });
    }

    function idbDelete(storeName, key) {
      return new Promise(function (resolve, reject) {
        try {
          var tx = cloudDb.transaction([storeName], "readwrite");
          tx.objectStore(storeName).delete(key);
          tx.oncomplete = function () { resolve(true); };
          tx.onerror = function () { reject(tx.error || new Error("IDB_DEL_FAILED")); };
          tx.onabort = function () { reject(tx.error || new Error("IDB_DEL_ABORTED")); };
        } catch (e) { reject(e); }
      });
    }

    function acquireLease(lockName) {
      return new Promise(function (resolve, reject) {
        try {
          var tx = cloudDb.transaction(["leases"], "readwrite");
          var st = tx.objectStore("leases");
          var req = st.get(lockName);
          var granted = null;
          req.onsuccess = function () {
            var now = clock.now();
            var cur = req.result;
            if (cur && cur.holderId !== holderId && cur.expiresAt > now) {
              granted = null;
              return;
            }
            var fence = (cur && typeof cur.fence === "number" ? cur.fence : 0) + 1;
            granted = { lockName: lockName, holderId: holderId, fence: fence, expiresAt: now + LEASE_TTL_MS };
            st.put(granted);
          };
          tx.oncomplete = function () { resolve(granted); };
          tx.onerror = function () { reject(tx.error || new Error("LEASE_FAILED")); };
          tx.onabort = function () { reject(tx.error || new Error("LEASE_ABORTED")); };
        } catch (e) { reject(e); }
      });
    }

    function renewLease(lockName, fence) {
      return new Promise(function (resolve) {
        try {
          var tx = cloudDb.transaction(["leases"], "readwrite");
          var st = tx.objectStore("leases");
          var req = st.get(lockName);
          var ok = false;
          req.onsuccess = function () {
            var cur = req.result;
            if (cur && cur.holderId === holderId && cur.fence === fence) {
              cur.expiresAt = clock.now() + LEASE_TTL_MS;
              st.put(cur);
              ok = true;
            }
          };
          tx.oncomplete = function () { resolve(ok); };
          tx.onerror = function () { resolve(false); };
          tx.onabort = function () { resolve(false); };
        } catch (e) { resolve(false); }
      });
    }

    function releaseLease(lockName, fence) {
      return new Promise(function (resolve) {
        try {
          var tx = cloudDb.transaction(["leases"], "readwrite");
          var st = tx.objectStore("leases");
          var req = st.get(lockName);
          req.onsuccess = function () {
            var cur = req.result;
            if (cur && cur.holderId === holderId && cur.fence === fence) {
              st.delete(lockName);
            }
          };
          tx.oncomplete = function () { resolve(true); };
          tx.onerror = function () { resolve(false); };
          tx.onabort = function () { resolve(false); };
        } catch (e) { resolve(false); }
      });
    }

    function withLock(lockName, fn) {
      if (locksObj && typeof locksObj.request === "function") {
        return locksObj.request(lockName, function () { return fn({ fence: 0, viaWebLocks: true }); });
      }
      // Fallback: IDB lease with 45s TTL and 10s renewal
      var deadline = clock.now() + 12000;
      function tryAcquire() {
        return acquireLease(lockName).then(function (lease) {
          if (lease) {
            var lost = false;
            var renewTimer = clock.setTimeout(function tick() {
              renewLease(lockName, lease.fence).then(function (ok) {
                if (!ok) lost = true;
                else if (renewTimer !== null) renewTimer = clock.setTimeout(tick, LEASE_RENEW_MS);
              });
            }, LEASE_RENEW_MS);
            return Promise.resolve()
              .then(function () { return fn({ fence: lease.fence, viaWebLocks: false, isLost: function () { return lost; } }); })
              .then(function (res) {
                var rt = renewTimer; renewTimer = null;
                if (rt !== null) clock.clearTimeout(rt);
                return releaseLease(lockName, lease.fence).then(function () { return res; });
              }, function (err) {
                var rt = renewTimer; renewTimer = null;
                if (rt !== null) clock.clearTimeout(rt);
                return releaseLease(lockName, lease.fence).then(function () { throw err; });
              });
          }
          if (clock.now() >= deadline) {
            return Promise.reject({ code: "LOCK_BUSY", message: "另一个窗口正在同步或刷新登录，请稍候。" });
          }
          return new Promise(function (r) { clock.setTimeout(r, 120); }).then(tryAcquire);
        });
      }
      return tryAcquire();
    }

    function ensureAesKey(owner) {
      return idbGet("vault", [owner, "aesKey"]).then(function (rec) {
        if (rec && rec.key) return rec.key;
        if (!cryptoObj || !cryptoObj.subtle) throw new Error("WEB_CRYPTO_UNAVAILABLE");
        return cryptoObj.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]).then(function (key) {
          return idbPut("vault", { owner: owner, kind: "aesKey", key: key, createdAt: new Date(clock.now()).toISOString() }).then(function () {
            return key;
          });
        });
      });
    }

    function buildAad(owner, generation) {
      return new TextEncoder().encode(owner + "\n" + String(generation) + "\nv1");
    }

    return {
      hasReliableMutex: function () {
        return !!(locksObj && typeof locksObj.request === "function") || !!cloudDb;
      },
      withLock: withLock,
      getSetting: function (key) { return idbGet("settings", key); },
      putSetting: function (record) { return idbPut("settings", record); },
      deleteSetting: function (key) { return idbDelete("settings", key); },
      getSessionMeta: function (owner) {
        return idbGet("vault", [owner, "session"]).then(function (rec) {
          if (!rec) return null;
          return {
            owner: rec.owner,
            generation: rec.generation || 0,
            valid: !!rec.valid,
            refreshInFlight: !!rec.refreshInFlight,
            revoked: !!rec.revoked,
            emailMasked: rec.emailMasked || "",
            updatedAt: rec.updatedAt || ""
          };
        });
      },
      markRefreshInFlight: function (owner, expectedGen, inFlight) {
        return new Promise(function (resolve, reject) {
          try {
            var tx = cloudDb.transaction(["vault"], "readwrite");
            var st = tx.objectStore("vault");
            var req = st.get([owner, "session"]);
            var ok = false;
            req.onsuccess = function () {
              var cur = req.result;
              if (!cur || !cur.valid || cur.revoked || cur.generation !== expectedGen) return;
              cur.refreshInFlight = !!inFlight;
              cur.updatedAt = new Date(clock.now()).toISOString();
              st.put(cur);
              ok = true;
            };
            tx.oncomplete = function () { resolve(ok); };
            tx.onerror = function () { reject(tx.error || new Error("VAULT_MARK_FAILED")); };
            tx.onabort = function () { reject(tx.error || new Error("VAULT_MARK_ABORT")); };
          } catch (e) { reject(e); }
        });
      },
      saveEncryptedRefresh: function (owner, secretObj, generation) {
        return ensureAesKey(owner).then(function (aesKey) {
          var iv = new Uint8Array(12);
          cryptoObj.getRandomValues(iv);
          var plain = new TextEncoder().encode(JSON.stringify(secretObj));
          var aad = buildAad(owner, generation);
          return cryptoObj.subtle.encrypt({ name: "AES-GCM", iv: iv, additionalData: aad }, aesKey, plain).then(function (cipherBuf) {
            return idbPut("vault", {
              owner: owner,
              kind: "session",
              iv: iv,
              ciphertext: new Uint8Array(cipherBuf),
              generation: generation,
              valid: true,
              revoked: false,
              refreshInFlight: false,
              emailMasked: secretObj.emailMasked || "",
              updatedAt: new Date(clock.now()).toISOString()
            });
          });
        });
      },
      loadEncryptedRefresh: function (owner) {
        return Promise.all([
          idbGet("vault", [owner, "aesKey"]),
          idbGet("vault", [owner, "session"])
        ]).then(function (pair) {
          var keyRec = pair[0];
          var sessRec = pair[1];
          if (!sessRec || !sessRec.valid || sessRec.revoked) {
            return { ok: false, reason: sessRec && sessRec.revoked ? "revoked" : "absent", record: sessRec || null };
          }
          if (sessRec.refreshInFlight) {
            return { ok: false, reason: "unknown_rotation", record: sessRec };
          }
          if (!keyRec || !keyRec.key || !sessRec.iv || !sessRec.ciphertext) {
            return { ok: false, reason: "corrupt", record: sessRec };
          }
          var aad = buildAad(owner, sessRec.generation);
          return cryptoObj.subtle.decrypt(
            { name: "AES-GCM", iv: sessRec.iv, additionalData: aad },
            keyRec.key,
            sessRec.ciphertext
          ).then(function (plainBuf) {
            var parsed = JSON.parse(new TextDecoder("utf-8").decode(plainBuf));
            return { ok: true, data: parsed, generation: sessRec.generation };
          }).catch(function () {
            return { ok: false, reason: "decrypt_failed", record: sessRec };
          });
        });
      },
      clearOwnerVault: function (owner) {
        return new Promise(function (resolve, reject) {
          try {
            var tx = cloudDb.transaction(["vault"], "readwrite");
            var st = tx.objectStore("vault");
            st.delete([owner, "session"]);
            st.delete([owner, "aesKey"]);
            tx.oncomplete = function () { resolve(true); };
            tx.onerror = function () { reject(tx.error || new Error("VAULT_CLEAR_FAILED")); };
            tx.onabort = function () { reject(tx.error || new Error("VAULT_CLEAR_ABORT")); };
          } catch (e) { reject(e); }
        });
      }
    };
  }

  /* =========================================================================
   * ACCOUNT CLIENT CLOSURE FACTORY (Section 1.3 & 1.6)
   * ========================================================================= */

  function createAccountClient(options) {
    var opts = options || {};
    var vault = opts.vault || null;
    var fetchImpl = opts.fetchImpl || (typeof global.fetch === "function" ? global.fetch.bind(global) : null);
    var clock = opts.clock || {
      now: function () { return Date.now(); },
      setTimeout: global.setTimeout.bind(global),
      clearTimeout: global.clearTimeout.bind(global)
    };
    var envCheck = opts.envCheck || checkCloudEnvironment;
    var onBroadcast = typeof opts.onAuthBroadcast === "function" ? opts.onAuthBroadcast : function (msg) {
      if (S && typeof S.broadcastAccountChange === "function") S.broadcastAccountChange(msg);
    };

    var LOGOUT_FALLBACK_KEY = "winter2027_cloud_logout_guard_v1";

    // Strictly private closure state — NEVER exposed on window!
    var projectConfig = null; // { configVersion:1, projectUrl, projectHost, projectRef, publicKey, keyKind }
    var configGeneration = 0;
    var sessionEpoch = 0;
    var phase = "guest"; // guest | authenticating | verifying | ready | offline | reauthRequired | signingOut
    var session = null; // { owner, userId, emailMasked, accessToken, refreshToken, expiresAtMs, remember, vaultGeneration }
    var recoverySession = null; // { accessToken, emailMasked, createdAtMs } — isolated memory ONLY
    var refreshPromise = null;
    var activeControllers = [];
    var resendCooldownUntil = 0;
    var reauthCooldownUntil = 0;
    var lastError = { code: "", message: "" };
    var sessionListeners = [];

    function emitChange() {
      var snap = inspect();
      sessionListeners.slice().forEach(function (fn) {
        try { fn(snap); } catch (e) {}
      });
    }

    function abortAllInFlight() {
      var list = activeControllers.slice();
      activeControllers = [];
      for (var i = 0; i < list.length; i++) {
        try { list[i].abort(); } catch (e) {}
      }
    }

    function setPhase(nextPhase, errObj) {
      phase = nextPhase;
      lastError = errObj ? { code: errObj.code || "", message: errObj.message || "" } : { code: "", message: "" };
      emitChange();
    }

    function buildSafeError(code, message, extra) {
      return Object.assign({ ok: false, code: code, message: message }, extra || {});
    }

    function ensureConfigured() {
      var env = envCheck();
      if (!env.supported) {
        return { ok: false, error: buildSafeError("ENV_UNSUPPORTED", env.reason) };
      }
      if (!projectConfig || !projectConfig.projectUrl || !projectConfig.publicKey) {
        return { ok: false, error: buildSafeError("NOT_CONFIGURED", "尚未连接同步服务，请先导入连接文件或填写公开配置。") };
      }
      if (!fetchImpl) {
        return { ok: false, error: buildSafeError("FETCH_UNAVAILABLE", "当前环境不支持网络请求。") };
      }
      return { ok: true };
    }

    // Strictly allowlisted private transport — fixed paths, no redirect, no cookies, byte-capped body
    function rawRequest(reqOpts) {
      var cfg = projectConfig;
      var capConfigGen = configGeneration;
      if (!cfg) return Promise.reject({ code: "NOT_CONFIGURED", message: "尚未连接同步服务。" });

      var relPath = String(reqOpts.relativePath || "");
      if (
        relPath.indexOf("/auth/v1/") !== 0 &&
        relPath.indexOf("/rest/v1/wb_plans_v1") !== 0 &&
        relPath.indexOf("/rest/v1/wb_profiles_v1") !== 0
      ) {
        return Promise.reject({ code: "PATH_FORBIDDEN", message: "禁止访问非白名单路径。" });
      }

      var targetUrl;
      try {
        targetUrl = new URL(relPath, cfg.projectUrl);
      } catch (e) {
        return Promise.reject({ code: "BAD_URL", message: "请求地址无效。" });
      }
      if (targetUrl.origin !== cfg.projectUrl) {
        return Promise.reject({ code: "ORIGIN_MISMATCH", message: "请求目标与已确认的服务不一致，已拦截。" });
      }

      var headers = {
        "apikey": cfg.publicKey,
        "Accept": "application/json"
      };
      if (reqOpts.authKind === "U") {
        var tok = reqOpts.accessToken || (session && session.accessToken);
        if (!tok) return Promise.reject({ code: "NO_SESSION", reauthRequired: true, message: "登录状态已失效，请重新登录。" });
        headers["Authorization"] = "Bearer " + tok;
      } else if (reqOpts.authKind === "R") {
        if (!recoverySession || !recoverySession.accessToken) {
          return Promise.reject({ code: "NO_RECOVERY_SESSION", message: "找回密码会话已失效，请重新获取验证码。" });
        }
        headers["Authorization"] = "Bearer " + recoverySession.accessToken;
      }
      if (reqOpts.prefer) {
        headers["Prefer"] = reqOpts.prefer;
      }

      var bodyStr = undefined;
      if (reqOpts.body !== undefined) {
        bodyStr = JSON.stringify(reqOpts.body);
        headers["Content-Type"] = "application/json";
      }

      var controller = typeof global.AbortController === "function" ? new global.AbortController() : null;
      if (controller) activeControllers.push(controller);
      var timeoutMs = reqOpts.timeoutMs || AUTH_TIMEOUT_MS;
      var timedOut = false;
      var timerId = controller ? clock.setTimeout(function () {
        timedOut = true;
        try { controller.abort(); } catch (e) {}
      }, timeoutMs) : null;

      return fetchImpl(targetUrl.toString(), {
        method: reqOpts.method || "GET",
        headers: headers,
        body: bodyStr,
        mode: "cors",
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        referrerPolicy: "no-referrer",
        signal: controller ? controller.signal : undefined
      }).then(function (res) {
        if (timerId !== null) clock.clearTimeout(timerId);
        if (controller) activeControllers = activeControllers.filter(function (c) { return c !== controller; });
        if (configGeneration !== capConfigGen) {
          throw { code: "STALE_CONFIG", message: "连接服务已变更，旧请求结果已忽略。" };
        }
        var maxBytes = reqOpts.maxBytes || MAX_META_RESPONSE_BYTES;
        return readResponseTextWithCap(res, maxBytes).then(function (text) {
          var retryAfterMs = parseRetryAfterMs(res.headers && res.headers.get ? res.headers.get("retry-after") : null, clock.now());
          if (looksLikeHtmlGateway(res, text)) {
            throw { code: "UNEXPECTED_HTML", transient: true, status: res.status, message: "同步服务返回了意外网页，可能正在维护或暂停，已保留本机记录。" };
          }
          var json = null;
          var trimmed = String(text || "").trim();
          if (trimmed.length > 0) {
            try {
              json = JSON.parse(trimmed);
            } catch (e) {
              if (res.ok) {
                throw { code: "INVALID_JSON", transient: true, status: res.status, message: "同步服务返回格式无法识别，已保留本机记录。" };
              }
            }
          }
          return { ok: res.ok, status: res.status, text: text, json: json, retryAfterMs: retryAfterMs };
        });
      }, function (err) {
        if (timerId !== null) clock.clearTimeout(timerId);
        if (controller) activeControllers = activeControllers.filter(function (c) { return c !== controller; });
        if (err && err.code) throw err;
        if (timedOut) {
          throw { code: "TIMEOUT", transient: true, message: "连接同步服务超时，记录已保存在本机。" };
        }
        if (err && err.name === "AbortError") {
          throw { code: "ABORTED", aborted: true, message: "请求已取消。" };
        }
        throw { code: "NETWORK_ERROR", transient: true, message: "暂时连不上，已保存在本机。" };
      });
    }

    function computeExpiresAtMs(tokenRes, receivedAtMs) {
      var candidates = [];
      if (typeof tokenRes.expires_at === "number" && Number.isFinite(tokenRes.expires_at) && tokenRes.expires_at > 1000000000) {
        candidates.push(tokenRes.expires_at * 1000);
      }
      if (typeof tokenRes.expires_in === "number" && Number.isFinite(tokenRes.expires_in) && tokenRes.expires_in > 0) {
        candidates.push(receivedAtMs + tokenRes.expires_in * 1000);
      }
      var jwtExp = decodeJwtExpirySec(tokenRes.access_token);
      if (jwtExp && jwtExp > 1000000000) {
        candidates.push(jwtExp * 1000);
      }
      if (candidates.length === 0) return receivedAtMs + 300000;
      return Math.min.apply(null, candidates);
    }

    function verifyUserIdentity(accessToken, expectedUserId) {
      return rawRequest({
        method: "GET",
        relativePath: "/auth/v1/user",
        authKind: "U",
        accessToken: accessToken,
        timeoutMs: AUTH_TIMEOUT_MS
      }).then(function (resp) {
        if (!resp.ok || !isPlainObject(resp.json)) {
          var cls = classifyAuthError(resp.status, resp.json, resp.retryAfterMs, "verify");
          throw cls;
        }
        var u = resp.json;
        var uid = typeof u.id === "string" ? u.id.trim().toLowerCase() : "";
        if (!UUID_RE.test(uid)) {
          throw { code: "INVALID_IDENTITY", message: "账号身份格式无效，已阻止绑定。" };
        }
        if (expectedUserId && uid !== String(expectedUserId).trim().toLowerCase()) {
          throw { code: "IDENTITY_MISMATCH", message: "服务端返回的账号身份不匹配，已阻止同步。" };
        }
        if (u.is_anonymous === true) {
          throw { code: "ANONYMOUS_FORBIDDEN", message: "不允许使用匿名账号同步学习记录，请用正式邮箱注册登录。" };
        }
        // Check JWT is_anonymous claim if present on access token
        var jwtParts = String(accessToken).split(".");
        if (jwtParts.length === 3) {
          var pl = decodeBase64UrlJson(jwtParts[1]);
          if (pl && pl.is_anonymous !== false) {
            throw { code: "ANONYMOUS_CLAIM_REQUIRED", message: "当前服务未签发永久用户身份声明（is_anonymous=false），请联系管理者检查 Auth 设置。" };
          }
        }
        var email = typeof u.email === "string" ? u.email.trim() : "";
        if (!email) {
          throw { code: "EMAIL_REQUIRED", message: "当前账号缺少已验证邮箱，暂不支持同步。" };
        }
        if (!u.email_confirmed_at && !u.confirmed_at) {
          throw { code: "EMAIL_NOT_CONFIRMED", message: "请先验证邮箱。可以重新发送验证码。" };
        }
        return {
          userId: uid,
          emailMasked: maskEmail(email)
        };
      });
    }

    function persistActiveSettings(owner, remember, emailMasked) {
      if (!vault) return Promise.resolve(false);
      var rec = {
        key: "active",
        owner: remember ? owner : null,
        rememberDevice: !!remember,
        offlineAuthorized: !!remember,
        emailMasked: remember ? (emailMasked || "") : "",
        projectOrigin: projectConfig ? projectConfig.projectUrl : "",
        configGeneration: configGeneration,
        loggedOut: false,
        updatedAt: new Date(clock.now()).toISOString()
      };
      return vault.putSetting(rec).then(function () {
        try { if (global.localStorage) global.localStorage.removeItem(LOGOUT_FALLBACK_KEY); } catch (e) {}
        return true;
      }).catch(function () { return false; });
    }

    function establishVerifiedSession(tokenResp, receivedAtMs, rememberRequested, capEpoch) {
      var at = typeof tokenResp.access_token === "string" ? tokenResp.access_token : "";
      var rt = typeof tokenResp.refresh_token === "string" ? tokenResp.refresh_token : "";
      var respUid = tokenResp.user && typeof tokenResp.user.id === "string" ? tokenResp.user.id.trim().toLowerCase() : "";
      if (!at || !rt || !UUID_RE.test(respUid)) {
        return Promise.reject({ code: "INCOMPLETE_SESSION", message: "登录回执不完整，请重试。" });
      }
      setPhase("verifying");
      return verifyUserIdentity(at, respUid).then(function (idInfo) {
        if (sessionEpoch !== capEpoch) {
          throw { code: "STALE_SESSION", message: "登录状态已切换，本次结果已忽略。" };
        }
        return S.computeOwnerId(projectConfig.projectUrl, idInfo.userId).then(function (owner) {
          if (sessionEpoch !== capEpoch) {
            throw { code: "STALE_SESSION", message: "登录状态已切换，本次结果已忽略。" };
          }
          var expiresAtMs = computeExpiresAtMs(tokenResp, receivedAtMs);
          var wantRemember = !!rememberRequested;
          var nextGen = 1;
          var persistPromise = Promise.resolve({ remembered: false, warning: "" });

          if (wantRemember) {
            if (!vault || !vault.hasReliableMutex()) {
              persistPromise = Promise.resolve({
                remembered: false,
                warning: "当前浏览器无法可靠保存跨标签登录，仅在本次窗口保持登录。"
              });
            } else {
              persistPromise = vault.getSessionMeta(owner).then(function (prev) {
                nextGen = (prev && prev.generation ? prev.generation : 0) + 1;
                return vault.saveEncryptedRefresh(owner, {
                  refreshToken: rt,
                  userId: idInfo.userId,
                  emailMasked: idInfo.emailMasked,
                  expiresAtMs: expiresAtMs,
                  savedAt: new Date(clock.now()).toISOString()
                }, nextGen).then(function () {
                  return persistActiveSettings(owner, true, idInfo.emailMasked).then(function (okSet) {
                    if (!okSet) {
                      return vault.clearOwnerVault(owner).catch(function () {}).then(function () {
                        return { remembered: false, warning: "未能写入“记住这台设备”设置，仅在本次窗口保持登录。" };
                      });
                    }
                    return { remembered: true, warning: "" };
                  });
                });
              }).catch(function () {
                return { remembered: false, warning: "设备安全存储不可用，已取消“记住这台设备”，仅在本次窗口保持登录。" };
              });
            }
          } else if (vault) {
            persistPromise = persistActiveSettings(null, false, "").then(function () {
              return { remembered: false, warning: "" };
            });
          }

          return persistPromise.then(function (pRes) {
            if (sessionEpoch !== capEpoch) {
              throw { code: "STALE_SESSION", message: "登录状态已切换，本次结果已忽略。" };
            }
            session = {
              owner: owner,
              userId: idInfo.userId,
              emailMasked: idInfo.emailMasked,
              accessToken: at,
              refreshToken: rt,
              expiresAtMs: expiresAtMs,
              remember: !!pRes.remembered,
              vaultGeneration: pRes.remembered ? nextGen : 0
            };
            setPhase("ready");
            if (pRes.remembered) {
              onBroadcast({ kind: "auth_session_updated", owner: owner, generation: nextGen });
            }
            return {
              ok: true,
              owner: owner,
              userId: idInfo.userId,
              emailMasked: idInfo.emailMasked,
              remembered: !!pRes.remembered,
              warning: pRes.warning || ""
            };
          });
        });
      });
    }

    function executeRefreshUnlocked(expectedOwner, failedAccessToken, capEpoch) {
      if (!session || session.owner !== expectedOwner) {
        return Promise.reject({ code: "SESSION_CHANGED", reauthRequired: true, message: "账号状态已切换。" });
      }
      // If another tab or caller already refreshed to a newer non-expiring access token, reuse it!
      if (failedAccessToken && session.accessToken && session.accessToken !== failedAccessToken && (session.expiresAtMs - clock.now()) > REFRESH_EARLY_SEC * 1000) {
        return Promise.resolve({ ok: true, accessToken: session.accessToken });
      }

      var useVault = !!(session.remember && vault);
      var loadRtPromise;
      if (useVault) {
        loadRtPromise = vault.loadEncryptedRefresh(expectedOwner).then(function (loaded) {
          if (!loaded.ok) {
            if (loaded.reason === "unknown_rotation") {
              throw { code: "UNKNOWN_ROTATION", reauthRequired: true, message: "上次刷新登录结果未确认，请重新登录以保护账号。" };
            }
            if (loaded.reason === "revoked") {
              throw { code: "SESSION_REVOKED", reauthRequired: true, message: "已在其他窗口退出登录。" };
            }
            if (session && session.refreshToken) {
              return { refreshToken: session.refreshToken, generation: session.vaultGeneration, fromVault: false };
            }
            throw { code: "VAULT_UNREADABLE", reauthRequired: true, message: "本机登录凭据不可读，请重新登录。" };
          }
          // Check if vault already rotated to a newer generation while we waited for lock
          if (loaded.data && loaded.data.refreshToken) {
            return { refreshToken: loaded.data.refreshToken, generation: loaded.generation, fromVault: true };
          }
          throw { code: "VAULT_EMPTY", reauthRequired: true, message: "请重新登录。" };
        });
      } else {
        if (!session.refreshToken) {
          return Promise.reject({ code: "NO_REFRESH_TOKEN", reauthRequired: true, message: "登录状态已失效，请重新登录。" });
        }
        loadRtPromise = Promise.resolve({ refreshToken: session.refreshToken, generation: 0, fromVault: false });
      }

      return loadRtPromise.then(function (rtInfo) {
        if (sessionEpoch !== capEpoch || !session || session.owner !== expectedOwner) {
          throw { code: "STALE_SESSION", message: "账号状态已切换。" };
        }
        var markInFlightPromise = (useVault && rtInfo.fromVault)
          ? vault.markRefreshInFlight(expectedOwner, rtInfo.generation, true).catch(function () { return false; })
          : Promise.resolve(true);

        return markInFlightPromise.then(function () {
          var receivedAt = clock.now();
          return rawRequest({
            method: "POST",
            relativePath: "/auth/v1/token?grant_type=refresh_token",
            authKind: "A",
            body: { refresh_token: rtInfo.refreshToken },
            timeoutMs: AUTH_TIMEOUT_MS
          }).then(function (resp) {
            if (sessionEpoch !== capEpoch || !session || session.owner !== expectedOwner) {
              throw { code: "STALE_SESSION", message: "账号状态已切换。" };
            }
            if (!resp.ok || !isPlainObject(resp.json)) {
              var cls = classifyAuthError(resp.status, resp.json, resp.retryAfterMs, "refresh");
              if (cls.transient || cls.code === "RATE_LIMITED") {
                // Transient failure (5xx/429): clear inFlight flag without deleting valid refresh token!
                var clearFlag = (useVault && rtInfo.fromVault)
                  ? vault.markRefreshInFlight(expectedOwner, rtInfo.generation, false).catch(function () {})
                  : Promise.resolve();
                return clearFlag.then(function () { throw cls; });
              }
              // Explicit revocation / reuse rejection / 400 / 401 -> invalidate local credential!
              var clearVault = useVault ? vault.clearOwnerVault(expectedOwner).catch(function () {}) : Promise.resolve();
              return clearVault.then(function () {
                if (session && session.owner === expectedOwner) {
                  session.accessToken = "";
                  session.refreshToken = "";
                }
                setPhase("reauthRequired", { code: cls.code, message: "记录还在这台设备，重新登录后继续同步。" });
                throw Object.assign({}, cls, { reauthRequired: true });
              });
            }

            var data = resp.json;
            var newAt = typeof data.access_token === "string" ? data.access_token : "";
            var newRt = typeof data.refresh_token === "string" ? data.refresh_token : "";
            var respUid = data.user && typeof data.user.id === "string" ? data.user.id.trim().toLowerCase() : "";
            if (!newAt || !newRt || (respUid && respUid !== session.userId)) {
              throw { code: "INVALID_ROTATION", reauthRequired: true, message: "登录续期返回身份异常，请重新登录。" };
            }
            return verifyUserIdentity(newAt, session.userId).then(function (idInfo) {
              if (sessionEpoch !== capEpoch || !session || session.owner !== expectedOwner) {
                throw { code: "STALE_SESSION", message: "账号状态已切换。" };
              }
              var nextExp = computeExpiresAtMs(data, receivedAt);
              var nextGen = (rtInfo.generation || session.vaultGeneration || 0) + 1;
              if (useVault) {
                return vault.saveEncryptedRefresh(expectedOwner, {
                  refreshToken: newRt,
                  userId: idInfo.userId,
                  emailMasked: idInfo.emailMasked,
                  expiresAtMs: nextExp,
                  savedAt: new Date(clock.now()).toISOString()
                }, nextGen).then(function () {
                  session.accessToken = newAt;
                  session.refreshToken = newRt;
                  session.expiresAtMs = nextExp;
                  session.emailMasked = idInfo.emailMasked;
                  session.vaultGeneration = nextGen;
                  setPhase("ready");
                  onBroadcast({ kind: "auth_session_updated", owner: expectedOwner, generation: nextGen });
                  return { ok: true, accessToken: newAt };
                }, function () {
                  // Persistence of rotated token failed: keep new tokens in memory, mark vault unusable!
                  return vault.clearOwnerVault(expectedOwner).catch(function () {}).then(function () {
                    session.accessToken = newAt;
                    session.refreshToken = newRt;
                    session.expiresAtMs = nextExp;
                    session.remember = false;
                    setPhase("ready", { code: "VAULT_WRITE_FAILED", message: "本次已继续同步，下次打开需重新登录。" });
                    return { ok: true, accessToken: newAt };
                  });
                });
              }
              session.accessToken = newAt;
              session.refreshToken = newRt;
              session.expiresAtMs = nextExp;
              session.emailMasked = idInfo.emailMasked;
              setPhase("ready");
              return { ok: true, accessToken: newAt };
            });
          }, function (netErr) {
            // Network timeout / response lost during rotation: leave refreshInFlight=true if it might have rotated?
            // Spec 3.6 #4: If response lost during rotation, don't replay blindly across tabs; require reauth if persisted!
            if (netErr && netErr.code === "TIMEOUT" && useVault && rtInfo.fromVault) {
              setPhase("reauthRequired", { code: "UNKNOWN_ROTATION", message: "续期回执丢失，请重新登录以继续同步。" });
              throw { code: "UNKNOWN_ROTATION", reauthRequired: true, message: "续期回执丢失，请重新登录以继续同步。" };
            }
            if (netErr && (netErr.code === "NETWORK_ERROR" || netErr.code === "ABORTED") && useVault && rtInfo.fromVault) {
              // Offline before sending or aborted cleanly
              return vault.markRefreshInFlight(expectedOwner, rtInfo.generation, false).catch(function () {}).then(function () {
                throw netErr;
              });
            }
            throw netErr;
          });
        });
      });
    }

    function ensureValidAccessToken(failedAccessToken) {
      if (!session) {
        return Promise.reject({ code: "NO_SESSION", reauthRequired: true, message: "请先登录账号。" });
      }
      var expectedOwner = session.owner;
      var capEpoch = sessionEpoch;
      if (!failedAccessToken && session.accessToken && (session.expiresAtMs - clock.now()) > REFRESH_EARLY_SEC * 1000) {
        return Promise.resolve({ ok: true, accessToken: session.accessToken });
      }
      if (refreshPromise) return refreshPromise;

      var run = function () {
        if (session && session.remember && vault) {
          return vault.withLock("wb:auth:" + expectedOwner, function () {
            return executeRefreshUnlocked(expectedOwner, failedAccessToken, capEpoch);
          });
        }
        return executeRefreshUnlocked(expectedOwner, failedAccessToken, capEpoch);
      };

      refreshPromise = run().then(function (r) {
        refreshPromise = null;
        return r;
      }, function (e) {
        refreshPromise = null;
        throw e;
      });
      return refreshPromise;
    }

    // Load persisted public config from IDB settings (zero network requests!)
    function loadStoredConfig() {
      if (!vault) return Promise.resolve(null);
      return vault.getSetting("project").then(function (rec) {
        if (!rec || !rec.projectUrl || !rec.publicKey) return null;
        var u = normalizeProjectUrl(rec.projectUrl);
        if (!u.ok) return null;
        var k = validatePublicKey(rec.publicKey, u.projectRef);
        if (!k.ok) return null;
        projectConfig = {
          configVersion: 1,
          projectUrl: u.origin,
          projectHost: u.host,
          projectRef: u.projectRef,
          provider: rec.provider || u.provider || "supabase",
          inviteRequired: rec.inviteRequired === true,
          publicKey: k.key,
          keyKind: k.keyKind
        };
        configGeneration = Number(rec.configGeneration) || 1;
        emitChange();
        return projectConfig;
      }).catch(function () { return null; });
    }

    function configurePublicProject(input) {
      var parsed;
      if (typeof input === "string") {
        parsed = parsePublicConfigFile(input);
      } else if (isPlainObject(input)) {
        var u = normalizeProjectUrl(input.projectUrl);
        if (!u.ok) return Promise.resolve(buildSafeError("INVALID_URL", u.error));
        var k = validatePublicKey(input.publishableKey || input.publicKey || input.anonKey, u.projectRef);
        if (!k.ok) return Promise.resolve(buildSafeError("INVALID_KEY", k.error));
        parsed = {
          ok: true,
          config: {
            configVersion: 1,
            projectUrl: u.origin,
            projectHost: u.host,
            projectRef: u.projectRef,
            provider: input.provider || u.provider || "supabase",
            inviteRequired: input.inviteRequired === true,
            publicKey: k.key,
            keyKind: k.keyKind
          }
        };
      } else {
        return Promise.resolve(buildSafeError("INVALID_CONFIG", "连接配置格式无效。"));
      }
      if (!parsed.ok) {
        return Promise.resolve(buildSafeError("INVALID_CONFIG", parsed.error));
      }

      var nextCfg = parsed.config;
      var changedProject = !projectConfig || projectConfig.projectUrl !== nextCfg.projectUrl || projectConfig.publicKey !== nextCfg.publicKey;
      if (changedProject) {
        abortAllInFlight();
        sessionEpoch++;
        configGeneration++;
        session = null;
        recoverySession = null;
        phase = "guest";
      }
      projectConfig = nextCfg;
      var saveP = vault ? vault.putSetting({
        key: "project",
        configVersion: 1,
        projectUrl: nextCfg.projectUrl,
        projectHost: nextCfg.projectHost,
        projectRef: nextCfg.projectRef,
        provider: nextCfg.provider || "supabase",
        inviteRequired: nextCfg.inviteRequired === true,
        publicKey: nextCfg.publicKey,
        keyKind: nextCfg.keyKind,
        configGeneration: configGeneration,
        updatedAt: new Date(clock.now()).toISOString()
      }) : Promise.resolve(true);

      return saveP.then(function () {
        if (changedProject && vault) {
          return persistActiveSettings(null, false, "");
        }
      }).then(function () {
        emitChange();
        return { ok: true, projectHost: nextCfg.projectHost, projectUrl: nextCfg.projectUrl, configGeneration: configGeneration };
      }).catch(function () {
        return buildSafeError("STORAGE_FAILED", "保存连接设置失败，请检查浏览器存储权限。");
      });
    }

    function signUp(emailRaw, password, signUpOpts) {
      var chk = ensureConfigured();
      if (!chk.ok) return Promise.resolve(chk.error);
      var email = normalizeEmail(emailRaw);
      if (!isValidEmailShape(email)) {
        return Promise.resolve(buildSafeError("INVALID_EMAIL", "请输入有效的邮箱地址。"));
      }
      if (typeof password !== "string" || password.length < 8) {
        return Promise.resolve(buildSafeError("WEAK_PASSWORD", "密码至少 8 个字符，建议使用长且独立的密码。"));
      }
      var reqBody = { email: email, password: password };
      if (signUpOpts && typeof signUpOpts.inviteCode === "string" && signUpOpts.inviteCode.trim()) {
        reqBody.invite_code = signUpOpts.inviteCode.trim();
      }
      var capEpoch = ++sessionEpoch;
      setPhase("authenticating");
      var receivedAt = clock.now();
      return rawRequest({
        method: "POST",
        relativePath: "/auth/v1/signup",
        authKind: "A",
        body: reqBody,
        timeoutMs: AUTH_TIMEOUT_MS
      }).then(function (resp) {
        if (sessionEpoch !== capEpoch) return buildSafeError("STALE_SESSION", "操作已取消。");
        if (!resp.ok) {
          var cls = classifyAuthError(resp.status, resp.json, resp.retryAfterMs, "signup");
          setPhase("guest", cls);
          return buildSafeError(cls.code, cls.message, { retryAfterMs: cls.retryAfterMs });
        }
        var data = resp.json || {};
        // Direct session returned (when email confirmation disabled on server) -> still verify identity!
        if (typeof data.access_token === "string" && data.access_token && typeof data.refresh_token === "string" && data.refresh_token) {
          return establishVerifiedSession(data, receivedAt, !!(signUpOpts && signUpOpts.remember), capEpoch).then(function (res) {
            return Object.assign({ needsVerification: false }, res);
          }, function (err) {
            setPhase("guest", err);
            return buildSafeError(err.code || "VERIFY_FAILED", err.message || "账号验证失败。");
          });
        }
        // Standard email confirmation flow — never reveal whether email already exists!
        resendCooldownUntil = clock.now() + RESEND_MIN_COOLDOWN_MS;
        setPhase("guest");
        return {
          ok: true,
          needsVerification: true,
          emailMasked: maskEmail(email),
          resendCooldownUntil: resendCooldownUntil,
          message: "请把邮件里的数字填在这里。没找到可看看垃圾邮件。"
        };
      }, function (err) {
        if (sessionEpoch === capEpoch) setPhase("guest", err);
        return buildSafeError(err.code || "NETWORK_ERROR", err.message || "注册请求失败，请稍后重试。");
      });
    }

    function verifySignup(emailRaw, tokenRaw, verifyOpts) {
      var chk = ensureConfigured();
      if (!chk.ok) return Promise.resolve(chk.error);
      var email = normalizeEmail(emailRaw);
      var token = String(tokenRaw || "").trim();
      if (!isValidEmailShape(email)) return Promise.resolve(buildSafeError("INVALID_EMAIL", "请检查邮箱地址。"));
      if (!/^\d{4,12}$/.test(token)) return Promise.resolve(buildSafeError("INVALID_OTP", "请输入邮件中的纯数字验证码。"));

      var capEpoch = ++sessionEpoch;
      setPhase("verifying");
      var receivedAt = clock.now();
      return rawRequest({
        method: "POST",
        relativePath: "/auth/v1/verify",
        authKind: "A",
        body: { type: "email", email: email, token: token },
        timeoutMs: AUTH_TIMEOUT_MS
      }).then(function (resp) {
        if (sessionEpoch !== capEpoch) return buildSafeError("STALE_SESSION", "操作已取消。");
        if (!resp.ok || !isPlainObject(resp.json)) {
          var cls = classifyAuthError(resp.status, resp.json, resp.retryAfterMs, "verify");
          setPhase("guest", cls);
          return buildSafeError(cls.code, cls.message, { retryAfterMs: cls.retryAfterMs });
        }
        return establishVerifiedSession(resp.json, receivedAt, !!(verifyOpts && verifyOpts.remember), capEpoch).catch(function (err) {
          setPhase("guest", err);
          return buildSafeError(err.code || "VERIFY_FAILED", err.message || "邮箱验证失败。");
        });
      }, function (err) {
        if (sessionEpoch === capEpoch) setPhase("guest", err);
        return buildSafeError(err.code || "NETWORK_ERROR", err.message || "验证请求失败，请稍后重试。");
      });
    }

    function resendSignup(emailRaw) {
      var chk = ensureConfigured();
      if (!chk.ok) return Promise.resolve(chk.error);
      var now = clock.now();
      if (now < resendCooldownUntil) {
        var waitSec = Math.ceil((resendCooldownUntil - now) / 1000);
        return Promise.resolve(buildSafeError("COOLDOWN", "请等待 " + waitSec + " 秒后再重新发送。", { remainingSeconds: waitSec }));
      }
      var email = normalizeEmail(emailRaw);
      if (!isValidEmailShape(email)) return Promise.resolve(buildSafeError("INVALID_EMAIL", "请检查邮箱地址。"));

      return rawRequest({
        method: "POST",
        relativePath: "/auth/v1/resend",
        authKind: "A",
        body: { type: "signup", email: email },
        timeoutMs: AUTH_TIMEOUT_MS
      }).then(function (resp) {
        var nextCool = clock.now() + Math.max(RESEND_MIN_COOLDOWN_MS, resp.retryAfterMs || 0);
        resendCooldownUntil = nextCool;
        emitChange();
        if (!resp.ok) {
          var cls = classifyAuthError(resp.status, resp.json, resp.retryAfterMs, "resend");
          return buildSafeError(cls.code, cls.message, { resendCooldownUntil: resendCooldownUntil });
        }
        return { ok: true, resendCooldownUntil: resendCooldownUntil, message: "验证码已重新发送，请查收邮箱。" };
      }, function (err) {
        return buildSafeError(err.code || "NETWORK_ERROR", err.message || "发送失败，请稍后重试。");
      });
    }

    function signIn(emailRaw, password, signInOpts) {
      var chk = ensureConfigured();
      if (!chk.ok) return Promise.resolve(chk.error);
      var email = normalizeEmail(emailRaw);
      if (!isValidEmailShape(email)) return Promise.resolve(buildSafeError("INVALID_EMAIL", "请输入有效的邮箱地址。"));
      if (typeof password !== "string" || password.length === 0) return Promise.resolve(buildSafeError("EMPTY_PASSWORD", "请输入密码。"));

      // Clear any leftover recovery session before normal login
      recoverySession = null;
      var capEpoch = ++sessionEpoch;
      setPhase("authenticating");
      var receivedAt = clock.now();
      return rawRequest({
        method: "POST",
        relativePath: "/auth/v1/token?grant_type=password",
        authKind: "A",
        body: { email: email, password: password },
        timeoutMs: AUTH_TIMEOUT_MS
      }).then(function (resp) {
        if (sessionEpoch !== capEpoch) return buildSafeError("STALE_SESSION", "操作已取消。");
        if (!resp.ok || !isPlainObject(resp.json)) {
          var cls = classifyAuthError(resp.status, resp.json, resp.retryAfterMs, "login");
          setPhase("guest", cls);
          return buildSafeError(cls.code, cls.message, { retryAfterMs: cls.retryAfterMs });
        }
        return establishVerifiedSession(resp.json, receivedAt, !!(signInOpts && signInOpts.remember), capEpoch).catch(function (err) {
          setPhase("guest", err);
          return buildSafeError(err.code || "VERIFY_FAILED", err.message || "账号验证失败。");
        });
      }, function (err) {
        if (sessionEpoch === capEpoch) setPhase("guest", err);
        return buildSafeError(err.code || "NETWORK_ERROR", err.message || "登录请求失败，请稍后重试。");
      });
    }

    function requestRecovery(emailRaw) {
      var chk = ensureConfigured();
      if (!chk.ok) return Promise.resolve(chk.error);
      var email = normalizeEmail(emailRaw);
      if (!isValidEmailShape(email)) return Promise.resolve(buildSafeError("INVALID_EMAIL", "请输入注册时用的邮箱。"));

      var neutralMsg = "如果这个邮箱能用来找回密码，请查看验证码。";
      return rawRequest({
        method: "POST",
        relativePath: "/auth/v1/recover",
        authKind: "A",
        body: { email: email },
        timeoutMs: AUTH_TIMEOUT_MS
      }).then(function (resp) {
        if (resp.status === 429) {
          var cls429 = classifyAuthError(resp.status, resp.json, resp.retryAfterMs, "recover");
          return buildSafeError(cls429.code, cls429.message, { retryAfterMs: cls429.retryAfterMs });
        }
        if (!resp.ok) {
          var cls = classifyAuthError(resp.status, resp.json, resp.retryAfterMs, "recover");
          if (cls.code === "EMAIL_DELIVERY_BLOCKED" || cls.code === "PUBLIC_CONFIG_REJECTED" || cls.code === "UNSUPPORTED_SECURITY_CHALLENGE" || cls.transient) {
            return buildSafeError(cls.code, cls.message);
          }
          // Protect against account enumeration: return the same neutral message!
          resendCooldownUntil = clock.now() + RESEND_MIN_COOLDOWN_MS;
          return { ok: true, message: neutralMsg, resendCooldownUntil: resendCooldownUntil };
        }
        resendCooldownUntil = clock.now() + RESEND_MIN_COOLDOWN_MS;
        return { ok: true, message: neutralMsg, resendCooldownUntil: resendCooldownUntil };
      }, function (err) {
        return buildSafeError(err.code || "NETWORK_ERROR", err.message || "请求失败，请稍后重试。");
      });
    }

    function verifyRecovery(emailRaw, tokenRaw) {
      var chk = ensureConfigured();
      if (!chk.ok) return Promise.resolve(chk.error);
      var email = normalizeEmail(emailRaw);
      var token = String(tokenRaw || "").trim();
      if (!isValidEmailShape(email)) return Promise.resolve(buildSafeError("INVALID_EMAIL", "请检查邮箱地址。"));
      if (!/^\d{4,12}$/.test(token)) return Promise.resolve(buildSafeError("INVALID_OTP", "请输入邮件中的纯数字验证码。"));

      // Recovery session lives ONLY in isolated memory — never touches normal session, vault, or sync!
      recoverySession = null;
      return rawRequest({
        method: "POST",
        relativePath: "/auth/v1/verify",
        authKind: "A",
        body: { type: "recovery", email: email, token: token },
        timeoutMs: AUTH_TIMEOUT_MS
      }).then(function (resp) {
        if (!resp.ok || !isPlainObject(resp.json) || typeof resp.json.access_token !== "string" || !resp.json.access_token) {
          var cls = classifyAuthError(resp.status, resp.json, resp.retryAfterMs, "recovery_verify");
          return buildSafeError(cls.code, cls.message);
        }
        recoverySession = {
          accessToken: resp.json.access_token,
          emailMasked: maskEmail(email),
          createdAtMs: clock.now()
        };
        return { ok: true, emailMasked: recoverySession.emailMasked };
      }, function (err) {
        return buildSafeError(err.code || "NETWORK_ERROR", err.message || "验证失败，请稍后重试。");
      });
    }

    function cancelRecovery() {
      if (recoverySession && recoverySession.accessToken && projectConfig) {
        var tok = recoverySession.accessToken;
        recoverySession = null;
        rawRequest({
          method: "POST",
          relativePath: "/auth/v1/logout?scope=local",
          authKind: "U",
          accessToken: tok,
          timeoutMs: LOGOUT_TIMEOUT_MS
        }).catch(function () {});
      } else {
        recoverySession = null;
      }
    }

    function resetPassword(newPassword) {
      var chk = ensureConfigured();
      if (!chk.ok) return Promise.resolve(chk.error);
      if (!recoverySession || !recoverySession.accessToken) {
        return Promise.resolve(buildSafeError("NO_RECOVERY_SESSION", "请先验证找回密码的验证码。"));
      }
      if (typeof newPassword !== "string" || newPassword.length < 8) {
        return Promise.resolve(buildSafeError("WEAK_PASSWORD", "至少 8 个字符，建议使用长且独立的密码。"));
      }
      var recToken = recoverySession.accessToken;
      return rawRequest({
        method: "PUT",
        relativePath: "/auth/v1/user",
        authKind: "R",
        body: { password: newPassword },
        timeoutMs: AUTH_TIMEOUT_MS
      }).then(function (resp) {
        if (!resp.ok) {
          var cls = classifyAuthError(resp.status, resp.json, resp.retryAfterMs, "reset_password");
          return buildSafeError(cls.code, cls.message);
        }
        recoverySession = null;
        // Best-effort local logout of the recovery session, then require fresh sign-in
        return rawRequest({
          method: "POST",
          relativePath: "/auth/v1/logout?scope=local",
          authKind: "U",
          accessToken: recToken,
          timeoutMs: LOGOUT_TIMEOUT_MS
        }).catch(function () {}).then(function () {
          return { ok: true, message: "新密码已保存，请用新密码重新登录。" };
        });
      }, function (err) {
        return buildSafeError(err.code || "NETWORK_ERROR", err.message || "保存新密码失败，请稍后重试。");
      });
    }

    function requestReauth() {
      var chk = ensureConfigured();
      if (!chk.ok) return Promise.resolve(chk.error);
      var now = clock.now();
      if (now < reauthCooldownUntil) {
        var waitSec = Math.ceil((reauthCooldownUntil - now) / 1000);
        return Promise.resolve(buildSafeError("COOLDOWN", "请等待 " + waitSec + " 秒后再发送验证码。", { remainingSeconds: waitSec }));
      }
      return ensureValidAccessToken(null).then(function (tokRes) {
        return rawRequest({
          method: "GET",
          relativePath: "/auth/v1/reauthenticate",
          authKind: "U",
          accessToken: tokRes.accessToken,
          timeoutMs: AUTH_TIMEOUT_MS
        }).then(function (resp) {
          reauthCooldownUntil = clock.now() + Math.max(RESEND_MIN_COOLDOWN_MS, resp.retryAfterMs || 0);
          if (!resp.ok) {
            if (resp.status === 404 || resp.status === 405) {
              return buildSafeError("REAUTH_UNSUPPORTED", "当前服务版本不支持在线发送重验码，请退出后重新登录再改密。");
            }
            var cls = classifyAuthError(resp.status, resp.json, resp.retryAfterMs, "reauth");
            return buildSafeError(cls.code, cls.message);
          }
          return { ok: true, message: "验证码已发到你的邮箱，请填写后保存新密码。" };
        });
      }).catch(function (err) {
        return buildSafeError((err && err.code) || "REAUTH_FAILED", (err && err.message) || "发送验证码失败。");
      });
    }

    function changePassword(currentPassword, newPassword, nonce) {
      var chk = ensureConfigured();
      if (!chk.ok) return Promise.resolve(chk.error);
      if (!session) return Promise.resolve(buildSafeError("NO_SESSION", "请先登录账号。"));
      if (typeof currentPassword !== "string" || !currentPassword) {
        return Promise.resolve(buildSafeError("EMPTY_PASSWORD", "请输入现在的密码。"));
      }
      if (typeof newPassword !== "string" || newPassword.length < 8) {
        return Promise.resolve(buildSafeError("WEAK_PASSWORD", "至少 8 个字符，建议使用长且独立的密码。"));
      }
      var body = { current_password: currentPassword, password: newPassword };
      if (nonce !== undefined && nonce !== null && String(nonce).trim() !== "") {
        var nStr = String(nonce).trim();
        if (!/^\d{4,12}$/.test(nStr)) return Promise.resolve(buildSafeError("INVALID_OTP", "请输入邮件中的纯数字验证码。"));
        body.nonce = nStr;
      }

      return ensureValidAccessToken(null).then(function (tokRes) {
        return rawRequest({
          method: "PUT",
          relativePath: "/auth/v1/user",
          authKind: "U",
          accessToken: tokRes.accessToken,
          body: body,
          timeoutMs: AUTH_TIMEOUT_MS
        }).then(function (resp) {
          if (!resp.ok) {
            var cls = classifyAuthError(resp.status, resp.json, resp.retryAfterMs, "change_password");
            return buildSafeError(cls.code, cls.message, { needsReauth: !!cls.needsReauth });
          }
          // After password change, end old local session cleanly so user signs in fresh
          return signOutLocal({ reason: "password_changed" }).then(function () {
            return { ok: true, message: "密码已修改，请用新密码重新登录。" };
          });
        });
      }).catch(function (err) {
        return buildSafeError((err && err.code) || "CHANGE_PASSWORD_FAILED", (err && err.message) || "修改密码失败。");
      });
    }

    function resume() {
      var env = envCheck();
      if (!env.supported || !vault) {
        return Promise.resolve({ ok: false, action: "guest", reason: env.reason || "no_vault" });
      }
      // Check fallback logout guard first
      try {
        if (global.localStorage && global.localStorage.getItem(LOGOUT_FALLBACK_KEY) === "1") {
          return Promise.resolve({ ok: false, action: "guest", reason: "logged_out_guard" });
        }
      } catch (e) {}

      return loadStoredConfig().then(function (cfg) {
        if (!cfg) return { ok: false, action: "guest", reason: "not_configured" };
        return vault.getSetting("active").then(function (act) {
          if (!act || !act.rememberDevice || !act.offlineAuthorized || act.loggedOut || !act.owner) {
            return { ok: false, action: "guest", reason: "not_remembered" };
          }
          if (act.projectOrigin && act.projectOrigin !== cfg.projectUrl) {
            return { ok: false, action: "guest", reason: "project_changed" };
          }
          var targetOwner = act.owner;
          var capEpoch = ++sessionEpoch;
          // Pre-populate remembered owner shell so UI can show cached account plans while verifying / offline
          session = {
            owner: targetOwner,
            userId: "",
            emailMasked: act.emailMasked || "***",
            accessToken: "",
            refreshToken: "",
            expiresAtMs: 0,
            remember: true,
            vaultGeneration: 0
          };
          setPhase("verifying");

          return vault.loadEncryptedRefresh(targetOwner).then(function (loaded) {
            if (sessionEpoch !== capEpoch) return { ok: false, action: "aborted" };
            if (!loaded.ok) {
              session.remember = false;
              setPhase("reauthRequired", { code: loaded.reason, message: "记录还在这台设备，重新登录后继续同步。" });
              return { ok: false, action: "reauth", owner: targetOwner, emailMasked: act.emailMasked || "***", reason: loaded.reason };
            }
            session.userId = loaded.data.userId || "";
            session.emailMasked = loaded.data.emailMasked || act.emailMasked || "***";
            session.refreshToken = loaded.data.refreshToken || "";
            session.vaultGeneration = loaded.generation || 0;

            return ensureValidAccessToken("force_resume").then(function () {
              if (sessionEpoch !== capEpoch) return { ok: false, action: "aborted" };
              return { ok: true, action: "ready", owner: session.owner, userId: session.userId, emailMasked: session.emailMasked };
            }, function (err) {
              if (sessionEpoch !== capEpoch) return { ok: false, action: "aborted" };
              if (err && (err.transient || err.code === "NETWORK_ERROR" || err.code === "TIMEOUT" || err.code === "RATE_LIMITED")) {
                setPhase("offline", err);
                return { ok: true, action: "offline", owner: targetOwner, userId: session.userId, emailMasked: session.emailMasked };
              }
              setPhase("reauthRequired", err);
              return { ok: false, action: "reauth", owner: targetOwner, emailMasked: session.emailMasked, reason: (err && err.code) || "reauth" };
            });
          });
        });
      }).catch(function () {
        return { ok: false, action: "guest", reason: "resume_error" };
      });
    }

    function signOutLocal() {
      var prevOwner = session ? session.owner : null;
      var prevToken = session ? session.accessToken : "";
      var prevGen = session ? (session.vaultGeneration || 0) : 0;
      sessionEpoch++;
      setPhase("signingOut");
      abortAllInFlight();
      recoverySession = null;

      // Immediately broadcast so sibling tabs stop syncing and flush to owner partition
      if (prevOwner) {
        onBroadcast({ kind: "auth_signed_out", owner: prevOwner, generation: prevGen + 1 });
      }

      var storageCleared = true;
      var clearStorage = function () {
        if (!vault) return Promise.resolve();
        var ops = [];
        ops.push(vault.putSetting({
          key: "active",
          owner: null,
          rememberDevice: false,
          offlineAuthorized: false,
          emailMasked: "",
          projectOrigin: projectConfig ? projectConfig.projectUrl : "",
          configGeneration: configGeneration,
          loggedOut: true,
          updatedAt: new Date(clock.now()).toISOString()
        }).catch(function () { storageCleared = false; }));
        if (prevOwner) {
          ops.push(vault.clearOwnerVault(prevOwner).catch(function () { storageCleared = false; }));
        }
        return Promise.all(ops).then(function () {
          if (!storageCleared) {
            // Fallback identity-free logout marker so auto-resume stays blocked
            try {
              if (global.localStorage) global.localStorage.setItem(LOGOUT_FALLBACK_KEY, "1");
            } catch (e) {}
          }
        });
      };

      var lockWrap = (prevOwner && vault)
        ? vault.withLock("wb:auth:" + prevOwner, clearStorage).catch(function () { return clearStorage(); })
        : clearStorage();

      return lockWrap.then(function () {
        session = null;
        var remoteRevoked = false;
        var remoteLogoutP = (prevToken && projectConfig && fetchImpl)
          ? rawRequest({
              method: "POST",
              relativePath: "/auth/v1/logout?scope=local",
              authKind: "U",
              accessToken: prevToken,
              timeoutMs: LOGOUT_TIMEOUT_MS
            }).then(function (r) {
              remoteRevoked = !!(r && r.ok);
            }).catch(function () {
              remoteRevoked = false;
            })
          : Promise.resolve();

        return remoteLogoutP.then(function () {
          setPhase("guest");
          return {
            ok: true,
            remoteRevoked: remoteRevoked,
            storageCleared: storageCleared,
            warning: !storageCleared ? "这台设备未能彻底清除登录，请关闭窗口并检查网站数据。" : ""
          };
        });
      });
    }

    function handleExternalAuthEvent(msg) {
      if (!msg || !session) return;
      if (msg.kind === "auth_signed_out" && msg.owner === session.owner) {
        sessionEpoch++;
        abortAllInFlight();
        session = null;
        recoverySession = null;
        setPhase("guest");
      } else if (msg.kind === "auth_session_updated" && msg.owner === session.owner && session.remember && vault) {
        if ((msg.generation || 0) > (session.vaultGeneration || 0)) {
          vault.loadEncryptedRefresh(session.owner).then(function (loaded) {
            if (loaded.ok && session && session.owner === msg.owner) {
              session.refreshToken = loaded.data.refreshToken || session.refreshToken;
              session.vaultGeneration = loaded.generation;
            }
          }).catch(function () {});
        }
      }
    }

    // Private table-scoped REST request with single-flight 401 refresh (Section 2.3 & 3.5)
    function authedTableRequest(optsTable) {
      var chk = ensureConfigured();
      if (!chk.ok) return Promise.reject(chk.error);
      if (!session || !session.userId) {
        return Promise.reject({ code: "NO_SESSION", reauthRequired: true, message: "请先登录账号。" });
      }
      var capOwner = session.owner;
      var capEpoch = sessionEpoch;
      var isWrite = optsTable.method === "POST" || optsTable.method === "PATCH";

      function doAttempt(usedToken, isRetry) {
        return rawRequest({
          method: optsTable.method,
          relativePath: optsTable.relativePath,
          authKind: "U",
          accessToken: usedToken,
          prefer: optsTable.prefer,
          body: optsTable.body,
          timeoutMs: optsTable.timeoutMs,
          maxBytes: optsTable.maxBytes
        }).then(function (resp) {
          if (sessionEpoch !== capEpoch || !session || session.owner !== capOwner) {
            throw { code: "STALE_SESSION", message: "账号状态已切换。" };
          }
          if (resp.status === 401) {
            var bodyMsg = String((resp.json && (resp.json.message || resp.json.hint || resp.json.error)) || "").toLowerCase();
            if (bodyMsg.indexOf("invalid api key") !== -1 || bodyMsg.indexOf("no api key") !== -1) {
              throw { code: "PUBLIC_CONFIG_REJECTED", blocked: true, message: "连接信息不匹配，请核对项目地址和公开连接码。" };
            }
            if (!isRetry) {
              return ensureValidAccessToken(usedToken).then(function (refreshed) {
                if (isWrite) {
                  // Spec 3.5: Writes on 401 after refresh MUST NOT blindly replay; caller verifies write_id first!
                  throw { code: "AUTH_REFRESHED_VERIFY_WRITE", status: 401, refreshed: true, message: "登录已续期，正在核实写入结果。" };
                }
                return doAttempt(refreshed.accessToken, true);
              });
            }
            setPhase("reauthRequired", { code: "UNAUTHORIZED", message: "记录还在这台设备，重新登录后继续同步。" });
            throw { code: "UNAUTHORIZED", reauthRequired: true, status: 401, message: "记录还在这台设备，重新登录后继续同步。" };
          }
          return resp;
        });
      }

      return ensureValidAccessToken(null).then(function (tokRes) {
        return doAttempt(tokRes.accessToken, false);
      });
    }

    function createPrivateTableClient() {
      return {
        getContext: function () {
          if (!session) return null;
          return {
            owner: session.owner,
            userId: session.userId,
            emailMasked: session.emailMasked,
            sessionEpoch: sessionEpoch,
            configGeneration: configGeneration,
            projectUrl: projectConfig ? projectConfig.projectUrl : "",
            projectHost: projectConfig ? projectConfig.projectHost : ""
          };
        },
        withLock: function (lockName, fn) {
          if (vault) return vault.withLock(lockName, fn);
          return Promise.resolve().then(function () { return fn({ fence: 0, viaWebLocks: false }); });
        },
        listPlansPage: function (cursorPlanId) {
          if (!session || !session.userId) return Promise.reject({ code: "NO_SESSION", reauthRequired: true });
          var qs = new URLSearchParams();
          qs.set("select", SELECT_META_COLS);
          qs.set("user_id", "eq." + session.userId);
          qs.set("order", "plan_id.asc");
          qs.set("limit", "100");
          if (cursorPlanId) {
            if (!PLAN_ID_RE.test(cursorPlanId)) return Promise.reject({ code: "INVALID_CURSOR" });
            qs.set("plan_id", "gt." + cursorPlanId);
          }
          return authedTableRequest({
            method: "GET",
            relativePath: "/rest/v1/wb_plans_v1?" + qs.toString(),
            timeoutMs: LIST_TIMEOUT_MS,
            maxBytes: MAX_META_RESPONSE_BYTES
          });
        },
        getPlanRow: function (planId) {
          if (!session || !session.userId) return Promise.reject({ code: "NO_SESSION", reauthRequired: true });
          if (!PLAN_ID_RE.test(planId)) return Promise.reject({ code: "INVALID_PLAN_ID" });
          var qs = new URLSearchParams();
          qs.set("select", SELECT_DETAIL_COLS);
          qs.set("user_id", "eq." + session.userId);
          qs.set("plan_id", "eq." + planId);
          qs.set("limit", "2");
          return authedTableRequest({
            method: "GET",
            relativePath: "/rest/v1/wb_plans_v1?" + qs.toString(),
            timeoutMs: BODY_TIMEOUT_MS,
            maxBytes: MAX_PLAN_RESPONSE_BYTES
          });
        },
        createPlanRow: function (planId, writeId, payload) {
          if (!session || !session.userId) return Promise.reject({ code: "NO_SESSION", reauthRequired: true });
          if (!PLAN_ID_RE.test(planId)) return Promise.reject({ code: "INVALID_PLAN_ID" });
          if (!UUID_RE.test(writeId)) return Promise.reject({ code: "INVALID_WRITE_ID" });
          var qs = new URLSearchParams();
          qs.set("select", SELECT_META_COLS);
          return authedTableRequest({
            method: "POST",
            relativePath: "/rest/v1/wb_plans_v1?" + qs.toString(),
            prefer: "return=representation",
            body: {
              user_id: session.userId,
              plan_id: planId,
              revision: 1,
              write_id: writeId,
              payload: payload
            },
            timeoutMs: BODY_TIMEOUT_MS,
            maxBytes: MAX_META_RESPONSE_BYTES
          });
        },
        patchPlanRow: function (planId, expectedRemoteRev, writeId, payload) {
          if (!session || !session.userId) return Promise.reject({ code: "NO_SESSION", reauthRequired: true });
          if (!PLAN_ID_RE.test(planId)) return Promise.reject({ code: "INVALID_PLAN_ID" });
          if (!UUID_RE.test(writeId)) return Promise.reject({ code: "INVALID_WRITE_ID" });
          if (!Number.isInteger(expectedRemoteRev) || expectedRemoteRev < 1) {
            return Promise.reject({ code: "INVALID_EXPECTED_REVISION" });
          }
          var qs = new URLSearchParams();
          qs.set("select", SELECT_META_COLS);
          qs.set("user_id", "eq." + session.userId);
          qs.set("plan_id", "eq." + planId);
          qs.set("revision", "eq." + String(expectedRemoteRev));
          return authedTableRequest({
            method: "PATCH",
            relativePath: "/rest/v1/wb_plans_v1?" + qs.toString(),
            prefer: "return=representation",
            body: {
              revision: expectedRemoteRev + 1,
              write_id: writeId,
              payload: payload
            },
            timeoutMs: BODY_TIMEOUT_MS,
            maxBytes: MAX_META_RESPONSE_BYTES
          });
        }
      };
    }

    function inspect() {
      var env = envCheck();
      return {
        phase: phase,
        envSupported: env.supported,
        envReason: env.reason,
        configured: !!projectConfig,
        projectHost: projectConfig ? projectConfig.projectHost : "",
        projectUrl: projectConfig ? projectConfig.projectUrl : "",
        provider: projectConfig ? (projectConfig.provider || "supabase") : "",
        inviteRequired: !!(projectConfig && projectConfig.inviteRequired),
        configGeneration: configGeneration,
        sessionEpoch: sessionEpoch,
        signedIn: !!(session && (phase === "ready" || phase === "offline" || phase === "verifying")),
        owner: session ? session.owner : null,
        emailMasked: session ? session.emailMasked : "",
        rememberDevice: !!(session && session.remember),
        expiresAt: session && session.expiresAtMs ? new Date(session.expiresAtMs).toISOString() : "",
        resendCooldownUntil: resendCooldownUntil,
        reauthCooldownUntil: reauthCooldownUntil,
        hasRecoverySession: !!recoverySession,
        lastErrorCode: lastError.code,
        lastErrorMessage: lastError.message
      };
    }

    // Dedicated wb_profiles_v1 table methods (private closure — never exposes token!)
    function isMissingProfileTableResp(resp) {
      if (!resp) return false;
      if (resp.status === 404) return true;
      var code = String((resp.json && resp.json.code) || "").toUpperCase();
      var msg = String((resp.json && (resp.json.message || resp.json.hint || resp.json.error)) || "").toLowerCase();
      return code === "PGRST205" || code === "42P01" || msg.indexOf("wb_profiles_v1") !== -1 && (msg.indexOf("does not exist") !== -1 || msg.indexOf("could not find") !== -1 || msg.indexOf("schema cache") !== -1);
    }

    function validateProfileReceiptRow(row, expectedUserId, expectedRev, expectedProfile) {
      if (!isPlainObject(row)) return { ok: false, code: "PROFILE_RECEIPT_INVALID" };
      if (String(row.owner_id || "") !== String(expectedUserId || "")) {
        return { ok: false, code: "PROFILE_OWNER_MISMATCH" };
      }
      if (typeof row.rev !== "number" || !Number.isSafeInteger(row.rev) || row.rev < 1) {
        return { ok: false, code: "PROFILE_REV_INVALID" };
      }
      if (expectedRev !== null && row.rev !== expectedRev) {
        return { ok: false, code: "PROFILE_REV_MISMATCH" };
      }
      if (!isPlainObject(row.profile)) return { ok: false, code: "PROFILE_PAYLOAD_INVALID" };
      var pKeys = Object.keys(row.profile);
      if (pKeys.length !== 3 || !Object.prototype.hasOwnProperty.call(row.profile, "displayName") ||
          !Object.prototype.hasOwnProperty.call(row.profile, "avatarDataUrl") ||
          !Object.prototype.hasOwnProperty.call(row.profile, "updatedAt")) {
        return { ok: false, code: "PROFILE_KEYS_INVALID" };
      }
      if (typeof row.profile.displayName !== "string" || typeof row.profile.avatarDataUrl !== "string" || typeof row.profile.updatedAt !== "string") {
        return { ok: false, code: "PROFILE_FIELD_TYPES_INVALID" };
      }
      if (expectedProfile) {
        if (row.profile.displayName !== String(expectedProfile.displayName || "") ||
            row.profile.avatarDataUrl !== String(expectedProfile.avatarDataUrl || "")) {
          return { ok: false, code: "PROFILE_ECHO_MISMATCH" };
        }
      }
      return { ok: true, row: row };
    }

    function getProfileRow() {
      if (!session || !session.userId) return Promise.resolve({ ok: false, code: "NO_SESSION", reauthRequired: true });
      var capUid = session.userId;
      var qs = new URLSearchParams();
      qs.set("select", "owner_id,profile,rev");
      qs.set("owner_id", "eq." + capUid);
      qs.set("limit", "2");
      return authedTableRequest({
        method: "GET",
        relativePath: "/rest/v1/wb_profiles_v1?" + qs.toString(),
        timeoutMs: LIST_TIMEOUT_MS,
        maxBytes: 128 * 1024
      }).then(function (resp) {
        if (!resp.ok) {
          if (isMissingProfileTableResp(resp)) return { ok: false, missingTable: true, code: "PROFILE_TABLE_MISSING" };
          return { ok: false, status: resp.status, code: (resp.json && resp.json.code) || "PROFILE_READ_FAILED" };
        }
        if (resp.status !== 200 || !Array.isArray(resp.json)) {
          return { ok: false, blocked: true, code: "PROFILE_BAD_RESPONSE" };
        }
        if (resp.json.length === 0) return { ok: true, row: null };
        if (resp.json.length > 1) return { ok: false, blocked: true, code: "PROFILE_MULTI_ROW" };
        var vr = validateProfileReceiptRow(resp.json[0], capUid, null, null);
        if (!vr.ok) return { ok: false, blocked: true, code: vr.code };
        return { ok: true, row: vr.row };
      }, function (err) {
        return { ok: false, transient: !!(err && err.transient), reauthRequired: !!(err && err.reauthRequired), code: (err && err.code) || "NETWORK_ERROR" };
      });
    }

    function createProfileRow(profileObj) {
      if (!session || !session.userId) return Promise.resolve({ ok: false, code: "NO_SESSION", reauthRequired: true });
      var capUid = session.userId;
      var qs = new URLSearchParams();
      qs.set("select", "owner_id,profile,rev");
      return authedTableRequest({
        method: "POST",
        relativePath: "/rest/v1/wb_profiles_v1?" + qs.toString(),
        prefer: "return=representation",
        body: { owner_id: capUid, profile: profileObj, rev: 1 },
        timeoutMs: AUTH_TIMEOUT_MS,
        maxBytes: 128 * 1024
      }).then(function (resp) {
        if (resp.status === 409) return { ok: false, conflict: true, code: "23505" };
        if (!resp.ok) {
          if (isMissingProfileTableResp(resp)) return { ok: false, missingTable: true, code: "PROFILE_TABLE_MISSING" };
          return { ok: false, status: resp.status, code: (resp.json && resp.json.code) || "PROFILE_CREATE_FAILED", message: (resp.json && resp.json.message) || "" };
        }
        // F05: Require HTTP 201 and EXACTLY 1 validated row; NEVER fabricate rev=1 on empty receipt!
        if (resp.status !== 201 || !Array.isArray(resp.json) || resp.json.length === 0) {
          return { ok: false, conflict: true, code: "PROFILE_CREATE_UNCONFIRMED" };
        }
        if (resp.json.length > 1) return { ok: false, blocked: true, code: "PROFILE_MULTI_ROW" };
        var vr = validateProfileReceiptRow(resp.json[0], capUid, 1, profileObj);
        if (!vr.ok) return { ok: false, blocked: true, code: vr.code };
        return { ok: true, row: vr.row };
      }, function (err) {
        if (err && err.code === "AUTH_REFRESHED_VERIFY_WRITE") return { ok: false, conflict: true, code: "AUTH_REFRESHED_VERIFY_WRITE" };
        return { ok: false, transient: !!(err && err.transient), reauthRequired: !!(err && err.reauthRequired), code: (err && err.code) || "NETWORK_ERROR" };
      });
    }

    function patchProfileRow(expectedRev, profileObj) {
      if (!session || !session.userId) return Promise.resolve({ ok: false, code: "NO_SESSION", reauthRequired: true });
      if (typeof expectedRev !== "number" || !Number.isSafeInteger(expectedRev) || expectedRev < 1 || expectedRev >= Number.MAX_SAFE_INTEGER) {
        return Promise.resolve({ ok: false, code: "INVALID_REV" });
      }
      var capUid = session.userId;
      var qs = new URLSearchParams();
      qs.set("select", "owner_id,profile,rev");
      qs.set("owner_id", "eq." + capUid);
      qs.set("rev", "eq." + String(expectedRev));
      return authedTableRequest({
        method: "PATCH",
        relativePath: "/rest/v1/wb_profiles_v1?" + qs.toString(),
        prefer: "return=representation",
        body: { profile: profileObj, rev: expectedRev + 1 },
        timeoutMs: AUTH_TIMEOUT_MS,
        maxBytes: 128 * 1024
      }).then(function (resp) {
        if (!resp.ok) {
          if (isMissingProfileTableResp(resp)) return { ok: false, missingTable: true, code: "PROFILE_TABLE_MISSING" };
          return { ok: false, status: resp.status, code: (resp.json && resp.json.code) || "PROFILE_PATCH_FAILED", message: (resp.json && resp.json.message) || "" };
        }
        if (resp.status !== 200 || !Array.isArray(resp.json)) {
          return { ok: false, conflict: true, code: "PROFILE_PATCH_UNCONFIRMED" };
        }
        if (resp.json.length === 0) return { ok: false, conflict: true, code: "REV_MISMATCH" };
        if (resp.json.length > 1) return { ok: false, blocked: true, code: "PROFILE_MULTI_ROW" };
        var vr = validateProfileReceiptRow(resp.json[0], capUid, expectedRev + 1, profileObj);
        if (!vr.ok) return { ok: false, blocked: true, code: vr.code };
        return { ok: true, row: vr.row };
      }, function (err) {
        if (err && err.code === "AUTH_REFRESHED_VERIFY_WRITE") return { ok: false, conflict: true, code: "AUTH_REFRESHED_VERIFY_WRITE" };
        return { ok: false, transient: !!(err && err.transient), reauthRequired: !!(err && err.reauthRequired), code: (err && err.code) || "NETWORK_ERROR" };
      });
    }

    // Active session management (TechClub self-hosted backend; gracefully degrades on Supabase)
    function listSessions() {
      var chk = ensureConfigured();
      if (!chk.ok) return Promise.resolve(chk.error);
      if (!session) return Promise.resolve(buildSafeError("NO_SESSION", "请先登录账号。"));
      return ensureValidAccessToken(null).then(function (tokRes) {
        return rawRequest({
          method: "GET",
          relativePath: "/auth/v1/sessions",
          authKind: "U",
          accessToken: tokRes.accessToken,
          timeoutMs: AUTH_TIMEOUT_MS
        }).then(function (resp) {
          if (resp.status === 404 || resp.status === 405) {
            return { ok: false, unsupported: true, sessions: [] };
          }
          if (!resp.ok || !isPlainObject(resp.json) || !Array.isArray(resp.json.sessions)) {
            return buildSafeError("SESSION_LIST_FAILED", "暂无法获取登录会话列表。");
          }
          return { ok: true, sessions: resp.json.sessions, hasMore: !!resp.json.hasMore };
        });
      }).catch(function (err) {
        return buildSafeError((err && err.code) || "NETWORK_ERROR", (err && err.message) || "暂无法获取在线设备列表。");
      });
    }

    function revokeSession(sessionId) {
      var chk = ensureConfigured();
      if (!chk.ok) return Promise.resolve(chk.error);
      if (!session) return Promise.resolve(buildSafeError("NO_SESSION", "请先登录账号。"));
      var sid = String(sessionId || "").trim();
      if (!UUID_RE.test(sid)) return Promise.resolve(buildSafeError("INVALID_SESSION_ID", "会话编号格式无效。"));
      return ensureValidAccessToken(null).then(function (tokRes) {
        return rawRequest({
          method: "DELETE",
          relativePath: "/auth/v1/sessions/" + sid,
          authKind: "U",
          accessToken: tokRes.accessToken,
          timeoutMs: AUTH_TIMEOUT_MS
        }).then(function (resp) {
          if (resp.status === 404) return buildSafeError("SESSION_NOT_FOUND", "该设备会话已下线或不存在。");
          if (!resp.ok) return buildSafeError("REVOKE_FAILED", "下线该设备失败，请重试。");
          return { ok: true };
        });
      }).catch(function (err) {
        return buildSafeError((err && err.code) || "NETWORK_ERROR", (err && err.message) || "下线该设备失败。");
      });
    }

    function signOutOtherDevices() {
      var chk = ensureConfigured();
      if (!chk.ok) return Promise.resolve(chk.error);
      if (!session) return Promise.resolve(buildSafeError("NO_SESSION", "请先登录账号。"));
      return ensureValidAccessToken(null).then(function (tokRes) {
        return rawRequest({
          method: "POST",
          relativePath: "/auth/v1/logout?scope=others",
          authKind: "U",
          accessToken: tokRes.accessToken,
          timeoutMs: AUTH_TIMEOUT_MS
        }).then(function (resp) {
          if (!resp.ok) return buildSafeError("REVOKE_OTHERS_FAILED", "退出其他设备失败，请稍后再试。");
          return { ok: true };
        });
      }).catch(function (err) {
        return buildSafeError((err && err.code) || "NETWORK_ERROR", (err && err.message) || "退出其他设备失败。");
      });
    }

    return {
      loadStoredConfig: loadStoredConfig,
      configurePublicProject: configurePublicProject,
      exportPublicConfig: function () { return exportPublicConfigJson(projectConfig); },
      inspect: inspect,
      signUp: signUp,
      verifySignup: verifySignup,
      resendSignup: resendSignup,
      signIn: signIn,
      requestRecovery: requestRecovery,
      verifyRecovery: verifyRecovery,
      cancelRecovery: cancelRecovery,
      resetPassword: resetPassword,
      changePassword: changePassword,
      requestReauth: requestReauth,
      resume: resume,
      signOutLocal: signOutLocal,
      handleExternalAuthEvent: handleExternalAuthEvent,
      onSessionChange: function (listener) {
        if (typeof listener !== "function") return function () {};
        sessionListeners.push(listener);
        return function () {
          sessionListeners = sessionListeners.filter(function (fn) { return fn !== listener; });
        };
      },
      // Dedicated profile table & session management (private closure — zero token exposure)
      getProfileRow: getProfileRow,
      createProfileRow: createProfileRow,
      patchProfileRow: patchProfileRow,
      listSessions: listSessions,
      revokeSession: revokeSession,
      signOutOtherDevices: signOutOtherDevices,
      // Private wiring hook: passes table-only capability directly to cloud-sync closure (never exposed on window)
      bindTableClient: function (receiver) {
        if (typeof receiver !== "function") throw new Error("INVALID_RECEIVER");
        return receiver(createPrivateTableClient());
      }
    };
  }

  // Expose ONLY stateless factories and pure validators on window!
  global.WorkbenchAccount = {
    MAX_PUBLIC_CONFIG_BYTES: MAX_PUBLIC_CONFIG_BYTES,
    normalizeProjectUrl: normalizeProjectUrl,
    validatePublicKey: validatePublicKey,
    parsePublicConfigFile: parsePublicConfigFile,
    exportPublicConfigJson: exportPublicConfigJson,
    maskEmail: maskEmail,
    checkCloudEnvironment: checkCloudEnvironment,
    createIdbVault: createIdbVault,
    createAccountClient: createAccountClient
  };
})(window);
