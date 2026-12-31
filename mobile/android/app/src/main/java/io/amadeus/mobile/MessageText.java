package io.amadeus.mobile;

import java.util.ArrayList;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Small Markdown subset shared by the chat and the offline reader. Never rewrite the source. */
final class MessageText {
  private MessageText() {}

  // Only fence lines can start or end a block. Backticks inside a literal stay unmodified.
  private static final Pattern FENCE = Pattern.compile("(?m)^ {0,3}(`{3,}|~{3,})([^\\r\\n]*)");
  private static final Pattern INLINE =
      Pattern.compile(
          "(?m)^#{1,6}[ \\t]+([^\\r\\n]+)|^ {0,3}[-*+][ \\t]+|^> +"
              + "|\\*\\*([^\\r\\n]{1,512}?)\\*\\*|`([^`\\r\\n]+)`"
              + "|\\[([^\\]\\r\\n]{1,256})\\]\\((https?://[^\\s)<>]{1,2048})\\)"
              + "|(https?://[^\\s<>，。！？、）]{1,2048})");

  static final class Section {
    final int from, to;
    final String language;

    Section(int from, int to, String language) {
      this.from = from;
      this.to = to;
      this.language = language;
    }

    boolean code() {
      return language != null;
    }

    String text(String source) {
      return source.substring(from, to);
    }
  }

  static List<Section> sections(String text) {
    List<Section> result = new ArrayList<>();
    int start = 0;
    String fence = null, language = null;
    Matcher m = FENCE.matcher(text);
    while (m.find()) {
      String marker = m.group(1), info = m.group(2).trim();
      if (fence == null) {
        if (marker.charAt(0) == '`' && info.indexOf('`') >= 0) continue;
        if (m.start() > start) result.add(new Section(start, m.start(), null));
        fence = marker;
        language = info.split("\\s+", 2)[0];
      } else {
        if (!info.isEmpty()
            || marker.charAt(0) != fence.charAt(0)
            || marker.length() < fence.length()) continue;
        result.add(new Section(start, m.start(), language));
        fence = null;
      }
      start = m.end();
      if (start < text.length() && text.charAt(start) == '\r') start++;
      if (start < text.length() && text.charAt(start) == '\n') start++;
      // Extremely fragmented input remains readable as plain text.
      if (fence == null && result.size() >= 4096) break;
    }
    if (start < text.length() || fence != null)
      result.add(new Section(start, text.length(), fence == null ? null : language));
    return result;
  }

  enum Kind {
    TEXT,
    HEADING,
    STRONG,
    CODE,
    LINK,
    MARKER
  }

  interface Writer {
    void emit(Kind kind, String value);
  }

  static void prose(String text, Writer writer) {
    Matcher m = INLINE.matcher(text);
    int start = 0;
    while (m.find()) {
      if (m.start() > start) writer.emit(Kind.TEXT, text.substring(start, m.start()));
      if (m.group(1) != null) {
        String heading = m.group(1);
        if (heading.length() > 4 && heading.startsWith("**") && heading.endsWith("**"))
          heading = heading.substring(2, heading.length() - 2);
        writer.emit(Kind.HEADING, heading);
      } else if (m.group(2) != null) writer.emit(Kind.STRONG, m.group(2));
      else if (m.group(3) != null) writer.emit(Kind.CODE, m.group(3));
      else if (m.group(4) != null) {
        // Show the actual target in both surfaces, even for a misleading label.
        writer.emit(Kind.TEXT, m.group(4) + " (");
        writer.emit(Kind.LINK, m.group(5));
        writer.emit(Kind.TEXT, ")");
      } else if (m.group(6) != null) writer.emit(Kind.LINK, m.group(6));
      else writer.emit(Kind.MARKER, m.group().startsWith(">") ? "│ " : "•  ");
      start = m.end();
    }
    if (start < text.length()) writer.emit(Kind.TEXT, text.substring(start));
  }

  static String escape(String text) {
    return text.replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace("\"", "&quot;")
        .replace("'", "&#39;");
  }

  static String html(String source, List<Section> sections, int from, int to) {
    StringBuilder out = new StringBuilder();
    for (int i = 0; i < sections.size(); i++) {
      Section part = sections.get(i);
      if (part.from >= to) break;
      if (part.to <= from) continue;
      String body = source.substring(Math.max(from, part.from), Math.min(to, part.to));
      if (part.code()) {
        out.append("<section><header><span>")
            .append(part.language.isEmpty() ? "代码" : escape(part.language))
            .append("</span><a href='/copy/")
            .append(i)
            .append("'>复制代码</a></header>")
            .append("<pre><code>")
            .append(escape(body))
            .append("</code></pre></section>");
      } else {
        out.append("<div class='prose'>");
        prose(
            body,
            (kind, text) -> {
              String safe = escape(text);
              switch (kind) {
                case HEADING ->
                    out.append("<b class='heading' role='heading' aria-level='2'>")
                        .append(safe)
                        .append("</b>");
                case STRONG -> out.append("<strong>").append(safe).append("</strong>");
                case CODE -> out.append("<code>").append(safe).append("</code>");
                case LINK ->
                    out.append("<a rel='noreferrer' href='")
                        .append(safe)
                        .append("'>")
                        .append(safe)
                        .append("</a>");
                case MARKER -> out.append("<b class='marker'>").append(safe).append("</b>");
                default -> out.append(safe);
              }
            });
        out.append("</div>");
      }
    }
    return out.toString();
  }

  // Positions are UTF-16 offsets. Prefer complete lines and never split CRLF or a surrogate pair.
  static int next(String text, int start, int limit) {
    if (start < 0 || start > text.length() || limit <= 0) throw new IllegalArgumentException();
    int end = start + Math.min(text.length() - start, limit);
    if (end < text.length()) {
      for (int line = end - 1; line > start + limit / 2; line--)
        if (text.charAt(line) == '\n') return line + 1;
      if (Character.isSurrogatePair(text.charAt(end - 1), text.charAt(end))
          || (text.charAt(end) == '\n' && text.charAt(end - 1) == '\r')) {
        return end - 1 == start ? end + 1 : end - 1;
      }
    }
    return end;
  }
}
