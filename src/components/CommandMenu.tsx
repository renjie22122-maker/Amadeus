import { useEffect, useId, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { CornerDownLeft, Search, Slash, X } from 'lucide-react';
import {
  argumentCommands,
  choicesFor,
  isMode,
  parseCommand,
  startsLabCommand,
  type CommandId,
  type Choice,
} from '../commands';
import { interactionTarget, type CommandMode } from '../../shared/command-modes';
import type { UiState } from '../types';
import { labMcpIntent, parseLabMcp } from '../../shared/lab-policy';
import {
  workspaceAllowed,
  parseLabWorkspace,
  workspaceIntent,
  type LabWorkspacePolicy,
} from '../../shared/lab-workspace';
import { localLabOrigin } from '../api';
import { LabHint } from './LabMcp';

type Options = {
  draft: string;
  setDraft: (v: string) => void;
  zh: boolean;
  input: RefObject<HTMLTextAreaElement | null>;
  skills: UiState['skills'];
  adapters: readonly { builtin?: string; enabled: boolean }[];
  nativeDesktop?: boolean;
  labProject: boolean;
  labPolicy?: LabWorkspacePolicy;
  labHasAttachments?: boolean;
  disabled: boolean;
  composing: boolean;
  onCommand?: (id: CommandId, argument?: string) => void;
  onMode?: (mode: CommandMode) => void;
  running?: boolean;
};
export function useCommandMenu({
  draft,
  setDraft,
  zh,
  input,
  skills,
  adapters,
  nativeDesktop,
  labProject,
  labPolicy,
  labHasAttachments,
  disabled,
  composing,
  onCommand,
  onMode,
  running,
}: Options) {
  const [manual, setManual] = useState(false);
  const [filter, setFilter] = useState('');
  const [dismissed, dismiss] = useState<string>();
  const [index, select] = useState(0);
  const listId = useId();
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const typed = /^\/([^/\s]{0,100})$/u.exec(draft);
  const term = manual ? filter : typed?.[1];
  const active = !disabled && !composing && term !== undefined && (manual || dismissed !== draft);
  const rows = active ? choicesFor(term || '', zh, skills) : [];
  const open = active && (manual || !!rows.length);
  const selected = Math.min(index, rows.length - 1);
  const command = parseCommand(draft);
  const malformedLab = startsLabCommand(draft) && command?.id !== 'lab';
  const labMcp = labMcpIntent(draft);
  const workspace = workspaceIntent(draft);
  const labCommand = workspace ? parseLabWorkspace(draft) : undefined;
  const labBlocked =
    malformedLab ||
    (workspace &&
      (!labProject ||
        !localLabOrigin() ||
        !labCommand ||
        !workspaceAllowed(labPolicy, labCommand.level))) ||
    (command?.id === 'lab' &&
      (!!labHasAttachments || (labMcp && (!labProject || !parseLabMcp(draft)))));
  const focus = () => requestAnimationFrame(() => input.current?.focus());
  const close = () => {
    setManual(false);
    dismiss(draft);
    setFilter('');
  };
  const toggle = () => {
    if (open) {
      close();
      focus();
    } else if (!disabled) {
      select(0);
      setFilter('');
      setManual(true);
    }
  };
  useEffect(() => {
    dismiss(undefined);
    select(0);
  }, [draft]);
  useEffect(() => {
    select(0);
  }, [term]);
  useEffect(() => {
    if (disabled) setManual(false);
  }, [disabled]);
  useEffect(() => {
    if (!open) return;
    document.getElementById(listId + '-' + selected)?.scrollIntoView({ block: 'nearest' });
  }, [selected, open, listId]);
  useEffect(() => {
    const outside = (e: PointerEvent) => {
      if (
        !root.current?.contains(e.target as Node) &&
        !(e.target === input.current && !manual) &&
        !button.current?.contains(e.target as Node)
      )
        close();
    };
    const shortcut = (e: globalThis.KeyboardEvent) => {
      if (
        e.key === '/' &&
        (e.ctrlKey || e.metaKey) &&
        !e.isComposing &&
        !e.defaultPrevented &&
        !document.querySelector('[aria-modal="true"]')
      ) {
        e.preventDefault();
        toggle();
      }
    };
    if (open) document.addEventListener('pointerdown', outside);
    window.addEventListener('keydown', shortcut);
    return () => {
      document.removeEventListener('pointerdown', outside);
      window.removeEventListener('keydown', shortcut);
    };
  });
  const choose = (row: Pick<Choice, 'id' | 'skill'>, complete = false) => {
    const id = row.id;
    if (id === 'help') {
      setManual(true);
      setFilter('');
      select(0);
      return;
    }
    const keep = manual && !startsLabCommand(draft) && (!command || command.task) ? draft : '';
    close();
    if (isMode(id) && (complete || !['swarm', 'computer'].includes(id))) {
      const task = parseCommand(keep)?.task ?? keep;
      setDraft('/' + id + ' ' + (row.skill ? row.skill + ' ' : '') + task);
      focus();
      return;
    }
    if (!keep) setDraft('');
    onCommand?.(id, !manual && command?.id === id ? command.task : undefined);
  };
  const key = (e: KeyboardEvent) => {
    if (!open || composing || e.nativeEvent.isComposing || e.keyCode === 229) return false;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
      focus();
      return true;
    }
    if (e.shiftKey || e.ctrlKey || e.metaKey || e.altKey || !rows.length) return false;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      select((selected + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length);
      return true;
    }
    if (e.key === 'Tab' || e.key === 'Enter') {
      e.preventDefault();
      choose(rows[selected], e.key === 'Tab');
      return true;
    }
    return false;
  };
  const mode = command && isMode(command.id) && command.task ? command.id : undefined;
  const adapter = interactionTarget(command && isMode(command.id) ? command.id : undefined);
  const missing =
    adapter &&
    !(adapter === 'computer' && nativeDesktop) &&
    !adapters.some((s) => s.builtin === adapter && s.enabled);
  function submit() {
    if (labBlocked) return true;
    if (!command) return false;
    if (!command.task || argumentCommands.has(command.id)) {
      choose(command);
      return true;
    }
    if (mode) {
      if (!running && !missing) onMode?.(mode);
      return true;
    }
    return false;
  }
  const aria = open
    ? {
        'aria-controls': listId,
        'aria-activedescendant': selected >= 0 ? listId + '-' + selected : undefined,
      }
    : undefined;
  const title = zh ? '指令' : 'Commands';
  return {
    submit,
    labBlocked,
    missing,
    mode,
    local: !!command && (!command.task || argumentCommands.has(command.id)),
    key,
    aria: manual ? undefined : aria,
    trigger: (
      <button
        ref={button}
        type="button"
        className="icon command-trigger"
        disabled={disabled}
        aria-expanded={open}
        aria-label={title}
        title={title + ' · Ctrl+/'}
        onClick={toggle}
      >
        <Slash size={15} />
      </button>
    ),
    panel: (
      <>
        {open && (
          <div ref={root} className="command-menu">
            <div className="command-heading">
              {manual ? (
                <>
                  <Search size={15} />
                  <input
                    autoFocus
                    aria-label={zh ? '搜索指令和技能' : 'Find commands and skills'}
                    placeholder={zh ? '搜索指令和技能' : 'Find commands and skills'}
                    value={filter}
                    onChange={(e) => setFilter(e.target.value)}
                    onKeyDown={key}
                    {...aria}
                  />
                  <button
                    type="button"
                    aria-label={zh ? '关闭指令' : 'Close commands'}
                    onClick={() => {
                      close();
                      focus();
                    }}
                  >
                    <X size={14} />
                  </button>
                </>
              ) : (
                <>
                  <strong>{title}</strong>
                  <span>
                    {zh
                      ? '↑↓ 选择 · Tab 补全 · Esc 收起'
                      : '↑↓ Navigate · Tab complete · Esc close'}
                  </span>
                </>
              )}
            </div>
            <div className="command-results" id={listId} role="listbox" aria-label={title}>
              {rows.map((row, i) => (
                <button
                  type="button"
                  key={row.id + '-' + i}
                  id={listId + '-' + i}
                  role="option"
                  aria-selected={i === selected}
                  tabIndex={-1}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => choose(row)}
                >
                  <code>/{row.id}</code>
                  <span>
                    <strong>{row.label}</strong>
                    <small>{row.hint}</small>
                  </span>
                  {i === selected && <CornerDownLeft size={14} />}
                </button>
              ))}
              {!rows.length && (
                <p className="muted">
                  {zh ? '没有匹配的指令或技能' : 'No matching commands or skills'}
                </p>
              )}
            </div>
          </div>
        )}
        {!open && malformedLab && (
          <div className="command-hint" role="status">
            {zh
              ? '请从行首输入小写 /lab，防止作为普通消息发送。'
              : 'Start with lowercase /lab at the beginning of the line.'}
          </div>
        )}
        {!open && command && isMode(command.id) && (
          <div className="command-hint">
            {command.id === 'lab' ? (
              <LabHint
                zh={zh}
                draft={draft}
                task={command.task}
                project={labProject}
                policy={labPolicy}
                attachments={!!labHasAttachments}
                running={!!running}
                disabled={disabled || composing}
                fill={(value) => {
                  setDraft(value);
                  focus();
                }}
              />
            ) : missing ? (
              <button
                type="button"
                className="command-setup"
                onClick={() => onCommand?.(adapter === 'computer' ? 'computer' : 'mcp')}
              >
                {adapter === 'computer'
                  ? zh
                    ? '打开操作视图，启用电脑助手'
                    : 'Enable the desktop assistant in Operations'
                  : zh
                    ? '浏览器未启用，打开 MCP 设置'
                    : 'Enable Browser in MCP settings'}
              </button>
            ) : (
              <span>
                {running && mode
                  ? zh
                    ? '当前轮结束后可启动新模式'
                    : 'Wait for this turn to finish'
                  : choicesFor(command.id, zh).find((x) => x.id === command.id)?.hint}
              </span>
            )}
            <button
              type="button"
              onClick={() => {
                setDraft(labMcp || workspace ? '/lab ' : command.task);
                focus();
              }}
              aria-label={
                workspace
                  ? zh
                    ? '取消工作区选择'
                    : 'Clear workspace selection'
                  : labMcp
                    ? zh
                      ? '取消 MCP 选择'
                      : 'Clear MCP selection'
                    : zh
                      ? '取消指令，保留任务描述'
                      : 'Remove command and keep task'
              }
            >
              <X size={13} />
            </button>
          </div>
        )}
      </>
    ),
  };
}
