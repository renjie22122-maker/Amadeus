package io.amadeus.mobile;

import android.app.*;
import android.content.*;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.*;
import android.provider.Settings;
import android.text.*;
import android.view.*;
import android.view.inputmethod.EditorInfo;
import android.widget.*;
import java.util.*;
import org.json.*;

public class SettingsActivity extends MobileScreen {
  final Map<String, LinearLayout> pages = new LinkedHashMap<>();
  final Map<String, View> entries = new LinkedHashMap<>();
  final Map<String, String> keywords = new LinkedHashMap<>();
  LinearLayout rootColumn, categories;
  TextView status, summary, empty, screenPermission, folderSummary, removeFolder;
  EditText search;
  String current, origin, target, pickerKey;
  PairScope selection;
  boolean pairing;
  private Runnable clearBackCallback;

  void section(String name, String subtitle) {
    if (!pages.containsKey(name)) {
      LinearLayout page = vertical();
      rootColumn.addView(page);
      pages.put(name, page);
      keywords.put(name, name + " " + subtitle);
      LinearLayout row = new LinearLayout(this);
      row.setGravity(Gravity.CENTER_VERTICAL);
      row.setPadding(dp(16), dp(13), dp(14), dp(13));
      row.setBackground(ripple(surface));
      row.setFocusable(true);
      LinearLayout info = vertical();
      info.addView(ChatUi.label(this, name, 17, fg));
      TextView caption = ChatUi.label(this, subtitle, 13, muted);
      caption.setPadding(0, dp(4), 0, 0);
      info.addView(caption);
      row.addView(info, new LinearLayout.LayoutParams(0, -2, 1));
      TextView arrow = ChatUi.label(this, "›", 24, accent);
      arrow.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
      row.addView(arrow);
      categories.addView(row, rowSpacing());
      entries.put(name, row);
      row.setOnClickListener(v -> showPage(name));
    }
    content = pages.get(name);
  }

  void showPage(String name) {
    if (name != null && !pages.containsKey(name)) name = null;
    hideKeyboard();
    current = name;
    categories.setVisibility(name == null ? View.VISIBLE : View.GONE);
    for (var entry : pages.entrySet())
      entry.getValue().setVisibility(entry.getKey().equals(name) ? View.VISIBLE : View.GONE);
    heading(name == null ? "工具与设置" : name, "");
    back.setText(name == null ? "‹  聊天" : "‹  设置");
    back.setOnClickListener(v -> goBack());
    if (clearBackCallback != null) {
      clearBackCallback.run();
      clearBackCallback = null;
    }
    if (Build.VERSION.SDK_INT >= 33 && name != null) {
      android.window.OnBackInvokedCallback callback = this::goBack;
      getOnBackInvokedDispatcher()
          .registerOnBackInvokedCallback(
              android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT, callback);
      clearBackCallback =
          () -> getOnBackInvokedDispatcher().unregisterOnBackInvokedCallback(callback);
    }
    if ("设备与连接".equals(name)) getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
    else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_SECURE);
    feedback.setText("");
    updateSummary();
    scroll.scrollTo(0, 0);
  }

  void goBack() {
    if (current == null) finish();
    else showPage(null);
  }

  @Override
  public void onBackPressed() {
    if (current != null) showPage(null);
    else super.onBackPressed();
  }

  @Override
  protected void onSaveInstanceState(Bundle state) {
    state.putString("page", current);
    state.putString("pickerKey", pickerKey);
    state.putString("search", search.getText().toString());
    super.onSaveInstanceState(state);
  }

  void updateSummary() {
    summary.setText(
        (paired() ? "已配对 " + origin : "尚未配对 · 本机工具可独立使用")
            + "\n"
            + (DotService.active ? "常驻已启动" : "常驻已停止")
            + "  ·  "
            + (Settings.canDrawOverlays(this) ? "已授权悬浮窗" : "悬浮窗未授权"));
  }

  boolean paired() {
    return !selection.encrypted.isEmpty() && !origin.isEmpty();
  }

  boolean sameDevice() {
    return selection.same(AgentClient.current(this));
  }

  AgentClient device() throws Exception {
    if (!paired()) throw new FeedbackError("请先在设备与连接中配对电脑");
    synchronized (AgentClient.PAIR_LOCK) {
      if (!sameDevice()) throw new FeedbackError("已切换电脑，请重新打开设置");
      return new AgentClient(this).freeze();
    }
  }

  void pairedUi(AgentClient client, Runnable action) {
    ui(
        () -> {
          if (client.matchesCurrent()) action.run();
          else status.setText("已切换电脑，请重新打开设置");
        });
  }

  TextView note(String message) {
    return text(message, 14, muted);
  }

  void showDecision(View v, AgentClient client, JSONArray details) {
    if (!client.matchesCurrent() || details == null || details.length() == 0) {
      status.setText("请求已更新，请重新查看");
      return;
    }
    status.setText("");
    ApprovalSheet.show(
        this,
        details,
        (q, allow, answer) ->
            work(
                v,
                "正在提交决定…",
                () -> {
                  if (!client.matchesCurrent()) throw new FeedbackError("已切换电脑，请重新检查待审批请求");
                  client.call(
                      "/v1/input",
                      new JSONObject()
                          .put("id", q.getString("id"))
                          .put("allow", allow)
                          .put("answer", answer));
                  pairedUi(client, () -> status.setText("决定已提交，可重新查看待确认事项"));
                }));
  }

  void loadDecision(View v, AgentClient client, String selected, JSONObject item) {
    if (!client.matchesCurrent() || item == null) return;
    work(
        v,
        "正在读取完整请求…",
        () -> {
          String id = item.getString("id");
          JSONObject response =
              client.call(
                  "/v1/pending?conversationId=" + Uri.encode(selected) + "&id=" + Uri.encode(id),
                  null);
          JSONArray details = response.getJSONArray("inputs");
          if (details.length() != 1
              || !id.equals(details.getJSONObject(0).getString("id"))
              || !selected.equals(details.getJSONObject(0).getString("conversationId")))
            throw new FeedbackError("请求已变更，请重新查看");
          pairedUi(client, () -> showDecision(v, client, details));
        });
  }

  void connectPage() {
    section("设备与连接", "电脑配对、连接测试与断开");
    if (paired()) {
      text("已配对电脑", 18, fg);
      note(origin).setTextIsSelectable(true);
      TextView test = button("检查连接", () -> {});
      test.setOnClickListener(
          v ->
              work(
                  v,
                  "正在检查连接…",
                  () -> {
                    AgentClient client = device();
                    client.call("/v1/conversations", null);
                    pairedUi(client, () -> status.setText("已连接，电脑网关可访问"));
                  }));
    }
    text(paired() ? "配对新设备" : "连接电脑", 18, fg);
    note(
        "1. 电脑输入 /rc 打开「常驻助手」，在「配对手机」启动设备连接入口。\n"
            + "2. 若使用 Tailscale，请让两端连到同一私网，用电脑转发后的 HTTPS 地址测试。不要填写 8810 管理地址。");
    note("HTTPS 网关地址");
    EditText url =
        oneLine(
            field("https://your-computer.example:8443", origin), InputType.TYPE_TEXT_VARIATION_URI);
    TextView probe = button("测试网关地址", () -> {});
    TextView resultHint = note("测试不会提交配对码或已保存的设备凭证。");
    resultHint.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
    watch(url, value -> resultHint.setText("地址已变更，请重新测试并核对域名。"));
    probe.setOnClickListener(
        v -> {
          if (pairing) return;
          hideKeyboard();
          String address = url.getText().toString().trim();
          resultHint.setText("正在检查 HTTPS 和设备网关…");
          work(
              v,
              null,
              () -> {
                String diagnosis =
                    GatewayProbe.check(
                        address, (base, path) -> AgentClient.request(base, path, null, null));
                ui(
                    () -> {
                      if (!pairing
                          && address.equals(url.getText().toString().trim())
                          && sameDevice()) resultHint.setText(diagnosis);
                    });
              });
        });
    note("3. 在电脑点击「生成配对码」，5 分钟内粘贴到这里。");
    EditText code = secret(field("输入电脑生成的配对码", ""));
    TextView connect = primary("配对电脑", () -> {});
    connect.setOnClickListener(
        v -> {
          if (pairing) return;
          String address;
          try {
            address = MobileForms.endpoint(url.getText().toString(), true);
          } catch (IllegalArgumentException e) {
            url.setError(e.getMessage());
            url.requestFocus();
            return;
          }
          String secret = code.getText().toString().trim();
          if (!MobileForms.pairingCode(secret)) {
            code.setError("请粘贴完整的配对码");
            code.requestFocus();
            return;
          }
          hideKeyboard();
          new AlertDialog.Builder(this)
              .setTitle(paired() ? "切换配对电脑？" : "确认电脑地址")
              .setMessage(
                  address
                      + "\n\n配对码将发送到上述地址。请核对域名，确认这是你的设备网关。"
                      + (paired() ? "\n成功后将停止原常驻连接。" : ""))
              .setNegativeButton("取消", null)
              .setPositiveButton(
                  "确认配对",
                  (d, w) -> {
                    pairing = true;
                    work(
                        v,
                        "正在配对…",
                        () -> {
                          try {
                            if (!sameDevice()) throw new FeedbackError("设备已变更，请重新配对");
                            JSONObject result =
                                AgentClient.request(
                                    address,
                                    "/v1/pair",
                                    new JSONObject().put("code", secret),
                                    null);
                            synchronized (AgentClient.PAIR_LOCK) {
                              if (!sameDevice()) throw new FeedbackError("设备已变更，请重新配对");
                              stopService(new Intent(this, DotService.class));
                              new AgentClient(this)
                                  .save(
                                      address,
                                      result.getString("token"),
                                      result.getString("deviceId"));
                              AgentClient.commandPreferences(this).edit().clear().commit();
                            }
                            ui(
                                () -> {
                                  code.setText("");
                                  Toast.makeText(
                                          this, "配对成功。输入框下方选择「连接电脑」可查看电脑会话。", Toast.LENGTH_LONG)
                                      .show();
                                  finish();
                                });
                          } finally {
                            ui(() -> pairing = false);
                          }
                        });
                  })
              .show();
        });
    code.setOnEditorActionListener(
        (v, action, event) -> action == EditorInfo.IME_ACTION_DONE && connect.performClick());
    if (paired()) button("断开并忘记此电脑", this::forgetDevice).setTextColor(danger);
  }

  void forgetDevice() {
    if (pairing) return;
    new AlertDialog.Builder(this)
        .setTitle("从手机移除此电脑？")
        .setMessage(origin + "\n\n将停止常驻连接，并从手机移除此电脑的配对凭证。原有草稿和电脑端记录会保留。若要彻底取消授权，请在电脑端撤销设备凭证。")
        .setNegativeButton("取消", null)
        .setPositiveButton(
            "断开并移除",
            (dialog, which) -> {
              if (pairing || !sameDevice()) return;
              stopService(new Intent(this, DotService.class));
              synchronized (AgentClient.PAIR_LOCK) {
                if (!sameDevice()) return;
                AgentClient.commandPreferences(this).edit().clear().apply();
                getSharedPreferences("computers", 0).edit().remove(origin).apply();
                getSharedPreferences("pair", 0).edit().clear().apply();
              }
              Toast.makeText(this, "已断开，电脑端可撤销设备凭证", Toast.LENGTH_LONG).show();
              finish();
            })
        .show();
  }

  @Override
  public void onCreate(Bundle state) {
    super.onCreate(state);
    rootColumn = content;
    status = feedback;
    selection = AgentClient.current(this);
    origin = selection.url;
    pickerKey = state == null ? null : state.getString("pickerKey");
    boolean local = getSharedPreferences("chat-ui", 0).getBoolean("localMode", false);
    target = local ? null : getIntent().getStringExtra("conversationId");
    categories = vertical();
    rootColumn.addView(categories);
    content = categories;
    summary = note("");
    search = oneLine(field("搜索设置、工具或权限", ""), InputType.TYPE_TEXT_VARIATION_FILTER);
    search.setImeOptions(EditorInfo.IME_ACTION_SEARCH);
    search.setOnEditorActionListener(
        (v, id, e) -> {
          if (id != EditorInfo.IME_ACTION_SEARCH) return false;
          hideKeyboard();
          return true;
        });
    section("手机直连", "模型、API 密钥、MCP 和长期记忆");
    note("手机直接连接模型服务，无需先配对电脑。聊天记录保存在本机，消息和获准使用的工具结果会发送到所选模型服务。");
    button("模型与供应商", () -> startActivity(new Intent(this, ModelSetupActivity.class)));
    button(
        "能力与记忆",
        () -> {
          Intent setup = new Intent(this, MobileExtensionsActivity.class);
          if (local) setup.putExtra("conversationId", getIntent().getStringExtra("conversationId"));
          startActivity(setup);
        });
    connectPage();
    section("常驻助手", "保持连接、通知与悬浮入口");
    note("常驻连接只在电脑已配对时可用。通知栏可以随时停止，悬浮入口需另行授权。");
    button(
        "启动常驻连接与悬浮入口",
        () -> {
          if (!paired() || !sameDevice()) {
            status.setText("请先配对电脑");
            return;
          }
          if (Build.VERSION.SDK_INT >= 33
              && checkSelfPermission("android.permission.POST_NOTIFICATIONS")
                  != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[] {"android.permission.POST_NOTIFICATIONS"}, 71);
            return;
          }
          startResident();
        });
    button(
        "停止手机常驻连接",
        () -> {
          stopService(new Intent(this, DotService.class));
          status.setText("已请求停止手机常驻连接，电脑上的目标会继续运行。");
        });
    button(
        "悬浮入口权限",
        () ->
            startActivity(
                new Intent(
                    Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                    Uri.parse("package:" + getPackageName()))));
    section("隐私与权限", "手机控制、无障碍、相册、短信及联系人");
    note("仅按需授权。在系统设置中可查看或收回已授予的权限。");
    button(
        "管理应用权限",
        () ->
            startActivity(
                new Intent(
                    Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.parse("package:" + getPackageName()))));
    screenPermission = note("");
    note("在「手机直连」的输入框上方点「操作手机」，选择要操作的应用。普通聊天无需此权限。");
    button(
        "手机控制与屏幕操作说明",
        () ->
            new AlertDialog.Builder(this)
                .setTitle("手机控制与无障碍权限")
                .setMessage(
                    "普通聊天无需开启无障碍服务。开启后，获得授权的助手可在控制会话中读取当前界面、点击、输入或滑动，可能接触敏感信息。"
                        + "请只在你自己的手机上使用。使用结束后请停止控制会话，或在系统设置中关闭 Amadeus 无障碍服务。")
                .setNegativeButton("取消", null)
                .setPositiveButton(
                    "打开系统设置",
                    (d, w) -> {
                      try {
                        startActivity(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS));
                      } catch (ActivityNotFoundException | SecurityException e) {
                        status.setText("请在系统设置中查找无障碍服务，选择 Amadeus");
                      }
                    })
                .show());
    button(
        "允许读取选定照片",
        () ->
            requestPermissions(
                Build.VERSION.SDK_INT >= 34
                    ? new String[] {
                      "android.permission.READ_MEDIA_IMAGES",
                      "android.permission.READ_MEDIA_VISUAL_USER_SELECTED"
                    }
                    : Build.VERSION.SDK_INT >= 33
                        ? new String[] {"android.permission.READ_MEDIA_IMAGES"}
                        : new String[] {"android.permission.READ_EXTERNAL_STORAGE"},
                2));
    button(
        "短信 / 通话记录权限（系统可能限制）",
        () ->
            new AlertDialog.Builder(this)
                .setMessage("仅在 Android 与安装来源允许时读取。不能绕过系统限制；不会自动发送、删除短信或开启通话录音。")
                .setNegativeButton("取消", null)
                .setPositiveButton(
                    "申请读取",
                    (d, w) ->
                        requestPermissions(
                            new String[] {
                              "android.permission.READ_SMS", "android.permission.READ_CALL_LOG"
                            },
                            4))
                .show());
    button(
        "联系人读取权限", () -> requestPermissions(new String[] {"android.permission.READ_CONTACTS"}, 5));
    section("文件与相册", "授权目录、上传文件与查看分类");
    note("选择文件发给电脑时，内容会上传到" + (origin.isEmpty() ? "配对的电脑" : origin) + "。每个文件最多 6 MB，每条消息最多 4 个附件。");
    button("选择文件发给电脑分析", () -> pickFile(false));
    text("文件整理目录", 18, fg);
    note("授权后助手可列出该目录的内容。重命名还需写入权限和本机确认。单次上传无需授权目录。");
    folderSummary = note("");
    button(
        "选择整理目录",
        () -> {
          try {
            startActivityForResult(
                new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE)
                    .addFlags(
                        Intent.FLAG_GRANT_READ_URI_PERMISSION
                            | Intent.FLAG_GRANT_WRITE_URI_PERMISSION
                            | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION),
                10);
          } catch (ActivityNotFoundException e) {
            status.setText("无法打开系统目录选择器");
          }
        });
    removeFolder = button("取消目录授权", this::forgetFolder);
    removeFolder.setTextColor(danger);
    section("录音与音频", "本机麦克风、录音分析");
    button(
        "开始麦克风录音",
        () -> {
          if (checkSelfPermission("android.permission.RECORD_AUDIO")
              != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[] {"android.permission.RECORD_AUDIO"}, 6);
            return;
          }
          if (Build.VERSION.SDK_INT >= 33
              && checkSelfPermission("android.permission.POST_NOTIFICATIONS")
                  != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[] {"android.permission.POST_NOTIFICATIONS"}, 1);
            return;
          }
          try {
            startForegroundService(new Intent(this, RecordingService.class));
            status.setText("已请求开始录音，请在通知栏查看或停止");
          } catch (RuntimeException e) {
            status.setText("未能启动录音，请检查麦克风和通知权限");
          }
        });
    button(
        "停止录音",
        () ->
            status.setText(
                stopService(new Intent(this, RecordingService.class)) ? "已请求停止录音" : "当前没有正在进行的录音"));
    button(
        "发送本机录音分析",
        () -> {
          if (!paired() || !sameDevice()) {
            status.setText("请先配对电脑");
            return;
          }
          java.io.File[] files =
              new java.io.File(getExternalFilesDir(null), "recordings").listFiles();
          if (files == null || files.length == 0) {
            status.setText("暂无录音");
            return;
          }
          String[] names = new String[files.length];
          for (int i = 0; i < files.length; i++) names[i] = files[i].getName();
          new AlertDialog.Builder(this)
              .setTitle("选择已停止的录音上传到配对电脑")
              .setItems(
                  names,
                  (d, index) ->
                      work(
                          () -> {
                            AgentClient client = device();
                            try (var input = new java.io.FileInputStream(files[index])) {
                              uploadFile(client, names[index], input);
                            }
                          }))
              .show();
        });
    section("连接的服务", "通过电脑端邮箱工具管理邮件");
    button(
        "邮件整理连接说明",
        () ->
            new AlertDialog.Builder(this)
                .setTitle("邮件整理")
                .setMessage(
                    "在电脑的插件设置中连接你自己的邮箱 MCP 服务，授权读信、分类或归档。手机可直接给同一个 Agent 下达整理请求。此应用不会读取手机邮箱 App"
                        + " 的私有数据库，也不会假装已连接邮箱。也可选择导出的邮件文件上传分析。")
                .setPositiveButton("知道了", null)
                .show());
    section("手机工具", "笔记、待办、闹钟和计时器");
    note("笔记和待办保存在手机。允许助手读取后，相应内容会返回当前模型服务。");
    button(
        "笔记与资料库",
        () ->
            startActivity(new Intent(this, LibraryActivity.class).putExtra("collection", "notes")));
    button("查看本机待办", this::todos);
    section("文件与相册", "");
    button(
        "查看智能相册分类",
        () -> {
          var albums = getSharedPreferences("albums", 0).getAll();
          String[] names = albums.keySet().toArray(new String[0]);
          new AlertDialog.Builder(this)
              .setTitle(names.length == 0 ? "还没有相册分类" : "相册分类 · 原图不移动")
              .setItems(
                  names,
                  (d, w) -> {
                    try {
                      JSONArray ids = new JSONArray(String.valueOf(albums.get(names[w])));
                      new AlertDialog.Builder(this)
                          .setTitle(names[w])
                          .setMessage("包含 " + ids.length() + " 张照片，分类信息保存在本机。")
                          .setPositiveButton("关闭", null)
                          .show();
                    } catch (Exception ignored) {
                    }
                  })
              .setNegativeButton("关闭", null)
              .show();
        });
    section("手机工具", "");
    button(
        "设置闹钟",
        () -> {
          java.util.Calendar now = java.util.Calendar.getInstance();
          new TimePickerDialog(
                  this,
                  (v, h, m) -> {
                    try {
                      PhoneActions.run(
                          this,
                          new JSONObject()
                              .put("capability", "alarm.create")
                              .put("args", new JSONObject().put("hour", h).put("minute", m))
                              .put("expiresAt", System.currentTimeMillis() + 60000));
                    } catch (Exception e) {
                      status.setText(e.getMessage());
                    }
                  },
                  now.get(java.util.Calendar.HOUR_OF_DAY),
                  now.get(java.util.Calendar.MINUTE),
                  true)
              .show();
        });
    button(
        "开始计时器",
        () -> {
          EditText seconds = new EditText(this);
          seconds.setHint("秒数，例如 300");
          seconds.setInputType(2);
          new AlertDialog.Builder(this)
              .setTitle("计时器")
              .setView(seconds)
              .setNegativeButton("取消", null)
              .setPositiveButton(
                  "打开系统计时器",
                  (d, w) -> {
                    try {
                      PhoneActions.run(
                          this,
                          new JSONObject()
                              .put("capability", "timer.create")
                              .put(
                                  "args",
                                  new JSONObject()
                                      .put(
                                          "seconds",
                                          Integer.parseInt(seconds.getText().toString())))
                              .put("expiresAt", System.currentTimeMillis() + 60000));
                    } catch (Exception e) {
                      status.setText("请输入 1–86400 秒");
                    }
                  })
              .show();
        });
    section("目标与审批", "计划、运行次数、暂停及待确认请求");
    note("长期目标在配对电脑的主会话运行。审批仅显示当前电脑会话中允许此设备处理的请求。");
    button("新增长期目标", this::goalDialog);
    TextView goals = button("管理长期目标", () -> {});
    goals.setOnClickListener(
        v ->
            work(
                v,
                "正在读取目标…",
                () -> {
                  AgentClient client = device();
                  JSONArray list = client.call("/v1/state", null).getJSONArray("goals");
                  String[] titles = new String[list.length()];
                  for (int i = 0; i < titles.length; i++) {
                    JSONObject goal = list.getJSONObject(i), task = goal.optJSONObject("task");
                    titles[i] =
                        goal.getString("title")
                            + (task == null
                                ? ""
                                : "\n"
                                    + (task.optBoolean("enabled") ? "已开启" : "已停用")
                                    + " · 已启动 "
                                    + task.optInt("dispatchCount")
                                    + " / "
                                    + task.optInt("maxRuns")
                                    + " 轮");
                  }
                  pairedUi(
                      client,
                      () -> {
                        status.setText(titles.length == 0 ? "还没有长期目标" : "");
                        if (titles.length > 0)
                          new AlertDialog.Builder(this)
                              .setTitle("选择目标")
                              .setItems(
                                  titles,
                                  (d, index) -> manageGoal(client, list.optJSONObject(index)))
                              .setNegativeButton("关闭", null)
                              .show();
                      });
                }));
    TextView approvals = button("处理待审批请求", () -> {});
    approvals.setOnClickListener(
        v ->
            work(
                v,
                "正在读取待确认事项…",
                () -> {
                  AgentClient client = device();
                  String path =
                      "/v1/state?compact=1"
                          + (target == null || target.isEmpty()
                              ? ""
                              : "&conversationId=" + Uri.encode(target));
                  JSONObject snapshot = client.call(path, null);
                  JSONArray inputs = snapshot.optJSONArray("inputs");
                  String selected = snapshot.getJSONObject("conversation").getString("id");
                  pairedUi(
                      client,
                      () -> {
                        if (inputs == null || inputs.length() == 0) {
                          status.setText("当前没有待处理的请求，或此设备缺少审批权限");
                          return;
                        }
                        status.setText("");
                        if (!snapshot.optBoolean("compact")) {
                          showDecision(v, client, inputs);
                          return;
                        }
                        String[] labels = new String[inputs.length()];
                        for (int i = 0; i < labels.length; i++) {
                          JSONObject item = inputs.optJSONObject(i);
                          labels[i] =
                              (i + 1)
                                  + " · "
                                  + ("question".equals(item.optString("kind")) ? "补充信息" : "操作审批")
                                  + " · "
                                  + MobileForms.limit(item.optString("id"), 8);
                        }
                        new AlertDialog.Builder(this)
                            .setTitle("选择事项以核对完整请求")
                            .setItems(
                                labels,
                                (dialog, index) ->
                                    loadDecision(v, client, selected, inputs.optJSONObject(index)))
                            .setNegativeButton("取消", null)
                            .show();
                      });
                }));
    for (var page : pages.entrySet()) {
      StringBuilder keys = new StringBuilder(keywords.get(page.getKey()));
      LinearLayout body = page.getValue();
      for (int i = 0; i < body.getChildCount(); i++) {
        View row = body.getChildAt(i);
        if (row instanceof TextView t && !(row instanceof EditText))
          keys.append(" ").append(t.getText());
      }
      keywords.put(page.getKey(), keys.toString());
    }
    content = categories;
    empty = note("没有找到相关设置，请换个关键词");
    empty.setVisibility(View.GONE);
    watch(
        search,
        query -> {
          int matches = 0;
          for (var item : entries.entrySet()) {
            boolean found = MobileForms.contains(keywords.get(item.getKey()), query);
            item.getValue().setVisibility(found ? View.VISIBLE : View.GONE);
            if (found) matches++;
          }
          empty.setVisibility(matches == 0 ? View.VISIBLE : View.GONE);
        });
    if (state != null) search.setText(state.getString("search", ""));
    showPage(state == null ? getIntent().getStringExtra("page") : state.getString("page"));
    handleCommand(getIntent());
    if (state == null && getIntent().getBooleanExtra("pickFile", false)) {
      getIntent().removeExtra("pickFile");
      showPage("文件与相册");
      pickFile(getIntent().getBooleanExtra("photos", false));
    }
  }

  void pickFile(boolean photos) {
    if (!paired() || !sameDevice()) {
      status.setText("请先配对电脑");
      return;
    }
    try {
      pickerKey = selection.session() + ":" + target;
      startActivityForResult(
          new Intent(Intent.ACTION_OPEN_DOCUMENT)
              .setType(photos ? "image/*" : "*/*")
              .addCategory(Intent.CATEGORY_OPENABLE),
          11);
    } catch (ActivityNotFoundException e) {
      pickerKey = null;
      status.setText("此设备无法打开文件选择器");
    }
  }

  void manageGoal(AgentClient client, JSONObject goal) {
    String[] actions = {"暂停后续执行", "恢复执行", "现在检查"};
    new AlertDialog.Builder(this)
        .setTitle(goal.optString("title"))
        .setItems(
            actions,
            (dialog, action) ->
                new AlertDialog.Builder(this)
                    .setTitle(actions[action] + "？")
                    .setMessage(goal.optString("objective") + "\n\n" + origin)
                    .setNegativeButton("取消", null)
                    .setPositiveButton(
                        "确认",
                        (d, w) ->
                            work(
                                null,
                                "正在提交目标操作…",
                                () -> {
                                  if (!client.matchesCurrent())
                                    throw new FeedbackError("设备已切换，请重新打开设置");
                                  client.call(
                                      "/v1/goals/" + Uri.encode(goal.getString("id")) + "/action",
                                      new JSONObject()
                                          .put(
                                              "action",
                                              new String[] {"pause", "resume", "wake"}[action])
                                          .put("eventId", UUID.randomUUID().toString()));
                                  pairedUi(client, () -> status.setText("目标已更新"));
                                }))
                    .show())
        .setNegativeButton("关闭", null)
        .show();
  }

  void todos() {
    try {
      JSONArray items = PhoneActions.todos(this);
      String[] names = new String[items.length()];
      boolean[] done = new boolean[items.length()];
      for (int i = 0; i < names.length; i++) {
        names[i] = items.getJSONObject(i).optString("title");
        done[i] = items.getJSONObject(i).optBoolean("done");
      }
      new AlertDialog.Builder(this)
          .setTitle(names.length == 0 ? "暂无待办，点新增开始" : "本机待办")
          .setMultiChoiceItems(
              names,
              done,
              (d, which, checked) -> {
                try {
                  String id = items.getJSONObject(which).getString("id");
                  work(
                      () -> {
                        try {
                          PhoneActions.setTodo(this, id, checked);
                        } catch (Exception e) {
                          ui(
                              () -> {
                                d.dismiss();
                                status.setText("未能确认待办状态，请重新查看");
                              });
                        }
                      });
                } catch (JSONException missing) {
                  d.dismiss();
                  status.setText("此待办缺少编号，未修改");
                }
              })
          .setPositiveButton("完成", null)
          .setNeutralButton(
              "新增",
              (d, w) -> {
                EditText title = new EditText(this);
                title.setHint("要做什么？");
                new AlertDialog.Builder(this)
                    .setTitle("新增待办")
                    .setView(title)
                    .setNegativeButton("取消", null)
                    .setPositiveButton(
                        "保存",
                        (x, y) -> {
                          try {
                            PhoneActions.run(
                                this,
                                new JSONObject()
                                    .put("id", UUID.randomUUID().toString())
                                    .put("capability", "todo.create")
                                    .put(
                                        "args",
                                        new JSONObject().put("title", title.getText().toString()))
                                    .put("expiresAt", System.currentTimeMillis() + 60000));
                            todos();
                          } catch (Exception e) {
                            status.setText("请填写待办内容");
                          }
                        })
                    .show();
              })
          .show();
    } catch (Exception e) {
      status.setText("无法读取本机待办");
    }
  }

  @Override
  protected void onNewIntent(Intent intent) {
    super.onNewIntent(intent);
    handleCommand(intent);
  }

  Uri folder() {
    return Uri.parse(getSharedPreferences("files", 0).getString("tree", ""));
  }

  void updateFolder() {
    Uri current = folder();
    int flags = PhoneActions.folderFlags(this, current);
    boolean writable = (flags & Intent.FLAG_GRANT_WRITE_URI_PERMISSION) != 0;
    boolean readable = (flags & Intent.FLAG_GRANT_READ_URI_PERMISSION) != 0;
    removeFolder.setVisibility(Uri.EMPTY.equals(current) ? View.GONE : View.VISIBLE);
    String access = readable ? (writable ? "可读写" : "只读") : "授权失效，请重新选择";
    folderSummary.setText(
        Uri.EMPTY.equals(current) ? "尚未授权目录" : access + " · " + current.getLastPathSegment());
  }

  void releaseFolder(Uri tree) {
    int flags = PhoneActions.folderFlags(this, tree);
    if (flags != 0) getContentResolver().releasePersistableUriPermission(tree, flags);
  }

  void forgetFolder() {
    Uri tree = folder();
    new AlertDialog.Builder(this)
        .setTitle("取消目录授权？")
        .setMessage(tree.getLastPathSegment() + "\n\n助手将无法再访问该目录。原有文件会保留。")
        .setNegativeButton("取消", null)
        .setPositiveButton(
            "取消授权",
            (d, w) -> {
              if (!folder().equals(tree)) return;
              try {
                releaseFolder(tree);
                getSharedPreferences("files", 0).edit().remove("tree").apply();
                updateFolder();
                status.setText("已取消目录授权");
              } catch (RuntimeException e) {
                status.setText("未能取消目录授权，请在系统设置中检查");
              }
            })
        .show();
  }

  @Override
  protected void onActivityResult(int request, int result, Intent data) {
    super.onActivityResult(request, result, data);
    if (request == 11) {
      String selectedFor = pickerKey;
      pickerKey = null;
      if (!sameDevice() || !(selection.session() + ":" + target).equals(selectedFor)) {
        status.setText("配对设备或会话已变更，请重新选择文件");
        return;
      }
    }
    if (result != RESULT_OK || data == null || data.getData() == null) return;
    Uri uri = data.getData();
    if (request == 10) {
      try {
        Uri previous = folder();
        int flags =
            data.getFlags()
                & (Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
        if ((flags & Intent.FLAG_GRANT_READ_URI_PERMISSION) == 0
            || !android.provider.DocumentsContract.isTreeUri(uri))
          throw new FeedbackError("无法取得目录读取权限");
        getContentResolver().takePersistableUriPermission(uri, flags);
        if (!uri.equals(previous)) {
          try {
            releaseFolder(previous);
          } catch (RuntimeException failure) {
            releaseFolder(uri);
            throw new FeedbackError("未能取消原目录的授权，请在系统设置中检查");
          }
        }
        getSharedPreferences("files", 0).edit().putString("tree", uri.toString()).apply();
        updateFolder();
        status.setText("已更新目录授权");
      } catch (Exception e) {
        status.setText(errorMessage(e));
      }
    } else if (request == 11)
      work(
          null,
          "正在上传附件…",
          () -> {
            AgentClient client = device();
            String name = "attachment.bin";
            try (var cursor =
                getContentResolver().query(uri, new String[] {"_display_name"}, null, null, null)) {
              if (cursor != null && cursor.moveToFirst()) name = cursor.getString(0);
            }
            try (var input = getContentResolver().openInputStream(uri)) {
              uploadFile(client, name, input);
            }
          });
  }

  void uploadFile(AgentClient client, String name, java.io.InputStream input) throws Exception {
    if (input == null) throw new FeedbackError("无法读取文件");
    String conversation = target;
    if (conversation == null || conversation.isEmpty()) {
      conversation =
          client.call("/v1/state?compact=1", null).getJSONObject("conversation").getString("id");
    }
    String key = PairedOutbox.key(client.frozenBase, client.frozenPair, conversation);
    SharedPreferences files = getSharedPreferences("chat-attachments", 0);
    if (new JSONArray(files.getString(key, "[]")).length() >= 4)
      throw new FeedbackError("每条消息最多 4 个附件，请返回聊天移除部分附件");
    java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
    byte[] chunk = new byte[8192];
    int n;
    while ((n = input.read(chunk)) != -1) {
      if (out.size() + n > 6 * 1024 * 1024) throw new FeedbackError("手机上传上限为 6 MB，请分段录音或在电脑导入较大文件");
      out.write(chunk, 0, n);
    }
    if (out.size() == 0) throw new FeedbackError("无法上传空文件");
    if (!client.matchesCurrent() || Thread.currentThread().isInterrupted())
      throw new FeedbackError("设备已切换或界面已关闭，未上传文件");
    String display = MobileForms.attachmentName(name);
    JSONObject attachment =
        client.call(
            "/v1/attachments",
            new JSONObject()
                .put("conversationId", conversation)
                .put("name", display)
                .put(
                    "base64",
                    android.util.Base64.encodeToString(
                        out.toByteArray(), android.util.Base64.NO_WRAP)));
    synchronized (AgentClient.PAIR_LOCK) {
      if (!client.matchesCurrent()) throw new FeedbackError("设备已切换，请在原电脑会话核对上传结果");
      JSONArray selected = new JSONArray(files.getString(key, "[]"));
      if (selected.length() >= 4) throw new FeedbackError("附件选择已满，已上传的文件请在电脑会话中查看");
      selected.put(new JSONObject().put("id", attachment.getString("id")).put("name", display));
      if (!files.edit().putString(key, selected.toString()).commit())
        throw new FeedbackError("文件已上传，本机未能保存附件选择，请先在电脑核对");
    }
    pairedUi(
        client,
        () -> {
          Toast.makeText(this, "附件已添加，可在电脑会话中继续提问", Toast.LENGTH_SHORT).show();
          finish();
        });
  }

  boolean canAnswer(SharedPreferences records, String key, String raw, JSONObject command) {
    return sameDevice()
        && DotService.active
        && selection.owns(command)
        && key.equals(command.optString("id"))
        && !command.optString("capability").startsWith("screen.")
        && PairScope.available(
            command,
            PhoneActions.capabilities(this),
            PhoneControl.active(),
            System.currentTimeMillis())
        && records.contains("started:" + key)
        && !records.contains("done:" + key)
        && raw.equals(records.getString("pending:" + key, null));
  }

  void handleCommand(Intent intent) {
    String key = intent.getStringExtra("commandId");
    if (!PairScope.validId(key) || !sameDevice()) return;
    SharedPreferences records = getSharedPreferences(selection.journal(), 0);
    String raw = records.getString("pending:" + key, null);
    if (raw == null) return;
    try {
      JSONObject command = new JSONObject(raw);
      if (!canAnswer(records, key, raw, command)) {
        status.setText("设备或权限已变更、请求已过期或已处理");
        return;
      }
      new AlertDialog.Builder(this)
          .setTitle("手机操作请求")
          .setMessage(
              origin
                  + "\n\n"
                  + command.getString("capability")
                  + "\n"
                  + command.getJSONObject("args").toString(2))
          .setNegativeButton(
              "拒绝",
              (d, w) -> {
                synchronized (AgentClient.PAIR_LOCK) {
                  if (canAnswer(records, key, raw, command))
                    DotService.finish(this, key, "failed", "User declined");
                }
              })
          .setPositiveButton(
              "仅执行本次",
              (d, w) ->
                  work(
                      null,
                      "正在核对请求…",
                      () -> {
                        AgentClient client = device();
                        client.call("/v1/state?compact=1", null);
                        pairedUi(
                            client,
                            () -> {
                              synchronized (AgentClient.PAIR_LOCK) {
                                if (!client.matchesCurrent()
                                    || !canAnswer(records, key, raw, command)) {
                                  status.setText("控制已停止、请求已过期或已处理");
                                  return;
                                }
                                if (!records.edit().remove("pending:" + key).commit()) {
                                  status.setText("无法保存处理状态，未执行操作");
                                  return;
                                }
                                try {
                                  Object result = PhoneActions.run(this, command);
                                  DotService.finish(this, key, "completed", result);
                                  status.setText("已处理，请在打开的应用中核对结果");
                                } catch (Exception e) {
                                  DotService.finish(
                                      this, key, "unknown", "Check the phone before retrying.");
                                  status.setText("结果尚未核实，请检查后再决定后续操作");
                                }
                              }
                            });
                      }))
          .show();
    } catch (Exception e) {
      status.setText("无法读取此操作请求");
    }
  }

  EditText count(LinearLayout fields, String label, String value) {
    fields.addView(ChatUi.label(this, label, 14, muted));
    EditText field = field(fields, label, value);
    field.setSingleLine(true);
    field.setInputType(InputType.TYPE_CLASS_NUMBER);
    return field;
  }

  int number(EditText field, int upper) {
    try {
      return MobileForms.number(field.getText().toString(), upper);
    } catch (IllegalArgumentException e) {
      field.setError(e.getMessage());
      field.requestFocus();
      throw e;
    }
  }

  void goalDialog() {
    if (!paired() || !sameDevice()) {
      showPage("设备与连接");
      status.setText("长期目标需要连接电脑");
      return;
    }
    LinearLayout fields = vertical();
    fields.addView(ChatUi.label(this, "在配对电脑的主会话执行，轮数与截止时间先达到的限制生效。", 14, muted));
    EditText objective = field(fields, "希望助手持续完成什么？", "");
    EditText success = field(fields, "达到哪些条件才算完成？", "");
    objective.setMinLines(2);
    success.setMinLines(2);
    EditText minutes = count(fields, "检查间隔（分钟）", "30");
    EditText runs = count(fields, "最多启动轮数", "24");
    EditText hours = count(fields, "截止时长（小时）", "24");
    AlertDialog dialog =
        new AlertDialog.Builder(this)
            .setTitle("新增长期目标")
            .setView(form(fields))
            .setNegativeButton("取消", null)
            .setPositiveButton("启动", null)
            .create();
    dialog.setOnShowListener(
        ignored ->
            dialog
                .getButton(AlertDialog.BUTTON_POSITIVE)
                .setOnClickListener(
                    v -> {
                      String o = objective.getText().toString().trim(),
                          s = success.getText().toString().trim();
                      if (o.isEmpty() || o.length() > 6000) {
                        objective.setError("请填写 1 至 6000 字的目标");
                        objective.requestFocus();
                        return;
                      }
                      if (s.isEmpty() || s.length() > 2000) {
                        success.setError("请填写 1 至 2000 字的完成条件");
                        success.requestFocus();
                        return;
                      }
                      try {
                        long interval = number(minutes, 43200) * 60000L;
                        int max = number(runs, 1000);
                        long end = System.currentTimeMillis() + number(hours, 8784) * 3600000L;
                        dialog.dismiss();
                        work(
                            null,
                            "正在新建目标…",
                            () -> {
                              AgentClient client = device();
                              client.call(
                                  "/v1/goals",
                                  new JSONObject()
                                      .put("title", MobileForms.limit(o, 100))
                                      .put("objective", o)
                                      .put("success", s)
                                      .put("intervalMs", interval)
                                      .put("maxRuns", max)
                                      .put("endAt", end));
                              pairedUi(client, () -> status.setText("目标已创建，可在管理长期目标中查看"));
                            });
                      } catch (IllegalArgumentException e) {
                        // Individual fields retain their values and show the allowed range.
                      }
                    }));
    dialog.show();
  }

  void startResident() {
    if (!sameDevice() || !paired()) return;
    if (PhoneControl.active()) {
      status.setText("请先停止手机控制会话，再启动电脑常驻连接");
      return;
    }
    try {
      startForegroundService(DotService.startIntent(this));
      status.setText("已请求启动常驻连接，通知栏可随时停止");
    } catch (RuntimeException denied) {
      status.setText("未能启动，请检查通知权限和后台限制后重试");
    }
  }

  @Override
  public void onRequestPermissionsResult(int request, String[] permissions, int[] grants) {
    super.onRequestPermissionsResult(request, permissions, grants);
    boolean allowed = grants.length > 0;
    for (int grant : grants) allowed &= grant == PackageManager.PERMISSION_GRANTED;
    if (request == 71 && allowed) startResident();
    else if (allowed) status.setText(request == 6 || request == 1 ? "已授权，请再次点击开始录音" : "已授权");
    else status.setText("部分权限未授予，可在系统设置中按需调整");
  }

  @Override
  protected void onResume() {
    super.onResume();
    updateSummary();
    updateFolder();
    screenPermission.setText(
        ScreenService.instance == null ? "Amadeus 无障碍服务未连接" : "Amadeus 无障碍服务已连接");
    if (getIntent().getBooleanExtra("newGoal", false)) {
      getIntent().removeExtra("newGoal");
      showPage("目标与审批");
      goalDialog();
    }
  }
}
