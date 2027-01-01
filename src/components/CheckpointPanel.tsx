import { useState, type ReactNode } from 'react';
import { api } from '../api';
import '../styles/file-checkpoints.css';

type Item = {
  path: string;
  eventId: number;
  state: 'conflict' | 'unchanged' | 'edit' | 'remove' | 'recreate';
  restored: boolean;
  swarm: boolean;
};
type Hunk = { id: number; line: number; insert: string; remove: string };
type Preview = {
  token: string;
  changes: { path: string; before: string | null; after: string | null }[];
};
type Picked = Record<number, number[] | true>;
export function CheckpointPanel({
  zh,
  runId,
  conversationId,
  renderDiff,
}: {
  zh: boolean;
  runId: string;
  conversationId: string;
  renderDiff: (change: Preview['changes'][number]) => ReactNode;
}) {
  const [files, setFiles] = useState<Item[] | null>(null);
  const [hunks, setHunks] = useState<Record<number, Hunk[]>>({});
  const [picked, setPicked] = useState<Picked>({});
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const t = (cn: string, en: string) => (zh ? cn : en);
  const post = (payload: unknown) =>
    api(
      '/conversations/' +
        encodeURIComponent(conversationId) +
        '/runs/' +
        encodeURIComponent(runId) +
        '/file-checkpoint',
      payload,
    );
  const perform = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setNotice('');
    setError('');
    try {
      await action();
    } catch (e) {
      setPreview(null);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const reset = () => {
    setFiles(null);
    setPicked({});
    setHunks({});
    setPreview(null);
  };
  const inspect = () =>
    perform(async () => {
      reset();
      setFiles((await post({ action: 'list' })).files);
    });
  const select = (eventId: number, mode: true | number[]) => {
    const result = { ...picked };
    if (mode === true || mode.length) result[eventId] = mode;
    else delete result[eventId];
    setPicked(result);
    setPreview(null);
    setError('');
  };
  const states = {
    conflict: t('工作区或版本不连续', 'Workspace or history mismatch'),
    unchanged: t('已无差异', 'No net change'),
    edit: t('还原修改', 'Restore edits'),
    remove: t('移除本轮新建文件', 'Remove file created this turn'),
    recreate: t('恢复已删除文件', 'Recreate removed file'),
  };
  const selected = Object.entries(picked).map(([id, parts]) => ({
    eventId: Number(id),
    hunks: parts === true ? undefined : parts,
  }));
  return (
    <section className="file-checkpoint" aria-busy={busy}>
      <div className="checkpoint-controls">
        <button disabled={busy} onClick={inspect}>
          {files ? t('重新核对', 'Refresh') : t('本轮检查点 · 选择撤销', 'Turn checkpoint · Undo…')}
        </button>
        {files && (
          <button
            disabled={busy}
            onClick={() => {
              reset();
              setError('');
            }}
          >
            {t('收起', 'Close')}
          </button>
        )}
        {busy && <span role="status">{t('处理中…', 'Working…')}</span>}
      </div>
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert">{error}</p>}
      {files && !preview && (
        <>
          <p>
            {t(
              '仅撤销本轮已核实的文件写入和合并。命令、聊天、外部操作和任务状态保持原样。请先保存编辑并暂停其他程序写入。',
              'Only verified writes and merges in this turn. Commands, messages, external actions and task status are unchanged. Save edits and pause other writers first.',
            )}
          </p>
          {!files.length && <p>{t('没有可用检查点。', 'No eligible checkpoint.')}</p>}
          {files.map((f) => {
            const id = f.eventId;
            const current = picked[id];
            const partial = Array.isArray(current) ? current : [];
            return (
              <div className="checkpoint-entry" key={id}>
                <label>
                  <input
                    type="checkbox"
                    disabled={busy || ['conflict', 'unchanged'].includes(f.state)}
                    checked={current === true}
                    aria-checked={partial.length ? 'mixed' : current === true}
                    onChange={() => select(id, current === true ? [] : true)}
                  />
                  <span>
                    <bdi>{f.path}</bdi> · {states[f.state]}
                    {f.swarm ? ' · Swarm' : ''}
                    {f.restored && f.state !== 'unchanged'
                      ? t(' · 曾部分撤销', ' · Partial undo')
                      : ''}
                  </span>
                </label>
                {f.state === 'edit' && !hunks[id] && (
                  <button
                    disabled={busy}
                    onClick={() =>
                      perform(async () => {
                        const data = await post({ action: 'hunks', eventId: id });
                        setHunks({ ...hunks, [id]: data.hunks });
                      })
                    }
                  >
                    {t('选择片段', 'Choose hunks')}
                  </button>
                )}
                {hunks[id] &&
                  (hunks[id].length === 0 ? (
                    <small>{t('仅支持整份文件', 'Whole file only')}</small>
                  ) : (
                    <details open>
                      <summary>
                        {t(
                          '按当前行号 · 选择片段会替代整份文件',
                          'Current lines · Hunk selection replaces the whole file',
                        )}
                      </summary>
                      {hunks[id].map((h) => (
                        <label key={h.id}>
                          <input
                            type="checkbox"
                            checked={partial.includes(h.id)}
                            disabled={busy}
                            onChange={() =>
                              select(
                                id,
                                partial.includes(h.id)
                                  ? partial.filter((n) => n !== h.id)
                                  : [...partial, h.id],
                              )
                            }
                          />
                          <span>
                            {t('第 ' + h.line + ' 行', 'Line ' + h.line)}
                            {h.remove && <code className="diff-count-remove">− {h.remove}</code>}
                            {h.insert && <code className="diff-count-add">+ {h.insert}</code>}
                          </span>
                        </label>
                      ))}
                    </details>
                  ))}
              </div>
            );
          })}
          {files.length > 0 && (
            <button
              disabled={busy || selected.length < 1 || selected.length > 20}
              onClick={() =>
                perform(async () => setPreview(await post({ action: 'preview', items: selected })))
              }
            >
              {t('预览撤销', 'Preview undo')} · {selected.length}/20
            </button>
          )}
        </>
      )}
      {preview && (
        <>
          <p>
            {t(
              '请核对当前内容到还原结果的差异。确认后立即生效，有效期 2 分钟。多文件分步处理，遇到冲突会停止。',
              'Review current → restored. Confirm within 2 minutes to apply immediately. Files are processed separately and a conflict stops the batch.',
            )}
          </p>
          {preview.changes.map((c) => (
            <div key={c.path}>
              <strong>
                {c.after === null
                  ? states.remove
                  : c.before === null
                    ? states.recreate
                    : states.edit}
              </strong>
              {renderDiff(c)}
            </div>
          ))}
          <div className="checkpoint-controls">
            <button disabled={busy} onClick={() => setPreview(null)}>
              {t('返回选择', 'Back')}
            </button>
            <button
              disabled={busy}
              onClick={() =>
                perform(async () => {
                  const result = await post({
                    action: 'restore',
                    token: preview.token,
                    confirmed: true,
                  });
                  reset();
                  setNotice(
                    t(
                      '已撤销 ' + result.applied.length + ' 个文件的选中改动。请重新验证相关产物。',
                      'Restored selections in ' +
                        result.applied.length +
                        ' files. Recheck affected outputs.',
                    ),
                  );
                })
              }
            >
              {t('确认撤销所选改动', 'Confirm selected undo')}
            </button>
          </div>
        </>
      )}
    </section>
  );
}
