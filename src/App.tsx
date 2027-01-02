import { workspaceAllowed } from '../shared/lab-workspace';
import { useConversationDetail } from './hooks/useConversationDetail';
import { useEventWindow } from './hooks/useEventWindow';
import { useLiveEvents } from './hooks/useLiveEvents';
import { InferenceNotice } from './components/InferenceNotice';
import './styles/inference.css';
import { useToast } from './hooks/useToast';
import { Modal } from './components/Modal';
import { useCopyText } from './components/CopyButton';
import { RunReceipt } from './components/RunReceipt';
import { DeliverySummary } from './components/DeliverySummary';
const WorkspacePage = lazy(() =>
  import('./pages/Workspace').then((m) => ({ default: m.WorkspacePage })),
);
const PersonalPage = lazy(() =>
  import('./pages/Personal').then((m) => ({ default: m.PersonalPage })),
);
import { workspacePages, workspaceNavigation } from './workspace-navigation';
import { runDescendants } from './run-descendants';
import { ChatWelcome } from './components/ChatWelcome';
import { canNavigate, useNavigation } from './hooks/useNavigation';
import { useComposerActions } from './hooks/useComposerActions';
import './chat-ux.css';
import { useWorkspaceRefresh } from './hooks/useWorkspaceRefresh';
const ChatConnectionsPage = lazy(() =>
  import('./pages/ChatConnections').then((m) => ({ default: m.ChatConnectionsPage })),
);
import { ProcessHistory } from './components/ProcessHistory';
import {
  collapsibleProcess,
  isProcessStep,
  processIsOpen,
  swarmRestartNotice,
} from './conversation-process';
import { WorkbenchProvider } from './components/Workbench';
import { useScheduleNotifications } from './useScheduleNotifications';
import { AttachmentPreview } from './components/AttachmentPreview';
const BackgroundPage = lazy(() =>
  import('./pages/Background').then((m) => ({ default: m.BackgroundPage })),
);
import { conversationMarkdown } from './conversation-copy';
import { ConversationSchedules } from './components/ConversationSchedules';
import { mediaTimeline } from './media-timeline';
import { MediaGallery } from './components/MediaGallery';
import { MediaViewerProvider } from './components/MediaViewer';
import { TeamManagement } from './components/TeamManagement';
import { TeamChat } from './components/TeamChat';
import { ConversationStatus } from './components/ConversationStatus';
import { DeferredFollowup, focusDeferredFollowup } from './components/DeferredFollowup';
import { SwarmPanel } from './components/SwarmPanel';
import type { CommandId } from './commands';
import {
  CommandActions,
  lastReply,
  readPresets,
  type LocalCommand,
} from './components/CommandActions';
import { primaryPlan } from './task-board-view';
import { TaskBoardPanel, inspectTaskBoard } from './components/TaskBoardPanel';
import { DisplaySettings } from './components/DisplaySettings';
import { Attention } from './components/Attention';
import { Elapsed } from './components/Elapsed';
import { DiffGroup } from './components/Diff';
import {
  GitBranch,
  MessageSquare,
  MoreHorizontal,
  PanelLeft,
  Pin,
  SlidersHorizontal,
  Sparkles,
  X,
} from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AgentEvent, Conversation, Project } from '../shared/types';
import { api } from './api';
import { Composer } from './components/Composer';
import { Inspector } from './components/Inspector';
import { Markdown } from './components/LazyMarkdown';
import {
  Activity,
  InputCard,
  InterruptedOperation,
  Message,
  ModelRetryNotice,
} from './components/Message';
import { ProjectDialog } from './components/ProjectDialog';
import { Sidebar } from './components/Sidebar';
import { translator, type Language } from './i18n';
const Library = lazy(() => import('./pages/Library').then((m) => ({ default: m.Library })));
const SettingsPage = lazy(() =>
  import('./pages/Settings').then((m) => ({ default: m.SettingsPage })),
);
import type { ConversationDetail, RunView, UiState } from './types';
const ended = (s: string) => ['completed', 'failed', 'interrupted'].includes(s);
export function App() {
  const [snapshot, setDetail] = useState<ConversationDetail | null>(null);
  const {
    selected,
    page,
    navigate,
    setPage,
    sidebar,
    setSidebar,
    drawerOpen,
    opener,
    anchor,
    setAnchor,
  } = useNavigation();
  const detail = snapshot?.conversation.id === selected ? snapshot : null;
  const waitingJobs = detail?.unknownEffects.filter((effect) => effect.waitingFor).length ?? 0;
  const pendingChecks = (detail?.unknownEffects.length ?? 0) - waitingJobs;
  const [language, setLanguage] = useState<Language>(
      () => (localStorage.getItem('agentdemo.language') as Language) || 'en',
    ),
    [theme, setTheme] = useState(() => localStorage.getItem('agentdemo.theme') || 'dark');
  const [deleteTarget, setDeleteTarget] = useState<Conversation | null>(null);
  const [deleteTitle, setDeleteTitle] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [copying, setCopying] = useState<string | null>(null);
  const { copy, fallback: copyFallback } = useCopyText(
    language === 'zh',
    language === 'zh' ? '完整对话' : 'Entire conversation',
  );
  const [inspector, setInspector] = useState(false),
    [inspectorTab, setInspectorTab] = useState<'settings' | 'context' | 'files'>('settings'),
    [query, setQuery] = useState(''),
    [archived, setArchived] = useState(false);
  const [editingProject, setEditingProject] = useState<Project | null>(null);
  const [projectDialog, setProjectDialog] = useState(false),
    [projectName, setProjectName] = useState(''),
    [projectFolders, setProjectFolders] = useState(''),
    [menu, setMenu] = useState<string | null>(null),
    [drag, setDrag] = useState(false);
  const [swarmId, setSwarmId] = useState<string>();
  const [localCommand, setLocalCommand] = useState<LocalCommand>();
  const [displayOptions, displayOptionsChanged] = useState(() => ({
    pet: localStorage.getItem('amadeus.pet') === '1',
    title: localStorage.getItem('amadeus.title') === '1',
    statusline: localStorage.getItem('amadeus.statusline') === '1',
  }));
  function displayOption(key: keyof typeof displayOptions, value: boolean) {
    localStorage.setItem('amadeus.' + key, value ? '1' : '0');
    displayOptionsChanged((o) => ({ ...o, [key]: value }));
  }
  const [settingsEntry, setSettingsEntry] = useState<'models' | 'mcp'>('models');
  useEffect(() => {
    setSwarmId(undefined);
    setLocalCommand(undefined);
  }, [selected, page]);
  useEffect(() => {
    if (page !== 'settings') setSettingsEntry('models');
  }, [page]);
  const [visibleTurns, setVisibleTurns] = useState(6);
  const [expandedProcesses, setExpandedProcesses] = useState<Record<string, boolean>>({});
  const jump = useCallback(
    (conversation: string, input: string) => {
      if (!navigate('chat', conversation)) return;
      stick.current = false;
      setAnchor('input-' + input);
    },
    [navigate, setAnchor],
  );
  const selectedRef = useRef(selected),
    scroll = useRef<HTMLDivElement>(null),
    bottom = useRef<HTMLDivElement>(null),
    stick = useRef(true),
    upload = useRef<HTMLInputElement>(null),
    draftRef = useRef<HTMLTextAreaElement>(null);
  const { toast, setToast, notify, clearToastTimer, scheduleToastDismissal } = useToast();
  const expandTarget = useCallback(
    (id: string) => setExpandedProcesses((previous) => ({ ...previous, [id]: true })),
    [],
  );
  const { focus, backToLatest } = useEventWindow(
    selected,
    page,
    detail,
    anchor,
    setAnchor,
    stick,
    scroll,
    notify,
    expandTarget,
  );
  useScheduleNotifications(notify, language === 'zh');
  const { state, setState, refresh, loadedRevisions, pageRef } = useWorkspaceRefresh(page, notify);
  const translate = translator(language);
  const agentName = state?.settings.agentName || 'Amadeus';
  const t = (key: string) => (key === 'Amadeus' ? agentName : translate(key));
  useEffect(() => {
    document.title =
      displayOptions.title && detail?.conversation.title && page === 'chat'
        ? detail.conversation.title + ' · ' + agentName
        : agentName;
  }, [agentName, displayOptions.title, detail?.conversation.title, page]);
  const authenticated = useRef(false);
  const { streams, setStreams, reconcileStreams, connection, reconnect, inference } = useLiveEvents(
    {
      selectedRef,
      pageRef,
      authenticated,
      loadedRevisions,
      setDetail,
      refresh,
      notify,
      loadConversation: (id) => load(id, true),
      conversationHasRun: (id, runId) =>
        !!detailCache.current.get(id)?.teamMembers?.some((m) => m.runId === runId),
    },
  );
  const {
    detailCache,
    commitAttachments,
    invalidateConversation,
    load,
    update,
    updateQueue,
    all,
    starts,
    offset,
    hasOlder,
    loadOlderButtonRef,
    loadOlder,
    loadingOlder,
  } = useConversationDetail({
    selected,
    selectedRef,
    page,
    detail,
    setDetail,
    setState,
    visibleTurns,
    setVisibleTurns,
    scroll,
    stick,
    reconcileStreams,
    notify,
  });
  useEffect(() => {
    selectedRef.current = selected;
    localStorage.setItem('agentdemo.chat', selected || '');
    setVisibleTurns(6);
    setDetail(selected ? detailCache.current.get(selected) || null : null);
    setStreams({});
    stick.current = !anchor;
    if (selected && authenticated.current) void load(selected).catch((e) => notify(e.message));
  }, [selected, load, notify]);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem('agentdemo.theme', theme);
  }, [theme]);
  useEffect(() => {
    document.documentElement.lang = language === 'zh' ? 'zh-CN' : 'en';
    localStorage.setItem('agentdemo.language', language);
  }, [language]);
  useEffect(() => {
    if (!focus && stick.current) bottom.current?.scrollIntoView({ behavior: 'instant' });
  }, [detail?.events.length, streams, selected, focus]);
  async function action(fn: () => Promise<any>) {
    try {
      return await fn();
    } catch (e: any) {
      notify(e.message);
    }
  }
  async function newChat(projectId: string | null = null) {
    if (!canNavigate())
      throw new Error(language === 'zh' ? '已留在当前页面' : 'Stayed on this page');
    const c = await api('/conversations', { projectId });
    if (selectedRef.current === selected && pageRef.current === page) navigate('chat', c.id, true);
    void refresh().catch((e) => notify(e.message));
    return c.id;
  }
  const conversation = detail?.conversation as Conversation | undefined;
  const currentRuns = useMemo(() => {
      const byId = new Map<string, RunView>();
      for (const item of [...(detail?.runs || []), ...(state?.runs || [])]) {
        if (item.conversationId !== selected) continue;
        const prior = byId.get(item.id);
        if (
          !prior ||
          item.updatedAt > prior.updatedAt ||
          (item.updatedAt === prior.updatedAt && (!ended(prior.status) || ended(item.status)))
        ) {
          byId.set(item.id, item);
        }
      }
      return [...byId.values()].sort((a, b) => a.createdAt - b.createdAt);
    }, [selected, detail?.runs, state?.runs]),
    run = currentRuns.at(-1),
    running = run && !ended(run.status);
  const heldInputs =
    run?.status === 'interrupted' &&
    !run.parentRunId &&
    conversation?.id === selected &&
    !conversation.archived &&
    !conversation.isolationId &&
    !conversation.remoteChatOnly &&
    !conversation.remoteMemoryOnly &&
    !detail?.unknownEffects.length
      ? (detail?.inputs ?? []).filter(
          (input) =>
            input.runId === run.id &&
            input.conversationId === selected &&
            input.status === 'deferred' &&
            !input.payload.deferredResolution &&
            input.answer === null,
        )
      : [];
  const openFollowup = (inputId?: string) => {
    stick.current = false;
    focusDeferredFollowup(inputId);
  };
  const descendants = useMemo(
    () => (run && state ? runDescendants(state.runs, run.id) : []),
    [state?.runs, run?.id],
  );
  const totalUsage = run
    ? {
        ...run,
        priceBands: [...new Set(descendants.flatMap((r) => r.priceBands || []))],
        unreportedUsageReasons: descendants.reduce<Record<string, number>>((all, r) => {
          for (const [reason, count] of Object.entries(r.unreportedUsageReasons || {}))
            all[reason] = (all[reason] || 0) + count;
          return all;
        }, {}),
        usageComplete: !descendants.some((r) => r.usageComplete === false),
        inputTokens: descendants.reduce((n, r) => n + r.inputTokens, 0),
        outputTokens: descendants.reduce((n, r) => n + r.outputTokens, 0),
        cachedTokens: descendants.reduce((n, r) => n + r.cachedTokens, 0),
        modelCalls: descendants.reduce((n, r) => n + r.modelCalls, 0),
        estimatedUsd: descendants.some((r) => r.estimatedUsd === null)
          ? null
          : descendants.reduce((n, r) => n + (r.estimatedUsd || 0), 0),
      }
    : undefined;
  const project = state?.projects.find((p: any) => p.id === conversation?.projectId),
    profile = state?.settings.profiles.find((p: any) => p.id === conversation?.profileId);
  const composer = useComposerActions({
    selected,
    detail,
    newChat,
    load,
    refresh,
    updateQueue,
    stick,
    zh: language === 'zh',
    notify,
    commitAttachments,
  });
  const { draft, setDraft, send } = composer;
  useEffect(() => {
    if (composer.sending && focus) backToLatest();
  }, [composer.sending, focus]);
  // The board and the menu share the root-run order, independent of pages
  // or any number of steering messages within one turn.
  const turnChoices = useMemo(() => {
    const titles = new Map<string, string>();
    for (const event of detail?.events ?? []) {
      if (
        event.type === 'user.message' &&
        event.runId &&
        !event.data.steering &&
        !titles.has(event.runId)
      )
        titles.set(event.runId, String(event.data.text || '').slice(0, 32));
    }
    return (detail?.runs ?? [])
      .filter((r) => !r.parentRunId && r.conversationId === selected)
      .map((run) => ({
        run,
        title: titles.get(run.id) || new Date(run.createdAt).toLocaleString(),
      }));
  }, [detail?.runs, detail?.events, selected]);
  const [assistantOpen, setAssistantOpen] = useState(false);
  const desktopBridge = (
    window as Window & {
      amadeusDesktop?: {
        setAssistantOpen?: (open: boolean) => Promise<boolean>;
        showDot?: () => Promise<boolean>;
      };
    }
  ).amadeusDesktop;
  async function changeAssistant(open: boolean) {
    try {
      if (await desktopBridge?.setAssistantOpen?.(open)) return;
    } catch {
      /* full screen or no longer in the foreground */
    }
    notify(
      language === 'zh'
        ? '请先退出全屏或关闭对话框。'
        : 'Close dialogs or leave full screen first.',
    );
  }
  function composeTask(mode: 'swarm' | 'computer' | 'guide' | 'browser') {
    setSwarmId(undefined);
    setDraft(
      (old) => '/' + mode + ' ' + old.replace(/^\/(?:swarm|computer|guide|browser)(?:\s+|$)/, ''),
    );
    requestAnimationFrame(() => draftRef.current?.focus());
  }
  function command(id: CommandId, argument = '') {
    const zh = language === 'zh';
    if (id === 'app') id = 'computer';
    if (id === 'subagents') id = 'agents';
    if (id === 'memories') id = 'memory';
    if (id === 'config') id = 'settings';
    if (id === 'hooks') id = 'mcp';
    if (id === 'import') id = 'skills';
    if (id === 'clear') id = 'new';
    if (id === 'setup-default-sandbox') id = 'permissions';
    if (id === 'queue') id = 'automation';
    if (id === 'apps' || id === 'plugins') {
      setPage('plugins');
      return;
    }
    if (id === 'dot' && desktopBridge?.showDot) {
      void action(async () => {
        if (!(await desktopBridge.showDot!()))
          notify(
            zh ? '无法唤起悬浮助手，请从桌面菜单重试。' : 'Use the desktop View menu to open Dot.',
          );
      });
      return;
    }
    if (id === 'rc' || id === 'dot') {
      setPage('personal');
      return;
    }
    if (id === 'daybreak' || id === 'security') {
      setPage('security');
      return;
    }
    if (id === 'experimental') {
      setPage('siteMap');
      return;
    }
    if (id === 'chat') {
      void action(() => newChat());
      return;
    }
    if (id === 'persistent') {
      setDraft((old) => '/goal ' + (argument || old));
      requestAnimationFrame(() => draftRef.current?.focus());
      return;
    }
    if (id === 'theme') {
      setTheme(
        ['dark', 'light'].includes(argument) ? argument : theme === 'dark' ? 'light' : 'dark',
      );
      return;
    }
    if (id === 'pet') {
      displayOption('pet', !displayOptions.pet);
      return;
    }
    if (id === 'vim') {
      const on = localStorage.getItem('amadeus.vim') !== '1';
      localStorage.setItem('amadeus.vim', on ? '1' : '0');
      document.dispatchEvent(new Event('amadeus:vim'));
      notify(
        on
          ? zh
            ? '已开启 · Esc 导航，hjkl 移动，i 插入'
            : 'Esc to navigate, hjkl to move, i to insert'
          : zh
            ? '已关闭模态编辑'
            : 'Modal editing off',
      );
      return;
    }
    if (id === 'run' || id === 'prompts') {
      const prompts = readPresets();
      if (Object.hasOwn(prompts, argument)) {
        setDraft(prompts[argument]);
        requestAnimationFrame(() => draftRef.current?.focus());
        return;
      }
    }
    if (id === 'computer') {
      document.dispatchEvent(new Event('amadeus:operations'));
      return;
    }
    if (id === 'agents' || id === 'swarm') {
      if (selected && detail?.conversation.id === selected) setSwarmId(selected);
      else composeTask('swarm');
      return;
    }
    if (id === 'skills' || id === 'settings' || id === 'memory') {
      setPage(id);
      return;
    }
    if (id === 'automation') {
      setPage('background');
      return;
    }
    if (id === 'mcp') {
      setSettingsEntry('mcp');
      setPage('settings');
      return;
    }
    if (id === 'new') {
      void action(() => newChat(project?.id));
      return;
    }
    if (id === 'model' || id === 'permissions' || id === 'reasoning') {
      const trigger = document.querySelector<HTMLButtonElement>(
        '[data-command-control="' + id + '"]',
      );
      if (trigger && !trigger.disabled) trigger.click();
      else if (id === 'model') setPage('settings');
      else if (id === 'reasoning')
        notify(zh ? '当前模型没有可调整的推理档位。' : 'No adjustable reasoning levels.');
      else notify(zh ? '打开对话后才能调整权限。' : 'Open a chat to change permissions.');
      return;
    }
    if (
      ![
        'pin',
        'archive',
        'approve',
        'delete',
        'board',
        'fork',
        'context',
        'files',
        'copy',
      ].includes(id)
    ) {
      setLocalCommand({ id, argument, scope: selected });
      return;
    }
    if (!detail || detail.conversation.id !== selected) {
      notify(zh ? '请先打开对话。' : 'Open a chat first.');
      return;
    }
    if (id === 'pin' || id === 'archive') {
      const current = detail.conversation;
      const patch = id === 'pin' ? { pinned: !current.pinned } : { archived: !current.archived };
      if (id === 'archive' && running) {
        notify(zh ? '任务结束后可归档。' : 'Finish this turn before archiving.');
        return;
      }
      void action(async () => {
        await api('/conversations/' + current.id, patch, 'PATCH');
        await refresh();
        notify(
          id === 'pin'
            ? zh
              ? '已更新置顶状态'
              : 'Pin updated'
            : zh
              ? '已更新归档状态'
              : 'Archive updated',
        );
      });
      return;
    }
    if (id === 'approve') {
      const pending = detail.inputs?.find((x) => x.kind === 'approval' && x.status === 'pending');
      if (pending) jump(detail.conversation.id, pending.id);
      else if (heldInputs.length) openFollowup(heldInputs[0].id);
      else notify(zh ? '当前没有可复核的审批。' : 'No request is awaiting review.');
      return;
    }
    if (id === 'delete') {
      setDeleteTarget(detail.conversation);
      setDeleteTitle('');
      return;
    }
    if (id === 'copy') {
      const reply = lastReply(detail);
      if (!reply) notify(zh ? '没有可复制的完整答复。' : 'No complete answer yet.');
      else
        void action(async () => {
          if (await copy(String(reply.data.text || reply.data.content)))
            notify(zh ? '已复制答复' : 'Answer copied');
        });
      return;
    }
    if (id === 'board') {
      const board = primaryPlan(detail);
      if (board) {
        stick.current = false;
        inspectTaskBoard({ boardId: board.id });
      } else notify(zh ? '此对话暂无任务板。' : 'No board in this conversation.');
      return;
    }
    if (id === 'fork') {
      const last = detail.events
        .filter(
          (e) =>
            e.type === 'assistant.message' &&
            e.data.final &&
            !e.data.incomplete &&
            currentRuns.some((r) => r.id === e.runId && r.status === 'completed'),
        )
        .at(-1);
      if (!last || running) {
        notify(
          zh
            ? '请等待一轮任务完整结束后再创建分支。'
            : 'Wait for a completed turn before branching.',
        );
        return;
      }
      void action(async () => {
        if (!canNavigate()) return;
        const fork = await api('/conversations/' + selected + '/fork', { eventId: last.id });
        if (selectedRef.current === selected && pageRef.current === page)
          navigate('chat', fork.id, true);
        await refresh();
      });
      return;
    }
    if (id === 'context' || id === 'files') {
      setInspectorTab(id);
      setInspector(true);
    }
  }
  async function copyConversation(id: string) {
    if (copying) return;
    setCopying(id);
    try {
      const value = (await api('/conversations/' + id)) as ConversationDetail;
      const text = conversationMarkdown(
        value,
        state?.settings.agentName || 'Amadeus',
        language === 'zh',
      );
      if (await copy(text)) {
        notify(language === 'zh' ? '已复制整个对话' : 'Entire conversation copied');
      }
      setMenu(null);
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e));
    } finally {
      setCopying(null);
    }
  }
  function chatLink(c: any) {
    const active = state!.runs.some((r: any) => r.conversationId === c.id && !ended(r.status));
    return (
      <div
        key={c.id}
        className={'chat-link ' + (selected === c.id && page === 'chat' ? 'active' : '')}
        data-conversation-id={c.id}
      >
        <button
          className="chat-select"
          onClick={() => {
            if (!navigate('chat', c.id)) return;
            setMenu(null);
          }}
        >
          {active ? (
            <span className="working-dot" />
          ) : c.parentId ? (
            <GitBranch size={14} />
          ) : (
            <MessageSquare size={14} />
          )}
          <span>{c.title}</span>
          {c.pinned && <Pin size={12} />}
        </button>
        <button
          className="chat-more"
          aria-label={'Chat actions ' + c.title}
          onClick={() => setMenu(menu === c.id ? null : c.id)}
        >
          <MoreHorizontal size={15} />
        </button>
        {menu === c.id && (
          <div className="context-menu">
            <button disabled={copying !== null} onClick={() => void copyConversation(c.id)}>
              {copying === c.id
                ? language === 'zh'
                  ? '正在复制…'
                  : 'Copying…'
                : language === 'zh'
                  ? '复制整个对话'
                  : 'Copy entire conversation'}
            </button>
            <button
              onClick={() => {
                setDeleteTarget(c);
                setDeleteTitle('');
                setMenu(null);
              }}
            >
              {language === 'zh' ? '彻底删除对话…' : 'Permanently delete…'}
            </button>
            {[
              [
                t('rename'),
                async () => {
                  const title = prompt(t('name'), c.title);
                  if (title) await api('/conversations/' + c.id, { title }, 'PATCH');
                },
              ],
              [t('pin'), () => api('/conversations/' + c.id, { pinned: !c.pinned }, 'PATCH')],
              [
                c.archived ? t('restore') : t('archive'),
                () => api('/conversations/' + c.id, { archived: !c.archived }, 'PATCH'),
              ],
            ].map(([label, fn]: any) => (
              <button
                key={label}
                onClick={() =>
                  void action(async () => {
                    await fn();
                    setMenu(null);
                    await refresh();
                  })
                }
              >
                {label}
              </button>
            ))}
          </div>
        )}
      </div>
    );
  }
  const filtered =
    state?.conversations.filter(
      (c: any) =>
        (state.projects.some((p) => p.id === c.projectId && p.removedAt)
          ? archived
          : c.archived === archived) &&
        (c.title.toLowerCase().includes(query.toLowerCase()) ||
          state.projects.some(
            (p) => p.id === c.projectId && p.name.toLowerCase().includes(query.toLowerCase()),
          )) &&
        (!!query ||
          c.id === selected ||
          !state?.runs.some(
            (r) =>
              r.conversationId === c.id &&
              r.parentRunId &&
              state.runs.some((p) => p.id === r.parentRunId),
          )),
    ) || [];
  function timeline() {
    const all = focus?.events ?? detail?.events ?? [];
    const from = focus ? 0 : offset;
    const inputs = !focus
      ? (detail?.inputs ?? [])
      : focus.inputs.map((input) => detail?.inputs.find((live) => live.id === input.id) ?? input);
    const nodes: any[] = [];
    const shownChanges = new Set<string>();
    const blockedRestarts = new Set<string>();
    let activity: AgentEvent[] = [];
    const flush = () => {
      if (activity.length) {
        nodes.push(
          <Activity
            zh={language === 'zh'}
            key={'steps-' + activity[0].id}
            events={activity}
            t={t}
          />,
        );
        activity = [];
      }
    };
    const mediaAt = mediaTimeline(all);
    const finals = new Map(
      all
        .filter(
          (e) => e.runId && e.type === 'assistant.message' && e.data.final && !e.data.incomplete,
        )
        .map((e) => [e.runId, e.id]),
    );
    const complete = new Set(currentRuns.filter((r) => r.status === 'completed').map((r) => r.id));
    const labRuns = new Set(
      currentRuns
        .filter(
          (r) =>
            r.commandMode === 'lab' &&
            r.status === 'completed' &&
            !r.parentRunId &&
            !r.scheduledTaskId &&
            !r.controlTicket,
        )
        .map((r) => r.id),
    );
    const delivered = (id: string) => complete.has(id) && finals.has(id);
    const processOpen = (id: string) => processIsOpen(expandedProcesses[id], delivered(id));
    const lastByRun = new Map(all.filter((e) => e.runId).map((e) => [e.runId, e.id]));
    if (!focus && hasOlder)
      nodes.push(
        <button
          key="older"
          className="load-older"
          disabled={loadingOlder}
          ref={loadOlderButtonRef}
          onClick={loadOlder}
        >
          {language === 'zh' ? '加载更早的消息与执行记录' : 'Load earlier messages and activity'} ·{' '}
          {loadingOlder ? '…' : Math.max(0, starts.length - visibleTurns) || '…'}
        </button>,
      );
    const folded = collapsibleProcess(all, currentRuns, inputs);
    const processes = new Map<
      string,
      {
        index: number;
        segments: { index: number; first: number; nodes: any[] }[];
        events: AgentEvent[];
      }
    >();
    for (const e of all.slice(from)) {
      if (folded.has(e.id)) flush();
      const start = nodes.length;
      const restartNotice = swarmRestartNotice(e, language === 'zh');
      if (restartNotice && e.runId) {
        flush();
        blockedRestarts.add(e.runId);
        nodes.push(
          <div key={e.id} className="notice" role="status">
            {restartNotice}
            {selected && e.runId === run?.id && (
              <button type="button" onClick={() => setSwarmId(selected)}>
                {language === 'zh' ? '查看协作中心' : 'Open Swarm manager'}
              </button>
            )}
          </div>,
        );
      } else if (e.type === 'user.message' || e.type === 'assistant.message') {
        flush();
        nodes.push(
          <Message
            zh={language === 'zh'}
            key={e.id}
            event={e}
            labReport={
              !!e.runId &&
              labRuns.has(e.runId) &&
              conversation?.id === e.conversationId &&
              !!conversation?.projectId &&
              !conversation.archived &&
              !conversation.allowedTools &&
              conversation.permission !== 'read-only' &&
              !!state &&
              workspaceAllowed(state.settings.labWorkspacePolicy, 'export') &&
              !conversation.remoteChatOnly &&
              !conversation.remoteMemoryOnly &&
              !conversation.remoteSharedKnowledge &&
              !conversation.parentId &&
              !conversation.isolationId
            }
            onPreviewResult={(text) => {
              if (selectedRef.current !== selected) return false;
              if (draft.length + text.length + 2 > 100000) {
                notify(
                  language === 'zh'
                    ? '草稿过长，请分批发送结果。'
                    : 'Draft too long. Send results in smaller batches.',
                );
                return false;
              }
              setDraft((current) => current + (current ? '\n\n' : '') + text);
              draftRef.current?.focus();
              return true;
            }}
            t={t}
            notify={notify}
            completed={!e.runId || (complete.has(e.runId) && finals.get(e.runId) === e.id)}
            onBranch={(eventId) =>
              void action(async () => {
                if (!canNavigate()) return;
                const fork = await api('/conversations/' + selected + '/fork', { eventId });
                if (selectedRef.current === selected && pageRef.current === page)
                  navigate('chat', fork.id, true);
                await refresh();
                notify(
                  language === 'zh'
                    ? '已创建会话分支，仍共享项目文件。'
                    : 'Conversation branched. Project files are shared.',
                );
              })
            }
          />,
        );
        if (e.type === 'user.message' && !e.data.steering) {
          const timing = currentRuns.find((r) => r.id === e.runId);
          if (timing)
            nodes.push(<Elapsed key={'elapsed-' + e.id} run={timing} zh={language === 'zh'} />);
        }
      } else if (['media.attached', 'file.attached'].includes(e.type) && e.data.attachment) {
        flush();
        nodes.push(
          <div key={e.id} className="message-attachments">
            <AttachmentPreview attachment={e.data.attachment} />
          </div>,
        );
      } else if (e.type === 'media.updated') {
        const job = mediaAt.get(e.id);
        if (job) {
          flush();
          nodes.push(
            <MediaGallery
              key={'media-' + job.id}
              conversationId={selected}
              jobs={[job]}
              zh={language === 'zh'}
              onText={(text: string) => setDraft((d) => d + (d ? '\n' : '') + text)}
            />,
          );
        }
      } else if (e.type === 'file.changes-limited' || e.type === 'file.changed') {
        const key = e.runId || 'legacy';
        if (!shownChanges.has(key)) {
          flush();
          shownChanges.add(key);
          const changes = all.filter(
            (x: AgentEvent) =>
              (x.runId || 'legacy') === key &&
              ['file.changed', 'file.changes-limited'].includes(x.type),
          );
          nodes.push(<DiffGroup key={'changes-' + key} events={changes} zh={language === 'zh'} />);
        }
      } else if (e.type === 'input.requested') {
        flush();
        const input = inputs.find((q) => q.id === e.data.id) || e.data;
        nodes.push(
          <InputCard
            zh={language === 'zh'}
            key={e.id}
            input={input}
            followup={
              heldInputs.some((h) => h.id === input.id) ? () => openFollowup(input.id) : undefined
            }
            resume={send}
            t={t}
            notify={notify}
            refresh={async () => {
              if (focus) backToLatest();
              await load(selected!, true);
            }}
          />,
        );
      } else if (isProcessStep(e)) activity.push(e);
      else if (
        e.type === 'run.status' &&
        e.data.error &&
        // Keep specific errors and the team panel after a blocked restart.
        !(
          e.runId &&
          blockedRestarts.has(e.runId) &&
          e.data.error === 'The service restarted. Inspect unfinished operations before continuing.'
        )
      ) {
        flush();
        const deferred = /^Decisions deferred: (\d+)\./.exec(e.data.error);
        const openChecks = /Plan checks open: (\d+)\./.exec(e.data.error);
        const pausedPlan = /^Declared plan has unfinished tasks: /.test(e.data.error);
        const planNotice = pausedPlan || e.data.error.startsWith('计划已暂停。');
        nodes.push(
          <div key={e.id} className={deferred || planNotice ? 'notice' : 'notice error'}>
            {pausedPlan
              ? language === 'zh'
                ? '此轮暂停时仍有未完成或待核验的任务。可在任务板查看进度。'
                : 'This turn paused with unfinished work or verification due. See the task board for progress.'
              : deferred && language === 'zh'
                ? `${deferred[1]} 项操作已暂缓，均未执行。` +
                  (openChecks
                    ? `计划中另有 ${openChecks[1]} 项未完成或待核验。可指定跳过无关操作，继续剩余工作。`
                    : '请核对暂缓记录，按需补充要求。')
                : e.data.error}
            {deferred && e.runId === run?.id && heldInputs.length > 0 && (
              <button type="button" onClick={() => openFollowup()}>
                {language === 'zh' ? '处理暂缓事项' : 'Resolve deferred items'}
              </button>
            )}
          </div>,
        );
      }
      if (folded.has(e.id)) flush();
      if (folded.has(e.id) && e.runId) {
        const rendered = nodes.splice(start);
        if (rendered.length) {
          let group = processes.get(e.runId);
          if (!group) {
            group = { index: nodes.length, segments: [], events: [] };
            processes.set(e.runId, group);
            nodes.push(null);
          }
          let segment = group.segments.at(-1);
          if (!segment || nodes.length !== segment.index + 1) {
            segment = { index: nodes.length, first: e.id, nodes: [] };
            group.segments.push(segment);
            nodes.push(null);
          }
          if (processOpen(e.runId)) segment.nodes.push(...rendered);
          group.events.push(e);
        }
      }
      if (e.runId && lastByRun.get(e.runId) === e.id && detail) {
        flush();
        nodes.push(
          <TeamChat
            key={'team-' + e.runId}
            runId={e.runId}
            state={state!}
            detail={detail}
            zh={language === 'zh'}
            t={t}
            notify={notify}
          />,
        );
      }
    }
    flush();
    for (const [runId, group] of processes) {
      const partial =
        !from &&
        !!(focus ?? detail)?.hasOlderEvents &&
        all[0]?.runId === runId &&
        !all.some((e) => e.runId === runId && e.type === 'user.message' && !e.data.steering);
      const partialLabel = partial
        ? language === 'zh'
          ? ' · 部分已加载（可加载更早记录）'
          : ' · Partially loaded (earlier records available)'
        : '';
      const messages = group.events.filter((e) => e.type === 'assistant.message').length;
      const tools = group.events.filter((e) => e.type === 'tool.started').length;
      const count = group.events.length;
      const requests = group.events
        .filter((e) => e.type === 'input.requested')
        .map((e) => inputs.find((q) => q.id === e.data.id) || e.data);
      const pendingRequests = requests.filter((q) => q.status === 'pending').length;
      const approvalsOnly = requests.every(
        (q) => q.kind === 'approval' && q.payload?.action !== 'resolve-effect',
      );
      const approvalLabel =
        language === 'zh'
          ? `${requests.length ? ` · ${requests.length} ${approvalsOnly ? '次审批' : '项请求'}` : ''}${pendingRequests ? ` · ${pendingRequests} 待处理（展开处理）` : ''}`
          : `${requests.length ? ` · ${requests.length} ${approvalsOnly ? 'approvals' : 'requests'}` : ''}${pendingRequests ? ` · ${pendingRequests} pending (expand to review)` : ''}`;
      const open = processOpen(runId);
      const history = delivered(runId);
      for (const segment of group.segments) {
        const contents: any[] = [];
        // Coalesce adjacent steps once. Repeated array spreads are quadratic in long runs.
        for (let index = 0; index < segment.nodes.length; index++) {
          const node = segment.nodes[index];
          if (node.type === Activity) {
            const events = [...node.props.events];
            while (segment.nodes[index + 1]?.type === Activity)
              events.push(...segment.nodes[++index].props.events);
            contents.push(
              <Activity
                zh={language === 'zh'}
                key={node.key}
                events={events}
                t={t}
                quiet={history}
              />,
            );
          } else contents.push(node);
        }
        nodes[segment.index] = (
          <div
            key={'segment-' + runId + '-' + segment.first}
            id={'segment-' + runId + '-' + segment.first}
            className="process-segment"
            hidden={!open}
          >
            {open ? contents : null}
          </div>
        );
      }
      nodes[group.index] = (
        <ProcessHistory
          key={'process-' + runId}
          open={open}
          onChange={(open) => setExpandedProcesses((previous) => ({ ...previous, [runId]: open }))}
          controls={group.segments
            .map((segment) => 'segment-' + runId + '-' + segment.first)
            .join(' ')}
          label={
            (language === 'zh'
              ? `${history ? '此前过程' : '本轮过程'} · ${count} 条记录${messages ? ` · ${messages} 条模型回复` : ''}${tools ? ` · ${tools} 次工具调用` : ''}`
              : `${count} ${history ? 'previous events' : 'run events'}${messages ? ` · ${messages} assistant messages` : ''}${tools ? ` · ${tools} tool calls` : ''}`) +
            approvalLabel +
            partialLabel
          }
        />
      );
    }
    // Collapsed history presents the user's requests together. Expansion keeps
    // every event in its original slot; persisted chronology is never changed.
    for (const runId of processes.keys()) {
      if (!delivered(runId) || processOpen(runId)) continue;
      const slots = nodes.flatMap((node, index) =>
        node?.type === Message &&
        node.props.event?.type === 'user.message' &&
        node.props.event.runId === runId
          ? [index]
          : [],
      );
      if (slots.length < 2) continue;
      const messages = slots.map((index) => nodes[index]);
      for (const index of slots) nodes[index] = null;
      nodes[slots[0]] = (
        <div key={'users-' + runId} className="collapsed-user-messages">
          {messages}
        </div>
      );
    }
    return nodes;
  }
  useEffect(() => {
    if (!('amadeusDesktop' in window)) return;
    const shortcut = (event: KeyboardEvent) => {
      if (event.isComposing || event.altKey || !(event.ctrlKey || event.metaKey)) return;
      if (event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setSidebar(true);
        requestAnimationFrame(() =>
          document.querySelector<HTMLInputElement>('.sidebar .search input')?.focus(),
        );
      } else if (event.shiftKey && event.key.toLowerCase() === 'o' && state) {
        event.preventDefault();
        void action(() => newChat());
      }
    };
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  });
  const desktopCommand = useRef<(id: string) => void>(() => {});
  useEffect(() => {
    desktopCommand.current = (id) => {
      if (id.startsWith('open-conversation:') || id.startsWith('open-live:')) {
        const target = id.slice(id.indexOf(':') + 1);
        const openTarget = () => {
          navigate('chat', target);
          if (id.startsWith('open-live:'))
            requestAnimationFrame(() =>
              requestAnimationFrame(() => {
                if (selectedRef.current === target && pageRef.current === 'chat')
                  document.dispatchEvent(new Event('amadeus:operations'));
              }),
            );
        };
        const open = () => {
          if (state?.conversations.some((c) => c.id === target && !c.archived)) {
            openTarget();
            return true;
          }
          return false;
        };
        if (!open())
          void action(async () => {
            const { conversations } = await api<UiState>('/state?view=shell');
            if (
              conversations.some((c) => c.id === target && !c.archived) &&
              selectedRef.current === selected &&
              pageRef.current === page
            ) {
              openTarget();
              await refresh();
            } else notify(language === 'zh' ? '未找到可打开的对话。' : 'Conversation unavailable.');
          });
        return;
      }
      if (
        ['computer-stop', 'computer-stopped', 'stop-live', 'computer-assistant-close'].includes(id)
      )
        window.dispatchEvent(new Event('amadeus-stop-live'));
      if (id === 'computer-stopped') {
        notify(
          language === 'zh'
            ? '已处理接管请求，请核对已执行的操作。'
            : 'Takeover requested. Check actions already performed.',
        );
        void action(() => refresh());
        return;
      }
      if (id === 'computer-stop') {
        void action(async () => {
          const { stopped } = await api<{ stopped: number }>('/desktop/takeover', {});
          notify(
            language === 'zh'
              ? '已请求停止电脑任务 · ' + stopped
              : 'Desktop stop requests · ' + stopped,
          );
          await refresh();
        });
        return;
      }
      if (id === 'computer-assistant-open' || id === 'computer-assistant-close') {
        const open = id === 'computer-assistant-open';
        setAssistantOpen(open);
        if (open && page === 'chat') {
          setSidebar(false);
          command('computer');
        } else if (open)
          notify(
            language === 'zh' ? '请回到对话打开操作视图。' : 'Return to chat to open Operations.',
          );
        return;
      }
      if (id === 'sidebar') setSidebar((value) => !value);
      else if (id === 'search') {
        setSidebar(true);
        requestAnimationFrame(() =>
          document.querySelector<HTMLInputElement>('.sidebar .search input')?.focus(),
        );
      } else if (id === 'new-project') setProjectDialog(true);
      else if (id === 'new-chat' && state) void action(() => newChat());
      else if (
        [
          'settings',
          'knowledge',
          'memory',
          'chatConnections',
          'background',
          ...workspacePages,
        ].includes(id)
      )
        setPage(id);
    };
  });
  useEffect(() => {
    const desktop = (
      window as Window & {
        amadeusDesktop?: { onCommand?: (callback: (id: string) => void) => () => void };
      }
    ).amadeusDesktop;
    return desktop?.onCommand?.((id) => desktopCommand.current(id));
  }, []);

  if (!state)
    return (
      <div className="loading" role="status">
        <span className="boot-spinner" aria-hidden="true" />
        <p>{language === 'zh' ? '正在打开 Amadeus…' : 'Opening Amadeus…'}</p>
        <p>
          {language === 'zh'
            ? '正在连接并加载工作空间，请稍候，无需重复启动'
            : 'Connecting and loading your workspace. No need to launch again.'}
        </p>
        {toast && <p role="alert">{toast}</p>}
        <button onClick={() => reconnect.current()}>
          {language === 'zh' ? '重试连接' : 'Retry connection'}
        </button>
      </div>
    );
  const workspace = (
    <div className={'app ' + (!sidebar ? 'no-sidebar' : '')}>
      {'amadeusDesktop' in window && (
        <div className="desktop-titlebar">
          <span>Amadeus</span>
          <nav className="desktop-menus" aria-label="Application menus">
            {['File', 'Edit', 'View', 'Go', 'Help'].map((label) => (
              <button
                key={label}
                aria-haspopup="menu"
                onClick={() => {
                  (
                    window as Window & { amadeusDesktop?: { openMenu?: (label: string) => void } }
                  ).amadeusDesktop?.openMenu?.(label);
                }}
              >
                {label}
              </button>
            ))}
          </nav>
          <span className="desktop-titlebar-hint">
            {language === 'zh'
              ? '关闭窗口后，任务继续运行'
              : 'Tasks keep running when you close the window'}
          </span>
        </div>
      )}
      <div className="live-toolbar" inert={drawerOpen}>
        {assistantOpen && (
          <button
            type="button"
            className="assistant-restore"
            title="Ctrl+Alt+Shift+A"
            onClick={() => void changeAssistant(false)}
          >
            {language === 'zh' ? '还原窗口' : 'Restore'}
          </button>
        )}
        <DisplaySettings zh={language === 'zh'} />
        {displayOptions.pet && (
          <button
            type="button"
            className="activity-pet"
            onClick={() => displayOption('pet', false)}
            title={language === 'zh' ? '点击隐藏伙伴' : 'Hide companion'}
          >
            {running ? '(•̀ᴗ•́)و' : '(ᵕᴗᵕ)'}
          </button>
        )}
        {displayOptions.statusline && (
          <span className="status-detail">
            {profile?.name} ·{' '}
            {((totalUsage?.inputTokens || 0) + (totalUsage?.outputTokens || 0)).toLocaleString()}{' '}
            tokens
          </span>
        )}
        <span role="status">
          {language === 'zh'
            ? { Connected: '已连接', Connecting: '连接中' }[connection] || connection
            : connection}
        </span>
        {connection !== 'Connected' && (
          <button onClick={() => reconnect.current()}>
            {language === 'zh' ? '重新连接' : 'Reconnect'}
          </button>
        )}
        <Attention
          items={(state as any).pendingInputs || []}
          onSelect={jump}
          zh={language === 'zh'}
        />
      </div>
      {drawerOpen && (
        <div className="drawer-shade" aria-hidden="true" onClick={() => setSidebar(false)} />
      )}
      {sidebar && (
        <Sidebar
          drawerOpen={drawerOpen}
          selected={selected || ''}
          editProject={(p) => {
            setEditingProject(p);
            setProjectName(p.name);
            setProjectFolders(p.folders.join('\n'));
            setProjectDialog(true);
          }}
          {...{
            t,
            state,
            setSidebar,
            action,
            newChat,
            query,
            setQuery,
            setProjectDialog: (value) => {
              setEditingProject(null);
              setProjectName('');
              setProjectFolders('');
              setProjectDialog(value);
            },
            archived,
            setArchived,
            filtered,
            chatLink,
            page,
            setPage,
            language,
            setLanguage,
            theme,
            setTheme,
          }}
        />
      )}
      <main className="main" inert={drawerOpen}>
        <header className="topbar">
          <div className="row minzero">
            {!sidebar && (
              <button
                ref={opener}
                className="icon"
                aria-label={language === 'zh' ? '展开侧栏' : 'Open sidebar'}
                aria-controls="workspace-sidebar"
                aria-expanded={sidebar}
                onClick={() => setSidebar(true)}
              >
                <PanelLeft size={18} />
              </button>
            )}
            <span className="breadcrumb">
              {page === 'chat'
                ? project?.name || t('general')
                : (() => {
                    const item = workspaceNavigation.find((item) => item.id === page);
                    return item ? (language === 'zh' ? item.zh : item.en) : t(page);
                  })()}
            </span>
            <span className="slash">/</span>
            <strong className="truncate">
              {page === 'chat' ? conversation?.title || t('newChat') : agentName}
            </strong>
          </div>
          {page === 'chat' && (
            <div className="row">
              <select
                className="jump-select"
                aria-label={language === 'zh' ? '跳转到对话轮次' : 'Jump to turn'}
                value=""
                onChange={(e) => {
                  if (!e.target.value) return;
                  stick.current = false;
                  setAnchor('run-' + e.target.value);
                }}
              >
                <option value="">{language === 'zh' ? '↳ 轮次' : '↳ Turns'}</option>
                {turnChoices.map(({ run: entry, title }, i: number) => (
                  <option key={entry.id} value={entry.id}>
                    {i + 1} · {title}
                  </option>
                ))}
              </select>
              <button
                className={'icon ' + (inspector ? 'selected' : '')}
                title={t('details')}
                onClick={() => setInspector(!inspector)}
              >
                <SlidersHorizontal size={18} />
              </button>
            </div>
          )}
        </header>
        {project?.removedAt && (
          <div className="workspace-removed-notice" role="status">
            <span>
              {language === 'zh'
                ? '此工作区已移除，历史记录保留。恢复后才能继续任务。'
                : 'This workspace was removed. History is retained; restore it to continue tasks.'}
            </span>
            <button
              onClick={() => {
                setEditingProject(project);
                setProjectName(project.name);
                setProjectFolders(project.folders.join('\n'));
                setProjectDialog(true);
              }}
            >
              {language === 'zh' ? '恢复项目' : 'Restore project'}
            </button>
          </div>
        )}
        {page === 'chat' && conversation && (
          <ConversationStatus
            id={conversation.id}
            contextKey={JSON.stringify([
              run?.id,
              conversation.profileId,
              state.settings.editVersion,
            ])}
            live={!!running}
            status={run?.status || 'ready'}
            project={project}
            isolated={!!conversation.isolationId}
            zh={language === 'zh'}
            open={(tab) => {
              setInspectorTab(tab);
              setInspector(true);
            }}
          />
        )}
        {page === 'personal' ? (
          <div className="page-scroll">
            <Suspense
              fallback={<p role="status">{language === 'zh' ? '正在加载…' : 'Loading…'}</p>}
            >
              <PersonalPage
                state={state}
                zh={language === 'zh'}
                notify={notify}
                openChat={(id) => {
                  navigate('chat', id);
                }}
              />
            </Suspense>
          </div>
        ) : workspacePages.has(page) ? (
          <div className="page-scroll">
            <Suspense
              fallback={<p role="status">{language === 'zh' ? '正在加载…' : 'Loading…'}</p>}
            >
              <WorkspacePage
                page={page}
                state={state}
                zh={language === 'zh'}
                navigate={setPage}
                createProject={() => setProjectDialog(true)}
                openProject={(id) => void action(() => newChat(id))}
                review={(id) =>
                  void action(async () => {
                    const chat = await newChat(id);
                    const prompt =
                      language === 'zh'
                        ? '请审查当前项目的未提交改动。先确认工作区与差异范围，再检查正确性、回归和安全问题。给出有证据的发现、文件位置、影响与验证建议；如果没有发现也明确说明。不要修改文件或提交代码。'
                        : 'Review the uncommitted changes in this project. Confirm the workspace and diff scope first. Check correctness, regressions and security. Report evidence, file locations, impact and verification suggestions. Explicitly state if no issues are found. Do not edit files or commit code.';
                    composer.saveDraft(chat, prompt);
                  })
                }
              />
            </Suspense>
          </div>
        ) : page === 'background' ? (
          <div className="page-scroll">
            <Suspense
              fallback={<p role="status">{language === 'zh' ? '正在加载…' : 'Loading…'}</p>}
            >
              <BackgroundPage
                state={state}
                zh={language === 'zh'}
                notify={notify}
                openConversation={(id: string) => {
                  if (!navigate('chat', id)) return;
                  void refresh();
                }}
              />
            </Suspense>
          </div>
        ) : page === 'chatConnections' ? (
          <div className="page-scroll">
            <Suspense fallback={<p>Loading…</p>}>
              <ChatConnectionsPage
                conversations={state.conversations}
                zh={language === 'zh'}
                notify={notify}
                openConversation={(id) => {
                  if (!navigate('chat', id)) return;
                  void refresh();
                }}
              />
            </Suspense>
          </div>
        ) : page === 'settings' ? (
          <div className="page-scroll">
            <Suspense
              fallback={<p role="status">{language === 'zh' ? '正在加载…' : 'Loading…'}</p>}
            >
              <SettingsPage
                initialSection={settingsEntry}
                language={language}
                build={state.serviceBuild}
                settings={state.settings}
                t={t}
                refresh={refresh}
                notify={notify}
              />
            </Suspense>
          </div>
        ) : page !== 'chat' ? (
          <div className="page-scroll">
            <Suspense
              fallback={<p role="status">{language === 'zh' ? '正在加载…' : 'Loading…'}</p>}
            >
              <Library
                zh={language === 'zh'}
                page={page}
                state={state}
                selected={selected}
                t={t}
                refresh={refresh}
                notify={notify}
              />
            </Suspense>
          </div>
        ) : (
          <WorkbenchProvider
            key={selected || 'none'}
            tools={{
              onCompose: composeTask,
              onSwarm: () => command('agents'),
              onSettings: () => command('mcp'),
              workers: descendants.filter((r) => r.id !== run?.id && !ended(r.status)).length,
              adapters: state.settings.mcp || [],
              desktop: state.settings.desktopAvailable
                ? {
                    preferences: state.settings.desktopAssistant,
                    profileId:
                      conversation &&
                      !conversation.remoteSharedKnowledge &&
                      !conversation.parentId &&
                      !conversation.archived &&
                      !conversation.remoteChatOnly &&
                      !conversation.remoteMemoryOnly &&
                      !conversation.isolationId
                        ? conversation.profileId
                        : undefined,
                    modelLabel: state.settings.profiles.find(
                      (p) => p.id === conversation?.profileId,
                    )?.model,
                    version: state.settings.editVersion,
                    compact: assistantOpen,
                    pinned: desktopBridge?.setAssistantOpen ? changeAssistant : undefined,
                    conversationId: conversation?.id,
                    transcriptionId: state.settings.media?.transcriptionId,
                    canDraft:
                      !!conversation &&
                      !conversation.archived &&
                      !conversation.isolationId &&
                      !conversation.remoteChatOnly &&
                      !conversation.remoteMemoryOnly &&
                      !composer.sending,
                    vision: !!state.settings.profiles.find(
                      (p) =>
                        p.id ===
                        (run && running
                          ? run.profileId
                          : conversation?.profileId || state.settings.defaultProfileId),
                    )?.vision,
                    append: (text) => setDraft((d) => d + (d ? '\n' : '') + text),
                    save: async (desktopAssistant, version) => {
                      await api('/settings', { desktopAssistant }, 'PATCH', {
                        'If-Match': '"' + version + '"',
                      });
                      await refresh();
                    },
                  }
                : undefined,
              run,
              active: !!running,
              canAttach:
                !!selected &&
                conversation?.id === selected &&
                !conversation.archived &&
                !conversation.remoteChatOnly &&
                !conversation.remoteMemoryOnly &&
                !conversation.isolationId &&
                !composer.uploading &&
                !composer.sending &&
                !composer.pending,
              onAttach: (file) => composer.addFiles([file]),
              notify,
              onTakeover: async () => {
                if (run && running) {
                  await api('/runs/' + run.id + '/stop', {});
                  await refresh();
                }
              },
            }}
            events={detail?.events || []}
            zh={language === 'zh'}
          >
            <div className="chat-layout">
              <div className="chat-main">
                <div
                  className="conversation-scroll"
                  ref={scroll}
                  onScroll={() => {
                    const el = scroll.current!;
                    stick.current =
                      !focus && el.scrollHeight - el.scrollTop - el.clientHeight < 130;
                  }}
                >
                  <div className="conversation-width">
                    {focus && (
                      <nav
                        className="event-window-nav"
                        aria-label={language === 'zh' ? '历史定位' : 'History window'}
                      >
                        <span>{language === 'zh' ? '历史片段' : 'History window'}</span>
                        {focus.hasOlderEvents && (
                          <button
                            disabled={!!anchor}
                            onClick={() => setAnchor('previous-' + focus.events[0].id)}
                          >
                            {language === 'zh' ? '更早' : 'Earlier'}
                          </button>
                        )}
                        {focus.hasNewerEvents && (
                          <button
                            disabled={!!anchor}
                            onClick={() => setAnchor('next-' + focus.events.at(-1)!.id)}
                          >
                            {language === 'zh' ? '更晚' : 'Later'}
                          </button>
                        )}
                        <button onClick={backToLatest}>
                          {language === 'zh' ? '回到最新' : 'Back to latest'}
                        </button>
                      </nav>
                    )}
                    {!detail?.events.length ? (
                      <ChatWelcome
                        zh={language === 'zh'}
                        t={t}
                        configured={!!state.settings.profiles.length}
                        configure={() => setPage('settings')}
                        insert={(text) => {
                          setDraft((current) => (current ? current + '\n' + text : text));
                          draftRef.current?.focus();
                        }}
                      />
                    ) : (
                      timeline()
                    )}
                    {focus && (
                      <button className="load-older" onClick={backToLatest}>
                        {language === 'zh'
                          ? '历史片段结束 · 返回最新对话'
                          : 'End of excerpt · Back to latest'}
                      </button>
                    )}
                    {heldInputs.length > 0 && run && selected && (
                      <DeferredFollowup
                        key={'deferred:' + run.id}
                        inputs={heldInputs}
                        zh={language === 'zh'}
                        onSubmit={async (decisions) => {
                          if (selectedRef.current !== selected)
                            throw new Error(
                              language === 'zh'
                                ? '对话已切换，请重新核对。'
                                : 'Conversation changed.',
                            );
                          await api(
                            '/conversations/' + encodeURIComponent(selected) + '/deferred-followup',
                            { runId: run.id, decisions, language: language === 'zh' ? 'zh' : 'en' },
                          );
                          if (selectedRef.current === selected) stick.current = true;
                          await Promise.all([load(selected, true), refresh()]).catch((e) =>
                            notify(e.message),
                          );
                        }}
                      />
                    )}
                    {Object.entries(streams).map(
                      ([key, s]: any) =>
                        s.conversationId === selected &&
                        s.text && (
                          <article className="message assistant streaming" key={key}>
                            <div className="message-heading">
                              <span className="avatar">
                                <Sparkles size={15} />
                              </span>
                              <strong>{t('Amadeus')}</strong>
                              <span className="working-dot" />
                            </div>
                            <div className="message-body">
                              <Markdown
                                text={s.text}
                                live
                                interaction={{ zh: language === 'zh' }}
                              />
                            </div>
                          </article>
                        ),
                    )}
                    {run?.status === 'running' && selected && (
                      <InferenceNotice
                        feed={inference}
                        runId={run.id}
                        conversationId={selected}
                        zh={language === 'zh'}
                      />
                    )}
                    {detail?.teamSpace && (
                      <details className="team-panel">
                        <summary>
                          {language === 'zh' ? '团队运行状态' : 'Team lifecycle'} ·{' '}
                          {detail.teamSpace.mode} · {detail.teamSpace.status}
                        </summary>
                        {detail.teamSpace.selection && (
                          <p>
                            {language === 'zh' ? '组织方式选择：' : 'Organization choice: '}
                            {detail.teamSpace.selection.reason}
                          </p>
                        )}
                        {detail.teamSpace.status === 'active' && (
                          <button
                            onClick={() =>
                              void action(() =>
                                api('/runs/' + detail.teamSpace!.id + '/stop-team', {}),
                              )
                            }
                          >
                            {language === 'zh' ? '停止整个团队' : 'Stop entire team'}
                          </button>
                        )}
                        <TeamManagement
                          team={detail.teamSpace}
                          members={detail.teamMembers}
                          zh={language === 'zh'}
                          onTransfer={(role, targetRunId) =>
                            void action(() =>
                              api('/runs/' + detail.teamSpace!.id + '/team-role', {
                                role,
                                targetRunId,
                                revision: detail.teamSpace!.revision,
                              }),
                            )
                          }
                        />
                        {detail.teamScheduling?.enabled && (
                          <div className="notice">
                            {language === 'zh'
                              ? '调度 · 每人负载上限'
                              : 'Scheduling · Maximum load'}{' '}
                            {detail.teamScheduling.maxLoad}
                            {detail.teamScheduling.loads?.map((m) => (
                              <div key={m.runId}>
                                {m.runId.slice(0, 8)} · {m.load}/{detail.teamScheduling!.maxLoad}
                              </div>
                            ))}
                            {detail.teamScheduling.blocked?.map((b) => (
                              <div key={b.taskId}>
                                {b.taskId}: {b.reason}
                              </div>
                            ))}
                          </div>
                        )}
                        {detail.teamSpace.mode === 'creative' && (
                          <div>
                            {language === 'zh'
                              ? '每成员最多可发送的团队消息数（不是辩论轮次）：'
                              : 'Discussion message limit per member: '}
                            {detail.teamSpace.maxMessages === 0
                              ? language !== 'zh'
                                ? 'Unlimited'
                                : '不限'
                              : detail.teamSpace.maxMessages}
                            <form
                              key={detail.teamSpace.id + ':' + detail.teamSpace.maxMessages}
                              onSubmit={(e) => {
                                e.preventDefault();
                                const data = new FormData(e.currentTarget);
                                void action(() =>
                                  api('/runs/' + detail.teamSpace!.id + '/team-discussion-limit', {
                                    maxMessages: Number(data.get('maxMessages')),
                                  }),
                                );
                              }}
                            >
                              <input
                                aria-label={
                                  language === 'zh' ? '每成员讨论消息预算' : 'Messages per member'
                                }
                                name="maxMessages"
                                type="number"
                                min="0"
                                max="1000"
                                defaultValue={detail.teamSpace.maxMessages}
                              />
                              <button type="submit">
                                {language === 'zh' ? '保存讨论额度' : 'Save discussion budget'}
                              </button>
                            </form>
                            {detail.teamSpace.discussionBudget && (
                              <span>
                                {language === 'zh'
                                  ? ' · 当前成员已用 / 剩余：'
                                  : ' · Current member used / remaining: '}
                                {detail.teamSpace.discussionBudget.used} /{' '}
                                {detail.teamSpace.discussionBudget.remaining}
                              </span>
                            )}
                            <br />
                            {detail.teamSpace.autoEnroll
                              ? language === 'zh'
                                ? '本团队自动纳入后续成员'
                                : 'This team automatically enrolls new members'
                              : language === 'zh'
                                ? '本团队使用固定成员名单'
                                : 'This team uses a fixed roster'}
                          </div>
                        )}
                        {detail.teamSpace.blockers.map((b) => (
                          <p key={b}>{b}</p>
                        ))}
                      </details>
                    )}
                    {detail && selected && (
                      <TaskBoardPanel
                        key={selected}
                        detail={detail}
                        language={language}
                        disabled={!!running || !run || heldInputs.length > 0}
                        onRecheck={async (runId, automatic, revision, supplement) => {
                          if (
                            selectedRef.current !== selected ||
                            detail.conversation.id !== selected
                          )
                            return;
                          const result = await api(
                            '/conversations/' + encodeURIComponent(selected) + '/recheck-board',
                            {
                              runId,
                              automatic,
                              revision,
                              ...(!automatic && supplement === true ? { supplement: true } : {}),
                            },
                          );
                          if (result.changed && selectedRef.current === selected)
                            await load(selected, true);
                          return result;
                        }}
                        onModelReviewChange={async (
                          runId,
                          enabled,
                          revision,
                          shareProjectChecks,
                        ) => {
                          if (
                            selectedRef.current !== selected ||
                            detail.conversation.id !== selected
                          )
                            return;
                          const result = await api(
                            '/conversations/' +
                              encodeURIComponent(selected) +
                              '/board-review-preference',
                            {
                              runId,
                              enabled,
                              revision,
                              ...(shareProjectChecks !== undefined ? { shareProjectChecks } : {}),
                            },
                          );
                          if (selectedRef.current === selected) await load(selected, true);
                          return result;
                        }}
                        onContinue={async (runId, revision) => {
                          if (selectedRef.current !== selected || !run)
                            throw new Error(
                              language === 'zh'
                                ? '对话已切换，请重新核对。'
                                : 'Conversation changed.',
                            );
                          await api(
                            '/conversations/' + encodeURIComponent(selected) + '/continue-board',
                            {
                              runId,
                              revision,
                              latestRunId: run.id,
                              language: language === 'zh' ? 'zh' : 'en',
                            },
                          );
                          if (selectedRef.current === selected) stick.current = true;
                          await Promise.all([load(selected, true), refresh()]).catch((e) =>
                            notify(e.message),
                          );
                        }}
                      />
                    )}
                    {!!detail?.unknownEffects.length && (
                      <details className="notice recovery-card" key={'recovery:' + selected}>
                        <summary>
                          {[
                            pendingChecks > 0 &&
                              (language === 'zh'
                                ? `结果待核对的操作 · ${pendingChecks}`
                                : `Operations awaiting verification · ${pendingChecks}`),
                            waitingJobs > 0 &&
                              (language === 'zh'
                                ? `后台执行中 ${waitingJobs}`
                                : `Running ${waitingJobs}`),
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </summary>
                        <p>
                          {language === 'zh'
                            ? '可以继续对话。自动核对只检查现有结果，不会重跑操作。任务结束后仍无法判断时，可在下方记录人工核对结果。'
                            : 'You can continue chatting. Automatic checks inspect existing results without rerunning operations. If the result is still unclear after the task ends, record your findings below.'}
                        </p>
                        <button
                          onClick={() =>
                            void action(async () => {
                              const result = await api(
                                '/conversations/' + selected + '/recovery/check',
                                {},
                              );
                              await load(selected!);
                              const waiting = result.unresolved.filter(
                                (item: any) => item.waitingFor,
                              ).length;
                              const unknown = result.unresolved.length - waiting;
                              notify(
                                language === 'zh'
                                  ? `本次已核对 ${result.resolved.length} 项，仍待核对 ${unknown} 项，后台执行中 ${waiting} 项。`
                                  : `Verified ${result.resolved.length} operations. ${unknown} still pending, ${waiting} running.`,
                              );
                            })
                          }
                        >
                          {language === 'zh'
                            ? '自动核对现有结果'
                            : 'Check existing results automatically'}
                        </button>
                        {detail.unknownEffects.map((effect) => (
                          <InterruptedOperation
                            key={effect.id}
                            effect={effect}
                            zh={language === 'zh'}
                            running={!!running}
                            onDecision={(decision, note) =>
                              action(async () => {
                                await api(
                                  '/effects/' + encodeURIComponent(effect.id) + '/' + decision,
                                  note ? { note } : {},
                                );
                                await load(selected!);
                              })
                            }
                          />
                        ))}
                      </details>
                    )}
                    {run?.status === 'running' && (
                      <ModelRetryNotice
                        zh={language === 'zh'}
                        event={all.findLast(
                          (e) =>
                            e.runId === run.id &&
                            (e.type === 'model.started' ||
                              e.type === 'model.reconnecting' ||
                              e.type === 'plan.resumed'),
                        )}
                      />
                    )}
                    {run && !running && (
                      <div className={'run-result ' + run.status}>
                        <span className="dot" />
                        {run.status}
                        <span
                          title={t(
                            'Estimates use configured or dated official rates; not a provider bill. Based on request time and verified calendar.',
                          )}
                        >
                          {totalUsage!.modelCalls} model calls · parent + children
                        </span>
                        <span>
                          {totalUsage!.usageComplete === false &&
                          totalUsage!.inputTokens + totalUsage!.outputTokens === 0
                            ? language === 'zh'
                              ? '用量未报告'
                              : 'Usage not reported'
                            : `${(totalUsage!.inputTokens + totalUsage!.outputTokens).toLocaleString()} tokens${totalUsage!.usageComplete === false ? (language === 'zh' ? '（已报告部分）' : ' (reported portion)') : ''}`}
                        </span>
                        <span>
                          {totalUsage!.estimatedUsd === null
                            ? t('Cost unavailable: missing price or usage')
                            : '~$' + totalUsage!.estimatedUsd!.toFixed(5)}
                        </span>
                        <span>
                          {t('Input')}{' '}
                          {totalUsage!.usageComplete === false &&
                          totalUsage!.inputTokens + totalUsage!.outputTokens === 0
                            ? '—'
                            : totalUsage!.inputTokens.toLocaleString()}{' '}
                          · {t('Output')}{' '}
                          {totalUsage!.usageComplete === false &&
                          totalUsage!.inputTokens + totalUsage!.outputTokens === 0
                            ? '—'
                            : totalUsage!.outputTokens.toLocaleString()}
                        </span>
                        <span>
                          {totalUsage!.usageComplete &&
                          totalUsage!.inputTokens > 0 &&
                          totalUsage!.cachedTokens > 0
                            ? `${t('Recorded cache hit')} ${(Math.min(1, totalUsage!.cachedTokens / totalUsage!.inputTokens) * 100).toFixed(1)}% (${totalUsage!.cachedTokens.toLocaleString()})`
                            : t('Cache usage unavailable or zero')}
                        </span>
                        <span>
                          {totalUsage!.priceBands.map((b) => t('Rate: ' + b)).join(' / ')}
                        </span>
                        {totalUsage!.usageComplete === false && (
                          <span
                            title={
                              language === 'zh'
                                ? '未报告不代表零费用；已收到的用量仍保留，不会为补用量重放请求。'
                                : 'Missing usage does not mean zero cost. Received counters are retained; requests are not replayed for accounting.'
                            }
                          >
                            {t('Usage incomplete')}
                            {Object.entries(totalUsage!.unreportedUsageReasons || {}).map(
                              ([reason, count]) => {
                                const labels: Record<string, string> =
                                  language === 'zh'
                                    ? {
                                        STREAM_INTERRUPTED: '流式中断',
                                        CONNECTION_FAILED: '连接失败',
                                        REQUEST_FAILED: '请求失败',
                                        PROVIDER_OMITTED_USAGE: '服务商未返回完整用量',
                                      }
                                    : {
                                        STREAM_INTERRUPTED: 'Stream interrupted',
                                        CONNECTION_FAILED: 'Connection failed',
                                        REQUEST_FAILED: 'Request failed',
                                        PROVIDER_OMITTED_USAGE: 'Provider omitted complete usage',
                                      };
                                return (
                                  <span key={reason}>
                                    {' '}
                                    · {labels[reason] ||
                                      reason.replace('MODEL_HTTP_', 'HTTP ')} × {count}
                                  </span>
                                );
                              },
                            )}
                          </span>
                        )}
                      </div>
                    )}
                    {run && selected && detail && !focus && (
                      <DeliverySummary
                        key={run.id}
                        run={run}
                        detail={detail}
                        zh={language === 'zh'}
                        locate={setAnchor}
                        feedback={(text) => {
                          setDraft((value) => value + (value ? '\n' : '') + text);
                          requestAnimationFrame(() => draftRef.current?.focus());
                        }}
                      />
                    )}
                    {run && selected && !focus && (
                      <RunReceipt
                        key={'receipt:' + run.id}
                        runId={run.id}
                        conversationId={selected}
                        zh={language === 'zh'}
                      />
                    )}
                    {conversation && !conversation.parentId && !conversation.isolationId && (
                      <ConversationSchedules
                        key={'schedules:' + conversation.id}
                        conversationId={conversation.id}
                        state={state}
                        zh={language === 'zh'}
                        notify={notify}
                        openConversation={(id: string) => {
                          if (!navigate('chat', id)) return;
                          void refresh();
                        }}
                      />
                    )}
                    <div ref={bottom} />
                  </div>
                </div>
                <>
                  <Composer
                    onCommand={command}
                    zh={language === 'zh'}
                    onConfigureModels={() => setPage('settings')}
                    {...composer}
                    ready={!selected || detail?.conversation.id === selected}
                    {...{
                      run,
                      running,
                      detail,
                      drag,
                      setDrag,
                      action,
                      draftRef,
                      upload,
                      profile,
                      state,
                      conversation,
                      update,
                      project,
                      t,
                      stick,
                      bottom,
                    }}
                  />
                </>
              </div>
              {inspector && (
                <Inspector
                  zh={language === 'zh'}
                  {...{
                    t,
                    setInspector,
                    tab: inspectorTab,
                    setTab: setInspectorTab,
                    conversation,
                    running,
                    state,
                    action,
                    update,
                    project,
                    run: totalUsage,
                  }}
                />
              )}
            </div>
          </WorkbenchProvider>
        )}
      </main>
      {swarmId && selected === swarmId && detail?.conversation.id === swarmId && (
        <SwarmPanel
          key={swarmId}
          state={state}
          detail={detail}
          runId={run?.id}
          zh={language === 'zh'}
          notify={notify}
          t={t}
          onClose={() => setSwarmId(undefined)}
          onCompose={() => composeTask('swarm')}
        />
      )}
      {localCommand && localCommand.scope === selected && page === 'chat' && (
        <CommandActions
          key={selected || 'blank'}
          command={localCommand}
          state={state}
          detail={detail}
          zh={language === 'zh'}
          dismiss={() => setLocalCommand(undefined)}
          display={displayOption}
          refresh={refresh}
          draft={(text) => {
            setDraft((d) => d + (d ? ' ' : '') + text);
            requestAnimationFrame(() => draftRef.current?.focus());
          }}
          navigate={(id) => navigate('chat', id)}
          start={(id) => newChat(id)}
        />
      )}
      {deleteTarget && (
        <Modal
          labelledBy="delete-chat-title"
          onDismiss={() => {
            if (!deleting) setDeleteTarget(null);
          }}
        >
          <h2 id="delete-chat-title">
            {language === 'zh' ? '彻底删除对话？' : 'Permanently delete conversation?'}
          </h2>
          <p>
            {language === 'zh'
              ? '将删除此对话及其子 Agent 的消息、运行记录和专属附件/产物，无法在应用内恢复。独立分支、已保存的长期记忆和项目磁盘文件保留。运行中的任务需先停止。'
              : 'Deletes this conversation, its agent children, messages, run records and exclusive attachments/artifacts. This cannot be undone in the app. Independent branches, saved memories and project files are retained. Stop running tasks first.'}
          </p>
          <label>
            {language === 'zh'
              ? '输入完整对话标题确认：'
              : 'Type the exact conversation title to confirm:'}
            <strong>{deleteTarget.title}</strong>
            <input
              autoFocus
              disabled={deleting}
              value={deleteTitle}
              onChange={(e) => setDeleteTitle(e.target.value)}
            />
          </label>
          <div className="row end">
            <button disabled={deleting} onClick={() => setDeleteTarget(null)}>
              {t('cancel')}
            </button>
            <button
              disabled={deleting || deleteTitle !== deleteTarget.title}
              onClick={() =>
                void action(async () => {
                  const parentIds = new Map(state.conversations.map((c) => [c.id, c.parentId]));
                  for (let id = selected; id; id = parentIds.get(id) || null) {
                    if (deleteTarget.id === id && !canNavigate()) return;
                    parentIds.delete(id);
                  }
                  setDeleting(true);
                  try {
                    const result = await api(
                      '/conversations/' + deleteTarget.id,
                      { confirmTitle: deleteTitle, permanent: true },
                      'DELETE',
                    );
                    for (const id of result.deleted) {
                      invalidateConversation(id);
                      composer.clearConversation(id);
                    }
                    if (result.cleanupPending)
                      notify(
                        language === 'zh'
                          ? '对话已删除，部分文件仍被占用，服务重启后将重试清理。'
                          : 'Conversation deleted. Some files are still in use. Cleanup will retry when the service restarts.',
                      );
                    if (selected && result.deleted.includes(selected)) {
                      navigate(page, null, true);
                      setDetail(null);
                      localStorage.removeItem('agentdemo.chat');
                    }
                    setDeleteTarget(null);
                    await refresh();
                  } finally {
                    setDeleting(false);
                  }
                })
              }
            >
              {deleting
                ? language === 'zh'
                  ? '正在删除…'
                  : 'Deleting…'
                : language === 'zh'
                  ? '确认彻底删除'
                  : 'Delete permanently'}
            </button>
          </div>
        </Modal>
      )}
      {projectDialog && (
        <ProjectDialog
          project={editingProject}
          onSaved={refresh}
          {...{
            t,
            setProjectDialog,
            projectName,
            setProjectName,
            projectFolders,
            setProjectFolders,
            language,
            action,
            newChat,
          }}
        />
      )}
      {copyFallback}
      {toast && (
        <div
          className="toast"
          role="status"
          onMouseEnter={clearToastTimer}
          onMouseLeave={scheduleToastDismissal}
          onFocus={clearToastTimer}
          onBlur={scheduleToastDismissal}
        >
          <span>{toast}</span>
          <button onClick={() => setToast('')}>
            <X size={15} />
          </button>
        </div>
      )}
    </div>
  );
  return (
    <MediaViewerProvider zh={language === 'zh'} events={detail?.events}>
      {workspace}
    </MediaViewerProvider>
  );
}
