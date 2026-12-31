package io.amadeus.mobile;

import static org.junit.Assert.*;

import java.io.*;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import org.json.*;
import org.junit.Test;

public class LocalReplyTest {
  private static JSONObject choice(Object content, String finish) throws Exception {
    return new JSONObject()
        .put("message", new JSONObject().put("content", content))
        .put("finish_reason", finish);
  }

  private static JSONObject tool(String id, String arg) throws Exception {
    return new JSONObject()
        .put("id", id)
        .put("type", "function")
        .put("function", new JSONObject().put("name", "phone_action").put("arguments", arg));
  }

  private static String event(JSONObject delta, String finish) throws Exception {
    return "data: "
        + new JSONObject()
            .put(
                "choices",
                new JSONArray()
                    .put(new JSONObject().put("delta", delta).put("finish_reason", finish)))
        + "\r\n\r\n";
  }

  private static InputStream fragmented(String data) {
    return new ByteArrayInputStream(data.getBytes(StandardCharsets.UTF_8)) {
      @Override
      public synchronized int read(byte[] out, int offset, int length) {
        return super.read(out, offset, Math.min(1, length));
      }
    };
  }

  @Test
  public void resumesExactSuffixWithoutToolsOrStoredSyntheticPrompts() throws Exception {
    JSONArray history =
        new JSONArray().put(new JSONObject().put("role", "user").put("content", "题目"));
    JSONObject request =
        new JSONObject()
            .put("model", "demo")
            .put("stream", true)
            .put("messages", history)
            .put("tools", new JSONArray().put("phone_action"))
            .put("reasoning_effort", "high");
    for (String stop : new String[] {"length", "MAX_TOKENS", "max_output_tokens"}) {
      LocalReply first = new LocalReply(choice("开头第一段是完整的句子", stop), true);
      assertTrue(first.truncated);
      JSONObject next = LocalReply.followup(request, first.text);
      assertFalse(next.has("tools"));
      assertEquals("high", next.getString("reasoning_effort"));
      assertEquals(3, next.getJSONArray("messages").length());
      assertEquals(1, history.length());
      assertTrue(request.has("tools"));
      assertEquals("开头第一段是完整的句子\n  end", LocalReply.join(first.text, "第一段是完整的句子\n  end"));
      assertThrows(IOException.class, () -> LocalReply.join(first.text, first.text));
    }
    assertEquals("a\n\n   b", LocalReply.join("a\n\n", "   b"));
    assertThrows(IOException.class, () -> LocalReply.join("好", "好"));
    assertEquals("", LocalReply.head("😀", 1));
    assertEquals("", LocalReply.tail("😀", 1));
  }

  @Test
  public void acceptsTextPartsButNoReasoningOrFilteredOutputs() throws Exception {
    JSONArray parts =
        new JSONArray()
            .put(new JSONObject().put("type", "reasoning").put("text", "private"))
            .put(new JSONObject().put("type", "text").put("text", "正文"));
    assertEquals("正文", new LocalReply(choice(parts, "stop"), false).text);
    assertThrows(IOException.class, () -> new LocalReply(choice("abc", "content_filter"), true));
    assertThrows(IOException.class, () -> new LocalReply(choice(JSONObject.NULL, "length"), true));
  }

  @Test
  public void rejectsUnexpectedTruncatedOrPartiallyMalformedToolBatches() throws Exception {
    String args = "{\"capability\":\"screen.read\",\"args\":{}}";
    JSONObject reply = choice("先读取", "tool_calls");
    JSONArray calls = new JSONArray().put(tool("a", args));
    reply.getJSONObject("message").put("tool_calls", calls);
    assertThrows(IOException.class, () -> new LocalReply(reply, false));
    assertEquals(1, new LocalReply(reply, true).message.getJSONArray("tool_calls").length());
    for (String status : new String[] {"length", "stop", ""}) {
      reply.put("finish_reason", status);
      assertThrows(IOException.class, () -> new LocalReply(reply, true));
    }
    reply.put("finish_reason", "tool_calls");
    calls.put(tool("a", args));
    assertThrows(IOException.class, () -> new LocalReply(reply, true));
    calls.put(1, tool("b", args + " tail"));
    assertThrows(Exception.class, () -> new LocalReply(reply, true));
    assertEquals(
        LocalReply.signature(
            new JSONObject("{\"capability\":\"todo\",\"args\":{\"a\":1,\"b\":2}}")),
        LocalReply.signature(
            new JSONObject(
                "{\"id\":\"changed\",\"capability\":\"todo\",\"args\":{\"b\":2,\"a\":1}}")));
  }

  @Test
  public void decodesFragmentedSseOnlyAfterAnExplicitFinish() throws Exception {
    String prefix =
        ": keepalive\r\n\r\n"
            + event(new JSONObject().put("reasoning_content", "private"), null)
            + event(new JSONObject().put("content", "中文😀"), null);
    ArrayList<String> previews = new ArrayList<>();
    String tail = event(new JSONObject(), "length") + "data: [DONE]\r\n\r\n";
    LocalReply reply = new LocalReplyStream(previews::add).read(fragmented(prefix + tail), true);
    assertEquals("中文😀", reply.text);
    assertTrue(reply.truncated);
    assertEquals(1, previews.size());
    assertEquals(reply.text, previews.get(0));
    assertFalse(reply.message.has("reasoning_content"));
    assertThrows(
        IOException.class, () -> new LocalReplyStream(null).read(fragmented(prefix), true));
    assertThrows(
        IOException.class,
        () -> new LocalReplyStream(null).read(fragmented(prefix + "data: [DONE]\n\n"), true));
  }

  @Test
  public void toolArgumentsAreAssembledPrivatelyAndNeverOnLengthStop() throws Exception {
    String args = "{\"capability\":\"notes.create\",\"args\":{\"title\":\"private\"}}";
    JSONObject one = tool("id", args.substring(0, 5)).put("index", 0);
    JSONObject two =
        new JSONObject()
            .put("index", 0)
            .put("type", JSONObject.NULL)
            .put("function", new JSONObject().put("arguments", args.substring(5)));
    String chunks =
        event(new JSONObject().put("tool_calls", new JSONArray().put(one)), null)
            + event(
                new JSONObject()
                    .put("role", JSONObject.NULL)
                    .put("tool_calls", new JSONArray().put(two)),
                null);
    ArrayList<String> previews = new ArrayList<>();
    LocalReply reply =
        new LocalReplyStream(previews::add)
            .read(fragmented(chunks + event(new JSONObject(), "tool_calls")), true);
    assertTrue(previews.isEmpty());
    assertEquals(
        args,
        reply
            .message
            .getJSONArray("tool_calls")
            .getJSONObject(0)
            .getJSONObject("function")
            .getString("arguments"));
    assertThrows(
        IOException.class,
        () ->
            new LocalReplyStream(null)
                .read(fragmented(chunks + event(new JSONObject(), "length")), true));
  }

  @Test
  public void toolPayloadsDisappearAfterOneObservationAndFromHistoricalContext() throws Exception {
    JSONArray messages =
        new JSONArray()
            .put(new JSONObject().put("role", "user").put("content", "go"))
            .put(new JSONObject().put("tool_calls", "secret input"))
            .put(new JSONObject().put("role", "tool").put("content", "secret output"));
    String receipt = LocalReply.receipt("screen.read", new JSONObject().put("text", "secret"));
    LocalReply.redactExchange(messages, 1, receipt);
    assertEquals(2, messages.length());
    assertFalse(messages.toString().contains("secret"));
    assertTrue(messages.toString().contains("screen.read"));
    JSONObject legacy = message(false, "手机操作 · screen.read\nsecret output");
    assertFalse(LocalHistory.text(legacy).contains("secret"));
    JSONObject answer = message(false, "private answer");
    answer.getJSONObject("data").put("phoneScreenReply", true);
    assertFalse(LocalHistory.text(answer).contains("private answer"));
    assertEquals("private answer", answer.getJSONObject("data").getString("text"));
  }

  @Test
  public void controlToolsStayInTheSelectedAppAndRequireCurrentRevision() throws Exception {
    JSONArray available =
        new JSONArray()
            .put("screen.read")
            .put("screen.input")
            .put("app.open")
            .put("notes.create")
            .put("gallery.preview");
    JSONArray controlled = LocalReply.allowed(available, true, true);
    JSONArray standard = LocalReply.allowed(available, false, true);
    for (String cap : new String[] {"task.plan", "task.complete"}) {
      assertTrue(LocalReply.offered(controlled, cap));
      assertTrue(LocalReply.offered(standard, cap));
    }
    for (String cap : new String[] {"memory.save", "mcp.request", "notes.create"}) {
      assertTrue(LocalReply.offered(standard, cap));
      assertFalse(LocalReply.offered(controlled, cap));
    }
    for (String cap : new String[] {"screen.read", "app.open", "screen.input"}) {
      assertTrue(LocalReply.offered(controlled, cap));
      assertFalse(LocalReply.offered(standard, cap));
    }
    assertFalse(LocalReply.offered(standard, "memory.forget"));
    assertFalse(LocalReply.offered(standard, "screen.tap"));
    assertFalse(LocalReply.offered(controlled, "screen.tap"));
    assertTrue(LocalReply.bound("selected", "screen.read", new JSONObject(), ""));
    JSONObject args = new JSONObject().put("package", "selected").put("revision", "r1");
    assertTrue(LocalReply.bound("selected", "app.open", args, ""));
    assertFalse(LocalReply.bound("other", "app.open", args, ""));
    for (String cap :
        new String[] {
          "screen.click", "screen.input", "screen.back", "screen.home", "screen.scroll"
        }) {
      assertTrue(LocalReply.bound("selected", cap, args, "r1"));
      assertFalse(LocalReply.bound("other", cap, args, "r1"));
      assertFalse(LocalReply.bound("selected", cap, args, "r2"));
      assertFalse(LocalReply.bound("selected", cap, args, ""));
      assertFalse(LocalReply.bound("", cap, args, "r1"));
    }
  }

  @Test
  public void planTracksPendingItemsWithoutRetainingEvidenceOrReadingUserMarkers()
      throws Exception {
    JSONArray plan =
        new JSONArray()
            .put(
                new JSONObject()
                    .put("title", "1 [ ] title")
                    .put("done", true)
                    .put("evidence", "private"));
    assertFalse(LocalReply.pending(plan));
    plan.put(new JSONObject().put("title", "second").put("done", false));
    assertTrue(LocalReply.pending(plan));
    assertTrue(LocalReply.plan(plan).contains("2 [ ] second"));
    assertFalse(LocalReply.plan(plan).contains("private"));
    assertEquals("未执行", LocalReply.disposition("User declined; not executed"));
    assertEquals("结果待核对", LocalReply.disposition(new JSONObject().put("verified", false)));
    assertEquals("已返回", LocalReply.disposition(new JSONObject().put("saved", true)));
  }

  @Test
  public void rejectsOversizedEventsBeforePublishingPreviews() throws Exception {
    ArrayList<String> previews = new ArrayList<>();
    String oversized = event(new JSONObject().put("content", "x".repeat(524288)), "stop");
    assertThrows(
        IOException.class,
        () ->
            new LocalReplyStream(previews::add)
                .read(new ByteArrayInputStream(oversized.getBytes(StandardCharsets.UTF_8)), false));
    assertTrue(previews.isEmpty());
  }

  private static JSONObject message(boolean user, String text) throws Exception {
    return new JSONObject()
        .put("type", user ? "user.message" : "assistant.message")
        .put("data", new JSONObject().put("text", text));
  }

  @Test
  public void historyBoundsLargePriorTurnsAndPreservesOriginalAndLatestRequest() throws Exception {
    String longText = "😀".repeat(25000);
    JSONArray events =
        new JSONArray()
            .put(message(true, "first"))
            .put(message(false, longText))
            .put(message(true, "second"))
            .put(message(false, longText))
            .put(message(true, "latest"));
    int start = LocalHistory.start(events, 0);
    assertEquals(2, start);
    JSONArray batch = new JSONArray();
    assertEquals(2, LocalHistory.batch(events, 0, start, batch));
    assertTrue(batch.getJSONObject(1).getString("text").length() <= 10000);
    JSONArray messages = new JSONArray();
    LocalHistory.append(messages, new JSONObject(), events, start);
    assertEquals("latest", messages.getJSONObject(messages.length() - 1).getString("content"));
    assertTrue(messages.getJSONObject(messages.length() - 2).getString("content").length() < 24000);
    assertEquals(longText, LocalHistory.text(events.getJSONObject(3)));
  }
}
