package io.amadeus.mobile;

import java.util.*;
import org.json.*;

/** JSON records shared by the phone-only tools and the existing Android library. */
final class PhoneOrganizer {
  private PhoneOrganizer() {}

  static JSONObject note(String id, JSONObject args) throws JSONException {
    String name = string(args, "title", 200);
    String content = string(args, "content", 20000);
    return new JSONObject()
        .put("id", id)
        .put("name", name.trim())
        .put("text", content)
        .put("updatedAt", System.currentTimeMillis());
  }

  private static String string(JSONObject args, String field, int max) throws JSONException {
    Object value = args.get(field);
    if (!(value instanceof String text)
        || text.codePoints().allMatch(Character::isWhitespace)
        || text.length() > max) throw new IllegalArgumentException("内容为空或超过字数限制");
    return text;
  }

  static void addTodo(JSONArray items, String id, String title) throws JSONException {
    if (id.codePoints().allMatch(Character::isWhitespace)
        || title.codePoints().allMatch(Character::isWhitespace)
        || title.length() > 2000) throw new IllegalArgumentException("请填写有效的待办");
    for (int i = 0; i < items.length(); i++) {
      JSONObject item = items.getJSONObject(i);
      if (id.equals(item.optString("id"))) {
        if (title.equals(item.optString("title"))) return;
        throw new IllegalArgumentException("已有不同的待办使用该编号");
      }
    }
    items.put(
        new JSONObject()
            .put("id", id)
            .put("title", title)
            .put("done", false)
            .put("createdAt", System.currentTimeMillis()));
  }

  static JSONObject setTodo(JSONArray items, String id, boolean done) throws JSONException {
    if (!id.codePoints().allMatch(Character::isWhitespace)) {
      for (int i = 0; i < items.length(); i++) {
        JSONObject item = items.getJSONObject(i);
        if (id.equals(item.optString("id"))) {
          item.put("done", done);
          return new JSONObject().put("id", id).put("done", done);
        }
      }
    }
    throw new IllegalArgumentException("待办不存在，请刷新列表");
  }

  static JSONObject notes(Map<String, ?> stored, JSONObject args) throws JSONException {
    List<JSONObject> items = new ArrayList<>();
    int skipped = 0;
    for (Map.Entry<String, ?> entry : stored.entrySet()) {
      try {
        JSONObject note = new JSONObject(String.valueOf(entry.getValue()));
        String content = note.optString("text");
        items.add(
            new JSONObject()
                .put("id", entry.getKey())
                .put("title", MobileForms.limit(note.optString("name"), 200))
                .put("content", MobileForms.limit(content, 600))
                .put("truncated", content.length() > 600)
                .put("updatedAt", note.optLong("updatedAt")));
      } catch (JSONException e) {
        skipped++;
      }
    }
    items.sort(
        Comparator.<JSONObject>comparingLong(x -> x.optLong("updatedAt"))
            .reversed()
            .thenComparing(x -> x.optString("id")));
    return page(items, args).put("unreadable", skipped);
  }

  static JSONObject todos(JSONArray stored, JSONObject args) throws JSONException {
    List<JSONObject> items = new ArrayList<>();
    for (int i = stored.length() - 1; i >= 0; i--) {
      JSONObject task = stored.getJSONObject(i);
      String title = task.optString("title");
      items.add(
          new JSONObject()
              .put("id", task.getString("id"))
              .put("title", MobileForms.limit(title, 600))
              .put("truncated", title.length() > 600)
              .put("done", task.optBoolean("done"))
              .put("createdAt", task.optLong("createdAt")));
    }
    return page(items, args);
  }

  private static JSONObject page(List<JSONObject> items, JSONObject args) throws JSONException {
    int from = Math.min(items.size(), Math.max(0, args.optInt("offset", 0)));
    int limit = Math.max(1, Math.min(20, args.optInt("limit", 20)));
    int end = Math.min(items.size(), from + limit);
    JSONArray result = new JSONArray();
    for (int i = from; i < end; i++) result.put(items.get(i));
    JSONObject response = new JSONObject().put("items", result).put("total", items.size());
    if (end < items.size()) response.put("nextOffset", end);
    return response;
  }
}
