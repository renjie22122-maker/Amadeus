package io.amadeus.mobile;

import static org.junit.Assert.*;

import java.util.List;
import org.junit.Test;

public class MessageTextTest {
  @Test
  public void multilineFencesPreserveBytesAndLanguage() {
    String code = "# heading\r\n\tlet t = '```';\r\n```\r\n **not bold** \r\n";
    String input =
        "中文\r\n````js title\r\n" + code + "````\r\nnext\r\n~~~html\r\n<p>hello</p>\r\n~~~";
    List<MessageText.Section> parts = MessageText.sections(input);
    assertEquals(4, parts.size());
    assertFalse(parts.get(0).code());
    assertEquals("中文\r\n", parts.get(0).text(input));
    assertEquals("js", parts.get(1).language);
    assertEquals(code, parts.get(1).text(input));
    assertEquals("next\r\n", parts.get(2).text(input));
    assertEquals("html", parts.get(3).language);
    assertEquals("<p>hello</p>\r\n", parts.get(3).text(input));
  }

  @Test
  public void unfinishedCodeAndInlineBackticksAreNotDiscarded() {
    String message = "Use `x` with **bold**\n  ~~~\nif (x)\n ```\n尾部";
    List<MessageText.Section> parts = MessageText.sections(message);
    assertEquals(2, parts.size());
    assertEquals("if (x)\n ```\n尾部", parts.get(1).text(message));
    String html = MessageText.html(message, parts, 0, message.length());
    assertTrue(html.contains("<code>x</code>"));
    assertTrue(html.contains("<strong>bold</strong>"));
    assertTrue(html.contains("href='/copy/1'"));
    assertTrue(html.contains("尾部"));
  }

  @Test
  public void escapedHtmlAndQuotedLinksCannotInjectMarkup() {
    String message =
        "# 标题\n- [label](https://example.test/a'b)\n"
            + "<img src=x onerror=alert(1)> [bad](javascript:alert(1))\n"
            + "```<img>\n</pre><script>test</script>&\"'\n```";
    String html = MessageText.html(message, MessageText.sections(message), 0, message.length());
    assertTrue(html.contains("role='heading'"));
    assertTrue(html.contains("https://example.test/a&#39;b"));
    assertFalse(html.contains("<img"));
    assertFalse(html.contains("<script"));
    assertFalse(html.contains("href='javascript"));
    assertTrue(html.contains("&lt;/pre&gt;"));
    assertTrue(html.contains("&amp;&quot;&#39;"));
  }

  @Test
  public void pagesPreserveOriginalUnicodeAndCodeIdentity() {
    String source = "```python\n" + "💡你好".repeat(16000) + "\r\n```\n";
    List<MessageText.Section> parts = MessageText.sections(source);
    StringBuilder copy = new StringBuilder();
    for (int from = 0; from < source.length(); ) {
      int end = MessageText.next(source, from, 23999);
      String page = source.substring(from, end);
      assertFalse(Character.isLowSurrogate(page.charAt(0)));
      assertFalse(Character.isHighSurrogate(page.charAt(page.length() - 1)));
      assertTrue(MessageText.html(source, parts, from, end).contains("href='/copy/0'"));
      copy.append(page);
      from = end;
    }
    assertEquals(source, copy.toString());
    assertEquals(3, MessageText.next("abc\r\nnext", 0, 4));
    assertEquals(2, MessageText.next("💡中文", 0, 1));
    assertEquals(2, MessageText.next("\r\n", 0, 1));
  }

  @Test
  public void limitsFragmentedRepliesWithoutDroppingRemainingContent() {
    String message = "~~~\nx\n~~~\n".repeat(5000) + "the end";
    List<MessageText.Section> parts = MessageText.sections(message);
    assertTrue(parts.size() < 5000);
    assertTrue(parts.get(parts.size() - 1).text(message).endsWith("the end"));
  }
}
