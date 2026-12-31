package io.amadeus.mobile;

import android.app.AlertDialog;
import android.net.Uri;
import android.view.WindowManager;
import android.widget.EditText;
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
    AlertDialog dialog = builder.create();
    if (dialog.getWindow() != null)
      dialog.getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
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

  void open() {
    read(
        path("progress"),
        v -> {
          StringBuilder lines = new StringBuilder();
          JSONArray tasks = v.optJSONArray("tasks"), held = v.optJSONArray("deferred");
          if (tasks != null)
            for (int i = 0; i < tasks.length(); i++) {
              JSONObject item = tasks.optJSONObject(i);
              String status =
                  switch (item.optString("status")) {
                    case "done" ->
                        item.optBoolean("recheck")
                            ? "待复核"
                            : item.optBoolean("checked") ? "已核验" : "已提交";
                    case "blocked" -> "受阻";
                    case "running" -> "进行中";
                    default -> "待处理";
                  };
              lines
                  .append(i + 1)
                  .append(". ")
                  .append(status)
                  .append(" · ")
                  .append(item.optString("title"))
                  .append("\n\n");
            }
          if (lines.length() == 0) lines.append("暂无任务板\n");
          if (!v.optString("termination").isEmpty())
            lines.append("\n最近一轮 · ").append(v.optString("termination"));
          if (held != null && held.length() > 0)
            lines.append("\n待核对的暂缓事项 · ").append(held.length());
          AlertDialog.Builder sheet =
              new AlertDialog.Builder(a)
                  .setTitle(v.optBoolean("historical") ? "最近的历史计划" : "电脑任务进度")
                  .setMessage(lines.toString())
                  .setPositiveButton("分段阅读历史", (d, i) -> history(0))
                  .setNegativeButton("关闭", null);
          if (held != null && held.length() > 0 && v.optBoolean("canContinue"))
            sheet.setNeutralButton(
                "处理暂缓", (d, i) -> decide(v.optString("runId"), held, 0, new JSONArray()));
          display(sheet);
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
    EditText note = new EditText(a);
    note.setHint(question ? "填写答复" : "可选限制");
    AlertDialog.Builder builder =
        new AlertDialog.Builder(a)
            .setTitle("暂缓事项 " + (index + 1) + " / " + items.length())
            .setMessage(row.optString("label") + "\n仅决定是否重新申请或跳过。完整操作请在新审批中核对。")
            .setView(note)
            .setNegativeButton("全部取消", null)
            .setNeutralButton("跳过", (d, i) -> choice(run, items, index, decisions, "skip", ""))
            .setPositiveButton(
                question ? "答复" : "重新申请",
                (d, i) ->
                    choice(
                        run,
                        items,
                        index,
                        decisions,
                        question ? "answer" : "review",
                        note.getText().toString().trim()));
    display(builder);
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
          AlertDialog.Builder sheet =
              new AlertDialog.Builder(a)
                  .setTitle("消息 · 第 " + (offset / 8192 + 1) + " 段")
                  .setMessage(v.optString("text"))
                  .setNegativeButton("返回列表", (d, i) -> history(before));
          if (v.optLong("next") > 0)
            sheet.setPositiveButton("下一段", (d, i) -> detail(id, v.optLong("next"), before));
          if (offset > 0)
            sheet.setNeutralButton("上一段", (d, i) -> detail(id, Math.max(0, offset - 8192), before));
          display(sheet);
        });
  }
}
