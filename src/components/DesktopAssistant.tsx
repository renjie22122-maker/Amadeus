import { useEffect, useState } from 'react';
import { AppWindow, AudioLines, Settings2 } from 'lucide-react';
import type { Settings } from '../../shared/types';
import { AssistantVoice } from './AssistantVoice';
import './DesktopAssistant.css';

export type DesktopPreferences = NonNullable<Settings['desktopAssistant']>;
export type DesktopControls = {
  preferences?: DesktopPreferences;
  version?: string;
  compact: boolean;
  pinned?: (open: boolean) => Promise<void>;
  conversationId?: string;
  transcriptionId?: string;
  profileId?: string;
  modelLabel?: string;
  canDraft: boolean;
  vision: boolean;
  append: (text: string) => void;
  save: (value: DesktopPreferences, version: string) => Promise<void>;
};
export function DesktopAssistant({
  controls: c,
  zh,
  active,
  close,
}: {
  controls: DesktopControls;
  zh: boolean;
  active: boolean;
  close: () => void;
}) {
  const tr = (cn: string, en: string) => (zh ? cn : en);
  const enabled = !!c.preferences?.enabled;
  const [edit, setEdit] = useState<{ value: DesktopPreferences; version: string } | null>(null);
  const [voice, setVoice] = useState(false);
  useEffect(() => {
    const stop = () => setVoice(false);
    window.addEventListener('amadeus-stop-live', stop);
    document.addEventListener('visibilitychange', stop);
    return () => {
      window.removeEventListener('amadeus-stop-live', stop);
      document.removeEventListener('visibilitychange', stop);
    };
  }, []);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const toggle = () => {
    setError('');
    setEdit(
      edit
        ? null
        : {
            value: c.preferences || { enabled: true, speed: 'balanced', instructions: '' },
            version: c.version || '',
          },
    );
  };
  return (
    <section className="desktop-assistant">
      <div className="assistant-heading">
        <strong>{tr('电脑助手', 'Desktop assistant')}</strong>
        <span className={enabled ? 'on' : ''}>
          {enabled ? tr('已启用', 'Enabled') : tr('未启用', 'Off')}
        </span>
        {c.pinned && (
          <button
            type="button"
            title="Ctrl+Alt+Shift+A"
            onClick={() => void c.pinned?.(!c.compact)}
          >
            <AppWindow size={15} />
            {c.compact ? tr('还原', 'Restore') : tr('置顶小窗', 'Float')}
          </button>
        )}
        <button type="button" disabled={saving} aria-expanded={!!edit} onClick={toggle}>
          <Settings2 size={15} />
          {enabled ? tr('偏好', 'Options') : tr('配置', 'Set up')}
        </button>
      </div>
      {edit && (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (saving || active || !edit.version) return;
            setSaving(true);
            setError('');
            try {
              await c.save(edit.value, edit.version);
              setEdit(null);
            } catch (ex) {
              setError((ex as Error).message);
            } finally {
              setSaving(false);
            }
          }}
        >
          <label className="assistant-check">
            <input
              type="checkbox"
              checked={edit.value.enabled}
              onChange={(e) =>
                setEdit({ ...edit, value: { ...edit.value, enabled: e.target.checked } })
              }
            />
            {tr('启用 Windows 原生操作', 'Enable native Windows control')}
          </label>
          <label className="assistant-check">
            <input
              type="checkbox"
              disabled={!edit.value.enabled}
              checked={!!edit.value.onDemand}
              onChange={(e) =>
                setEdit({ ...edit, value: { ...edit.value, onDemand: e.target.checked } })
              }
            />
            {tr(
              '普通对话可申请电脑操作 · 每步由本人确认',
              'Allow desktop requests in regular chats · confirm each step',
            )}
          </label>
          <p>
            {tr(
              '适用于本机新一轮输入，关闭后仍可用 /guide 和 /computer。获批后的窗口标题、控件和画面会按模型能力进入对话，可能发送至外部模型。',
              'Applies to new local turns. Explicit /guide and /computer modes remain available. Approved window titles, controls and images can reach the selected model, including remote providers.',
            )}
          </p>
          <label>
            {tr('操作速度', 'Action speed')}
            <select
              value={edit.value.speed}
              onChange={(e) =>
                setEdit({
                  ...edit,
                  value: { ...edit.value, speed: e.target.value as DesktopPreferences['speed'] },
                })
              }
            >
              <option value="careful">{tr('慢速 · 适合跟随', 'Slow · follow along')}</option>
              <option value="balanced">{tr('均衡', 'Balanced')}</option>
              <option value="quick">{tr('快速', 'Fast')}</option>
            </select>
          </label>
          <label>
            {tr('操作偏好 · 仅用于电脑助手', 'Preferences for desktop tasks')}
            <textarea
              rows={3}
              maxLength={1000}
              value={edit.value.instructions}
              onChange={(e) =>
                setEdit({ ...edit, value: { ...edit.value, instructions: e.target.value } })
              }
              placeholder={tr(
                '例如，优先用菜单，每步解释目的。请勿填写密码。',
                'Example: Prefer menus and explain each step. Never include passwords.',
              )}
            />
          </label>
          <p>
            {tr(
              '配置在后台空闲时保存，不改变权限。',
              'Save while the server is idle. Permissions stay unchanged.',
            )}
          </p>
          {error && <p role="alert">{error}</p>}
          <div>
            <button type="button" disabled={saving} onClick={toggle}>
              {tr('取消', 'Cancel')}
            </button>
            <button className="primary" type="submit" disabled={saving || active || !edit.version}>
              {tr('保存配置', 'Save settings')}
            </button>
          </div>
        </form>
      )}
      {enabled && (
        <>
          <p>
            {c.vision
              ? tr('可看图和读取控件', 'Images and controls')
              : tr(
                  '当前模型仅能读控件，无法查看画面',
                  'Controls only. This model cannot see images.',
                )}
            {c.pinned && (
              <>
                {' '}
                · {tr('唤起', 'Show')} <kbd>Ctrl+Alt+Shift+A</kbd> ·{' '}
                {tr('停止电脑操作', 'Stop desktop tasks')} <kbd>Ctrl+Alt+Shift+S</kbd>
              </>
            )}
          </p>
          {c.canDraft && (
            <>
              <button
                type="button"
                className="assistant-voice-toggle"
                aria-expanded={voice}
                onClick={() => setVoice(!voice)}
              >
                <AudioLines size={15} />
                {tr('语音补充到草稿', 'Dictate to draft')}
              </button>
              {voice && (
                <>
                  <AssistantVoice
                    conversationId={c.conversationId}
                    zh={zh}
                    onText={c.append}
                    transcriptionId={c.transcriptionId}
                  />
                  <button type="button" onClick={close}>
                    {tr('返回对话查看草稿', 'Review draft in chat')}
                  </button>
                </>
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}
