import { executionSettings, commandPolicy } from '../../shared/execution';
import { useEffect, useState } from 'react';
import { X, Folder, FileText } from 'lucide-react';
import { Modal } from './Modal';
import { SideQuestion } from './SideQuestion';
import { DiffGroup } from './Diff';
import { AssistantVoice } from './AssistantVoice';
import { api } from '../api';
import { conversationMarkdown } from '../conversation-copy';
import type { ConversationDetail, UiState } from '../types';
import { choicesFor, type CommandId } from '../commands';
import './CommandActions.css';

export interface LocalCommand {
  id: CommandId;
  argument: string;
  scope: string | null;
}
type Props = {
  command: LocalCommand;
  zh: boolean;
  detail: ConversationDetail | null;
  state: UiState;
  dismiss: () => void;
  refresh: () => Promise<unknown>;
  draft: (text: string) => void;
  navigate: (id: string) => void;
  start: (id: string) => Promise<unknown>;
  display: (key: 'title' | 'statusline', value: boolean) => void;
};
export function lastReply(detail: ConversationDetail | null) {
  return detail?.events
    .filter(
      (e) =>
        e.type === 'assistant.message' &&
        e.data.final &&
        !e.data.incomplete &&
        (e.data.text || e.data.content),
    )
    .at(-1);
}
export function CommandActions({
  command: { id, argument },
  zh,
  detail,
  state,
  dismiss,
  refresh,
  draft,
  navigate,
  start,
  display,
}: Props) {
  const tr = (cn: string, en: string) => (zh ? cn : en);
  const label = choicesFor(id, zh).find((x) => x.id === id)?.label || id;
  const c = detail?.conversation;
  const chat = '/conversations/' + encodeURIComponent(c?.id || '');
  const project = state.projects.find((p) => p.id === c?.projectId);
  const profile = state.settings.profiles.find(
    (p) => p.id === (c?.profileId || state.settings.defaultProfileId),
  );
  const [value, set] = useState(argument || (id === 'rename' ? c?.title || '' : ''));
  const [error, fail] = useState('');
  const [busy, wait] = useState(false);
  const [result, show] = useState('');
  const [folder, select] = useState(0);
  const [data, loaded] = useState<any>();
  const [tick, reload] = useState(0);
  const [selected, check] = useState<string[]>([]);
  const [rating, rate] = useState('up');
  const [path, open] = useState('@0/.');
  const [name, setName] = useState('');
  const [presets, savePresets] = useState(readPresets);
  const rows = detail?.runs || state.runs.filter((r) => r.conversationId === c?.id);
  const events = detail?.events || [];
  const reply = lastReply(detail);
  const url =
    id === 'daemon'
      ? '/runtime/status'
      : !c
        ? ''
        : id === 'ps' || id === 'stop'
          ? chat + '/commands'
          : id === 'mention'
            ? chat + '/files?path=' + encodeURIComponent(path)
            : ['raw', 'export', 'rollout', 'usage', 'diff'].includes(id)
              ? chat
              : '';
  useEffect(() => {
    if (!url) return;
    const signal = new AbortController();
    loaded(undefined);
    fail('');
    api(url, undefined, 'GET', {}, signal.signal)
      .then((v) => {
        if (!signal.signal.aborted) loaded(v);
      })
      .catch((e) => {
        if (!signal.signal.aborted) fail(e.message);
      });
    return () => signal.abort();
  }, [url, tick]);
  const enter = (text: string) => {
    draft(text);
    dismiss();
  };
  const submit = (fn: () => Promise<unknown>) => async () => {
    if (busy) return;
    wait(true);
    fail('');
    try {
      await fn();
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  };
  const filter = (text: string) => text.toLowerCase().includes(value.trim().toLowerCase());
  const search = (
    <input
      autoFocus
      aria-label={tr('筛选', 'Filter')}
      placeholder={tr('输入名称筛选', 'Filter by name')}
      value={value}
      onChange={(e) => set(e.target.value)}
    />
  );
  const message = (text: string) => <p>{text}</p>;
  const button = (text: string, fn: () => Promise<unknown>, disabled = false) => (
    <button type="button" className="primary" disabled={busy || disabled} onClick={submit(fn)}>
      {text}
    </button>
  );
  const dump = (v: unknown) => <pre>{typeof v === 'string' ? v : JSON.stringify(v, null, 2)}</pre>;
  const saved = (items: Record<string, string>) => {
    try {
      localStorage.setItem('amadeus.prompts', JSON.stringify(items));
      savePresets(items);
      fail('');
    } catch {
      fail(tr('无法写入本机存储。', 'Local storage unavailable.'));
    }
  };
  function content() {
    if (result) return message(result);
    if (url && !data) return !error && message(tr('读取中…', 'Loading…'));
    if (['local', 'cd', 'project', 'resume'].includes(id)) {
      const items =
        id === 'resume'
          ? state.conversations.filter((item) => !item.parentId && filter(item.title))
          : state.projects.filter((p) => !p.removedAt && filter(p.name));
      return (
        <>
          {search}
          <div className="slash-list">
            {items.map((item) => (
              <button
                key={item.id}
                disabled={busy}
                onClick={submit(async () => {
                  if ('title' in item) navigate(item.id);
                  else await start(item.id);
                  dismiss();
                })}
              >
                {'title' in item ? item.title : item.name}
                {'archived' in item && item.archived ? tr(' · 已归档', ' · Archived') : ''}
                <small>
                  {'folders' in item
                    ? item.folders.join(' · ')
                    : new Date(item.updatedAt).toLocaleString()}
                </small>
              </button>
            ))}
            {!items.length && message(tr('没有匹配的记录。', 'No matches.'))}
          </div>
        </>
      );
    }
    if (['presets', 'disable', 'run', 'prompts'].includes(id)) {
      const found = Object.entries(presets).filter(([key]) => filter(key));
      return (
        <>
          {search}
          <div className="slash-list">
            {found.map(([key, text]) => (
              <div key={key}>
                <button onClick={() => enter(text)}>/prompts:{key}</button>
                <button
                  onClick={() => {
                    const next = { ...presets };
                    delete next[key];
                    saved(next);
                  }}
                >
                  {tr('移除', 'Remove')}
                </button>
              </div>
            ))}
            {!found.length && message(tr('暂无匹配模板。', 'No matching preset.'))}
          </div>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (
                !/^[^\s/]{1,60}$/u.test(name) ||
                !body.trim() ||
                Object.hasOwn(presets, name) ||
                Object.keys(presets).length >= 60
              )
                return;
              saved({ ...presets, [name.trim()]: body });
              setName('');
              setBody('');
              set('');
            }}
          >
            <input
              placeholder={tr('模板名，不含斜线或空格', 'Name without spaces or slash')}
              pattern={'[^\\s\\/]+'}
              maxLength={60}
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
            <textarea
              placeholder={tr(
                '仅保存在当前设备，请勿保存密钥',
                'Stored on this device. Keep secrets out.',
              )}
              rows={4}
              maxLength={8000}
              required
              value={body}
              onChange={(e) => setBody(e.target.value)}
            />
            <button disabled={Object.hasOwn(presets, name) || Object.keys(presets).length >= 60}>
              {tr('保存新模板', 'Save new preset')}
            </button>
          </form>
        </>
      );
    }
    if (id === 'daemon')
      return dump({
        build: data.build,
        schedulerActive: data.schedulerActive,
        activeRuns: data.activeRuns,
      });
    if (id === 'keymap')
      return dump(
        tr(
          'Ctrl+/   指令菜单\nTab   补全指令或采纳建议\nShift+Enter   换行\nCtrl+Shift+O   新对话\n桌面端 · Ctrl+Alt+Shift+D   悬浮助手 Dot\n桌面端 · Ctrl+Alt+Shift+A   置顶助手\n桌面端 · Ctrl+Alt+Shift+S   接管电脑任务',
          'Ctrl+/   Commands\nTab   Complete\nShift+Enter   New line\nCtrl+Shift+O   New chat\nDesktop · Ctrl+Alt+Shift+D   Dot\nDesktop · Ctrl+Alt+Shift+A   Float assistant\nDesktop · Ctrl+Alt+Shift+S   Take over',
        ),
      );
    if (id === 'exit' || id === 'quit')
      return (
        <>
          {message(
            tr(
              '关闭当前窗口，后台继续运行。',
              'Close this window and keep background tasks running.',
            ),
          )}
          {button(tr('关闭窗口', 'Close window'), async () => {
            window.close();
            show(tr('浏览器限制脚本关闭标签页时，请按 Ctrl+W。', 'If blocked, press Ctrl+W.'));
          })}
        </>
      );
    if (id === 'title' || id === 'statusline')
      return (
        <>
          {message(
            id === 'title'
              ? tr(
                  '在窗口标题中显示对话名称，可能在共享屏幕时可见。',
                  'Show the chat name in the window title. This can be visible during screen sharing.',
                )
              : tr(
                  '在状态栏显示本轮模型与用量。',
                  'Include model and token usage in the status line.',
                ),
          )}
          <div>
            {[true, false].map((v) => (
              <button
                key={String(v)}
                onClick={() => {
                  display(id, v);
                  dismiss();
                }}
              >
                {v ? tr('显示', 'Show') : tr('隐藏', 'Hide')}
              </button>
            ))}
          </div>
        </>
      );
    if (id === 'fast')
      return message(
        tr(
          '当前连接未声明 Fast 服务档位。未改变模型、推理强度或费用设置。',
          'This provider has no configured Fast tier. No settings changed.',
        ),
      );
    if (id === 'cloud' || id === 'cloud-environment')
      return message(
        tr(
          '未连接云执行工作区。使用远程模型时，项目命令仍在已配置的本机环境执行。',
          'No cloud workspace is connected. Remote model calls keep execution on your configured host.',
        ),
      );
    if (id === 'ide-context' || id === 'ide')
      return (
        <>
          {message(
            tr(
              '当前没有编辑器共享连接。可以通过 /mention 手动选择文件。',
              'No shared editor connection. Select a file with /mention.',
            ),
          )}
          <button onClick={() => enter('/mention')}>/mention</button>
        </>
      );
    if (id === 'logout')
      return message(
        tr(
          '此实例使用本机访问与独立服务密钥，没有 Codex 登录会话。请在设置中管理连接。',
          'This instance uses local access and provider credentials. No Codex account is signed in.',
        ),
      );
    if (id === 'tui')
      return message(
        tr(
          '当前是图形界面，未提供终端界面。/theme 可切换配色。',
          'This is a graphical client. Terminal mode is unavailable. Use /theme to change colors.',
        ),
      );
    if (!c) return message(tr('请先打开对话。', 'Open a conversation first.'));
    if ((id === 'side' || id === 'btw') && !profile)
      return message(tr('请先配置对话模型。', 'Configure a conversation model first.'));
    if (id === 'voice')
      return (
        <AssistantVoice
          conversationId={c.id}
          zh={zh}
          onText={draft}
          transcriptionId={state.settings.media?.transcriptionId}
        />
      );
    if (id === 'rename')
      return (
        <>
          <input autoFocus value={value} maxLength={120} onChange={(e) => set(e.target.value)} />
          {button(
            tr('保存标题', 'Rename'),
            async () => {
              await api(chat, { title: value.trim() }, 'PATCH');
              await refresh();
              dismiss();
            },
            !value.trim(),
          )}
        </>
      );
    if (id === 'feedback')
      return reply ? (
        <>
          <select value={rating} onChange={(e) => rate(e.target.value)}>
            <option value="up">{tr('有帮助', 'Useful')}</option>
            <option value="down">{tr('需要改进', 'Needs work')}</option>
          </select>
          <textarea maxLength={4000} value={value} onChange={(e) => set(e.target.value)} rows={3} />
          {button(tr('仅保存到本机', 'Save locally'), async () => {
            await api('/feedback', {
              conversationId: c.id,
              eventId: reply.id,
              rating,
              note: value,
            });
            show(tr('已保存', 'Saved'));
          })}
        </>
      ) : (
        message(tr('还没有完整答复。', 'No completed reply.'))
      );
    if (id === 'compact')
      return (
        <>
          {message(
            tr(
              '本地压缩历史，下次新消息生效。不调用模型，保留原始对话。',
              'Compact locally for the next message. Keeps original history and requires no model call.',
            ),
          )}
          {button(tr('压缩上下文', 'Compact history'), async () => {
            const v = await api(chat + '/compact', {});
            show(
              v.compacted
                ? tr('下次新消息生效，历史约 ', 'Effective next message. History: ') +
                    v.beforeTokens +
                    ' → ' +
                    v.afterTokens +
                    ' tokens'
                : tr('当前历史无需压缩。', 'No reduction needed.'),
            );
            await refresh();
          })}
        </>
      );
    if (id === 'init' || id === 'worktree')
      return project ? (
        <>
          <select
            aria-label={tr('目录', 'Directory')}
            value={folder}
            onChange={(e) => select(Number(e.target.value))}
          >
            {project.folders.map((p, i) => (
              <option key={i} value={i}>
                @{i} {p}
              </option>
            ))}
          </select>
          {message(
            id === 'init'
              ? tr('仅新建 AGENTS.md，不覆盖已有文件。', 'Create AGENTS.md only if absent.')
              : tr(
                  '在同级目录从本地 HEAD 建立独立工作树，共享 Git 历史与配置。新对话不含旧记录和未提交修改。',
                  'Create a sibling checkout at HEAD, sharing Git history and configuration. Excludes local edits and starts a fresh chat.',
                ),
          )}
          {button(tr('确认创建', 'Create'), async () => {
            const r = await api(chat + '/workspace-command', {
              command: id,
              projectId: project.id,
              folder,
              root: project.folders[folder],
              confirmed: true,
            });
            show(r.path);
            await refresh();
            if (r.project) await start(r.project.id);
          })}
        </>
      ) : (
        message(tr('需先进入本地项目。', 'Requires a local project.'))
      );
    if (id === 'mention')
      return (
        <>
          <select
            value={path.split('/')[0]}
            onChange={(e) => {
              open(e.target.value + '/.');
              set('');
            }}
          >
            {data.roots.map((r: string, i: number) => (
              <option key={i} value={'@' + i}>
                @{i} {r}
              </option>
            ))}
          </select>
          {search}
          <button
            disabled={path.endsWith('/.')}
            onClick={() => {
              open(
                path.split('/').slice(0, -1).join('/') + (path.split('/').length === 2 ? '/.' : ''),
              );
              set('');
            }}
          >
            ↑ {path}
          </button>
          <div className="slash-list">
            {data.entries
              .filter((v: any) => filter(v.name))
              .map((v: any) => {
                const next = path.replace(/\/\.$/, '') + '/' + v.name;
                return (
                  <button
                    key={next}
                    onClick={() => {
                      if (v.type === 'directory') {
                        open(next);
                        set('');
                      } else enter(JSON.stringify(next));
                    }}
                  >
                    {v.type === 'directory' ? <Folder size={15} /> : <FileText size={15} />}
                    {v.name}
                  </button>
                );
              })}
          </div>
          {data.truncated && message(tr('仅显示前 500 项', 'First 500 entries only'))}
        </>
      );
    if (id === 'stop' || id === 'ps')
      return (
        <>
          <button
            onClick={() => {
              check([]);
              reload(tick + 1);
            }}
          >
            {tr('刷新', 'Refresh')}
          </button>
          {data.length === 0
            ? message(tr('此对话没有后台命令。', 'No commands in this chat.'))
            : data.map((j: any) => (
                <label key={j.id}>
                  {id === 'stop' && ['waiting_approval', 'running'].includes(j.status) && (
                    <input
                      type="checkbox"
                      checked={selected.includes(j.id)}
                      onChange={(e) =>
                        check(
                          e.target.checked
                            ? [...selected, j.id]
                            : selected.filter((x) => x !== j.id),
                        )
                      }
                    />
                  )}
                  {j.status} · {j.command}
                </label>
              ))}
          {id === 'stop' &&
            button(
              tr('确认停止选中命令', 'Stop selected commands'),
              async () => {
                const stopped = await api(chat + '/commands/cancel', { ids: selected });
                show(stopped.map((s: any) => s.id + ' · ' + s.status).join('\n'));
              },
              !selected.length || selected.length > 50,
            )}
        </>
      );
    if (id === 'diff') {
      const changes = data.events.filter((e: any) => e.type === 'file.changed');
      return (
        <>
          {message(
            tr(
              '显示本对话记录到的文件改动，范围可能有限。',
              'Changes recorded in this chat. Coverage can be partial.',
            ),
          )}
          {changes.length ? (
            <DiffGroup events={changes} zh={zh} />
          ) : (
            message(tr('没有记录到文件改动。', 'No recorded changes.'))
          )}
        </>
      );
    }
    if (id === 'raw' || id === 'export') {
      const md = conversationMarkdown(data, state.settings.agentName || 'Amadeus', zh);
      return id === 'raw' ? (
        dump(md)
      ) : (
        <>
          {message(
            tr(
              '包含对话和工具记录，可能含敏感信息。附件仅列名称。',
              'Includes tool traces that may be sensitive. Files are listed by name only.',
            ),
          )}
          {button(tr('下载 Markdown', 'Save Markdown'), async () => {
            const a = document.createElement('a');
            a.href = URL.createObjectURL(new Blob([md], { type: 'text/markdown;charset=utf-8' }));
            a.download = 'Amadeus-' + c.id + '.md';
            a.click();
            setTimeout(() => URL.revokeObjectURL(a.href), 30000);
            dismiss();
          })}
        </>
      );
    }
    if (id === 'pwd')
      return dump(
        project?.folders.map((f, i) => '@' + i + ' ' + f).join('\n') ||
          tr('独立会话产物目录', 'Chat artifacts only'),
      );
    if (id === 'recap')
      return (
        <>
          {events
            .filter(
              (e) => e.type === 'user.message' || (e.type === 'assistant.message' && e.data.final),
            )
            .slice(-6)
            .map((e) => (
              <pre key={e.id}>{String(e.data.text ?? e.data.content ?? '').slice(0, 2500)}</pre>
            ))}
          {message(
            tr('待核对操作', 'Unresolved actions') + ' · ' + (detail?.unknownEffects.length || 0),
          )}
        </>
      );
    if (id === 'warnings')
      return dump(
        [
          ...(detail?.unknownEffects || []).map((e) => e.id),
          ...rows.filter((r) => r.error).map((r) => r.error),
        ].join('\n') || tr('未发现未决操作或运行错误。', 'No unresolved operations or run errors.'),
      );
    if (id === 'rollout')
      return dump(
        data.events
          .map((e: any) => e.id + ' · ' + new Date(e.createdAt).toLocaleString() + ' · ' + e.type)
          .join('\n'),
      );
    const runs = id === 'usage' ? data.runs || rows : rows;
    const count = (key: string) => runs.reduce((sum: number, r: any) => sum + (r[key] || 0), 0);
    return (
      <>
        {dump({
          conversation: c.id,
          project: project?.name,
          model: profile?.model,
          contextWindow: profile?.contextWindow,
          reasoning: c.reasoning,
          permission: c.permission,
          ...(id === 'debug-config'
            ? {
                build: state.serviceBuild,
                commandBackend: executionSettings(state.settings, c).commandBackend,
                commandPolicy: commandPolicy(executionSettings(state.settings, c)),
                desktop: state.settings.desktopAssistant?.enabled || false,
                enabledHooks: state.settings.hooks?.filter((h) => h.enabled).length,
              }
            : {}),
          turns: runs.length,
          modelCalls: count('modelCalls'),
          inputTokens: count('inputTokens'),
          cached: count('cachedTokens'),
          outputTokens: count('outputTokens'),
          estimatedUsd: runs.some((r: any) => r.estimatedUsd == null || r.usageComplete === false)
            ? null
            : count('estimatedUsd'),
        })}
        {message(
          tr(
            '按已加载的本对话轮次统计，未计独立子对话。未知费用显示为 null。',
            'Loaded turns in this chat only. Other conversations excluded. Unknown cost is null.',
          ),
        )}
      </>
    );
  }
  const [body, setBody] = useState('');
  if ((id === 'side' || id === 'btw') && c && profile)
    return (
      <SideQuestion
        conversationId={c.id}
        profileId={profile.id}
        modelName={profile.name}
        initialQuestion={argument}
        zh={zh}
        onDismiss={dismiss}
      />
    );
  return (
    <Modal
      label={label}
      className="slash-action"
      onDismiss={() => {
        if (!busy) dismiss();
      }}
    >
      <header>
        <strong>
          /{id} · {label}
        </strong>
        <button
          type="button"
          className="icon"
          aria-label={tr('关闭', 'Close')}
          onClick={dismiss}
          disabled={busy}
        >
          <X size={16} />
        </button>
      </header>
      {error && <p role="alert">{error}</p>}
      {content()}
    </Modal>
  );
}
export function readPresets(): Record<string, string> {
  try {
    const value = JSON.parse(localStorage.getItem('amadeus.prompts') || '{}');
    return Object.fromEntries(
      Object.entries(value)
        .filter(
          (e): e is [string, string] =>
            typeof e[1] === 'string' && e[1].length <= 8000 && /^[^\s/]{1,60}$/u.test(e[0]),
        )
        .slice(0, 60),
    );
  } catch {
    return {};
  }
}
