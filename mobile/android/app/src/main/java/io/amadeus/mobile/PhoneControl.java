package io.amadeus.mobile;

import android.app.*;
import android.content.*;
import android.content.pm.*;
import android.graphics.PixelFormat;
import android.os.*;
import android.provider.Settings;
import android.view.*;
import android.view.accessibility.AccessibilityNodeInfo;
import android.widget.*;
import java.util.*;
import java.util.concurrent.*;
import org.json.*;

/** A user-created, single-turn capability. The service never starts a task from an event. */
final class PhoneControl {
  private static volatile PhoneControl current;
  private final MainActivity owner;
  private final ScreenService service;
  private final String target, label, config;
  private final Handler ui = new Handler(Looper.getMainLooper());
  private final long end = SystemClock.elapsedRealtime() + ControlRules.WINDOW_MS;
  private final WindowManager wm;
  private final LinearLayout panel;
  private boolean opened;
  private String revision = "", fingerprint = "";
  private long observed, after;
  private CompletableFuture<Object> pending;

  static boolean active() {
    return current != null;
  }

  static String targetForPrompt() {
    PhoneControl x = current;
    return x == null ? "" : x.target;
  }

  static boolean matches(LocalChat chat, JSONObject cfg) {
    PhoneControl c = current;
    return c == null || (c.owner.local == chat && c.config.equals(cfg.toString()));
  }

  static void foregroundChanged(CharSequence pkg) {
    PhoneControl c = current;
    if (c == null
        || !c.opened
        || pkg == null
        || c.target.contentEquals(pkg)
        || c.owner.getPackageName().contentEquals(pkg)) return;
    c.ui.postDelayed(
        () -> {
          if (current != c || c.service != ScreenService.instance) return;
          AccessibilityNodeInfo root = c.service.getRootInActiveWindow();
          if (root == null) return;
          try {
            if (!c.target.equals(Objects.toString(root.getPackageName(), "")))
              c.cancel("已离开所选应用，控制结束");
          } finally {
            root.recycle();
          }
        },
        450);
  }

  static void completed(MainActivity owner) {
    PhoneControl x = current;
    if (x == null || x.owner != owner) return;
    x.close();
    if (!owner.visible && !owner.isDestroyed())
      Toast.makeText(owner, "本轮操作结束，可返回 Amadeus 查看结果", Toast.LENGTH_LONG).show();
  }

  static void interrupt() {
    PhoneControl x = current;
    if (x != null) x.cancel("手机操作已停止");
  }

  static void finish(MainActivity owner) {
    PhoneControl x = current;
    if (x != null && x.owner == owner) x.close();
  }

  static void choose(MainActivity a, String host) {
    if (active() || DotService.active) {
      Toast.makeText(a, "请先停止进行中的手机操作或电脑控制会话", Toast.LENGTH_LONG).show();
      return;
    }
    if (ScreenService.instance == null) {
      new AlertDialog.Builder(a)
          .setTitle("开启手机操作")
          .setMessage(
              "在系统无障碍设置中手动开启「Amadeus 手机操作」，返回后再选一个应用。只在自己的设备使用。\n\n本轮中，该应用的可见文字和控件将发送至 "
                  + host
                  + "。点击、输入、滚动或返回均需你逐步确认。付款、登录和发送消息请手动完成。可随时在悬浮条停止。")
          .setNegativeButton("取消", null)
          .setPositiveButton(
              "打开无障碍设置",
              (d, w) -> {
                try {
                  a.startActivity(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS));
                } catch (Exception e) {
                  Toast.makeText(a, "请在系统设置中搜索无障碍", Toast.LENGTH_LONG).show();
                }
              })
          .show();
      return;
    }
    PackageManager pm = a.getPackageManager();
    Map<String, String> apps = new TreeMap<>();
    for (ResolveInfo r :
        pm.queryIntentActivities(
            new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER), 0)) {
      String id = r.activityInfo.packageName;
      if (r.activityInfo.exported
          && ControlRules.allowedPackage(id, a.getPackageName())
          && pm.getLaunchIntentForPackage(id) != null)
        apps.put(
            id, LocalReply.head(String.valueOf(r.loadLabel(pm)).replaceAll("\\p{C}", " "), 55));
    }
    if (apps.isEmpty()) {
      Toast.makeText(a, "没有可操作的应用", Toast.LENGTH_LONG).show();
      return;
    }
    ArrayList<String> keys = new ArrayList<>(apps.keySet());
    keys.sort(Comparator.comparing(apps::get));
    ArrayList<String> rows = new ArrayList<>();
    for (String pkg : keys) rows.add(apps.get(pkg) + "\n" + pkg);
    final String initial;
    try {
      initial = a.local.config().toString();
    } catch (Exception e) {
      return;
    }
    String selected = a.conversationId;
    String draft = a.input.getText().toString().trim();
    new AlertDialog.Builder(a)
        .setTitle("仅本次 · 选择一个应用")
        .setItems(
            rows.toArray(new String[0]),
            (d, i) -> {
              String pkg = keys.get(i);
              AlertDialog permission =
                  new AlertDialog.Builder(a)
                      .setTitle("允许打开 " + apps.get(pkg) + "？")
                      .setMessage(
                          pkg
                              + "\n\n任务\n"
                              + draft
                              + "\n\n本轮最多 5 分钟。该应用内的可见文字和控件可能包含个人信息，将按需发给 "
                              + host
                              + "。每次点击、输入、滚动和返回前都要由你确认。请避开私人或敏感页面。切换应用后不会跟随读取。")
                      .setNegativeButton("取消", null)
                      .setPositiveButton(
                          "仅本轮开启并发送",
                          (dialog, w) -> {
                            if (a.isDestroyed()
                                || !a.visible
                                || a.sending
                                || !a.localMode
                                || !selected.equals(a.conversationId)
                                || !draft.equals(a.input.getText().toString().trim())) return;
                            try {
                              if (!a.local.config().toString().equals(initial)
                                  || !a.controlHost().equals(host)
                                  || active()
                                  || DotService.active
                                  || ScreenService.instance == null) throw new Exception();
                              a.local.cancelled = false;
                              PhoneControl c = new PhoneControl(a, pkg, apps.get(pkg), initial);
                              current = c;
                              c.show("已授权本轮，正在等待模型", null);
                              c.watch();
                              if (current == c) a.sendLocal();
                            } catch (Exception e) {
                              finish(a);
                              Toast.makeText(a, "无法开启，请核对模型、手机助手和无障碍权限", Toast.LENGTH_LONG).show();
                            }
                          })
                      .show();
              permission.getButton(AlertDialog.BUTTON_POSITIVE).setFilterTouchesWhenObscured(true);
            })
        .setNegativeButton("取消", null)
        .show();
  }

  private PhoneControl(MainActivity a, String pkg, String app, String initial) {
    config = initial;
    owner = a;
    target = pkg;
    label = app;
    service = ScreenService.instance;
    wm = service.getSystemService(WindowManager.class);
    panel = new LinearLayout(service);
    panel.setOrientation(LinearLayout.VERTICAL);
    panel.setBackground(ChatUi.rounded(0xff202332, 18, service));
    panel.setPadding(a.dp(12), a.dp(8), a.dp(12), a.dp(6));
    WindowManager.LayoutParams lp =
        new WindowManager.LayoutParams(
            -2,
            -2,
            WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                | WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL
                | WindowManager.LayoutParams.FLAG_SECURE,
            PixelFormat.TRANSLUCENT);
    lp.gravity = Gravity.TOP | Gravity.CENTER_HORIZONTAL;
    lp.y = a.dp(8);
    wm.addView(panel, lp);
  }

  private void watch() {
    if (current != this) return;
    try {
      if (!matches(owner.local, owner.local.config())) {
        cancel("模型配置已切换");
        return;
      }
    } catch (Exception e) {
      cancel("无法核对模型");
      return;
    }
    if (!valid()) {
      cancel("手机操作授权结束");
      return;
    }
    if (opened && owner.visible && SystemClock.elapsedRealtime() > after + 600) {
      cancel("已返回 Amadeus，控制结束");
      return;
    }
    ui.postDelayed(this::watch, 750);
  }

  private AccessibilityNodeInfo root() {
    if (Build.VERSION.SDK_INT >= 33) service.clearCache();
    AccessibilityNodeInfo node = service.getRootInActiveWindow();
    if (node != null && !node.refresh()) {
      node.recycle();
      return null;
    }
    return node;
  }

  private boolean valid() {
    return current == this
        && service == ScreenService.instance
        && !owner.isDestroyed()
        && !owner.local.cancelled
        && SystemClock.elapsedRealtime() < end
        && !service.getSystemService(KeyguardManager.class).isKeyguardLocked()
        && service.getSystemService(PowerManager.class).isInteractive();
  }

  private void show(String text, Runnable confirm) {
    panel.removeAllViews();
    TextView info = ChatUi.label(service, "Amadeus · " + label + "\n" + text, 14, 0xfff1f4ff);
    info.setMaxWidth(
        Math.min(
            owner.dp(316), service.getResources().getDisplayMetrics().widthPixels - owner.dp(40)));
    info.setMaxHeight(
        Math.max(owner.dp(55), service.getResources().getDisplayMetrics().heightPixels / 3));
    info.setMovementMethod(new android.text.method.ScrollingMovementMethod());
    panel.addView(info);
    LinearLayout bar = new LinearLayout(service);
    bar.setGravity(Gravity.END);
    Button stop = new Button(service);
    stop.setText("停止任务");
    stop.setFilterTouchesWhenObscured(true);
    stop.setOnClickListener(v -> cancel("已停止手机任务"));
    bar.addView(stop);
    if (confirm != null) {
      Button allow = new Button(service);
      allow.setText("允许这一步");
      allow.setFilterTouchesWhenObscured(true);
      allow.setOnClickListener(
          v -> {
            allow.setEnabled(false);
            confirm.run();
          });
      bar.addView(allow);
    }
    panel.addView(bar);
  }

  private void cancel(String why) {
    if (current != this) return;
    owner.stopRequested = true;
    close();
    owner.local.stop();
    Toast.makeText(owner, why, Toast.LENGTH_SHORT).show();
  }

  private void close() {
    if (current != this) return;
    current = null;
    ui.removeCallbacksAndMessages(null);
    if (pending != null) pending.complete("Cancelled; no further action");
    try {
      wm.removeViewImmediate(panel);
    } catch (Exception ignored) {
    }
  }

  static Object run(MainActivity a, JSONObject command) throws Exception {
    PhoneControl c = current;
    if (c == null || c.owner != a) return "Denied: no open phone session";
    CompletableFuture<Object> out = new CompletableFuture<>();
    long until =
        Math.min(
            c.end,
            SystemClock.elapsedRealtime()
                + Math.max(
                    0, Math.min(60000, command.optLong("expiresAt") - System.currentTimeMillis())));
    c.ui.post(
        () -> {
          if (!c.valid() || out.isDone()) {
            out.complete("Denied: session expired");
            return;
          }
          c.pending = out;
          c.request(command, out, until, 0);
        });
    try {
      return out.get(
          Math.max(1, until - SystemClock.elapsedRealtime() + 300), TimeUnit.MILLISECONDS);
    } catch (Exception e) {
      out.cancel(false);
      c.ui.post(() -> c.cancel("已超时，手机操作停止"));
      throw e;
    }
  }

  private void request(JSONObject cmd, CompletableFuture<Object> out, long until, int attempt) {
    if (out.isDone()) return;
    if (!valid() || SystemClock.elapsedRealtime() >= until) {
      out.complete("Denied: session expired");
      return;
    }
    String cap = cmd.optString("capability");
    JSONObject a = cmd.optJSONObject("args");
    if (a == null) a = new JSONObject();
    try {
      if (a.has("package") && !target.equals(a.optString("package")))
        throw new SecurityException("请求的应用不在授权范围内");
      if (cap.equals("app.open")
          && a.has("name")
          && !label.equalsIgnoreCase(a.optString("name"))
          && !target.equals(a.optString("name"))) throw new SecurityException("应用名称不匹配");
      if (!opened) {
        if (!owner.visible || (!cap.equals("app.open") && !cap.equals("screen.read")))
          throw new SecurityException("需要从 Amadeus 打开所选应用");
        Intent launch = owner.getPackageManager().getLaunchIntentForPackage(target);
        if (launch == null
            || launch.getComponent() == null
            || !target.equals(launch.getComponent().getPackageName()))
          throw new SecurityException("找不到应用");
        opened = true;
        owner.startActivity(launch);
        show("正在打开应用", null);
        after = SystemClock.elapsedRealtime() + 960;
      }
      if (cap.equals("app.open")) {
        out.complete(new JSONObject().put("package", target).put("verified", false));
        return;
      }
      long delay = after - SystemClock.elapsedRealtime();
      if (delay > 0) {
        ui.postDelayed(() -> request(cmd, out, until, attempt), delay);
        return;
      }
      AccessibilityNodeInfo root = root();
      if (root == null || !target.equals(Objects.toString(root.getPackageName(), ""))) {
        if (root != null) root.recycle();
        if (attempt < 8 && revision.isEmpty() && cap.equals("screen.read")) {
          ui.postDelayed(() -> request(cmd, out, until, attempt + 1), 200);
          return;
        }
        throw new SecurityException("手机已离开所选应用，请手动接管");
      }
      try (PhoneWindow window = new PhoneWindow(root, target)) {
        if (cap.equals("screen.read")) {
          if (!fingerprint.equals(window.fingerprint) || revision.isEmpty())
            revision = UUID.randomUUID().toString();
          fingerprint = window.fingerprint;
          observed = SystemClock.elapsedRealtime();
          show("已读取当前界面，正在分析", null);
          out.complete(window.export(revision));
          return;
        }
        if (!matches(window, a)) {
          out.complete("Not executed: stale revision; screen.read required");
          return;
        }
        String prompt = window.action(service, cap, a, false);
        final JSONObject args = a;
        show(prompt, () -> approve(cap, args, prompt, until, out));
      }
    } catch (SecurityException e) {
      cancel(e.getMessage());
    } catch (Exception e) {
      cancel("无法核对操作，已停止");
    }
  }

  private boolean matches(PhoneWindow win, JSONObject args) {
    return ControlRules.fresh(
        target,
        win.pkg,
        revision,
        args.optString("revision"),
        fingerprint.equals(win.fingerprint) ? revision : "",
        SystemClock.elapsedRealtime() - observed);
  }

  private void approve(
      String cap, JSONObject args, String prompt, long until, CompletableFuture<Object> out) {
    if (out.isDone() || pending != out || !valid() || SystemClock.elapsedRealtime() >= until) {
      cancel("确认已失效");
      return;
    }
    try {
      if (!matches(owner.local, owner.local.config())) throw new SecurityException();
      AccessibilityNodeInfo root = root();
      if (root == null) throw new SecurityException();
      try (PhoneWindow window = new PhoneWindow(root, target)) {
        if (!matches(window, args) || !prompt.equals(window.action(service, cap, args, false))) {
          revision = "";
          show("界面已变化，跳过本次操作", null);
          out.complete("Not executed: screen changed; screen.read required");
          return;
        }
        revision = "";
        window.action(service, cap, args, true);
        after = SystemClock.elapsedRealtime() + 900;
        show("操作已提交，正在核对", null);
        out.complete(new JSONObject().put("dispatched", true).put("verified", false));
      }
    } catch (Exception e) {
      cancel("界面变化或系统拒绝，请手动接管");
    }
  }
}
