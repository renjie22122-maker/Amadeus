import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Mic, MicOff, Square, VolumeX } from 'lucide-react';
import type { MediaConnection } from '../../shared/media';
import { supportsReadAloud } from '../../shared/media-capabilities';
import { api } from '../api';
import { liveVoiceSession, localEngine, systemVoice, type LocalEngine } from './live-voice-session';
import './LiveVoice.css';

type Props = {
  conversationId: string;
  transcriptionId?: string;
  zh: boolean;
  onUtterance: (text: string) => Promise<void>;
  onInterrupt: () => void;
  reply?: { id: string; text: string };
  disabled: boolean;
};
export function LiveVoice(props: Props) {
  if (!props.conversationId || props.disabled) return null;
  return (
    <VoicePanel
      key={JSON.stringify([props.conversationId, props.transcriptionId, props.zh])}
      {...props}
    />
  );
}
function VoicePanel(props: Props) {
  const { conversationId, transcriptionId, zh, reply } = props;
  const tr = (cn: string, en: string) => (zh ? cn : en);
  const lang = zh ? 'zh-CN' : 'en-US';
  const [native, setNative] = useState<LocalEngine | null>();
  const [voices, setVoices] = useState(false);
  const [remote, setRemote] = useState(false);
  const [services, setServices] = useState<MediaConnection[]>([]);
  const [output, setOutput] = useState('system');
  const [phase, setPhase] = useState<'idle' | 'starting' | 'open' | 'muted'>('idle');
  const [pending, setPending] = useState(0);
  const [volume, setVolume] = useState(0);
  const [talking, setTalking] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [heard, setHeard] = useState('');
  const [message, setMessage] = useState('');
  const session = useRef<ReturnType<typeof liveVoiceSession> | null>(null);
  const latest = useRef(props);
  const lastReply = useRef(reply?.id);
  useLayoutEffect(() => {
    latest.current = props;
  });
  useLayoutEffect(() => {
    const stop = () => {
      session.current?.stop();
      session.current = null;
    };
    const hide = () => {
      stop();
      setPhase('idle');
      setHeard('');
      setPending(0);
      setTalking(false);
      setSpeaking(false);
    };
    window.addEventListener('pagehide', hide);
    return () => {
      window.removeEventListener('pagehide', hide);
      stop();
    };
  }, []);
  useEffect(() => {
    const ctl = new AbortController();
    const refresh = () => setVoices(!!systemVoice(lang));
    refresh();
    window.speechSynthesis?.addEventListener('voiceschanged', refresh);
    void localEngine(lang)
      .catch(() => null)
      .then((candidate) => {
        if (!ctl.signal.aborted) setNative(() => candidate);
      });
    void api<MediaConnection[]>('/media/services', undefined, undefined, {}, ctl.signal)
      .then((list) => {
        if (!ctl.signal.aborted) setServices(list.filter((s) => s.enabled !== false));
      })
      .catch(() => {});
    return () => {
      ctl.abort();
      window.speechSynthesis?.removeEventListener('voiceschanged', refresh);
    };
  }, [lang]);
  const speaker = services.filter(supportsReadAloud);
  const service = services.find((s) => s.id === transcriptionId && s.kind === 'transcription');
  const useService = remote || !native;
  const ready = native !== undefined && (useService ? !!service : !!native);
  const selected =
    output === 'system'
      ? !voices
        ? ''
        : output
      : speaker.some((v) => v.id === output)
        ? output
        : '';
  const busy = phase === 'starting' || phase === 'open';
  useEffect(() => {
    if (!reply?.id || reply.id === lastReply.current || !reply.text.trim()) return;
    lastReply.current = reply.id;
    void session.current?.read(reply.text, selected);
  }, [reply?.id, reply?.text, selected]);
  function stop(mute = false) {
    const current = session.current;
    session.current = null;
    current?.stop();
    setPending(0);
    setTalking(false);
    setVolume(0);
    setSpeaking(false);
    setHeard('');
    setMessage('');
    setPhase(mute ? 'muted' : 'idle');
  }
  function start() {
    if (!ready || busy || session.current) return;
    setPhase('starting');
    setHeard('');
    setMessage('');
    lastReply.current = latest.current.reply?.id;
    const owner = liveVoiceSession({
      conversationId,
      lang,
      engine: useService ? null : native!,
      serviceId: useService ? service?.id : undefined,
      async deliver(text) {
        if (session.current === owner) await latest.current.onUtterance(text);
      },
      interrupt() {
        if (session.current === owner) latest.current.onInterrupt();
      },
      heard: setHeard,
      volume: setVolume,
      speaking: setSpeaking,
      talking: setTalking,
      pending: setPending,
      listening() {
        if (session.current === owner) setPhase('open');
      },
      playbackIssue() {
        setMessage(tr('朗读中断，仍可说话。', 'Playback stopped. You can keep speaking.'));
      },
      error(e) {
        if (session.current !== owner) return;
        stop();
        const why = e instanceof Error ? e.message : '';
        setMessage(
          (e instanceof DOMException && e.name === 'NotAllowedError') || why === 'voice-denied'
            ? tr('未获得麦克风权限。', 'Microphone access denied.')
            : why === 'voice-local'
              ? tr(
                  '本机听写已中断，未切换到在线服务。',
                  'Local dictation ended. No network fallback.',
                )
              : why === 'voice-command'
                ? tr(
                    '语音不能自动发送斜杠指令或超长内容。',
                    'Slash commands and long transcripts need manual entry.',
                  )
                : why === 'voice-long'
                  ? tr(
                      '连续声音超过 30 秒，已停止并丢弃本句。',
                      'Continuous sound exceeded 30 seconds. Current clip discarded.',
                    )
                  : why === 'voice-limit'
                    ? tr('已达单次 20 分钟上限。', '20 minute session ended.')
                    : why === 'voice-backlog'
                      ? tr(
                          '有多段语音尚未处理，已停止收音。请先核对对话。',
                          'Too many pending phrases. Check the conversation before continuing.',
                        )
                      : tr(
                          '语音已停止。请核对设备、转写服务和已发送内容，不会自动重试。',
                          'Voice stopped. Check audio, the transcription service and previously sent messages. No automatic retry.',
                        ),
        );
      },
    });
    session.current = owner;
    void owner.start().catch((e) => {
      if (session.current !== owner) return;
      stop();
      setMessage(
        e instanceof DOMException && e.name === 'NotAllowedError'
          ? tr('未获得麦克风权限。', 'Microphone access denied.')
          : tr(
              '麦克风或音频处理不可用，请检查系统权限和设备。',
              'Audio unavailable. Check your device and microphone permissions.',
            ),
      );
    });
  }
  const unavailable =
    native === undefined
      ? tr('正在检查听写能力…', 'Checking dictation…')
      : tr(
          '本机未提供离线听写，请在媒体设置中配置语音转文字。',
          'Select a transcription service in media settings or enable on-device dictation.',
        );
  return (
    <section className="live-voice" aria-label={tr('实时语音', 'Live voice')}>
      <div className="live-voice-header">
        <strong>{tr('实时语音', 'Live voice')}</strong>
        <span role="status">
          {phase === 'open'
            ? [
                talking ? tr('听你说', 'Hearing you') : tr('正在聆听', 'Listening'),
                pending ? tr('处理中', 'Processing') + ' ' + pending : '',
                speaking ? tr('朗读中', 'Speaking') : '',
              ]
                .filter(Boolean)
                .join(' · ')
            : phase === 'starting'
              ? tr('等待麦克风', 'Waiting for mic')
              : phase === 'muted'
                ? tr('已暂停', 'Paused')
                : tr('已关闭', 'Off')}
        </span>
      </div>
      {ready && (
        <div className="live-voice-modes">
          {native && service && (
            <select
              aria-label={tr('听写方式', 'Dictation')}
              disabled={busy}
              value={remote ? 'service' : 'native'}
              onChange={(e) => setRemote(e.target.value === 'service')}
            >
              <option value="native">{tr('本机听写', 'On device')}</option>
              <option value="service">{service.name}</option>
            </select>
          )}
          <select
            aria-label={tr('回复朗读', 'Read replies')}
            value={selected}
            onChange={(e) => {
              session.current?.silence();
              setOutput(e.target.value);
            }}
          >
            <option value="">{tr('不朗读', 'No playback')}</option>
            {voices && <option value="system">{tr('系统朗读', 'Local voice')}</option>}
            {speaker.map((s) => (
              <option value={s.id} key={s.id}>
                {tr('朗读', 'Read aloud')} · {s.name}
              </option>
            ))}
          </select>
        </div>
      )}
      <small>
        {!ready
          ? unavailable
          : useService
            ? tr(
                '每句录音自动发送到 ' + service!.name + '，可能外传、保存并计费。',
                'Each spoken clip goes to ' + service!.name + ' and may be stored or billed.',
              )
            : tr('本机听写，录音不上传。', 'On-device dictation. Audio stays local.')}
        {ready &&
          tr(
            ' 文字自动发给临时问答模型，不进入主会话。可插话，建议戴耳机。',
            ' Text goes to temporary Q&A outside the main chat. Speak to interrupt. Headphones recommended.',
          )}
        {selected &&
          selected !== 'system' &&
          tr(' 回复将交由所选朗读服务处理。', ' Replies go to the selected voice service.')}
      </small>
      {phase === 'open' && (
        <meter aria-label={tr('说话音量', 'Mic level')} max={1} value={volume} />
      )}
      <div className="live-voice-actions">
        {!busy ? (
          <button type="button" disabled={!ready} onClick={start}>
            <Mic size={15} />
            {phase === 'muted'
              ? tr('继续对话', 'Resume')
              : useService
                ? tr('开启服务听写', 'Start service dictation')
                : tr('开启语音', 'Start voice')}
          </button>
        ) : (
          phase === 'open' && (
            <button type="button" onClick={() => stop(true)}>
              <MicOff size={15} />
              {tr('暂停', 'Pause')}
            </button>
          )
        )}
        {speaking && (
          <button type="button" onClick={() => session.current?.silence()}>
            <VolumeX size={15} />
            {tr('打断朗读', 'Interrupt')}
          </button>
        )}
        {phase !== 'idle' && (
          <button type="button" onClick={() => stop()}>
            <Square size={13} />
            {tr('停止语音', 'End voice')}
          </button>
        )}
      </div>
      {heard && <div className="live-voice-preview">{heard}</div>}
      {message && (
        <small role="alert" className="error">
          {message}
        </small>
      )}
    </section>
  );
}
