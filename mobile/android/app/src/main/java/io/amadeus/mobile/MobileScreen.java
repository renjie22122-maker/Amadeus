package io.amadeus.mobile;

import android.app.*;
import android.content.res.ColorStateList;
import android.content.res.Configuration;
import android.graphics.Typeface;
import android.graphics.drawable.RippleDrawable;
import android.os.Bundle;
import android.text.*;
import android.view.*;
import android.view.inputmethod.EditorInfo;
import android.widget.*;
import java.util.concurrent.*;
import java.util.function.Consumer;

/** Small-screen scaffold shared by the standalone and paired settings. */
abstract class MobileScreen extends Activity {
  LinearLayout content;
  ScrollView scroll;
  TextView feedback, back, pageTitle;
  int bg, fg, muted, surface, accent, primaryInk, danger;
  final ExecutorService jobs = Executors.newSingleThreadExecutor();

  interface Task {
    void run() throws Exception;
  }

  /** Only locally authored, user-facing messages can bypass the generic error wording. */
  static final class FeedbackError extends Exception {
    FeedbackError(String message) {
      super(message);
    }
  }

  @Override
  public void onCreate(Bundle saved) {
    boolean dark =
        (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK)
            == Configuration.UI_MODE_NIGHT_YES;
    setTheme(
        dark
            ? android.R.style.Theme_Material_NoActionBar
            : android.R.style.Theme_Material_Light_NoActionBar);
    super.onCreate(saved);
    bg = dark ? 0xff10121a : 0xfff6f7fb;
    fg = dark ? 0xfff1f1fa : 0xff1e2032;
    muted = dark ? 0xffb0b4cb : 0xff5e627a;
    surface = dark ? 0xff1e2130 : 0xffffffff;
    accent = dark ? 0xffa79cff : 0xff6056cc;
    primaryInk = dark ? 0xff17152a : 0xffffffff;
    danger = dark ? 0xffffa5ad : 0xffb22242;

    getWindow().setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
    getWindow().setDecorFitsSystemWindows(false);
    getWindow().setStatusBarColor(android.graphics.Color.TRANSPARENT);
    getWindow().setNavigationBarColor(android.graphics.Color.TRANSPARENT);
    LinearLayout body = vertical();
    body.setBackgroundColor(bg);
    body.setFocusableInTouchMode(true);
    setContentView(body);
    WindowInsetsController controller = getWindow().getInsetsController();
    if (controller != null) {
      int lightBars =
          WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
              | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
      controller.setSystemBarsAppearance(dark ? 0 : lightBars, lightBars);
    }
    body.setOnApplyWindowInsetsListener(
        (v, i) -> {
          android.graphics.Insets bars =
              i.getInsets(
                  WindowInsets.Type.systemBars()
                      | WindowInsets.Type.displayCutout()
                      | WindowInsets.Type.ime());
          int side = Math.max(0, (v.getWidth() - bars.left - bars.right - dp(680)) / 2);
          v.setPadding(bars.left + side, bars.top, bars.right + side, bars.bottom);
          return i;
        });

    LinearLayout toolbar = new LinearLayout(this);
    toolbar.setGravity(Gravity.CENTER_VERTICAL);
    toolbar.setPadding(dp(8), dp(4), dp(16), dp(4));
    body.addView(toolbar, new LinearLayout.LayoutParams(-1, -2));
    back = ChatUi.action(this, "‹  返回", accent);
    back.setTextSize(16);
    back.setMinHeight(dp(48));
    back.setGravity(Gravity.CENTER);
    back.setPadding(dp(12), 0, dp(12), 0);
    back.setBackground(ripple(bg));
    back.setFocusable(true);
    back.setOnClickListener(v -> finish());
    toolbar.addView(back, new LinearLayout.LayoutParams(-2, -2));
    pageTitle = ChatUi.label(this, "", 20, fg);
    pageTitle.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
    pageTitle.setPadding(dp(6), 0, 0, 0);
    pageTitle.setAccessibilityHeading(true);
    toolbar.addView(pageTitle, new LinearLayout.LayoutParams(0, -2, 1));

    feedback = ChatUi.label(this, "", 14, muted);
    feedback.setVisibility(View.GONE);
    feedback.setMaxLines(3);
    feedback.setEllipsize(TextUtils.TruncateAt.END);
    feedback.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
    feedback.setPadding(dp(20), dp(6), dp(20), dp(10));
    watch(feedback, value -> feedback.setVisibility(value.isEmpty() ? View.GONE : View.VISIBLE));
    body.addView(feedback, new LinearLayout.LayoutParams(-1, -2));

    scroll = new ScrollView(this);
    scroll.setFillViewport(true);
    content = vertical();
    content.setPadding(dp(18), dp(4), dp(18), dp(24));
    scroll.addView(content);
    body.addView(scroll, new LinearLayout.LayoutParams(-1, 0, 1));
    body.requestFocus();
  }

  int dp(int n) {
    return ChatUi.dp(this, n);
  }

  LinearLayout vertical() {
    LinearLayout layout = new LinearLayout(this);
    layout.setOrientation(LinearLayout.VERTICAL);
    return layout;
  }

  static void watch(TextView view, Consumer<String> change) {
    view.addTextChangedListener(
        new TextWatcher() {
          @Override
          public void beforeTextChanged(CharSequence s, int start, int count, int after) {}

          @Override
          public void onTextChanged(CharSequence s, int start, int before, int count) {}

          @Override
          public void afterTextChanged(Editable s) {
            change.accept(s.toString());
          }
        });
  }

  RippleDrawable ripple(int color) {
    return new RippleDrawable(
        ColorStateList.valueOf((accent & 0xffffff) | 0x28000000),
        ChatUi.rounded(color, 16, this),
        null);
  }

  LinearLayout.LayoutParams rowSpacing() {
    LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, -2);
    lp.setMargins(0, dp(5), 0, dp(5));
    return lp;
  }

  TextView text(String value, int size, int color) {
    TextView t = ChatUi.label(this, value, size, color);
    t.setPadding(0, dp(size >= 18 ? 16 : 6), 0, dp(7));
    t.setLineSpacing(0, 1.12f);
    if (size >= 18) {
      t.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
      t.setAccessibilityHeading(true);
    }
    content.addView(t);
    return t;
  }

  void heading(String title, String subtitle) {
    pageTitle.setText(title);
    setTitle(title);
    if (!subtitle.isEmpty()) text(subtitle, 14, muted);
  }

  TextView button(String title, Runnable action) {
    TextView b = ChatUi.action(this, title, fg);
    b.setTextSize(16);
    b.setTypeface(Typeface.DEFAULT);
    b.setPadding(dp(16), dp(14), dp(16), dp(14));
    b.setMinHeight(dp(52));
    b.setGravity(Gravity.CENTER_VERTICAL);
    b.setBackground(ripple(surface));
    b.setFocusable(true);
    b.setOnClickListener(v -> action.run());
    content.addView(b, rowSpacing());
    return b;
  }

  TextView primary(String title, Runnable action) {
    TextView b = button(title, action);
    b.setBackground(ripple(accent));
    b.setGravity(Gravity.CENTER);
    b.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
    b.setTextColor(primaryInk);
    return b;
  }

  EditText field(String hint, String value) {
    return field(content, hint, value);
  }

  EditText field(LinearLayout parent, String hint, String value) {
    EditText e = new EditText(this);
    e.setTextColor(fg);
    e.setHintTextColor(muted);
    e.setTextSize(16);
    e.setMinHeight(dp(52));
    e.setHint(hint);
    e.setText(value);
    e.setPadding(dp(14), dp(13), dp(14), dp(13));
    e.setBackground(ChatUi.rounded(surface, 14, this));
    e.setOnFocusChangeListener(
        (v, focused) -> {
          var border = ChatUi.rounded(surface, 14, this);
          if (focused) border.setStroke(dp(2), accent);
          e.setBackground(border);
        });
    parent.addView(e, rowSpacing());
    return e;
  }

  EditText oneLine(EditText field, int variation) {
    field.setInputType(
        InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS | variation);
    field.setSingleLine(true);
    field.setImeOptions(EditorInfo.IME_ACTION_NEXT);
    return field;
  }

  EditText secret(EditText field) {
    oneLine(field, InputType.TYPE_TEXT_VARIATION_PASSWORD);
    field.setTransformationMethod(android.text.method.PasswordTransformationMethod.getInstance());
    field.setSaveEnabled(false);
    field.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS);
    field.setImportantForContentCapture(View.IMPORTANT_FOR_CONTENT_CAPTURE_NO_EXCLUDE_DESCENDANTS);
    field.setImeOptions(EditorInfo.IME_ACTION_DONE | EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING);
    return field;
  }

  void hideKeyboard() {
    View focus = getCurrentFocus();
    if (focus != null) focus.clearFocus();
    WindowInsetsController controls = getWindow().getInsetsController();
    if (controls != null) controls.hide(WindowInsets.Type.ime());
  }

  ScrollView form(LinearLayout fields) {
    ScrollView view = new ScrollView(this);
    fields.setPadding(dp(18), dp(6), dp(18), dp(10));
    view.addView(fields);
    return view;
  }

  void ui(Runnable action) {
    runOnUiThread(
        () -> {
          if (!isDestroyed() && !isFinishing()) action.run();
        });
  }

  void work(Task task) {
    work(null, null, task);
  }

  void work(View control, String message, Task task) {
    if (jobs.isShutdown() || isFinishing() || isDestroyed()) return;
    if (control != null) {
      if (!control.isEnabled()) return;
      control.setEnabled(false);
      control.setAlpha(0.5f);
    }
    if (message != null) feedback.setText(message);
    jobs.execute(
        () -> {
          try {
            task.run();
          } catch (Exception e) {
            ui(() -> feedback.setText(errorMessage(e)));
          } finally {
            if (control != null)
              ui(
                  () -> {
                    control.setEnabled(true);
                    control.setAlpha(1f);
                  });
          }
        });
  }

  String errorMessage(Exception e) {
    if (e instanceof AgentClient.HttpFailure failure) {
      if ("PAIRING".equals(failure.code)) return "配对码已失效，请在电脑上生成新配对码";
      if (failure.status == 401) return "设备凭证已失效，请重新配对";
      if (failure.status == 403) return "权限不足或请求已过期，请在电脑上核对授权";
      if ("MOBILE_REVIEW_SIZE".equals(failure.code)) return "审批详情过大，请在电脑核对完整操作。手机没有提交决定。";
      if (failure.status == 413) return "文件过大，请选择较小的文件";
      return "电脑返回 HTTP " + failure.status + "，请核对网关和设备权限";
    }
    if (e instanceof javax.net.ssl.SSLException) return "无法验证 HTTPS 证书，请检查地址、证书和手机时间";
    if (e instanceof java.net.SocketTimeoutException) return "连接超时，提交的操作请先核对结果，避免重复执行";
    if (e instanceof java.net.UnknownHostException || e instanceof java.net.ConnectException)
      return "无法连接，请检查网络、私有网络连接及服务地址";
    if (e instanceof java.security.GeneralSecurityException) return "无法读取加密凭证，请重新设置连接";
    if (e instanceof FeedbackError) return e.getMessage();
    // Never echo arbitrary URLs, responses, exception text or token values.
    String message = e.getMessage();
    if (message != null) {
      if (message.matches("模型列表返回 HTTP [0-9]{3}；可以手动填写模型名")
          || message.matches("MCP HTTP [0-9]{3}；未自动重试操作")
          || message.equals("无法保存模型设置")
          || message.equals("模型列表过大")) return message;
      if (message.startsWith("此连接需支持 MCP")) return "请确认此服务支持 MCP 2025-11-25 Streamable HTTP";
    }
    return "操作未完成，请检查输入和网络连接";
  }

  @Override
  protected void onDestroy() {
    jobs.shutdownNow();
    super.onDestroy();
  }
}
