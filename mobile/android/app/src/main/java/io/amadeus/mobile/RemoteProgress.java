package io.amadeus.mobile;

import android.app.AlertDialog;
import android.content.res.Configuration;
import android.graphics.Typeface;
import android.net.Uri;
import android.view.Gravity;
import android.view.WindowManager;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import java.util.ArrayList;
import org.json.*;

// Only show data from the selected pairing and conversation. No decision or send is
// retried by this UI after the device goes offline.
final class RemoteProgress {
  final MainActivity a;
  final int generation;
  final String chat;
  final AgentClient client;

  RemoteProgress(MainActivity a, AgentClient client) {
    this.a = a;
    this.client = client;
    generation = a.selectionGeneration;
    chat = a.conversationId;
  }

  boolean valid() {
    return !a.isDestroyed()
        && !a.isFinishing()
        && a.visible
        && !a.localMode
        && a.selectionGeneration == generation
        && chat.equals(a.conversationId)
        && client.matchesCurrent();
  }

  String path(String endpoint) {
    return "/v1/" + endpoint + "?conversationId=" + Uri.encode(chat);
  }

  interface Display {
    void accept(JSONObject value);
  }

  void read(String url, Display show) {
    if (!valid()) return;
    a.work(
        () -> {
          if (!client.matchesCurrent() || generation != a.selectionGeneration) return;
          JSONObject result = client.call(url, null);
          a.runOnUiThread(
              () -> {
                if (valid()) show.accept(result);
              });
        });
  }

  void display(AlertDialog.Builder builder) {
    if (!valid()) return;
    display(builder.create());
  }

  private void display(AlertDialog dialog) {
    if (!valid()) return;
    if (dialog.getWindow() != null) {
      dialog.getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
      dialog.getWindow().setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
    }
    dialog.show();
  }

  void approvals(JSONArray items) {
    if (items.length() == 1) {
      pending(items.optJSONObject(0));
      return;
    }
    String[] labels = new String[items.length()];
    for (int i = 0; i < items.length(); i++) {
      JSONObject row = items.optJSONObject(i);
      labels[i] =
          (i + 1)
              + " · "
              + ("approval".equals(row.optString("kind")) ? "操作审批" : "补充信息")
              + " · "
              + row.optString("id").substring(0, Math.min(8, row.optString("id").length()));
    }
    display(
        new AlertDialog.Builder(a)
            .setTitle("选择要核对的事项")
            .setItems(labels, (d, i) -> pending(items.optJSONObject(i)))
            .setNegativeButton("关闭", null));
  }

  void pending(JSONObject item) {
    read(
        path("pending") + "&id=" + Uri.encode(item.optString("id")),
        v -> a.reviewInputs(v.optJSONArray("inputs")));
  }

  private TextView text(LinearLayout panel, String value, int size, int color, boolean bold) {
    TextView view = ChatUi.label(a, value, size, color);
    view.setLineSpacing(a.dp(3), 1);
    view.setPadding(0, a.dp(3), 0, a.dp(3));
    if (bold) view.setTypeface(Typeface.DEFAULT_BOLD);
    panel.addView(view, -1, -2);
    return view;
  }

  private LinearLayout panel() {
    LinearLayout panel = a.vertical();
    int inset = a.dp(a.getResources().getConfiguration().screenWidthDp < 380 ? 14 : 20);
    panel.setPadding(inset, a.dp(6), inset, a.dp(10));
    return panel;
  }

  private AlertDialog sheet(String title, LinearLayout panel, String cancel) {
    ScrollView scroll = new ScrollView(a);
    scroll.addView(panel);
    return new AlertDialog.Builder(a)
        .setTitle(title)
        .setView(scroll)
        .setNegativeButton(cancel, null)
        .create();
  }

  private void action(LinearLayout group, AlertDialog dialog, String title, Runnable click) {
    TextView button = ChatUi.action(a, title, a.accent);
    button.setFilterTouchesWhenObscured(true);
    button.setOnClickListener(
        v -> {
          if (!dialog.isShowing()) return;
          dialog.dismiss();
          if (valid()) click.run();
        });
    group.addView(button);
  }

  private static String taskState(JSONObject item) {
    return switch (item.optString("status")) {
      case "done" ->
          item.optBoolean("recheck") ? "待复核" : item.optBoolean("checked") ? "已核验" : "已提交";
      case "blocked" -> "受阻";
      case "running" -> "进行中";
      default -> "待处理";
    };
  }

  private static String runState(String value) {
    return switch (value) {
      case "queued" -> "排队中";
      case "running" -> "执行中";
      case "waiting_approval" -> "等待审批";
      case "waiting_children" -> "等待子任务";
      case "waiting_user" -> "等待答复";
      case "completed" -> "已结束";
      case "failed" -> "执行失败";
      case "interrupted" -> "已中断";
      default -> value;
    };
  }

  void open() {
    read(
        path("progress"),
        v -> {
          JSONArray tasks = v.optJSONArray("tasks"), held = v.optJSONArray("deferred");
          int count = tasks == null ? 0 : tasks.length();
          boolean previous = v.optBoolean("historical");
          LinearLayout panel = panel();
          AlertDialog dialog = sheet(previous ? "最近的历史计划" : "电脑任务进度", panel, "关闭");
          String status = runState(v.optString("status"));
          String termination = v.optString("termination");
          if (!status.isEmpty() || !termination.isEmpty()) {
            text(panel, status.isEmpty() ? "最近一轮" : "最近一轮 · " + status, 16, a.fg, true);
            if (!termination.isEmpty())
              text(panel, termination, 14, a.fg, false).setTextIsSelectable(true);
          }

          // Continuation always belongs to the latest run, even if the board is older.
          ReviewActions actions = new ReviewActions(a);
          if (held != null && held.length() > 0) {
            text(panel, "待核对的暂缓事项 · " + held.length(), 15, a.fg, true);
            if (v.optBoolean("canContinue"))
              action(
                  actions,
                  dialog,
                  "处理暂缓",
                  () -> decide(v.optString("runId"), held, 0, new JSONArray()));
          }
          action(actions, dialog, "分段阅读历史", () -> history(0));
          panel.addView(actions, -1, -2);
          if (count == 0) {
            text(panel, "暂无任务板", 15, a.fg, false);
          } else {
            int checked = 0, submitted = 0, review = 0, blocked = 0;
            for (int i = 0; i < count; i++) {
              switch (taskState(tasks.optJSONObject(i))) {
                case "已核验" -> checked++;
                case "已提交" -> submitted++;
                case "待复核" -> review++;
                case "受阻" -> blocked++;
              }
            }
            String version = v.has("revision") ? " · 版本 " + v.optInt("revision") : "";
            text(panel, (previous ? "历史任务板" : "本轮任务板") + version, 16, a.fg, true)
                .setAccessibilityHeading(true);
            String summary = "共 " + count + " 项 · 已核验 " + checked;
            if (submitted > 0) summary += " · 已提交 " + submitted;
            if (review > 0) summary += " · 待复核 " + review;
            if (blocked > 0) summary += " · 受阻 " + blocked;
            text(panel, summary, 14, a.fg, false);

            boolean dark =
                (a.getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK)
                    == Configuration.UI_MODE_NIGHT_YES;
            for (int i = 0; i < count; i++) {
              JSONObject item = tasks.optJSONObject(i);
              String state = taskState(item);
              int ink =
                  switch (state) {
                    case "已核验" -> dark ? 0xff72dfbe : 0xff006448;
                    case "待复核", "受阻" -> dark ? 0xffffc28a : 0xff8d4008;
                    case "进行中" -> dark ? 0xffabcafa : 0xff24569b;
                    default -> a.fg;
                  };
              LinearLayout row = a.vertical();
              row.setPadding(a.dp(12), a.dp(8), a.dp(12), a.dp(8));
              row.setBackground(ChatUi.rounded(a.surface, 12, a));
              text(row, (i + 1) + " · " + state, 14, ink, true);
              text(row, item.optString("title"), 15, a.fg, false);
              LinearLayout.LayoutParams gap = new LinearLayout.LayoutParams(-1, -2);
              gap.topMargin = a.dp(8);
              panel.addView(row, gap);
            }
          }
          display(dialog);
        });
  }

  void decide(String run, JSONArray items, int index, JSONArray decisions) {
    if (!valid()) return;
    if (index == items.length()) {
      display(
          new AlertDialog.Builder(a)
              .setTitle("提交并接续？")
              .setMessage("将启动新一轮，可能消耗模型额度。重新申请的操作仍需逐项审批，不会重放旧命令。")
              .setNegativeButton("取消", null)
              .setPositiveButton(
                  "提交",
                  (d, i) -> {
                    if (!valid()) return;
                    a.work(
                        () -> {
                          if (!client.matchesCurrent() || generation != a.selectionGeneration)
                            return;
                          client.call(
                              path("deferred"),
                              new JSONObject().put("runId", run).put("decisions", decisions));
                          a.runOnUiThread(
                              () -> {
                                if (valid()) a.refresh();
                              });
                        });
                  }));
      return;
    }
    JSONObject row = items.optJSONObject(index);
    boolean question = "question".equals(row.optString("kind"));
    LinearLayout panel = panel();
    text(panel, row.optString("label"), 16, a.fg, true);
    text(panel, "仅决定是否重新申请或跳过。完整操作请在新审批中核对。", 14, a.fg, false);
    EditText note = new EditText(a);
    note.setHint(question ? "填写答复" : "可选限制");
    note.setMinLines(2);
    note.setMaxLines(6);
    note.setGravity(Gravity.START | Gravity.TOP);
    note.setTextSize(16);
    note.setTextColor(a.fg);
    panel.addView(note, -1, -2);
    AlertDialog dialog = sheet("暂缓事项 " + (index + 1) + " / " + items.length(), panel, "全部取消");
    ReviewActions actions = new ReviewActions(a);
    action(actions, dialog, "跳过", () -> choice(run, items, index, decisions, "skip", ""));
    action(
        actions,
        dialog,
        question ? "答复" : "重新申请",
        () ->
            choice(
                run,
                items,
                index,
                decisions,
                question ? "answer" : "review",
                note.getText().toString().trim()));
    panel.addView(actions, -1, -2);
    display(dialog);
  }

  void choice(
      String run, JSONArray items, int index, JSONArray decisions, String action, String note) {
    if (!valid()) return;
    if (note.length() > 1000 || (action.equals("answer") && note.isEmpty())) {
      a.notice("请重新填写有效内容，尚未提交");
      return;
    }
    try {
      decisions.put(
          new JSONObject()
              .put("inputId", items.getJSONObject(index).getString("id"))
              .put("action", action)
              .put("note", note));
      decide(run, items, index + 1, decisions);
    } catch (JSONException e) {
      a.notice("请刷新后重试");
    }
  }

  void history(long before) {
    read(
        path("history") + "&before=" + before,
        v -> {
          JSONArray events = v.optJSONArray("events");
          if (events == null || events.length() == 0) {
            a.notice("没有更早的消息");
            return;
          }
          ArrayList<String> labels = new ArrayList<>();
          for (int i = events.length() - 1; i >= 0; i--) {
            JSONObject e = events.optJSONObject(i);
            String text = e.optJSONObject("data").optString("text");
            labels.add(
                ("user.message".equals(e.optString("type")) ? "我 · " : "Amadeus · ")
                    + text.substring(
                        0,
                        text.offsetByCodePoints(
                            0, Math.min(52, text.codePointCount(0, text.length())))));
          }
          AlertDialog.Builder list =
              new AlertDialog.Builder(a)
                  .setTitle("按时间倒序")
                  .setItems(
                      labels.toArray(new String[0]),
                      (d, i) ->
                          detail(
                              events.optJSONObject(events.length() - 1 - i).optLong("id"),
                              0,
                              before))
                  .setNegativeButton("关闭", null);
          if (v.optLong("before") > 0)
            list.setPositiveButton("更早", (d, i) -> history(v.optLong("before")));
          display(list);
        });
  }

  void detail(long id, long offset, long before) {
    read(
        path("history/text") + "&id=" + id + "&offset=" + offset,
        v -> {
          LinearLayout panel = panel();
          AlertDialog dialog = sheet("消息 · 第 " + (offset / 8192 + 1) + " 段", panel, "关闭");
          ReviewActions actions = new ReviewActions(a);
          if (offset > 0)
            action(actions, dialog, "上一段", () -> detail(id, Math.max(0, offset - 8192), before));
          action(actions, dialog, "返回列表", () -> history(before));
          if (v.optLong("next") > 0)
            action(actions, dialog, "下一段", () -> detail(id, v.optLong("next"), before));
          panel.addView(actions, -1, -2);
          text(panel, v.optString("text"), 16, a.fg, false).setTextIsSelectable(true);
          display(dialog);
        });
  }
}
