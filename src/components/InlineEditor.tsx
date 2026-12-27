import { useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react';

// Some providers return the entire completion despite the suffix-only instruction.
// Preserve the exact prefix, including whitespace, sent to the model.
export function completionSuffix(draft: string, suggestion: unknown) {
  if (typeof suggestion !== 'string' || !suggestion.trim()) return '';
  const tail = draft.slice(-2000);
  const suffix = suggestion.startsWith(tail) ? suggestion.slice(tail.length) : suggestion;
  return suffix.trim() ? suffix.replace(/\r\n?/g, '\n') : '';
}

type Props = {
  input: RefObject<HTMLTextAreaElement | null>;
  draft: string;
  suffix: string;
  zh: boolean;
  hidden?: boolean;
  onAccept: (next: string) => void;
  onDismiss: () => void;
  children: ReactNode;
};

function atEnd(el: HTMLTextAreaElement, draft: string) {
  return (
    !el.disabled &&
    !el.readOnly &&
    el.value === draft &&
    el.selectionStart === draft.length &&
    el.selectionEnd === draft.length
  );
}

export function InlineEditor({
  input,
  draft,
  suffix,
  hidden,
  zh,
  onAccept,
  onDismiss,
  children,
}: Props) {
  const layer = useRef<HTMLDivElement>(null);
  const mirror = useRef<HTMLDivElement>(null);
  const hint = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    const el = input.current,
      overlay = layer.current,
      body = mirror.current,
      text = hint.current;
    if (hidden || !el || !overlay || !body || !text) return;
    const container = overlay.parentElement!;
    const position = () => {
      const style = getComputedStyle(el);
      // clientWidth excludes the native scrollbar and its reserved gutter.
      Object.assign(body.style, {
        font: style.font,
        lineHeight: style.lineHeight,
        padding: style.padding,
        letterSpacing: style.letterSpacing,
        wordSpacing: style.wordSpacing,
        tabSize: style.tabSize,
        width: el.clientWidth + 'px',
        left: el.clientLeft + 'px',
        top: el.clientTop - el.scrollTop + 'px',
      });
      const extra = Math.max(0, body.offsetHeight - el.scrollTop - el.clientHeight);
      // Never accept content the user cannot see. Reserve up to three extra
      // lines without changing the draft height, cursor or native scroll range.
      const first = text.getClientRects()[0];
      const lineHeight = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.2;
      const visible =
        atEnd(el, draft) &&
        !!first &&
        first.top >= overlay.getBoundingClientRect().top - 1 &&
        first.top <= el.getBoundingClientRect().bottom + lineHeight &&
        extra <= Math.min(140, window.innerHeight * 0.25, 3 * lineHeight + 4);
      container.style.paddingBottom = visible && extra ? extra + 'px' : '';
      overlay.toggleAttribute('data-visible', visible);
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(el);
    observer.observe(body);
    el.addEventListener('scroll', position);
    el.addEventListener('select', position);
    document.addEventListener('selectionchange', position);
    window.addEventListener('resize', position);
    return () => {
      observer.disconnect();
      el.removeEventListener('scroll', position);
      el.removeEventListener('select', position);
      document.removeEventListener('selectionchange', position);
      window.removeEventListener('resize', position);
      container.style.paddingBottom = '';
    };
  }, [input, draft, suffix, hidden]);

  function accept() {
    const el = input.current;
    if (!el || !atEnd(el, draft) || !layer.current?.hasAttribute('data-visible')) return;
    const next = draft + suffix;
    el.focus({ preventScroll: true });
    onAccept(next);
    requestAnimationFrame(() => {
      if (input.current === el && el.value === next && document.activeElement === el) {
        el.setSelectionRange(next.length, next.length);
        el.scrollTop = el.scrollHeight;
      }
    });
  }
  const label = zh ? '采纳输入建议' : 'Accept suggestion';
  return (
    <div
      className="inline-editor"
      hidden={hidden}
      onKeyDown={(e) => {
        if (
          !suffix ||
          e.defaultPrevented ||
          e.target !== input.current ||
          e.nativeEvent.isComposing ||
          e.keyCode === 229 ||
          e.shiftKey ||
          e.ctrlKey ||
          e.metaKey ||
          e.altKey ||
          !layer.current?.hasAttribute('data-visible')
        )
          return;
        if (e.key === 'Escape' || e.key === 'Tab') {
          e.preventDefault();
          if (e.key === 'Escape') onDismiss();
          else accept();
        }
      }}
    >
      {children}
      {!!suffix && !hidden && (
        <div className="inline-completion" ref={layer}>
          <div className="inline-mirror" ref={mirror}>
            <span className="inline-prefix" aria-hidden="true">
              {draft}
            </span>
            <wbr />
            <span className="inline-suffix" ref={hint} role="status" aria-live="polite">
              {suffix}
            </span>
            <button
              type="button"
              aria-label={label}
              aria-keyshortcuts="Tab"
              title={zh ? 'Tab 采纳 · Esc 忽略' : 'Tab to accept · Esc to dismiss'}
              onMouseDown={(e) => e.preventDefault()}
              onClick={accept}
            >
              <kbd>Tab</kbd>
              <span>{zh ? '采纳' : 'Accept'}</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
