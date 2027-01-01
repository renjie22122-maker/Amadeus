import type { DesktopControls } from './DesktopAssistant';
import { LiveCompanion } from './LiveCompanion';
import { sampleWindow } from './live-frame';
import { useRef, useEffect, useState } from 'react';
import { ScreenShare, ScreenShareOff, Camera, Pause, Play } from 'lucide-react';

interface PreviewBridge {
  startWindowPreview?: () => Promise<{ id: string; name: string; expiresAt: number } | null>;
  windowFrame?: (id: string) => Promise<string | null>;
  stopWindowPreview?: (id: string) => Promise<void>;
}
type Session = {
  stream?: MediaStream;
  id?: string;
  timer?: number;
  deadline?: number;
  stopped: boolean;
};
const bridge = () => (window as Window & { amadeusDesktop?: PreviewBridge }).amadeusDesktop;
export function WindowPreview({
  zh,
  controls,
  canAttach,
  onAttach,
  notify,
}: {
  zh: boolean;
  controls?: DesktopControls;
  canAttach: boolean;
  onAttach: (f: File) => Promise<void>;
  notify: (s: string) => void;
}) {
  const tr = (cn: string, en: string) => (zh ? cn : en);
  const current = useRef<Session | null>(null),
    video = useRef<HTMLVideoElement>(null),
    still = useRef<HTMLImageElement>(null);
  const [phase, setPhase] = useState<'idle' | 'choosing' | 'preview' | 'frozen'>('idle');
  const [frame, setFrame] = useState('');
  const [ready, setReady] = useState(false);
  const [attaching, setAttaching] = useState(false);
  function release(s: Session) {
    if (s.stopped) return;
    s.stopped = true;
    clearTimeout(s.timer);
    clearTimeout(s.deadline);
    s.stream?.getTracks().forEach((t) => t.stop());
    if (s.id)
      void bridge()
        ?.stopWindowPreview?.(s.id)
        .catch(() => {});
  }
  function stop(s = current.current) {
    if (!s || current.current !== s) return;
    current.current = null;
    release(s);
    if (video.current) video.current.srcObject = null;
    setFrame('');
    setReady(false);
    setPhase('idle');
  }
  useEffect(() => {
    const hide = () => {
      if (document.hidden) stop();
    };
    const leave = () => stop();
    document.addEventListener('visibilitychange', hide);
    window.addEventListener('amadeus-stop-live', leave);
    window.addEventListener('pagehide', leave);
    return () => {
      document.removeEventListener('visibilitychange', hide);
      window.removeEventListener('amadeus-stop-live', leave);
      window.removeEventListener('pagehide', leave);
      if (current.current) {
        release(current.current);
        current.current = null;
      }
    };
  }, []);
  async function start() {
    if (current.current) return;
    const s: Session = { stopped: false };
    current.current = s;
    setPhase('choosing');
    const desktop = bridge();
    try {
      if (desktop) {
        if (!desktop.startWindowPreview || !desktop.windowFrame || !desktop.stopWindowPreview) {
          notify(
            tr(
              '此桌面外壳暂不支持窗口预览。可用浏览器打开本机 Amadeus。',
              'This shell lacks window preview. Open Amadeus in a browser.',
            ),
          );
          stop(s);
          return;
        }
        const picked = await desktop.startWindowPreview();
        if (!picked) {
          stop(s);
          return;
        }
        if (s.stopped) {
          await desktop.stopWindowPreview(picked.id);
          return;
        }
        s.id = picked.id;
        s.deadline = window.setTimeout(
          () => stop(s),
          Math.max(0, Math.min(300000, picked.expiresAt - Date.now())),
        );
        const next = async () => {
          if (s.stopped) return;
          try {
            const image = await desktop.windowFrame!(picked.id);
            if (s.stopped) return;
            if (!image?.startsWith('data:image/jpeg;base64,')) throw new Error();
            setFrame(image);
            setPhase('preview');
            s.timer = window.setTimeout(() => void next(), 1200);
          } catch {
            if (!s.stopped) {
              stop(s);
              notify(tr('窗口不可用，预览已停止。', 'Window unavailable. Preview stopped.'));
            }
          }
        };
        void next();
      } else {
        const stream = await navigator.mediaDevices.getDisplayMedia({
          video: { displaySurface: 'window', frameRate: { ideal: 5, max: 10 } },
          audio: false,
        });
        if (s.stopped) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        s.stream = stream;
        const track = stream.getVideoTracks()[0];
        if (track?.getSettings().displaySurface !== 'window' || stream.getAudioTracks().length) {
          stop(s);
          notify(
            tr(
              '请只选择单个应用窗口，不共享整个屏幕或标签页。',
              'Select a single application window. Screens and tabs are excluded.',
            ),
          );
          return;
        }
        track.addEventListener('ended', () => stop(s), { once: true });
        s.deadline = window.setTimeout(() => stop(s), 300000);
        if (!video.current) {
          stop(s);
          return;
        }
        video.current.srcObject = stream;
        setPhase('preview');
        await video.current.play();
      }
    } catch (e) {
      if (!s.stopped) {
        stop(s);
        if ((e as Error).name !== 'NotAllowedError')
          notify(
            tr(
              '无法开始预览，请检查系统权限或更换窗口。',
              'Cannot start preview. Check permissions or choose another window.',
            ),
          );
      }
    }
  }
  function freeze() {
    const s = current.current;
    if (!s || s.stopped) return;
    const source = frame ? still.current : video.current;
    if (!source) return;
    const w = source instanceof HTMLVideoElement ? source.videoWidth : source.naturalWidth;
    const h = source instanceof HTMLVideoElement ? source.videoHeight : source.naturalHeight;
    if (!w || !h) return;
    const canvas = document.createElement('canvas');
    const ratio = Math.min(1, 1600 / Math.max(w, h));
    canvas.width = Math.max(1, Math.round(w * ratio));
    canvas.height = Math.max(1, Math.round(h * ratio));
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
    const snapshot = canvas.toDataURL('image/jpeg', 0.9);
    release(s);
    if (video.current) video.current.srcObject = null;
    setFrame(snapshot);
    setPhase('frozen');
  }
  async function attach() {
    if (!frame || !canAttach || attaching || phase !== 'frozen') return;
    try {
      setAttaching(true);
      const raw = atob(frame.split(',')[1]);
      const file = new File(
        [Uint8Array.from(raw, (c) => c.charCodeAt(0))],
        'window-' + Date.now() + '.jpg',
        { type: 'image/jpeg' },
      );
      await onAttach(file);
      stop();
    } finally {
      setAttaching(false);
    }
  }
  return (
    <section className="window-preview">
      <div className="operation-label">
        <span>{tr('本地窗口预览', 'Local window')}</span>
        {phase === 'preview' && (
          <small className="operation-live">{tr('预览中', 'Previewing')}</small>
        )}
        {phase === 'frozen' && (
          <small>{tr('画面已定格 · 采集已停止', 'Frozen · capture stopped')}</small>
        )}
      </div>
      <video
        muted
        playsInline
        ref={video}
        hidden={phase !== 'preview' || !!frame}
        onLoadedData={() => setReady(true)}
      />
      {frame && (
        <img
          ref={still}
          alt={tr('本地窗口画面', 'Local window preview')}
          src={frame}
          onLoad={() => setReady(true)}
        />
      )}
      <p>
        {phase === 'frozen'
          ? tr(
              '选“添加到草稿”后保存为附件，发送消息后模型才可查看。',
              'Add to draft to save as an attachment. The model sees it after sending.',
            )
          : tr(
              '单窗口预览最多 5 分钟，无音频。默认只在本机显示，可另行开启实时解说。',
              'One silent window for up to 5 minutes. Local preview until you enable sharing.',
            )}
      </p>
      <div className="operation-actions">
        {phase === 'idle' ? (
          <button type="button" onClick={() => void start()}>
            <ScreenShare size={15} />
            {tr('选择窗口', 'Choose window')}
          </button>
        ) : (
          <>
            {phase === 'preview' && (
              <button type="button" disabled={!ready} onClick={freeze}>
                <Pause size={14} />
                {tr('定格画面', 'Freeze frame')}
              </button>
            )}
            {phase === 'frozen' && (
              <>
                <button
                  type="button"
                  disabled={!canAttach || attaching}
                  onClick={() => void attach()}
                >
                  <Camera size={15} />
                  {tr('添加到草稿', 'Add to draft')}
                </button>
                <button
                  type="button"
                  disabled={attaching}
                  onClick={() => {
                    stop();
                    void start();
                  }}
                >
                  <Play size={14} />
                  {tr('重新选择', 'Choose again')}
                </button>
              </>
            )}
            <button type="button" disabled={attaching} onClick={() => stop()}>
              <ScreenShareOff size={15} />
              {phase === 'frozen' ? tr('丢弃', 'Discard') : tr('停止预览', 'Stop preview')}
            </button>
          </>
        )}
      </div>
      {controls?.preferences?.enabled &&
        controls.conversationId &&
        controls.profileId &&
        controls.version && (
          <LiveCompanion
            zh={zh}
            controls={controls}
            preview={phase === 'preview' && ready}
            sample={() => {
              const live = current.current;
              if (
                !live ||
                live.stopped ||
                phase !== 'preview' ||
                !ready ||
                live.stream?.getVideoTracks()[0]?.muted
              )
                return;
              return sampleWindow(frame ? still.current : video.current);
            }}
          />
        )}
    </section>
  );
}
