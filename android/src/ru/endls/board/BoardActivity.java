package ru.endls.board;

import android.app.Activity;
import android.content.Intent;
import android.content.ActivityNotFoundException;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.util.Base64;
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
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;

public final class BoardActivity extends Activity {
    private static final String HOST = "board.endls.ru";
    private static final String HOME = "https://" + HOST + "/";
    private WebView board;
    private LinearLayout error;
    private String exchangingVerifier;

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
        board.getSettings().setUserAgentString(board.getSettings().getUserAgentString() + " EndlsBoard/2 BoardTable/1");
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
                if (isBoardUrl(url) && !"/openapi.json".equals(url.getPath())) {
                    if (request.isForMainFrame() && "/sso/android/start".equals(url.getPath())) {
                        beginSignIn();
                        return true;
                    }
                    return false;
                }
                if (request.isForMainFrame() && ("https".equals(url.getScheme()) || "http".equals(url.getScheme()))) {
                    try {
                        startActivity(new Intent(Intent.ACTION_VIEW, url));
                    } catch (ActivityNotFoundException failure) {
                        android.widget.Toast.makeText(BoardActivity.this, "Нет браузера для открытия ссылки",
                            android.widget.Toast.LENGTH_SHORT).show();
                    }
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
                Uri page = Uri.parse(url);
                if (exchangingVerifier != null && isBoardUrl(page) &&
                    "android".equals(page.getQueryParameter("sso"))) {
                    android.content.SharedPreferences store = getPreferences(MODE_PRIVATE);
                    if (exchangingVerifier.equals(store.getString("sso_verifier", ""))) {
                        store.edit().remove("sso_verifier").remove("sso_until").apply();
                    }
                    exchangingVerifier = null;
                }
                view.evaluateJavascript("document.getElementById('workspace') !== null", result -> {
                    if ("true".equals(result)) error.setVisibility(View.GONE);
                });
            }
        });
        if ((state == null || board.restoreState(state) == null) && !finishSignIn(getIntent())) load();
    }

    private boolean isBoardUrl(Uri url) {
        return url != null && "https".equals(url.getScheme()) && HOST.equals(url.getHost()) &&
            (url.getPort() == -1 || url.getPort() == 443);
    }

    private void beginSignIn() {
        byte[] random = new byte[32];
        new SecureRandom().nextBytes(random);
        String verifier = Base64.encodeToString(random, Base64.NO_PADDING | Base64.NO_WRAP | Base64.URL_SAFE);
        StringBuilder challenge = new StringBuilder(64);
        try {
            for (byte value : MessageDigest.getInstance("SHA-256").digest(verifier.getBytes(StandardCharsets.US_ASCII))) {
                challenge.append(Character.forDigit((value & 0xff) >>> 4, 16));
                challenge.append(Character.forDigit(value & 15, 16));
            }
        } catch (NoSuchAlgorithmException failure) {
            throw new IllegalStateException(failure);
        }
        getPreferences(MODE_PRIVATE).edit().putString("sso_verifier", verifier)
            .putLong("sso_until", System.currentTimeMillis() + 420000).apply();
        Intent browser = new Intent(Intent.ACTION_VIEW, Uri.parse(HOME + "sso/android/start?challenge=" + challenge));
        try {
            startActivity(browser);
        } catch (ActivityNotFoundException failure) {
            board.loadUrl(HOME + "?sso=unavailable");
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (!finishSignIn(intent) && Intent.ACTION_VIEW.equals(intent.getAction())) {
            board.loadUrl(HOME + "?sso=unavailable");
        }
    }

    private boolean finishSignIn(Intent intent) {
        Uri url = intent.getData();
        if (!Intent.ACTION_VIEW.equals(intent.getAction()) || !isBoardUrl(url) ||
            !"/sso/android/return".equals(url.getPath())) return false;
        String ticket = url.getQueryParameter("ticket");
        android.content.SharedPreferences store = getPreferences(MODE_PRIVATE);
        String verifier = store.getString("sso_verifier", "");
        if (ticket == null || !ticket.matches("[A-Za-z0-9_-]{43}") || verifier.isEmpty() ||
            store.getLong("sso_until", 0) <= System.currentTimeMillis()) return false;
        exchangingVerifier = verifier;
        error.setVisibility(View.GONE);
        board.postUrl(HOME + "sso/android/exchange", ("ticket=" + ticket + "&verifier=" + verifier).getBytes(StandardCharsets.US_ASCII));
        return true;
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
