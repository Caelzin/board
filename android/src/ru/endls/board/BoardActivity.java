package ru.endls.board;

import android.app.Activity;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.webkit.CookieManager;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.view.View;
import android.view.WindowInsets;

public final class BoardActivity extends Activity {
    private static final String HOST = "board.endls.ru";
    private static final String HOME = "https://" + HOST + "/";
    private WebView board;
    private LinearLayout error;

    @Override
    public void onCreate(Bundle state) {
        super.onCreate(state);
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.rgb(246, 247, 244));
        getWindow().getDecorView().setSystemUiVisibility(
            View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR
        );
        root.setOnApplyWindowInsetsListener((view, insets) -> {
            if (android.os.Build.VERSION.SDK_INT >= 30) {
                android.graphics.Insets edges = insets.getInsets(
                    WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime()
                );
                view.setPadding(edges.left, edges.top, edges.right, edges.bottom);
                return WindowInsets.CONSUMED;
            }
            return view.onApplyWindowInsets(insets);
        });
        board = new WebView(this);
        board.getSettings().setJavaScriptEnabled(true);
        board.getSettings().setDomStorageEnabled(true);
        board.getSettings().setUserAgentString(board.getSettings().getUserAgentString() + " EndlsBoard/1");
        board.getSettings().setAllowFileAccess(false);
        board.getSettings().setAllowContentAccess(false);
        CookieManager.getInstance().setAcceptThirdPartyCookies(board, false);
        board.setWebChromeClient(new WebChromeClient());
        root.addView(board);

        error = new LinearLayout(this);
        error.setOrientation(LinearLayout.VERTICAL);
        error.setPadding(32, 32, 32, 32);
        error.setBackgroundColor(Color.WHITE);
        TextView message = new TextView(this);
        message.setText("Доска недоступна. Проверь подключение и повтори попытку.");
        error.addView(message);
        Button retry = new Button(this);
        retry.setText("Повторить");
        retry.setOnClickListener(view -> load());
        error.addView(retry);
        error.setVisibility(View.GONE);
        root.addView(error);
        setContentView(root);

        board.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri url = request.getUrl();
                if ("https".equals(url.getScheme()) && HOST.equals(url.getHost()) &&
                    (url.getPort() == -1 || url.getPort() == 443)) return false;
                if (request.isForMainFrame() && ("https".equals(url.getScheme()) || "http".equals(url.getScheme()))) {
                    Intent browse = new Intent(Intent.ACTION_VIEW, url);
                    if (browse.resolveActivity(getPackageManager()) != null) startActivity(browse);
                }
                return true;
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError failure) {
                if (request.isForMainFrame()) {
                    view.evaluateJavascript("document.getElementById('workspace') !== null", result -> {
                        if (!"true".equals(result)) error.setVisibility(View.VISIBLE);
                    });
                }
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                CookieManager.getInstance().flush();
                view.evaluateJavascript("document.getElementById('workspace') !== null", result -> {
                    if ("true".equals(result)) error.setVisibility(View.GONE);
                });
            }
        });
        if (state == null || board.restoreState(state) == null) load();
    }

    private void load() {
        error.setVisibility(View.GONE);
        board.loadUrl(HOME);
    }

    @Override
    public void onBackPressed() {
        board.evaluateJavascript("Boolean(window.closeBoardOverlay && window.closeBoardOverlay())", result -> {
            if (!"true".equals(result)) super.onBackPressed();
        });
    }

    @Override
    protected void onPause() {
        super.onPause();
        CookieManager.getInstance().flush();
    }

    @Override
    protected void onSaveInstanceState(Bundle state) {
        board.saveState(state);
        super.onSaveInstanceState(state);
    }
}
