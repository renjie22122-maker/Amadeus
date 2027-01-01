package io.amadeus.mobile;

import static org.junit.Assert.*;

import java.io.IOException;
import java.io.InterruptedIOException;
import java.net.SocketTimeoutException;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;
import org.json.JSONObject;
import org.junit.Test;

public class RemoteTextTest {
  private static JSONObject page(Object text, Object next) throws Exception {
    return new JSONObject().put("text", text).put("next", next);
  }

  @Test
  public void fetchesFromZeroAndPreservesUnicodeWhitespaceAndQueryScope() throws Exception {
    String first = "中".repeat(8191) + "📖";
    String second = "🚀".repeat(8192);
    String last = "\r\n  尾页 e\u0301 👨‍👩‍👧‍👦 \n";
    List<String> requests = new ArrayList<>();
    String text =
        RemoteText.read(
            "中 &?/#",
            9007199254740991L,
            path -> {
              requests.add(path);
              switch (requests.size()) {
                case 1:
                  return page(first, 8192L);
                case 2:
                  return page(second, 16384);
                case 3:
                  return page(last, 0L);
                default:
                  throw new AssertionError("Unexpected request");
              }
            });
    String base =
        "/v1/history/text?conversationId=%E4%B8%AD+%26%3F%2F%23&id=9007199254740991&offset=";
    assertEquals(List.of(base + "0", base + "8192", base + "16384"), requests);
    assertEquals(first + second + last, text);
  }

  @Test
  public void rejectsInvalidScopeBeforeFetch() {
    RemoteText.Fetcher never =
        path -> {
          throw new AssertionError("Invalid request reached transport");
        };
    for (String id : new String[] {null, "", " ", "x".repeat(129), "\ud800"}) {
      assertThrows(IOException.class, () -> RemoteText.read(id, 1, never));
    }
    for (long event : new long[] {-1L, 0L, 9007199254740992L, Long.MAX_VALUE}) {
      assertThrows(IOException.class, () -> RemoteText.read("c", event, never));
    }
  }

  @Test
  public void malformedResponsesNeverProducePartialMessages() throws Exception {
    String full = "x".repeat(8192);
    for (JSONObject response :
        new JSONObject[] {
          null,
          new JSONObject(),
          new JSONObject().put("text", "incomplete"),
          new JSONObject().put("next", 0),
          page(JSONObject.NULL, 0),
          page(24, 0),
          page("x", JSONObject.NULL),
          page("x", "0"),
          page("x", false),
          page("x", 0.25),
          page("x", 1),
          page("", 0),
          page("", 8192),
          page("\ud800", 0),
          page("\udc00", 0),
          page(full + "x", 0),
          page(full, -1),
          page(full, 8191),
          page(full, 8193),
          page(full, 4294975488L),
          page(full, Long.MAX_VALUE)
        }) {
      AtomicInteger calls = new AtomicInteger();
      assertThrows(
          IOException.class,
          () ->
              RemoteText.read(
                  "c",
                  1,
                  path -> {
                    assertEquals(1, calls.incrementAndGet());
                    return response;
                  }));
    }
    for (JSONObject later :
        List.of(page(full, 8192), page(full, 1), page("", 0), page(full, 24576))) {
      AtomicInteger calls = new AtomicInteger();
      assertThrows(
          IOException.class,
          () ->
              RemoteText.read(
                  "c", 1, path -> calls.incrementAndGet() == 1 ? page(full, 8192) : later));
      assertEquals(2, calls.get());
    }
  }

  @Test
  public void acceptsExactlyTheLimitAndNeverFetchesBeyondIt() throws Exception {
    String full = "📖".repeat(8192);
    AtomicInteger count = new AtomicInteger();
    String text =
        RemoteText.read(
            "c",
            1,
            path -> {
              int n = count.incrementAndGet();
              return page(full, n == 64 ? 0 : n * 8192);
            });
    assertEquals(64, count.get());
    assertEquals(524288, text.codePointCount(0, text.length()));
    count.set(0);
    IOException error =
        assertThrows(
            IOException.class,
            () -> RemoteText.read("c", 1, path -> page(full, count.incrementAndGet() * 8192)));
    assertEquals(64, count.get());
    assertTrue(error.getMessage().contains("分段阅读历史"));
  }

  @Test
  public void interruptedReadsStopBeforeTheFirstRequestAndAfterAnyResponse() {
    AtomicInteger calls = new AtomicInteger();
    RemoteText.Fetcher interrupt =
        path -> {
          calls.incrementAndGet();
          Thread.currentThread().interrupt();
          return page("not delivered", 0);
        };
    try {
      Thread.currentThread().interrupt();
      assertThrows(InterruptedIOException.class, () -> RemoteText.read("c", 1, interrupt));
      assertTrue(Thread.interrupted());
      assertEquals(0, calls.get());
      assertThrows(InterruptedIOException.class, () -> RemoteText.read("c", 1, interrupt));
      assertTrue(Thread.interrupted());
      assertEquals(1, calls.get());
      assertThrows(
          InterruptedIOException.class,
          () ->
              RemoteText.read(
                  "c",
                  1,
                  path -> {
                    throw new InterruptedException();
                  }));
      assertTrue(Thread.currentThread().isInterrupted());
    } finally {
      Thread.interrupted();
    }
  }

  @Test
  public void failedSecondPageNeverReturnsTheFirstOrRetries() {
    AtomicInteger calls = new AtomicInteger();
    IOException error =
        assertThrows(
            IOException.class,
            () ->
                RemoteText.read(
                    "c",
                    1,
                    path -> {
                      if (calls.incrementAndGet() == 1) return page("a".repeat(8192), 8192);
                      throw new SocketTimeoutException("secret transport detail");
                    }));
    assertEquals(2, calls.get());
    assertTrue(error.getMessage().contains("超时"));
    assertFalse(error.getMessage().contains("secret"));
  }
}
