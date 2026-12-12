import { useEffect, useState } from 'react';
import { api } from '../api';
type Page = {
  sections: string[];
  blocks?: { id: string; text: string }[];
  rows?: { row: number; values: Record<string, unknown> }[];
  nextOffset: number | null;
};
export function OfficePreview({ id, zh }: { id: string; zh: boolean }) {
  const [section, setSection] = useState(0),
    [offset, setOffset] = useState(0),
    [history, setHistory] = useState<number[]>([]);
  const [page, setPage] = useState<Page | null>(null),
    [error, setError] = useState(''),
    [attempt, retry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setPage(null);
    setError('');
    api<Page>(
      '/attachments/' +
        encodeURIComponent(id) +
        '?view=office&section=' +
        section +
        '&offset=' +
        offset,
      undefined,
      undefined,
      {},
      controller.signal,
    )
      .then((value) => {
        if (!controller.signal.aborted) setPage(value);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, [id, section, offset, attempt]);
  if (error)
    return (
      <p role="alert">
        {error} <button onClick={() => retry((x) => x + 1)}>{zh ? '重试' : 'Retry'}</button>
      </p>
    );
  if (!page) return <p role="status">{zh ? '正在读取文档…' : 'Reading document…'}</p>;
  const columns = [...new Set(page.rows?.flatMap((row) => Object.keys(row.values)))].sort(
    (a, b) => a.length - b.length || a.localeCompare(b),
  );
  return (
    <section>
      <p>
        {zh
          ? '内容预览 · 原版式、图表和嵌入对象请查看原文件。'
          : 'Content preview · Open the original for layout, charts and embedded objects.'}
      </p>
      {page.sections.length > 0 && (
        <select
          aria-label={zh ? '文档分区' : 'Document section'}
          style={{ maxWidth: '100%' }}
          value={section}
          onChange={(e) => {
            setSection(Number(e.target.value));
            setOffset(0);
            setHistory([]);
          }}
        >
          {page.sections.map((s, i) => (
            <option key={s} value={i}>
              {s}
            </option>
          ))}
        </select>
      )}
      {page.blocks?.map((b) => (
        <p key={b.id}>{b.text}</p>
      ))}
      {page.rows && (
        <div style={{ overflow: 'auto' }}>
          <table>
            <thead>
              <tr>
                <th>#</th>
                {columns.map((c) => (
                  <th key={c}>{c}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {page.rows.map((r) => (
                <tr key={r.row}>
                  <th>{r.row}</th>
                  {columns.map((c) => (
                    <td key={c}>{String(r.values[c] ?? '')}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {!page.blocks?.length && !page.rows?.length && (
        <p>{zh ? '本分区没有可显示的文字或单元格。' : 'No text or cells in this section.'}</p>
      )}
      <button
        disabled={!history.length}
        onClick={() => {
          setOffset(history.at(-1)!);
          setHistory(history.slice(0, -1));
        }}
      >
        {zh ? '上一页' : 'Previous'}
      </button>
      <button
        disabled={page.nextOffset == null}
        onClick={() => {
          setHistory([...history, offset]);
          setOffset(page.nextOffset!);
        }}
      >
        {zh ? '下一页' : 'Next'}
      </button>
    </section>
  );
}
