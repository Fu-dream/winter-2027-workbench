/**
 * Winter 2027 Workbench — Zero-Dependency Cloudflare Worker Cloud Relay (Plan C)
 *
 * Lets mobile HTTPS PWA users push strictly sanitized 6-field progress cards
 * to a Feishu team group Webhook over 4G/5G without exposing Webhook URLs or secrets
 * in frontend code.
 *
 * Required Cloudflare Secrets (NEVER hardcode here):
 *   - FEISHU_TEAM_WEBHOOK_URL     (e.g. https://open.feishu.cn/open-apis/bot/v2/hook/...)
 *   - RELAY_ACCESS_TOKEN          (personal passphrase you enter on your phone)
 * Optional Cloudflare Secrets / Vars:
 *   - FEISHU_TEAM_WEBHOOK_SECRET  (if your Feishu bot has signature verification enabled)
 *   - ALLOWED_ORIGIN              (optional CORS origin lock, e.g. https://yourname.github.io)
 */

const PRIVACY_LEAK_RE = /https?:\/\/[a-z0-9-]+\.(feishu\.cn|larksuite\.com)\/(base|app)\/[A-Za-z0-9]+|https?:\/\/open\.(feishu\.cn|larksuite\.com)\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9-]+|\b(tbl|bascn|reczz)[A-Za-z0-9]{8,}\b|\b(oc_|ou_|cli_)[A-Za-z0-9]{8,}\b|[A-Z]:\\Users\\/i;

function corsHeaders(request, env) {
  const reqOrigin = request.headers.get("Origin") || "*";
  const allowed = (env.ALLOWED_ORIGIN || "").trim();
  const origin = allowed ? (reqOrigin === allowed ? allowed : allowed) : (reqOrigin || "*");
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}

function jsonResp(data, status, request, env) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...corsHeaders(request, env)
    }
  });
}

function timingSafeEqual(a, b) {
  const enc = new TextEncoder();
  const ba = enc.encode(String(a || ""));
  const bb = enc.encode(String(b || ""));
  if (ba.length === 0 || ba.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ba.length; i++) diff |= ba[i] ^ bb[i];
  return diff === 0;
}

async function signFeishuWebhook(timestampSec, secret) {
  // Feishu custom bot signing: HMAC-SHA256 with key = `${timestamp}\n${secret}`, empty message, Base64 output.
  const keyData = new TextEncoder().encode(`${timestampSec}\n${secret}`);
  const key = await crypto.subtle.importKey("raw", keyData, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sigBuf = await crypto.subtle.sign("HMAC", key, new Uint8Array(0));
  let bin = "";
  const bytes = new Uint8Array(sigBuf);
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function checkAuth(request, env) {
  const expected = (env.RELAY_ACCESS_TOKEN || "").trim();
  if (!expected) return { ok: false, status: 500, error: "服务端尚未配置 RELAY_ACCESS_TOKEN 环境变量" };
  const auth = (request.headers.get("Authorization") || "").trim();
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!timingSafeEqual(token, expected)) {
    return { ok: false, status: 401, error: "云中转访问口令不正确，请核对手机端填写的口令" };
  }
  return { ok: true };
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    }

    const url = new URL(request.url);
    const webhookUrl = (env.FEISHU_TEAM_WEBHOOK_URL || "").trim();
    const webhookSecret = (env.FEISHU_TEAM_WEBHOOK_SECRET || "").trim();

    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
      const authCheck = checkAuth(request, env);
      if (!authCheck.ok) return jsonResp({ ok: false, error: authCheck.error }, authCheck.status, request, env);
      return jsonResp({
        ok: true,
        mode: "cloud_relay",
        webhookReady: /^https:\/\/open\.(feishu\.cn|larksuite\.com)\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9-]+$/.test(webhookUrl),
        signed: webhookSecret.length > 0
      }, 200, request, env);
    }

    if (request.method !== "POST") {
      return jsonResp({ ok: false, error: "仅支持 GET /health 或 POST 推送" }, 405, request, env);
    }

    const authCheck = checkAuth(request, env);
    if (!authCheck.ok) return jsonResp({ ok: false, error: authCheck.error }, authCheck.status, request, env);

    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResp({ ok: false, error: "请求体不是合法 JSON" }, 400, request, env);
    }

    // Strict 6-field sanitized whitelist (identical boundary to local feishu-bridge.ps1)
    const memberName = String(body.memberName || "").trim().slice(0, 32);
    const date = String(body.date || "").trim();
    const mainTrack = String(body.mainTrack || "综合推进").trim().slice(0, 48);
    const effectiveHours = Number(body.effectiveHours);
    const completedSummary = String(body.completedSummary || "今日按计划推进中").trim().slice(0, 360);
    const blocker = String(body.blocker || "暂无阻塞").trim().slice(0, 240);
    const dryRun = !!body.dryRun;

    if (!memberName) return jsonResp({ ok: false, error: "请先填写成员昵称" }, 400, request, env);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return jsonResp({ ok: false, error: "日期格式须为 YYYY-MM-DD" }, 400, request, env);
    if (!Number.isFinite(effectiveHours) || effectiveHours < 0 || effectiveHours > 24) {
      return jsonResp({ ok: false, error: "有效学时超出合法范围（0–24h）" }, 400, request, env);
    }

    const combinedText = [memberName, mainTrack, completedSummary, blocker].join("\n");
    if (PRIVACY_LEAK_RE.test(combinedText)) {
      return jsonResp({ ok: false, error: "隐私拦截：内容疑似包含本机绝对路径或飞书内部链接/ID，已阻止外发" }, 400, request, env);
    }

    const webhookReady = /^https:\/\/open\.(feishu\.cn|larksuite\.com)\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9-]+$/.test(webhookUrl);
    if (dryRun) {
      return jsonResp({
        ok: true,
        dryRun: true,
        channel: "cloud_relay",
        webhookReady,
        webhookSigned: webhookSecret.length > 0
      }, 200, request, env);
    }

    if (!webhookReady) {
      return jsonResp({ ok: false, error: "Worker 未配置合法的 FEISHU_TEAM_WEBHOOK_URL" }, 500, request, env);
    }

    const cardMd = [
      `**主线方向**：${mainTrack}　｜　**今日有效学时**：\`${effectiveHours} h\``,
      `**今日完成摘要**：${completedSummary}`,
      `**当前卡点 / 明日接手**：${blocker}`,
      `---`,
      `<font color="grey">通过手机云中转单向脱敏同步 · 不含个人错题本与私密表信息</font>`
    ].join("\n");

    const payload = {
      msg_type: "interactive",
      card: {
        header: {
          template: "indigo",
          title: { tag: "plain_text", content: `📌 队友学习进度同步 · ${memberName}（${date}）` }
        },
        elements: [{ tag: "markdown", content: cardMd }]
      }
    };

    if (webhookSecret) {
      const ts = String(Math.floor(Date.now() / 1000));
      payload.timestamp = ts;
      payload.sign = await signFeishuWebhook(ts, webhookSecret);
    }

    let res;
    try {
      res = await fetch(webhookUrl, {
        method: "POST",
        redirect: "error",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify(payload)
      });
    } catch {
      return jsonResp({
        ok: false,
        error: "请求飞书 Webhook 网络异常或遭遇重定向，已阻止发送"
      }, 502, request, env);
    }
    const resJson = await res.json().catch(() => ({}));
    if (!res.ok || (resJson.code !== undefined && resJson.code !== 0) || (resJson.StatusCode !== undefined && resJson.StatusCode !== 0)) {
      return jsonResp({
        ok: false,
        error: `飞书 Webhook 返回异常：${resJson.msg || resJson.StatusMessage || `HTTP ${res.status}`}`
      }, 502, request, env);
    }

    return jsonResp({
      ok: true,
      channel: "cloud_relay",
      signed: webhookSecret.length > 0,
      lastPushAt: new Date().toISOString()
    }, 200, request, env);
  }
};
