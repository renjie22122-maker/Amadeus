import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Mic, Square } from 'lucide-react';
import { api } from '../api';
export function VoiceInput({
  conversationId,
  prepare,
  autoStart,
  onStart,
  onText,
  enabled,
  zh,
  guidance = false,
}: {
  conversationId?: string;
  prepare?: () => Promise<void>;
  autoStart?: boolean;
  onStart?: () => void;
  onText: (value: string) => void;
  enabled: boolean;
  zh: boolean;
  guidance?: boolean;
}) {
  const rec = useRef<MediaRecorder | null>(null),
    stream = useRef<MediaStream | null>(null),
    uploadId = useRef<string | null>(null),
    active = useRef<AbortController | null>(null);
  const [phase, setPhase] = useState('idle'),
    [error, setError] = useState(''),
    [clip, setClip] = useState<Blob | null>(null);
  const deliver = useRef(onText);
  useLayoutEffect(() => {
    deliver.current = onText;
  }, [onText]);
  function release() {
    active.current?.abort();
    active.current = null;
    if (rec.current?.state === 'recording') rec.current.stop();
    rec.current = null;
    stream.current?.getTracks().forEach((t) => t.stop());
    stream.current = null;
  }
  function discard() {
    release();
    setClip(null);
    setError('');
    setPhase('idle');
  }
  useLayoutEffect(() => {
    discard();
    const hide = () => {
      if (document.hidden) discard();
    };
    window.addEventListener('pagehide', discard);
    document.addEventListener('visibilitychange', hide);
    return () => {
      window.removeEventListener('pagehide', discard);
      document.removeEventListener('visibilitychange', hide);
      release();
    };
  }, [conversationId, enabled]);
  useEffect(() => {
    if (guidance || !autoStart || !conversationId) return;
    const timer = setTimeout(() => {
      onStart?.();
      void start();
    }, 0);
    return () => clearTimeout(timer);
  }, [autoStart, conversationId, guidance]);
  async function start() {
    if (document.hidden) return;
    setError('');
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    try {
      if (!enabled)
        throw Error(
          zh
            ? '请先在设置中配置语音转文字服务。'
            : 'Configure a dictation service in Settings first.',
        );
      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined')
        throw Error(
          zh
            ? '此浏览器不支持录音；请使用 HTTPS 或 localhost 下的新版浏览器。'
            : 'Recording requires a supported browser on HTTPS or localhost.',
        );
      if (!conversationId) {
        await prepare?.();
        return;
      }
      setPhase('acquiring');
      const acquired = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (signal.aborted) {
        acquired.getTracks().forEach((track) => track.stop());
        return;
      }
      stream.current = acquired;
      const type = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus'].find((t) =>
        MediaRecorder.isTypeSupported(t),
      );
      const recorder = new MediaRecorder(stream.current, type ? { mimeType: type } : {});
      rec.current = recorder;
      const chunks: Blob[] = [];
      let size = 0;
      const deadline = guidance
        ? window.setTimeout(() => {
            if (recorder.state === 'recording') recorder.stop();
          }, 120000)
        : undefined;
      signal.addEventListener('abort', () => clearTimeout(deadline), { once: true });
      recorder.onerror = () => {
        if (!signal.aborted) {
          discard();
          setError(zh ? '录音中断，未上传。' : 'Recording interrupted. Nothing uploaded.');
        }
      };
      recorder.ondataavailable = (e) => {
        if (signal.aborted) return;
        size += e.data.size;
        chunks.push(e.data);
        if (size > 24 * 1024 * 1024 && recorder.state === 'recording') recorder.stop();
      };
      recorder.onstop = () => {
        clearTimeout(deadline);
        if (signal.aborted) return;
        acquired.getTracks().forEach((t) => t.stop());
        rec.current = null;
        stream.current = null;
        if (!size) {
          setError(zh ? '录音为空，请重试。' : 'Empty recording. Please try again.');
          setPhase('idle');
          return;
        }
        setClip(new Blob(chunks, { type: recorder.mimeType }));
        uploadId.current = null;
        setPhase('ready');
      };
      recorder.start(1000);
      setPhase('recording');
    } catch (e: any) {
      if (signal.aborted) return;
      release();
      setError(e.message);
      setPhase('idle');
    }
  }
  async function transcribe() {
    if (!clip || !conversationId || document.hidden) return;
    release();
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    let uploaded = false;
    setPhase('uploading');
    setError('');
    try {
      const key = encodeURIComponent(conversationId);
      const form = new FormData();
      form.append(
        'file',
        clip,
        'recording.' +
          (clip.type.includes('mp4') ? 'm4a' : clip.type.includes('ogg') ? 'ogg' : 'webm'),
      );
      const job = await api(
        '/conversations/' + key + '/transcribe',
        form,
        undefined,
        {
          // An explicit retry after a lost acknowledgement must refer to the same clip.
          'X-Operation-Id': (uploadId.current ??= crypto.randomUUID()),
        },
        signal,
      );
      if (signal.aborted) return;
      uploaded = true;
      setClip(null);
      setPhase('transcribing');
      const deadline = Date.now() + 180000;
      for (;;) {
        if (signal.aborted) return;
        if (Date.now() >= deadline)
          throw Error(
            zh ? '转写仍未完成，请查看媒体任务。' : 'Transcription pending. Check media jobs.',
          );
        const j = await api(
          '/conversations/' + key + '/media/' + encodeURIComponent(job.id),
          undefined,
          undefined,
          {},
          signal,
        );
        if (signal.aborted) return;
        if (j?.status === 'completed') {
          if (!j.text?.trim()) throw Error(zh ? '未识别到语音。' : 'No speech detected.');
          deliver.current(j.text);
          break;
        }
        if (['failed', 'unknown', 'cancelled'].includes(j?.status))
          throw Error(j.error || j.status);
        await new Promise((r) => setTimeout(r, 2000));
      }
      setPhase('idle');
    } catch (e: any) {
      if (signal.aborted) return;
      setError(e.message);
      setPhase(uploaded ? 'idle' : 'ready');
    }
  }
  return (
    <div className="voice-control">
      <button
        className={guidance ? 'assistant-voice-action' : 'icon'}
        type="button"
        title={zh ? '语音输入' : 'Voice input'}
        aria-label={guidance ? undefined : zh ? '语音输入' : 'Voice input'}
        disabled={['acquiring', 'uploading', 'transcribing', 'ready'].includes(phase)}
        onClick={() => (phase === 'recording' ? rec.current?.stop() : void start())}
      >
        {phase === 'recording' ? <Square size={17} /> : <Mic size={18} />}
        {guidance &&
          (phase === 'recording'
            ? zh
              ? '停止录音'
              : 'Stop recording'
            : zh
              ? '录制一段'
              : 'Record a clip')}
      </button>
      {phase === 'acquiring' && (
        <small role="status">{zh ? '等待麦克风授权…' : 'Waiting for microphone permission…'}</small>
      )}
      {guidance && (phase === 'acquiring' || phase === 'recording') && (
        <button type="button" onClick={discard}>
          {zh ? '取消录音' : 'Cancel recording'}
        </button>
      )}
      {phase === 'recording' && (
        <small role="status">
          {guidance
            ? zh
              ? '录音中 · 最长 2 分钟'
              : 'Recording · 2 min max'
            : zh
              ? '录音中 · 点击停止'
              : 'Recording · click to stop'}
        </small>
      )}
      {phase === 'ready' && (
        <>
          <button type="button" onClick={() => void transcribe()}>
            {zh ? '上传并转文字' : 'Upload & transcribe'}
          </button>
          <button type="button" onClick={discard}>
            {zh ? '丢弃' : 'Discard'}
          </button>
        </>
      )}
      {['uploading', 'transcribing'].includes(phase) && (
        <small role="status">{zh ? (phase === 'uploading' ? '上传中' : '转写中') : phase}…</small>
      )}
      {error && (
        <span className="error" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}
