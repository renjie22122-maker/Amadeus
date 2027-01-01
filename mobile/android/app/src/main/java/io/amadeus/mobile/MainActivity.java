package io.amadeus.mobile;

import android.app.*;
import android.content.*;
import android.content.res.Configuration;
import android.graphics.Typeface;
import android.os.*;
import android.speech.RecognizerIntent;
import android.speech.tts.TextToSpeech;
import android.text.*;
import android.text.method.LinkMovementMethod;
import android.view.*;
import android.widget.*;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicBoolean;
import org.json.*;

public class MainActivity extends Activity {
  final ExecutorService network = Executors.newSingleThreadExecutor();
  final ExecutorService generationNetwork = Executors.newSingleThreadExecutor();
  final ExecutorService refreshNetwork = Executors.newFixedThreadPool(2);
  final LinkedHashMap<String, View> messageViews = new LinkedHashMap<>();
  final HashMap<String, String> messageContents = new HashMap<>();
  boolean responding;
  boolean revealLatest = true;

  void latest() {
    revealLatest = false;
    messages.post(() -> scroll.scrollTo(0, Math.max(0, messages.getHeight() - scroll.getHeight())));
  }

  String preview = "", phase = "", boundPair = "", lastError = "";
  int failures;
  TextView controlChip, modeChip, taskChip;
  View sendButton, stopButton, downButton;
  AlertDialog actionDialog;
  volatile boolean stopRequested;

  String pairScope() {
    PairScope p = AgentClient.current(this);
    return PairedOutbox.prefix(p.url, p.encrypted);
  }

  boolean paired() {
    return getSharedPreferences("pair", 0).contains("token");
  }

  String selectionPref() {
    return localMode ? "localId" : boundPair + "active";
  }

  String draftKey() {
    return (localMode ? "local:" : boundPair) + conversationId;
  }

  void restoreDraft() {
    SharedPreferences prefs = getSharedPreferences("chat-drafts", 0);
    String key = draftKey();
    String draft = prefs.getString(key, "");
    if (localMode && !conversationId.isEmpty() && !prefs.contains(key))
      draft = prefs.getString(conversationId, "");
    input.setText(draft);
    input.setSelection(input.length());
  }

  void busy() {
    boolean stop = localMode ? sending : responding;
    stopButton.setVisibility(stop ? View.VISIBLE : View.GONE);
    sendButton.setVisibility(stop ? View.GONE : View.VISIBLE);
    sendButton.setEnabled(!sending);
    sendButton.setAlpha(sending ? .45f : 1f);
    controlChip.setVisibility(localMode ? View.VISIBLE : View.GONE);
    modeChip.setText(localMode ? "手机直连 ▾" : "连接电脑 ▾");
    if (localMode && state.optJSONObject("conversation") == null) searchChip.setText("手机助手 ▾");
    searchChip.setVisibility(View.VISIBLE);
    if (!localMode) taskChip.setVisibility(View.GONE);
  }

  void stopCurrent() {
    if (localMode) {
      if (!sending) return;
      stopRequested = true;
      PhoneControl.finish(this);
      local.stop();
      if (actionDialog != null) actionDialog.cancel();
      status.setText("正在停止，已完成的操作不会撤销");
      return;
    }
    if (conversationId.isEmpty() || !boundPair.equals(pairScope())) return;
    String selected = conversationId;
    int gen = selectionGeneration;
    new AlertDialog.Builder(this)
        .setTitle("停止电脑上的当前任务？")
        .setMessage(title.getText())
        .setNegativeButton("取消", null)
        .setPositiveButton(
            "停止",
            (d, w) -> {
              if (gen != selectionGeneration || !boundPair.equals(pairScope())) return;
              try {
                AgentClient client = new AgentClient(this).freeze();
                work(
                    () -> {
                      client.call("/v1/stop", new JSONObject().put("conversationId", selected));
                      runOnUiThread(this::refresh);
                    });
              } catch (Exception e) {
                notice("请检查电脑连接");
              }
            })
        .show();
  }

  String controlHost() throws Exception {
    JSONObject cfg = local.config(), chat = state.optJSONObject("conversation");
    if (!localMode
        || chat == null
        || !chat.optString("roleId").isEmpty()
        || !chat.optBoolean("agentEnabled", true)
        || !cfg.optBoolean("tools", true)
        || cfg.optString("model").codePoints().allMatch(Character::isWhitespace))
      throw new Exception();
    return cfg.getString("model") + "（" + cfg.getString("base") + "）";
  }

  void control() {
    if (sending) {
      if (PhoneControl.active()) stopCurrent();
      else notice("请先完成当前回复");
      return;
    }
    if (switching || conversationId.isEmpty()) {
      notice("正在打开对话");
      return;
    }
    if (input.getText().toString().trim().isEmpty()) {
      EditText value = new EditText(this);
      value.setHint("例如，打开计算器，帮我算 36 × 12");
      value.setMinLines(2);
      new AlertDialog.Builder(this)
          .setTitle("希望手机完成什么？")
          .setView(value)
          .setMessage("下一步由你选定一个应用。可以先输入任务，再点「操作手机」。")
          .setNegativeButton("取消", null)
          .setPositiveButton(
              "继续",
              (d, w) -> {
                if (value.getText().toString().codePoints().allMatch(Character::isWhitespace))
                  return;
                input.setText(value.getText().toString());
                input.setSelection(input.length());
                control();
              })
          .show();
      return;
    }
    try {
      PhoneControl.choose(this, controlHost());
    } catch (Exception e) {
      agentOptions();
    }
  }

  void agentOptions() {
    if (sending) {
      showTask();
      return;
    }
    JSONObject chat = state.optJSONObject("conversation");
    if (chat == null) return;
    if (!chat.optString("roleId").isEmpty()) {
      notice("角色聊天不启用手机工具，请新建普通对话");
      return;
    }
    try {
      JSONObject cfg = local.config();
      if (cfg.optString("base").isEmpty() || !cfg.optBoolean("tools", true)) {
        new AlertDialog.Builder(this)
            .setTitle("配置手机助手")
            .setMessage("需要支持工具调用的模型。请在模型设置里启用手机工具，保存后返回。草稿会为你保留。")
            .setPositiveButton("模型设置", (d, w) -> localSettings())
            .setNegativeButton("取消", null)
            .show();
        return;
      }
    } catch (Exception e) {
      localSettings();
      return;
    }
    boolean on = chat.optBoolean("agentEnabled", true);
    new AlertDialog.Builder(this)
        .setTitle("当前对话 · " + (on ? "手机助手" : "仅聊天"))
        .setMessage("手机助手可以制定计划、整理笔记和待办，调用设备工具前会请你确认。屏幕操作需要另点「操作手机」并选定应用。")
        .setPositiveButton(on ? "切换为仅聊天" : "启用手机助手", (d, w) -> updateOption("agentEnabled", !on))
        .setNegativeButton("关闭", null)
        .setNeutralButton("任务记录", (d, w) -> showTask())
        .show();
  }

  static String actionText(String text) {
    return text.replace("手机操作 · ", "")
        .replace("screen.read", "读取界面")
        .replace("screen.click", "点击控件")
        .replace("screen.tap", "点按控件")
        .replace("screen.swipe", "滑动列表")
        .replace("screen.scroll", "滚动列表")
        .replace("screen.input", "填写内容")
        .replace("screen.back", "返回上一级")
        .replace("screen.home", "回到主屏")
        .replace("app.open", "打开应用")
        .replace("todo.list", "查看待办")
        .replace("todo.create", "添加待办")
        .replace("todo.complete", "完成待办")
        .replace("notes.list", "查看笔记")
        .replace("notes.create", "新建笔记");
  }

  void showTask() {
    if (!localMode) {
      try {
        new RemoteProgress(this, new AgentClient(this).freeze()).open();
      } catch (Exception e) {
        notice("请检查电脑连接");
      }
      return;
    }
    JSONObject t = PhoneTaskLog.get(this, conversationId);
    JSONArray steps = t.optJSONArray("steps"), records = t.optJSONArray("receipts");
    StringBuilder s = new StringBuilder();
    if (sending) s.append(phase).append("\n\n");
    if (steps != null)
      for (int i = 0; i < steps.length(); i++) {
        JSONObject step = steps.optJSONObject(i);
        s.append(step.optBoolean("done") ? "✓  " : "○  ")
            .append(step.optString("title"))
            .append("\n");
        if (step.has("evidence")) s.append("    ").append(step.optString("evidence")).append("\n");
      }
    if (records != null)
      for (int i = 0; i < records.length(); i++) {
        JSONObject r = records.optJSONObject(i);
        s.append("\n")
            .append(actionText(r.optString("action")))
            .append(" · ")
            .append(r.optString("status"));
      }
    AlertDialog.Builder b =
        new AlertDialog.Builder(this)
            .setTitle("本机最近一次任务")
            .setMessage(s.length() == 0 ? "还没有操作记录" : s.toString())
            .setNegativeButton("关闭", null);
    if (sending) b.setPositiveButton("停止任务", (d, w) -> stopCurrent());
    b.show();
  }

  boolean localMode;
  volatile int selectionGeneration;
  AgentClient refreshClient;
  Future<?> refreshJob;
  boolean switching;
  boolean creatingChat;
  String selectionKey = "";
  long lastSelectionAt;
  LocalChat local;
  final Handler handler = new Handler(Looper.getMainLooper());
  final AtomicBoolean loading = new AtomicBoolean();
  LinearLayout root, messages, composer;
  ScrollView scroll;
  EditText input;
  TextView title, model, status, attachment, outboxNotice, reasoningChip, searchChip;
  TextToSpeech speech;
  JSONObject state = new JSONObject(), index = new JSONObject();
  String conversationId = "", renderKey = "";
  boolean visible;
  volatile boolean sending;
  int bg, fg, muted, surface, accent;

  interface Work {
    void run() throws Exception;
  }

  int dp(float n) {
    return ChatUi.dp(this, n);
  }

  void work(Work job) {
    network.execute(
        () -> {
          try {
            job.run();
          } catch (Exception e) {
            runOnUiThread(
                () -> {
                  if (!isDestroyed()) {
                    status.setVisibility(View.VISIBLE);
                    status.setText(e.getMessage());
                  }
                });
          }
        });
  }

  TextView label(String value, int size, int color) {
    return ChatUi.label(this, value, size, color);
  }

  LinearLayout vertical() {
    LinearLayout v = new LinearLayout(this);
    v.setOrientation(LinearLayout.VERTICAL);
    return v;
  }

  ChatUi.Icon icon(String type, String description, Runnable action) {
    return new ChatUi.Icon(this, type, description, fg, action);
  }

  @Override
  public void onCreate(Bundle saved) {
    if ((getResources().getConfiguration().uiMode
            & android.content.res.Configuration.UI_MODE_NIGHT_MASK)
        == android.content.res.Configuration.UI_MODE_NIGHT_YES)
      setTheme(android.R.style.Theme_Material_NoActionBar);
    super.onCreate(saved);
    local = new LocalChat(this);
    local.toolExecutor = this::confirmLocalAction;
    boundPair = pairScope();
    localMode = getSharedPreferences("chat-ui", 0).getBoolean("localMode", !paired());
    getSharedPreferences("chat-ui", 0).edit().putBoolean("localMode", localMode).apply();
    local.observer =
        (id, detail, text) ->
            runOnUiThread(
                () -> {
                  if (!isDestroyed() && sending && localMode && conversationId.equals(id)) {
                    phase = detail;
                    preview = text;
                    if (visible) render();
                  }
                });
    getWindow().setDecorFitsSystemWindows(false);
    boolean dark =
        (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK)
            == Configuration.UI_MODE_NIGHT_YES;
    bg = dark ? 0xff131314 : 0xfff9f9fc;
    fg = dark ? 0xffe9eaf0 : 0xff202124;
    muted = dark ? 0xffb1b6c3 : 0xff596373;
    surface = dark ? 0xff26272a : 0xffe9edf5;
    accent = dark ? 0xffa8c7fa : 0xff3569b6;
    getWindow().setStatusBarColor(bg);
    getWindow().setNavigationBarColor(bg);
    if (!dark)
      getWindow()
          .getDecorView()
          .setSystemUiVisibility(
              View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR);
    root = vertical();
    root.setBackgroundColor(bg);
    setContentView(root);
    LinearLayout header = new LinearLayout(this);
    header.setGravity(Gravity.CENTER_VERTICAL);
    header.setPadding(dp(8), dp(6), dp(8), dp(6));
    header.addView(icon("menu", "打开会话侧栏", this::drawer));
    LinearLayout heading = vertical();
    title = label("Amadeus", 18, fg);
    title.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
    title.setSingleLine(true);
    title.setEllipsize(TextUtils.TruncateAt.END);
    model = label("连接你的个人助手  ▾", 12, muted);
    model.setSingleLine(true);
    model.setEllipsize(TextUtils.TruncateAt.END);
    heading.setGravity(Gravity.CENTER_VERTICAL);
    heading.addView(title);
    heading.addView(model);
    heading.setPadding(dp(8), 0, 0, 0);
    heading.setOnClickListener(v -> models());
    heading.setMinimumHeight(dp(48));
    header.addView(heading, new LinearLayout.LayoutParams(0, -2, 1));
    header.addView(icon("plus", "新对话", this::newChat));
    header.addView(icon("dots", "会话菜单", this::chatMenu));
    title.setOnLongClickListener(
        v -> {
          modeDialog();
          return true;
        });
    root.addView(header);
    status = label("", 12, muted);
    status.setPadding(dp(24), 0, dp(24), dp(6));
    status.setVisibility(View.GONE);
    root.addView(status);
    scroll = new ScrollView(this);
    scroll.setFillViewport(true);
    scroll.setClipToPadding(false);
    messages = vertical();
    int screenDp = getResources().getConfiguration().screenWidthDp;
    int inset = dp(Math.max(screenDp < 380 ? 14 : 18, (screenDp - 680) / 2));
    messages.setPadding(inset, dp(10), inset, dp(16));
    scroll.addView(messages);
    FrameLayout timeline = new FrameLayout(this);
    timeline.addView(scroll);
    downButton = icon("down", "回到最新消息", this::latest);
    downButton.setBackground(ChatUi.rounded(surface, 24, this));
    downButton.setElevation(dp(3));
    downButton.setVisibility(View.GONE);
    FrameLayout.LayoutParams dl =
        new FrameLayout.LayoutParams(dp(48), dp(48), Gravity.BOTTOM | Gravity.END);
    dl.setMargins(0, 0, dp(12), dp(4));
    timeline.addView(downButton, dl);
    scroll.setOnScrollChangeListener(
        (v, x, y, oldX, oldY) ->
            downButton.setVisibility(
                messages.getHeight() - scroll.getHeight() - y > dp(130)
                    ? View.VISIBLE
                    : View.GONE));
    root.addView(timeline, new LinearLayout.LayoutParams(-1, 0, 1));
    LinearLayout bottom = vertical();
    bottom.setPadding(dp(12), dp(6), dp(12), dp(10));
    outboxNotice = label("上一条消息结果待确认 · 点击核对", 14, accent);
    outboxNotice.setPadding(dp(14), dp(12), dp(14), dp(12));
    outboxNotice.setVisibility(View.GONE);
    outboxNotice.setOnClickListener(v -> reviewPending());
    taskChip = ChatUi.action(this, "", accent);
    taskChip.setVisibility(View.GONE);
    taskChip.setOnClickListener(v -> showTask());
    bottom.addView(taskChip);
    bottom.addView(outboxNotice);
    attachment = label("", 12, accent);
    attachment.setPadding(dp(14), dp(4), dp(14), dp(4));
    attachment.setVisibility(View.GONE);
    bottom.addView(attachment);
    composer = vertical();
    composer.setPadding(dp(8), dp(4), dp(8), dp(6));
    composer.setBackground(ChatUi.rounded(surface, 28, this));
    input = new EditText(this);
    input.setHint("问问 Amadeus");
    input.setTextColor(fg);
    input.setHintTextColor(muted);
    input.setTextSize(16);
    input.setBackgroundColor(android.graphics.Color.TRANSPARENT);
    input.setPadding(dp(12), dp(12), dp(12), dp(8));
    input.setMinLines(1);
    input.setMaxLines(6);
    input.setInputType(
        android.text.InputType.TYPE_CLASS_TEXT
            | android.text.InputType.TYPE_TEXT_FLAG_MULTI_LINE
            | android.text.InputType.TYPE_TEXT_FLAG_CAP_SENTENCES);
    composer.addView(input);
    LinearLayout actions = new LinearLayout(this);
    actions.setGravity(Gravity.CENTER_VERTICAL);
    actions.addView(icon("plus", "添加照片或文件", this::attachments));
    actions.addView(icon("tools", "工具与能力", this::tools));
    View spacer = new View(this);
    actions.addView(spacer, new LinearLayout.LayoutParams(0, 1, 1));
    actions.addView(icon("mic", "语音输入", this::dictate));
    ChatUi.Icon send =
        new ChatUi.Icon(this, "send", "发送消息", dark ? 0xff202124 : 0xffffffff, this::send);
    send.setBackground(ChatUi.rounded(accent, 24, this));
    sendButton = send;
    stopButton =
        new ChatUi.Icon(this, "stop", "停止当前任务", dark ? 0xff202124 : 0xffffffff, this::stopCurrent);
    stopButton.setBackground(ChatUi.rounded(accent, 24, this));
    actions.addView(stopButton);
    actions.addView(send);
    composer.addView(actions);
    LinearLayout choices = new LinearLayout(this);
    reasoningChip = label("思考 · 自动 ▾", 13, muted);
    searchChip = label("联网搜索 · 开", 13, muted);
    modeChip = label("", 13, accent);
    controlChip = label("操作手机", 13, accent);
    modeChip.setOnClickListener(v -> modeDialog());
    controlChip.setOnClickListener(v -> control());
    for (TextView chip : new TextView[] {modeChip, controlChip, searchChip, reasoningChip}) {
      chip.setGravity(Gravity.CENTER);
      chip.setMinHeight(dp(44));
      chip.setPadding(dp(8), dp(8), dp(8), dp(8));
      choices.addView(chip);
    }
    reasoningChip.setOnClickListener(v -> reasoningOptions());
    searchChip.setOnClickListener(
        v -> {
          if (localMode) {
            agentOptions();
            return;
          }
          JSONObject chat = state.optJSONObject("conversation");
          if (chat == null) return;
          boolean enabled = chat.optBoolean("webSearch", true);
          new AlertDialog.Builder(this)
              .setTitle("联网搜索")
              .setMessage("允许助手按需搜索网页。关闭不会断开模型服务或电脑连接。")
              .setNegativeButton("取消", null)
              .setPositiveButton(
                  enabled ? "关闭搜索" : "开启搜索", (d, w) -> updateOption("webSearch", !enabled))
              .show();
        });
    HorizontalScrollView chips = new HorizontalScrollView(this);
    chips.setHorizontalScrollBarEnabled(false);
    chips.addView(choices);
    composer.addView(chips);
    root.setOnApplyWindowInsetsListener(
        (view, insets) -> {
          android.graphics.Insets system =
              insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.ime());
          view.setPadding(system.left, system.top, system.right, system.bottom);
          int available =
              getWindowManager().getCurrentWindowMetrics().getBounds().height()
                  - system.top
                  - system.bottom;
          boolean compact = insets.isVisible(WindowInsets.Type.ime()) && available < dp(500);
          chips.setVisibility(compact ? View.GONE : View.VISIBLE);
          input.setMaxLines(compact ? 3 : 6);
          return insets;
        });
    busy();
    bottom.addView(composer);
    root.addView(bottom);
    conversationId = getSharedPreferences("chat-ui", 0).getString(selectionPref(), "");
    input.addTextChangedListener(
        new TextWatcher() {
          public void beforeTextChanged(CharSequence s, int a, int c, int f) {}

          public void onTextChanged(CharSequence s, int a, int b, int c) {
            getSharedPreferences("chat-drafts", 0)
                .edit()
                .putString(draftKey(), s.toString())
                .apply();
          }

          public void afterTextChanged(Editable e) {}
        });
    restoreDraft();
    speech =
        new TextToSpeech(
            this,
            code -> {
              if (code == TextToSpeech.SUCCESS) speech.setLanguage(Locale.getDefault());
            });
    welcome();
    forwardCommand(getIntent());
  }

  Object confirmLocalAction(JSONObject command) throws Exception {
    String cap = command.optString("capability");
    if (cap.equals("app.open") || cap.startsWith("screen.")) return PhoneControl.run(this, command);
    if (PhoneControl.active() || stopRequested) return "Denied: control task only";
    CompletableFuture<Object> result = new CompletableFuture<>();
    runOnUiThread(
        () -> {
          if (isDestroyed() || !visible || local.cancelled || result.isDone()) {
            result.complete("Not executed: open Amadeus to confirm");
            return;
          }
          phase = "等待你确认 · " + cap;
          actionDialog =
              new AlertDialog.Builder(this)
                  .setTitle("允许手机执行？")
                  .setMessage(
                      command.optString("capability")
                          + "\n"
                          + command.optJSONObject("args")
                          + "\n由本机执行，结果将返回当前模型服务。")
                  .setNegativeButton("取消", (d, w) -> result.complete("User declined; not executed"))
                  .setOnCancelListener(d -> result.complete("User declined; not executed"))
                  .setPositiveButton(
                      "允许一次",
                      (d, w) -> {
                        if (result.isDone()
                            || local.cancelled
                            || !visible
                            || System.currentTimeMillis() >= command.optLong("expiresAt")) {
                          result.complete("Expired; not executed");
                          return;
                        }
                        network.execute(
                            () -> {
                              try {
                                if (local.cancelled || result.isDone()) {
                                  result.complete("Cancelled; not executed");
                                  return;
                                }
                                String receipt = command.optString("id");
                                getSharedPreferences("local-action-receipts", 0)
                                    .edit()
                                    .putString(receipt, "started; never automatically replay")
                                    .commit();
                                Object value =
                                    command.optString("capability").equals("mcp.request")
                                        ? local.mcp.action(command.getJSONObject("args"))
                                        : PhoneActions.runLocal(this, command);
                                getSharedPreferences("local-action-receipts", 0)
                                    .edit()
                                    .putString(receipt, "returned")
                                    .apply();
                                result.complete(value);
                              } catch (Exception e) {
                                result.complete(
                                    "Not completed or outcome unknown: " + e.getMessage());
                              }
                            });
                      })
                  .show();
        });
    try {
      return result.get(120, TimeUnit.SECONDS);
    } catch (Exception e) {
      result.complete("Expired; not executed");
      runOnUiThread(
          () -> {
            if (actionDialog != null) actionDialog.dismiss();
          });
      throw e;
    }
  }

  void modeDialog() {
    if (sending) {
      Toast.makeText(this, "请等待当前回复完成，或先停止回复", Toast.LENGTH_SHORT).show();
      return;
    }
    new AlertDialog.Builder(this)
        .setTitle("聊天模式")
        .setSingleChoiceItems(
            new String[] {"连接电脑 · 项目与远程工具", "手机独立 · 直连模型 API"},
            localMode ? 1 : 0,
            (dialog, which) -> {
              dialog.dismiss();
              changeMode(which == 1);
            })
        .setNegativeButton("取消", null)
        .show();
  }

  void localSettings() {
    if (sending) {
      Toast.makeText(this, "请先停止当前回复", Toast.LENGTH_SHORT).show();
      return;
    }
    startActivity(new Intent(this, ModelSetupActivity.class));
  }

  void sendLocal() {
    String text = input.getText().toString().trim(), selected = conversationId;
    if (text.isEmpty() || selected.isEmpty() || sending) {
      PhoneControl.finish(this);
      return;
    }
    try {
      if (local.config().optString("base").codePoints().allMatch(Character::isWhitespace)) {
        PhoneControl.finish(this);
        localSettings();
        return;
      }
    } catch (Exception e) {
      PhoneControl.finish(this);
      notice("请核对手机模型设置");
      return;
    }
    local.savedConversationId = "";
    local.cancelled = false;
    revealLatest = true;
    sending = true;
    stopRequested = false;
    lastError = "";
    preview = "";
    phase = "正在连接模型…";
    busy();
    input.setEnabled(false);
    status.setVisibility(View.VISIBLE);
    status.setText(phase);
    generationNetwork.execute(
        () -> {
          try {
            if (!stopRequested) local.send(selected, text);
          } catch (Exception e) {
            String message = e.getMessage();
            runOnUiThread(() -> lastError = message == null ? "本轮已中断" : message);
          } finally {
            runOnUiThread(
                () -> {
                  PhoneControl.completed(this);
                  sending = false;
                  if (isDestroyed()) return;
                  if (!visible) revealLatest = true;
                  if (localMode
                      && conversationId.equals(selected)
                      && selected.equals(local.savedConversationId)
                      && input.getText().toString().trim().equals(text)) input.setText("");
                  input.setEnabled(true);
                  phase = "";
                  preview = "";
                  responding = false;
                  busy();
                  refresh();
                });
          }
        });
  }

  void pairing() {
    startActivity(new Intent(this, SettingsActivity.class).putExtra("page", "设备与连接"));
  }

  void settings() {
    startActivity(
        new Intent(this, SettingsActivity.class).putExtra("conversationId", conversationId));
  }

  void forwardCommand(Intent intent) {
    String roleId = intent.getStringExtra("localRoleId");
    if (roleId != null && !sending) {
      intent.removeExtra("localRoleId");
      localMode = true;
      getSharedPreferences("chat-ui", 0).edit().putBoolean("localMode", true).apply();
      work(
          () -> {
            JSONObject chat = local.create();
            chat.put("roleId", roleId);
            JSONObject role = local.data.role(roleId);
            chat.put("roleSnapshot", role);
            chat.put("title", role.optString("name", "角色聊天"));
            String first = role.optString("first_mes");
            if (!first.isEmpty())
              chat.getJSONArray("events")
                  .put(
                      new JSONObject()
                          .put("id", UUID.randomUUID().toString())
                          .put("type", "assistant.message")
                          .put("data", new JSONObject().put("text", first)));
            local.save(chat);
            runOnUiThread(
                () -> {
                  select(chat.optString("id"));
                  loadIndex(null);
                });
          });
    }
    String draft = intent.getStringExtra("localDraft");
    if (draft != null && !sending) {
      intent.removeExtra("localDraft");
      localMode = true;
      getSharedPreferences("chat-ui", 0).edit().putBoolean("localMode", true).apply();
      String project = intent.getStringExtra("localProject");
      work(
          () -> {
            JSONObject chat = local.create(project == null || project.isEmpty() ? null : project);
            runOnUiThread(
                () -> {
                  select(chat.optString("id"));
                  input.setText(draft);
                });
          });
    }
    String key = intent.getStringExtra("commandId");
    if (key != null) {
      intent.removeExtra("commandId");
      startActivity(new Intent(this, SettingsActivity.class).putExtra("commandId", key));
    }
  }

  @Override
  protected void onNewIntent(Intent intent) {
    super.onNewIntent(intent);
    forwardCommand(intent);
  }

  void welcome() {
    messages.removeAllViews();
    messageViews.clear();
    messageContents.clear();
    boolean ready = false;
    try {
      ready = !local.config().optString("base").codePoints().allMatch(Character::isWhitespace);
    } catch (Exception ignored) {
    }
    LinearLayout hero = vertical();
    hero.setPadding(dp(2), dp(26), dp(2), dp(20));
    ImageView mark = new ImageView(this);
    mark.setImageResource(R.drawable.app_icon);
    hero.addView(mark, new LinearLayout.LayoutParams(dp(48), dp(48)));
    TextView hello = label(localMode ? "今天想做点什么？" : "继续电脑上的工作", 26, fg);
    hello.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
    hello.setPadding(0, dp(18), 0, dp(9));
    hero.addView(hello);
    TextView description =
        label(
            localMode
                ? (ready ? "用手机对话，或指定一个应用完成任务。" : "连接模型 API 后，即可独立对话和使用手机工具。")
                : (paired() ? "接收任务进度、处理审批，或发送照片和文件。" : "配对后可查看对话、发送附件和处理审批。"),
            15,
            muted);
    description.setLineSpacing(dp(4), 1);
    hero.addView(description);
    messages.addView(hero);
    if (localMode) {
      if (!ready) welcomeRow("配置直连模型", "选择服务商并填写 API 密钥", this::localSettings);
      welcomeRow("操作手机", "选择应用，逐步确认点击和输入", this::control);
      if (ready) welcomeRow("整理待办", "查看我的待办，按优先级安排今天", () -> suggest("请查看本机待办，帮我规划今天的时间。"));
      else welcomeRow("连接电脑", "使用电脑上的项目与助手", () -> changeMode(false));
    } else {
      if (!paired()) welcomeRow("配对电脑", "输入电脑端提供的配对信息", this::pairing);
      else welcomeRow("继续上次任务", "查看已有计划与未完成事项", () -> suggest("请先核对当前任务的进度和未完成事项，再建议下一步。"));
      welcomeRow("手机直连", "无需电脑在线", () -> changeMode(true));
    }
  }

  void welcomeRow(String label, String hint, Runnable action) {
    LinearLayout row = new LinearLayout(this);
    row.setGravity(Gravity.CENTER_VERTICAL);
    row.setPadding(dp(16), dp(12), dp(16), dp(12));
    LinearLayout text = vertical();
    text.addView(label(label, 16, fg));
    TextView h = label(hint, 13, muted);
    h.setPadding(0, dp(4), 0, 0);
    text.addView(h);
    row.addView(text, new LinearLayout.LayoutParams(0, -2, 1));
    row.addView(label("›", 23, accent));
    row.setBackground(ChatUi.rounded(surface, 18, this));
    row.setOnClickListener(v -> action.run());
    LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, -2);
    lp.setMargins(0, dp(9), 0, 0);
    messages.addView(row, lp);
  }

  void suggest(String text) {
    if (input.length() == 0) input.setText(text);
    input.setSelection(input.length());
    input.requestFocus();
  }

  void changeMode(boolean direct) {
    if (sending) {
      notice("请先停止当前回复");
      return;
    }
    localMode = direct;
    boundPair = pairScope();
    index = new JSONObject();
    SharedPreferences p = getSharedPreferences("chat-ui", 0);
    p.edit().putBoolean("localMode", direct).apply();
    select(p.getString(selectionPref(), ""));
    if (!direct && !paired()) pairing();
    else loadIndex(null);
  }

  String path(String base) {
    return conversationId.isEmpty() ? base : base + "?conversationId=" + conversationId;
  }

  void refresh() {
    if (isDestroyed() || (!localMode && !boundPair.equals(pairScope()))) return;
    final int requestGeneration = selectionGeneration;
    if (localMode) {
      if (!loading.compareAndSet(false, true)) return;
      String selected = conversationId;
      refreshNetwork.execute(
          () -> {
            try {
              JSONObject next = selected.isEmpty() ? local.create() : local.read(selected);
              JSONObject snapshot = local.state(next.getString("id"));
              runOnUiThread(
                  () -> {
                    if (isDestroyed()
                        || !localMode
                        || requestGeneration != selectionGeneration
                        || !conversationId.equals(selected)) return;
                    if (selected.isEmpty()) {
                      String typed = input.getText().toString();
                      conversationId = next.optString("id");
                      if (!typed.isEmpty()) {
                        getSharedPreferences("chat-drafts", 0)
                            .edit()
                            .remove("local:")
                            .putString(draftKey(), typed)
                            .apply();
                      }
                    }
                    getSharedPreferences("chat-ui", 0)
                        .edit()
                        .putString("localId", conversationId)
                        .apply();
                    switching = false;
                    state = snapshot;
                    failures = 0;
                    render();
                  });
            } catch (Exception e) {
              runOnUiThread(
                  () -> {
                    status.setVisibility(View.VISIBLE);
                    if (requestGeneration != selectionGeneration || !localMode) return;
                    status.setText("无法读取本机聊天 · 轻点重试");
                    status.setOnClickListener(v -> refresh());
                  });
            } finally {
              runOnUiThread(
                  () -> {
                    if (requestGeneration == selectionGeneration) loading.set(false);
                  });
            }
          });
      return;
    }
    if (!getSharedPreferences("pair", 0).contains("token") || !loading.compareAndSet(false, true))
      return;
    String selected = conversationId;
    final JSONObject cached = state;
    final boolean same =
        cached.optBoolean("compact")
            && cached.optJSONObject("conversation") != null
            && selected.equals(cached.optJSONObject("conversation").optString("id"))
            && cached.has("events");
    final String stateUrl =
        "/v1/state?compact=1"
            + (selected.isEmpty() ? "" : "&conversationId=" + android.net.Uri.encode(selected))
            + (same ? "&known=" + cached.optLong("cursor") : "");
    int generation = selectionGeneration;
    final AgentClient reader;
    try {
      reader = new AgentClient(this).freeze();
      refreshClient = reader;
    } catch (Exception e) {
      loading.set(false);
      status.setText("连接信息不可用，请重新配对");
      return;
    }
    refreshJob =
        refreshNetwork.submit(
            () -> {
              if (generation != selectionGeneration) return;
              try {
                JSONObject next = reader.call(stateUrl, null);
                if (same && next.optBoolean("unchanged"))
                  next.put("events", cached.getJSONArray("events"));
                runOnUiThread(
                    () -> {
                      if (isDestroyed()
                          || generation != selectionGeneration
                          || localMode
                          || !reader.matchesCurrent()
                          || !visible
                          || !conversationId.equals(selected)) return;
                      switching = false;
                      failures = 0;
                      state = next;
                      JSONObject chat = next.optJSONObject("conversation");
                      if (chat != null) {
                        String resolved = chat.optString("id");
                        if (!conversationId.equals(resolved)) {
                          conversationId = resolved;
                          restoreDraft();
                          updateAttachments();
                        }

                        getSharedPreferences("chat-ui", 0)
                            .edit()
                            .putString(selectionPref(), conversationId)
                            .apply();
                      }
                      render();
                    });
              } catch (Exception e) {
                runOnUiThread(
                    () -> {
                      if (!isDestroyed() && visible && generation == selectionGeneration) {
                        status.setVisibility(View.VISIBLE);
                        failures = Math.min(5, failures + 1);
                        status.setText("连接中断 · 将自动重试，轻点立即重连");
                        status.setOnClickListener(v -> refresh());
                      }
                    });
              } finally {
                runOnUiThread(
                    () -> {
                      if (requestGeneration == selectionGeneration) loading.set(false);
                    });
              }
            });
  }

  void loadIndex(Runnable done) {
    boolean selectedMode = localMode;
    int requested = selectionGeneration;
    final AgentClient indexClient;
    try {
      indexClient = selectedMode ? null : new AgentClient(this).freeze();
    } catch (Exception e) {
      status.setText("请先连接电脑");
      return;
    }
    work(
        () -> {
          JSONObject value =
              selectedMode ? local.index() : indexClient.call("/v1/conversations", null);
          runOnUiThread(
              () -> {
                if (isDestroyed()
                    || selectedMode != localMode
                    || requested != selectionGeneration
                    || (!selectedMode && !indexClient.matchesCurrent())) return;
                index = value;
                if (visible) render();
                if (done != null) done.run();
              });
        });
  }

  void render() {
    JSONArray events = state.optJSONArray("events"),
        streams = state.optJSONArray("streams"),
        runs = state.optJSONArray("runs"),
        approvals = state.optJSONArray("inputs");
    boolean running = false;
    if (runs != null && runs.length() > 0) {
      String phase = runs.optJSONObject(runs.length() - 1).optString("status");
      running = !Arrays.asList("completed", "failed", "interrupted", "cancelled").contains(phase);
    }
    responding = running;
    busy();
    if (localMode && sending && !preview.codePoints().allMatch(Character::isWhitespace)) {
      try {
        streams =
            new JSONArray().put(new JSONObject().put("messageId", "local").put("text", preview));
      } catch (JSONException ignored) {
      }
    }
    boolean pending = approvals != null && approvals.length() > 0;
    String detail = "";
    if (localMode) {
      if (runs != null && runs.length() > 0)
        detail = runs.optJSONObject(runs.length() - 1).optString("detail");
      if (sending) detail = actionText(phase);
      else if (!lastError.codePoints().allMatch(Character::isWhitespace)) detail = lastError;
      String summary = PhoneTaskLog.summary(PhoneTaskLog.get(this, conversationId));
      taskChip.setText(summary + "  ·  查看记录 ›");
      taskChip.setVisibility(summary.isEmpty() ? View.GONE : View.VISIBLE);
    } else {
      taskChip.setText("电脑任务进度与历史 ›");
      taskChip.setVisibility(state.optBoolean("compact") ? View.VISIBLE : View.GONE);
    }
    status.setVisibility(pending || running || !detail.isEmpty() ? View.VISIBLE : View.GONE);
    status.setTextColor(pending ? accent : muted);
    status.setText(
        pending
            ? "待处理 " + approvals.length() + " 项   ·   轻点查看 ›"
            : !detail.isEmpty() ? detail : "电脑正在处理任务…");
    status.setOnClickListener(
        v -> {
          if (pending) approvals();
          else if (localMode) showTask();
        });
    JSONArray profiles = index.optJSONArray("models");
    JSONObject chat = state.optJSONObject("conversation");
    if (chat != null) {
      String name = chat.optString("title", "");
      title.setText(
          name.codePoints().allMatch(Character::isWhitespace) || "New chat".equals(name)
              ? "新对话"
              : name);
      reasoningChip.setText("思考 · " + reasoningName(chat.optString("reasoning", "auto")) + " ▾");
      boolean toolsEnabled = true;
      if (localMode)
        try {
          toolsEnabled = local.config().optBoolean("tools", true);
        } catch (Exception ignored) {
          toolsEnabled = false;
        }
      searchChip.setText(
          localMode
              ? (!chat.optString("roleId").codePoints().allMatch(Character::isWhitespace)
                  ? "角色聊天"
                  : toolsEnabled && chat.optBoolean("agentEnabled", true) ? "手机助手 ▾" : "仅聊天 ▾")
              : "联网搜索 · " + (chat.optBoolean("webSearch", true) ? "开" : "关"));
    }
    if (profiles != null && chat != null)
      for (int i = 0; i < profiles.length(); i++) {
        JSONObject p = profiles.optJSONObject(i);
        if (p.optString("id").equals(chat.optString("profileId")))
          model.setText(p.optString("name", "选择模型") + "  ▾");
      }
    String fingerprint = String.valueOf(events) + String.valueOf(streams);
    if (fingerprint.equals(renderKey)) return;
    renderKey = fingerprint;
    boolean nearBottom =
        revealLatest
            || messageViews.isEmpty()
            || scroll.getChildCount() == 0
            || scroll.getChildAt(0).getHeight() - scroll.getHeight() - scroll.getScrollY()
                < dp(120);
    LinkedHashSet<String> retained = new LinkedHashSet<>();
    if (messageViews.isEmpty()) messages.removeAllViews();
    int count = 0;
    if (events != null)
      for (int i = 0; i < events.length(); i++) {
        JSONObject event = events.optJSONObject(i), data = event.optJSONObject("data");
        String type = event.optString("type");
        if (data != null && data.optBoolean("phoneAction")) {
          int start = i;
          StringBuilder details = new StringBuilder();
          while (i < events.length()) {
            JSONObject item = events.optJSONObject(i).optJSONObject("data");
            if (item == null || !item.optBoolean("phoneAction")) break;
            if (details.length() > 0) details.append("\n");
            details.append(actionText(item.optString("text")));
            i++;
          }
          String key = "tools:" + event.optString("id", String.valueOf(start));
          String value = details.toString();
          retained.add(key);
          View row = messageViews.get(key);
          if (row == null || !value.equals(messageContents.get(key))) {
            if (row != null) messages.removeView(row);
            TextView summary = ChatUi.action(this, "手机操作  " + (i - start) + " 项   ›", muted);
            summary.setGravity(Gravity.START | Gravity.CENTER_VERTICAL);
            summary.setOnClickListener(
                v ->
                    new AlertDialog.Builder(this)
                        .setTitle("操作记录")
                        .setMessage(value)
                        .setPositiveButton("关闭", null)
                        .show());
            messageViews.put(key, summary);
            messageContents.put(key, value);
            messages.addView(summary, Math.min(count, messages.getChildCount()));
          }
          count++;
          i--;
          continue;
        }
        if (data != null
            && data.has("text")
            && (type.equals("user.message") || type.equals("assistant.message"))) {
          reconcileMessage(
              "event:" + event.optString("id", String.valueOf(i)),
              data.optString("text") + (data.optBoolean("incomplete") ? "\n\n（回复未完成）" : ""),
              type.equals("user.message"),
              false,
              !localMode && data.optBoolean("truncated") ? event.optLong("id") : 0,
              data.optBoolean("incomplete"),
              retained,
              count);
          count++;
        }
      }
    if (streams != null)
      for (int i = 0; i < streams.length(); i++) {
        String text = streams.optJSONObject(i).optString("text");
        if (!text.isEmpty()) {
          reconcileMessage(
              "stream:" + streams.optJSONObject(i).optString("messageId", String.valueOf(i)),
              text,
              false,
              true,
              0,
              false,
              retained,
              count);
          count++;
        }
      }
    for (String key : new ArrayList<>(messageViews.keySet())) {
      if (!retained.contains(key)) {
        messages.removeView(messageViews.remove(key));
        messageContents.remove(key);
      }
    }
    if (count == 0) welcome();
    else if (nearBottom) latest();
  }

  void reconcileMessage(
      String key,
      String text,
      boolean user,
      boolean partial,
      long remoteId,
      boolean incomplete,
      Set<String> retained,
      int position) {
    if (remoteId > 0) key += ":preview";
    retained.add(key);
    View row = messageViews.get(key);
    if (row == null || (!partial && !text.equals(messageContents.get(key)))) {
      if (row != null) messages.removeView(row);
      row = bubble(text, user, partial, remoteId, incomplete);
      messageViews.put(key, row);
      messageContents.put(key, text);
      messages.addView(row, Math.min(position, messages.getChildCount()));
    } else if (!text.equals(messageContents.get(key))) {
      ((TextView) row.findViewWithTag("message-body")).setText(text);
      messageContents.put(key, text);
    }
    if (messages.indexOfChild(row) != position) {
      messages.removeView(row);
      messages.addView(row, Math.min(position, messages.getChildCount()));
    }
  }

  private AlertDialog readingDialog;
  private AgentClient textClient;
  private Future<?> textRequest;

  private void closeReaderRequest() {
    if (textClient != null) textClient.cancelRead();
    if (textRequest != null) textRequest.cancel(true);
    if (readingDialog != null) readingDialog.dismiss();
    readingDialog = null;
    textClient = null;
    textRequest = null;
  }

  // A paired timeline contains bounded previews. Retrieve just this message on
  // request, with the original selection frozen for the entire transfer.
  private void openPairedText(long eventId, boolean incomplete) {
    if (eventId <= 0
        || localMode
        || switching
        || conversationId.isEmpty()
        || !boundPair.equals(pairScope())) {
      notice("会话已变化，请刷新后再读");
      return;
    }
    closeReaderRequest();
    final String selected = conversationId;
    final int generation = selectionGeneration;
    final AgentClient client;
    try {
      client = new AgentClient(this).freeze();
    } catch (Exception e) {
      notice("无法连接已配对电脑，请检查连接");
      return;
    }
    textClient = client;
    AlertDialog dialog =
        new AlertDialog.Builder(this)
            .setTitle("正在读取全文")
            .setMessage("正在从已配对的电脑载入这条消息…")
            .setNegativeButton("取消", (d, w) -> closeReaderRequest())
            .setOnCancelListener(d -> closeReaderRequest())
            .create();
    readingDialog = dialog;
    dialog.show();
    textRequest =
        refreshNetwork.submit(
            () -> {
              try {
                int[] pages = {0};
                String text =
                    RemoteText.read(
                        selected,
                        eventId,
                        path -> {
                          JSONObject response = client.call(path, null);
                          int page = ++pages[0];
                          runOnUiThread(
                              () -> {
                                if (dialog == readingDialog && dialog.isShowing())
                                  dialog.setMessage("已读取 " + page + " 段，正在整理正文…");
                              });
                          return response;
                        });
                runOnUiThread(
                    () -> {
                      if (client != textClient) return;
                      closeReaderRequest();
                      if (!visible
                          || isFinishing()
                          || isDestroyed()
                          || localMode
                          || generation != selectionGeneration
                          || !selected.equals(conversationId)
                          || !client.matchesCurrent()) return;
                      RichMessageActivity.open(
                          this, text + (incomplete ? "\n\n（回复未完成）" : ""), false);
                    });
              } catch (Exception e) {
                runOnUiThread(
                    () -> {
                      if (client != textClient) return;
                      closeReaderRequest();
                      if (!visible
                          || isFinishing()
                          || isDestroyed()
                          || generation != selectionGeneration) return;
                      notice("未能读取全文，请检查连接或在任务进度中分段阅读历史。");
                    });
              }
            });
  }

  View bubble(String text, boolean user, boolean partial, long remoteId, boolean incomplete) {
    LinearLayout wrap = vertical();
    wrap.setPadding(user ? dp(26) : 0, dp(9), 0, dp(user ? 12 : 7));
    TextView body = label("", 16, fg);
    body.setTag("message-body");
    body.setText(partial ? text : user ? ChatUi.markdown(text) : "");
    body.setLineSpacing(dp(3), 1.08f);
    body.setLinkTextColor(accent);
    body.setBreakStrategy(Layout.BREAK_STRATEGY_SIMPLE);
    body.setTextIsSelectable(true);
    body.setMovementMethod(LinkMovementMethod.getInstance());
    if (user) {
      body.setBackground(ChatUi.rounded(surface, 22, this));
      body.setPadding(dp(16), dp(12), dp(16), dp(12));
      wrap.setGravity(Gravity.END);
    } else {
      TextView author = label(partial ? "✦  正在回复" : "✦  Amadeus", 13, accent);
      author.setPadding(0, 0, 0, dp(10));
      wrap.addView(author);
    }
    wrap.addView(body, new LinearLayout.LayoutParams(user ? -2 : -1, -2));
    if (!user && !partial)
      ChatUi.renderMessage(wrap, body, text, fg, surface, muted, accent, remoteId > 0);
    if (remoteId > 0) {
      TextView read = ChatUi.action(this, "从电脑读取全文  ›", accent);
      read.setOnClickListener(v -> openPairedText(remoteId, incomplete));
      wrap.addView(read);
      return wrap;
    }
    if (!user && !partial) {
      LinearLayout options = new LinearLayout(this);
      TextView copy = ChatUi.action(this, "复制", muted),
          read = ChatUi.action(this, "完整排版", accent),
          more = ChatUi.action(this, "更多", muted);
      copy.setOnClickListener(v -> ChatUi.copy(this, text, "回复"));
      read.setOnClickListener(v -> RichMessageActivity.open(this, text, false));
      more.setOnClickListener(
          v ->
              new AlertDialog.Builder(this)
                  .setItems(
                      new String[] {speech != null && speech.isSpeaking() ? "停止朗读" : "朗读", "分享"},
                      (d, i) -> {
                        if (i == 0 && speech != null) {
                          if (speech.isSpeaking()) speech.stop();
                          else
                            speech.speak(
                                LocalReply.head(text, TextToSpeech.getMaxSpeechInputLength()),
                                TextToSpeech.QUEUE_FLUSH,
                                null,
                                "reply");
                        } else if (i == 1) {
                          if (text.length() > 90000) {
                            notice("内容较长，请复制后分段分享");
                            return;
                          }
                          startActivity(
                              Intent.createChooser(
                                  new Intent(Intent.ACTION_SEND)
                                      .setType("text/plain")
                                      .putExtra(Intent.EXTRA_TEXT, text),
                                  "分享回复"));
                        }
                      })
                  .show());
      options.setGravity(Gravity.CENTER_VERTICAL);
      read.setText("阅读全文");
      read.setContentDescription("以阅读模式查看完整回复");
      options.addView(read);
      options.addView(copy);
      options.addView(more);
      wrap.addView(options);
    }
    return wrap;
  }

  void select(String id) {
    if (sending) {
      notice("请先完成本轮或停止任务");
      return;
    }
    String key = (localMode ? "local:" : boundPair) + id;
    if (switching && key.equals(selectionKey) && loading.get()) {
      Toast.makeText(this, "正在打开，请稍候", Toast.LENGTH_SHORT).show();
      return;
    }
    long now = android.os.SystemClock.elapsedRealtime();
    if (key.equals(selectionKey) && now - lastSelectionAt < 500) {
      Toast.makeText(this, "正在切换，请稍候", Toast.LENGTH_SHORT).show();
      return;
    }
    lastSelectionAt = now;
    selectionKey = key;
    closeReaderRequest();
    selectionGeneration++;
    if (refreshJob != null) refreshJob.cancel(true);
    if (refreshClient != null) refreshClient.cancelRead();
    revealLatest = true;
    switching = localMode || paired();
    responding = false;
    busy();
    failures = 0;
    lastError = "";
    preview = "";
    phase = "";
    loading.set(false);
    conversationId = id;
    renderKey = "";
    state = new JSONObject();
    getSharedPreferences("chat-ui", 0).edit().putString(selectionPref(), id).apply();
    restoreDraft();
    title.setText("Amadeus");
    model.setText(localMode ? "手机直连 ▾" : "连接电脑 ▾");
    welcome();
    status.setVisibility(View.VISIBLE);
    status.setText(localMode ? "正在打开手机对话…" : paired() ? "正在从电脑加载对话…" : "未连接电脑");
    int requested = selectionGeneration;
    handler.postDelayed(
        () -> {
          if (switching && requested == selectionGeneration && !isDestroyed()) {
            status.setVisibility(View.VISIBLE);
            status.setText("对话仍在加载，轻点重试");
            status.setOnClickListener(v -> refresh());
          }
        },
        3500);
    updateAttachments();
    refresh();
  }

  void send() {
    if (!localMode && !paired()) {
      pairing();
      return;
    }
    if (switching) {
      Toast.makeText(this, "对话正在加载，完成后即可发送", Toast.LENGTH_SHORT).show();
      return;
    }
    if (sending) {
      Toast.makeText(this, "消息正在发送，请勿重复提交", Toast.LENGTH_SHORT).show();
      return;
    }
    if (localMode) {
      sendLocal();
      return;
    }
    if (!paired()) {
      pairing();
      return;
    }
    if (!boundPair.equals(pairScope())) {
      changeMode(false);
      return;
    }
    if (conversationId.isEmpty()) {
      notice("请先加载电脑会话，再发送消息。");
      refresh();
      return;
    }
    if (pendingKey() != null) {
      reviewPending();
      return;
    }
    try {
      String value = input.getText().toString().trim();
      JSONArray files =
          new JSONArray(getSharedPreferences("chat-attachments", 0).getString(draftKey(), "[]"));
      if (value.isEmpty() && files.length() == 0) return;
      if (value.isEmpty()) value = "请分析我上传的附件。";
      String invalid = PairedOutbox.validation(value, files.length());
      if (invalid != null) {
        input.setError(invalid);
        return;
      }
      JSONArray ids = new JSONArray();
      for (int i = 0; i < files.length(); i++) ids.put(files.getJSONObject(i).getString("id"));
      String raw =
          new JSONObject()
              .put("requestId", UUID.randomUUID().toString())
              .put("conversationId", conversationId)
              .put("text", value)
              .put("attachmentIds", ids)
              .toString();
      String slot = outboxKey();
      if (!getSharedPreferences("outbox", 0).edit().putString(slot, raw).commit())
        throw new Exception("无法保存待发送消息，请检查手机存储。");
      dispatchPending(slot, raw, false);
    } catch (Exception e) {
      notice(e.getMessage());
      updateOutbox();
    }
  }

  void notice(String message) {
    status.setVisibility(View.VISIBLE);
    status.setText(message);
    Toast.makeText(this, message, Toast.LENGTH_LONG).show();
  }

  String outboxKey() {
    SharedPreferences pair = getSharedPreferences("pair", 0);
    return PairedOutbox.key(pair.getString("url", ""), pair.getString("token", ""), conversationId);
  }

  String pendingKey() {
    if (localMode) return null;
    SharedPreferences prefs = getSharedPreferences("outbox", 0);
    String key = outboxKey();
    if (prefs.contains(key)) return key;
    // Older builds did not record the paired device. Never transmit that payload.
    String legacy = prefs.getString("pending", null);
    if (legacy == null) return null;
    try {
      String original = new JSONObject(legacy).optString("conversationId", "");
      if (!original.isEmpty() && !original.equals(conversationId)) return null;
    } catch (JSONException ignored) {
      // A malformed record can still be explicitly dismissed.
    }
    return "pending";
  }

  void updateOutbox() {
    outboxNotice.setVisibility(!sending && pendingKey() != null ? View.VISIBLE : View.GONE);
  }

  void reviewPending() {
    String slot = pendingKey();
    if (slot == null || sending) return;
    String raw = getSharedPreferences("outbox", 0).getString(slot, null);
    if (raw == null) return;
    String detail;
    boolean canCheck = !"pending".equals(slot);
    try {
      JSONObject payload = new JSONObject(raw);
      UUID.fromString(payload.getString("requestId"));
      detail = payload.getString("text") + "\n\n请求编号 " + payload.getString("requestId");
    } catch (Exception e) {
      detail = "原记录格式已损坏，请先检查电脑上的聊天记录。";
      canCheck = false;
    }
    AlertDialog.Builder dialog =
        new AlertDialog.Builder(this)
            .setTitle("确认消息是否已送达")
            .setMessage(detail + "\n\n核对前不会重发。移出待确认列表会保留当前草稿。")
            .setNegativeButton("稍后", null)
            .setNeutralButton("已核对，移出列表", (d, w) -> releasePending(slot, raw));
    if (canCheck) dialog.setPositiveButton("查询电脑回执", (d, w) -> dispatchPending(slot, raw, true));
    dialog.show();
  }

  void releasePending(String slot, String raw) {
    SharedPreferences prefs = getSharedPreferences("outbox", 0);
    if (raw.equals(prefs.getString(slot, null)) && !prefs.edit().remove(slot).commit())
      notice("无法保存处理结果，请检查手机存储。");
    updateOutbox();
  }

  void dispatchPending(String slot, String raw, boolean checking) {
    if (sending
        || localMode
        || !slot.equals(outboxKey())
        || !raw.equals(getSharedPreferences("outbox", 0).getString(slot, null))) return;
    try {
      JSONObject payload = new JSONObject(raw);
      String selected = payload.getString("conversationId");
      if (!selected.equals(conversationId)) return;
      String requestId = UUID.fromString(payload.getString("requestId")).toString();
      AgentClient client = new AgentClient(this).freeze();
      if (!slot.equals(PairedOutbox.key(client.frozenBase, client.frozenPair, selected))) return;
      sending = true;
      busy();
      updateOutbox();
      input.setEnabled(false);
      status.setVisibility(View.VISIBLE);
      status.setText(checking ? "正在查询回执…" : "正在发送…");
      work(
          () -> {
            JSONObject reply = null;
            Exception problem = null;
            try {
              reply =
                  checking
                      ? client.call("/v1/message/" + requestId, null)
                      : client.call("/v1/message", payload);
            } catch (Exception e) {
              problem = e;
            }
            final JSONObject result = reply;
            final Exception error = problem;
            runOnUiThread(
                () -> {
                  if (isDestroyed()) return;
                  sending = false;
                  busy();
                  input.setEnabled(true);
                  updateOutbox();
                  if (!localMode && !boundPair.equals(pairScope())) {
                    changeMode(false);
                    return;
                  }
                  if (!client.matchesCurrent()
                      || !raw.equals(getSharedPreferences("outbox", 0).getString(slot, null)))
                    return;
                  boolean current = !localMode && selected.equals(conversationId);
                  if (!checking
                      && error instanceof AgentClient.HttpFailure failure
                      && PairedOutbox.rejected(failure.status, failure.code)) {
                    releasePending(slot, raw);
                    if (current) notice("电脑未接收消息，草稿已保留。 " + failure.getMessage());
                    return;
                  }
                  String outcome = result == null ? "" : result.optString("status");
                  if ("accepted".equals(outcome)) {
                    try {
                      acknowledgePending(slot, raw, payload, selected, current);
                    } catch (Exception e) {
                      notice("电脑已接收，请核对草稿和附件。");
                    }
                  } else if (current
                      && checking
                      && PairedOutbox.mayRetry(slot, outboxKey(), outcome)) {
                    new AlertDialog.Builder(this)
                        .setTitle("电脑未查到此请求")
                        .setMessage("将使用原请求编号和原内容重试。新编辑的草稿不会被发送。")
                        .setPositiveButton("重试原消息", (d, w) -> dispatchPending(slot, raw, false))
                        .setNegativeButton("稍后", null)
                        .setNeutralButton("保留草稿，移出列表", (d, w) -> releasePending(slot, raw))
                        .show();
                  } else if (current) {
                    notice(error == null ? "电脑尚未确认结果，请在电脑上检查本次任务。" : "无法确认消息是否送达。请点击待确认消息查询回执。");
                  }
                });
          });
    } catch (Exception e) {
      sending = false;
      busy();
      input.setEnabled(true);
      notice("连接或待发送记录不可用，请核对配对信息。");
      updateOutbox();
    }
  }

  void acknowledgePending(
      String slot, String raw, JSONObject payload, String selected, boolean current)
      throws Exception {
    SharedPreferences filePrefs = getSharedPreferences("chat-attachments", 0);
    JSONArray remaining = new JSONArray(filePrefs.getString(slot, "[]"));
    JSONArray sent = payload.optJSONArray("attachmentIds");
    if (sent != null)
      for (int i = remaining.length() - 1; i >= 0; i--)
        for (int j = 0; j < sent.length(); j++)
          if (remaining.getJSONObject(i).getString("id").equals(sent.getString(j))) {
            remaining.remove(i);
            break;
          }
    if (!filePrefs.edit().putString(slot, remaining.toString()).commit())
      throw new Exception("无法保存附件状态");
    SharedPreferences drafts = getSharedPreferences("chat-drafts", 0);
    if (PairedOutbox.sameDraft(drafts.getString(slot, ""), payload.getString("text"))) {
      drafts.edit().remove(slot).apply();
      if (current) input.setText("");
    }
    releasePending(slot, raw);
    if (current) {
      updateAttachments();
      status.setText("已发送");
      refresh();
    }
  }

  void library(String collection) {
    startActivity(new Intent(this, LibraryActivity.class).putExtra("collection", collection));
  }

  void computers() {
    if (sending) {
      notice("请先停止当前回复");
      return;
    }
    work(
        () -> {
          JSONArray devices = new AgentClient(this).computers();
          String[] names = new String[devices.length() + 2];
          names[0] = "手机独立聊天";
          names[1] = "配对另一台电脑";
          for (int i = 0; i < devices.length(); i++)
            names[i + 2] = devices.getJSONObject(i).getString("name");
          runOnUiThread(
              () ->
                  new AlertDialog.Builder(this)
                      .setTitle("设备与工作区")
                      .setItems(
                          names,
                          (d, which) -> {
                            if (which == 0) changeMode(true);
                            else if (which == 1) {
                              if (localMode && !paired()) changeMode(false);
                              else pairing();
                            } else
                              work(
                                  () -> {
                                    stopService(new Intent(this, DotService.class));
                                    new AgentClient(this)
                                        .choose(devices.getJSONObject(which - 2).getString("url"));
                                    runOnUiThread(
                                        () -> {
                                          changeMode(false);
                                        });
                                  });
                          })
                      .show());
        });
  }

  void shortcuts() {
    String[] choices = {
      "设备与工作区", "笔记与资料库", "手机项目", "自定义助手", "跨对话记忆", "手机 MCP 与记忆", "酒馆 · 角色与世界", "工具与设置", "常驻助手"
    };
    new AlertDialog.Builder(this)
        .setTitle("工作台")
        .setItems(
            localMode ? Arrays.copyOf(choices, 8) : choices,
            (d, i) -> {
              switch (i) {
                case 0 -> computers();
                case 1 -> library("notes");
                case 2 -> library("projects");
                case 3 -> library("assistants");
                case 4 -> memory();
                case 5 ->
                    startActivity(
                        new Intent(this, MobileExtensionsActivity.class)
                            .putExtra("conversationId", localMode ? conversationId : ""));
                case 6 -> startActivity(new Intent(this, TavernActivity.class));
                case 7 -> settings();
                case 8 -> {
                  JSONObject identity = state.optJSONObject("identity");
                  if (identity != null) select(identity.optString("conversationId"));
                  else notice("请先连接电脑");
                }
              }
            })
        .show();
  }

  void drawer() {
    Runnable open =
        () -> {
          Dialog dialog = new Dialog(this);
          LinearLayout panel = vertical();
          panel.setBackground(ChatUi.rounded(surface, 28, this));
          panel.setPadding(dp(18), dp(36), dp(18), dp(20));
          TextView brand = label("Amadeus", 24, fg);
          brand.setTypeface(null, Typeface.BOLD);
          brand.setPadding(dp(8), 0, 0, dp(22));
          panel.addView(brand);
          drawerRow(
              panel,
              "plus",
              "新对话",
              () -> {
                dialog.dismiss();
                newChat();
              });
          drawerRow(
              panel,
              "folder",
              "工作台与工具",
              () -> {
                dialog.dismiss();
                shortcuts();
              });
          drawerRow(
              panel,
              "tools",
              "设置",
              () -> {
                dialog.dismiss();
                settings();
              });
          EditText search = new EditText(this);
          search.setSingleLine(true);
          search.setTextColor(fg);
          search.setTextSize(14);
          search.setHintTextColor(muted);
          search.setHint("搜索会话");
          panel.addView(search);

          LinearLayout list = vertical();
          panel.addView(list);
          Runnable populate =
              () -> {
                list.removeAllViews();
                JSONArray chats = index.optJSONArray("conversations"),
                    projects = index.optJSONArray("projects");
                String query = search.getText().toString().trim().toLowerCase(Locale.ROOT);
                ArrayList<JSONObject> sorted = new ArrayList<>();
                if (chats != null)
                  for (int i = 0; i < chats.length(); i++)
                    if (chats.optJSONObject(i) != null) sorted.add(chats.optJSONObject(i));
                sorted.sort(
                    Comparator.comparing((JSONObject o) -> o.optBoolean("pinned"))
                        .thenComparingLong(o -> o.optLong("updatedAt"))
                        .reversed());
                for (int group = -1; group < (projects == null ? 0 : projects.length()); group++) {
                  JSONObject p = group < 0 ? null : projects.optJSONObject(group);
                  if (p == null) {
                    TextView section = label("最近对话", 13, muted);
                    section.setPadding(dp(8), dp(16), 0, dp(6));
                    list.addView(section);
                  } else if (query.isEmpty()
                      || p.optString("name").toLowerCase(Locale.ROOT).contains(query))
                    drawerRow(
                        list,
                        "folder",
                        p.optString("name") + "  ＋",
                        () -> {
                          dialog.dismiss();
                          createChat(p.optString("id"));
                        });
                  for (JSONObject c : sorted) {
                    if (p == null
                        ? !c.isNull("projectId")
                        : !p.optString("id").equals(c.optString("projectId"))) continue;
                    String name = c.optString("title");
                    if (name.equals("New chat")
                        || name.codePoints().allMatch(Character::isWhitespace)) name = "新对话";
                    if (!name.toLowerCase(Locale.ROOT).contains(query)) continue;
                    drawerRow(
                        list,
                        "chat",
                        (c.optBoolean("pinned") ? "置顶 · " : "")
                            + (p != null && !query.isEmpty() ? p.optString("name") + " / " : "")
                            + name,
                        () -> {
                          dialog.dismiss();
                          select(c.optString("id"));
                        });
                    if (c.optString("id").equals(conversationId))
                      list.getChildAt(list.getChildCount() - 1)
                          .setBackground(ChatUi.rounded(bg, 14, this));
                  }
                }
                if (list.getChildCount() == 1)
                  list.addView(label(query.isEmpty() ? "暂无对话" : "没有找到对话", 14, muted));
              };
          search.addTextChangedListener(
              new TextWatcher() {
                public void beforeTextChanged(CharSequence s, int a, int c, int f) {}

                public void onTextChanged(CharSequence s, int a, int b, int c) {
                  populate.run();
                }

                public void afterTextChanged(Editable e) {}
              });
          populate.run();
          if (localMode || paired())
            loadIndex(
                () -> {
                  if (dialog.isShowing()) populate.run();
                });
          ScrollView drawerScroll = new ScrollView(this);
          drawerScroll.addView(panel);
          dialog.setContentView(drawerScroll);
          Window window = dialog.getWindow();
          if (window != null) {
            window.setBackgroundDrawableResource(android.R.color.transparent);
            window.setGravity(Gravity.START);
            window.setLayout((int) (getResources().getDisplayMetrics().widthPixels * .87), -1);
          }
          dialog.show();
          window.setLayout((int) (getResources().getDisplayMetrics().widthPixels * .87), -1);
        };
    open.run();
  }

  void drawerRow(LinearLayout parent, String type, String text, Runnable action) {
    LinearLayout row = new LinearLayout(this);
    row.setGravity(Gravity.CENTER_VERTICAL);
    row.addView(icon(type, text, action));
    TextView name = label(text, 15, fg);
    name.setSingleLine(true);
    name.setEllipsize(TextUtils.TruncateAt.END);
    row.addView(name, new LinearLayout.LayoutParams(0, dp(46), 1));
    name.setGravity(Gravity.CENTER_VERTICAL);
    row.setOnClickListener(v -> action.run());
    parent.addView(row);
  }

  void newChat() {
    if (sending) {
      notice("请先结束当前请求");
      return;
    }
    if (!localMode && !paired()) {
      pairing();
      return;
    }
    loadIndex(
        () -> {
          JSONArray projects = index.optJSONArray("projects");
          if (projects == null || projects.length() == 0) {
            createChat(null);
            return;
          }
          String[] choices = new String[projects.length() + 1];
          choices[0] = "普通聊天";
          for (int i = 1; i < choices.length; i++)
            choices[i] = "项目 · " + projects.optJSONObject(i - 1).optString("name");
          new AlertDialog.Builder(this)
              .setTitle("新对话")
              .setItems(
                  choices,
                  (d, which) ->
                      createChat(
                          which == 0 ? null : projects.optJSONObject(which - 1).optString("id")))
              .show();
        });
  }

  void createChat(String project) {
    if (creatingChat) {
      Toast.makeText(this, "正在创建对话，无需重复点击", Toast.LENGTH_SHORT).show();
      return;
    }
    creatingChat = true;
    final boolean mode = localMode;
    int requested = selectionGeneration;
    status.setVisibility(View.VISIBLE);
    status.setText("正在创建对话…");
    final AgentClient client;
    try {
      client = mode ? null : new AgentClient(this).freeze();
    } catch (Exception e) {
      creatingChat = false;
      status.setText("连接信息不可用");
      return;
    }
    work(
        () -> {
          try {
            JSONObject chat =
                mode
                    ? local.create(project)
                    : client.call(
                        "/v1/conversations",
                        new JSONObject()
                            .put("projectId", project == null ? JSONObject.NULL : project));
            runOnUiThread(
                () -> {
                  if (requested == selectionGeneration
                      && mode == localMode
                      && (mode || client.matchesCurrent())) select(chat.optString("id"));
                });
          } finally {
            runOnUiThread(() -> creatingChat = false);
          }
        });
  }

  String reasoningName(String value) {
    switch (value) {
      case "none":
        return "关闭";
      case "low":
        return "轻量";
      case "medium":
        return "标准";
      case "high":
        return "深入";
      case "max":
        return "充分";
      default:
        return "自动";
    }
  }

  void updateOption(String key, Object value) {
    String selected = conversationId;
    boolean mode = localMode;
    int requested = selectionGeneration;
    if (selected.codePoints().allMatch(Character::isWhitespace)
        || switching
        || (!mode && !boundPair.equals(pairScope()))) return;
    try {
      AgentClient client = mode ? null : new AgentClient(this).freeze();
      work(
          () -> {
            if (mode) local.update(selected, key, value);
            else
              client.call(
                  "/v1/conversations/" + selected + "/update", new JSONObject().put(key, value));
            runOnUiThread(
                () -> {
                  if (requested == selectionGeneration) refresh();
                });
          });
    } catch (Exception e) {
      notice("请检查连接");
    }
  }

  void reasoningOptions() {
    JSONObject chat = state.optJSONObject("conversation");
    JSONArray profiles = index.optJSONArray("models");
    if (chat == null || profiles == null) return;
    ArrayList<String> values = new ArrayList<>();
    for (int i = 0; i < profiles.length(); i++) {
      JSONObject profile = profiles.optJSONObject(i);
      if (!profile.optString("id").equals(chat.optString("profileId"))) continue;
      JSONArray levels = profile.optJSONArray("efforts");
      if (levels != null) for (int j = 0; j < levels.length(); j++) values.add(levels.optString(j));
    }
    if (values.isEmpty()) values.add("auto");
    String[] labels = new String[values.size()];
    for (int i = 0; i < labels.length; i++) labels[i] = reasoningName(values.get(i));
    new AlertDialog.Builder(this)
        .setTitle("推理强度 · 当前连接支持的档位")
        .setSingleChoiceItems(
            labels,
            values.indexOf(chat.optString("reasoning", "auto")),
            (dialog, which) -> {
              dialog.dismiss();
              updateOption("reasoning", values.get(which));
            })
        .setNegativeButton("取消", null)
        .show();
  }

  void models() {
    if (localMode) {
      localSettings();
      return;
    }
    loadIndex(
        () -> {
          JSONArray values = index.optJSONArray("models");
          if (values == null) return;
          String[] names = new String[values.length()];
          for (int i = 0; i < names.length; i++)
            names[i] =
                values.optJSONObject(i).optString("name")
                    + (values.optJSONObject(i).optBoolean("vision") ? " · 可读图片" : "");
          new AlertDialog.Builder(this)
              .setTitle("选择模型")
              .setItems(
                  names,
                  (d, which) ->
                      updateOption("profileId", values.optJSONObject(which).optString("id")))
              .show();
        });
  }

  void chatMenu() {
    if (localMode) {
      new AlertDialog.Builder(this)
          .setItems(
              new String[] {"切换聊天模式", "模型连接设置", "本机记忆与 MCP", sending ? "停止回复" : "任务记录", "手机工具与权限"},
              (d, which) -> {
                if (which == 0) modeDialog();
                else if (which == 1) localSettings();
                else if (which == 2) memory();
                else if (which == 3) {
                  if (sending) stopCurrent();
                  else showTask();
                } else settings();
              })
          .show();
      return;
    }
    new AlertDialog.Builder(this)
        .setItems(
            new String[] {"重命名会话", "置顶会话", "停止当前任务", "刷新连接", "工具与设置", "切换聊天模式"},
            (d, which) -> {
              if (which == 0) {
                EditText value = new EditText(this);
                value.setText(title.getText());
                new AlertDialog.Builder(this)
                    .setTitle("会话名称")
                    .setView(value)
                    .setNegativeButton("取消", null)
                    .setPositiveButton(
                        "保存", (a, b) -> updateOption("title", value.getText().toString().trim()))
                    .show();
              } else if (which == 1) updateOption("pinned", true);
              else if (which == 2) stopCurrent();
              else if (which == 5) modeDialog();
              else if (which == 3) refresh();
              else settings();
            })
        .show();
  }

  void attachments() {
    if (localMode) {
      new AlertDialog.Builder(this)
          .setTitle("手机直连")
          .setMessage("可在工作台导入笔记和管理资料。发送照片和文件给电脑助手，请切换至连接电脑。")
          .setNeutralButton("工作台", (d, w) -> shortcuts())
          .setPositiveButton("知道了", null)
          .show();
      return;
    }
    new AlertDialog.Builder(this)
        .setTitle("添加到对话")
        .setItems(
            new String[] {"照片", "文件 / 录音 / 文档"},
            (d, which) ->
                startActivity(
                    new Intent(this, SettingsActivity.class)
                        .putExtra("conversationId", conversationId)
                        .putExtra("pickFile", true)
                        .putExtra("photos", which == 0)))
        .show();
  }

  void dictate() {
    try {
      startActivityForResult(
          new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
              .putExtra(
                  RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
              .putExtra(RecognizerIntent.EXTRA_LANGUAGE, Locale.getDefault().toLanguageTag())
              .putExtra(RecognizerIntent.EXTRA_PROMPT, "对 Amadeus 说些什么"),
          21);
    } catch (ActivityNotFoundException e) {
      status.setText("系统语音输入不可用，可使用键盘麦克风。");
    }
  }

  @Override
  protected void onActivityResult(int request, int result, Intent data) {
    super.onActivityResult(request, result, data);
    if (request == 21 && result == RESULT_OK && data != null) {
      ArrayList<String> values = data.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS);
      if (values != null && !values.isEmpty())
        input.append((input.length() > 0 ? " " : "") + values.get(0));
    }
  }

  void tools() {
    if (localMode) {
      shortcuts();
      return;
    }
    new AlertDialog.Builder(this)
        .setTitle("工具与能力")
        .setItems(
            new String[] {"网页搜索", "深入研究", "图像创作（需要已配置服务）", "长期目标", "手机系统能力与录音", "跨对话记忆"},
            (d, which) -> {
              if (which < 3) {
                input.setText(
                    new String[] {
                          "请搜索最新资料，回答我的问题并注明来源：", "请深入研究以下问题，先明确范围，再对照资料给出结论：", "请使用已配置的图像工具创作："
                        }
                        [which]);
                input.requestFocus();
              } else if (which == 3)
                startActivity(new Intent(this, SettingsActivity.class).putExtra("newGoal", true));
              else if (which == 4) settings();
              else memory();
            })
        .show();
  }

  void approvals() {
    JSONArray list = state.optJSONArray("inputs");
    if (list == null || list.length() == 0) return;
    if (state.optBoolean("compact")) {
      try {
        new RemoteProgress(this, new AgentClient(this).freeze()).approvals(list);
      } catch (Exception e) {
        notice("请检查电脑连接");
      }
      return;
    }
    reviewInputs(list);
  }

  void reviewInputs(JSONArray list) {
    if (list == null || list.length() == 0) return;
    int requested = selectionGeneration;
    try {
      AgentClient client = new AgentClient(this).freeze();
      ApprovalSheet.show(
          this,
          list,
          (q, allow, answer) -> {
            if (!client.matchesCurrent()
                || requested != selectionGeneration
                || localMode
                || !visible) {
              notice("连接或对话已变化，请重新核对");
              return;
            }
            work(
                () -> {
                  client.call(
                      "/v1/input",
                      new JSONObject()
                          .put("id", q.getString("id"))
                          .put("allow", allow)
                          .put("answer", answer));
                  runOnUiThread(this::refresh);
                });
          });
    } catch (Exception e) {
      notice("请检查电脑连接");
    }
  }

  void memory() {
    if (localMode) {
      startActivity(
          new Intent(this, MobileExtensionsActivity.class)
              .putExtra("conversationId", conversationId));
      return;
    }
    int requested = selectionGeneration;
    String request = path("/v1/memory");
    final AgentClient client;
    try {
      client = new AgentClient(this).freeze();
    } catch (Exception e) {
      notice("请先连接电脑");
      return;
    }
    work(
        () -> {
          JSONObject data = client.call(request, null);
          runOnUiThread(
              () -> {
                if (!visible || requested != selectionGeneration || !client.matchesCurrent())
                  return;
                JSONArray items = data.optJSONArray("memories");
                String[] names = new String[(items == null ? 0 : items.length()) + 2];
                names[0] = data.optBoolean("automatic") ? "关闭自动记忆与回忆" : "开启跨对话记忆";
                names[1] = "添加一条记忆";
                for (int i = 2; i < names.length; i++)
                  names[i] = items.optJSONObject(i - 2).optString("content");
                new AlertDialog.Builder(this)
                    .setTitle(
                        data.optString("scope").equals("user") ? "个人记忆 · 普通聊天共享" : "项目记忆 · 当前项目内共享")
                    .setItems(
                        names,
                        (dialog, which) -> {
                          if (which == 0)
                            memoryAction(
                                requested,
                                client,
                                "policy",
                                null,
                                null,
                                !data.optBoolean("automatic"),
                                null);
                          else if (which == 1) editMemory(requested, client, null);
                          else {
                            JSONObject item = items.optJSONObject(which - 2);
                            new AlertDialog.Builder(this)
                                .setTitle("管理记忆")
                                .setMessage(item.optString("content"))
                                .setNeutralButton(
                                    "修改", (d, w) -> editMemory(requested, client, item))
                                .setNegativeButton("关闭", null)
                                .setPositiveButton(
                                    "删除",
                                    (d, w) ->
                                        new AlertDialog.Builder(this)
                                            .setMessage("删除这条共享记忆？不会删除原聊天记录。")
                                            .setNegativeButton("取消", null)
                                            .setPositiveButton(
                                                "删除",
                                                (x, y) ->
                                                    memoryAction(
                                                        requested,
                                                        client,
                                                        "forget",
                                                        item.optString("id"),
                                                        null,
                                                        null,
                                                        null))
                                            .show())
                                .show();
                          }
                        })
                    .setNegativeButton("关闭", null)
                    .show();
              });
        });
  }

  void editMemory(int requested, AgentClient client, JSONObject item) {
    EditText value = new EditText(this);
    if (item != null) value.setText(item.optString("content"));
    new AlertDialog.Builder(this)
        .setTitle(item == null ? "希望助手记住什么" : "修改记忆")
        .setView(value)
        .setNegativeButton("取消", null)
        .setPositiveButton(
            "保存",
            (d, w) ->
                memoryAction(
                    requested,
                    client,
                    item == null ? "create" : "update",
                    item == null ? null : item.optString("id"),
                    value.getText().toString(),
                    null,
                    item == null ? null : item.optInt("revision")))
        .show();
  }

  void memoryAction(
      int requested,
      AgentClient client,
      String action,
      String id,
      String content,
      Boolean enabled,
      Integer revision) {
    if (requested != selectionGeneration || !client.matchesCurrent() || !visible) {
      notice("对话已变化，请重新查看记忆");
      return;
    }
    String selected = conversationId;
    work(
        () -> {
          client.call(
              "/v1/memory",
              new JSONObject()
                  .put("action", action)
                  .put("conversationId", selected)
                  .put("id", id)
                  .put("content", content)
                  .put("enabled", enabled)
                  .put("revision", revision));
          runOnUiThread(() -> status.setText("记忆设置已保存 · 与电脑同步"));
        });
  }

  final Runnable poll =
      new Runnable() {
        public void run() {
          if (visible) {
            refresh();
            handler.postDelayed(
                this,
                failures > 0
                    ? Math.min(60000, 2000L << failures)
                    : responding || sending ? 1100 : localMode ? 15000 : 5000);
          }
        }
      };

  void updateAttachments() {
    updateOutbox();
    if (localMode) {
      attachment.setVisibility(View.GONE);
      return;
    }
    String fileKey = draftKey();
    try {
      JSONArray files =
          new JSONArray(getSharedPreferences("chat-attachments", 0).getString(draftKey(), "[]"));
      if (files.length() > 0) {
        attachment.setText("已添加 " + files.length() + " 个附件 · 点击管理");
        attachment.setVisibility(View.VISIBLE);
        attachment.setOnClickListener(
            v -> {
              String[] names = new String[files.length()];
              for (int i = 0; i < names.length; i++)
                names[i] = files.optJSONObject(i).optString("name");
              new AlertDialog.Builder(this)
                  .setTitle("点击移除附件")
                  .setItems(
                      names,
                      (d, index) -> {
                        if (!fileKey.equals(draftKey()) || !boundPair.equals(pairScope())) return;
                        files.remove(index);
                        getSharedPreferences("chat-attachments", 0)
                            .edit()
                            .putString(fileKey, files.toString())
                            .commit();
                        updateAttachments();
                      })
                  .setNegativeButton("关闭", null)
                  .show();
            });
      } else attachment.setVisibility(View.GONE);
    } catch (Exception e) {
      status.setText("无法读取附件列表");
    }
  }

  @Override
  protected void onResume() {
    super.onResume();
    visible = true;
    if (sending) revealLatest = true;
    if (!boundPair.equals(pairScope()) && !localMode) {
      if (!sending) {
        boundPair = pairScope();
        index = new JSONObject();
        select(getSharedPreferences("chat-ui", 0).getString(selectionPref(), ""));
      }
    }
    if (!sending || !localMode) renderKey = "";
    updateAttachments();
    handler.post(poll);
    if (localMode || getSharedPreferences("pair", 0).contains("token")) loadIndex(null);
  }

  @Override
  protected void onPause() {
    closeReaderRequest();
    visible = false;
    handler.removeCallbacks(poll);
    super.onPause();
  }

  @Override
  protected void onDestroy() {
    PhoneControl.finish(this);
    local.observer = null;
    handler.removeCallbacksAndMessages(null);
    if (refreshClient != null) refreshClient.cancelRead();
    refreshNetwork.shutdownNow();
    local.stop();
    generationNetwork.shutdownNow();
    network.shutdownNow();
    if (speech != null) speech.shutdown();
    super.onDestroy();
  }
}
