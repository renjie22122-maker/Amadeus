package io.amadeus.mobile;

import java.io.IOException;
import java.io.InterruptedIOException;
import java.net.SocketTimeoutException;
import java.net.URLEncoder;
import org.json.JSONObject;

/** Reconstruct one desktop message. Offsets in /v1/history/text count Unicode code points. */
final class RemoteText {
  private static final int PAGE = 8192;
  private static final int LIMIT = 524288;
  private static final long MAX_EVENT = 9_007_199_254_740_991L;

  private RemoteText() {}

  interface Fetcher {
    JSONObject get(String path) throws Exception;
  }

  static String read(String conversationId, long eventId, Fetcher fetcher) throws Exception {
    checkInterrupted();
    if (conversationId == null
        || conversationId.length() > 128
        || conversationId.trim().isEmpty()
        || points(conversationId) < 0
        || eventId < 1
        || eventId > MAX_EVENT
        || fetcher == null) {
      throw new IOException("无法识别对话或消息，请刷新后重试");
    }
    String path =
        "/v1/history/text?conversationId="
            + URLEncoder.encode(conversationId, "UTF-8")
            + "&id="
            + eventId
            + "&offset=";
    StringBuilder full = new StringBuilder(PAGE);
    int offset = 0;
    while (true) {
      checkInterrupted();
      JSONObject page;
      try {
        page = fetcher.get(path + offset);
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
        throw new InterruptedIOException("已取消读取全文");
      } catch (SocketTimeoutException e) {
        checkInterrupted();
        throw new IOException("读取全文超时，请检查连接后重试", e);
      } catch (InterruptedIOException e) {
        throw new InterruptedIOException("已取消读取全文");
      } catch (Exception e) {
        checkInterrupted();
        throw new IOException("未能读取完整消息，请检查电脑连接或刷新对话后重试", e);
      }
      checkInterrupted();
      if (page == null) throw malformed();
      Object textValue = page.opt("text");
      Object nextValue = page.opt("next");
      // optString/optInt can silently coerce null, strings, or an overflowing number.
      if (!(textValue instanceof String)
          || !(nextValue instanceof Integer || nextValue instanceof Long)) throw malformed();
      String text = (String) textValue;
      if (text.isEmpty() || text.length() > 2 * PAGE) throw malformed();
      int length = points(text);
      long next = ((Number) nextValue).longValue();
      int end = offset + length;
      if (length < 1 || length > PAGE || (next != 0 && (length != PAGE || next != end))) {
        throw malformed();
      }
      if (end > LIMIT || (end == LIMIT && next != 0)) {
        throw new IOException("消息超过手机全文阅读上限，请在任务进度中选择“分段阅读历史”");
      }
      full.append(text);
      checkInterrupted();
      if (next == 0) return full.toString();
      offset = end;
    }
  }

  // A lone UTF-16 surrogate is not a valid character and must never join across pages.
  private static int points(String value) {
    int count = 0;
    for (int i = 0; i < value.length(); ) {
      int cp = value.codePointAt(i);
      if (cp >= Character.MIN_SURROGATE && cp <= Character.MAX_SURROGATE) return -1;
      i += Character.charCount(cp);
      count++;
    }
    return count;
  }

  private static void checkInterrupted() throws InterruptedIOException {
    if (Thread.currentThread().isInterrupted()) throw new InterruptedIOException("已取消读取全文");
  }

  private static IOException malformed() {
    return new IOException("电脑返回的消息分段无效，无法确认全文完整性，请刷新对话后重试");
  }
}
