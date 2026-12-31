import type { ConversationDetail, RunView } from '../types';
import { complete, ended, nextTask, verification } from '../task-board-view';

export function DeliverySummary({
  run,
  detail,
  zh,
  feedback,
  locate,
}: {
  run: RunView;
  detail: ConversationDetail;
  zh: boolean;
  feedback: (text: string) => void;
  locate: (id: string) => void;
}) {
  if (!ended(run) || run.conversationId !== detail.conversation.id) return null;
  const events = detail.events.filter(
    (e) => e.runId === run.id && e.conversationId === run.conversationId,
  );
  const tasks =
    [detail.taskBoard, ...(detail.previousTaskBoards || [])].find((board) => board?.id === run.id)
      ?.tasks || [];
  const changes = [
    ...new Set(
      events
        .filter((e) => e.type === 'file.changed' && typeof e.data.path === 'string')
        .map((e) => String(e.data.path)),
    ),
  ];
  const outputs = new Set(
    events
      .filter((e) => ['media.attached', 'file.attached'].includes(e.type))
      .map((e) => e.data.attachment?.id),
  );
  const files = detail.attachments.filter(
    (a) => a.conversationId === run.conversationId && outputs.has(a.id),
  );
  const decisions = detail.inputs.filter(
    (i) => i.runId === run.id && ['pending', 'deferred'].includes(i.status),
  );
  const unknown = detail.unknownEffects.filter((e) => e.run_id === run.id);
  const stop = events.findLast((e) => e.type === 'run.termination')?.data;
  const code = run.termination?.code;
  const links: { inputId: string; taskIds: string[] }[] = Array.isArray(stop?.decisionLinks)
    ? stop.decisionLinks
    : [];
  const candidates = tasks.filter(
    (task) =>
      !complete(task) &&
      Array.isArray(stop?.independentCandidates) &&
      stop.independentCandidates.includes(task.id),
  );
  if (
    !code &&
    !tasks.length &&
    !changes.length &&
    !files.length &&
    !unknown.length &&
    !decisions.length
  )
    return null;
  const t = (cn: string, en: string) => (zh ? cn : en);
  const goal = events.find((e) => e.type === 'user.message' && !e.data.steering)?.data.text;
  const next = nextTask(tasks);
  const remaining = tasks.filter((task) => !complete(task)).length;
  const instruction =
    unknown.length || code === 'OUTCOME_UNKNOWN'
      ? t('先核对现有结果，避免重复操作。', 'Verify existing results before retrying.')
      : decisions.length || code === 'DECISIONS_DEFERRED'
        ? t('查看暂缓事项并补充决定。', 'Review the outstanding decisions.')
        : next
          ? next.title
          : remaining || code === 'PLAN_INCOMPLETE'
            ? t(
                '检查任务板的依赖与验收条件。',
                'Check blocked dependencies and acceptance criteria.',
              )
            : code
              ? t('先检查终止原因与本轮回执。', 'Inspect the stop reason and run receipt.')
              : t(
                  '核对交付内容，按需提出修改。',
                  'Review the outputs and request changes as needed.',
                );
  function request(name: string) {
    return (
      <button
        type="button"
        onClick={() =>
          feedback(
            t('请修改「' + name + '」，具体要求是', 'Please revise “' + name + '” as follows '),
          )
        }
      >
        {t('提出修改', 'Request changes')}
      </button>
    );
  }
  return (
    <details className="delivery-summary">
      <summary>
        {t('本轮交付摘要', 'Delivery summary')}{' '}
        {remaining > 0 && ' · ' + remaining + t(' 项待完成', ' open')} {code && ' · ' + code}
      </summary>
      <div>
        <small>
          {t(
            '仅汇总已加载的本轮记录。执行结束不代表验收通过。',
            'Based on loaded events for this turn. Execution alone does not establish acceptance.',
          )}
        </small>
        <h4>{t('目标', 'Goal')}</h4>
        {typeof goal === 'string' && goal ? (
          <p>{goal.length > 380 ? goal.slice(0, 380) + '…' : goal}</p>
        ) : (
          <button type="button" onClick={() => locate('run-' + run.id)}>
            {t('查看本轮开头', 'Show turn start')}
          </button>
        )}
        <h4>
          {t('文件变化与产物', 'Changes and outputs')} · {changes.length} / {files.length}
        </h4>
        <ul>
          {changes.map((path) => (
            <li key={path}>
              <code>{path}</code> {request(path)}
            </li>
          ))}
          {files.map((file) => (
            <li key={file.id}>
              <a href={'/api/attachments/' + encodeURIComponent(file.id)} download={file.name}>
                {file.name}
              </a>{' '}
              {request(file.name + ' · ' + file.id)}
            </li>
          ))}
        </ul>
        <h4>{t('核验与证据', 'Verification and evidence')}</h4>
        {tasks.length ? (
          <ul>
            {tasks.map((task) => {
              const ids = [
                ...new Set(
                  [
                    ...task.evidence,
                    ...(task.autoReview?.evidence ?? []),
                    task.verification?.eventId,
                  ].filter(Boolean),
                ),
              ];
              return (
                <li key={task.id}>
                  {task.title} · {verification(task, zh) || task.status}{' '}
                  {ids.length > 0 && (
                    <small>
                      {t('事件', 'Events')} {ids.join(', ')}
                    </small>
                  )}
                </li>
              );
            })}
          </ul>
        ) : (
          t('暂无任务板核验记录。', 'No task-board verification recorded.')
        )}
        <h4>
          {t('待决定', 'Decisions')} · {decisions.length} ·{' '}
          {t('待确认结果', 'Unconfirmed outcomes')} · {unknown.length}
        </h4>
        {decisions.map((i) => {
          const linked = links.find((item) => item.inputId === i.id)?.taskIds;
          return (
            <div key={i.id}>
              <button type="button" onClick={() => locate('input-' + i.id)}>
                {i.status === 'deferred' ? t('已暂缓', 'Deferred') : t('待处理', 'Pending')} ·{' '}
                {i.id.slice(0, 8)}
              </button>
              {linked?.length ? (
                <small>
                  {t('可能关联', 'Possibly related')} · {linked.join(', ')}
                </small>
              ) : null}
            </div>
          );
        })}
        <h4>{t('下一步', 'Next step')}</h4>
        <p>{instruction}</p>
        {candidates.length > 0 && (
          <small>
            {t(
              '可独立推进的候选项，仍需核对权限与依赖',
              'Possible independent work, pending permission and dependency checks',
            )}{' '}
            · {candidates.map((item) => item.title).join(' / ')}
          </small>
        )}
      </div>
    </details>
  );
}
