import { declaredOutputLimit, inferredOutputLimit } from '../../shared/model-metadata';
import { outputCeiling } from '../../shared/output-budget';
import type { OutputStrategy, Profile, Run } from '../../shared/types';

const strategies: Record<OutputStrategy, [string, string]> = {
  adaptive: ['自适应', 'Adaptive'],
  maximum: ['最大', 'Maximum'],
  custom: ['自定义', 'Custom'],
};

export function invalidOutputField(profile: Pick<Profile, 'outputLimit' | 'maxOutputTokens'>) {
  if (profile.outputLimit !== undefined && !declaredOutputLimit(profile.outputLimit))
    return 'outputLimit';
  const tokens = profile.maxOutputTokens;
  if (!Number.isInteger(tokens) || tokens < 256 || tokens > 1_000_000) return 'maxOutputTokens';
}

export function OutputBudget({
  budget,
  zh,
}: {
  budget: NonNullable<Run['outputBudget']>;
  zh: boolean;
}) {
  return (
    <>
      <dt>{zh ? '输出策略' : 'Output strategy'}</dt>
      <dd>{strategies[budget.strategy][zh ? 0 : 1]}</dd>
      <dt>{zh ? '最近请求的输出预算' : 'Last request budget'}</dt>
      <dd>{budget.tokens.toLocaleString()} tokens</dd>
      <dt>{zh ? '配置上限' : 'Configured limit'}</dt>
      <dd>{budget.ceiling.toLocaleString()} tokens</dd>
    </>
  );
}

export function OutputSettings({
  profile,
  detected,
  zh,
  onChange,
}: {
  profile: Profile;
  detected?: number;
  zh: boolean;
  onChange: (patch: Partial<Profile>) => void;
}) {
  const strategy = profile.outputStrategy ?? 'adaptive';
  const invalid = invalidOutputField(profile);
  const inferred = inferredOutputLimit(profile);
  const limit = profile.outputLimit ?? inferred;
  const ceiling = outputCeiling(profile).toLocaleString();
  const custom = strategy === 'custom';
  const hints: Record<OutputStrategy, string> = zh
    ? {
        adaptive: '根据任务、推理强度、生成速度和剩余上下文调整预算。输出被截断时会尝试提高预算。',
        maximum:
          '每次请求都使用当前可用的最大输出预算。模型可以提前结束，长回复可能增加等待时间和费用。',
        custom: '每次请求最多使用你指定的额度，仍受模型上限约束。',
      }
    : {
        adaptive:
          'Adjusts to the task, reasoning effort, speed and remaining context. Truncated replies can raise the next budget.',
        maximum:
          'Requests the largest available output budget each time. The model can finish early. Longer replies may take more time and cost more.',
        custom: 'Caps each request at your chosen allowance, subject to the model limit.',
      };
  return (
    <div className="wide output-settings">
      <div className="output-fields">
        <label>
          {zh ? '输出策略' : 'Output strategy'}
          <select
            value={strategy}
            onChange={(event) =>
              onChange({
                outputStrategy: event.target.value as OutputStrategy,
                outputLimit: profile.outputLimit ?? detected,
              })
            }
          >
            {Object.entries(strategies).map(([id, label]) => (
              <option key={id} value={id}>
                {label[zh ? 0 : 1]}
              </option>
            ))}
          </select>
        </label>
        <label>
          {zh ? '模型单次输出上限（tokens）' : 'Model output limit (tokens)'}
          <input
            type="number"
            min={1}
            max={10_000_000}
            aria-invalid={invalid === 'outputLimit'}
            value={profile.outputLimit ?? ''}
            placeholder={
              inferred
                ? (zh ? '应用默认 ' : 'App default ') + inferred.toLocaleString()
                : zh
                  ? '未知，可手动填写'
                  : 'Unknown, enter if known'
            }
            onChange={(event) =>
              onChange({
                outputLimit: event.target.value === '' ? undefined : Number(event.target.value),
              })
            }
          />
        </label>
        {(custom || !limit || invalid === 'maxOutputTokens') && (
          <label>
            {custom
              ? zh
                ? '自定义额度（tokens）'
                : 'Custom allowance (tokens)'
              : zh
                ? '上限未知时使用（tokens）'
                : 'Fallback limit (tokens)'}
            <input
              type="number"
              min={256}
              max={1_000_000}
              aria-invalid={invalid === 'maxOutputTokens'}
              value={profile.maxOutputTokens}
              onChange={(event) => onChange({ maxOutputTokens: Number(event.target.value) })}
            />
          </label>
        )}
      </div>
      {invalid ? (
        <small role="alert">
          {invalid === 'outputLimit'
            ? zh
              ? '模型单次输出上限可留空，或填写 1 到 10,000,000 之间的整数。'
              : 'Leave the model limit empty or enter a whole number from 1 to 10,000,000.'
            : zh
              ? '输出额度须为 256 到 1,000,000 之间的整数。'
              : 'Enter a whole number from 256 to 1,000,000 for the allowance.'}
        </small>
      ) : (
        <small className="muted">
          {hints[strategy]}{' '}
          {zh
            ? `配置上限为 ${ceiling} tokens，包含推理消耗。实际预算受剩余上下文限制。`
            : `The configured limit of ${ceiling} tokens includes reasoning. Remaining context can reduce the budget.`}
        </small>
      )}
      {detected && detected !== profile.outputLimit && (
        <button type="button" onClick={() => onChange({ outputLimit: detected })}>
          {(zh ? '采用接口声明的上限 ' : 'Use reported limit of ') + detected.toLocaleString()}{' '}
          tokens
        </button>
      )}
    </div>
  );
}
