package ru.endls.board;

import android.Manifest;
import android.app.Activity;
import android.app.DownloadManager;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.ActivityNotFoundException;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.util.Base64;
import android.webkit.CookieManager;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;
import android.view.View;
import android.view.WindowInsets;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;

public final class BoardActivity extends Activity {
    private static final String HOST = "board.endls.ru";
    private static final String HOME = "https://" + HOST + "/";
    private static final int PICK_FILE = 1;
    private static final int DOWNLOAD_PERMISSION = 2;
    private WebView board;
    private ValueCallback<Uri[]> fileSelection;
    private DownloadManager.Request pendingDownload;
    private String pendingDownloadName;
    private LinearLayout error;
    private String exchangingVerifier;

    @Override
    public void onCreate(Bundle state) {
        super.onCreate(state);
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            getWindow().setStatusBarColor(Color.TRANSPARENT);
            getWindow().setNavigationBarColor(Color.TRANSPARENT);
        }
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.rgb(246, 247, 244));
        getWindow().getDecorView().setSystemUiVisibility(
            View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR
        );
        root.setOnApplyWindowInsetsListener((view, insets) -> {
            if (Build.VERSION.SDK_INT >= 30) {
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
        board.getSettings().setAllowFileAccess(false);
        CookieManager.getInstance().setAcceptThirdPartyCookies(board, false);
        board.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> result,
                                             FileChooserParams params) {
                if (!isBoardUrl(view.getUrl() == null ? null : Uri.parse(view.getUrl()))) return false;
                if (fileSelection != null) fileSelection.onReceiveValue(null);
                fileSelection = result;
                try {
                    startActivityForResult(params.createIntent(), PICK_FILE);
                } catch (ActivityNotFoundException failure) {
                    fileSelection = null;
                    result.onReceiveValue(null);
                    message("Нет приложения для выбора файла");
                }
                return true;
            }
        });
        board.setDownloadListener(this::download);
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
                if (isBoardUrl(url)) {
                    if (request.isForMainFrame() && "/sso/login".equals(url.getPath())) {
                        beginSignIn();
                        return true;
                    }
                    return false;
                }
                if (request.isForMainFrame() && ("https".equals(url.getScheme()) || "http".equals(url.getScheme()))) {
                    try {
                        startActivity(new Intent(Intent.ACTION_VIEW, url));
                    } catch (ActivityNotFoundException failure) {
                        message("Нет браузера для открытия ссылки");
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
        if (state == null || board.restoreState(state) == null) {
            if (!finishSignIn(getIntent())) load();
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != PICK_FILE || fileSelection == null) return;
        ValueCallback<Uri[]> result = fileSelection;
        fileSelection = null;
        Uri[] files = WebChromeClient.FileChooserParams.parseResult(resultCode, data);
        if (files != null) {
            for (Uri file : files) {
                if (!"content".equals(file.getScheme())) {
                    result.onReceiveValue(null);
                    return;
                }
            }
        }
        result.onReceiveValue(files);
    }

    private void download(String address, String agent, String disposition, String type, long length) {
        Uri url = Uri.parse(address);
        if (!isBoardUrl(url) || !"/api/storage/".equals(url.getPath())) return;
        try {
            DownloadManager.Request request = new DownloadManager.Request(url);
            String cookies = CookieManager.getInstance().getCookie(address);
            if (cookies != null) request.addRequestHeader("Cookie", cookies);
            if (agent != null) request.addRequestHeader("User-Agent", agent);
            String name = downloadName(address, disposition, type);
            request.setTitle(name);
            request.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
            if (Build.VERSION.SDK_INT < 29 &&
                checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED) {
                if (pendingDownload == null) {
                    pendingDownload = request;
                    pendingDownloadName = name;
                    requestPermissions(new String[]{Manifest.permission.WRITE_EXTERNAL_STORAGE}, DOWNLOAD_PERMISSION);
                }
                return;
            }
            enqueueDownload(request, name);
        } catch (RuntimeException failure) {
            message("Не удалось скачать файл");
        }
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(code, permissions, results);
        if (code != DOWNLOAD_PERMISSION || pendingDownload == null) return;
        DownloadManager.Request request = pendingDownload;
        String name = pendingDownloadName;
        pendingDownload = null;
        pendingDownloadName = null;
        if (results.length == 0 || results[0] != PackageManager.PERMISSION_GRANTED) {
            message("Для скачивания файла нужен доступ к «Загрузкам»");
            return;
        }
        enqueueDownload(request, name);
    }

    private static String downloadName(String address, String disposition, String type) {
        // The storage endpoint sends an RFC 5987 filename. Older WebViews ignore it.
        String prefix = "attachment; filename*=UTF-8''";
        String name = disposition != null && disposition.startsWith(prefix)
            ? Uri.decode(disposition.substring(prefix.length()))
            : URLUtil.guessFileName(address, disposition, type);
        name = name.replace('/', '_').replace('\\', '_').replaceAll("\\p{Cntrl}", "_");
        return name.isEmpty() || ".".equals(name) || "..".equals(name) ? "download" : name;
    }

    private void enqueueDownload(DownloadManager.Request request, String name) {
        try {
            request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name);
            getSystemService(DownloadManager.class).enqueue(request);
        } catch (RuntimeException failure) {
            message("Не удалось скачать файл");
        }
    }

    private void message(String text) {
        Toast.makeText(this, text, Toast.LENGTH_SHORT).show();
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
            if (isDestroyed()) return;
            if ("true".equals(result)) return;
            if (board.canGoBack()) board.goBack();
            else super.onBackPressed();
        });
    }

    @Override
    protected void onPause() {
        super.onPause();
        CookieManager.getInstance().flush();
    }

    @Override
    protected void onDestroy() {
        if (fileSelection != null) fileSelection.onReceiveValue(null);
        ((FrameLayout) board.getParent()).removeView(board);
        board.destroy();
        super.onDestroy();
    }

    @Override
    protected void onSaveInstanceState(Bundle state) {
        board.saveState(state);
        super.onSaveInstanceState(state);
    }
}
