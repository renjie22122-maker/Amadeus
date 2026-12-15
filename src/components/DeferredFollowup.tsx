import { ChevronRight, ListChecks } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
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

export function focusDeferredFollowup(inputId?: string) {
  const panel = document.getElementById('deferred-followup');
  const target = inputId ? document.getElementById('deferred-followup-' + inputId) : panel;
  if (!(
    panel instanceof HTMLDetailsElement &&
    target instanceof HTMLDetailsElement &&
    panel.contains(target)
  ))
    return;
  panel.open = true;
  target.open = true;
  const heading = target.querySelector('summary');
  heading?.focus({ preventScroll: true });
  heading?.scrollIntoView({ block: 'center' });
}

function Scope({
  input,
  zh,
  review,
}: {
  input: PendingInput;
  zh: boolean;
  review: ReturnType<typeof approvalPresentation>;
}) {
  const p = input.payload;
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
          <details className="df-command">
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
      <p>{review.detail}</p>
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
  const panel = useRef<HTMLDetailsElement>(null);
  const reviews = useMemo(
    () =>
      inputs.map((input) =>
        input.kind === 'approval' ? approvalPresentation(input.payload, zh) : undefined,
      ),
    [inputs, zh],
  );
  const highRisk = reviews.filter((review) => review?.level === 'high').length;
  useEffect(() => {
    if (error && panel.current) {
      panel.current.open = true;
      panel.current.querySelector<HTMLElement>('[role=alert]')?.focus();
    }
  }, [error]);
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
  const manual = decisions.filter((d) => d.action === 'review').length;
  const ready = new Set(decisions.map((d) => d.inputId));
  const incomplete = inputs.find((i) => !ready.has(i.id));
  const pending = inputs.length - ready.size;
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
    <details
      className="deferred-followup"
      id="deferred-followup"
      ref={panel}
      open={state !== 'sent'}
    >
      <summary className="df-heading">
        <ChevronRight size={17} aria-hidden />
        <ListChecks size={20} aria-hidden />
        <strong id="df-heading">{zh ? '暂缓事项' : 'Deferred items'}</strong>
        <span role="status">
          {state === 'sent'
            ? zh
              ? `已提交 ${ready.size} 项`
              : `${ready.size} submitted`
            : zh
              ? `已填 ${ready.size} · 待填 ${pending}`
              : `${ready.size} ready · ${pending} left`}
        </span>
        {highRisk > 0 && (
          <small className="risk-high">{zh ? `高风险 ${highRisk}` : `${highRisk} high risk`}</small>
        )}
      </summary>
      <form
        aria-labelledby="df-heading"
        aria-busy={state === 'sending'}
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <p>
          {zh
            ? '请逐项选择后一起提交。跳过不再需要的事项，助手会继续其余工作。'
            : 'Choose for each item, then submit together. Skip unnecessary items to continue the remaining work.'}
        </p>
        {inputs.map((input, index) => {
          const { id, kind, payload } = input;
          const review = reviews[index];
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
            <details
              key={id}
              className="df-item"
              id={'deferred-followup-' + id}
              open={state !== 'sent'}
            >
              <summary>
                <ChevronRight size={16} aria-hidden />
                <span className="df-title" id={'df-title-' + id}>
                  {index + 1}. {title}
                </span>
                <small>
                  {review && <span className={'risk-' + review.level}>{review.label}</span>}
                  <span className={ready.has(id) ? 'df-ready' : undefined}>
                    {ready.has(id)
                      ? choices.find(([value]) => value === action)?.[1]
                      : zh
                        ? '待填写'
                        : 'Pending'}
                  </span>
                </small>
              </summary>
              <fieldset aria-labelledby={'df-title-' + id} disabled={locked}>
                {review && <Scope input={input} zh={zh} review={review} />}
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
            </details>
          );
        })}
        {inputs.some((i) => i.kind === 'approval') && (
          <p className={manual ? 'df-manual' : undefined} aria-live="polite">
            {zh
              ? (manual ? `选中复核 ${manual} 项。` : '') +
                '仅选择「重新申请审批」的操作，若仍需执行，才会重新申请并等待你确认。其他操作沿用会话设置。提交不会授权或重放原操作。'
              : (manual ? `Selected for review: ${manual}. ` : '') +
                'Only items marked “Request fresh approval” will wait for your confirmation if still needed. Other actions use your conversation settings. Submitting does not authorize or replay old actions.'}
          </p>
        )}
        {error && (
          <p role="alert" tabIndex={-1}>
            {error}
          </p>
        )}
        <div className="df-footer">
          {incomplete && (
            <button type="button" onClick={() => focusDeferredFollowup(incomplete.id)}>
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
    </details>
  );
}
