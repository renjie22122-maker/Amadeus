import { ChevronRight, ListChecks } from 'lucide-react';
import { useRef, useState } from 'react';
import { approvalPresentation } from '../../shared/approval-presentation';
import type { PendingInput } from '../../shared/types';
import './DeferredFollowup.css';

export type DeferredDecision = {
  inputId: string;
  action: 'review' | 'skip' | 'answer';
  note: string;
};
type Props = {
  inputs: PendingInput[];
  zh: boolean;
  onSubmit: (decisions: DeferredDecision[]) => Promise<void>;
};
type Action = DeferredDecision['action'];
type Draft = { action?: Action } & Partial<Record<Action, string>>;
const noteLimit = 1000;
const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');

function Scope({ input, zh }: { input: PendingInput; zh: boolean }) {
  const p = input.payload;
  const review = approvalPresentation(p, zh);
  const files = p.fileChanges ?? p.files;
  const scope = [
    ...new Set(
      [
        p.tool,
        p.path,
        ...(Array.isArray(files) ? files.map((file) => file?.path) : []),
        p.cwd,
        p.backend,
      ]
        .map(text)
        .filter(Boolean),
    ),
  ];
  const command = typeof p.command === 'string' ? p.command : '';
  const extra = !review.superseded && text(p.clarification);
  return (
    <>
      {scope.length > 0 && <div className="df-scope">{scope.join(' · ')}</div>}
      {command &&
        (command.length > 96 || command.includes('\n') ? (
          <details>
            <summary>
              <ChevronRight size={15} aria-hidden />
              {zh ? '查看完整命令' : 'View full command'}
              <code>{command.slice(0, 96)}</code>
            </summary>
            <pre>{command}</pre>
          </details>
        ) : (
          <pre>{command}</pre>
        ))}
      <p>
        <strong className={'risk-' + review.level}>{review.label}</strong>
        {' · '}
        {review.detail}
      </p>
      {extra && extra !== review.detail && <p>{extra}</p>}
      {!!review.gaps.length && (
        <ul>
          {review.gaps.map((gap) => (
            <li key={gap}>{gap}</li>
          ))}
        </ul>
      )}
    </>
  );
}

export function DeferredFollowup({ inputs, zh, onSubmit }: Props) {
  const open = inputs.filter((i) => i.status === 'deferred' && !i.payload.deferredResolution);
  if (!open.length) return null;
  // A replacement run or a changed decision set needs a fresh manual choice.
  const key = JSON.stringify([open[0].runId, open.map((i) => i.id).sort()]);
  return <FollowupForm key={key} inputs={open} zh={zh} onSubmit={onSubmit} />;
}

function FollowupForm({ inputs, zh, onSubmit }: Props) {
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [error, setError] = useState('');
  const [state, setState] = useState<'editing' | 'sending' | 'sent'>('editing');
  const submitting = useRef(false);
  const locked = state !== 'editing';
  const decisions: DeferredDecision[] = [];
  const update = (id: string, change: Draft) => {
    setError('');
    setDrafts((prev) => ({ ...prev, [id]: { ...prev[id], ...change } }));
  };
  for (const { id } of inputs) {
    const draft = drafts[id];
    if (!draft?.action) continue;
    const note = draft[draft.action]?.trim() ?? '';
    if ((draft.action !== 'answer' || note) && note.length <= noteLimit)
      decisions.push({ inputId: id, action: draft.action, note });
  }
  const manual = decisions.some((d) => d.action === 'review');
  const incomplete = inputs.find((i) => !decisions.some((d) => d.inputId === i.id));
  const submit = async () => {
    if (submitting.current || incomplete) return;
    submitting.current = true;
    setState('sending');
    setError('');
    try {
      await onSubmit(decisions);
      setState('sent');
    } catch (e) {
      submitting.current = false;
      setState('editing');
      setError(
        (e instanceof Error ? e.message : text(e)) ||
          (zh ? '提交失败，请重试。' : 'Could not submit. Try again.'),
      );
    }
  };

  return (
    <form
      className="deferred-followup"
      id="deferred-followup"
      tabIndex={-1}
      aria-labelledby="df-heading"
      aria-busy={state === 'sending'}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <div className="df-heading">
        <ListChecks size={21} aria-hidden />
        <h3 id="df-heading">{zh ? '处理暂缓事项' : 'Resolve deferred items'}</h3>
        <span role="status">
          {zh ? '已填写' : 'Ready'} {decisions.length}/{inputs.length}
        </span>
      </div>
      <p>
        {zh
          ? '请逐项选择后一起提交。跳过不再需要的事项，助手会继续其余工作。'
          : 'Choose for each item, then submit together. Skip unnecessary items to continue the remaining work.'}
      </p>
      {inputs.map((input, index) => {
        const { id, kind, payload } = input;
        const question = kind === 'question';
        const draft = drafts[id];
        const action = draft?.action;
        const answer = action === 'answer';
        const choices: [Action, string][] = [
          question
            ? ['answer', zh ? '补充回答' : 'Answer']
            : ['review', zh ? '重新申请审批' : 'Request fresh approval'],
          ['skip', zh ? '跳过此项' : 'Skip this item'],
        ];
        const title = question
          ? text(payload.question) || (zh ? '需要补充信息' : 'More information needed')
          : text(payload.reason) ||
            text(payload.tool) ||
            (zh ? '待核对操作' : 'Operation for review');
        return (
          <fieldset key={id} id={'deferred-followup-' + id} tabIndex={-1} disabled={locked}>
            <legend>
              {index + 1}. {title}
            </legend>
            {!question && <Scope input={input} zh={zh} />}
            <div className="df-actions">
              {choices.map(([value, label]) => (
                <label key={value}>
                  <input
                    type="radio"
                    name={'df-' + id}
                    required
                    value={value}
                    checked={action === value}
                    onChange={() => update(id, { action: value })}
                  />
                  {label}
                </label>
              ))}
            </div>
            {answer && Array.isArray(payload.options) && payload.options.length > 0 && (
              <div className="df-options">
                {payload.options
                  .map(text)
                  .filter(Boolean)
                  .map((option: string, i: number) => (
                    <button
                      key={i}
                      type="button"
                      disabled={option.length > noteLimit}
                      aria-pressed={draft.answer === option}
                      onClick={() => update(id, { answer: option })}
                    >
                      {option}
                    </button>
                  ))}
              </div>
            )}
            {action && (
              <label className="df-note">
                {answer
                  ? zh
                    ? '回答（必填）'
                    : 'Answer (required)'
                  : zh
                    ? '补充说明或限制（可选）'
                    : 'Notes or constraints (optional)'}
                <textarea
                  rows={2}
                  maxLength={noteLimit}
                  required={answer}
                  value={draft[action] ?? ''}
                  onChange={(e) => update(id, { [action]: e.target.value })}
                />
              </label>
            )}
          </fieldset>
        );
      })}
      {inputs.some((i) => i.kind === 'approval') && (
        <p className={manual ? 'df-manual' : undefined} aria-live="polite">
          {zh
            ? (manual
                ? '本次接续将改为人工审批。若仍需执行，助手会发起新申请，等待你确认。'
                : '选择「重新申请审批」会让本次接续改为人工审批，等待你确认新请求。') +
              '提交不会授权或重放原操作，后续新任务沿用原设置。'
            : (manual
                ? 'This continuation will use manual approval. If needed, the assistant will ask again and wait for you. '
                : 'Requesting fresh approval switches this continuation to manual approval and waits for your decision. ') +
              'Submitting grants no permission and does not replay old actions. New tasks keep your original settings.'}
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      <div className="df-footer">
        {incomplete && (
          <button
            type="button"
            onClick={() => document.getElementById('deferred-followup-' + incomplete.id)?.focus()}
          >
            {zh ? '定位未填写项' : 'Go to missing decision'}
          </button>
        )}
        <button className="primary" type="submit" disabled={locked || !!incomplete}>
          {state === 'sent'
            ? zh
              ? '已提交'
              : 'Submitted'
            : state === 'sending'
              ? zh
                ? '提交中…'
                : 'Submitting…'
              : zh
                ? '提交决定并继续'
                : 'Submit and continue'}
        </button>
      </div>
    </form>
  );
}
