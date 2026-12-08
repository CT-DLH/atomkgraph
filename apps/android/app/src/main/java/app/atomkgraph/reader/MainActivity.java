package app.atomkgraph.reader;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.Context;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.os.Bundle;
import android.text.InputType;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.Menu;
import android.view.MenuItem;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

/**
 * AtomKGraph 阅读器：用 WebView 承载已构建好的 web 页面（由后端 3939 单端口托管）。
 *
 * 为什么是「套壳」而不是原生重写
 * ──────────────────────────────
 * 阅读页的核心是 Markdown + KaTeX 公式排版，网页端已经有一套成熟实现（marked +
 * katex + Tailwind）。原生重写意味着要再造一遍排版、公式、图谱交互，成本极高而
 * 收益只是「看起来更像原生」。WebView 直接复用，逻辑零重复。
 *
 * 为什么地址可改
 * ──────────────
 * 校园网/宿舍网的拓扑不可预知：电脑和手机可能同网段，也可能被 AP 隔离，
 * 还可能连的是不同 SSID。把地址做成可配置（长按标题或菜单进入设置），
 * 换网络时不用重装 APK。
 */
public class MainActivity extends Activity {

    /** 首选的默认地址：校园网下电脑常见的 DHCP 段，实际值由首次启动探测/用户设置决定。 */
    private static final String DEFAULT_URL = "http://10.250.200.166:3939/";

    private static final String PREFS = "atomkgraph";
    private static final String KEY_URL = "base_url";

    private WebView web;
    private ProgressBar bar;
    private View errorPanel;
    private TextView errorText;

    private SharedPreferences prefs;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        prefs = getSharedPreferences(PREFS, Context.MODE_PRIVATE);

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.WHITE);

        web = new WebView(this);
        configureWebView(web);
        root.addView(web, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        bar = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        bar.setMax(100);
        FrameLayout.LayoutParams barLp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(3));
        barLp.gravity = Gravity.TOP;
        root.addView(bar, barLp);

        errorPanel = buildErrorPanel();
        errorPanel.setVisibility(View.GONE);
        root.addView(errorPanel, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        setContentView(root);
        loadConfiguredUrl();
    }

    // ────────────────────────── WebView 配置 ──────────────────────────

    @SuppressLint("SetJavaScriptEnabled")
    private void configureWebView(WebView w) {
        WebSettings s = w.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        // 阅读页会缓存正文与公式字体，给足空间；过小会导致反复回源
        s.setDatabaseEnabled(true);
        // 让页面按设备宽度排版，而不是按 980px 桌面视口缩小
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(true);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setTextZoom(100);
        // 混用内容：后端是 http，页面里的字体/脚本也是相对路径 http，必须允许
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            s.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        }
        s.setCacheMode(WebSettings.LOAD_DEFAULT);

        w.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                // 站内链接留在 WebView，外链交给系统浏览器（避免用户在壳里迷路）
                String host = req.getUrl().getHost();
                String base = hostOf(baseUrl());
                if (host != null && host.equals(base)) return false;
                try {
                    startActivity(new android.content.Intent(
                            android.content.Intent.ACTION_VIEW, req.getUrl()));
                } catch (Exception ignored) {
                    // 没有浏览器可处理时静默忽略，不让点击崩掉
                }
                return true;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                bar.setVisibility(View.GONE);
                errorPanel.setVisibility(View.GONE);
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest req,
                                        WebResourceError err) {
                // 只对主文档报错，子资源（字体、图片）失败不该弹整屏错误
                if (req != null && req.isForMainFrame()) {
                    showError(err != null ? String.valueOf(err.getDescription()) : "加载失败");
                }
            }
        });

        w.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onProgressChanged(WebView view, int newProgress) {
                bar.setVisibility(newProgress >= 100 ? View.GONE : View.VISIBLE);
                bar.setProgress(newProgress);
            }
        });
    }

    private View buildErrorPanel() {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER);
        box.setBackgroundColor(Color.WHITE);
        box.setPadding(dp(32), dp(32), dp(32), dp(32));

        TextView title = new TextView(this);
        title.setText("连不上服务器");
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 20);
        title.setTextColor(Color.parseColor("#111827"));
        title.setGravity(Gravity.CENTER);
        box.addView(title);

        errorText = new TextView(this);
        errorText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        errorText.setTextColor(Color.parseColor("#6B7280"));
        errorText.setGravity(Gravity.CENTER);
        errorText.setPadding(0, dp(12), 0, dp(20));
        box.addView(errorText);

        TextView hint = new TextView(this);
        hint.setText("请确认手机与电脑在同一网络，\n且电脑上后端已启动（默认 3939 端口）。");
        hint.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        hint.setTextColor(Color.parseColor("#9CA3AF"));
        hint.setGravity(Gravity.CENTER);
        hint.setLineSpacing(dp(4), 1f);
        box.addView(hint);

        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setPadding(0, dp(24), 0, 0);

        Button retry = new Button(this);
        retry.setText("重试");
        retry.setOnClickListener(v -> {
            errorPanel.setVisibility(View.GONE);
            loadConfiguredUrl();
        });
        row.addView(retry);

        Button change = new Button(this);
        change.setText("改地址");
        change.setOnClickListener(v -> showUrlDialog());
        row.addView(change);

        box.addView(row);
        return box;
    }

    private void showError(String detail) {
        bar.setVisibility(View.GONE);
        errorText.setText(detail + "\n\n当前地址：" + baseUrl());
        errorPanel.setVisibility(View.VISIBLE);
    }

    // ────────────────────────── 地址管理 ──────────────────────────

    private String baseUrl() {
        String v = prefs.getString(KEY_URL, DEFAULT_URL);
        if (v == null || v.trim().isEmpty()) v = DEFAULT_URL;
        v = v.trim();
        if (!v.startsWith("http://") && !v.startsWith("https://")) v = "http://" + v;
        if (!v.endsWith("/")) v = v + "/";
        return v;
    }

    private void loadConfiguredUrl() {
        String url = baseUrl();
        setTitle("AtomKGraph");
        web.loadUrl(url);
    }

    private static String hostOf(String url) {
        try {
            return new java.net.URL(url).getHost();
        } catch (Exception e) {
            return null;
        }
    }

    private void showUrlDialog() {
        EditText input = new EditText(this);
        input.setInputType(InputType.TYPE_TEXT_VARIATION_URI);
        input.setText(baseUrl());
        input.setSelection(input.getText().length());
        input.setHint("http://192.168.1.40:3939/");

        new AlertDialog.Builder(this)
                .setTitle("服务器地址")
                .setMessage("填电脑的局域网地址 + 端口。\n校园网下形如 http://10.x.x.x:3939/")
                .setView(input)
                .setPositiveButton("保存并加载", (d, w) -> {
                    prefs.edit().putString(KEY_URL, input.getText().toString().trim()).apply();
                    errorPanel.setVisibility(View.GONE);
                    loadConfiguredUrl();
                })
                .setNeutralButton("恢复默认", (d, w) -> {
                    prefs.edit().remove(KEY_URL).apply();
                    errorPanel.setVisibility(View.GONE);
                    loadConfiguredUrl();
                })
                .setNegativeButton("取消", null)
                .show();
    }

    // ────────────────────────── 生命周期 / 返回键 ──────────────────────────

    @Override
    public boolean onCreateOptionsMenu(Menu menu) {
        menu.add(0, 1, 0, "服务器地址");
        menu.add(0, 2, 1, "刷新");
        return true;
    }

    @Override
    public boolean onOptionsItemSelected(MenuItem item) {
        if (item.getItemId() == 1) {
            showUrlDialog();
            return true;
        }
        if (item.getItemId() == 2) {
            web.reload();
            return true;
        }
        return super.onOptionsItemSelected(item);
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_BACK && web != null) {
            if (web.canGoBack()) {
                web.goBack();
                return true;
            }
            // 已在首页再按返回：连按两次退出，避免误触直接杀掉
            long now = System.currentTimeMillis();
            if (now - lastBack < 2000) return super.onKeyDown(keyCode, event);
            lastBack = now;
            Toast.makeText(this, "再按一次退出", Toast.LENGTH_SHORT).show();
            return true;
        }
        return super.onKeyDown(keyCode, event);
    }

    private long lastBack = 0;

    private int dp(int v) {
        return Math.round(getResources().getDisplayMetrics().density * v);
    }
}
