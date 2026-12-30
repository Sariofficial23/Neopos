package uz.neopos.waiter;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.graphics.Insets;
import android.graphics.drawable.GradientDrawable;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.InputFilter;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.WindowInsets;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import java.util.List;
import org.json.JSONObject;
import org.json.JSONTokener;

/**
 * NeoPos Официант. Экраны заказа живут на кассе (/phone) и обновляются вместе с ней, а приложение отвечает за связь:
 * находит кассу, держит Wi-Fi, переживает смену адреса кассы и обрывы.
 */
public class MainActivity extends Activity {
    /** Вариант через интернет */
    private static final String CLOUD = "https://neopos-terminal.vercel.app";
    private static final int CLOUD_CODE = 8;
    private static final int LAN_CODE = 6;
    private static final long TICK_MS = 15_000;

    private final Handler ui = new Handler(Looper.getMainLooper());
    private SharedPreferences prefs;
    private ConnectivityManager net;
    private FrameLayout root;
    private WebView web;
    private View cover;

    /** Адрес кассы, null — телефон ещё не подключён */
    private String base;
    /** Память страницы для нового адреса кассы: прежняя стирается, эта записывается. null — менять нечего */
    private String carry;
    /** Код подключения, который надо передать странице */
    private String joinCode = "";
    private boolean failed;
    private boolean visible;
    private boolean searching;
    /** Идёт поиск кассы по введённому коду */
    private boolean finding;
    /** Меняется, когда официант начал другое действие: ответы на прежнее уже не нужны */
    private int turn;

    private final ConnectivityManager.NetworkCallback wifi = new ConnectivityManager.NetworkCallback() {
        @Override
        public void onAvailable(Network n) {
            ui.post(() -> {
                if (!isCloud()) net.bindProcessToNetwork(n);
                if (failed) open();
            });
        }

        @Override
        public void onLost(Network n) {
            ui.post(() -> {
                if (n.equals(net.getBoundNetworkForProcess())) net.bindProcessToNetwork(null);
            });
        }
    };

    private final Runnable tick = new Runnable() {
        @Override
        public void run() {
            if (!visible) return;
            if (base != null) {
                if (failed) open();
                else if (!isCloud()) {
                    remember();
                    watch();
                }
            }
            ui.postDelayed(this, TICK_MS);
        }
    };

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        prefs = getSharedPreferences("neopos", MODE_PRIVATE);
        net = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
        root = new FrameLayout(this);
        root.setBackgroundColor(Color.parseColor("#14101f"));
        // Android 15 рисует приложение под системными полосами: отступаем сами, и от клавиатуры тоже.
        root.setOnApplyWindowInsetsListener((v, in) -> {
            if (Build.VERSION.SDK_INT >= 30) {
                Insets i = in.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                v.setPadding(i.left, i.top, i.right, i.bottom);
                return WindowInsets.CONSUMED;
            }
            v.setPadding(in.getSystemWindowInsetLeft(), in.getSystemWindowInsetTop(), in.getSystemWindowInsetRight(), in.getSystemWindowInsetBottom());
            return in.consumeSystemWindowInsets();
        });
        setContentView(root);

        // Просим именно Wi-Fi, пусть и без интернета: касса работает в локальной сети.
        NetworkRequest want = new NetworkRequest.Builder()
            .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
            .removeCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            .build();
        net.requestNetwork(want, wifi);

        base = prefs.getString("base", null);
        if (!fromLink(getIntent())) {
            if (base == null) showConnect("", "");
            else open();
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        fromLink(intent);
    }

    /** QR-код кассы: https://neopos-terminal.vercel.app/phone#12345678 */
    private boolean fromLink(Intent intent) {
        Uri link = intent == null ? null : intent.getData();
        // После поворота или возврата из недавних система отдаёт ту же ссылку ещё раз.
        if (link == null || (intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) return false;
        intent.setData(null);
        String code = link.getFragment();
        if (code == null || !code.matches("\\d{" + CLOUD_CODE + "}")) return false;
        if (base == null) connect(code);
        else confirmOther(() -> connect(code));
        return true;
    }

    // ───────────── Подключение ─────────────

    private boolean isCloud() {
        return CLOUD.equals(base);
    }

    private void connect(String code) {
        if (code.length() == CLOUD_CODE) {
            start(CLOUD, code);
            return;
        }
        if (code.length() != LAN_CODE) {
            showConnect(code, getString(R.string.bad_code));
            return;
        }
        int mine = ++turn;
        showBusy(getString(R.string.searching));
        finding = true;
        bindWifi();
        new Thread(() -> {
            List<String> found = Lan.find(Lan.networks(), Lan.PORT);
            ui.post(() -> {
                if (mine != turn || isFinishing()) return;
                finding = false;
                if (found.isEmpty()) showConnect(code, getString(R.string.not_found));
                else if (found.size() == 1) start(found.get(0), code);
                else
                    new AlertDialog.Builder(this)
                        .setTitle(R.string.choose)
                        .setItems(found.toArray(new String[0]), (d, i) -> start(found.get(i), code))
                        .setOnCancelListener(d -> showConnect(code, ""))
                        .show();
            });
        }).start();
    }

    /** Новая касса: код проверяет сама страница и, если он устарел, просит другой. */
    private void start(String address, String code) {
        dropWeb();
        base = address;
        carry = "{}";
        joinCode = code;
        prefs.edit().putString("base", base).remove("page").apply();
        open();
    }

    private void bindWifi() {
        if (net.getBoundNetworkForProcess() != null) return;
        for (Network n : net.getAllNetworks()) {
            NetworkCapabilities c = net.getNetworkCapabilities(n);
            if (c != null && c.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) {
                net.bindProcessToNetwork(n);
                return;
            }
        }
    }

    private void open() {
        turn++;
        finding = false;
        failed = false;
        if (isCloud()) net.bindProcessToNetwork(null);
        else bindWifi();
        if (web == null) web = makeWeb();
        showBusy(getString(R.string.opening));
        web.loadUrl(base + "/phone");
    }

    private void forget() {
        turn++;
        dropWeb();
        base = null;
        carry = null;
        failed = false;
        prefs.edit().remove("base").remove("page").apply();
        showConnect("", "");
    }

    private void confirmOther(Runnable yes) {
        new AlertDialog.Builder(this)
            .setTitle(R.string.other)
            .setMessage(R.string.other_sure)
            .setPositiveButton(R.string.yes, (d, w) -> yes.run())
            .setNegativeButton(R.string.no, (d, w) -> {
                if (web == null) open();
            })
            .show();
    }

    // ───────────── Страница кассы ─────────────

    private WebView makeWeb() {
        WebView w = new WebView(this);
        w.setBackgroundColor(Color.parseColor("#14101f"));
        w.setOverScrollMode(View.OVER_SCROLL_NEVER);
        WebSettings s = w.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        s.setTextZoom(100);
        s.setUserAgentString(s.getUserAgentString() + " NeoPosWaiter/1");
        w.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
                // Приложение показывает только свою кассу.
                return base == null || !r.getUrl().toString().startsWith(base + "/phone");
            }

            @Override
            public void onReceivedError(WebView v, WebResourceRequest r, WebResourceError e) {
                if (r.isForMainFrame()) fail();
            }

            @Override
            public void onReceivedHttpError(WebView v, WebResourceRequest r, WebResourceResponse e) {
                if (r.isForMainFrame()) fail();
            }

            @Override
            public void onPageFinished(WebView v, String url) {
                if (v != web || failed || base == null || !url.startsWith(base + "/")) return;
                if (carry == null) {
                    showWeb();
                    return;
                }
                // Новая касса — чистый вход по коду. Касса сменила адрес — вход и неотправленные заказы переезжают вместе с ней.
                String data = carry;
                String to = "/phone" + (joinCode.isEmpty() ? "" : "#" + joinCode);
                carry = null;
                joinCode = "";
                v.evaluateJavascript(
                    "(function(d){localStorage.clear();sessionStorage.clear();for(var k in d)localStorage.setItem(k,d[k]);"
                        + "history.replaceState(null,'','" + to + "');location.reload()})(" + data + ")",
                    null);
            }

            @Override
            public boolean onRenderProcessGone(WebView v, RenderProcessGoneDetail d) {
                // Телефону не хватило памяти: страницу открываем заново, заказы лежат в её хранилище.
                if (v == web) {
                    dropWeb();
                    if (visible) open();
                    else failed = true;
                }
                return true;
            }
        });
        root.addView(w, 0, new FrameLayout.LayoutParams(-1, -1));
        return w;
    }

    private void dropWeb() {
        if (web == null) return;
        root.removeView(web);
        web.destroy();
        web = null;
    }

    private void fail() {
        if (base == null) return;
        failed = true;
        showLost();
        if (!isCloud()) search();
    }

    /** Касса отвечала и пропала: возможно, роутер выдал ей другой адрес. */
    private void watch() {
        String at = base;
        new Thread(() -> {
            if (Lan.alive(at) || Lan.alive(at)) return;
            ui.post(() -> {
                if (at.equals(base)) search();
            });
        }).start();
    }

    private void search() {
        if (searching) return;
        searching = true;
        String at = base;
        bindWifi();
        new Thread(() -> {
            List<String> found = Lan.find(Lan.networks(), Lan.PORT);
            ui.post(() -> {
                searching = false;
                // Несколько касс в одной сети — не гадаем, какая из них наша.
                if (!at.equals(base) || found.contains(at) || found.size() != 1) return;
                dropWeb();
                base = found.get(0);
                carry = prefs.getString("page", "{}");
                prefs.edit().putString("base", base).apply();
                open();
            });
        }).start();
    }

    /** Память страницы привязана к адресу кассы, поэтому держим копию. */
    private void remember() {
        if (web == null || failed || carry != null || cover != null || isCloud()) return;
        String at = base;
        web.evaluateJavascript("JSON.stringify(localStorage)", raw -> {
            try {
                Object text = new JSONTokener(raw).nextValue();
                if (!(text instanceof String) || !at.equals(base)) return;
                if (new JSONObject((String) text).has("neopos.device")) prefs.edit().putString("page", (String) text).apply();
            } catch (Exception e) {
                // Страница ещё не загрузилась — запомним в следующий раз.
            }
        });
    }

    // ───────────── Экраны приложения ─────────────

    private void setCover(View v) {
        if (cover != null) root.removeView(cover);
        cover = v;
        if (v != null) root.addView(v, new FrameLayout.LayoutParams(-1, -1));
        if (web != null) web.setVisibility(v == null ? View.VISIBLE : View.INVISIBLE);
    }

    private void showWeb() {
        setCover(null);
        web.requestFocus();
    }

    private void showBusy(String text) {
        LinearLayout box = box();
        box.addView(text(text, 18, "#a79fc4"));
        setCover(box);
    }

    private void showLost() {
        LinearLayout box = box();
        box.addView(text(getString(R.string.lost), 24, "#f4f1ff"));
        box.addView(text(getString(isCloud() ? R.string.lost_web : R.string.lost_lan), 16, "#a79fc4"));
        box.addView(button(getString(R.string.retry), true, this::open));
        box.addView(button(getString(R.string.other), false, () -> confirmOther(this::forget)));
        setCover(box);
    }

    private void showConnect(String code, String error) {
        LinearLayout box = box();
        box.addView(text(getString(R.string.title), 24, "#f4f1ff"));
        box.addView(text(getString(R.string.hint), 16, "#a79fc4"));
        EditText field = new EditText(this);
        field.setInputType(InputType.TYPE_CLASS_NUMBER);
        field.setFilters(new InputFilter[] {new InputFilter.LengthFilter(CLOUD_CODE)});
        field.setImeOptions(EditorInfo.IME_ACTION_GO | EditorInfo.IME_FLAG_NO_EXTRACT_UI);
        field.setTextSize(32);
        field.setLetterSpacing(0.2f);
        field.setGravity(Gravity.CENTER);
        field.setTextColor(Color.parseColor("#f4f1ff"));
        field.setContentDescription(getString(R.string.hint));
        field.setText(code);
        field.setSelection(field.length());
        box.addView(field, row(64));
        TextView err = text(error, 16, "#ffab96");
        err.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        box.addView(err);
        Runnable go = () -> {
            ((InputMethodManager) getSystemService(INPUT_METHOD_SERVICE)).hideSoftInputFromWindow(field.getWindowToken(), 0);
            connect(field.getText().toString().trim());
        };
        field.setOnEditorActionListener((v, a, e) -> {
            go.run();
            return true;
        });
        box.addView(button(getString(R.string.connect), true, go));
        setCover(box);
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }

    private LinearLayout.LayoutParams row(int height) {
        LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(-1, height < 0 ? height : dp(height));
        p.topMargin = dp(14);
        return p;
    }

    private LinearLayout box() {
        LinearLayout l = new LinearLayout(this);
        l.setOrientation(LinearLayout.VERTICAL);
        l.setGravity(Gravity.CENTER);
        l.setPadding(dp(24), dp(24), dp(24), dp(24));
        l.setBackgroundColor(Color.parseColor("#14101f"));
        l.setClickable(true);
        return l;
    }

    private TextView text(String s, int size, String color) {
        TextView v = new TextView(this);
        v.setText(s);
        v.setTextSize(size);
        v.setTextColor(Color.parseColor(color));
        v.setGravity(Gravity.CENTER);
        v.setLayoutParams(row(-2));
        return v;
    }

    private Button button(String s, boolean main, Runnable go) {
        Button b = new Button(this);
        b.setText(s);
        b.setAllCaps(false);
        b.setTextSize(18);
        b.setTextColor(Color.parseColor(main ? "#ffffff" : "#d8d0ff"));
        b.setStateListAnimator(null);
        GradientDrawable g = new GradientDrawable();
        g.setCornerRadius(dp(14));
        g.setColor(main ? Color.parseColor("#6a53ee") : Color.TRANSPARENT);
        if (!main) g.setStroke(dp(1), Color.parseColor("#342b4d"));
        b.setBackground(g);
        b.setLayoutParams(row(58));
        b.setOnClickListener(v -> go.run());
        return b;
    }

    // ───────────── Жизнь приложения ─────────────

    /** «Назад» внутри заказа — как стрелка на экране. На экране ввода кода — выбрать другую кассу. */
    @Override
    public void onBackPressed() {
        if (web == null || cover != null) {
            if (finding) {
                turn++;
                finding = false;
                showConnect("", "");
            } else moveTaskToBack(true);
            return;
        }
        web.evaluateJavascript(
            "(function(){var b=document.querySelector('.hd-back');if(b){b.click();return 1}return localStorage.getItem('neopos.device')?2:3})()",
            r -> {
                if ("3".equals(r)) forget();
                else if (!"1".equals(r)) moveTaskToBack(true);
            });
    }

    @Override
    protected void onStart() {
        super.onStart();
        visible = true;
        if (base != null && failed) open();
        ui.removeCallbacks(tick);
        ui.postDelayed(tick, TICK_MS);
    }

    @Override
    protected void onStop() {
        remember();
        visible = false;
        ui.removeCallbacks(tick);
        super.onStop();
    }

    @Override
    protected void onDestroy() {
        net.unregisterNetworkCallback(wifi);
        dropWeb();
        super.onDestroy();
    }
}
