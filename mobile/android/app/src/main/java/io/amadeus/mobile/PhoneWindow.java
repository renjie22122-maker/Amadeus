package io.amadeus.mobile;

import android.accessibilityservice.AccessibilityService;
import android.graphics.Rect;
import android.os.Bundle;
import android.view.accessibility.AccessibilityNodeInfo;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.*;
import org.json.*;

/** One bounded accessibility snapshot. References are valid only on the main thread. */
final class PhoneWindow implements AutoCloseable {
  final JSONArray nodes = new JSONArray();
  final List<AccessibilityNodeInfo> refs = new ArrayList<>();
  final List<String> labels = new ArrayList<>();
  final Rect window = new Rect();
  private final MessageDigest digest;
  final String fingerprint;
  final String pkg;
  int visited;

  PhoneWindow(AccessibilityNodeInfo root, String target) throws Exception {
    pkg = target;
    digest = MessageDigest.getInstance("SHA-256");
    try {
      root.getBoundsInScreen(window);
      add(root.getWindowId() + " " + window);
      collect(root, 0);
      if (nodes.length() == 0) throw new SecurityException("没有可访问的控件");
      while (nodes.length() > 0 && nodes.toString().length() > 10200)
        nodes.remove(nodes.length() - 1);
      fingerprint =
          android.util.Base64.encodeToString(digest.digest(), android.util.Base64.NO_WRAP);
    } catch (Exception e) {
      close();
      throw e;
    }
  }

  private void add(String value) {
    digest.update(value.getBytes(StandardCharsets.UTF_8));
    digest.update((byte) 0);
  }

  private String collect(AccessibilityNodeInfo n, int depth) throws Exception {
    if (n == null) return "";
    boolean keep = false;
    try {
      if (++visited > 640 || depth > 32) throw new SecurityException("当前页面过于复杂，需手动操作");
      if (android.os.Build.VERSION.SDK_INT < 33 && !n.refresh())
        throw new SecurityException("无法刷新，界面可能发生变化");
      if (!n.isVisibleToUser()) return "";
      if (!pkg.contentEquals(Objects.toString(n.getPackageName(), "")))
        throw new SecurityException("遇到其他应用的页面");
      if (n.isPassword()) throw new SecurityException("遇到密码输入框");
      String text =
          (Objects.toString(n.getText(), "")
                  + " "
                  + Objects.toString(n.getContentDescription(), "")
                  + " "
                  + Objects.toString(n.getHintText(), ""))
              .trim();
      if (text.length() > 8192 || ControlRules.privateText(text))
        throw new SecurityException("遇到敏感页面或大段私人内容");
      Rect r = new Rect();
      n.getBoundsInScreen(r);
      add(
          n.getClassName()
              + " "
              + n.getViewIdResourceName()
              + " "
              + r
              + " "
              + n.isEnabled()
              + " "
              + n.isClickable()
              + " "
              + n.isEditable()
              + " "
              + n.isScrollable()
              + " "
              + n.isChecked()
              + " "
              + n.isSelected()
              + " "
              + n.isFocused());
      add(text);
      int index = refs.size();
      boolean useful = n.isClickable() || n.isEditable() || n.isScrollable() || !text.isEmpty();
      if (useful && index < 70 && !r.isEmpty()) {
        keep = true;
        refs.add(n);
        labels.add("");
        JSONObject row =
            new JSONObject()
                .put("node", index)
                .put("bounds", new JSONArray(new int[] {r.left, r.top, r.right, r.bottom}));
        if (n.isClickable()) row.put("clickable", true);
        if (n.isScrollable()) row.put("scrollable", true);
        if (n.isSelected()) row.put("selected", true);
        if (n.isEditable()) row.put("editable", true);
        if (n.isCheckable()) row.put("checked", n.isChecked());
        if (!n.isEnabled()) row.put("enabled", false);
        if (!text.isEmpty()) row.put("text", LocalReply.head(text, 100));
        nodes.put(row);
      }
      StringBuilder label = new StringBuilder(text);
      for (int i = 0; i < n.getChildCount(); i++) {
        String child = collect(n.getChild(i), depth + 1);
        if (!child.isEmpty() && label.length() < 1200) label.append(" ").append(child);
        else if (ControlRules.manual(child)) label.append(" [manual:confirm]");
      }
      String description = label.toString().trim();
      if (keep) labels.set(index, description);
      return description;
    } finally {
      if (!keep) n.recycle();
    }
  }

  JSONObject export(String revision) throws Exception {
    JSONObject view =
        new JSONObject().put("package", pkg).put("revision", revision).put("nodes", nodes);
    if (nodes.length() < refs.size() || refs.size() >= 70) view.put("excerpt", true);
    return view;
  }

  int coordinate(JSONObject a, boolean swipe) throws Exception {
    double x = a.getDouble(swipe ? "x1" : "x"), y = a.getDouble(swipe ? "y1" : "y");
    if (!ControlRules.inside(x, y, window.right, window.bottom)
        || !window.contains((int) x, (int) y)) return -1;
    Rect r = new Rect();
    for (int i = nodes.length() - 1; i >= 0; i--) {
      AccessibilityNodeInfo n = refs.get(i);
      n.getBoundsInScreen(r);
      if (r.contains((int) x, (int) y) && (swipe ? n.isScrollable() : n.isClickable())) return i;
    }
    return -1;
  }

  // Derive the exact action again from a fresh tree when the human taps Allow.
  String action(AccessibilityService service, String cap, JSONObject a, boolean execute)
      throws Exception {
    boolean back = cap.equals("screen.back");
    if (back || cap.equals("screen.home")) {
      if (execute
          && !service.performGlobalAction(
              back
                  ? AccessibilityService.GLOBAL_ACTION_BACK
                  : AccessibilityService.GLOBAL_ACTION_HOME)) throw new SecurityException("系统拒绝操作");
      return back ? "返回上一级" : "回到桌面";
    }
    boolean swipe = cap.equals("screen.swipe"), scroll = cap.equals("screen.scroll") || swipe;
    int i = swipe || cap.equals("screen.tap") ? coordinate(a, swipe) : a.optInt("node", -1);
    if (scroll && !swipe && !a.has("node")) {
      for (int j = 0; j < nodes.length(); j++)
        if (refs.get(j).isScrollable()) {
          i = j;
          break;
        }
    }
    if (i < 0 || i >= nodes.length()) throw new SecurityException("当前界面没有匹配的控件");
    AccessibilityNodeInfo n = refs.get(i);
    String label = labels.get(i);
    if (!n.isEnabled() || (!scroll && ControlRules.manual(label)))
      throw new SecurityException("请手动完成这项操作");
    int action;
    Bundle params = new Bundle();
    String explain;
    if (scroll && n.isScrollable()) {
      String direction = a.optString("direction");
      if (swipe) {
        double x = a.getDouble("x2"), y = a.getDouble("y2");
        if (!ControlRules.inside(x, y, window.right, window.bottom)
            || !window.contains((int) x, (int) y)
            || Math.abs(y - a.getDouble("y1")) <= Math.abs(x - a.getDouble("x1")))
          throw new SecurityException("仅允许在列表内纵向滚动");
        direction = y < a.getDouble("y1") ? "down" : "up";
      }
      if (!"up".equals(direction) && !"down".equals(direction))
        throw new SecurityException("未知滚动方向");
      boolean down = direction.equals("down");
      action =
          down
              ? AccessibilityNodeInfo.ACTION_SCROLL_FORWARD
              : AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD;
      explain = down ? "向下浏览一页" : "向上浏览一页";
    } else if (cap.equals("screen.input") && n.isEditable()) {
      String value = a.getString("text");
      if (value.codePoints().allMatch(Character::isWhitespace)
          || value.length() > 120
          || value.matches("(?s).*\\p{C}.*")
          || ControlRules.manual(value)) throw new SecurityException("输入内容需手动填写");
      action = AccessibilityNodeInfo.ACTION_SET_TEXT;
      params.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, value);
      explain = "替换输入框「" + LocalReply.head(label, 40) + "」内容为\n" + value;
    } else if ((cap.equals("screen.click") || cap.equals("screen.tap"))
        && n.isClickable()
        && !label.codePoints().allMatch(Character::isWhitespace)
        && label.length() <= 100) {
      action = AccessibilityNodeInfo.ACTION_CLICK;
      explain = "点击「" + label + "」";
    } else throw new SecurityException("无法确定操作对象");
    if (execute && !n.performAction(action, params)) throw new SecurityException("未能执行，请查看手机");
    return explain;
  }

  public void close() {
    for (AccessibilityNodeInfo n : refs) n.recycle();
    refs.clear();
  }
}
