package io.amadeus.mobile;

import android.app.*;
import android.content.*;
import android.os.Bundle;
import android.text.*;
import android.view.*;
import android.view.inputmethod.EditorInfo;
import android.widget.*;
import java.util.*;
import org.json.*;

/** Local notebooks, project briefs and reusable assistant instructions. */
public class LibraryActivity extends MobileScreen {
  String collection;
  SharedPreferences library;
  LinearLayout list;
  EditText search;
  String singular;

  @Override
  public void onCreate(Bundle state) {
    super.onCreate(state);
    collection = getIntent().getStringExtra("collection");
    if (!"projects".equals(collection) && !"assistants".equals(collection)) collection = "notes";
    library = getSharedPreferences("library-" + collection, 0);
    singular = collection.equals("projects") ? "项目" : collection.equals("assistants") ? "助手" : "笔记";
    heading(
        collection.equals("projects")
            ? "手机项目"
            : collection.equals("assistants") ? "自定义助手" : "笔记与资料库",
        collection.equals("projects")
            ? "项目说明与对话保存在手机，可将说明带入手机独立聊天。"
            : "仅保存在这台手机。带入聊天后可以先修改，再决定是否发送。");
    primary("＋ 新建" + singular, () -> edit(null));
    search = oneLine(field("搜索名称或内容", ""), InputType.TYPE_TEXT_VARIATION_FILTER);
    search.setImeOptions(EditorInfo.IME_ACTION_SEARCH);
    search.setOnEditorActionListener(
        (v, id, event) -> {
          if (id != EditorInfo.IME_ACTION_SEARCH) return false;
          hideKeyboard();
          return true;
        });
    list = vertical();
    content.addView(list);
    if (state != null) search.setText(state.getString("filter", ""));
    watch(search, query -> render());
    render();
  }

  @Override
  protected void onSaveInstanceState(Bundle state) {
    state.putString("filter", search.getText().toString());
    super.onSaveInstanceState(state);
  }

  void render() {
    list.removeAllViews();
    String filter = search.getText().toString();
    List<JSONObject> rows = new ArrayList<>();
    int unreadable = 0;
    for (var entry : library.getAll().entrySet()) {
      try {
        JSONObject item = new JSONObject(String.valueOf(entry.getValue()));
        item.put("id", entry.getKey());
        if (MobileForms.contains(item.optString("name") + " " + item.optString("text"), filter))
          rows.add(item);
      } catch (JSONException e) {
        unreadable++;
      }
    }
    rows.sort(
        Comparator.<JSONObject>comparingLong(item -> item.optLong("updatedAt"))
            .reversed()
            .thenComparing(item -> item.optString("name"), String.CASE_INSENSITIVE_ORDER));
    feedback.setText(unreadable == 0 ? "" : unreadable + " 条内容无法读取，原记录已保留");
    if (rows.isEmpty()) {
      TextView hint =
          ChatUi.label(
              this,
              filter.trim().isEmpty() ? "还没有" + singular + "，点击上方按钮新建" : "没有符合条件的" + singular,
              15,
              muted);
      hint.setPadding(dp(8), dp(22), dp(8), dp(22));
      hint.setGravity(Gravity.CENTER);
      list.addView(hint);
    }
    for (JSONObject item : rows) {
      String id = item.optString("id");
      LinearLayout row = vertical();
      row.setBackground(ripple(surface));
      row.setFocusable(true);
      row.setPadding(dp(16), dp(15), dp(16), dp(15));
      row.addView(ChatUi.label(this, item.optString("name"), 17, fg));
      String snippet = MobileForms.limit(item.optString("text"), 160).trim();
      if (!snippet.isEmpty()) {
        TextView preview = ChatUi.label(this, snippet, 14, muted);
        preview.setPadding(0, dp(5), 0, 0);
        preview.setMaxLines(2);
        preview.setEllipsize(TextUtils.TruncateAt.END);
        row.addView(preview);
      }
      row.setOnClickListener(v -> edit(id));
      list.addView(row, rowSpacing());
    }
  }

  void edit(String id) {
    try {
      JSONObject item = id == null ? new JSONObject() : new JSONObject(library.getString(id, "{}"));
      LinearLayout fields = vertical();
      EditText name = field(fields, singular + "名称", item.optString("name"));
      name.setSingleLine(true);
      EditText text =
          field(
              fields,
              collection.equals("projects") ? "项目说明与上下文" : "内容或助手指令",
              item.optString("text"));
      text.setMinLines(4);
      text.setGravity(Gravity.TOP | Gravity.START);
      String key = id == null ? UUID.randomUUID().toString() : id;
      AlertDialog dialog =
          new AlertDialog.Builder(this)
              .setTitle((id == null ? "新建" : "编辑") + singular)
              .setView(form(fields))
              .setNegativeButton("取消", null)
              .setPositiveButton("保存", null)
              .setNeutralButton("更多", null)
              .create();
      dialog.setOnShowListener(
          v -> {
            dialog
                .getButton(AlertDialog.BUTTON_POSITIVE)
                .setOnClickListener(
                    b -> {
                      String label = name.getText().toString().trim();
                      if (label.isEmpty()) {
                        name.setError("请填写名称");
                        name.requestFocus();
                        return;
                      }
                      try {
                        item.put("id", key)
                            .put("name", label)
                            .put("text", text.getText().toString())
                            .put("updatedAt", System.currentTimeMillis());
                        library.edit().putString(key, item.toString()).apply();
                      } catch (JSONException e) {
                        name.setError("无法保存，请稍后重试");
                        return;
                      }
                      dialog.dismiss();
                      if (search.length() > 0) search.setText("");
                      else render();
                      Toast.makeText(this, "已保存到手机", Toast.LENGTH_SHORT).show();
                    });
            dialog
                .getButton(AlertDialog.BUTTON_NEUTRAL)
                .setOnClickListener(
                    b ->
                        new AlertDialog.Builder(this)
                            .setItems(
                                id == null
                                    ? new String[] {"保存并带入手机聊天"}
                                    : new String[] {"保存并带入手机聊天", "删除此" + singular},
                                (d, action) -> {
                                  if (action == 0) {
                                    dialog.getButton(AlertDialog.BUTTON_POSITIVE).performClick();
                                    if (dialog.isShowing()) return;
                                    startActivity(
                                        new Intent(this, MainActivity.class)
                                            .addFlags(
                                                Intent.FLAG_ACTIVITY_CLEAR_TOP
                                                    | Intent.FLAG_ACTIVITY_SINGLE_TOP)
                                            .putExtra("localDraft", item.optString("text"))
                                            .putExtra(
                                                "localProject",
                                                collection.equals("projects") ? key : ""));
                                    finish();
                                  } else
                                    new AlertDialog.Builder(this)
                                        .setTitle("删除此" + singular + "？")
                                        .setMessage(item.optString("name") + "\n已有聊天记录会保留。")
                                        .setNegativeButton("取消", null)
                                        .setPositiveButton(
                                            "删除",
                                            (x, y) -> {
                                              library.edit().remove(key).apply();
                                              dialog.dismiss();
                                              render();
                                            })
                                        .show();
                                })
                            .setNegativeButton("取消", null)
                            .show());
          });
      dialog.show();
    } catch (Exception e) {
      feedback.setText("无法读取此条目，原记录已保留");
    }
  }
}
