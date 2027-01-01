package io.amadeus.mobile;

import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.graphics.*;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.text.*;
import android.text.style.*;
import android.view.*;
import android.widget.*;
import java.util.ArrayList;
import java.util.List;

final class ChatUi {
  static int dp(Context c, float value) {
    return Math.round(value * c.getResources().getDisplayMetrics().density);
  }

  static GradientDrawable rounded(int color, float radius, Context c) {
    GradientDrawable d = new GradientDrawable();
    d.setColor(color);
    d.setCornerRadius(dp(c, radius));
    return d;
  }

  static TextView label(Context c, String text, int size, int color) {
    TextView v = new TextView(c);
    v.setText(text);
    v.setTextSize(size);
    v.setTextColor(color);
    v.setFontFeatureSettings("kern");
    return v;
  }

  static CharSequence markdown(String text) {
    SpannableStringBuilder out = new SpannableStringBuilder();
    MessageText.prose(
        text,
        (kind, value) -> {
          int start = out.length();
          out.append(value);
          int end = out.length();
          int flags = Spannable.SPAN_EXCLUSIVE_EXCLUSIVE;
          if (kind == MessageText.Kind.HEADING)
            out.setSpan(new RelativeSizeSpan(1.16f), start, end, flags);
          switch (kind) {
            case HEADING, STRONG, MARKER ->
                out.setSpan(new StyleSpan(Typeface.BOLD), start, end, flags);
            case CODE -> {
              out.setSpan(new TypefaceSpan("monospace"), start, end, flags);
              out.setSpan(new BackgroundColorSpan(0x236d61dc), start, end, flags);
            }
            case LINK ->
                out.setSpan(
                    new URLSpan(value) {
                      @Override
                      public void onClick(View view) {
                        openLink(view.getContext(), Uri.parse(getURL()));
                      }
                    },
                    start,
                    end,
                    flags);
            default -> {}
          }
        });
    return out;
  }

  static void openLink(Context context, Uri url) {
    if (!("https".equals(url.getScheme()) || "http".equals(url.getScheme()))
        || url.getHost() == null
        || url.getUserInfo() != null
        || url.toString().indexOf('\\') >= 0
        || "amadeus.local".equalsIgnoreCase(url.getHost())) {
      Toast.makeText(context, "无法确认链接地址，请复制原文核对", Toast.LENGTH_SHORT).show();
      return;
    }
    new android.app.AlertDialog.Builder(context)
        .setTitle("在浏览器中打开？")
        .setMessage(url.toString())
        .setNegativeButton("取消", null)
        .setPositiveButton(
            "打开",
            (d, w) -> {
              try {
                context.startActivity(
                    new Intent(Intent.ACTION_VIEW, url).addCategory(Intent.CATEGORY_BROWSABLE));
              } catch (RuntimeException e) {
                Toast.makeText(context, "无法打开链接", Toast.LENGTH_SHORT).show();
              }
            })
        .show();
  }

  static void copy(Context c, String source, String label) {
    // Never send a very large string through Binder or silently copy just its prefix.
    if (source.length() > 160000) {
      ArrayList<Integer> cuts = new ArrayList<>();
      ArrayList<String> titles = new ArrayList<>();
      cuts.add(0);
      while (cuts.get(cuts.size() - 1) < source.length()) {
        int start = cuts.get(cuts.size() - 1);
        int end = MessageText.next(source, start, 160000);
        titles.add("第 " + cuts.size() + " 段  ·  " + (start + 1) + " – " + end);
        cuts.add(end);
      }
      new android.app.AlertDialog.Builder(c)
          .setTitle(label + "较长，请分段复制")
          .setItems(
              titles.toArray(new String[0]),
              (dialog, i) ->
                  copy(c, source.substring(cuts.get(i), cuts.get(i + 1)), "第 " + (i + 1) + " 段"))
          .setNegativeButton("关闭", null)
          .show();
      return;
    }
    try {
      c.getSystemService(ClipboardManager.class)
          .setPrimaryClip(ClipData.newPlainText("Amadeus", source));
      // Newer Android versions show their own clipboard confirmation.
      if (android.os.Build.VERSION.SDK_INT < 33)
        Toast.makeText(c, label + "已复制", Toast.LENGTH_SHORT).show();
    } catch (RuntimeException e) {
      Toast.makeText(c, "复制失败，请长按选择文字", Toast.LENGTH_SHORT).show();
    }
  }

  static TextView action(Context c, String title, int accent) {
    TextView v = label(c, title, 14, accent);
    v.setMinHeight(dp(c, 48));
    v.setMinWidth(dp(c, 48));
    v.setGravity(Gravity.CENTER);
    v.setPadding(dp(c, 8), dp(c, 4), dp(c, 8), dp(c, 4));
    v.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
    v.setFocusable(true);
    android.util.TypedValue ripple = new android.util.TypedValue();
    if (c.getTheme().resolveAttribute(android.R.attr.selectableItemBackground, ripple, true))
      v.setBackgroundResource(ripple.resourceId);
    v.setAccessibilityDelegate(
        new View.AccessibilityDelegate() {
          @Override
          public void onInitializeAccessibilityNodeInfo(
              View host, android.view.accessibility.AccessibilityNodeInfo info) {
            super.onInitializeAccessibilityNodeInfo(host, info);
            info.setClassName(Button.class.getName());
          }
        });
    return v;
  }

  private static void readingStyle(TextView v, int accent) {
    Context c = v.getContext();
    v.setTextIsSelectable(true);
    v.setLinkTextColor(accent);
    v.setMovementMethod(android.text.method.LinkMovementMethod.getInstance());
    v.setLineSpacing(dp(c, 3), 1.08f);
    v.setBreakStrategy(Layout.BREAK_STRATEGY_SIMPLE);
    v.setHyphenationFrequency(Layout.HYPHENATION_FREQUENCY_NONE);
  }

  // Use a single selectable view for adjacent paragraphs. Lists keep their
  // hanging indent when a line wraps; quotes retain a visible left rule.
  private static void appendProse(
      Context c,
      SpannableStringBuilder dest,
      ReadingBlocks.Block part,
      ReadingBlocks.Type previous,
      int accent,
      int muted) {
    ReadingBlocks.Type type = part.type;
    boolean ordered = type == ReadingBlocks.Type.NUMBER;
    boolean listed = type == ReadingBlocks.Type.BULLET || ordered;
    if (dest.length() > 0) {
      dest.append('\n');
      if (!(previous == type && (listed || type == ReadingBlocks.Type.QUOTE))) {
        int start = dest.length();
        dest.append('\n');
        dest.setSpan(
            new RelativeSizeSpan(type == ReadingBlocks.Type.TITLE ? .52f : .32f),
            start,
            start + 1,
            Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
      }
    }
    int start = dest.length();
    if (listed) {
      String marker = ordered ? part.level + ".  " : "•  ";
      dest.append(marker);
      dest.setSpan(
          new ForegroundColorSpan(accent), start, dest.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
    }
    if (type == ReadingBlocks.Type.RULE) dest.append("──────────");
    else if (type == ReadingBlocks.Type.FORMULA) dest.append(part.text);
    else dest.append(markdown(part.text));
    int end = dest.length();
    if (start == end) return;
    int flags = Spanned.SPAN_EXCLUSIVE_EXCLUSIVE;
    if (type == ReadingBlocks.Type.TITLE) {
      dest.setSpan(
          new RelativeSizeSpan(part.level == 1 ? 1.28f : part.level == 2 ? 1.18f : 1.08f),
          start,
          end,
          flags);
      dest.setSpan(new StyleSpan(Typeface.BOLD), start, end, flags);
    } else if (type == ReadingBlocks.Type.QUOTE) {
      dest.setSpan(new QuoteSpan(accent, dp(c, 3), dp(c, 10)), start, end, flags);
      dest.setSpan(new ForegroundColorSpan(muted), start, end, flags);
    } else if (listed) {
      dest.setSpan(new LeadingMarginSpan.Standard(0, dp(c, ordered ? 23 : 16)), start, end, flags);
    } else if (type == ReadingBlocks.Type.RULE)
      dest.setSpan(new ForegroundColorSpan(muted), start, end, flags);
  }

  private static void proseView(
      LinearLayout parent, SpannableStringBuilder content, int fg, int accent) {
    if (content.length() == 0) return;
    Context c = parent.getContext();
    TextView v = label(c, "", 16, fg);
    v.setText(content);
    readingStyle(v, accent);
    v.setPadding(0, dp(c, 3), 0, dp(c, 3));
    parent.addView(v, new LinearLayout.LayoutParams(-1, -2));
  }

  private static void table(
      LinearLayout parent,
      ReadingBlocks.Block block,
      int fg,
      int surface,
      int muted,
      int accent,
      boolean incomplete) {
    Context c = parent.getContext();
    int columns = block.rows.get(0).size();
    int shown = Math.min(block.rows.size(), Math.min(11, 60 / columns));
    LinearLayout box = new LinearLayout(c);
    box.setOrientation(LinearLayout.VERTICAL);
    LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, -2);
    lp.setMargins(0, dp(c, 5), 0, dp(c, 9));
    parent.addView(box, lp);
    LinearLayout bar = new LinearLayout(c);
    bar.setGravity(Gravity.CENTER_VERTICAL);
    String info = columns + " 列 · " + (block.rows.size() - 1) + " 行";
    if (incomplete || shown < block.rows.size()) info = "表格预览 · " + (shown - 1) + " 行";
    TextView status = label(c, info, 13, muted);
    status.setMinHeight(dp(c, 36));
    status.setGravity(Gravity.CENTER_VERTICAL);
    bar.addView(status, new LinearLayout.LayoutParams(0, -2, 1));
    if (!incomplete) {
      TextView copy = action(c, "复制表格", accent);
      copy.setOnClickListener(v -> copy(c, block.text, "表格"));
      bar.addView(copy);
    }
    box.addView(bar);
    HorizontalScrollView scroller = new HorizontalScrollView(c);
    scroller.setFillViewport(true);
    scroller.setHorizontalScrollBarEnabled(true);
    scroller.setScrollbarFadingEnabled(false);
    scroller.setPadding(0, 0, 0, dp(c, 5));
    scroller.setBackground(rounded(surface, 12, c));
    scroller.setClipToOutline(true);
    TableLayout table = new TableLayout(c);
    table.setStretchAllColumns(true);
    for (int r = 0; r < shown; r++) {
      TableRow row = new TableRow(c);
      if (r == 0) row.setBackgroundColor(0x186382c7);
      else if (r % 2 == 0) row.setBackgroundColor(0x0c808898);
      for (String value : block.rows.get(r)) {
        TextView cell = label(c, "", 14, fg);
        cell.setText(markdown(value));
        cell.setMaxWidth(dp(c, 212));
        cell.setMinWidth(dp(c, 70));
        cell.setPadding(dp(c, 12), dp(c, 9), dp(c, 12), dp(c, 9));
        if (r == 0) {
          cell.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
          cell.setAccessibilityHeading(true);
        }
        readingStyle(cell, accent);
        row.addView(cell, new TableRow.LayoutParams(-2, -2));
      }
      table.addView(row);
    }
    scroller.addView(table, new FrameLayout.LayoutParams(-2, -2));
    box.addView(scroller, new LinearLayout.LayoutParams(-1, -2));
    TextView hint = label(c, "左右滑动查看其余列", 12, muted);
    hint.setPadding(0, dp(c, 4), 0, 0);
    hint.setVisibility(View.GONE);
    box.addView(hint);
    table.addOnLayoutChangeListener(
        (view, l, t, r, b, oldL, oldT, oldR, oldB) ->
            hint.setVisibility(r - l > scroller.getWidth() ? View.VISIBLE : View.GONE));
  }

  static void renderMessage(
      LinearLayout wrap,
      TextView body,
      String text,
      int fg,
      int surface,
      int muted,
      int accent,
      boolean remotePreview) {
    Context c = wrap.getContext();
    // Bound view count and layout work for long histories. The reader gets the unmodified message.
    int end = MessageText.next(text, 0, 6000);
    String preview = text.substring(0, end);
    List<MessageText.Section> parts = MessageText.sections(preview);
    boolean clipped = end < text.length() || parts.size() > 14;
    int tables = 0;
    body.setVisibility(View.GONE);
    for (int i = 0; i < Math.min(parts.size(), 14); i++) {
      MessageText.Section part = parts.get(i);
      String value = part.text(preview);
      if (part.code()) {
        boolean incomplete = (remotePreview || end < text.length()) && part.to == end;
        LinearLayout block = new LinearLayout(c);
        block.setOrientation(LinearLayout.VERTICAL);
        block.setPadding(dp(c, 12), 0, dp(c, 12), dp(c, 10));
        block.setBackground(rounded(surface, 16, c));
        LinearLayout.LayoutParams box = new LinearLayout.LayoutParams(-1, -2);
        box.setMargins(0, dp(c, 6), 0, dp(c, 8));
        wrap.addView(block, box);
        LinearLayout bar = new LinearLayout(c);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        TextView language = label(c, part.language.isEmpty() ? "代码" : part.language, 13, muted);
        language.setMaxLines(1);
        language.setEllipsize(TextUtils.TruncateAt.END);
        bar.addView(language, new LinearLayout.LayoutParams(0, -2, 1));
        TextView code = label(c, value, 14, fg);
        code.setTypeface(Typeface.MONOSPACE);
        code.setTextIsSelectable(true);
        code.setTextDirection(View.TEXT_DIRECTION_LTR);
        code.setLineSpacing(dp(c, 4), 1);
        code.setBreakStrategy(Layout.BREAK_STRATEGY_SIMPLE);
        code.setHorizontallyScrolling(false);
        TextView lines = action(c, "不换行", accent);
        lines.setOnClickListener(
            v -> {
              if (code.getParent() == block) {
                block.removeView(code);
                HorizontalScrollView scroll = new HorizontalScrollView(c);
                scroll.addView(code, new FrameLayout.LayoutParams(-2, -2));
                block.addView(scroll, 1);
                lines.setText("换行");
              } else {
                HorizontalScrollView scroll = (HorizontalScrollView) code.getParent();
                scroll.removeView(code);
                block.removeView(scroll);
                block.addView(code, 1, new LinearLayout.LayoutParams(-1, -2));
                lines.setText("不换行");
              }
            });
        bar.addView(lines);
        if (!incomplete) {
          TextView copy = action(c, "复制", accent);
          copy.setContentDescription("复制" + language.getText() + "代码");
          copy.setOnClickListener(v -> copy(c, value, "代码"));
          bar.addView(copy);
        }
        block.addView(bar);
        block.addView(code, new LinearLayout.LayoutParams(-1, -2));
        if (!incomplete && "html".equalsIgnoreCase(part.language)) {
          TextView open = action(c, "静态预览", accent);
          open.setOnClickListener(v -> RichMessageActivity.open(c, value, true));
          block.addView(open);
        }
      } else if (!value.trim().isEmpty()) {
        List<ReadingBlocks.Block> blocks = ReadingBlocks.parse(value);
        SpannableStringBuilder out = new SpannableStringBuilder();
        ReadingBlocks.Type prev = null;
        for (int j = 0; j < blocks.size(); j++) {
          ReadingBlocks.Block partBlock = blocks.get(j);
          if (partBlock.type == ReadingBlocks.Type.TABLE) {
            proseView(wrap, out, fg, accent);
            out = new SpannableStringBuilder();
            if (++tables > 3) {
              clipped = true;
              break;
            }
            boolean incomplete =
                (remotePreview || end < text.length()) && part.to == end && j == blocks.size() - 1;
            table(wrap, partBlock, fg, surface, muted, accent, incomplete);
            if (partBlock.rows.size() > Math.min(11, 60 / partBlock.rows.get(0).size()))
              clipped = true;
          } else appendProse(c, out, partBlock, prev, accent, muted);
          prev = partBlock.type;
        }
        proseView(wrap, out, fg, accent);
        if (tables > 3) break;
      }
    }
    if (clipped && !remotePreview) {
      TextView more = action(c, "继续阅读完整消息", accent);
      more.setOnClickListener(v -> RichMessageActivity.open(c, text, false));
      wrap.addView(more);
    }
  }

  static final class Icon extends View {
    final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
    final String kind;
    final int color;

    Icon(Context c, String kind, String description, int color, Runnable action) {
      super(c);
      this.kind = kind;
      this.color = color;
      setContentDescription(description);
      setFocusable(true);
      setClickable(true);
      setOnClickListener(v -> action.run());
      setLayoutParams(new LinearLayout.LayoutParams(dp(c, 48), dp(c, 48)));
      android.util.TypedValue ripple = new android.util.TypedValue();
      if (c.getTheme()
          .resolveAttribute(android.R.attr.selectableItemBackgroundBorderless, ripple, true))
        setBackgroundResource(ripple.resourceId);
    }

    @Override
    public CharSequence getAccessibilityClassName() {
      return ImageButton.class.getName();
    }

    @Override
    protected void onDraw(Canvas canvas) {
      super.onDraw(canvas);
      canvas.save();
      float scale = dp(getContext(), 24) / 24f;
      canvas.translate((getWidth() - 24 * scale) / 2, (getHeight() - 24 * scale) / 2);
      canvas.scale(scale, scale);
      paint.setColor(color);
      paint.setAlpha(!isEnabled() ? 95 : isPressed() ? 165 : 255);
      paint.setStyle(Paint.Style.STROKE);
      paint.setStrokeWidth(1.8f);
      paint.setStrokeCap(Paint.Cap.ROUND);
      paint.setStrokeJoin(Paint.Join.ROUND);
      switch (kind) {
        case "down":
          line(canvas, 12, 4, 12, 19);
          line(canvas, 5, 12, 12, 19);
          line(canvas, 19, 12, 12, 19);
          break;
        case "back":
          line(canvas, 4, 12, 20, 12);
          line(canvas, 4, 12, 11, 5);
          line(canvas, 4, 12, 11, 19);
          break;
        case "copy":
          canvas.drawRoundRect(8, 8, 20, 21, 2, 2, paint);
          line(canvas, 4, 15, 4, 4);
          line(canvas, 4, 4, 15, 4);
          break;
        case "search":
          canvas.drawCircle(10, 10, 6.5f, paint);
          line(canvas, 15, 15, 21, 21);
          break;
        case "menu":
          line(canvas, 4, 6, 20, 6);
          line(canvas, 4, 12, 16, 12);
          line(canvas, 4, 18, 20, 18);
          break;
        case "plus":
          line(canvas, 12, 5, 12, 19);
          line(canvas, 5, 12, 19, 12);
          break;
        case "send":
          line(canvas, 12, 19, 12, 5);
          line(canvas, 5, 12, 12, 5);
          line(canvas, 19, 12, 12, 5);
          break;
        case "mic":
          canvas.drawRoundRect(9, 3, 15, 15, 3, 3, paint);
          canvas.drawArc(6, 7, 18, 19, 0, 180, false, paint);
          line(canvas, 12, 19, 12, 22);
          break;
        case "folder":
          Path folder = new Path();
          folder.moveTo(3, 6);
          folder.lineTo(9, 6);
          folder.lineTo(11, 9);
          folder.lineTo(21, 9);
          folder.lineTo(21, 20);
          folder.lineTo(3, 20);
          folder.close();
          canvas.drawPath(folder, paint);
          break;
        case "chat":
          canvas.drawRoundRect(3, 4, 21, 18, 4, 4, paint);
          line(canvas, 7, 18, 5, 22);
          break;
        case "tavern":
          canvas.drawRoundRect(4, 3, 20, 20, 5, 5, paint);
          canvas.drawCircle(9, 10, 1, paint);
          canvas.drawCircle(15, 10, 1, paint);
          canvas.drawArc(8, 11, 16, 17, 0, 180, false, paint);
          break;
        case "tools":
          canvas.drawRoundRect(3, 3, 10, 10, 2, 2, paint);
          canvas.drawRoundRect(14, 3, 21, 10, 2, 2, paint);
          canvas.drawRoundRect(3, 14, 10, 21, 2, 2, paint);
          canvas.drawRoundRect(14, 14, 21, 21, 2, 2, paint);
          break;
        case "memory":
          canvas.drawCircle(12, 12, 8, paint);
          line(canvas, 8, 9, 16, 9);
          line(canvas, 8, 13, 16, 13);
          line(canvas, 8, 17, 12, 17);
          break;
        case "stop":
          canvas.drawRoundRect(5, 5, 19, 19, 3, 3, paint);
          break;
        case "dots":
          paint.setStyle(Paint.Style.FILL);
          canvas.drawCircle(5, 12, 1.6f, paint);
          canvas.drawCircle(12, 12, 1.6f, paint);
          canvas.drawCircle(19, 12, 1.6f, paint);
          break;
        default:
          canvas.drawCircle(12, 12, 8, paint);
          canvas.drawCircle(12, 12, 3, paint);
      }
      canvas.restore();
    }

    void line(Canvas c, float x, float y, float xx, float yy) {
      c.drawLine(x, y, xx, yy, paint);
    }
  }
}
