import { attachmentKind } from '../attachment-kind';
import { useWorkbench } from '../workbench-context';
import { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { attachmentAction } from '../attachment-action';
import { Download, FileText } from 'lucide-react';
import { useCopyText } from './CopyButton';
import { MediaImage, MediaVideo, useMediaViewer } from './MediaViewer';
export function AttachmentPreview({
  attachment: a,
  compact = false,
}: {
  compact?: boolean;
  attachment: {
    id: string;
    name: string;
    mime: string;
    bytes?: number;
    size?: number;
    sha256?: string;
  };
}) {
  const workbench = useWorkbench();
  const viewer = useMediaViewer();
  const kind = attachmentKind(a);
  const [failed, setFailed] = useState(false);
  const url = '/api/attachments/' + encodeURIComponent(a.id);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null),
    [notice, setNotice] = useState('');
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const outside = (e: PointerEvent) => {
      if (!panel.current?.contains(e.target as Node)) close();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    panel.current?.querySelector('button')?.focus();
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', key);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', key);
      window.removeEventListener('resize', close);
    };
  }, [menu]);
  const show = (x: number, y: number) => {
    setNotice('');
    setMenu({
      x: Math.max(0, Math.min(x, innerWidth - 240)),
      y: Math.max(0, Math.min(y, innerHeight - 340)),
    });
  };
  const act = async (action: 'open' | 'reveal') => {
    setMenu(null);
    try {
      await attachmentAction(a.id, action);
    } catch (e) {
      setNotice(e instanceof Error ? e.message : '无法打开附件');
    }
  };
  const { copy: copyText, fallback } = useCopyText();
  const copy = async (text: string) => {
    setMenu(null);
    if (await copyText(text)) setNotice('已复制 / Copied');
  };
  return (
    <div
      className="local-media-attachment"
      title={compact ? a.name : undefined}
      onContextMenu={(e) => {
        e.preventDefault();
        show(e.clientX, e.clientY);
      }}
    >
      <button
        type="button"
        aria-label={'文件菜单 / File actions · ' + a.name}
        aria-expanded={!!menu}
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          show(r.left, r.bottom);
        }}
      >
        ⋯
      </button>
      {menu &&
        createPortal(
          <div
            ref={panel}
            role="group"
            aria-label="附件文件菜单"
            style={{
              position: 'fixed',
              left: menu.x,
              top: menu.y,
              maxHeight: 'min(330px, 96vh)',
              overflowY: 'auto',
              maxWidth: '96vw',
              zIndex: 10000,
              display: 'grid',
              padding: 8,
              gap: 4,
              borderRadius: 8,
              background: 'Canvas',
              color: 'CanvasText',
              boxShadow: '0 3px 18px #0005',
            }}
          >
            <strong style={{ maxWidth: 220, overflowWrap: 'anywhere' }}>{a.name}</strong>
            {workbench && (
              <button
                onClick={() => {
                  setMenu(null);
                  workbench(a);
                }}
              >
                预览 / Preview
              </button>
            )}
            <a href={url} download={a.name} onClick={() => setMenu(null)}>
              下载原文件 / Download original
            </a>
            <button onClick={() => void copy(a.name)}>复制文件名 / Copy name</button>
            <button onClick={() => void copy(new URL(url, window.location.href).href)}>
              复制本机链接 / Copy local link
            </button>
            {a.sha256 && <button onClick={() => void copy(a.sha256!)}>复制 SHA-256</button>}
            <button onClick={() => void act('open')}>打开文件 / Open file</button>
            <button onClick={() => void act('reveal')}>打开所在位置 / Show in folder</button>
          </div>,
          document.body,
        )}
      {fallback}
      {notice && <small role="alert">{notice}</small>}
      {!compact &&
        (kind === 'video' ? (
          <MediaVideo onError={() => setFailed(true)} src={url + '?inline=1'} name={a.name} />
        ) : kind === 'audio' ? (
          <audio
            onError={() => setFailed(true)}
            controls
            preload="metadata"
            src={url + '?inline=1'}
            aria-label={a.name}
          />
        ) : kind === 'image' ? (
          <MediaImage src={url + '?preview=1'} alt={a.name} />
        ) : null)}
      {failed && <small>无法预览，可下载查看 / Preview unavailable; download below.</small>}
      {workbench ? (
        <div className="file-open-card">
          <button
            className="file-download-card"
            aria-label={'打开 / Open · ' + a.name}
            onClick={() => {
              if (compact && viewer && (kind === 'image' || kind === 'video'))
                viewer.open({ kind, src: url + '?inline=1', name: a.name });
              else workbench(a);
            }}
          >
            <FileText size={22} aria-hidden="true" />
            <span className="file-download-info">
              <strong>{a.name}</strong>
              <small>
                {a.name.split('.').pop()?.toUpperCase() || 'FILE'}
                {typeof (a.bytes ?? a.size) === 'number'
                  ? ' · ' + new Intl.NumberFormat().format(a.bytes ?? a.size ?? 0) + ' B'
                  : ''}
                {' · 打开 / Open'}
              </small>
            </span>
          </button>
          <a href={url} download={a.name} aria-label={'下载 / Download · ' + a.name}>
            <Download size={18} />
          </a>
        </div>
      ) : (
        <a className="file-download-card" href={url} download={a.name}>
          <FileText size={22} aria-hidden="true" />
          <span className="file-download-info">
            <strong>{a.name}</strong>
            <small>
              {a.name.split('.').pop()?.toUpperCase() || 'FILE'}
              {typeof (a.bytes ?? a.size) === 'number'
                ? ' · ' + new Intl.NumberFormat().format(a.bytes ?? a.size ?? 0) + ' B'
                : ''}
              {' · 下载 / Download'}
            </small>
          </span>
          <Download size={18} aria-hidden="true" />
        </a>
      )}
      {!compact && a.sha256 && (
        <details className="file-download-details">
          <summary>文件校验 / Checksum</summary>
          <code>SHA-256 {a.sha256}</code>
        </details>
      )}
    </div>
  );
}
