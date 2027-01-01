import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  ArrowUpRight,
  ChevronRight,
  MessageCircle,
  MessagesSquare,
  PanelRightClose,
  Plus,
  Search,
  Sparkles,
  Square,
  X,
} from 'lucide-react';
import { RunReceipt } from './RunReceipt';
import { DotWritingPanel } from './DotWritingPanel';
import { DotComposer } from './DotComposer';
import { writingTools, type WritingMode } from '../../shared/dot-writing';
import { api, bootstrap } from '../api';

const BrowserVoiceChat = lazy(() =>
  import('./BrowserVoiceChat').then((m) => ({ default: m.BrowserVoiceChat })),
);
type Desktop = {
  platform?: string;
  onCommand?: (fn: (command: string) => void) => () => void;
  openAgent?: (conversationId?: string, live?: boolean) => void;
  setDotCollapsed?: (value: boolean) => Promise<boolean>;
  dotTab?: (action: 'enter' | 'leave' | 'drag' | 'drop' | 'cancel') => void;
  openWritingApps?: () => Promise<void>;
  captureContext?: () => Promise<string | null>;
};
const desktop = () => (window as Window & { amadeusDesktop?: Desktop }).amadeusDesktop;
const pinnedTools = ['改写', '读者反馈', '翻译'];
const moreTools = Object.keys(writingTools).filter((name) => !pinnedTools.includes(name));
export type DotSnapshot = {
  bound?: boolean;
  active?: boolean;
  pending?: number;
  approvals?: number;
  takeover?: boolean;
  run?: {
    id: string;
    status: string;
    commandMode?: string;
    step: number;
    startedAt?: number;
  } | null;
  board?: { total: number; done: number; blocked: number } | null;
  identity?: { conversationId: string; name: string } | null;
  title?: string;
  profileId?: string | null;
  modelName?: string | null;
  computerEnabled?: boolean;
  permission?: string | null;
  latestRunId?: string;
  events?: { id: number; type: string; text: string }[];
};
type Choices = { chats: { id: string; title: string }[]; projects: { id: string; name: string }[] };
const statuses: Record<string, string> = {
  queued: '排队中',
  running: '执行中',
  waiting_user: '等你回复',
  waiting_approval: '等待审批',
  waiting_children: '等待成员',
  completed: '已完成',
  failed: '任务失败',
  interrupted: '已中断',
};
function DotProgress({
  snapshot,
  open,
  refresh,
}: {
  snapshot: DotSnapshot;
  open: () => void;
  refresh: () => void;
}) {
  const { run, active, board, pending, approvals } = snapshot;
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const seconds = run?.startedAt ? Math.max(0, Math.floor((Date.now() - run.startedAt) / 1000)) : 0;
  const progress =
    active && run
      ? ' · ' +
        run.step +
        ' 次调用' +
        (seconds
          ? ' · ' + Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0')
          : '')
      : '';
  const status = active
    ? statuses[run?.status || ''] || '执行中'
    : snapshot.takeover
      ? '已接管'
      : run?.status === 'failed'
        ? '任务失败'
        : '随时可以聊';
  async function takeover() {
    if (!run || !active || !snapshot.identity || busy) return;
    setBusy(true);
    setError('');
    try {
      await api(
        '/personal/dot/' +
          encodeURIComponent(snapshot.identity.conversationId) +
          '/runs/' +
          encodeURIComponent(run.id) +
          '/takeover',
        {},
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
      refresh();
    }
  }
  return (
    <div className="dot-progress" data-active={!!active}>
      <div className="dot-progress-line">
        <small role="status">
          {status}
          {progress}
        </small>
        {!!pending && (
          <button onClick={open}>
            待处理 {pending}
            {approvals ? ' · 审批 ' + approvals : ''}
          </button>
        )}
        {active && run && (
          <button
            className="dot-takeover"
            disabled={busy}
            title="停止当前轮及子任务并接管"
            onClick={() => void takeover()}
          >
            <Square size={11} />
            {busy ? '接管中' : '停止并接管'}
          </button>
        )}
      </div>
      {board && board.total > 0 && (
        <button className="dot-board" onClick={open} title="打开会话查看任务板">
          <progress value={board.done} max={board.total} />
          <span>
            计划 {board.done}/{board.total}
            {board.blocked ? ' · 受阻 ' + board.blocked : ''}
          </span>
        </button>
      )}
      {error && <small role="alert">{error}</small>}
    </div>
  );
}

function DotHistory({ snapshot, visible }: { snapshot: DotSnapshot; visible: boolean }) {
  const list = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const last = snapshot.events?.at(-1);
  useLayoutEffect(() => {
    if (visible && list.current && pinned.current)
      list.current.scrollTop = list.current.scrollHeight;
  }, [visible, last?.id, last?.text, snapshot.latestRunId]);
  return (
    <div
      ref={list}
      className="personal-dot-messages"
      role="log"
      aria-label="最近消息"
      onScroll={(e) => {
        const el = e.currentTarget;
        pinned.current = el.scrollHeight - el.clientHeight - el.scrollTop < 36;
      }}
    >
      {!last && (
        <div className="dot-empty">
          <MessageCircle size={24} />
          <b>需要我帮你做什么？</b>
          <small>可以直接提问，或选择下方的操作模式。</small>
        </div>
      )}
      {snapshot.events?.map((e) => (
        <article className={e.type === 'user.message' ? 'dot-self' : 'dot-answer'} key={e.id}>
          <small>{e.type === 'user.message' ? '你' : snapshot.identity?.name || '助手'}</small>
          <div>{e.text}</div>
        </article>
      ))}
      {snapshot.latestRunId && snapshot.identity && (
        <RunReceipt
          key={snapshot.latestRunId}
          runId={snapshot.latestRunId}
          conversationId={snapshot.identity.conversationId}
          zh
          dot
        />
      )}
    </div>
  );
}

function DotTab({
  edge,
  tucked,
  status,
  open,
}: {
  edge: 'left' | 'right';
  tucked: boolean;
  status: DotSnapshot;
  open: () => void;
}) {
  const pointer = useRef<{ id: number; x: number; y: number; moved: boolean } | null>(null);
  const skipClick = useRef(false);
  const tab = desktop()?.dotTab;
  function finish(id: number, cancelled: boolean) {
    const start = pointer.current;
    if (!start || start.id !== id) return;
    pointer.current = null;
    if (start.moved) {
      skipClick.current = true;
      tab?.(cancelled ? 'cancel' : 'drop');
    }
  }
  return (
    <button
      className="dot-tab"
      data-edge={edge}
      data-tucked={tucked}
      aria-label="展开 Amadeus Dot"
      title="点击展开 · 沿边拖动调整位置 · 拖到桌面打开 · Ctrl+Alt+Shift+D"
      onPointerEnter={() => tab?.('enter')}
      onPointerLeave={() => tab?.('leave')}
      onPointerDown={(event) => {
        skipClick.current = false;
        if (!tab || !event.isPrimary || event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        pointer.current = { id: event.pointerId, x: event.screenX, y: event.screenY, moved: false };
      }}
      onPointerMove={(event) => {
        const start = pointer.current;
        if (!start || start.id !== event.pointerId) return;
        if (!start.moved && Math.hypot(event.screenX - start.x, event.screenY - start.y) < 5)
          return;
        start.moved = true;
        tab?.('drag');
      }}
      onPointerUp={(event) => finish(event.pointerId, false)}
      onPointerCancel={(event) => finish(event.pointerId, true)}
      onLostPointerCapture={(event) => finish(event.pointerId, true)}
      onClick={(event) => {
        if (event.detail === 0 || !skipClick.current) open();
        skipClick.current = false;
      }}
    >
      <Sparkles size={17} />
      <span data-state={status.pending ? 'pending' : status.active ? 'active' : 'idle'}>
        {status.pending ? Math.min(99, status.pending) : ''}
      </span>
    </button>
  );
}

export function PersonalDot() {
  const [compact, setCompact] = useState(true);
  const [edge, setEdge] = useState<'left' | 'right'>('right');
  const [tucked, setTucked] = useState(false);
  const [hidden, setHidden] = useState(document.hidden);
  const [voice, setVoice] = useState(false);
  const [mode, setMode] = useState('聊天');
  const [snapshot, setSnapshot] = useState<DotSnapshot>({});
  const [status, setStatus] = useState<DotSnapshot>({});
  const [choices, setChoices] = useState<Choices | null>(null);
  const [query, setQuery] = useState(''),
    [project, setProject] = useState('');
  const [binding, setBinding] = useState(false),
    [online, setOnline] = useState(false);
  const [error, setError] = useState('');
  const [tick, reload] = useState(0);
  const refresh = useCallback(() => reload((n) => n + 1), []);
  const foldVersion = useRef(0),
    generation = useRef(0);
  const bindingController = useRef<AbortController | null>(null);
  const chat = snapshot.identity?.conversationId;
  const open = () => desktop()?.openAgent?.(chat);
  const showCompact = useCallback((value: boolean) => {
    foldVersion.current++;
    setCompact(value);
    if (value) {
      setVoice(false);
      setChoices(null);
      setOnline(false);
      bindingController.current?.abort();
      setBinding(false);
      generation.current++;
    }
  }, []);
  const fold = useCallback(
    async (value: boolean) => {
      const version = ++foldVersion.current;
      if (value) setVoice(false);
      try {
        if ((await desktop()?.setDotCollapsed?.(value)) && version === foldVersion.current)
          showCompact(value);
      } catch {
        setError('无法调整悬浮窗，请重试。');
      }
    },
    [showCompact],
  );
  useEffect(() => {
    if (compact) return;
    function escape(event: KeyboardEvent) {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        event.isComposing ||
        document.querySelector('dialog[open]')
      )
        return;
      event.preventDefault();
      void fold(true);
    }
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [compact, fold]);
  useEffect(() => {
    const off = desktop()?.onCommand?.((command) => {
      if (command === 'dot-strip' || command === 'dot-peek') setTucked(command === 'dot-strip');
      if (command === 'dot-edge-left' || command === 'dot-edge-right')
        setEdge(command === 'dot-edge-left' ? 'left' : 'right');
      if (command === 'dot-expand' || command === 'dot-collapse')
        showCompact(command === 'dot-collapse');
    });
    const hide = () => {
      setHidden(document.hidden);
      if (document.hidden) setVoice(false);
    };
    const leave = () => setVoice(false);
    document.addEventListener('visibilitychange', hide);
    window.addEventListener('pagehide', leave);
    return () => {
      off?.();
      bindingController.current?.abort();
      generation.current++;
      foldVersion.current++;
      document.removeEventListener('visibilitychange', hide);
      window.removeEventListener('pagehide', leave);
    };
  }, [showCompact]);
  useEffect(() => {
    if (hidden || binding || (compact && !desktop()?.onCommand)) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    let authenticated = false;
    async function poll() {
      const version = generation.current;
      let delay = 8000;
      try {
        if (!authenticated) {
          await bootstrap();
          authenticated = true;
        }
        if (signal.aborted || generation.current !== version) return;
        const current = await api<DotSnapshot>(
          compact ? '/personal/dot/status' : '/personal/dot',
          undefined,
          'GET',
          {},
          signal,
        );
        if (signal.aborted || generation.current !== version) return;
        setStatus(current);
        if (!compact) {
          setSnapshot(current);
          setOnline(true);
        }
        delay = current.active ? (compact ? 4000 : 1800) : compact ? 15000 : 6000;
      } catch {
        if (!signal.aborted && generation.current === version) {
          setOnline(false);
          authenticated = false;
        }
      } finally {
        if (!signal.aborted) timer = window.setTimeout(poll, delay);
      }
    }
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [compact, hidden, binding, tick]);
  useLayoutEffect(() => {
    setVoice(false);
    setError('');
  }, [chat]);
  async function choose(id?: string) {
    if (binding) return;
    const version = ++generation.current;
    setBinding(true);
    setError('');
    const controller = new AbortController();
    bindingController.current = controller;
    const { signal } = controller;
    try {
      if (id === undefined) {
        const [chats, projects] = await Promise.all([
          api<Choices['chats']>('/personal/dot/conversations', undefined, 'GET', {}, signal),
          api<Choices['projects']>('/personal/dot/projects', undefined, 'GET', {}, signal),
        ]);
        if (!signal.aborted) {
          setChoices({ chats, projects });
          setProject('');
          setQuery('');
        }
      } else {
        const target =
          id ||
          (
            await api(
              '/conversations',
              { projectId: project || null, title: 'Dot · 新对话' },
              undefined,
              {},
              signal,
            )
          ).id;
        if (signal.aborted) return;
        await api('/personal/dot/binding', { conversationId: target }, undefined, {}, signal);
        if (signal.aborted) return;
        setOnline(false);
        const next = await api<DotSnapshot>('/personal/dot', undefined, 'GET', {}, signal);
        if (!signal.aborted) {
          setSnapshot(next);
          setStatus(next);
          setOnline(true);
          setChoices(null);
          setMode('聊天');
        }
      }
    } catch (e) {
      if (!signal.aborted) setError((e as Error).message);
    } finally {
      if (version === generation.current) {
        bindingController.current = null;
        setBinding(false);
      }
    }
  }
  const chats = choices?.chats.filter((c) =>
    c.title.toLowerCase().includes(query.trim().toLowerCase()),
  );
  const visible = !compact && !hidden;
  const ready = visible && online && !binding && !choices;
  const chatting = ready && mode === '聊天' && !voice;
  const bridge = desktop();
  return (
    <>
      {compact && (
        <DotTab edge={edge} tucked={tucked} status={status} open={() => void fold(false)} />
      )}
      <div className="personal-dot" hidden={compact}>
        <header className="dot-heading">
          <span className="personal-dot-orb">
            <Sparkles size={17} />
          </span>
          <button className="dot-identity" onClick={open} title="在主窗口打开当前会话">
            <strong>{snapshot.identity?.name || 'Amadeus'}</strong>
            <small>{snapshot.title || '常驻助手'}</small>
          </button>
          <button
            aria-label="会话"
            title="搜索或新建会话"
            aria-expanded={!!choices}
            disabled={binding || voice}
            onClick={() => (choices ? setChoices(null) : void choose())}
          >
            <MessagesSquare size={16} />
          </button>
          {chat && snapshot.computerEnabled && (
            <button
              type="button"
              disabled={binding || voice}
              title="实时看屏和语音 · 只打开面板"
              onClick={() => bridge?.openAgent?.(chat, true)}
            >
              实时
            </button>
          )}
          <button
            onClick={() => bridge?.openAgent?.()}
            aria-label="打开助手与后台任务"
            title="打开助手与后台任务"
          >
            <ArrowUpRight size={16} />
          </button>
          <button
            aria-label="收起到屏幕边缘"
            title="收进屏幕边缘 · Esc"
            onClick={() => void fold(true)}
          >
            <PanelRightClose size={16} />
          </button>
        </header>
        {error && <div role="alert">{error}</div>}
        {!online && !compact && <small role="status">正在连接主服务…</small>}
        {choices && (
          <section className="dot-choices">
            <div className="dot-search">
              <Search size={16} />
              <input
                autoFocus
                aria-label="搜索会话"
                value={query}
                placeholder="搜索会话…"
                onChange={(e) => setQuery(e.target.value)}
              />
              <button aria-label="关闭会话列表" disabled={binding} onClick={() => setChoices(null)}>
                <X size={16} />
              </button>
            </div>
            <div className="dot-matches" aria-label="切换会话">
              {chats?.map((c) => (
                <button
                  key={c.id}
                  aria-current={c.id === chat ? 'true' : undefined}
                  disabled={binding}
                  onClick={() => void choose(c.id)}
                >
                  <span>{c.title}</span>
                  <ChevronRight size={14} />
                </button>
              ))}
              {!chats?.length && <small>没有匹配的对话</small>}
            </div>
            <div className="dot-new">
              <select
                aria-label="新会话所属项目"
                value={project}
                disabled={binding}
                onChange={(e) => setProject(e.target.value)}
              >
                <option value="">普通对话</option>
                {choices.projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
              <button disabled={binding} onClick={() => void choose('')}>
                <Plus size={15} />
                新建会话
              </button>
            </div>
          </section>
        )}
        {chat && !choices && (
          <DotProgress
            key={chat + ':' + snapshot.run?.id}
            snapshot={snapshot}
            open={open}
            refresh={refresh}
          />
        )}
        <div className="dot-body" hidden={!!choices || voice}>
          <nav className="dot-tools" aria-label="写作工具">
            <button aria-pressed={mode === '聊天'} onClick={() => setMode('聊天')}>
              聊天
            </button>
            {bridge?.platform === 'win32' && bridge.openWritingApps && (
              <button
                onClick={() =>
                  void bridge.openWritingApps?.().catch(() => setError('无法启动应用写作辅助'))
                }
              >
                应用辅助
              </button>
            )}
            {pinnedTools.map((name) => (
              <button key={name} aria-pressed={mode === name} onClick={() => setMode(name)}>
                {name}
              </button>
            ))}
            <select
              aria-label="更多写作工具"
              value=""
              data-active={moreTools.includes(mode)}
              onChange={(e) => setMode(e.target.value)}
            >
              <option value="" disabled>
                更多
              </option>
              {moreTools.map((name) => (
                <option key={name}>{name}</option>
              ))}
            </select>
          </nav>
          <div hidden={mode === '聊天'} className="dot-workspace">
            <DotWritingPanel
              key={chat || 'unbound'}
              conversationId={chat}
              mode={(mode === '聊天' ? '改写' : mode) as WritingMode}
            />
          </div>
          <section hidden={mode !== '聊天'} className="dot-content">
            {chat ? (
              <>
                <DotHistory key={chat} snapshot={snapshot} visible={chatting} />
                <DotComposer
                  key={'draft:' + chat}
                  id={chat}
                  snapshot={snapshot}
                  enabled={chatting}
                  refresh={refresh}
                  open={open}
                  captureContext={bridge?.captureContext}
                  voice={() => setVoice(true)}
                />
              </>
            ) : (
              <div className="dot-empty">
                <MessagesSquare size={27} />
                <b>选择常驻助手会话</b>
                <small>可以绑定已有对话，或为当前项目新建一个。</small>
                <button
                  className="primary"
                  disabled={!online || binding}
                  onClick={() => void choose()}
                >
                  选择或新建
                </button>
              </div>
            )}
          </section>
        </div>
        {visible && voice && snapshot.identity && (
          <div className="personal-dot-voice">
            <button onClick={() => setVoice(false)}>返回聊天</button>
            <Suspense fallback={<span>加载语音…</span>}>
              <BrowserVoiceChat
                key={chat}
                connection={{
                  id: 'personal',
                  name: snapshot.identity.name,
                  conversationId: snapshot.identity.conversationId,
                }}
                voiceBase="/personal/voice-turn"
                zh
                close={() => setVoice(false)}
                openConversation={open}
              />
            </Suspense>
          </div>
        )}
      </div>
    </>
  );
}
