import {
  createContext,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { Expand, Maximize, Minimize, Pause, Play, Scan, X, ZoomIn, ZoomOut } from 'lucide-react';
import { Modal } from './Modal';
import type { AgentEvent } from '../../shared/types';
import { linkedMedia } from '../media-timeline';

type Media = {
  kind: 'image' | 'video';
  src: string;
  name: string;
  inline?: HTMLVideoElement;
  play?: boolean;
};

const ViewerContext = createContext<{
  zh: boolean;
  open: (item: Media) => void;
  openLink: (href: string) => boolean;
} | null>(null);
export const useMediaViewer = () => useContext(ViewerContext);

export function MediaViewerProvider({
  zh,
  children,
  events,
}: {
  zh: boolean;
  children: ReactNode;
  events?: AgentEvent[];
}) {
  // Keep the selected source stable even when live messages or tool frames change.
  const [item, open] = useState<Media | null>(null);
  const history = useRef(events);
  useLayoutEffect(() => {
    history.current = events;
  }, [events]);
  const value = useMemo(
    () => ({
      zh,
      open,
      openLink(href: string) {
        const file = linkedMedia(href, history.current || []);
        if (file) open(file);
        return !!file;
      },
    }),
    [zh],
  );
  return (
    <ViewerContext.Provider value={value}>
      {children}
      {item &&
        createPortal(<Viewer item={item} zh={zh} dismiss={() => open(null)} />, document.body)}
    </ViewerContext.Provider>
  );
}

// The preview endpoint returns a resized, flattened still. Only rewrite exact local attachment URLs.
function originalImage(src: string) {
  return /^\/api\/attachments\/[\w-]+(?:\?preview=1)?$/.test(src)
    ? src.split('?')[0] + '?inline=1'
    : src;
}

export function MediaImage({
  src,
  alt,
  name,
  className,
  title,
}: {
  src: string;
  alt: string;
  name?: string;
  className?: string;
  title?: string;
}) {
  const viewer = useMediaViewer();
  const [failedPreview, setFailedPreview] = useState('');
  const image = (
    <img
      src={src || undefined}
      className={className}
      alt={alt}
      title={title}
      loading="lazy"
      decoding="async"
      onError={() => setFailedPreview(src)}
    />
  );
  if (!viewer || !src) return image;
  const label = viewer.zh ? '查看原图' : 'View original image';
  const caption = name || alt || label;
  return (
    <button
      type="button"
      className="media-image"
      title={title || label}
      aria-label={label + ' · ' + caption}
      aria-haspopup="dialog"
      onClick={() => viewer.open({ kind: 'image', name: caption, src: originalImage(src) })}
    >
      {failedPreview === src ? (
        <span className="media-thumbnail-error">
          <ZoomIn size={17} />
          {label} · {caption}
        </span>
      ) : (
        image
      )}
      <span aria-hidden="true">
        <ZoomIn size={17} />
      </span>
    </button>
  );
}

export function MediaVideo({
  src,
  name,
  onError,
}: {
  src: string;
  name: string;
  onError?: () => void;
}) {
  const viewer = useMediaViewer();
  const ref = useRef<HTMLVideoElement>(null);
  const label = viewer?.zh ? '放大播放' : 'Expand video';
  function expand() {
    const inline = ref.current!;
    const play = !inline.paused || inline.ended || (!inline.currentTime && !inline.played.length);
    inline.pause();
    viewer?.open({ kind: 'video', src, name, inline, play });
  }
  return (
    <span className="media-video">
      <video
        ref={ref}
        controls
        playsInline
        preload="metadata"
        src={src}
        aria-label={name}
        onError={onError}
      />
      {viewer && (
        <button
          type="button"
          className="media-expand"
          aria-label={label + ' · ' + name}
          title={label}
          aria-haspopup="dialog"
          onClick={expand}
        >
          <span>
            <Expand size={16} />
            {label}
          </span>
        </button>
      )}
    </span>
  );
}

function copyPlayback(from: HTMLVideoElement, to: HTMLVideoElement) {
  to.muted = from.muted;
  to.volume = from.volume;
  to.playbackRate = from.playbackRate;
  if (from.readyState && Number.isFinite(from.currentTime))
    to.currentTime = from.ended ? 0 : from.currentTime;
}

function Viewer({ item, zh, dismiss }: { item: Media; zh: boolean; dismiss: () => void }) {
  const shell = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const [size, setSize] = useState<{ width: number; height: number }>();
  const [scale, setScale] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [windowOnly, setWindowOnly] = useState(false);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const drag = useRef<{ x: number; y: number } | null>(null);
  const moved = useRef(false);
  const fullscreenTimer = useRef<number>(undefined);
  const isVideo = item.kind === 'video';
  const fit = scale === null;

  useLayoutEffect(() => {
    stage.current?.focus({ preventScroll: true });
    const changed = () => {
      window.clearTimeout(fullscreenTimer.current);
      setWindowOnly(false);
      setFullscreen(document.fullscreenElement === shell.current);
    };
    document.addEventListener('fullscreenchange', changed);
    return () => {
      window.clearTimeout(fullscreenTimer.current);
      document.removeEventListener('fullscreenchange', changed);
    };
  }, []);
  useLayoutEffect(() => {
    const player = video.current;
    if (!player) return;
    const source = item.inline;
    if (source) copyPlayback(source, player);
    if (item.play !== false) void player.play().catch(() => {});
    return () => {
      player.pause();
      if (source?.isConnected && source.getAttribute('src') === item.src && player.readyState)
        copyPlayback(player, source);
    };
  }, [item, attempt]);

  async function toggleScreen() {
    try {
      if (fullscreen) await document.exitFullscreen();
      else {
        // Some older desktop shells leave blocked requests pending.
        window.clearTimeout(fullscreenTimer.current);
        fullscreenTimer.current = window.setTimeout(() => setWindowOnly(true), 1800);
        await shell.current!.requestFullscreen();
      }
    } catch {
      window.clearTimeout(fullscreenTimer.current);
      setWindowOnly(true);
    }
  }
  function playPause() {
    const player = video.current;
    if (!player) return;
    if (player.paused) void player.play().catch(() => {});
    else player.pause();
  }
  // Preserve the visible center when switching from fit to pixels or changing zoom.
  const anchor = useRef({ x: 0.5, y: 0.5 });
  function resize(next: number | null) {
    const box = stage.current!;
    anchor.current = {
      x: (box.scrollLeft + box.clientWidth / 2) / box.scrollWidth,
      y: (box.scrollTop + box.clientHeight / 2) / box.scrollHeight,
    };
    setScale(next);
  }
  useLayoutEffect(() => {
    const box = stage.current!;
    box.scrollLeft = box.scrollWidth * anchor.current.x - box.clientWidth / 2;
    box.scrollTop = box.scrollHeight * anchor.current.y - box.clientHeight / 2;
  }, [scale]);
  function zoom(factor: number) {
    const box = stage.current!;
    if (!size) return;
    const current =
      scale ?? Math.min(box.clientWidth / size.width, box.clientHeight / size.height, 1);
    resize(Math.max(0.01, Math.min(8, current * factor)));
  }
  const actual = zh ? '原始尺寸' : 'Actual size';
  const contain = zh ? '适应窗口' : 'Fit to window';
  const screenLabel = fullscreen
    ? zh
      ? '退出全屏'
      : 'Exit full screen'
    : zh
      ? '全屏'
      : 'Full screen';
  const close = zh ? '关闭查看器' : 'Close viewer';
  const style =
    size && scale !== null ? { width: size.width * scale, height: size.height * scale } : undefined;
  return (
    <Modal className="media-viewer" label={item.name} onDismiss={dismiss}>
      <div
        className="media-shell"
        ref={shell}
        onKeyDown={(event) => {
          if (event.altKey || event.ctrlKey || event.metaKey || event.target === video.current)
            return;
          if (event.key === 'f' || event.key === 'F') void toggleScreen();
          else if (isVideo && event.key === ' ' && event.target === stage.current) playPause();
          else if (event.key === '1') resize(1);
          else if (event.key === '0') resize(null);
          else if (!isVideo && ['+', '='].includes(event.key)) zoom(1.25);
          else if (!isVideo && event.key === '-') zoom(0.8);
          else return;
          event.preventDefault();
        }}
      >
        <div className="media-toolbar">
          <div className="media-caption">
            <strong title={item.name}>{item.name}</strong>
            {size && (
              <span className="media-dimensions">
                {size.width} × {size.height}
              </span>
            )}
          </div>
          {isVideo ? (
            <button
              type="button"
              onClick={playPause}
              aria-label={playing ? (zh ? '暂停' : 'Pause') : zh ? '播放' : 'Play'}
              disabled={failed}
            >
              {playing ? <Pause size={18} /> : <Play size={18} />}
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={() => zoom(0.8)}
                aria-label={zh ? '缩小' : 'Zoom out'}
                disabled={!size || scale === 0.01}
              >
                <ZoomOut size={18} />
              </button>
              <button
                type="button"
                onClick={() => zoom(1.25)}
                aria-label={zh ? '放大' : 'Zoom in'}
                disabled={!size || scale === 8}
              >
                <ZoomIn size={18} />
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() => resize(1)}
            title={actual}
            aria-label={actual}
            aria-pressed={scale === 1}
            disabled={!size}
          >
            1:1
          </button>
          <button
            type="button"
            onClick={() => resize(null)}
            title={contain}
            aria-label={contain}
            aria-pressed={fit}
            disabled={!size}
          >
            <Scan size={18} />
            <span>{contain}</span>
          </button>
          <button type="button" onClick={toggleScreen} title={screenLabel} aria-label={screenLabel}>
            {fullscreen ? <Minimize size={18} /> : <Maximize size={18} />}
            <span>{screenLabel}</span>
          </button>
          <button type="button" onClick={dismiss} title={close} aria-label={close}>
            <X size={20} />
          </button>
        </div>
        {windowOnly && (
          <small role="status">
            {zh
              ? '系统全屏不可用，已在应用窗口内展开。'
              : 'Full screen unavailable. Using the app window.'}
          </small>
        )}
        <div
          className={'media-stage' + (fit ? ' is-fit' : '')}
          ref={stage}
          tabIndex={0}
          onClick={(e) => {
            if (e.target === e.currentTarget) dismiss();
          }}
          onPointerDown={(e) => {
            moved.current = false;
            if (
              fit ||
              isVideo ||
              e.pointerType !== 'mouse' ||
              e.button !== 0 ||
              !(e.target instanceof HTMLImageElement)
            )
              return;
            e.target.setPointerCapture(e.pointerId);
            drag.current = {
              x: e.clientX + e.currentTarget.scrollLeft,
              y: e.clientY + e.currentTarget.scrollTop,
            };
          }}
          onPointerMove={(e) => {
            if (!drag.current) return;
            if (
              !moved.current &&
              Math.hypot(
                drag.current.x - e.clientX - e.currentTarget.scrollLeft,
                drag.current.y - e.clientY - e.currentTarget.scrollTop,
              ) < 4
            )
              return;
            moved.current = true;
            e.currentTarget.scrollLeft = drag.current.x - e.clientX;
            e.currentTarget.scrollTop = drag.current.y - e.clientY;
          }}
          onLostPointerCapture={() => {
            drag.current = null;
          }}
        >
          {!size && !failed && (
            <small className="media-loading" role="status">
              {zh ? '正在加载原文件…' : 'Loading original…'}
            </small>
          )}
          {failed && (
            <div role="alert">
              {zh
                ? '无法加载原文件，或当前设备不支持此格式。'
                : 'Could not load or decode the original file.'}
              <button
                type="button"
                onClick={() => {
                  setFailed(false);
                  setAttempt((n) => n + 1);
                }}
              >
                {zh ? '重试' : 'Retry'}
              </button>
            </div>
          )}
          {isVideo ? (
            <video
              key={attempt}
              ref={video}
              hidden={failed}
              controls
              playsInline
              src={item.src}
              aria-label={item.name}
              style={style}
              onLoadedMetadata={({ currentTarget: v }) =>
                setSize({ width: v.videoWidth, height: v.videoHeight })
              }
              onPlay={() => setPlaying(true)}
              onPause={() => setPlaying(false)}
              onError={() => setFailed(true)}
            />
          ) : (
            <img
              key={attempt}
              hidden={failed}
              src={item.src}
              alt={item.name}
              draggable={false}
              style={style}
              onLoad={({ currentTarget: i }) =>
                setSize({ width: i.naturalWidth, height: i.naturalHeight })
              }
              onClick={() => {
                if (!moved.current) resize(fit ? 1 : null);
              }}
              onError={() => setFailed(true)}
            />
          )}
        </div>
      </div>
    </Modal>
  );
}
