package io.amadeus.mobile;

import android.app.*;
import android.content.res.Configuration;
import android.graphics.Typeface;
import android.text.*;
import android.view.*;
import android.widget.*;
import java.util.*;
import org.json.*;

/** Explicitly decide one pending request. Viewing or closing never sends a response. */
final class ApprovalSheet {
  interface Reply {
    void reply(JSONObject item, boolean allow, String answer);
  }

  static void show(Activity activity, JSONArray inputs, Reply reply) {
    if (activity.isFinishing() || activity.isDestroyed()) return;
    List<ApprovalText> items = new ArrayList<>();
    if (inputs != null)
      for (int i = 0; i < inputs.length(); i++) {
        ApprovalText input = ApprovalText.pending(inputs.optJSONObject(i));
        if (input != null) items.add(input);
      }
    if (items.isEmpty()) {
      Toast.makeText(activity, "没有可处理的请求，请刷新或前往电脑核对", Toast.LENGTH_SHORT).show();
      return;
    }
    new ApprovalSheet(activity, items, reply).open();
  }

  private final Activity activity;
  private final List<ApprovalText> items;
  private final Reply submit;
  private final int fg, accent, warning, surface;

  private ApprovalSheet(Activity activity, List<ApprovalText> items, Reply submit) {
    this.activity = activity;
    this.items = items;
    this.submit = submit;
    boolean dark =
        (activity.getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK)
            == Configuration.UI_MODE_NIGHT_YES;
    fg = dark ? 0xffeeedf7 : 0xff262536;
    accent = dark ? 0xffbdb5ff : 0xff5046b4;
    warning = dark ? 0xffffc298 : 0xff91400a;
    surface = dark ? 0xff282835 : 0xfff1f2f8;
  }

  private int dp(int n) {
    return ChatUi.dp(activity, n);
  }

  private void display(AlertDialog dialog) {
    if (activity.isFinishing() || activity.isDestroyed()) return;
    // Requests can include host paths, script arguments and private media descriptions.
    Window window = dialog.getWindow();
    if (window != null) window.addFlags(WindowManager.LayoutParams.FLAG_SECURE);
    dialog.show();
  }

  private void open() {
    if (items.size() == 1) {
      detail(items.get(0));
      return;
    }
    ArrayAdapter<ApprovalText> rows =
        new ArrayAdapter<>(activity, android.R.layout.simple_list_item_1, items) {
          @Override
          public View getView(int i, View convertView, ViewGroup parent) {
            ApprovalText item = items.get(i);
            TextView row = ChatUi.label(activity, "", 16, fg);
            row.setPadding(dp(22), dp(14), dp(22), dp(14));
            row.setLineSpacing(dp(4), 1);
            String heading = (i + 1) + " · " + item.title();
            if (!item.risk().isEmpty()) heading += "  ·  " + item.risk();
            row.setText(heading + "\n" + shortText(item.summary(), 128));
            row.setMaxLines(4);
            row.setEllipsize(TextUtils.TruncateAt.END);
            return row;
          }
        };
    display(
        new AlertDialog.Builder(activity)
            .setTitle("待处理 · " + items.size())
            .setAdapter(rows, (d, index) -> detail(items.get(index)))
            .setNegativeButton("关闭", null)
            .create());
  }

  private static String shortText(String text, int max) {
    return text.length() <= max ? text : text.substring(0, MessageText.next(text, 0, max)) + "…";
  }

  private TextView line(LinearLayout panel, String value, int color, boolean mono) {
    TextView t = ChatUi.label(activity, value, mono ? 14 : 15, color);
    t.setLineSpacing(dp(3), 1);
    t.setTextIsSelectable(true);
    t.setPadding(mono ? dp(10) : 0, dp(8), mono ? dp(10) : 0, dp(8));
    if (mono) {
      t.setTypeface(Typeface.MONOSPACE);
      t.setTextDirection(View.TEXT_DIRECTION_LTR);
      t.setBackground(ChatUi.rounded(surface, 12, activity));
    }
    panel.addView(t);
    return t;
  }

  private void field(LinearLayout panel, String label, String value) {
    if (value.isEmpty()) return;
    TextView header = line(panel, label, accent, false);
    header.setTypeface(Typeface.DEFAULT_BOLD);
    header.setAccessibilityHeading(true);
    line(panel, value, fg, true);
  }

  private void details(LinearLayout panel, JSONObject payload) {
    TextView expand = ChatUi.action(activity, "查看完整操作参数", accent);
    panel.addView(expand);
    LinearLayout content = new LinearLayout(activity);
    content.setOrientation(LinearLayout.VERTICAL);
    content.setVisibility(View.GONE);
    panel.addView(content);
    expand.setOnClickListener(
        v -> {
          if (content.getChildCount() == 0) {
            String json;
            try {
              json = payload.toString(2);
            } catch (JSONException e) {
              json = payload.toString();
            }
            if (json == null) json = "无法显示参数，请前往电脑核对。";
            final String full = json;
            ArrayList<Integer> offsets = new ArrayList<>();
            offsets.add(0);
            for (int i = 0; i < full.length(); ) {
              i = MessageText.next(full, i, 5000);
              offsets.add(i);
            }
            if (offsets.size() == 1) offsets.add(0);
            TextView raw = line(content, full.substring(0, offsets.get(1)), fg, true);
            if (offsets.size() > 2) {
              LinearLayout controls = new LinearLayout(activity);
              TextView before = ChatUi.action(activity, "上一段", accent),
                  after = ChatUi.action(activity, "下一段", accent);
              TextView count = ChatUi.label(activity, "", 13, fg);
              count.setGravity(Gravity.CENTER);
              controls.addView(before);
              controls.addView(count, new LinearLayout.LayoutParams(0, -2, 1));
              controls.addView(after);
              content.addView(controls, 0);
              int[] page = {0};
              Runnable update =
                  () -> {
                    int at = page[0];
                    before.setEnabled(at > 0);
                    after.setEnabled(at < offsets.size() - 2);
                    before.setAlpha(before.isEnabled() ? 1 : .4f);
                    after.setAlpha(after.isEnabled() ? 1 : .4f);
                    count.setText((at + 1) + " / " + (offsets.size() - 1));
                    raw.setText(full.substring(offsets.get(at), offsets.get(at + 1)));
                  };
              before.setOnClickListener(
                  x -> {
                    page[0]--;
                    update.run();
                  });
              after.setOnClickListener(
                  x -> {
                    page[0]++;
                    update.run();
                  });
              update.run();
            }
          }
          boolean opening = content.getVisibility() != View.VISIBLE;
          content.setVisibility(opening ? View.VISIBLE : View.GONE);
          expand.setText(opening ? "收起完整操作参数" : "查看完整操作参数");
        });
  }

  private EditText ask(LinearLayout panel, ApprovalText item) {
    line(panel, item.summary(), fg, false);
    EditText answer = new EditText(activity);
    answer.setHint("填写回答，也可选择后修改");
    answer.setMaxLines(8);
    answer.setMinLines(2);
    answer.setTextSize(16);
    answer.setTextColor(fg);
    answer.setFilters(new InputFilter[] {new InputFilter.LengthFilter(10000)});
    answer.setPadding(dp(12), dp(10), dp(12), dp(10));
    answer.setBackground(ChatUi.rounded(surface, 14, activity));
    for (String choice : item.choices()) {
      TextView option = ChatUi.action(activity, choice, accent);
      option.setGravity(Gravity.START | Gravity.CENTER_VERTICAL);
      option.setOnClickListener(
          v -> {
            answer.setText(choice);
            answer.setSelection(choice.length());
            answer.requestFocus();
          });
      panel.addView(option);
    }
    panel.addView(answer);
    return answer;
  }

  private void operation(LinearLayout panel, ApprovalText item) {
    JSONObject p = item.payload;
    if (item.kind == ApprovalText.Kind.VERIFY) {
      line(panel, "只记录你已核实的结果。不会执行操作，也不会授权重试。", accent, false);
      field(panel, "操作编号", ApprovalText.field(p, "effectId"));
      field(panel, "工具", ApprovalText.field(p, "tool"));
      field(panel, "请对照实际结果核实依据", ApprovalText.field(p, "evidence"));
    } else {
      if (item.kind == ApprovalText.Kind.PLAN) {
        line(panel, "仅同意当前版本的计划，后续操作仍按原权限审核。", accent, false);
        line(panel, item.planSummary(), fg, false);
      } else {
        TextView badge = line(panel, item.risk(), warning, false);
        badge.setTypeface(Typeface.DEFAULT_BOLD);
        line(panel, "审批只针对本次操作，不会记住授权。审核提示不保证安全。", fg, false);
      }
      String reason = ApprovalText.field(p, "reason");
      if (!reason.isEmpty()) line(panel, reason, fg, false);
      if (item.kind != ApprovalText.Kind.PLAN) field(panel, "命令", ApprovalText.field(p, "command"));
      field(panel, "目标路径", ApprovalText.field(p, "path"));
      field(panel, "工作目录或服务", ApprovalText.field(p, "cwd"));
      field(panel, "执行后端", ApprovalText.field(p, "backend"));
      field(panel, "工具", ApprovalText.field(p, "tool"));
      field(panel, "设备", ApprovalText.field(p, "deviceId"));
      field(panel, "设备操作", ApprovalText.field(p, "capability"));
      field(panel, "任务名称", ApprovalText.field(p, "name"));
      field(panel, "任务编号", ApprovalText.field(p, "id"));
      JSONArray files = p.optJSONArray("fileChanges");
      if (files == null) files = p.optJSONArray("files");
      if (files != null) {
        List<String> names = new ArrayList<>();
        for (int i = 0; i < Math.min(files.length(), 20); i++) {
          String path =
              files.opt(i) instanceof String s
                  ? s
                  : ApprovalText.field(files.optJSONObject(i), "path");
          if (!path.isEmpty()) names.add(path);
        }
        if (files.length() > 20) names.add("更多文件请展开完整操作参数");
        field(panel, "文件改动 · " + files.length() + " 项", String.join("\n", names));
      }
      String detail = item.reviewReason();
      if (!detail.isEmpty() && !detail.equals(reason)) field(panel, "自动审核意见", detail);
      String warnings = item.warnings();
      if (!warnings.isEmpty()) line(panel, warnings, warning, false);
    }
    details(panel, p);
    if (!item.canAccept()) line(panel, "缺少核对依据，请前往电脑查看。", warning, false);
  }

  private void detail(ApprovalText item) {
    ScrollView scroll = new ScrollView(activity);
    LinearLayout panel = new LinearLayout(activity);
    panel.setOrientation(LinearLayout.VERTICAL);
    panel.setPadding(dp(20), dp(6), dp(20), dp(10));
    scroll.addView(panel);
    boolean question = item.kind == ApprovalText.Kind.QUESTION,
        verify = item.kind == ApprovalText.Kind.VERIFY;
    EditText answer = question ? ask(panel, item) : null;
    if (!question) operation(panel, item);
    AlertDialog dialog =
        new AlertDialog.Builder(activity)
            .setTitle(item.title())
            .setView(scroll)
            .setNegativeButton(
                items.size() > 1 ? "返回列表" : "关闭",
                (d, i) -> {
                  if (items.size() > 1) open();
                })
            .create();
    if (!question && item.canAccept()) {
      CheckBox checked = new CheckBox(activity);
      checked.setFilterTouchesWhenObscured(true);
      checked.setText(
          verify
              ? "我已对照实际结果核实以上依据"
              : item.kind == ApprovalText.Kind.PLAN ? "我已查看计划内容" : "我已核对本次操作的目标、参数和影响");
      checked.setTextColor(fg);
      checked.setMinHeight(dp(48));
      panel.addView(checked);
      TextView allow = accept(panel, dialog, item, null);
      allow.setEnabled(false);
      allow.setAlpha(.45f);
      checked.setOnCheckedChangeListener(
          (v, on) -> {
            allow.setEnabled(on);
            allow.setAlpha(on ? 1 : .45f);
          });
    } else if (question) accept(panel, dialog, item, answer);
    if (!question) {
      TextView deny =
          ChatUi.action(
              activity,
              verify ? "无法核实，保留待核对" : item.kind == ApprovalText.Kind.PLAN ? "不同意此计划" : "拒绝执行",
              warning);
      deny.setFilterTouchesWhenObscured(true);
      deny.setOnClickListener(v -> send(dialog, item, false, verify ? "无法核实结果，保留待核对。" : "拒绝本次请求。"));
      panel.addView(deny);
    }
    display(dialog);
  }

  private TextView accept(
      LinearLayout panel, AlertDialog dialog, ApprovalText item, EditText answer) {
    TextView allow = ChatUi.action(activity, item.acceptLabel(), accent);
    allow.setFilterTouchesWhenObscured(true);
    allow.setBackground(ChatUi.rounded(surface, 14, activity));
    allow.setOnClickListener(
        v -> {
          if (!item.canAccept() || !v.isEnabled()) return;
          if (answer != null && answer.getText().toString().trim().isEmpty()) {
            answer.setError("请选择或填写回答");
            answer.requestFocus();
            return;
          }
          String text =
              switch (item.kind) {
                case VERIFY -> "已核实结果，未授权重试。";
                case QUESTION -> answer.getText().toString();
                case PLAN -> "同意当前版本的计划。";
                case ACTION -> "仅本次允许所示操作。";
              };
          send(dialog, item, true, text);
        });
    panel.addView(allow);
    return allow;
  }

  private void send(AlertDialog dialog, ApprovalText item, boolean allow, String text) {
    if (!dialog.isShowing() || activity.isDestroyed() || activity.isFinishing()) return;
    dialog.dismiss();
    submit.reply(item.item, allow, text);
  }
}
