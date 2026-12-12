import { useState } from 'react';
import type { SkillSourceStatus } from '../../shared/types';
import { api } from '../api';

export function SkillSourceChecks({
  zh,
  refresh,
  notify,
}: {
  zh: boolean;
  refresh: () => Promise<unknown>;
  notify: (text: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [rows, setRows] = useState<SkillSourceStatus[]>();
  const labels = zh
    ? {
        current: '一致',
        changed: '内容已变化',
        unavailable: '无法读取',
        invalid: '格式错误',
        unverified: '旧记录，尚无校验值',
      }
    : {
        current: 'Current',
        changed: 'Content changed',
        unavailable: 'Unavailable',
        invalid: 'Invalid format',
        unverified: 'No saved checksum',
      };
  async function check(row?: SkillSourceStatus) {
    setBusy(true);
    try {
      if (row?.digest) {
        const updated = await api<SkillSourceStatus>(
          '/skills/' + encodeURIComponent(row.id) + '/refresh-source',
          { digest: row.digest },
        );
        setRows((previous) => previous?.map((item) => (item.id === updated.id ? updated : item)));
        notify(zh ? '已重新导入 ' + updated.name : 'Reimported ' + updated.name);
        await refresh();
      } else {
        setRows(await api<SkillSourceStatus[]>('/skills/check-sources', {}));
      }
    } catch (e: any) {
      setRows(undefined);
      notify(e.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="panel">
      <h2>{zh ? '本地技能版本' : 'Local skill versions'}</h2>
      <p className="muted">
        {zh
          ? '对比文件夹中 SKILL.md 的版本和内容。仅检查入口文件，引用资源仍按需读取。重新导入会保留启用状态和分类。'
          : 'Compare the local SKILL.md version and contents. Supporting files are read on demand. Reimport keeps categories and enabled status.'}
      </p>
      <button disabled={busy} onClick={() => void check()}>
        {zh ? '检查本地版本' : 'Check local versions'}
      </button>
      <div role="status">
        {busy
          ? zh
            ? '正在读取…'
            : 'Reading…'
          : rows &&
            (zh ? '已检查 ' + rows.length + ' 个技能' : 'Checked ' + rows.length + ' skills')}
      </div>
      {rows?.map((row) => (
        <p key={row.id}>
          <strong>{row.name}</strong> · {labels[row.status]}{' '}
          {row.importedVersion || row.localVersion ? (
            <span>
              {row.importedVersion || '—'} → {row.localVersion || '—'}
            </span>
          ) : null}
          {(row.status === 'changed' || row.status === 'unverified') && (
            <button disabled={busy} onClick={() => void check(row)}>
              {zh ? '重新导入' : 'Reimport'} {row.name}
            </button>
          )}
        </p>
      ))}
    </section>
  );
}
