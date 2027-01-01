package io.amadeus.mobile;

import java.util.ArrayList;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Line-oriented Markdown subset shared by the native timeline and the offline reader. Keep the
 * exact source of each table for copying. Never accept arbitrary HTML.
 */
final class ReadingBlocks {
  enum Type {
    PARAGRAPH,
    TITLE,
    QUOTE,
    BULLET,
    NUMBER,
    TABLE,
    RULE,
    FORMULA
  }

  static final class Block {
    final Type type;
    final String text;
    final int level;
    final List<List<String>> rows;

    Block(Type type, String text, int level, List<List<String>> rows) {
      this.type = type;
      this.text = text;
      this.level = level;
      this.rows = rows;
    }

    Block(Type type, String text, int level) {
      this(type, text, level, null);
    }
  }

  private static final Pattern HEADER = Pattern.compile("^ {0,3}(#{1,6})[ \\t]+(.+)$");
  private static final Pattern ITEM =
      Pattern.compile("^ {0,3}([-*+]|([0-9]{1,7})[.)])[ \\t]+(.+)$");
  private static final Pattern QUOTED = Pattern.compile("^ {0,3}>[ \\t]?(.*)$");
  private static final Pattern LINE = Pattern.compile("^ {0,3}(?:-{3,}|_{3,}|\\*{3,})[ \\t]*$");
  private static final Pattern ALIGN = Pattern.compile(":?-{3,}:?");

  private static List<String> cells(String line) {
    String s = line.trim();
    if (s.indexOf('|') < 0) return null;
    int start = s.startsWith("|") ? 1 : 0;
    StringBuilder cell = new StringBuilder();
    ArrayList<String> row = new ArrayList<>();
    int ticks = 0;
    for (int i = start; i < s.length(); i++) {
      char ch = s.charAt(i);
      if (ch == '\\' && i + 1 < s.length()) {
        char next = s.charAt(++i);
        if (next != '|' || ticks != 0) cell.append(ch);
        cell.append(next);
      } else if (ch == 96) {
        int n = 1;
        while (i + n < s.length() && s.charAt(i + n) == 96) n++;
        if (ticks == 0) ticks = n;
        else if (ticks == n) ticks = 0;
        cell.append(s, i, i + n);
        i += n - 1;
      } else if (ch == '|' && ticks == 0) {
        row.add(cell.toString().trim());
        cell.setLength(0);
        if (row.size() > 16) return null;
      } else cell.append(ch);
    }
    if (cell.length() > 0 || !s.endsWith("|")) row.add(cell.toString().trim());
    if (ticks != 0 || row.isEmpty() || row.size() > 16) return null;
    return row;
  }

  private static void flush(List<Block> out, StringBuilder text) {
    if (text.length() > 0) out.add(new Block(Type.PARAGRAPH, text.toString(), 0));
    text.setLength(0);
  }

  static List<Block> parse(String source) {
    List<Block> out = new ArrayList<>();
    String[] lines = source.split("\\r?\\n", -1);
    StringBuilder p = new StringBuilder();
    int pos = 0;
    String mathEnd = null;
    for (int i = 0; i < lines.length; i++) {
      if (out.size() >= 512) {
        flush(out, p);
        out.add(new Block(Type.PARAGRAPH, source.substring(pos), 0));
        break;
      }
      String s = lines[i], trimmed = s.trim();
      int start = pos, newline = source.indexOf('\n', pos);
      pos = newline < 0 ? source.length() : newline + 1;
      if (mathEnd != null) {
        p.append('\n').append(s);
        if (trimmed.equals(mathEnd)) {
          out.add(new Block(Type.FORMULA, p.toString(), 0));
          p.setLength(0);
          mathEnd = null;
        }
        continue;
      }
      if (trimmed.equals("$$") || trimmed.equals("\\[")) {
        flush(out, p);
        mathEnd = trimmed.equals("$$") ? "$$" : "\\]";
        p.append(s);
        continue;
      }
      if (trimmed.isEmpty()) {
        flush(out, p);
        continue;
      }
      if (i + 1 < lines.length && s.indexOf('|') >= 0 && lines[i + 1].indexOf('-') >= 0) {
        List<String> head = cells(s), sep = cells(lines[i + 1]);
        boolean valid =
            head != null
                && sep != null
                && head.size() == sep.size()
                && (head.size() > 1 || trimmed.startsWith("|") && trimmed.endsWith("|"));
        if (valid)
          for (String col : sep)
            if (!ALIGN.matcher(col).matches()) {
              valid = false;
              break;
            }
        if (valid) {
          flush(out, p);
          List<List<String>> rows = new ArrayList<>();
          rows.add(head);
          int last = i + 1;
          while (last + 1 < lines.length) {
            List<String> row = cells(lines[last + 1]);
            if (row == null || row.size() != head.size()) break;
            rows.add(row);
            last++;
          }
          // Consume only complete rows. Unrecognised rows remain readable below.
          for (int k = i + 1; k <= last; k++) {
            int nl = source.indexOf('\n', pos);
            pos = nl < 0 ? source.length() : nl + 1;
          }
          int end = pos;
          if (end > start && source.charAt(end - 1) == '\n') end--;
          if (end > start && source.charAt(end - 1) == '\r') end--;
          out.add(new Block(Type.TABLE, source.substring(start, end), 0, rows));
          i = last;
          continue;
        }
      }
      Matcher h = HEADER.matcher(s), q = QUOTED.matcher(s), m = ITEM.matcher(s);
      if (h.matches()) {
        flush(out, p);
        out.add(new Block(Type.TITLE, h.group(2), h.group(1).length()));
      } else if (q.matches()) {
        flush(out, p);
        out.add(new Block(Type.QUOTE, q.group(1), 0));
      } else if (m.matches()) {
        flush(out, p);
        out.add(
            new Block(
                m.group(2) == null ? Type.BULLET : Type.NUMBER,
                m.group(3),
                m.group(2) == null ? 0 : Integer.parseInt(m.group(2))));
      } else if (LINE.matcher(s).matches()) {
        flush(out, p);
        out.add(new Block(Type.RULE, "", 0));
      } else {
        if (p.length() > 0) p.append('\n');
        p.append(s);
      }
    }
    flush(out, p);
    return out;
  }

  private static void inline(StringBuilder out, String source) {
    MessageText.prose(
        source,
        (kind, text) -> {
          String safe = MessageText.escape(text);
          switch (kind) {
            case STRONG, HEADING -> out.append("<strong>").append(safe).append("</strong>");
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
  }

  static void html(StringBuilder out, String source, List<String> tables) {
    Type list = null;
    for (Block block : parse(source)) {
      if (list != null && list != block.type) {
        out.append(list == Type.NUMBER ? "</ol>" : "</ul>");
        list = null;
      }
      switch (block.type) {
        case TABLE -> {
          if (tables != null) {
            out.append("<header class='table-actions'><span>表格</span><a href='/table/")
                .append(tables.size())
                .append("'>复制表格</a></header>");
            tables.add(block.text);
          }
          boolean compact =
              block.rows.get(0).size() <= 4
                  && block.rows.stream()
                      .allMatch(row -> row.stream().allMatch(cell -> cell.length() <= 16));
          out.append("<div class='table-scroll' tabindex='0'>")
              .append(compact ? "<table class='compact'>" : "<table>")
              .append("<thead>");
          for (int row = 0; row < block.rows.size(); row++) {
            out.append("<tr>");
            for (String cell : block.rows.get(row)) {
              out.append(row == 0 ? "<th scope='col'>" : "<td>");
              inline(out, cell);
              out.append(row == 0 ? "</th>" : "</td>");
            }
            out.append("</tr>");
            if (row == 0) out.append("</thead><tbody>");
          }
          out.append("</tbody></table></div>");
        }
        case TITLE -> {
          int n = block.level;
          out.append("<h").append(n).append(" role='heading' aria-level='").append(n).append("'>");
          inline(out, block.text);
          out.append("</h").append(n).append(">");
        }
        case NUMBER, BULLET -> {
          if (list == null) {
            list = block.type;
            out.append(list == Type.NUMBER ? "<ol>" : "<ul>");
          }
          if (block.type == Type.NUMBER) out.append("<li value='").append(block.level).append("'>");
          else out.append("<li>");
          inline(out, block.text);
          out.append("</li>");
        }
        case QUOTE -> {
          out.append("<blockquote>");
          inline(out, block.text);
          out.append("</blockquote>");
        }
        case FORMULA ->
            out.append("<p class='math'>").append(MessageText.escape(block.text)).append("</p>");
        case RULE -> out.append("<hr>");
        default -> {
          out.append("<p>");
          inline(out, block.text);
          out.append("</p>");
        }
      }
    }
    if (list != null) out.append(list == Type.NUMBER ? "</ol>" : "</ul>");
  }
}
