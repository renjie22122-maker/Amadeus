package io.amadeus.mobile;

import android.app.AlertDialog;
import android.os.Bundle;
import android.text.InputType;
import android.view.*;
import android.view.inputmethod.EditorInfo;
import android.widget.*;
import java.util.*;
import org.json.*;

public class ModelSetupActivity extends MobileScreen {
  private static final String[] NAMES = {"DeepSeek", "Google Gemini", "OpenAI", "自定义兼容服务"};
  private static final String[] ENDPOINTS = {
    "https://api.deepseek.com", "https://generativelanguage.googleapis.com/v1beta/openai",
    "https://api.openai.com/v1", ""
  };
  private LocalChat local;
  private EditText base, key, model;
  private TextView keyHint, fetch, save;
  private Spinner providers;
  private CheckBox tools, effort;
  private String savedBase;
  private int selected;
  private boolean hasSecret;

  @Override
  public void onCreate(Bundle state) {
    super.onCreate(state);
    getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
    heading("模型连接", "手机独立模式会直接连接所选服务。电脑端的模型配置保持不变。");
    local = new LocalChat(this);
    try {
      JSONObject cfg = local.config();
      savedBase = cfg.optString("base");
      hasSecret = getSharedPreferences("local-model", 0).contains("secret");
      selected = ENDPOINTS.length - 1;
      for (int i = 0; i < ENDPOINTS.length; i++) if (ENDPOINTS[i].equals(savedBase)) selected = i;

      text("供应商", 18, fg);
      providers = new Spinner(this);
      ArrayAdapter<String> options =
          new ArrayAdapter<>(this, android.R.layout.simple_spinner_item, NAMES);
      options.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item);
      providers.setAdapter(options);
      providers.setContentDescription("选择模型供应商");
      providers.setMinimumHeight(dp(48));
      providers.setSelection(selected);
      content.addView(providers);
      text("API 地址", 14, muted);
      base =
          oneLine(
              field("https://your-service.example/v1", savedBase),
              InputType.TYPE_TEXT_VARIATION_URI);
      base.setEnabled(selected == ENDPOINTS.length - 1);
      text("API 密钥", 14, muted);
      key = secret(field("输入此服务的密钥", ""));
      keyHint = text("", 13, muted);
      text("聊天模型", 18, fg);
      model =
          oneLine(
              field("选择或手动输入模型 ID", cfg.optString("model")), InputType.TYPE_TEXT_VARIATION_NORMAL);
      model.setImeOptions(EditorInfo.IME_ACTION_DONE);
      fetch = button("获取可用模型", this::discover);
      text("工具与推理", 18, fg);
      tools = option("允许聊天请求工具", cfg.optBoolean("tools", true));
      effort = option("使用标准推理强度参数", cfg.optBoolean("effort"));
      text("模型需支持相应参数。若服务提示不兼容，可以关闭对应选项。", 13, muted);
      save = primary("保存连接", this::submit);
      updateKeyHint();
      watch(
          base,
          value -> {
            // A newly typed credential belongs to the URL visible at entry time.
            if (key.length() > 0) {
              key.setText("");
              feedback.setText("地址已更改，请重新输入该服务的密钥");
            }
            updateKeyHint();
          });
      providers.setOnItemSelectedListener(
          new AdapterView.OnItemSelectedListener() {
            public void onNothingSelected(AdapterView<?> parent) {}

            public void onItemSelected(AdapterView<?> parent, View v, int position, long id) {
              if (selected == position) return;
              selected = position;
              boolean custom = selected == ENDPOINTS.length - 1;
              boolean restore =
                  custom
                      ? !Arrays.asList(ENDPOINTS).contains(savedBase)
                      : ENDPOINTS[selected].equals(savedBase);
              key.setText("");
              feedback.setText("");
              base.setEnabled(custom);
              base.setText(restore ? savedBase : ENDPOINTS[selected]);
              model.setText(restore ? cfg.optString("model") : "");
              effort.setChecked(restore && cfg.optBoolean("effort"));
            }
          });
    } catch (Exception e) {
      feedback.setText("无法读取连接配置");
    }
  }

  CheckBox option(String title, boolean checked) {
    CheckBox check = new CheckBox(this);
    check.setText(title);
    check.setTextColor(fg);
    check.setMinHeight(dp(48));
    check.setChecked(checked);
    content.addView(check);
    return check;
  }

  void updateKeyHint() {
    boolean retained =
        hasSecret && base.getText().toString().trim().replaceAll("/+$", "").equals(savedBase);
    key.setHint(retained ? "留空保留原密钥" : "输入此服务的密钥");
    keyHint.setText(retained ? "当前地址已有密钥。输入新密钥可替换。" : "密钥加密保存在此手机。更换地址后不会沿用原密钥。");
  }

  private String address() {
    try {
      return MobileForms.endpoint(base.getText().toString(), false);
    } catch (IllegalArgumentException e) {
      base.setError(e.getMessage());
      base.requestFocus();
      return null;
    }
  }

  void locked(boolean busy) {
    providers.setEnabled(!busy);
    base.setEnabled(!busy && selected == ENDPOINTS.length - 1);
    for (View v : new View[] {key, model, tools, effort, fetch, save}) v.setEnabled(!busy);
    fetch.setAlpha(busy ? 0.5f : 1f);
    save.setAlpha(busy ? 0.5f : 1f);
  }

  void discover() {
    String url = address();
    if (url == null) return;
    String credential = key.getText().toString().trim();
    hideKeyboard();
    locked(true);
    work(
        null,
        "正在读取模型列表…",
        () -> {
          try {
            JSONArray list = local.discoverModels(url, credential);
            List<String> names = new ArrayList<>();
            for (int i = 0; i < list.length(); i++) names.add(list.getString(i));
            ui(
                () -> {
                  if (names.isEmpty()) feedback.setText("服务未返回模型，请手动输入模型 ID");
                  else {
                    feedback.setText("已获取 " + names.size() + " 个模型，请选择支持聊天的模型");
                    choose(names);
                  }
                });
          } finally {
            ui(() -> locked(false));
          }
        });
  }

  void choose(List<String> names) {
    LinearLayout panel = vertical();
    panel.setPadding(dp(16), 0, dp(16), 0);
    EditText search = oneLine(field(panel, "搜索模型 ID", ""), InputType.TYPE_TEXT_VARIATION_FILTER);
    search.setImeOptions(EditorInfo.IME_ACTION_DONE);
    ListView list = new ListView(this);
    list.setMinimumHeight(dp(60));
    panel.addView(list, new LinearLayout.LayoutParams(-1, -2));
    TextView empty = ChatUi.label(this, "没有匹配的模型，可返回手动填写", 14, muted);
    empty.setPadding(dp(12), dp(12), dp(12), dp(18));
    panel.addView(empty);
    list.setEmptyView(empty);
    ArrayAdapter<String> models =
        new ArrayAdapter<>(this, android.R.layout.simple_list_item_1, new ArrayList<>(names));
    list.setAdapter(models);
    watch(
        search,
        value -> {
          models.setNotifyOnChange(false);
          models.clear();
          for (String entry : names) if (MobileForms.contains(entry, value)) models.add(entry);
          models.notifyDataSetChanged();
          list.setSelection(0);
        });
    AlertDialog dialog =
        new AlertDialog.Builder(this)
            .setTitle("可用模型")
            .setView(panel)
            .setNegativeButton("取消", null)
            .create();
    list.setOnItemClickListener(
        (p, v, i, id) -> {
          String choice = models.getItem(i);
          model.setText(choice);
          feedback.setText("已选择模型，保存后生效");
          dialog.dismiss();
        });
    dialog.show();
  }

  void submit() {
    String url = address();
    if (url == null) return;
    String name = model.getText().toString().trim(), credential = key.getText().toString().trim();
    if (name.isEmpty()) {
      model.setError("请先选择或输入聊天模型");
      model.requestFocus();
      return;
    }
    boolean thinking = effort.isChecked(), toolUse = tools.isChecked();
    hideKeyboard();
    Runnable write =
        () -> {
          locked(true);
          work(
              null,
              "正在保存…",
              () -> {
                try {
                  local.configure(url, name, credential, thinking, toolUse);
                  ui(
                      () -> {
                        key.setText("");
                        Toast.makeText(this, "模型连接已保存", Toast.LENGTH_SHORT).show();
                        finish();
                      });
                } finally {
                  ui(() -> locked(false));
                }
              });
        };
    if (hasSecret && !url.equals(savedBase)) {
      new AlertDialog.Builder(this)
          .setTitle("更换模型连接？")
          .setMessage(url + "\n\n保存后将清除旧地址对应的密钥。请确认这是你信任的服务。")
          .setNegativeButton("取消", null)
          .setPositiveButton("更换并保存", (d, w) -> write.run())
          .show();
    } else write.run();
  }
}
