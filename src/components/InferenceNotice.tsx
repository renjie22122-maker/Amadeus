import { useSyncExternalStore } from 'react';
import type { InferenceFrame } from '../../shared/inference-progress';
import type { InferenceFeed } from '../inference-feed';

const labels = {
  queued: ['正在排队，等待模型空闲', 'Queued for a model slot'],
  waiting: ['等待模型响应', 'Waiting for model'],
  loading: ['正在加载模型', 'Loading model'],
  prefill: ['正在读取上下文', 'Reading context'],
  thinking: ['正在思考', 'Thinking'],
  generating: ['正在生成', 'Generating'],
  tools: ['正在准备工具调用', 'Preparing tool call'],
};

export function InferenceStatus({ data, zh }: { data: InferenceFrame; zh: boolean }) {
  if (data.phase === 'done') return null;
  const { phase, total, cached, processed, promptMs, predictedMs, predictedTokens } = data;
  const label = labels[phase][zh ? 0 : 1];
  const number = (n: number) => n.toLocaleString(zh ? 'zh-CN' : 'en-US');
  const detail: string[] = [];
  let percent: number | undefined;
  if (
    phase === 'prefill' &&
    typeof total === 'number' &&
    typeof cached === 'number' &&
    typeof processed === 'number' &&
    total > cached &&
    processed >= cached &&
    processed <= total
  ) {
    const read = processed - cached,
      required = total - cached;
    percent = Math.floor((100 * read) / required);
    detail.push(`${number(read)} / ${number(required)} tokens`);
    if (cached) detail.push((zh ? '已复用 ' : 'Reused ') + number(cached));
    if (promptMs && promptMs >= 1000 && read > 0) {
      const rate = (1000 * read) / promptMs;
      detail.push(rate.toFixed(1) + ' tokens/s');
      if (read < required) {
        const secs = Math.ceil((required - read) / rate);
        detail.push(
          (zh ? '预计还需读取 ' : 'Reading ETA ') +
            Math.floor(secs / 60) +
            ':' +
            String(secs % 60).padStart(2, '0'),
        );
      }
    }
  } else if (
    typeof predictedTokens === 'number' &&
    predictedTokens > 1 &&
    predictedMs &&
    predictedMs >= 500
  ) {
    detail.push(
      number(predictedTokens) + ' tokens',
      ((1000 * (predictedTokens - 1)) / predictedMs).toFixed(1) + ' tokens/s',
    );
  } else if (typeof data.charactersPerSecond === 'number' && data.charactersPerSecond > 0) {
    detail.push(data.charactersPerSecond.toFixed(1) + (zh ? ' 字符/秒' : ' chars/s'));
  }
  return (
    <div className="inference-notice">
      <span role="status">
        {data.compaction && (zh ? '压缩上下文 · ' : 'Compacting context · ')}
        {label}
      </span>
      {percent !== undefined && (
        <>
          <progress aria-label={label} max={100} value={percent} />
          <span>{percent}%</span>
        </>
      )}
      {detail.map((text) => (
        <span key={text}>{text}</span>
      ))}
    </div>
  );
}

export function InferenceNotice({
  feed,
  conversationId,
  runId,
  zh,
}: {
  feed: InferenceFeed;
  conversationId: string;
  runId: string;
  zh: boolean;
}) {
  const data = useSyncExternalStore(
    feed.subscribe,
    () => feed.get(runId),
    () => undefined,
  );
  return data && data.conversationId === conversationId ? (
    <InferenceStatus data={data} zh={zh} />
  ) : null;
}
