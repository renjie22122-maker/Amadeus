import { useEffect, useState, type CSSProperties } from 'react';
import { Brain } from 'lucide-react';
import { ControlPopover } from './ControlPopover';
import { qwen4Name } from '../reasoning';
const order = ['auto', 'none', 'low', 'medium', 'high', 'max'];
const names: Record<string, [string, string]> = {
  auto: ['Auto', '自动'],
  none: ['Off', '关闭'],
  low: ['Light', '轻量'],
  medium: ['Standard', '标准'],
  high: ['Deep', '深入'],
  max: ['Maximum', '充分'],
};
const descriptions: Record<string, [string, string]> = {
  auto: ['Use the model’s default reasoning setting.', '使用当前模型的默认推理设置。'],
  none: ['Request no additional reasoning from this model.', '请求模型关闭额外推理。'],
  low: [
    'A lighter reasoning effort for straightforward tasks.',
    '较轻的推理强度，适合直接、简单的问题。',
  ],
  medium: ['A balanced reasoning effort for everyday work.', '均衡的推理强度，适合日常任务。'],
  high: [
    'More reasoning effort for complex analysis and decisions.',
    '更充分地推理，适合复杂分析与判断。',
  ],
  max: [
    'The highest reasoning level declared for this connection.',
    '使用当前连接声明支持的最高推理强度。',
  ],
};
export function ReasoningSlider({
  value,
  efforts,
  disabled,
  onChange,
  label,
  zh = false,
  qwen4 = false,
  effective,
  running,
}: {
  value: string;
  efforts: string[];
  disabled: boolean;
  onChange: (v: string) => void;
  label: string;
  zh?: boolean;
  qwen4?: boolean;
  effective?: string;
  running?: boolean;
}) {
  const choices = order.filter((x) => efforts.includes(x));
  if (!choices.length) choices.push('auto');
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const index = Math.max(0, choices.indexOf(draft)),
    selected = choices[index],
    lang = zh ? 1 : 0;
  const name = (level: string) =>
    qwen4 ? qwen4Name(level, zh) : (names[level] || names.auto)[lang];
  const showEffective = qwen4 && value === 'auto' && effective && effective !== 'auto';
  const choose = (v: string) => {
    setDraft(v);
    if (v !== value) onChange(v);
  };
  return (
    <ControlPopover
      label={
        (zh ? '思考' : 'Thinking') +
        ' · ' +
        name(value) +
        (showEffective ? ' · ' + name(effective) : '')
      }
      icon={<Brain size={16} />}
      disabled={disabled}
    >
      <header className="control-heading">
        <strong>{zh ? '推理强度' : 'Reasoning effort'}</strong>
        <span className="control-value">{name(selected)}</span>
      </header>
      <p className="control-description" aria-live="polite">
        {qwen4 && selected === 'auto'
          ? zh
            ? 'Amadeus 按任务选择关闭、轻度或充分。极高需要手动选择。'
            : 'Amadeus selects Off, Light or High for each task. Choose Extra high manually.'
          : descriptions[selected][lang]}
      </p>
      <div className="effort-track">
        <input
          type="range"
          aria-label={label}
          aria-valuetext={name(selected)}
          min={0}
          max={Math.max(0, choices.length - 1)}
          step={1}
          value={index}
          disabled={choices.length === 1}
          style={
            {
              '--range-fill': (choices.length > 1 ? (index / (choices.length - 1)) * 100 : 0) + '%',
            } as CSSProperties
          }
          onChange={(e) => setDraft(choices[Number(e.target.value)])}
          onPointerUp={(e) => choose(choices[Number(e.currentTarget.value)])}
          onKeyUp={(e) => {
            if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key))
              choose(choices[Number(e.currentTarget.value)]);
          }}
        />
        <div className="effort-stops">
          {choices.map((v, i) => (
            <button type="button" key={v} aria-pressed={selected === v} onClick={() => choose(v)}>
              <i className={i <= index ? 'filled' : ''} />
              <span>{name(v)}</span>
            </button>
          ))}
        </div>
      </div>
      <footer className="control-note">
        {qwen4 && effective && effective !== 'auto' && (
          <div>
            {zh ? '最近一次请求' : 'Last request'} · {name(effective)}
          </div>
        )}
        {qwen4 && running && (
          <div>
            {zh ? '修改从下一次主模型请求生效。' : 'Changes apply to the next main request.'}
          </div>
        )}
        {choices.length === 1
          ? zh
            ? '此连接目前只声明了一个可用档位。'
            : 'This connection declares only one available level.'
          : zh
            ? '强度更高可能增加等待时间和用量，不保证每个任务都更好。只显示此模型已配置的档位。'
            : 'Higher effort may take more time and tokens; it is not always better. Only configured model levels are shown.'}
      </footer>
    </ControlPopover>
  );
}
