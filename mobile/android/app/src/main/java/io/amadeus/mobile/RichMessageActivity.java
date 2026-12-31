package io.amadeus.mobile;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.res.Configuration;
import android.graphics.Insets;
import android.net.Uri;
import android.os.Bundle;
import android.view.*;
import android.webkit.*;
import android.widget.*;
import java.io.ByteArrayInputStream;
import java.util.*;

/** Offline, paged reading without passing the message through Binder or exposing a JS bridge. */
public class RichMessageActivity extends Activity {
  private static final int PAGE = 24000;
  private static final String ORIGIN = "https://amadeus.local/";
  private static final LinkedHashMap<String, String> openMessages = new LinkedHashMap<>();
  private final ArrayList<Integer> cuts = new ArrayList<>();
  private final String copyPath = ORIGIN + UUID.randomUUID() + "/copy/";
  private List<MessageText.Section> sections;
  private String source, key;
  private boolean preview, raw, dark;
  private int page, scrollY, zoom;
  private WebView web;
  private TextView mode, count, prev, next;

  static void open(Context context, String source, boolean html) {
    String id = UUID.randomUUID().toString();
    if (openMessages.size() >= 3) openMessages.remove(openMessages.keySet().iterator().next());
    openMessages.put(id, source);
    context.startActivity(
        new Intent(context, RichMessageActivity.class).putExtra("key", id).putExtra("html", html));
  }

  private LinearLayout bar(LinearLayout parent) {
    LinearLayout row = new LinearLayout(this);
    row.setGravity(Gravity.CENTER_VERTICAL);
    parent.addView(row, new LinearLayout.LayoutParams(-1, -2));
    return row;
  }

  private TextView button(LinearLayout bar, String label, String description, Runnable action) {
    TextView view = ChatUi.action(this, label, dark ? 0xffb6acff : 0xff5144b5);
    view.setContentDescription(description);
    view.setOnClickListener(v -> action.run());
    bar.addView(view);
    return view;
  }

  @Override
  public void onCreate(Bundle saved) {
    dark =
        (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK)
            == Configuration.UI_MODE_NIGHT_YES;
    setTheme(
        dark
            ? android.R.style.Theme_Material_NoActionBar
            : android.R.style.Theme_Material_Light_NoActionBar);
    super.onCreate(saved);
    key = getIntent().getStringExtra("key");
    source = key == null ? getIntent().getStringExtra("text") : openMessages.get(key);
    if (source == null) {
      Toast.makeText(this, "请从聊天中重新打开这条消息", Toast.LENGTH_SHORT).show();
      finish();
      return;
    }
    preview = getIntent().getBooleanExtra("html", false);
    if (preview && source.length() > 150000) {
      // Never feed an incomplete document to the static preview.
      raw = true;
      Toast.makeText(this, "页面较长，已切换为原文", Toast.LENGTH_SHORT).show();
    }
    sections = preview ? Collections.emptyList() : MessageText.sections(source);
    cuts.add(0);
    for (int from = 0; from < source.length(); ) {
      from = MessageText.next(source, from, PAGE);
      cuts.add(from);
    }
    if (cuts.size() == 1) cuts.add(0);
    if (saved != null) {
      raw = raw || saved.getBoolean("raw");
      page = Math.min(saved.getInt("page"), cuts.size() - 2);
      scrollY = saved.getInt("scroll");
    }
    zoom = getSharedPreferences("reader", 0).getInt("zoom", 100);
    int fg = dark ? 0xffeeedf7 : 0xff252436;
    int bg = dark ? 0xff10121a : 0xfff6f7fb;
    LinearLayout root = new LinearLayout(this);
    root.setBackgroundColor(bg);
    root.setOrientation(LinearLayout.VERTICAL);
    root.setOnApplyWindowInsetsListener(
        (v, i) -> {
          Insets bounds =
              i.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
          v.setPadding(bounds.left, bounds.top, bounds.right, bounds.bottom);
          return i;
        });
    WindowInsetsController controller = getWindow().getInsetsController();
    if (controller != null) {
      int bars =
          WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
              | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
      controller.setSystemBarsAppearance(dark ? 0 : bars, bars);
    }
    LinearLayout top = bar(root);
    top.addView(new ChatUi.Icon(this, "back", "返回聊天", fg, this::finish));
    mode =
        button(
            top,
            "原文",
            null,
            () -> {
              raw = !raw;
              scrollY = web.getScrollY();
              showPage();
            });
    mode.setLayoutParams(new LinearLayout.LayoutParams(0, -2, 1));
    if (preview && source.length() > 150000) mode.setEnabled(false);
    button(top, "A−", "缩小字号", () -> resize(-10));
    button(top, "A+", "放大字号", () -> resize(10));
    top.addView(new ChatUi.Icon(this, "copy", "复制完整原文", fg, () -> ChatUi.copy(this, source, "原文")));
    web = new WebView(this);
    web.setBackgroundColor(bg);
    root.addView(web, new LinearLayout.LayoutParams(-1, 0, 1));
    if (cuts.size() > 2) {
      LinearLayout bottom = bar(root);
      prev =
          button(
              bottom,
              "上一页",
              "上一页",
              () -> {
                page--;
                showPage();
              });
      count = ChatUi.label(this, "", 14, fg);
      count.setGravity(Gravity.CENTER);
      count.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
      bottom.addView(count, new LinearLayout.LayoutParams(0, -2, 1));
      next =
          button(
              bottom,
              "下一页",
              "下一页",
              () -> {
                page++;
                showPage();
              });
    }
    setContentView(root);
    WebSettings settings = web.getSettings();
    settings.setAllowFileAccess(false);
    settings.setAllowContentAccess(false);
    settings.setDomStorageEnabled(false);
    settings.setBlockNetworkLoads(true);
    settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
    settings.setCacheMode(WebSettings.LOAD_NO_CACHE);
    settings.setBuiltInZoomControls(true);
    settings.setDisplayZoomControls(false);
    CookieManager.getInstance().setAcceptThirdPartyCookies(web, false);
    web.setWebViewClient(new OfflineReader());
    resize(0);
    showPage();
  }

  private void resize(int step) {
    zoom = Math.max(80, Math.min(180, zoom + step));
    web.getSettings().setTextZoom(Math.round(zoom * getResources().getConfiguration().fontScale));
    if (step != 0) getSharedPreferences("reader", 0).edit().putInt("zoom", zoom).apply();
  }

  private final class OfflineReader extends WebViewClient {
    @Override
    public void onPageFinished(WebView view, String url) {
      int restore = scrollY;
      scrollY = 0;
      view.post(
          () -> {
            if (web == view) view.scrollTo(0, restore);
          });
    }

    @Override
    public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
      if (!request.isForMainFrame() || !request.hasGesture() || preview || raw) return true;
      Uri url = request.getUrl();
      if (url.toString().startsWith(copyPath)) {
        try {
          int i = Integer.parseInt(url.toString().substring(copyPath.length()));
          if (i >= 0 && i < sections.size() && sections.get(i).code())
            ChatUi.copy(RichMessageActivity.this, sections.get(i).text(source), "代码");
        } catch (NumberFormatException ignored) {
        }
      } else ChatUi.openLink(RichMessageActivity.this, url);
      return true;
    }

    @Override
    public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
      Uri uri = request.getUrl();
      String path = uri.getPath();
      if (path != null
          && path.startsWith("/")
          && uri.toString().equals(ORIGIN + path.substring(1))
          && (path.equals("/katex.min.js")
              || path.equals("/katex.min.css")
              || path.equals("/auto-render.min.js")
              || path.matches("/fonts/KaTeX_[A-Za-z0-9_-]+\\.woff2"))) {
        try {
          return new WebResourceResponse(
              path.endsWith(".js")
                  ? "application/javascript"
                  : path.endsWith(".css") ? "text/css" : "font/woff2",
              "UTF-8",
              getAssets().open("rich" + path));
        } catch (java.io.IOException ignored) {
        }
      }
      return new WebResourceResponse("text/plain", "UTF-8", new ByteArrayInputStream(new byte[0]));
    }
  }

  private void showPage() {
    int from = cuts.get(page), to = cuts.get(page + 1);
    if (count != null) {
      ((View) count.getParent()).setVisibility(preview && !raw ? View.GONE : View.VISIBLE);
      count.setText((page + 1) + " / " + (cuts.size() - 1));
      prev.setEnabled(page > 0);
      next.setEnabled(page < cuts.size() - 2);
      prev.setAlpha(prev.isEnabled() ? 1 : .4f);
      next.setAlpha(next.isEnabled() ? 1 : .4f);
    }
    mode.setText(!mode.isEnabled() ? "原文" : raw ? (preview ? "静态预览" : "排版") : "原文");
    boolean math = !preview && !raw;
    web.getSettings().setJavaScriptEnabled(math);
    String body;
    if (raw) {
      body = "<pre class='raw'>" + MessageText.escape(source.substring(from, to)) + "</pre>";
    } else if (preview) {
      String isolated =
          "<meta http-equiv='Content-Security-Policy' content=\"default-src 'none';"
              + " style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'\">"
              + "<meta name='viewport' content='width=device-width,initial-scale=1'>"
              + source;
      body =
          "<iframe title='静态预览' sandbox='' srcdoc=\""
              + MessageText.escape(isolated)
              + "\"></iframe>";
    } else {
      body =
          MessageText.html(source, sections, from, to).replace("href='/copy/", "href='" + copyPath);
    }
    String nonce = UUID.randomUUID().toString();
    String script =
        math
            ? "<script src='/katex.min.js'></script><script"
                + " src='/auto-render.min.js'></script><script nonce='"
                + nonce
                + "'>renderMathInElement(document.body,{throwOnError:false,trust:false,maxExpand:300,maxSize:20,"
                + "delimiters:[{left:'$$',right:'$$',display:true},{left:'\\\\[',right:'\\\\]',display:true},"
                + "{left:'\\\\(',right:'\\\\)',display:false},{left:'$',right:'$',display:false}]});</script>"
            : "";
    String html =
        "<!doctype html><html lang='zh'><head><meta charset='UTF-8'><meta name='viewport'"
            + " content='width=device-width,initial-scale=1'><meta"
            + " http-equiv='Content-Security-Policy' content=\"default-src 'none'; script-src"
            + " 'self' 'nonce-"
            + nonce
            + "'; style-src 'self' 'unsafe-inline'; font-src 'self'; frame-src 'self' about:;"
            + " img-src data:; base-uri 'none'; form-action 'none'\">"
            + (math ? "<link rel='stylesheet' href='/katex.min.css'>" : "")
            + "<style>:root{color-scheme:"
            + (dark
                ? "dark;--bg:#10121a;--fg:#eeedf7;--surface:#222435;--accent:#b6acff"
                : "light;--bg:#f6f7fb;--fg:#252436;--surface:#e9e9f4;--accent:#5144b5")
            + "}body{max-width:46rem;margin:0 auto;padding:"
            + (preview && !raw ? "0" : "12px 18px 40px")
            + ";font:17px/1.72 system-ui;color:var(--fg);background:var(--bg)}"
            + ".prose,.raw{white-space:pre-wrap;overflow-wrap:anywhere}a,.marker{color:var(--accent)}"
            + ".heading{font-size:1.22em;line-height:1.8}.katex-display{overflow-x:auto;overflow-y:hidden}code,pre{font:0.9em/1.6"
            + " monospace;tab-size:4}pre{margin:0;overflow-x:auto}pre"
            + " code{font-size:1em}section,.prose"
            + " code{background:var(--surface);border-radius:6px}.prose code{padding:2px"
            + " 4px}section{margin:.65em 0;padding:0 14px"
            + " 14px;border-radius:15px}header{display:flex;gap:10px;align-items:center;font-size:.86em}header"
            + " span{flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}header"
            + " a{line-height:48px;text-decoration:none}"
            + "iframe{width:100%;height:99vh;border:0;background:white}</style></head><body>"
            + body
            + script
            + "</body></html>";
    web.loadDataWithBaseURL(ORIGIN, html, "text/html", "UTF-8", null);
  }

  @Override
  protected void onSaveInstanceState(Bundle state) {
    super.onSaveInstanceState(state);
    state.putInt("page", page);
    state.putInt("scroll", web == null ? 0 : web.getScrollY());
    state.putBoolean("raw", raw);
  }

  @Override
  protected void onDestroy() {
    if (isFinishing() && key != null) openMessages.remove(key);
    if (web != null) {
      web.stopLoading();
      ((ViewGroup) web.getParent()).removeView(web);
      web.destroy();
      web = null;
    }
    super.onDestroy();
  }
}
