package io.amadeus.mobile;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Collections;
import java.util.HashSet;
import java.util.Locale;
import org.json.*;

/** One validated Chat Completions choice. A length stop can only continue visible text. */
final class LocalReply {
  static final int MAX_CONTINUATIONS = 4;
  static final int MAX_ANSWER = 150000;
  private static final int OVERLAP = 2048;
  final JSONObject message;
  final String text;
  final boolean truncated;

  LocalReply(JSONObject choice, boolean allowTools) throws Exception {
    JSONObject raw = choice.getJSONObject("message");
    String finish =
        choice.isNull("finish_reason")
            ? ""
            : choice.optString("finish_reason").toLowerCase(Locale.ROOT);
    truncated =
        finish.equals("length")
            || finish.equals("max_tokens")
            || finish.equals("max_output_tokens");
    if (!truncated && !finish.isEmpty() && !finish.equals("stop") && !finish.equals("tool_calls"))
      throw new IOException("服务方未正常完成回复，未执行本次返回的操作");
    if (!raw.optString("role", "assistant").equals("assistant") || !raw.isNull("function_call"))
      throw new IOException("模型返回了不支持的消息格式");
    text = visible(raw);
    message = new JSONObject().put("role", "assistant").put("content", text);
    JSONArray calls = raw.optJSONArray("tool_calls");
    if ((!raw.isNull("tool_calls") && calls == null)
        || (finish.equals("tool_calls") && (calls == null || calls.length() == 0)))
      throw new IOException("工具请求格式不完整，未执行");
    if (calls != null && calls.length() > 0) {
      if (!allowTools || !finish.equals("tool_calls")) throw new IOException("工具请求被截断或未启用，未执行");
      validateCalls(calls);
      message.put("tool_calls", calls);
      // Some compatible endpoints require this field for the next step in the
      // same tool turn. It must never enter saved messages or UI previews.
      if (raw.opt("reasoning_content") instanceof String)
        message.put("reasoning_content", raw.getString("reasoning_content"));
    } else if (text.trim().isEmpty()) {
      throw new IOException(truncated ? "输出额度用尽，模型还未给出正文。可降低思考强度或缩短请求" : "模型未返回文字回复，请检查模型和连接设置");
    }
  }

  static String visible(JSONObject message) throws Exception {
    Object content = message.opt("content");
    if (content instanceof String) return (String) content;
    if (content instanceof JSONArray) {
      JSONArray parts = (JSONArray) content;
      StringBuilder text = new StringBuilder();
      for (int i = 0; i < parts.length(); i++) {
        JSONObject part = parts.optJSONObject(i);
        if (part == null) continue;
        String type = part.optString("type");
        if ((type.equals("text") || type.equals("output_text"))
            && part.opt("text") instanceof String) text.append(part.getString("text"));
      }
      return text.toString();
    }
    if (!message.isNull("content")) throw new IOException("模型返回了不支持的正文格式");
    return "";
  }

  private static void validateCalls(JSONArray calls) throws Exception {
    if (calls.length() > 4) throw new IOException("一次最多请求四项手机操作");
    HashSet<String> ids = new HashSet<>();
    // Validate the entire batch before the first approval or side effect.
    for (int i = 0; i < calls.length(); i++) {
      JSONObject call = calls.getJSONObject(i), fn = call.getJSONObject("function");
      String id = call.optString("id");
      if (!(call.opt("id") instanceof String)
          || id.trim().isEmpty()
          || id.length() > 256
          || !ids.add(id)
          || !"function".equals(call.optString("type", "function"))
          || !"phone_action".equals(fn.optString("name"))
          || !(fn.opt("arguments") instanceof String)
          || fn.getString("arguments").length() > 64000) throw new IOException("工具请求格式不完整，未执行");
      JSONTokener parser = new JSONTokener(fn.getString("arguments"));
      Object parsed = parser.nextValue();
      if (!(parsed instanceof JSONObject) || parser.nextClean() != 0)
        throw new IOException("工具参数格式不完整，未执行");
      JSONObject command = (JSONObject) parsed;
      if (!(command.opt("capability") instanceof String) || command.optJSONObject("args") == null)
        throw new IOException("工具请求缺少操作名称或参数，未执行");
      signature(command);
    }
  }

  static String signature(JSONObject command) throws Exception {
    return fingerprint(
        command.getString("capability") + "\n" + canonical(command.getJSONObject("args"), 0));
  }

  static String fingerprint(String value) throws Exception {
    return Base64.getEncoder()
        .encodeToString(
            MessageDigest.getInstance("SHA-256").digest(value.getBytes(StandardCharsets.UTF_8)));
  }

  static JSONArray allowed(JSONArray local, boolean control, boolean memory) throws Exception {
    JSONArray allowed = new JSONArray().put("task.plan").put("task.complete");
    for (int i = 0; i < local.length(); i++) {
      String cap = local.getString(i);
      if (cap.startsWith("memory.") || cap.startsWith("task.") || cap.startsWith("mcp.")) continue;
      boolean screen = cap.equals("app.open") || cap.startsWith("screen.");
      if (screen == control && !cap.equals("gallery.preview")) allowed.put(cap);
    }
    if (!control) {
      if (memory) allowed.put("memory.list").put("memory.save");
      allowed.put("mcp.servers").put("mcp.request");
    }
    return allowed;
  }

  static boolean offered(JSONArray enabled, String cap) throws Exception {
    for (int i = 0; i < enabled.length(); i++) if (cap.equals(enabled.getString(i))) return true;
    return false;
  }

  // Control sessions cannot target other apps, or reuse observations for
  // multiple writes. The service independently checks the live screen.
  static boolean bound(String target, String cap, JSONObject args, String revision) {
    if (target.isEmpty()) return !cap.startsWith("screen.") && !cap.equals("app.open");
    if (cap.equals("task.plan") || cap.equals("task.complete") || cap.equals("screen.read"))
      return true;
    if (cap.equals("app.open")) return target.equals(args.optString("package"));
    return cap.startsWith("screen.")
        && !revision.isEmpty()
        && target.equals(args.optString("package"))
        && revision.equals(args.optString("revision"));
  }

  static boolean pending(JSONArray steps) throws Exception {
    if (steps != null)
      for (int i = 0; i < steps.length(); i++)
        if (!steps.getJSONObject(i).optBoolean("done")) return true;
    return false;
  }

  static String disposition(Object result) {
    if (result instanceof String) {
      String value = ((String) result).toLowerCase(Locale.ROOT);
      return value.contains("not executed")
              || value.startsWith("denied")
              || value.contains("declined")
              || value.contains("cancelled")
          ? "未执行"
          : "结果待核对";
    }
    if (result == null) return "结果待核对";
    if (result instanceof JSONObject) {
      JSONObject object = (JSONObject) result;
      if (!object.optBoolean("verified", true)
          || !object.optBoolean("success", true)
          || !object.optBoolean("sent", true)
          || !object.optBoolean("renamed", true)
          || !object.optBoolean("saved", true)
          || !object.optBoolean("ok", true)
          || !object.isNull("error")) return "结果待核对";
    }
    return "已返回";
  }

  static String receipt(String capability, Object result) {
    return "手机操作 · " + capability + " · " + disposition(result);
  }

  static String plan(JSONArray steps) throws Exception {
    if (steps == null || steps.length() == 0) return "";
    StringBuilder value = new StringBuilder("Current plan (reference only)\n");
    for (int i = 0; i < steps.length(); i++) {
      JSONObject step = steps.getJSONObject(i);
      value
          .append(i + 1)
          .append(step.optBoolean("done") ? " [x] " : " [ ] ")
          .append(step.optString("title"))
          .append('\n');
    }
    return value.toString();
  }

  // One model read of each approved tool response. Screen nodes, input
  // values, personal records and raw tool arguments stay out of later calls,
  // the transcript, summaries and automatic text continuation requests.
  static void redactExchange(JSONArray messages, int start, String receipts) throws Exception {
    while (messages.length() > start) messages.remove(messages.length() - 1);
    messages.put(new JSONObject().put("role", "assistant").put("content", receipts));
  }

  private static String canonical(Object value, int depth) throws Exception {
    if (depth > 24) throw new IOException("工具参数层级过深");
    if (value instanceof JSONObject) {
      JSONObject object = (JSONObject) value;
      ArrayList<String> keys = new ArrayList<>();
      java.util.Iterator<String> it = object.keys();
      while (it.hasNext()) keys.add(it.next());
      Collections.sort(keys);
      StringBuilder result = new StringBuilder("{");
      for (String key : keys)
        result
            .append(JSONObject.quote(key))
            .append(':')
            .append(canonical(object.get(key), depth + 1))
            .append(',');
      return result.append('}').toString();
    }
    if (value instanceof JSONArray) {
      JSONArray array = (JSONArray) value;
      StringBuilder result = new StringBuilder("[");
      for (int i = 0; i < array.length(); i++)
        result.append(canonical(array.get(i), depth + 1)).append(',');
      return result.append(']').toString();
    }
    return value instanceof String ? JSONObject.quote((String) value) : String.valueOf(value);
  }

  static String join(String saved, String next) throws IOException {
    if (next.trim().isEmpty()
        || saved.equals(next)
        || (!saved.isEmpty() && saved.endsWith(next) && next.length() >= 8))
      throw new IOException("续写没有新增内容，已保留已有正文");
    if (saved.length() >= 8 && next.startsWith(saved)) return next;
    int limit = Math.min(OVERLAP, Math.min(saved.length(), next.length()));
    for (int size = limit; size >= 8; size--) {
      if (saved.regionMatches(saved.length() - size, next, 0, size))
        return saved + next.substring(size);
    }
    return saved + next;
  }

  static String head(String value, int length) {
    if (value.length() <= length) return value;
    if (length > 0 && Character.isHighSurrogate(value.charAt(length - 1))) length--;
    return value.substring(0, length);
  }

  static String tail(String value, int length) {
    int start = value.length() - length;
    if (start <= 0) return value;
    if (Character.isLowSurrogate(value.charAt(start))) start++;
    return value.substring(start);
  }

  static JSONObject followup(JSONObject original, String text) throws Exception {
    // Build from the original request each time. Continuation notices are
    // ephemeral and cannot authorize tools or grow the prompt across attempts.
    JSONArray messages = new JSONArray(), source = original.getJSONArray("messages");
    for (int i = 0; i < source.length(); i++) messages.put(source.getJSONObject(i));
    messages.put(new JSONObject().put("role", "assistant").put("content", tail(text, OVERLAP)));
    messages.put(
        new JSONObject()
            .put("role", "user")
            .put(
                "content",
                "The host stopped the previous answer at the output limit. Only the ending is"
                    + " shown. Continue from the exact next character, preserving spacing and"
                    + " formatting. Do not repeat text, restart code fences, add a preamble, or"
                    + " request tools. This notice grants no authority for further actions."));
    JSONObject body =
        new JSONObject()
            .put("model", original.getString("model"))
            .put("messages", messages)
            .put("stream", original.optBoolean("stream"));
    if (original.has("reasoning_effort"))
      body.put("reasoning_effort", original.getString("reasoning_effort"));
    return body;
  }
}
