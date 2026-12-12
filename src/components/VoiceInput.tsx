import { useEffect, useRef, useState } from 'react';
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
}: {
  conversationId?: string;
  prepare: () => Promise<void>;
  autoStart: boolean;
  onStart: () => void;
  onText: (value: string) => void;
  enabled: boolean;
  zh: boolean;
}) {
  const rec = useRef<MediaRecorder | null>(null),
    stream = useRef<MediaStream | null>(null),
    active = useRef<AbortController | null>(null);
  const [phase, setPhase] = useState('idle'),
    [error, setError] = useState(''),
    [clip, setClip] = useState<Blob | null>(null);
  useEffect(
    () => () => {
      active.current?.abort();
      if (rec.current?.state === 'recording') rec.current.stop();
      stream.current?.getTracks().forEach((t) => t.stop());
    },
    [conversationId],
  );
  useEffect(() => {
    if (!autoStart || !conversationId) return;
    const timer = setTimeout(() => {
      onStart();
      void start();
    }, 0);
    return () => clearTimeout(timer);
  }, [autoStart, conversationId]);
  async function start() {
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
        await prepare();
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
      recorder.ondataavailable = (e) => {
        size += e.data.size;
        chunks.push(e.data);
        if (size > 24 * 1024 * 1024 && recorder.state === 'recording') recorder.stop();
      };
      recorder.onstop = () => {
        acquired.getTracks().forEach((t) => t.stop());
        if (!signal.aborted) {
          setClip(new Blob(chunks, { type: recorder.mimeType }));
          setPhase('ready');
        }
      };
      recorder.start(1000);
      setPhase('recording');
    } catch (e: any) {
      if (signal.aborted) return;
      stream.current?.getTracks().forEach((t) => t.stop());
      setError(e.message);
      setPhase('idle');
    }
  }
  async function transcribe() {
    if (!clip || !conversationId) return;
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    let uploaded = false;
    setPhase('uploading');
    setError('');
    try {
      const key = conversationId;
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
          'X-Operation-Id': crypto.randomUUID(),
        },
        signal,
      );
      if (signal.aborted) return;
      uploaded = true;
      setClip(null);
      setPhase('transcribing');
      for (;;) {
        if (signal.aborted) return;
        const list = await api(
          '/conversations/' + key + '/media',
          undefined,
          undefined,
          {},
          signal,
        );
        if (signal.aborted) return;
        const j = list.find((v: any) => v.id === job.id);
        if (j?.status === 'completed') {
          onText(j.text || '');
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
        className="icon"
        type="button"
        title={zh ? '语音输入' : 'Voice input'}
        aria-label={zh ? '语音输入' : 'Voice input'}
        disabled={['acquiring', 'uploading', 'transcribing', 'ready'].includes(phase)}
        onClick={() => (phase === 'recording' ? rec.current?.stop() : void start())}
      >
        {phase === 'recording' ? <Square size={17} /> : <Mic size={18} />}
      </button>
      {phase === 'acquiring' && (
        <small role="status">{zh ? '等待麦克风授权…' : 'Waiting for microphone permission…'}</small>
      )}
      {phase === 'recording' && (
        <small role="status">{zh ? '录音中 · 点击停止' : 'Recording · click to stop'}</small>
      )}
      {phase === 'ready' && (
        <>
          <button onClick={() => void transcribe()}>
            {zh ? '上传并转文字' : 'Upload & transcribe'}
          </button>
          <button
            onClick={() => {
              setClip(null);
              setPhase('idle');
            }}
          >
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
