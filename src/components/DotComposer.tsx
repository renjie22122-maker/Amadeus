import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowUp, Camera, Crosshair, MessageSquareMore, Mic, MousePointer2, X } from 'lucide-react';
import { SideQuestion } from './SideQuestion';
import { InlineEditor, completionSuffix } from './InlineEditor';
import { api } from '../api';
import {
  createSubmission,
  readPending,
  readDraft,
  checkSubmission,
  writeComposerEntry,
} from '../message-submission';
import { parseCommand, startsLabCommand } from '../commands';
import type { DotSnapshot } from './PersonalDot';

type Props = {
  id: string;
  snapshot: DotSnapshot;
  enabled: boolean;
  voice: () => void;
  open: () => void;
  refresh: () => void;
  captureContext?: () => Promise<string | null>;
};
const permissions: Record<string, string> = {
  'read-only': '只读',
  ask: '执行前询问',
  auto: '自动审核',
  trusted: '受信任',
};

// Keyed by binding. Never consume the main window's draft or its attachments.
export function DotComposer({
  id,
  snapshot,
  enabled,
  voice,
  open,
  refresh,
  captureContext,
}: Props) {
  const draftKey = 'amadeus.draft.dot.' + id;
  const pendingKey = 'amadeus.pending.dot.' + id;
  const [pending, setPending] = useState(() => readPending('dot.' + id));
  const [text, setText] = useState(() => {
    if (pending) return pending.draft;
    try {
      return readDraft(draftKey);
    } catch {
      return '';
    }
  });
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [screen, setScreen] = useState('');
  const [side, setSide] = useState<string>();
  const [assist, setAssist] = useState('off');
  const [composing, setComposing] = useState(false);
  const [suggestion, setSuggestion] = useState<{ draft: string; value: string } | null>(null);
  const [assistError, setAssistError] = useState('');
  const draftRef = useRef<HTMLTextAreaElement>(null);
  const dismissed = useRef('');
  const captureId = useRef(0);
  const dispatching = useRef(false);
  const command = parseCommand(text);
  const action = command?.id === 'guide' || command?.id === 'computer' ? command.id : null;
  const aside = command?.id === 'side' || command?.id === 'btw';
  const lab = startsLabCommand(pending?.body.text ?? text);
  const block =
    lab || (!!action && (!snapshot.computerEnabled || !!snapshot.active || !command?.task));
  const locked = !enabled || !!pending || sending;
  useLayoutEffect(() => {
    try {
      writeComposerEntry(draftKey, text && !aside ? text : null);
    } catch {
      setError('此设备无法保留草稿。');
    }
  }, [draftKey, text, aside]);
  useEffect(() => {
    if (!pending || !enabled || sending) return;
    const clientId = pending.body.clientMessageId;
    let stale = false;
    void checkSubmission(id, clientId)
      .then((eventId) => {
        if (
          !eventId ||
          stale ||
          dispatching.current ||
          readPending('dot.' + id)?.body.clientMessageId !== clientId
        )
          return;
        forget();
        setText((current) => (current === pending.draft ? '' : current));
        setError('');
        refresh();
      })
      .catch(() => {
        /* Never auto-send a request with an uncertain outcome. */
      });
    return () => {
      stale = true;
    };
  }, [id, pending, enabled, sending]);
  useLayoutEffect(() => {
    if (!enabled) {
      setScreen('');
      setCapturing(false);
      setSide(undefined);
      setComposing(false);
    }
    return () => {
      captureId.current++;
    };
  }, [enabled]);
  useEffect(() => {
    setSuggestion(null);
    setAssistError('');
    if (
      locked ||
      assist === 'off' ||
      snapshot.run?.commandMode === 'lab' ||
      composing ||
      side !== undefined ||
      text.trim().length < 4 ||
      text.trimStart().startsWith('/') ||
      dismissed.current === text
    )
      return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const draft = text.slice(-2000);
        const { suggestion: value } = await api(
          '/personal/dot/draft-suggestion',
          { conversationId: id, draft, mode: assist },
          'POST',
          {},
          controller.signal,
        );
        if (!controller.signal.aborted && value && (assist !== 'grammar' || value !== draft))
          setSuggestion({ draft: text, value });
      } catch {
        if (!controller.signal.aborted) setAssistError('本次建议未能生成，可继续输入');
      }
    }, 1100);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [id, assist, locked, composing, text, side, snapshot.profileId, snapshot.run?.commandMode]);
  const active = !composing && suggestion?.draft === text && !locked ? suggestion.value : '';
  const completion =
    assist === 'sentence' || assist === 'paragraph' ? completionSuffix(text, active) : '';
  const suffix =
    completion && assist === 'paragraph' ? '\n\n' + completion.trimStart() : completion;
  const correction =
    assist === 'grammar' && active ? text.slice(0, Math.max(0, text.length - 2000)) + active : '';
  const canCorrect = !!correction && correction.length <= 10000;
  function apply(next: string) {
    dismissed.current = next;
    setText(next);
    setSuggestion(null);
  }
  async function capture() {
    if (locked || capturing || !captureContext) return;
    const token = ++captureId.current;
    setCapturing(true);
    setError('');
    try {
      const image = await captureContext();
      if (token === captureId.current && image) {
        if (!/^data:image\/(png|jpeg);base64,/.test(image)) throw Error();
        setScreen(image);
      }
    } catch {
      if (token === captureId.current) setError('截图失败，可重试或打开助手。');
    } finally {
      if (token === captureId.current) setCapturing(false);
    }
  }
  function changeMode(mode: 'guide' | 'computer') {
    const next = action ? command?.task || '' : text;
    setText(action === mode ? next : '/' + mode + ' ' + next);
    setError('');
    draftRef.current?.focus();
  }
  function forget() {
    try {
      writeComposerEntry(pendingKey, null);
    } catch {
      setError('未能移除原请求，请先核对发送结果。');
    }
    setPending(null);
  }
  function openSide() {
    setSide(aside ? command?.task || '' : '');
    if (aside && snapshot.profileId) setText('');
  }
  async function send(retry = false) {
    if (lab || dispatching.current || !enabled || capturing || !!pending !== retry) return;
    if (!retry && aside) {
      openSide();
      return;
    }
    if (!retry && (!text.trim() || block)) return;
    const token = captureId.current;
    dispatching.current = true;
    setSending(true);
    setError('');
    try {
      let request = pending;
      if (!request) {
        let uploaded: { id: string } | undefined;
        if (screen) {
          const blob = await (await fetch(screen)).blob();
          if (token !== captureId.current) return;
          const form = new FormData();
          form.append('file', blob, 'screen-context.png');
          uploaded = await api('/upload?conversationId=' + encodeURIComponent(id), form);
          if (!uploaded?.id) throw Error('未收到截图上传回执，请核对原会话。');
          if (token !== captureId.current) return;
        }
        const body = createSubmission(text, uploaded ? [uploaded] : [], true);
        if (!body) return;
        if (action) body.commandMode = action;
        request = { body, draft: text };
        writeComposerEntry(pendingKey, JSON.stringify(request));
        setPending(request);
        setScreen('');
      }
      // Older backends lack the bound route. Never change destinations on an error.
      const base = snapshot.bound === undefined ? '/conversations/' : '/personal/dot/';
      await api(base + encodeURIComponent(id) + '/message', request.body);
      forget();
      setText('');
      try {
        if (readDraft(draftKey) === request.draft) writeComposerEntry(draftKey, null);
      } catch {
        setError('已发送，但无法清理本机草稿。');
      }
      refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : '发送失败');
    } finally {
      dispatching.current = false;
      setSending(false);
    }
  }
  return (
    <section className="dot-compose">
      {error && <small role="alert">{error}</small>}
      {pending && !sending && (
        <div role="alert">
          上次发送未确认{pending.body.attachmentIds.length ? '，含一张已上传截图' : ''}
          。请先核对会话记录。
          <button disabled={!enabled || lab} onClick={() => void send(true)}>
            重试原请求
          </button>
          <button
            onClick={() => {
              forget();
              setError('');
            }}
          >
            保留文字，不再重试
          </button>
        </div>
      )}
      {screen && (
        <div className="dot-screen">
          <img src={screen} alt="待发送的屏幕截图" />
          <button aria-label="移除截图" disabled={sending} onClick={() => setScreen('')}>
            <X size={14} />
          </button>
        </div>
      )}
      {canCorrect && (
        <aside className="dot-suggestion">
          {active}
          <small>Tab 采纳 · Esc 忽略</small>
        </aside>
      )}
      {assistError && <small role="status">{assistError}</small>}
      {assist !== 'off' && <small>停顿后将最近 2,000 个字符发给当前模型，可能计费。</small>}
      {lab && (
        <small>
          <button type="button" onClick={open}>
            请在主窗口的本机项目对话中使用 /lab ↗
          </button>
        </small>
      )}
      {action && (
        <small>
          {!snapshot.computerEnabled ? (
            <button onClick={open}>请在主窗口启用电脑操作并检查权限 ↗</button>
          ) : snapshot.active ? (
            '当前轮结束后可发起电脑任务。'
          ) : (
            (action === 'guide' ? '仅观察和标记' : '操作当前电脑') +
            ' · ' +
            (permissions[snapshot.permission || ''] || '沿用会话权限')
          )}
        </small>
      )}
      {aside && <small>旁聊不发送截图，确认提问后才调用模型。</small>}
      <div className="dot-quick">
        <button
          disabled={locked || capturing}
          aria-pressed={action === 'guide'}
          title="/guide"
          onClick={() => changeMode('guide')}
        >
          <Crosshair size={14} />
          指给我看
        </button>
        <button
          disabled={locked || capturing}
          aria-pressed={action === 'computer'}
          title="/computer"
          onClick={() => changeMode('computer')}
        >
          <MousePointer2 size={14} />
          操作电脑
        </button>
        <button disabled={locked || capturing} title="/side" onClick={openSide}>
          <MessageSquareMore size={14} />
          旁聊
        </button>
      </div>
      <form
        className="dot-editor"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <InlineEditor
          input={draftRef}
          draft={text}
          suffix={text.length + suffix.length <= 10000 ? suffix : ''}
          zh
          onAccept={apply}
          onDismiss={() => apply(text)}
        >
          <textarea
            ref={draftRef}
            rows={3}
            aria-label="发送消息"
            value={text}
            maxLength={10000}
            disabled={locked}
            spellCheck
            placeholder={snapshot.active ? '补充本轮要求…' : '输入消息，按 Enter 发送…'}
            onChange={(e) => setText(e.target.value)}
            onCompositionStart={() => setComposing(true)}
            onCompositionEnd={() => setComposing(false)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || composing || e.keyCode === 229) return;
              if (
                canCorrect &&
                !e.ctrlKey &&
                !e.metaKey &&
                !e.altKey &&
                (e.key === 'Escape' ||
                  (e.key === 'Tab' &&
                    !e.shiftKey &&
                    e.currentTarget.selectionStart === text.length &&
                    e.currentTarget.selectionEnd === text.length))
              ) {
                e.preventDefault();
                apply(e.key === 'Escape' ? text : correction);
                return;
              }
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void send();
              }
            }}
          />
        </InlineEditor>
        <div className="dot-actions">
          <button
            type="button"
            aria-label="选择屏幕或窗口截图"
            title="选择屏幕或窗口截图"
            disabled={locked || capturing || !captureContext || aside}
            onClick={() => void capture()}
          >
            {capturing ? '…' : <Camera size={16} />}
          </button>
          <button
            type="button"
            aria-label="语音对话"
            title="语音对话"
            disabled={locked || capturing || !!snapshot.active}
            onClick={voice}
          >
            <Mic size={16} />
          </button>
          <select
            aria-label="输入辅助"
            value={assist}
            disabled={locked}
            onChange={(e) => {
              dismissed.current = '';
              setAssist(e.target.value);
            }}
          >
            <option value="off">输入辅助 · 关</option>
            <option value="grammar">语法建议</option>
            <option value="sentence">补完当前句</option>
            <option value="paragraph">续写下一段</option>
          </select>
          <button
            className="dot-send"
            type="submit"
            aria-label={aside ? '打开旁聊' : sending ? '发送中' : '发送'}
            title={aside ? '打开旁聊' : '发送'}
            disabled={locked || capturing || !text.trim() || block}
          >
            {sending ? '…' : <ArrowUp size={17} />}
          </button>
        </div>
      </form>
      {side !== undefined &&
        (snapshot.profileId ? (
          <SideQuestion
            conversationId={id}
            profileId={snapshot.profileId}
            modelName={snapshot.modelName || undefined}
            initialQuestion={side}
            zh
            onDismiss={() => setSide(undefined)}
          />
        ) : (
          <small>
            请先在主窗口配置对话模型。<button onClick={() => setSide(undefined)}>关闭</button>
          </small>
        ))}
    </section>
  );
}
