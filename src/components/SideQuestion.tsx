import { useLayoutEffect, useRef, useState } from 'react';
import { CornerDownLeft, MessagesSquare, X } from 'lucide-react';
import { api } from '../api';
import { CopyButton } from './CopyButton';
import { Modal } from './Modal';
import './SideQuestion.css';

type Props = {
  conversationId: string;
  profileId: string;
  modelName?: string;
  initialQuestion?: string;
  zh: boolean;
  onDismiss: () => void;
};
type Turn = { question: string; answer: string; truncated?: boolean };

export function SideQuestion(props: Props) {
  // Replacing a conversation or model must not carry a temporary thread over.
  return (
    <SideThread
      key={JSON.stringify([props.conversationId, props.profileId, props.modelName])}
      {...props}
    />
  );
}

function SideThread({
  conversationId,
  profileId,
  modelName,
  initialQuestion,
  zh,
  onDismiss,
}: Props) {
  const tr = (cn: string, en: string) => (zh ? cn : en);
  const [draft, setDraft] = useState(initialQuestion || '');
  const [history, setHistory] = useState<Turn[]>([]);
  const [includeContext, setIncludeContext] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  const end = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(
    () => () => {
      request.current?.abort();
    },
    [],
  );
  useLayoutEffect(() => {
    if (!pending) field.current?.focus({ preventScroll: true });
    end.current?.scrollIntoView({ block: 'nearest' });
  }, [history, pending]);
  const question = draft.trim();
  const allowed = !!(question && question.length <= 4000 && profileId && conversationId);
  function stop() {
    request.current?.abort();
    request.current = null;
    setPending(false);
  }
  async function ask() {
    if (!allowed || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setError('');
    setPending(true);
    try {
      const result = await api<{ answer: string; truncated?: boolean }>(
        '/conversations/' + encodeURIComponent(conversationId) + '/side-question',
        {
          profileId,
          question,
          includeContext,
          history: history.slice(-3).map(({ question, answer }) => ({ question, answer })),
        },
        undefined,
        {},
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setHistory((old) => [
        ...old,
        { question, answer: result.answer, truncated: result.truncated },
      ]);
      setDraft('');
    } catch (e) {
      if (!controller.signal.aborted) setError((e as Error).message);
    } finally {
      if (request.current === controller) {
        request.current = null;
        setPending(false);
      }
    }
  }
  const title = tr('临时旁聊', 'Side question');
  return (
    <Modal label={title} onDismiss={onDismiss} className="side-question">
      <div className="side-question-head">
        <MessagesSquare size={18} />
        <strong>{title}</strong>
        <button
          type="button"
          aria-label={tr('关闭并清除旁聊', 'Close and clear side chat')}
          onClick={onDismiss}
        >
          <X size={17} />
        </button>
      </div>
      <p>
        {modelName || tr('当前对话模型', 'Current chat model')} ·{' '}
        {tr(
          '提交后会发送问题和最近 3 轮旁聊，可能计费。旁聊不调用工具，不写入主对话，关闭后清除本地内容。',
          'Submitting sends your question and up to 3 recent side exchanges. Charges may apply. No tools or main chat entries. Closing clears the local thread.',
        )}
      </p>
      {(history.length > 0 || pending) && (
        <div
          className="side-question-thread"
          role="log"
          aria-label={tr('旁聊记录', 'Side exchanges')}
        >
          {history.map((turn, index) => (
            <div key={index}>
              <div className="side-question-sent">{turn.question}</div>
              <div>{turn.answer}</div>
              {turn.truncated && (
                <small>
                  {tr(
                    '回复过长，仅显示前 12,000 个字符。',
                    'Long reply limited to 12,000 characters.',
                  )}
                </small>
              )}
              <CopyButton
                zh={zh}
                text={turn.answer}
                label={tr('复制回答', 'Copy answer')}
                showText
              />
            </div>
          ))}
          {pending && <span role="status">{tr('正在等待回答…', 'Waiting for a reply…')}</span>}
          <div ref={end} />
        </div>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void ask();
        }}
      >
        <textarea
          ref={field}
          rows={3}
          autoFocus
          autoComplete="off"
          maxLength={4000}
          value={draft}
          readOnly={pending}
          onChange={(e) => setDraft(e.target.value)}
          aria-label={tr('旁聊问题', 'Question')}
          placeholder={tr('想单独问什么？', 'Ask something on the side…')}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void ask();
            }
          }}
        />
        {question.length > 4000 && (
          <small role="alert">
            {tr('请将问题缩短至 4,000 字符以内。', 'Shorten your question to 4,000 characters.')}
          </small>
        )}
        {error && (
          <span role="alert" className="error">
            {error}
          </span>
        )}
        <div className="side-question-actions">
          <label>
            <input
              type="checkbox"
              checked={includeContext}
              disabled={pending}
              onChange={(e) => setIncludeContext(e.target.checked)}
            />
            {tr('附上主对话最近 4 条文本摘录', 'Include the last 4 main chat text excerpts')}
          </label>
          {pending ? (
            <button
              type="button"
              onClick={(e) => {
                e.preventDefault();
                stop();
              }}
            >
              {tr('取消提问', 'Cancel question')}
            </button>
          ) : (
            <button type="submit" className="primary" disabled={!allowed} title="Ctrl / ⌘ + Enter">
              {tr('提问', 'Ask')}
              <CornerDownLeft size={14} />
            </button>
          )}
        </div>
      </form>
    </Modal>
  );
}
