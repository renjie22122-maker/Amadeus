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
  private String copyPath, tablePath;
  private List<String> tables = Collections.emptyList();
  private List<MessageText.Section> sections;
  private String source, key;
  private boolean preview, raw, dark;
  private int page, scrollY, zoom;
  private ReaderView web;
  private ProgressBar progress;
  private TextView mode, count, prev, next, smaller, reset, larger;

  private static final class ReaderView extends WebView {
    ReaderView(Context context) {
      super(context);
    }

    int travel() {
      return Math.max(0, computeVerticalScrollRange() - getHeight());
    }
  }

  private void updateProgress() {
    if (web == null || web.getHeight() == 0) return;
    int extent = web.travel();
    boolean paged = cuts.size() > 2 && (!preview || raw);
    progress.setVisibility(extent > 0 || paged ? View.VISIBLE : View.INVISIBLE);
    float fraction = extent > 0 ? Math.min(1f, Math.max(0, web.getScrollY() / (float) extent)) : 1f;
    if (paged) fraction = (page + fraction) / (cuts.size() - 1);
    progress.setProgress(Math.round(1000 * fraction));
  }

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
    TextView view = ChatUi.action(this, label, dark ? 0xffa8c7fa : 0xff305fa6);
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
    int bg = dark ? 0xff11131b : 0xfffafafd;
    getWindow().setDecorFitsSystemWindows(false);
    getWindow().setStatusBarColor(bg);
    getWindow().setNavigationBarColor(bg);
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
    smaller = button(top, "A−", "缩小字号", () -> resize(-10));
    reset = button(top, "100%", "还原字号", () -> resize(100 - zoom));
    larger = button(top, "A+", "放大字号", () -> resize(10));
    for (TextView control : new TextView[] {smaller, larger, reset}) {
      control.setPadding(0, 0, 0, 0);
      control.setMaxLines(1);
      control.setLayoutParams(
          new LinearLayout.LayoutParams(
              ChatUi.dp(this, control == reset ? 58 : 48), ChatUi.dp(this, 48)));
      control.setAutoSizeTextTypeUniformWithConfiguration(
          11, control == reset ? 14 : 17, 1, android.util.TypedValue.COMPLEX_UNIT_DIP);
    }
    top.addOnLayoutChangeListener(
        (v, l, t, r, b, ol, ot, or, ob) -> {
          reset.setVisibility(r - l < ChatUi.dp(this, 310) ? View.GONE : View.VISIBLE);
        });
    mode.setPadding(0, 0, 0, 0);
    mode.setMaxLines(2);
    top.addView(new ChatUi.Icon(this, "copy", "复制完整原文", fg, () -> ChatUi.copy(this, source, "原文")));
    progress = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
    progress.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
    progress.setMax(1000);
    progress.setProgressTintList(
        android.content.res.ColorStateList.valueOf(dark ? 0xffa8c7fa : 0xff305fa6));
    progress.setProgressBackgroundTintList(
        android.content.res.ColorStateList.valueOf(dark ? 0xff373b50 : 0xffe0dfeb));
    root.addView(progress, new LinearLayout.LayoutParams(-1, ChatUi.dp(this, 3)));
    web = new ReaderView(this);
    web.setOnScrollChangeListener((v, x, y, oldX, oldY) -> updateProgress());
    web.addOnLayoutChangeListener((v, l, t, r, b, ol, ot, or, ob) -> updateProgress());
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
    WindowInsetsController controller = getWindow().getInsetsController();
    if (controller != null) {
      int bars =
          WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
              | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
      controller.setSystemBarsAppearance(dark ? 0 : bars, bars);
    }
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
    smaller.setEnabled(zoom > 80);
    larger.setEnabled(zoom < 180);
    smaller.setAlpha(smaller.isEnabled() ? 1f : .4f);
    larger.setAlpha(larger.isEnabled() ? 1f : .4f);
    reset.setText(zoom + "%");
    reset.setContentDescription("当前字号 " + zoom + "%，点按还原");
    web.getSettings().setTextZoom(Math.round(zoom * getResources().getConfiguration().fontScale));
    if (step != 0) {
      getSharedPreferences("reader", 0).edit().putInt("zoom", zoom).apply();
      web.postDelayed(this::updateProgress, 120);
    }
  }

  private final class OfflineReader extends WebViewClient {
    @Override
    public void onPageFinished(WebView view, String url) {
      int restore = scrollY;
      scrollY = 0;
      view.post(
          () -> {
            if (web == view) {
              view.scrollTo(0, restore);
              updateProgress();
            }
          });
    }

    @Override
    public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
      if (!request.isForMainFrame() || !request.hasGesture() || preview || raw) return true;
      Uri url = request.getUrl();
      boolean table = url.toString().startsWith(tablePath);
      if (table || url.toString().startsWith(copyPath)) {
        try {
          int i =
              Integer.parseInt(url.toString().substring((table ? tablePath : copyPath).length()));
          if (table) {
            if (i >= 0 && i < tables.size())
              ChatUi.copy(RichMessageActivity.this, tables.get(i), "表格原文");
            return true;
          }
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
              || path.equals("/reader.css")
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
    String pagePath = ORIGIN + UUID.randomUUID() + "/";
    copyPath = pagePath + "copy/";
    tablePath = pagePath + "table/";
    tables = new ArrayList<>();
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
          MessageText.html(source, sections, from, to, tables)
              .replace("href='/copy/", "href='" + copyPath)
              .replace("href='/table/", "href='" + tablePath);
    }
    String nonce = UUID.randomUUID().toString();
    String script =
        math
            ? "<script src='/katex.min.js'></script><script src='/auto-render.min.js'></script>"
                + "<script nonce='"
                + nonce
                + "'>"
                + """
for (const title of document.querySelectorAll('section > header')) {
  const block = title.parentElement;
  const wrap = document.createElement('button');
  wrap.type = 'button';
  wrap.textContent = '换行';
  wrap.setAttribute('aria-label','代码自动换行');
  wrap.setAttribute('aria-pressed','false');
  wrap.onclick = () => {
    const active = block.classList.toggle('wrap');
    wrap.setAttribute('aria-pressed',String(active));
    wrap.textContent = active ? '不换行' : '换行';
  };
  title.insertBefore(wrap, title.lastElementChild);
  block.querySelector('pre').tabIndex = 0;
}
const tables = document.querySelectorAll('.table-scroll');
function hints(){
  for(const box of tables){
    const tip = box.previousElementSibling?.querySelector('span');
    if(!tip) continue;
    const wide = box.scrollWidth > box.clientWidth + 1;
    tip.textContent = wide ? '表格 · 左右滑动' : '表格';
    box.tabIndex = wide ? 0 : -1;
  }
}
if(tables.length){
  hints();
  window.addEventListener('resize',hints);
  if('ResizeObserver' in window){
    const observer = new ResizeObserver(hints);
    for(const box of tables) observer.observe(box.firstElementChild);
  }
}
if(typeof renderMathInElement === 'function'){
  renderMathInElement(document.body,{
    throwOnError:false,trust:false,maxExpand:300,maxSize:20,
    ignoredTags:['script','noscript','style','textarea','pre','code','option','header','a','button'],
    delimiters:[{left:'$$',right:'$$',display:true},{left:'\\\\[',right:'\\\\]',display:true},
    {left:'\\\\(',right:'\\\\)',display:false},{left:'$',right:'$',display:false}]
  });
  for(const eq of document.querySelectorAll('.katex')){
    if(eq.closest('.katex-display')) continue;
    const wrap = document.createElement('span');
    wrap.className = 'katex-inline-scroll';
    eq.parentElement.insertBefore(wrap,eq);
    wrap.appendChild(eq);
  }
}
</script>
"""
            : "";
    String html =
        "<!doctype html><html lang='zh' class='"
            + (dark ? "dark" : "light")
            + "'><head><meta charset='UTF-8'><meta name='viewport'"
            + " content='width=device-width,initial-scale=1'><meta"
            + " http-equiv='Content-Security-Policy' content=\"default-src 'none'; script-src"
            + " 'self' 'nonce-"
            + nonce
            + "'; style-src 'self' 'unsafe-inline'; font-src 'self'; frame-src 'self' about:;"
            + " img-src data:; base-uri 'none'; form-action 'none'\">"
            + (math ? "<link rel='stylesheet' href='/katex.min.css'>" : "")
            + "<link rel='stylesheet' href='/reader.css'></head><body"
            + (preview && !raw ? " class='preview'" : "")
            + ">"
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
