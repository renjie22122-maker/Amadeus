package io.amadeus.mobile;

import java.io.*;
import java.nio.charset.StandardCharsets;
import org.json.*;

/** Bounded non-replaying decoder for OpenAI-compatible SSE endpoints. */
final class LocalReplyStream {
  interface Listener {
    void progress(String text) throws IOException;
  }

  private static final int MAX_EVENT = 512 * 1024;
  private final StringBuilder answer = new StringBuilder();
  private final StringBuilder reasoning = new StringBuilder();
  private final Call[] calls = new Call[4];
  private final Listener listener;
  private String finish = "";
  private int count;
  private long lastPreview;
  private boolean ended;

  private static final class Call {
    String id = "";
    final StringBuilder name = new StringBuilder(), arguments = new StringBuilder();

    void append(JSONObject part) throws Exception {
      if (!part.isNull("type") && !part.optString("type").equals("function")) invalid();
      if (!part.isNull("id")) {
        if (!(part.opt("id") instanceof String)) invalid();
        String next = part.getString("id");
        if (!id.isEmpty() && !next.isEmpty() && !id.equals(next)) invalid();
        if (!next.isEmpty()) id = next;
      }
      JSONObject fn = part.optJSONObject("function");
      if (fn == null && !part.isNull("function")) invalid();
      if (fn != null) {
        if (!fn.isNull("name")) name.append(fn.getString("name"));
        if (!fn.isNull("arguments")) arguments.append(fn.getString("arguments"));
      }
      if (name.length() > 64 || arguments.length() > 64000 || id.length() > 256) invalid();
    }

    JSONObject toJson() throws Exception {
      return new JSONObject()
          .put("type", "function")
          .put("id", id)
          .put(
              "function",
              new JSONObject().put("name", name.toString()).put("arguments", arguments.toString()));
    }
  }

  LocalReplyStream(Listener listener) {
    this.listener = listener;
  }

  private static void invalid() throws IOException {
    throw new IOException("模型回复流不完整，未执行其中的工具请求");
  }

  LocalReply read(InputStream stream, boolean allowTools) throws Exception {
    // A misplaced newline or a long stream of keepalives must not grow the
    // response without bound. Reader handles UTF-8 characters split across reads.
    Reader in = new InputStreamReader(stream, StandardCharsets.UTF_8.newDecoder());
    StringBuilder line = new StringBuilder(), data = new StringBuilder();
    int total = 0;
    long started = System.nanoTime();
    char[] chunk = new char[8192];
    while (!ended) {
      if (Thread.currentThread().isInterrupted()) throw new InterruptedIOException("已停止");
      if (System.nanoTime() - started > 600_000_000_000L)
        throw new java.net.SocketTimeoutException("回复流超时");
      int n = in.read(chunk);
      if (n < 0) break;
      total += n;
      if (total > 32 * 1024 * 1024) throw new IOException("回复流过大");
      for (int i = 0; i < n && !ended; i++) {
        char ch = chunk[i];
        if (ch == '\n') {
          if (line.length() == 0) {
            event(data);
          } else {
            if (line.indexOf("data:") == 0) data.append(line, 5, line.length()).append('\n');
            line.setLength(0);
          }
        } else if (ch != '\r' && !(ch == '\ufeff' && total == n && i == 0)) line.append(ch);
        if (line.length() + data.length() > MAX_EVENT) throw new IOException("单段回复过大");
      }
    }
    if (!ended) {
      if (line.indexOf("data:") == 0) data.append(line, 5, line.length());
      event(data);
    }
    if (finish.isEmpty()) invalid();
    JSONObject message =
        new JSONObject().put("role", "assistant").put("content", answer.toString());
    if (calls[0] != null) {
      JSONArray out = new JSONArray();
      for (int i = 0; i < count; i++) {
        if (calls[i] == null) invalid();
        out.put(calls[i].toJson());
      }
      message.put("tool_calls", out);
      if (reasoning.length() > 0) message.put("reasoning_content", reasoning.toString());
    } else if (count != 0) invalid();
    return new LocalReply(
        new JSONObject().put("finish_reason", finish).put("message", message), allowTools);
  }

  private void event(StringBuilder data) throws Exception {
    if (data.length() == 0) return;
    String payload = data.toString().trim();
    data.setLength(0);
    if (payload.equals("[DONE]")) {
      ended = true;
      return;
    }
    if (payload.isEmpty()) return;
    JSONObject object = new JSONObject(payload);
    if (!object.isNull("error")) invalid();
    JSONArray choices = object.optJSONArray("choices");
    if (choices == null) invalid();
    if (choices.length() == 0) return; // usage-only trailer
    JSONObject first = choices.getJSONObject(0);
    if (!finish.isEmpty() || first.optInt("index", 0) != 0 || choices.length() > 1) invalid();
    JSONObject delta = first.optJSONObject("delta");
    if (delta != null) {
      if (!delta.isNull("function_call")
          || (!delta.isNull("role") && !delta.optString("role").equals("assistant"))) invalid();
      String text = LocalReply.visible(delta);
      if (!text.isEmpty()) {
        answer.append(text);
        if (answer.length() > LocalReply.MAX_ANSWER) throw new IOException("单次回复过长");
        long now = System.nanoTime();
        if (listener != null && (lastPreview == 0 || now - lastPreview >= 300_000_000L)) {
          listener.progress(answer.toString());
          lastPreview = now;
        }
      }
      if (!delta.isNull("reasoning_content")) {
        reasoning.append(delta.getString("reasoning_content"));
        if (reasoning.length() > 1024 * 1024) throw new IOException("思考内容过长");
      }
      if (!delta.isNull("tool_calls")) {
        JSONArray pieces = delta.getJSONArray("tool_calls");
        for (int i = 0; i < pieces.length(); i++) {
          JSONObject piece = pieces.getJSONObject(i);
          int index = piece.optInt("index", -1);
          if (index < 0 || index >= calls.length) invalid();
          if (calls[index] == null) calls[index] = new Call();
          calls[index].append(piece);
          count = Math.max(count, index + 1);
        }
      }
    }
    if (!first.isNull("finish_reason")) finish = first.getString("finish_reason");
  }
}
