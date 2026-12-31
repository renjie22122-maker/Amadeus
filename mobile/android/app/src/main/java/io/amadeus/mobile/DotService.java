package io.amadeus.mobile;

import android.app.*;
import android.content.*;
import android.graphics.PixelFormat;
import android.os.*;
import android.provider.Settings;
import android.view.*;
import android.widget.*;
import java.io.IOException;
import java.util.*;
import java.util.concurrent.*;
import org.json.*;

/** One explicitly started foreground connection, bound to one pairing and one service instance. */
public class DotService extends Service {
  public static volatile boolean active;
  private static volatile DotService running;
  private static final ThreadLocal<String> dispatchSession = new ThreadLocal<>();
  private static final String CHANNEL = "amadeus-session";
  private static final int STATUS = 1, PROGRESS = 4, REQUEST = 5;
  private final String instance = UUID.randomUUID().toString();
  private final Set<String> notices = ConcurrentHashMap.newKeySet();
  private final Handler main = new Handler(Looper.getMainLooper());
  private ScheduledExecutorService worker;
  private PairScope owner;
  private AgentClient client;
  private SharedPreferences records;
  private NotificationManager notifications;
  private WindowManager manager;
  private TextView dot;
  private String lastStatus = "";
  private int failures;
  private boolean recovered;
  private volatile boolean stopped;

  static Intent startIntent(Context context) {
    return new Intent(context, DotService.class)
        .putExtra("pairScope", AgentClient.current(context).session());
  }

  // Keep the dispatch identity across the worker -> accessibility main-thread handoff.
  static String screenSession() {
    return dispatchSession.get();
  }

  static boolean screenAllowed(String session) {
    DotService service = running;
    return session != null
        && service != null
        && session.equals(service.instance)
        && active
        && service.current()
        && !PhoneControl.active();
  }

  private boolean current() {
    return running == this && !stopped && owner.same(AgentClient.current(this));
  }

  private void requireCurrent() throws IOException {
    if (!current() || Thread.currentThread().isInterrupted()) throw new IOException("手机连接已停止");
  }

  @Override
  public int onStartCommand(Intent intent, int flags, int startId) {
    if (worker != null
        && intent != null
        && "stop".equals(intent.getAction())
        && !instance.equals(intent.getIdentifier())) return START_NOT_STICKY;
    if (intent == null || "stop".equals(intent.getAction()) || stopped) {
      stopConnection();
      stopSelf();
      return START_NOT_STICKY;
    }
    PairScope selected = AgentClient.current(this);
    if (selected.encrypted.isEmpty()
        || !selected.session().equals(intent.getStringExtra("pairScope"))) {
      if (worker == null) stopSelf();
      return START_NOT_STICKY;
    }
    if (worker != null) return START_NOT_STICKY;
    owner = selected;
    notifications = getSystemService(NotificationManager.class);
    notifications.createNotificationChannel(
        new NotificationChannel(CHANNEL, "Amadeus 手机连接", NotificationManager.IMPORTANCE_DEFAULT));
    client = new AgentClient(this);
    running = this;
    try {
      startForeground(STATUS, status("Amadeus 正在连接", "正在核对配对信息，可随时停止"));
      addDot();
      worker = Executors.newSingleThreadScheduledExecutor();
      worker.execute(this::tick);
    } catch (RuntimeException denied) {
      stopConnection();
      stopSelf();
    }
    return START_NOT_STICKY;
  }

  private PendingIntent open() {
    return PendingIntent.getActivity(
        this,
        0,
        new Intent(this, MainActivity.class),
        PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
  }

  private Notification.Builder note(String title, String text) {
    return new Notification.Builder(this, CHANNEL)
        .setSmallIcon(android.R.drawable.ic_dialog_info)
        .setContentTitle(title)
        .setContentText(text)
        .setContentIntent(open())
        .setVisibility(Notification.VISIBILITY_PRIVATE);
  }

  private Notification status(String title, String text) {
    Intent stop = new Intent(this, DotService.class).setAction("stop").setIdentifier(instance);
    return note(title, text)
        .setOngoing(true)
        .setOnlyAlertOnce(true)
        .addAction(
            new Notification.Action.Builder(
                    null,
                    "停止",
                    PendingIntent.getService(this, 1, stop, PendingIntent.FLAG_IMMUTABLE))
                .build())
        .build();
  }

  private void connection(String title, String text) {
    if (!current() || lastStatus.equals(text)) return;
    lastStatus = text;
    main.post(
        () -> {
          if (current()) notifications.notify(STATUS, status(title, text));
        });
  }

  private void addDot() {
    if (!Settings.canDrawOverlays(this)) return;
    try {
      manager = getSystemService(WindowManager.class);
      TextView view = new TextView(this);
      view.setText("A");
      view.setGravity(Gravity.CENTER);
      view.setTypeface(android.graphics.Typeface.DEFAULT_BOLD);
      view.setBackground(ChatUi.rounded(0xff6056cc, 24, this));
      view.setTextColor(0xffffffff);
      view.setTextSize(21);
      view.setContentDescription("打开 Amadeus");
      int size = ChatUi.dp(this, 48);
      var params =
          new WindowManager.LayoutParams(
              size,
              size,
              WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
              WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE,
              PixelFormat.TRANSLUCENT);
      params.gravity = Gravity.TOP | Gravity.END;
      params.y = ChatUi.dp(this, 88);
      params.x = ChatUi.dp(this, 8);
      view.setOnClickListener(
          v ->
              startActivity(
                  new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)));
      manager.addView(view, params);
      dot = view;
    } catch (RuntimeException unavailable) {
      // Overlay permission can be revoked at any time. The notification remains available.
    }
  }

  private void tick() {
    boolean unauthorized = false;
    try {
      requireCurrent();
      if (!recovered) {
        client.freeze();
        if (!owner.same(client.scope)) throw new IOException("电脑已切换");
        records = getSharedPreferences(owner.journal(), 0);
        recover();
        synchronized (AgentClient.PAIR_LOCK) {
          requireCurrent();
          recovered = true;
          active = true;
        }
      }
      poll();
      failures = 0;
      connection("Amadeus 常驻连接已启动", "手机已连接电脑 · 点击查看聊天");
    } catch (Exception e) {
      unauthorized =
          e instanceof AgentClient.HttpFailure h && (h.status == 401 || h.status == 403)
              || e instanceof java.net.HttpRetryException r
                  && (r.responseCode() == 401 || r.responseCode() == 403)
              || e instanceof java.security.GeneralSecurityException;
      failures = Math.min(5, failures + 1);
    }
    if (unauthorized || !current()) {
      final boolean auth = unauthorized;
      main.post(
          () -> {
            if (running != this) return;
            if (auth && current())
              notifications.notify(
                  6, note("Amadeus 已停止连接", "设备授权不可用，请核对电脑上的配对与权限").setAutoCancel(true).build());
            stopConnection();
            stopSelf();
          });
      return;
    }
    int delay = PairScope.pollSeconds(failures);
    if (failures > 0) connection("Amadeus 等待恢复", "连接中断，" + delay + " 秒后再检查 · 不重复执行操作");
    try {
      worker.schedule(this::tick, delay, TimeUnit.SECONDS);
    } catch (RejectedExecutionException stopped) {
      /* Shutdown raced the next tick. */
    }
  }

  private void recover() throws Exception {
    // A crash after dispatch is ambiguous. Never call PhoneActions again for a started command.
    for (String name : records.getAll().keySet()) {
      if (!name.startsWith("started:")) continue;
      String id = name.substring(8);
      requireCurrent();
      if (PairScope.validId(id)
          && !records.contains("result:" + id)
          && !records.contains("done:" + id)) {
        complete(
            records,
            id,
            "unknown",
            "Phone session interrupted. Inspect the result before retrying.");
        cancelNotice(id);
      }
    }
  }

  private void flush() throws Exception {
    for (var entry : records.getAll().entrySet()) {
      requireCurrent();
      String name = entry.getKey();
      if (name.startsWith("pending:")) {
        String id = name.substring(8);
        if (PairScope.validId(id)
            && new JSONObject((String) entry.getValue()).optLong("expiresAt")
                <= System.currentTimeMillis()) {
          synchronized (AgentClient.PAIR_LOCK) {
            if (records.contains(name)) {
              complete(records, id, "failed", "Request expired before confirmation.");
              cancelNotice(id);
            }
          }
        }
      }
      if (!name.startsWith("result:")) continue;
      String id = name.substring(7);
      if (!PairScope.validId(id)) continue;
      // Only the gateway's idempotent acknowledgement endpoint is retried, never the operation.
      JSONObject receipt = new JSONObject((String) entry.getValue());
      try {
        JSONObject ack = client.call("/v1/device/results/" + id, receipt);
        requireCurrent();
        if (!ack.optBoolean("ok")) throw new IOException("未收到电脑的操作回执确认");
      } catch (AgentClient.HttpFailure rejected) {
        if (!PairScope.receiptRejected(rejected.status)) throw rejected;
        // A definitively rejected receipt must not block every subsequent poll.
        // Preserve the spent id, never resubmit the action or retain its private result.
        requireCurrent();
        main.post(
            () -> {
              if (current())
                notifications.notify(
                    7, note("有一项手机结果未被电脑接收", "请在原会话核对结果，操作不会自动重复").setAutoCancel(true).build());
            });
      }
      if (!records.edit().remove(name).remove("started:" + id).commit())
        throw new IOException("无法保存回执确认");
    }
  }

  private void poll() throws Exception {
    flush();
    requireCurrent();
    JSONArray offered = PhoneActions.capabilities(this);
    JSONObject response =
        client.call("/v1/device/poll", new JSONObject().put("capabilities", offered));
    requireCurrent();
    long latest = response.optLong("latestEventId", 0),
        previous = records.getLong("latestEventId", 0);
    if (latest > previous) {
      records.edit().putLong("latestEventId", latest).apply();
      if (previous > 0)
        main.post(
            () -> {
              if (current())
                notifications.notify(
                    PROGRESS, note("Amadeus 有新进展", "点击查看助手的回复").setAutoCancel(true).build());
            });
    }
    JSONObject command = response.optJSONObject("command");
    if (command == null) return;
    if (!owner.owns(command)) throw new IOException("操作所属设备不匹配");
    String id = command.getString("id"), capability = command.optString("capability");
    synchronized (AgentClient.PAIR_LOCK) {
      requireCurrent();
      if (records.contains("started:" + id) || records.contains("done:" + id)) return;
      if (!records.edit().putBoolean("started:" + id, true).commit())
        throw new IOException("无法保存请求状态，未执行");
    }
    long now = System.currentTimeMillis();
    if (!PairScope.available(command, offered, PhoneControl.active(), now)
        || !PairScope.available(
            command, PhoneActions.capabilities(this), PhoneControl.active(), now)) {
      complete(records, id, "failed", "Request expired or capability unavailable.");
      return;
    }
    requireCurrent();
    if (capability.equals("sensor.read")
        || capability.equals("location.current")
        || capability.startsWith("screen.")
        || capability.startsWith("gallery.")
        || capability.endsWith(".list")
        || capability.equals("todo.create")) {
      Object result;
      dispatchSession.set(instance);
      try {
        requireCurrent();
        if (capability.startsWith("screen.") && !screenAllowed(instance))
          throw new IOException("控制会话已切换");
        result = PhoneActions.run(this, command);
      } catch (Exception e) {
        if (current())
          complete(records, id, "unknown", "Action interrupted. Inspect before retrying.");
        return;
      } finally {
        dispatchSession.remove();
      }
      requireCurrent();
      complete(records, id, "completed", result);
    } else {
      if (!notifications.areNotificationsEnabled()) {
        complete(records, id, "failed", "Phone notification permission required for confirmation.");
        return;
      }
      if (!records.edit().putString("pending:" + id, command.toString()).commit())
        throw new IOException("无法保存手机确认请求");
      main.post(
          () -> {
            if (!current() || !records.contains("pending:" + id)) return;
            long remaining = command.optLong("expiresAt") - System.currentTimeMillis();
            if (remaining <= 0) return;
            Intent intent =
                new Intent(this, MainActivity.class)
                    .setAction("command." + id)
                    .putExtra("commandId", id);
            var pending =
                PendingIntent.getActivity(
                    this,
                    0,
                    intent,
                    PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
            notices.add(id);
            notifications.notify(
                id,
                REQUEST,
                note("Amadeus 手机操作请求", capability + " · 点击核对")
                    .setContentIntent(pending)
                    .setTimeoutAfter(remaining)
                    .setAutoCancel(true)
                    .build());
          });
    }
  }

  static void finish(Context c, String key, String status, Object result) {
    synchronized (AgentClient.PAIR_LOCK) {
      SharedPreferences records = AgentClient.commandPreferences(c);
      if (!PairScope.validId(key)
          || !records.contains("started:" + key)
          || records.contains("done:" + key)) return;
      try {
        complete(records, key, status, result);
        DotService service = running;
        if (service != null) service.cancelNotice(key);
      } catch (Exception e) {
        Toast.makeText(c, "无法保存结果，请在手机上核对，勿重复执行", Toast.LENGTH_LONG).show();
      }
    }
  }

  private void cancelNotice(String id) {
    notices.remove(id);
    notifications.cancel(id, REQUEST);
  }

  private static void complete(SharedPreferences records, String id, String status, Object result)
      throws Exception {
    JSONObject receipt =
        new JSONObject()
            .put("status", status)
            .put("result", result == null ? JSONObject.NULL : result);
    if (!records
        .edit()
        .putString("result:" + id, receipt.toString())
        .putBoolean("done:" + id, true)
        .remove("pending:" + id)
        .commit()) throw new IOException("无法保存操作结果");
  }

  private void stopConnection() {
    synchronized (AgentClient.PAIR_LOCK) {
      stopped = true;
      if (running == this) {
        running = null;
        active = false;
      }
    }
    if (worker != null) worker.shutdownNow();
    main.removeCallbacksAndMessages(null);
    if (notifications != null) {
      for (String id : notices) cancelNotice(id);
      notifications.cancel(PROGRESS);
    }
    if (dot != null) {
      try {
        manager.removeView(dot);
      } catch (RuntimeException ignored) {
      }
      dot = null;
    }
  }

  @Override
  public void onDestroy() {
    stopConnection();
    super.onDestroy();
  }

  @Override
  public IBinder onBind(Intent intent) {
    return null;
  }
}
