package io.amadeus.mobile;

import static org.junit.Assert.*;

import java.util.ArrayList;
import java.util.List;
import org.junit.Test;

public class ReadingBlocksTest {
  private static String html(String source, List<String> tables) {
    return MessageText.html(source, MessageText.sections(source), 0, source.length(), tables);
  }

  @Test
  public void keepsInlineSpansAndListNumbers() {
    String s = "## **标题**\n\n段落一\n下一行\n\n> 注意 `--check`\n7. 先确认\n9. 再执行\n- **事项**\n---\n完成";
    String result = html(s, new ArrayList<>());
    assertTrue(result.contains("<h2 role='heading' aria-level='2'><strong>标题</strong></h2>"));
    assertTrue(result.contains("<p>段落一\n下一行</p>"));
    assertTrue(result.contains("<blockquote>注意 <code>--check</code></blockquote>"));
    assertTrue(result.contains("<ol><li value='7'>先确认</li><li value='9'>再执行</li></ol>"));
    assertTrue(result.contains("<ul><li><strong>事项</strong></li></ul><hr><p>完成</p>"));
  }

  @Test
  public void tablePreservesMarkdownCrLfAndCellContent() {
    String block = "| 项目 | 备注 |\r\n| :--- | ---: |\r\n| A\\|B | `x|y` |\r\n| **强** | <tag> |";
    List<String> tables = new ArrayList<>();
    String out = html("前\r\n" + block + "\r\n后", tables);
    assertEquals(List.of(block), tables);
    assertTrue(out.contains("href='/table/0'"));
    assertTrue(out.contains("<table class='compact'>"));
    assertTrue(out.contains("<td>A|B</td><td><code>x|y</code></td>"));
    assertTrue(out.contains("&lt;tag&gt;"));
    assertTrue(out.contains("</table></div><p>后</p>"));
    assertFalse(out.contains("<tag>"));
  }

  @Test
  public void fencesNeverBecomeTablesOrConsumeCopyIndices() {
    String table = "name | value\n--- | ---\nq | 1";
    List<String> indexes = new ArrayList<>();
    String out = html(table + "\n\n```txt\n" + table + "\n```\n" + table, indexes);
    assertEquals(List.of(table, table), indexes);
    assertTrue(out.contains("href='/table/1'"));
    assertTrue(out.contains("href='/copy/1'"));
    assertTrue(out.contains("<pre><code>" + table));
  }

  @Test
  public void malformedTablesAndMultiLineFormulasRemainText() {
    String t = "A | B\n---|---|---\n4 | 5\n\n$$\n- x\n+ y\n$$\n\n| x | y |";
    List<String> tables = new ArrayList<>();
    String out = html(t, tables);
    assertTrue(tables.isEmpty());
    assertTrue(out.contains("A | B"));
    assertTrue(out.contains("$$\n- x\n+ y\n$$"));
    assertTrue(out.contains("| x | y |"));
  }

  @Test
  public void excessiveFragmentationFallsBackWithoutTruncating() {
    String s = "# Heading\n".repeat(1600) + "最后一行";
    List<ReadingBlocks.Block> blocks = ReadingBlocks.parse(s);
    assertTrue(blocks.size() < 520);
    assertTrue(blocks.get(blocks.size() - 1).text.endsWith("最后一行"));
  }
}
