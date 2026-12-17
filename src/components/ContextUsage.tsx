import type { ContextReading } from '../../shared/context-meter';
import { describeContext } from './context-reading';

export function ContextUsage({ data, zh }: { data: any; zh: boolean }) {
  const meter: ContextReading = data.meter ?? {
    phase: 'pending',
    budget: null,
    compactionCount: 0,
  };
  const { status, percent, detail } = describeContext(meter, zh);
  const { softLimit, capacity, phase, beforeTokens, budget } = meter;
  const threshold = meter.compressionThresholdTokens ?? data.budget?.threshold;
  const checked = data.lastCompactionCheck;
  const showBudget = !!softLimit && softLimit < threshold;
  const source =
    budget?.method === 'measured'
      ? zh
        ? '实测输入'
        : 'Measured input'
      : budget?.method === 'calibrated'
        ? zh
          ? '校准估算'
          : 'Calibrated estimate'
        : zh
          ? '本地估算'
          : 'Local estimate';
  return (
    <section className="context-usage">
      <strong>
        {zh ? '上下文用量' : 'Context usage'} · {status}
      </strong>
      <small>{data.model}</small>
      {data.selectionChanged && (
        <p>
          {zh
            ? '这里显示所选轮次的模型记录。当前对话已切换模型。'
            : 'This run used a different model than the one now selected.'}
        </p>
      )}
      {budget && capacity ? (
        <>
          <b>
            {source} · {budget.tokens.toLocaleString()} tokens
          </b>
          {phase === 'compacting' && (
            <p>
              {zh
                ? '正在压缩历史。上方显示压缩前的输入量，完成后会更新。'
                : 'Compacting history. The input shown here is the size before compaction.'}
            </p>
          )}
          {phase === 'unresolved' && (
            <p>
              {zh
                ? '本轮没有收到压缩后的输入量记录。'
                : 'No post-compaction input size was recorded for this run.'}
            </p>
          )}
          {beforeTokens != null && checked && (
            <p>
              {zh ? '最近压缩' : 'Last compaction'} · {beforeTokens.toLocaleString()} →{' '}
              {checked.tokens.toLocaleString()} tokens
            </p>
          )}
          {percent != null && (
            <div
              className="context-usage-track"
              role="meter"
              aria-label={zh ? '上下文 token 占用' : 'Context token usage'}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={percent}
              aria-valuetext={detail}
            >
              <span style={{ width: percent + '%' }} />
              {showBudget && (
                <i className="budget-marker" style={{ left: (softLimit / capacity) * 100 + '%' }} />
              )}
              {threshold > 0 && (
                <i style={{ left: Math.min(100, (threshold / capacity) * 100) + '%' }} />
              )}
            </div>
          )}
          <dl className="context-limits">
            {showBudget && (
              <>
                <dt>{zh ? '日常预算' : 'Working budget'}</dt>
                <dd>{softLimit.toLocaleString()}</dd>
              </>
            )}
            {threshold > 0 && (
              <>
                <dt>{zh ? '压缩阈值' : 'Compaction threshold'}</dt>
                <dd>{threshold.toLocaleString()}</dd>
              </>
            )}
            <dt>{zh ? '模型窗口' : 'Model window'}</dt>
            <dd>{capacity.toLocaleString()}</dd>
          </dl>
          {showBudget && (
            <small>
              {checked?.warm
                ? zh
                  ? '近期在同一模型上处理过这段历史，本轮保留它以尝试复用缓存。实际命中量见下方缓存记录。'
                  : 'This model recently processed the same history. It was retained for potential cache reuse. Check reported hits below.'
                : zh
                  ? '日常预算用于精简历史，任务需要时可以超过。达到压缩阈值后会在请求前尝试压缩。'
                  : 'The working budget guides history retention. Required context may exceed it. The higher threshold triggers compaction before a request.'}
            </small>
          )}
        </>
      ) : (
        <p>{detail}</p>
      )}
      {data.budget && phase === 'ready' && (
        <details>
          <summary>{zh ? '上下文检查记录' : 'Context checks'}</summary>
          {checked && (
            <p>
              {zh ? '最近检查' : 'Last checked'} ·{' '}
              {new Date(checked.checkedAt).toLocaleTimeString()} · {checked.tokens.toLocaleString()}{' '}
              tokens
            </p>
          )}
          {budget?.method !== 'measured' && data.measuredInput != null && (
            <p>
              {zh ? '上次实测输入' : 'Last measured input'} · {data.measuredInput.toLocaleString()}{' '}
              tokens
            </p>
          )}
          <p>
            {zh ? '当前快照估算' : 'Saved snapshot estimate'} ·{' '}
            {data.budget.tokens.toLocaleString()} tokens
          </p>
          <p>
            {zh ? '输出与安全余量' : 'Output and safety reserve'} ·{' '}
            {(data.budget.reserve + data.budget.margin).toLocaleString()} tokens
          </p>
          <small>
            {zh
              ? '快照包含消息、图片和工具定义，可能比最近实测输入多出已生成的回复。'
              : 'The snapshot includes messages, images and tool definitions. It may also include replies generated since the last input measurement.'}
          </small>
        </details>
      )}

      {(data.cache || data.cognitive) && (
        <details>
          <summary>{zh ? '缓存与运行观察' : 'Cache and runtime observations'}</summary>
          {data.cache && (
            <>
              <p>
                {zh ? '最近请求缓存输入' : 'Cached input in latest request'}:{' '}
                {data.cache.cachedTokens?.toLocaleString() ?? '—'} /{' '}
                {data.cache.inputTokens?.toLocaleString() ?? '—'} tokens
                {data.cache.cacheRatio != null
                  ? ' · ' + (data.cache.cacheRatio * 100).toFixed(1) + '%'
                  : ''}
              </p>
              <p>
                {zh ? '与上次请求比较' : 'Compared with previous request'}:{' '}
                {!data.cache.baseline
                  ? zh
                    ? '尚无基线'
                    : 'No baseline yet'
                  : [
                      data.cache.routeChanged
                        ? zh
                          ? '模型路由变化'
                          : 'Model route changed'
                        : null,
                      data.cache.systemChanged
                        ? zh
                          ? '固定提示词变化'
                          : 'System prefix changed'
                        : null,
                      data.cache.toolsChanged
                        ? zh
                          ? '工具定义变化'
                          : 'Tool schemas changed'
                        : null,
                    ]
                      .filter(Boolean)
                      .join(' / ') ||
                    (zh
                      ? '模型、固定提示词及工具定义未变'
                      : 'Model, system prefix and tool schemas unchanged')}
              </p>
              <small>
                {zh
                  ? '这里只记录变化和 API 用量，不保证缓存命中，也不能据此确定未命中的原因。'
                  : 'These are changes and API usage, not a cache guarantee or proof of why a request missed the cache.'}
              </small>
              <ul>
                {Object.entries(data.cache.characters || {}).map(([key, value]) => (
                  <li key={key}>
                    {
                      (
                        {
                          instructions: zh ? '固定指令' : 'Instructions',
                          runtime: zh ? '运行信息' : 'Runtime context',
                          toolResults: zh ? '工具结果' : 'Tool results',
                          conversation: zh ? '对话' : 'Conversation',
                          toolSchemas: zh ? '工具定义' : 'Tool schemas',
                        } as Record<string, string>
                      )[key]
                    }
                    : {Number(value).toLocaleString()} {zh ? '字符' : 'characters'}
                  </li>
                ))}
              </ul>
            </>
          )}
          {data.cognitive && (
            <p>
              {zh ? '运行观察' : 'Runtime observations'}: {zh ? '受阻任务' : 'Blocked tasks'}{' '}
              {data.cognitive.signals.blockedTasks} · {zh ? '待验证' : 'Pending verification'}{' '}
              {data.cognitive.signals.pendingVerification} ·{' '}
              {zh ? '本批工具错误' : 'Tool errors in latest batch'}{' '}
              {data.cognitive.signals.toolErrors}
              <br />
              <small>
                {zh
                  ? '这是记录状态，不是模型信心或正确性评分。'
                  : 'These are recorded states, not confidence or correctness scores.'}
              </small>
            </p>
          )}
        </details>
      )}
    </section>
  );
}
