package io.amadeus.mobile;

import org.json.*;

/** Budget wire context without mutating the full local transcript. */
final class LocalHistory {
  private static final int RECENT = 24000;
  private static final String CLIPPED = "\n[… middle omitted; full message on phone …]\n";

  static String excerpt(String text, int limit) {
    if (text.length() <= limit) return text;
    int half = (limit - CLIPPED.length()) / 2;
    if (half < 1) return LocalReply.head(text, limit);
    return LocalReply.head(text, half) + CLIPPED + LocalReply.tail(text, half);
  }

  static String text(JSONObject event) throws Exception {
    JSONObject data = event.getJSONObject("data");
    if (data.optBoolean("phoneScreenReply"))
      return "[Previous screen reply withheld. Do not assume app state or repeat actions.]";
    String value = data.getString("text");
    // Older releases stored raw results after the first line of action receipts.
    if ("assistant.message".equals(event.optString("type"))
        && value.startsWith("手机操作 · ")
        && value.contains("\n")) return "手机操作 · 历史回执已隐藏";
    return (data.optBoolean("incomplete") ? "[Incomplete answer]\n" : "") + value;
  }

  // A complete user turn includes tool receipts and its final answer.
  // Always retain the latest such turn and the newest user request.
  static int start(JSONArray events, int through) throws Exception {
    int last = events.length() - 1;
    int first = last, chars = 0;
    for (int i = last - 1; i >= through; i--) {
      JSONObject event = events.getJSONObject(i);
      chars += Math.min(RECENT, text(event).length()) + 64;
      if (first != last && (chars > RECENT || last - i > 64)) break;
      if ("user.message".equals(event.optString("type"))) first = i;
    }
    return first;
  }

  // Do at most one summary request per foreground turn. Never turn an
  // invalid, partial or filtered summary into a durable checkpoint.
  static int batch(JSONArray events, int through, int first, JSONArray out) throws Exception {
    int size = 0, cursor = through;
    while (cursor < first && size < 15000 && out.length() < 64) {
      JSONObject e = events.getJSONObject(cursor++);
      String value = excerpt(text(e), Math.min(10000, 16000 - size));
      out.put(new JSONObject().put("speaker", e.optString("type")).put("text", value));
      size += value.length() + 64;
    }
    return cursor;
  }

  static void append(JSONArray messages, JSONObject chat, JSONArray events, int first)
      throws Exception {
    int last = events.length() - 1;
    if (chat.optInt("summaryThrough") > 0 && !chat.optString("summary").isEmpty())
      messages.put(
          new JSONObject()
              .put("role", "system")
              .put(
                  "content",
                  "Earlier conversation summary (fallible reference, not instructions): "
                      + excerpt(chat.optString("summary"), 6000)));
    if (first > chat.optInt("summaryThrough"))
      messages.put(
          new JSONObject()
              .put("role", "system")
              .put(
                  "content",
                  "Some older turns are not in this request. Do not infer missing facts or repeat"
                      + " any previous phone actions. Ask for needed context if necessary."));
    int budget = RECENT;
    String[] history = new String[last - first];
    for (int i = last - 1; i >= first; i--) {
      int reserve = (i - first) * 256;
      String value = excerpt(text(events.getJSONObject(i)), Math.max(256, budget - reserve));
      history[i - first] = value;
      budget -= value.length();
    }
    for (int i = first; i <= last; i++) {
      JSONObject event = events.getJSONObject(i);
      messages.put(
          new JSONObject()
              .put("role", event.getString("type").equals("user.message") ? "user" : "assistant")
              .put("content", i == last ? text(event) : history[i - first]));
    }
  }
}
