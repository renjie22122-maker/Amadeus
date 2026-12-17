import type { ContextReading } from '../../shared/context-meter';

const compact = (n: number) =>
  n >= 1_000_000
    ? Number((n / 1_000_000).toFixed(2)) + 'M'
    : n >= 1000
      ? Number((n / 1000).toFixed(1)) + 'k'
      : String(n);

export function describeContext(reading: ContextReading | undefined, zh: boolean) {
  const { phase, budget, capacity } = reading ?? {};
  const pending = zh ? '待估算' : 'Pending';
  if (!budget || !capacity) {
    const changed = phase === 'changed';
    return {
      status: changed ? pending : '—',
      amount: capacity ? (zh ? '窗口 ' : 'Window ') + compact(capacity) : '',
      detail: changed
        ? zh
          ? '模型已切换，将在下次请求前重新估算。'
          : 'Model changed. The next request will get a new estimate.'
        : zh
          ? '尚无上下文检查记录。'
          : 'No context check yet.',
      percent: null,
    };
  }
  const { tokens, method } = budget;
  const approx = method === 'measured' ? '' : '≈';
  const origin =
    method === 'measured'
      ? zh
        ? '模型实测输入'
        : 'Measured input'
      : method === 'calibrated'
        ? zh
          ? '校准估算'
          : 'Calibrated estimate'
        : zh
          ? '本地估算'
          : 'Local estimate';
  const before = phase === 'compacting' || phase === 'unresolved';
  const overflow = tokens > capacity;
  const ratio = (tokens / capacity) * 100;
  const percent = before || overflow ? null : ratio;
  const status =
    phase === 'compacting'
      ? zh
        ? '压缩中'
        : 'Compacting'
      : phase === 'unresolved'
        ? zh
          ? '待压缩'
          : 'Needs compaction'
        : overflow
          ? zh
            ? '超出窗口'
            : 'Over window'
          : approx + Math.round(ratio) + '%';
  const detail = [
    before ? (zh ? '压缩前' : 'Before compaction') : null,
    origin + ' ' + tokens.toLocaleString() + ' tokens',
    (zh ? '模型窗口 ' : 'Window ') + capacity.toLocaleString(),
    reading?.softLimit
      ? (zh ? '日常预算 ' : 'Working budget ') + reading.softLimit.toLocaleString()
      : null,
    reading?.compressionThresholdTokens
      ? (zh ? '压缩阈值 ' : 'Compaction threshold ') +
        reading.compressionThresholdTokens.toLocaleString()
      : null,
  ]
    .filter(Boolean)
    .join(' · ');
  return {
    status,
    amount: before
      ? (zh ? '压缩前 ' : 'Before ') + approx + compact(tokens)
      : approx + compact(tokens) + ' / ' + compact(capacity),
    detail,
    percent,
  };
}
