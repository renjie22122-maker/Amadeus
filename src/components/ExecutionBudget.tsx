import type { Settings } from '../../shared/types';
const controls = [
  ['maxRequests', '模型请求次数', 'Model requests'],
  ['maxTokens', '累计 Token', 'Total tokens'],
  ['maxUsd', '预估费用（美元）', 'Estimated cost (USD)'],
  ['maxSeconds', '总时长（秒）', 'Elapsed time (s)'],
] as const;
export function ExecutionBudget({
  value,
  onChange,
  zh,
}: {
  value: Settings;
  onChange: (value: Settings) => void;
  zh: boolean;
}) {
  return (
    <fieldset className="execution-budget">
      <legend>{zh ? '任务树预算' : 'Task tree budget'}</legend>
      <p className="muted">
        {zh
          ? '主任务和子任务共享额度。0 表示不限。费用和 Token 以模型返回的用量为准，单次请求可能超出剩余额度。'
          : 'Parent and child runs share these limits. Zero means unlimited. Reported usage may exceed the remaining allowance by the cost of in-flight calls.'}
      </p>
      <div className="budget-fields">
        {controls.map(([field, cn, en]) => (
          <label key={field}>
            {zh ? cn : en}
            <input
              type="number"
              min={0}
              max={field === 'maxSeconds' ? 2147483 : undefined}
              step={field === 'maxUsd' ? 'any' : 1}
              value={value.taskBudget?.[field] ?? 0}
              onChange={(e) =>
                onChange({
                  ...value,
                  taskBudget: { ...value.taskBudget, [field]: Number(e.target.value) },
                })
              }
            />
          </label>
        ))}
        <label>
          {zh
            ? '每个模型端点的并发上限（跨会话）'
            : 'Concurrent requests per endpoint across conversations'}
          <input
            type="number"
            min={0}
            max={1000}
            value={value.maxEndpointRequests ?? 0}
            onChange={(e) => onChange({ ...value, maxEndpointRequests: Number(e.target.value) })}
          />
        </label>
      </div>
    </fieldset>
  );
}
