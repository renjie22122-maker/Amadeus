package io.amadeus.mobile;

import android.app.*;
import android.content.Intent;
import android.os.*;
import android.text.InputType;
import android.view.*;
import android.widget.*;
import org.json.*;

public class MobileExtensionsActivity extends MobileScreen {
  @Override
  public void onCreate(Bundle b) {
    super.onCreate(b);
    heading("能力与记忆", "用于手机独立聊天，无需电脑在线。");
    button("模型与供应商", () -> startActivity(new Intent(this, ModelSetupActivity.class)));
    text("MCP 服务", 18, fg);
    text("仅支持 HTTPS Streamable HTTP（2025-11-25）。令牌加密保存在手机，调用工具前需要确认。", 14, muted);
    try {
      RemoteMcp client = new RemoteMcp(this);
      JSONArray servers = client.servers();
      for (int i = 0; i < servers.length(); i++) {
        JSONObject s = servers.getJSONObject(i);
        String name = s.optString("name").isEmpty() ? s.optString("url") : s.optString("name");
        TextView row = button(name, () -> {});
        row.setOnClickListener(
            v ->
                new AlertDialog.Builder(this)
                    .setTitle(name)
                    .setMessage(s.optString("url"))
                    .setPositiveButton(
                        "测试连接",
                        (d, w) ->
                            work(
                                row,
                                "正在获取工具列表…",
                                () -> {
                                  JSONObject result =
                                      client.call(
                                          s.getString("id"), "tools/list", new JSONObject());
                                  int count = result.getJSONArray("tools").length();
                                  ui(() -> feedback.setText("已连接 · " + count + " 个工具"));
                                }))
                    .setNeutralButton(
                        "移除",
                        (d, w) ->
                            new AlertDialog.Builder(this)
                                .setTitle("移除此连接？")
                                .setMessage(name + "\n手机上保存的服务地址和令牌将被清除。")
                                .setNegativeButton("取消", null)
                                .setPositiveButton(
                                    "确认移除",
                                    (x, y) -> {
                                      getSharedPreferences("phone-mcp", 0)
                                          .edit()
                                          .remove(s.optString("id"))
                                          .apply();
                                      recreate();
                                    })
                                .show())
                    .setNegativeButton("取消", null)
                    .show());
      }
    } catch (Exception e) {
      feedback.setText("无法读取服务列表，原配置已保留");
    }
    button("＋ 连接 MCP 服务", this::addServer).setTextColor(accent);
    text("长期记忆", 18, fg);
    Switch enabled = new Switch(this);
    enabled.setText("允许助手保存和使用长期记忆");
    enabled.setTextColor(fg);
    enabled.setMinHeight(dp(48));
    enabled.setChecked(getSharedPreferences("local-model", 0).getBoolean("automaticMemory", true));
    content.addView(enabled);
    enabled.setOnCheckedChangeListener(
        (v, on) -> {
          getSharedPreferences("local-model", 0).edit().putBoolean("automaticMemory", on).apply();
          feedback.setText(on ? "已启用长期记忆" : "已停用长期记忆，原记忆会保留");
        });
    text("普通聊天、项目和角色的记忆分别保存。点按条目可核对或删除。", 14, muted);
    String id = getIntent().getStringExtra("conversationId");
    if (id == null || id.isEmpty()) {
      text("打开手机对话后，可在这里管理对应的记忆。", 14, muted);
      return;
    }
    work(
        () -> {
          JSONObject chat = new LocalChat(this).read(id);
          MobileData data = new MobileData(this);
          JSONArray items = data.memories(chat);
          ui(
              () -> {
                if (items.length() == 0) text("此对话范围暂无记忆", 14, muted);
                for (int i = 0; i < items.length(); i++) {
                  JSONObject item = items.optJSONObject(i);
                  if (item == null) continue;
                  TextView row =
                      button(
                          item.optString("content"),
                          () ->
                              new AlertDialog.Builder(this)
                                  .setTitle("删除这条记忆？")
                                  .setMessage(item.optString("content"))
                                  .setPositiveButton(
                                      "删除",
                                      (d, w) ->
                                          work(
                                              () -> {
                                                data.memory(
                                                    chat,
                                                    "memory.forget",
                                                    new JSONObject()
                                                        .put("id", item.getString("id")));
                                                ui(this::recreate);
                                              }))
                                  .setNegativeButton("取消", null)
                                  .show());
                  row.setMaxLines(3);
                  row.setEllipsize(android.text.TextUtils.TruncateAt.END);
                }
              });
        });
  }

  void addServer() {
    LinearLayout fields = vertical();
    EditText name = field(fields, "服务名称", "");
    name.setSingleLine(true);
    EditText url =
        oneLine(
            field(fields, "https://your-service.example/mcp", ""),
            InputType.TYPE_TEXT_VARIATION_URI);
    EditText token = secret(field(fields, "访问令牌（可选）", ""));
    fields.addView(ChatUi.label(this, "请确认地址属于可信服务，令牌仅用于此连接。", 14, muted));
    watch(
        url,
        value -> {
          if (token.length() > 0) {
            token.setText("");
            token.setHint("地址已更改，请重新输入令牌");
          }
        });
    AlertDialog dialog =
        new AlertDialog.Builder(this)
            .setTitle("连接 MCP")
            .setView(form(fields))
            .setPositiveButton("保存", null)
            .setNegativeButton("取消", null)
            .create();
    dialog.getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
    dialog.setOnShowListener(
        ignore ->
            dialog
                .getButton(AlertDialog.BUTTON_POSITIVE)
                .setOnClickListener(
                    v -> {
                      String n = name.getText().toString().trim(), endpoint;
                      if (n.isEmpty()) {
                        name.setError("请先填写服务名称");
                        name.requestFocus();
                        return;
                      }
                      try {
                        MobileForms.endpoint(url.getText().toString(), false);
                      } catch (IllegalArgumentException e) {
                        url.setError(e.getMessage());
                        url.requestFocus();
                        return;
                      }
                      endpoint = url.getText().toString().trim();
                      String credential = token.getText().toString().trim();
                      work(
                          v,
                          null,
                          () -> {
                            try {
                              new RemoteMcp(this).save(n, endpoint, credential);
                              ui(
                                  () -> {
                                    token.setText("");
                                    dialog.dismiss();
                                    recreate();
                                  });
                            } catch (Exception e) {
                              ui(() -> name.setError(errorMessage(e)));
                            }
                          });
                    }));
    dialog.show();
  }
}
