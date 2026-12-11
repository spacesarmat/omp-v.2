package com.omp.testapp;

import android.app.Activity;
import android.os.Bundle;
import android.util.Log;
import android.webkit.ConsoleMessage;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.Comparator;

// Test host: loads the built client bundle (apps/client/dist) from
// assets/www. Shared UI runs in a WebView per the platform strategy
// (mobile: Native Host + WebView). Test-only: no bridge.
//
// The bundle is an ES module (<script type="module">). Chromium blocks
// module scripts loaded from file:// URLs (origin "null", CORS). The
// standard workaround is to serve assets over a synthetic https origin via
// shouldInterceptRequest (WebViewAssetLoader pattern, implemented here
// without androidx to keep the build toolchain-free).
public class MainActivity extends Activity {

    private static final String HOST = "appassets.androidplatform.net";
    private static final String BASE = "https://" + HOST + "/assets/www/";

    // On-device image cache (mechanics TZ «Механика каталога TMDB» 3.4,
    // owner request 2026-12-10: the app creates a folder for cached
    // images). Posters from image.tmdb.org are downloaded once and then
    // served from the folder, including offline.
    private static final String IMG_PREFIX = "https://image.tmdb.org/";
    private static final String IMG_CACHE_DIR_NAME = "omp-img-cache";
    // Over-cap eviction keeps the newest N posters (mechanics TZ 3.4).
    private static final int IMG_CACHE_MAX_FILES = 300;

    private WebView webView;
    private File imgCacheDir;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        // The image cache folder is created at startup (owner 2026-12-10),
        // so the path exists even before the first image request.
        imgCacheDir = new File(getCacheDir(), IMG_CACHE_DIR_NAME);
        if (!imgCacheDir.exists() && !imgCacheDir.mkdirs()) {
            Log.w("OMP-WEB", "img-cache: cannot create " + imgCacheDir);
        }
        Log.i("OMP-WEB", "img-cache dir: " + imgCacheDir.getAbsolutePath());
        // Test build: allow chrome://inspect remote debugging.
        WebView.setWebContentsDebuggingEnabled(true);
        webView = new WebView(this);
        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onConsoleMessage(ConsoleMessage m) {
                Log.i("OMP-WEB", m.message() + " @" + m.sourceId() + ":" + m.lineNumber());
                return true;
            }
        });
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return intercept(request.getUrl().toString());
            }

            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, String url) {
                return intercept(url);
            }
        });
        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        webView.loadUrl(BASE + "index.html?platform=mobile");
        setContentView(webView);
    }

    private WebResourceResponse intercept(String url) {
        if (url.startsWith(IMG_PREFIX)) {
            return interceptImage(url);
        }
        if (!url.startsWith(BASE)) {
            return null; // let the WebView handle anything else
        }
        String path = url.substring(BASE.length());
        int q = path.indexOf('?');
        if (q >= 0) {
            path = path.substring(0, q);
        }
        if (path.isEmpty()) {
            path = "index.html";
        }
        try {
            InputStream is = getAssets().open("www/" + path);
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = is.read(buf)) > 0) {
                bos.write(buf, 0, n);
            }
            is.close();
            return new WebResourceResponse(mime(path), "utf-8",
                    new java.io.ByteArrayInputStream(bos.toByteArray()));
        } catch (IOException e) {
            Log.e("OMP-WEB", "asset not found: www/" + path);
            return null;
        }
    }

    // Image cache contract (mechanics TZ 3.4): hit -> serve the stored
    // file; miss -> download once (10 s timeouts), store, serve; any
    // failure returns null so the WebView falls back to the direct
    // network (degraded, but never a broken image slot). Runs on the
    // WebView worker thread, so blocking here is safe.
    private WebResourceResponse interceptImage(String url) {
        String name;
        try {
            name = md5Hex(url) + imageExt(url);
        } catch (Exception e) {
            Log.w("OMP-WEB", "img-cache name failed: " + e);
            return null;
        }
        final File file = new File(imgCacheDir, name);
        if (file.isFile() && file.length() > 0) {
            Log.i("OMP-WEB", "img-cache hit " + name);
            return imageResponse(file);
        }
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(url).openConnection();
            conn.setConnectTimeout(10000);
            conn.setReadTimeout(10000);
            if (conn.getResponseCode() != 200) {
                Log.w("OMP-WEB", "img-cache download " + conn.getResponseCode()
                        + " " + url);
                return null;
            }
            File tmp = new File(imgCacheDir, name + ".part");
            // try-with-resources (CodeRabbit finding, PR #18): a read or
            // write failure (e.g. the 10 s read timeout) closes BOTH
            // streams instead of skipping the closures and leaking the
            // FileOutputStream descriptor until runtime cleanup; the
            // unpublished .part file is removed so no temp files remain.
            // The rename below runs only after both streams closed
            // successfully.
            try (InputStream in = conn.getInputStream();
                    FileOutputStream out = new FileOutputStream(tmp)) {
                byte[] buf = new byte[16384];
                int n;
                while ((n = in.read(buf)) > 0) {
                    out.write(buf, 0, n);
                }
            } catch (Exception downloadError) {
                tmp.delete();
                Log.w("OMP-WEB", "img-cache download failed: " + downloadError);
                return null;
            }
            if (!tmp.renameTo(file)) {
                tmp.delete();
                Log.w("OMP-WEB", "img-cache rename failed " + name);
                return null;
            }
            Log.i("OMP-WEB", "img-cache miss->saved " + name + " "
                    + file.length() + " bytes");
            pruneImgCache();
            return imageResponse(file);
        } catch (Exception e) {
            Log.w("OMP-WEB", "img-cache download failed: " + e);
            return null;
        } finally {
            if (conn != null) {
                conn.disconnect();
            }
        }
    }

    private WebResourceResponse imageResponse(File file) {
        try {
            // Binary payload: no charset encoding (null).
            return new WebResourceResponse(mimeForImage(file.getName()), null,
                    new FileInputStream(file));
        } catch (IOException e) {
            Log.w("OMP-WEB", "img-cache read failed: " + e);
            return null;
        }
    }

    private static String imageExt(String url) {
        String path = url;
        int q = path.indexOf('?');
        if (q >= 0) {
            path = path.substring(0, q);
        }
        String lower = path.toLowerCase();
        if (lower.endsWith(".png")) {
            return ".png";
        }
        if (lower.endsWith(".webp")) {
            return ".webp";
        }
        return ".jpg";
    }

    private static String mimeForImage(String name) {
        if (name.endsWith(".png")) {
            return "image/png";
        }
        if (name.endsWith(".webp")) {
            return "image/webp";
        }
        return "image/jpeg";
    }

    // Over-cap eviction: oldest posters (by lastModified) go first.
    private void pruneImgCache() {
        File[] files = imgCacheDir.listFiles();
        if (files == null || files.length <= IMG_CACHE_MAX_FILES) {
            return;
        }
        Arrays.sort(files, new Comparator<File>() {
            @Override
            public int compare(File a, File b) {
                return Long.compare(a.lastModified(), b.lastModified());
            }
        });
        int drop = files.length - IMG_CACHE_MAX_FILES;
        for (int i = 0; i < drop; i += 1) {
            if (files[i].delete()) {
                Log.i("OMP-WEB", "img-cache prune " + files[i].getName());
            }
        }
    }

    private static String md5Hex(String url) throws Exception {
        MessageDigest digest = MessageDigest.getInstance("MD5");
        byte[] raw = digest.digest(url.getBytes("UTF-8"));
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < raw.length; i += 1) {
            String hex = Integer.toHexString(0xff & raw[i]);
            if (hex.length() == 1) {
                sb.append('0');
            }
            sb.append(hex);
        }
        return sb.toString();
    }

    private static String mime(String path) {
        if (path.endsWith(".js")) return "text/javascript";
        if (path.endsWith(".css")) return "text/css";
        if (path.endsWith(".html")) return "text/html";
        if (path.endsWith(".ttf")) return "font/ttf";
        if (path.endsWith(".svg")) return "image/svg+xml";
        if (path.endsWith(".png")) return "image/png";
        if (path.endsWith(".woff")) return "font/woff";
        if (path.endsWith(".woff2")) return "font/woff2";
        return "application/octet-stream";
    }

    @Override
    protected void onDestroy() {
        if (webView != null) {
            webView.destroy();
        }
        super.onDestroy();
    }
}