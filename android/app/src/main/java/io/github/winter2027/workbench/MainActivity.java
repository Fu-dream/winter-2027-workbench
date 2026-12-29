package io.github.winter2027.workbench;

import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import androidx.webkit.WebViewAssetLoader;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.TimeZone;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Pattern;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

/**
 * Minimal native Android WebView shell for Winter 2027 Workbench.
 * - Serves bundled www/ via WebViewAssetLoader over HTTPS origin (full localStorage & glassmorphism support).
 * - Bridges Feishu group custom-bot Webhook pushes natively (no CORS block, no external cloud relay needed).
 * - Bridges native file chooser (JSON import + custom wallpaper) and SAF Save-As (JSON backup export).
 */
public class MainActivity extends Activity {

    private static final int REQ_FILE_CHOOSER = 1001;
    private static final int REQ_EXPORT_FILE = 1002;
    private static final String PREF_NAME = "winter2027_feishu_native";
    private static final String KEY_URL = "webhook_url";
    private static final String KEY_SECRET = "webhook_secret";
    private static final String KEY_MEMBER = "member_name";
    private static final String KEY_GROUP = "group_name";

    private static final Pattern WEBHOOK_RE = Pattern.compile(
        "^https://open\\.(feishu\\.cn|larksuite\\.com)/open-apis/bot/v2/hook/[A-Za-z0-9-]+$"
    );
    private static final Pattern PRIVACY_LEAK_RE = Pattern.compile(
        "https?://[a-z0-9-]+\\.(feishu\\.cn|larksuite\\.com)/(base|app)/[A-Za-z0-9]+"
            + "|https?://open\\.(feishu\\.cn|larksuite\\.com)/open-apis/bot/v2/hook/[A-Za-z0-9-]+"
            + "|\\b(tbl|bascn|reczz)[A-Za-z0-9]{8,}\\b"
            + "|\\b(oc_|ou_|cli_)[A-Za-z0-9]{8,}\\b"
            + "|[A-Z]:\\\\Users\\\\",
        Pattern.CASE_INSENSITIVE
    );

    private WebView webView;
    private ValueCallback<Uri[]> filePathCallback;
    private String pendingExportContent;
    private String pendingExportFilename;
    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private long lastBackPressMs = 0L;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        webView = new WebView(this);
        webView.setBackgroundColor(0xFF0B161C);
        webView.setFitsSystemWindows(true);
        setContentView(webView);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setBuiltInZoomControls(false);
        settings.setDisplayZoomControls(false);

        final WebViewAssetLoader assetLoader = new WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", new WebViewAssetLoader.AssetsPathHandler(this))
            .build();

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return assetLoader.shouldInterceptRequest(request.getUrl());
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (uri != null
                    && "https".equals(uri.getScheme())
                    && "appassets.androidplatform.net".equals(uri.getHost())
                    && uri.getPath() != null
                    && uri.getPath().startsWith("/assets/www/")) {
                    return false;
                }
                if (uri != null && ("https".equals(uri.getScheme()) || "http".equals(uri.getScheme()))) {
                    try {
                        startActivity(new Intent(Intent.ACTION_VIEW, uri));
                    } catch (Exception ignored) {}
                    return true;
                }
                return true;
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(
                WebView view,
                ValueCallback<Uri[]> callback,
                FileChooserParams params
            ) {
                if (filePathCallback != null) {
                    filePathCallback.onReceiveValue(null);
                    filePathCallback = null;
                }
                filePathCallback = callback;
                try {
                    Intent intent = buildSafeChooserIntent(params);
                    startActivityForResult(intent, REQ_FILE_CHOOSER);
                    return true;
                } catch (Exception e) {
                    try {
                        Intent fallback = params.createIntent();
                        startActivityForResult(fallback, REQ_FILE_CHOOSER);
                        return true;
                    } catch (Exception ignored) {
                        filePathCallback = null;
                        return false;
                    }
                }
            }
        });

        webView.addJavascriptInterface(new FeishuNativeBridge(), "WinterNative");
        webView.loadUrl("https://appassets.androidplatform.net/assets/www/index.html");
    }

    private Intent buildSafeChooserIntent(WebChromeClient.FileChooserParams params) {
        String[] accepts = params != null ? params.getAcceptTypes() : null;
        if (accepts != null && accepts.length > 0) {
            java.util.ArrayList<String> imageMimes = new java.util.ArrayList<>();
            boolean allImages = true;
            for (String raw : accepts) {
                if (raw == null) continue;
                for (String part : raw.split(",")) {
                    String m = part.trim().toLowerCase(Locale.US);
                    if (m.isEmpty()) continue;
                    if (m.startsWith("image/")) {
                        imageMimes.add(m);
                    } else {
                        allImages = false;
                    }
                }
            }
            if (allImages && !imageMimes.isEmpty()) {
                Intent imgIntent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                imgIntent.addCategory(Intent.CATEGORY_OPENABLE);
                imgIntent.setType("image/*");
                imgIntent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, false);
                if (!imageMimes.contains("image/*")) {
                    imgIntent.putExtra(Intent.EXTRA_MIME_TYPES, imageMimes.toArray(new String[0]));
                }
                return imgIntent;
            }
        }
        return params.createIntent();
    }

    private Uri[] filterReadableChooserUris(int resultCode, Intent data) {
        if (resultCode != RESULT_OK || data == null) return null;
        Uri[] raw = WebChromeClient.FileChooserParams.parseResult(resultCode, data);
        if (raw == null || raw.length == 0) return null;
        java.util.ArrayList<Uri> readable = new java.util.ArrayList<>();
        for (Uri u : raw) {
            if (u == null) continue;
            try (InputStream testIn = getContentResolver().openInputStream(u)) {
                if (testIn != null) readable.add(u);
            } catch (Exception ignored) {}
        }
        return readable.isEmpty() ? null : readable.toArray(new Uri[0]);
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQ_FILE_CHOOSER) {
            ValueCallback<Uri[]> cb = filePathCallback;
            filePathCallback = null;
            if (cb != null) {
                cb.onReceiveValue(filterReadableChooserUris(resultCode, data));
            }
        } else if (requestCode == REQ_EXPORT_FILE) {
            if (resultCode == RESULT_OK && data != null && data.getData() != null && pendingExportContent != null) {
                Uri dest = data.getData();
                try (OutputStream os = getContentResolver().openOutputStream(dest)) {
                    if (os != null) {
                        os.write(pendingExportContent.getBytes(StandardCharsets.UTF_8));
                        boolean isTpl = pendingExportFilename != null && pendingExportFilename.endsWith(".plan.json");
                        boolean isPubCfg = pendingExportFilename != null && pendingExportFilename.endsWith("public.json");
                        String toastMsg = isPubCfg ? "公开连接文件已保存" : (isTpl ? "计划模板已保存" : "备份 JSON 已保存");
                        Toast.makeText(this, toastMsg, Toast.LENGTH_SHORT).show();
                    }
                } catch (Exception e) {
                    Toast.makeText(this, "保存失败：" + e.getMessage(), Toast.LENGTH_SHORT).show();
                }
            }
            pendingExportContent = null;
            pendingExportFilename = null;
        }
    }

    @Override
    public void onBackPressed() {
        long now = System.currentTimeMillis();
        if (now - lastBackPressMs < 1800) {
            super.onBackPressed();
        } else {
            lastBackPressMs = now;
            Toast.makeText(this, "再按一次返回退出工作台", Toast.LENGTH_SHORT).show();
        }
    }

    @Override
    protected void onDestroy() {
        executor.shutdownNow();
        if (webView != null) {
            webView.destroy();
        }
        super.onDestroy();
    }

    private SharedPreferences prefs() {
        return getSharedPreferences(PREF_NAME, MODE_PRIVATE);
    }

    private JSONObject buildStatusObject() {
        SharedPreferences sp = prefs();
        String url = sp.getString(KEY_URL, "");
        String secret = sp.getString(KEY_SECRET, "");
        JSONObject obj = new JSONObject();
        try {
            obj.put("ok", true);
            obj.put("available", true);
            obj.put("platform", "android_apk");
            obj.put("webhookReady", WEBHOOK_RE.matcher(url).matches());
            obj.put("webhookSigned", !secret.isEmpty());
            obj.put("memberName", sp.getString(KEY_MEMBER, ""));
            obj.put("groupName", sp.getString(KEY_GROUP, ""));
        } catch (Exception ignored) {}
        return obj;
    }

    private static String signFeishu(String timestampSec, String secret) throws Exception {
        String keyStr = timestampSec + "\n" + secret;
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(keyStr.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
        byte[] signBytes = mac.doFinal(new byte[0]);
        return Base64.encodeToString(signBytes, Base64.NO_WRAP);
    }

    private static String isoNowUtc() {
        SimpleDateFormat sdf = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", Locale.US);
        sdf.setTimeZone(TimeZone.getTimeZone("UTC"));
        return sdf.format(new Date());
    }

    private static String trimClip(String s, int maxLen) {
        if (s == null) return "";
        String t = s.trim();
        return t.length() > maxLen ? t.substring(0, maxLen) : t;
    }

    private void deliverAsyncResult(final String callbackId, final JSONObject result) {
        final String js = "window.__onWinterNativeResult && window.__onWinterNativeResult("
            + JSONObject.quote(callbackId) + "," + JSONObject.quote(result.toString()) + ");";
        mainHandler.post(() -> {
            if (webView != null) {
                webView.evaluateJavascript(js, null);
            }
        });
    }

    public class FeishuNativeBridge {

        @JavascriptInterface
        public String getStatusJson() {
            return buildStatusObject().toString();
        }

        @JavascriptInterface
        public String saveConfig(
            String memberName,
            String groupName,
            String webhookUrl,
            String webhookSecret,
            boolean clearSecret
        ) {
            JSONObject out = new JSONObject();
            try {
                SharedPreferences sp = prefs();
                SharedPreferences.Editor ed = sp.edit();

                String m = trimClip(memberName, 32);
                String g = trimClip(groupName, 48);
                String u = webhookUrl == null ? "" : webhookUrl.trim();
                String s = webhookSecret == null ? "" : webhookSecret.trim();

                if (!u.isEmpty()) {
                    if (!WEBHOOK_RE.matcher(u).matches()) {
                        out.put("ok", false);
                        out.put("error", "Webhook 地址格式无效（须为飞书自定义机器人 /open-apis/bot/v2/hook/...）");
                        return out.toString();
                    }
                    ed.putString(KEY_URL, u);
                }
                if (clearSecret) {
                    ed.remove(KEY_SECRET);
                } else if (!s.isEmpty()) {
                    ed.putString(KEY_SECRET, s);
                }
                if (!m.isEmpty()) ed.putString(KEY_MEMBER, m);
                ed.putString(KEY_GROUP, g);
                ed.apply();

                out.put("ok", true);
                out.put("status", buildStatusObject());
            } catch (Exception e) {
                try {
                    out.put("ok", false);
                    out.put("error", "保存失败：" + e.getMessage());
                } catch (Exception ignored) {}
            }
            return out.toString();
        }

        @JavascriptInterface
        public String clearConfig() {
            prefs().edit().remove(KEY_URL).remove(KEY_SECRET).apply();
            JSONObject out = new JSONObject();
            try {
                out.put("ok", true);
                out.put("status", buildStatusObject());
            } catch (Exception ignored) {}
            return out.toString();
        }

        @JavascriptInterface
        public void saveExportFile(final String filename, final String content) {
            mainHandler.post(() -> {
                pendingExportContent = content;
                pendingExportFilename = filename != null && !filename.isEmpty() ? filename : "winter2027_backup.json";
                Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                intent.setType("application/json");
                intent.putExtra(Intent.EXTRA_TITLE, pendingExportFilename);
                try {
                    startActivityForResult(intent, REQ_EXPORT_FILE);
                } catch (Exception e) {
                    pendingExportContent = null;
                    pendingExportFilename = null;
                    Toast.makeText(MainActivity.this, "系统未提供文件保存器", Toast.LENGTH_SHORT).show();
                }
            });
        }

        @JavascriptInterface
        public void pushTeamAsync(final String callbackId, final String payloadJson) {
            executor.execute(() -> {
                JSONObject res = new JSONObject();
                try {
                    JSONObject body = new JSONObject(payloadJson);
                    String memberName = trimClip(body.optString("memberName", ""), 32);
                    String date = trimClip(body.optString("date", ""), 16);
                    String mainTrack = trimClip(body.optString("mainTrack", "综合推进"), 48);
                    double effectiveHours = body.optDouble("effectiveHours", -1);
                    String completedSummary = trimClip(body.optString("completedSummary", "今日按计划推进中"), 360);
                    String blocker = trimClip(body.optString("blocker", "暂无阻塞"), 240);
                    boolean dryRun = body.optBoolean("dryRun", false);

                    if (memberName.isEmpty()) {
                        res.put("ok", false);
                        res.put("error", "请先填写成员昵称");
                        deliverAsyncResult(callbackId, res);
                        return;
                    }
                    if (!date.matches("^\\d{4}-\\d{2}-\\d{2}$")) {
                        res.put("ok", false);
                        res.put("error", "日期格式须为 YYYY-MM-DD");
                        deliverAsyncResult(callbackId, res);
                        return;
                    }
                    if (Double.isNaN(effectiveHours) || effectiveHours < 0 || effectiveHours > 24) {
                        res.put("ok", false);
                        res.put("error", "有效学时超出合法范围（0–24h）");
                        deliverAsyncResult(callbackId, res);
                        return;
                    }
                    String combined = memberName + "\n" + mainTrack + "\n" + completedSummary + "\n" + blocker;
                    if (PRIVACY_LEAK_RE.matcher(combined).find()) {
                        res.put("ok", false);
                        res.put("error", "隐私拦截：内容疑似包含本机路径或飞书内部链接/ID，已阻止外发");
                        deliverAsyncResult(callbackId, res);
                        return;
                    }

                    SharedPreferences sp = prefs();
                    String webhookUrl = sp.getString(KEY_URL, "").trim();
                    String webhookSecret = sp.getString(KEY_SECRET, "").trim();
                    boolean ready = WEBHOOK_RE.matcher(webhookUrl).matches();
                    boolean signed = !webhookSecret.isEmpty();

                    if (dryRun) {
                        res.put("ok", true);
                        res.put("dryRun", true);
                        res.put("channel", "android_native");
                        res.put("webhookReady", ready);
                        res.put("webhookSigned", signed);
                        deliverAsyncResult(callbackId, res);
                        return;
                    }
                    if (!ready) {
                        res.put("ok", false);
                        res.put("error", "尚未在本机 App 配置队友群 Webhook 地址");
                        deliverAsyncResult(callbackId, res);
                        return;
                    }

                    String cardMd = "**主线方向**：" + mainTrack + "　｜　**今日有效学时**：`" + effectiveHours + " h`\n"
                        + "**今日完成摘要**：" + (completedSummary.isEmpty() ? "今日按计划推进中" : completedSummary) + "\n"
                        + "**当前卡点 / 明日接手**：" + (blocker.isEmpty() ? "暂无阻塞" : blocker) + "\n"
                        + "---\n"
                        + "<font color=\"grey\">通过安卓原生工作台单向脱敏同步 · 不含个人错题本与私密表信息</font>";

                    JSONObject titleObj = new JSONObject();
                    titleObj.put("tag", "plain_text");
                    titleObj.put("content", "📌 队友学习进度同步 · " + memberName + "（" + date + "）");

                    JSONObject headerObj = new JSONObject();
                    headerObj.put("template", "indigo");
                    headerObj.put("title", titleObj);

                    JSONObject mdEl = new JSONObject();
                    mdEl.put("tag", "markdown");
                    mdEl.put("content", cardMd);

                    JSONArray elements = new JSONArray();
                    elements.put(mdEl);

                    JSONObject cardObj = new JSONObject();
                    cardObj.put("header", headerObj);
                    cardObj.put("elements", elements);

                    JSONObject payload = new JSONObject();
                    payload.put("msg_type", "interactive");
                    payload.put("card", cardObj);

                    if (signed) {
                        String ts = String.valueOf(System.currentTimeMillis() / 1000L);
                        payload.put("timestamp", ts);
                        payload.put("sign", signFeishu(ts, webhookSecret));
                    }

                    HttpURLConnection conn = (HttpURLConnection) new URL(webhookUrl).openConnection();
                    conn.setRequestMethod("POST");
                    conn.setInstanceFollowRedirects(false);
                    conn.setConnectTimeout(10000);
                    conn.setReadTimeout(12000);
                    conn.setDoOutput(true);
                    conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");

                    byte[] bytes = payload.toString().getBytes(StandardCharsets.UTF_8);
                    try (OutputStream os = conn.getOutputStream()) {
                        os.write(bytes);
                    }

                    int code = conn.getResponseCode();
                    InputStream is = (code >= 200 && code < 300) ? conn.getInputStream() : conn.getErrorStream();
                    StringBuilder sb = new StringBuilder();
                    if (is != null) {
                        try (BufferedReader br = new BufferedReader(new InputStreamReader(is, StandardCharsets.UTF_8))) {
                            String line;
                            while ((line = br.readLine()) != null) sb.append(line);
                        }
                    }
                    conn.disconnect();

                    JSONObject respJson = sb.length() > 0 ? new JSONObject(sb.toString()) : new JSONObject();
                    int apiCode = respJson.has("code") ? respJson.optInt("code", 0) : respJson.optInt("StatusCode", 0);
                    if (code < 200 || code >= 300 || apiCode != 0) {
                        String msg = respJson.optString("msg", respJson.optString("StatusMessage", "HTTP " + code));
                        res.put("ok", false);
                        res.put("error", "飞书 Webhook 返回异常：" + msg);
                    } else {
                        res.put("ok", true);
                        res.put("channel", "android_native");
                        res.put("signed", signed);
                        res.put("lastPushAt", isoNowUtc());
                    }
                } catch (Exception e) {
                    try {
                        res.put("ok", false);
                        res.put("error", "发送异常（" + e.getClass().getSimpleName() + "），请检查网络或配置");
                    } catch (Exception ignored) {}
                }
                deliverAsyncResult(callbackId, res);
            });
        }
    }
}
