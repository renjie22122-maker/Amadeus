import { Check, Copy } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { copyPlainText } from '../clipboard';
import { Modal } from './Modal';

export function useCopyText(zh?: boolean, contentLabel?: string) {
  const [manual, setManual] = useState<string | null>(null);
  async function copy(text: string) {
    const ok = await copyPlainText(text);
    if (!ok && text) setManual(text);
    return ok;
  }

  const close = () => setManual(null);
  const chinese =
    zh ?? (typeof document !== 'undefined' && document.documentElement.lang.startsWith('zh'));
  const fallback =
    manual === null
      ? null
      : createPortal(
          <Modal label={chinese ? '手动复制' : 'Copy manually'} onDismiss={close}>
            <h2>{chinese ? '无法自动复制' : 'Automatic copy unavailable'}</h2>
            <p>
              {chinese
                ? '内容已选中。按 Ctrl+C（Mac 上按 ⌘C），或从菜单中选择“复制”。'
                : 'Text selected. Press Ctrl+C (⌘C on Mac) or use the Copy menu.'}
            </p>
            <textarea
              aria-label={contentLabel || (chinese ? '待复制内容' : 'Text to copy')}
              readOnly
              value={manual}
              rows={Math.min(12, Math.max(3, manual.split('\n', 12).length))}
              autoFocus
              onFocus={(e) => e.currentTarget.select()}
              style={{ width: '100%' }}
            />
            <button type="button" onClick={close}>
              {chinese ? '关闭' : 'Close'}
            </button>
          </Modal>,
          document.body,
        );
  return { copy, fallback };
}

export function CopyButton({
  text,
  label,
  zh,
  className,
  showText = false,
  size = 14,
}: {
  text: string | (() => string);
  label: string;
  zh?: boolean;
  className?: string;
  showText?: boolean;
  size?: number;
}) {
  const { copy, fallback } = useCopyText(zh);
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const success = zh ? '已复制' : 'Copied';
  return (
    <>
      <button
        type="button"
        className={className}
        title={copied ? success : label}
        aria-label={label}
        disabled={!text}
        onClick={async () => {
          const ok = await copy(typeof text === 'function' ? text() : text);
          window.clearTimeout(timer.current);
          setCopied(ok);
          if (ok) timer.current = window.setTimeout(() => setCopied(false), 1500);
        }}
      >
        {copied ? <Check size={size} /> : <Copy size={size} />}
        {showText && (copied ? success : zh ? '复制' : 'Copy')}
      </button>
      {fallback}
    </>
  );
}
