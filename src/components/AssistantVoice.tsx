import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Keyboard, Mic, Pause } from 'lucide-react';
import { VoiceInput } from './VoiceInput';
import './AssistantVoice.css';

type Props = {
  conversationId?: string;
  transcriptionId?: string;
  disabled?: boolean;
  zh: boolean;
  onText: (text: string) => void;
};

// Only the experimental on-device API is eligible. A prefixed constructor alone
// may otherwise delegate audio to a network service.
interface Recognition {
  processLocally: boolean;
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onstart?: () => void;
  onresult?: (event: { results: SpeechRecognitionResultList }) => void;
  onerror?: (event: { error: string }) => void;
  onend?: () => void;
  start(): void;
  stop(): void;
  abort(): void;
}
type Engine = {
  new (): Recognition;
  available(options: {
    langs: string[];
    processLocally: true;
    quality: 'dictation';
  }): Promise<string>;
};

async function availableEngine(lang: string) {
  const browser = window as Window & {
    SpeechRecognition?: Engine;
    webkitSpeechRecognition?: Engine;
  };
  const engine = browser.SpeechRecognition ?? browser.webkitSpeechRecognition;
  if (typeof engine?.available !== 'function' || !('processLocally' in engine.prototype))
    return null;
  const status = await engine.available({
    langs: [lang],
    processLocally: true,
    quality: 'dictation',
  });
  return status === 'available' ? engine : null;
}

export function AssistantVoice(props: Props) {
  if (props.disabled) return null;
  // Invalidate even a pending permission request when the conversation changes.
  const scope = JSON.stringify([props.conversationId, props.transcriptionId, props.zh]);
  return <VoiceSession key={scope} {...props} />;
}

function VoiceSession({ conversationId, transcriptionId, zh, onText }: Props) {
  const tr = (cn: string, en: string) => (zh ? cn : en);
  const lang = zh ? 'zh-CN' : 'en-US';
  const [engine, setEngine] = useState<Engine | null>();
  const [useClips, setUseClips] = useState(false);
  const [added, setAdded] = useState(0);
  const clipsAvailable = Boolean(transcriptionId && conversationId);
  useEffect(() => {
    let disposed = false;
    void availableEngine(lang)
      .catch(() => null)
      .then((result) => {
        if (!disposed) setEngine(() => result);
      });
    return () => {
      disposed = true;
    };
  }, [lang]);
  function append(text: string) {
    onText(text);
    setAdded((total) => total + 1);
  }
  const clips = useClips || engine === null;
  const title = tr('语音指导', 'Voice guidance');
  return (
    <section className="assistant-voice" aria-label={title}>
      <div className="operation-label">
        <span>{title}</span>
        {engine && clipsAvailable && (
          <button type="button" onClick={() => setUseClips(!useClips)}>
            {clips
              ? tr('改用本机听写', 'Use on-device dictation')
              : tr('改用分段录音', 'Use recorded clips')}
          </button>
        )}
      </div>
      {engine === undefined ? (
        <p role="status">{tr('正在检查本机听写…', 'Checking on-device dictation…')}</p>
      ) : !clips && engine ? (
        <LocalDictation engine={engine} lang={lang} zh={zh} onText={append} />
      ) : clipsAvailable ? (
        <>
          <VoiceInput guidance enabled conversationId={conversationId} zh={zh} onText={append} />
          <p>
            {tr(
              '每段录音需手动上传到设置中的转写服务，可能发送至外部。文字仅加入草稿。',
              'Each clip needs your approval to upload to the configured service, which may be external. Text goes to your draft only.',
            )}
          </p>
        </>
      ) : (
        <p>
          {transcriptionId
            ? tr('请先打开一个对话，再录音。', 'Open a conversation before recording.')
            : tr(
                '此设备未提供本机听写。可继续打字，或在设置中选择语音转文字服务后分段录音。',
                'On-device dictation unavailable. Type instead or select a transcription service in Settings to record clips.',
              )}
        </p>
      )}
      {added > 0 && (
        <small role="status">
          {tr('已加入草稿', 'Added to draft')} · {added}
        </small>
      )}
    </section>
  );
}

function LocalDictation({
  engine: Native,
  lang,
  zh,
  onText,
}: Pick<Props, 'zh' | 'onText'> & { engine: Engine; lang: string }) {
  const tr = (cn: string, en: string) => (zh ? cn : en);
  const session = useRef<Recognition | null>(null);
  const deadline = useRef<number | undefined>(undefined);
  const [phase, setPhase] = useState<'idle' | 'starting' | 'listening' | 'stopping'>('idle');
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  function release() {
    const active = session.current;
    session.current = null;
    clearTimeout(deadline.current);
    active?.abort();
  }
  function cancel() {
    release();
    setText('');
    setError('');
    setPhase('idle');
  }
  useLayoutEffect(() => {
    const hide = () => {
      if (document.hidden) cancel();
    };
    document.addEventListener('visibilitychange', hide);
    window.addEventListener('pagehide', cancel);
    return () => {
      document.removeEventListener('visibilitychange', hide);
      window.removeEventListener('pagehide', cancel);
      release();
    };
  }, []);
  function pause() {
    const active = session.current;
    if (!active) return;
    clearTimeout(deadline.current);
    setPhase('stopping');
    // Allow a final result without waiting indefinitely for a browser callback.
    deadline.current = window.setTimeout(() => {
      release();
      setPhase('idle');
    }, 2000);
    active.stop();
  }
  function start() {
    if (document.hidden || session.current) return;
    setError('');
    try {
      const active = new Native();
      active.processLocally = true;
      if (active.processLocally !== true) throw Error();
      active.lang = lang;
      active.interimResults = true;
      active.continuous = true;
      session.current = active;
      setPhase('starting');
      active.onstart = () => {
        if (session.current === active) setPhase('listening');
      };
      active.onresult = ({ results }) => {
        if (session.current !== active || document.hidden) return;
        // Each event contains the entire result list, including revised interim words.
        const current = Array.from(results, (row) => row[0]?.transcript ?? '')
          .join('')
          .trim();
        setText([text, current].filter(Boolean).join('\n'));
      };
      active.onend = () => {
        if (session.current !== active) return;
        clearTimeout(deadline.current);
        session.current = null;
        setPhase('idle');
      };
      active.onerror = ({ error }) => {
        if (session.current !== active) return;
        release();
        setPhase('idle');
        setError(
          error === 'not-allowed'
            ? tr('未获得麦克风权限。', 'Microphone access denied.')
            : tr(
                '本机听写已中断，未切换在线识别。',
                'Local dictation interrupted. No network fallback.',
              ),
        );
      };
      deadline.current = window.setTimeout(pause, 120000);
      active.start();
    } catch {
      release();
      setPhase('idle');
      setError(
        tr(
          '本机听写不可用，请改用打字或分段录音。',
          'On-device dictation unavailable. Type or use clips.',
        ),
      );
    }
  }
  const idle = phase === 'idle';
  return (
    <>
      <div className="voice-control">
        <button
          type="button"
          className="assistant-voice-action"
          disabled={phase === 'stopping'}
          onClick={idle ? start : phase === 'starting' ? cancel : pause}
        >
          {idle ? <Mic size={16} /> : <Pause size={16} />}
          {idle
            ? text
              ? tr('继续听写', 'Resume')
              : tr('本机听写', 'Dictate locally')
            : phase === 'starting'
              ? tr('取消授权请求', 'Cancel mic request')
              : phase === 'stopping'
                ? tr('整理中…', 'Finishing…')
                : tr('暂停听写', 'Pause')}
        </button>
        {text && idle && (
          <button
            type="button"
            onClick={() => {
              onText(text);
              setText('');
            }}
          >
            {tr('加入草稿', 'Add to draft')}
          </button>
        )}
        {(!idle || text) && (
          <button type="button" onClick={cancel}>
            <Keyboard size={16} />
            {tr('丢弃并改用打字', 'Discard and type')}
          </button>
        )}
      </div>
      <p role="status">
        {phase === 'listening'
          ? tr('正在本机听写 · 最长 2 分钟', 'Listening on device · 2 min max')
          : phase === 'starting'
            ? tr('等待麦克风授权…', 'Waiting for microphone…')
            : text
              ? tr('核对后加入草稿，手动发送。', 'Review before adding to draft. Send manually.')
              : tr(
                  '本机识别，不上传录音。暂停后可加入草稿。',
                  'Audio stays on device. Pause to add to draft.',
                )}
      </p>
      {text && <div className="assistant-voice-preview">{text}</div>}
      {error && (
        <span role="alert" className="error">
          {error}
        </span>
      )}
    </>
  );
}
