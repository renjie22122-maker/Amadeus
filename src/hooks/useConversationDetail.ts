import {
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from 'react';
import { api } from '../api';
import { mergeConversationEvents } from '../conversation-events';
import type { ConversationDetail, UiState } from '../types';

interface DetailOptions {
  selected: string | null;
  selectedRef: RefObject<string | null>;
  anchor: string;
  page: string;
  detail: ConversationDetail | null;
  setDetail: Dispatch<SetStateAction<ConversationDetail | null>>;
  setState: Dispatch<SetStateAction<UiState | null>>;
  visibleTurns: number;
  setVisibleTurns: Dispatch<SetStateAction<number>>;
  scroll: RefObject<HTMLDivElement | null>;
  stick: RefObject<boolean>;
  reconcileStreams: (snapshot: ConversationDetail['streams']) => void;
  notify: (text: string) => void;
}

export function useConversationDetail({
  selected,
  selectedRef,
  anchor,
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
}: DetailOptions) {
  const detailCache = useRef(new Map<string, ConversationDetail>());
  const patches = useRef(new Map<string, Record<string, unknown>>());
  const updateQueue = useRef<Promise<unknown>>(Promise.resolve());
  const loadVersions = useRef(new Map<string, number>());
  const loading = useRef(new Map<string, Promise<any>>());
  const anchorRef = useRef(anchor);
  anchorRef.current = anchor;
  const [loadingOlder, setLoadingOlder] = useState(false);
  const load = useCallback(
    async (id: string, fresh = false) => {
      // Do not satisfy writes or new SSE events with a snapshot from before that change.
      // Concurrent callers awaiting the same read share the next request.
      if (fresh) await loading.current.get(id)?.catch(() => undefined);
      let request = loading.current.get(id);
      if (!request) {
        loadVersions.current.set(id, (loadVersions.current.get(id) || 0) + 1);
        const cached = detailCache.current.get(id);
        const after = anchorRef.current ? 0 : cached?.events.at(-1)?.id || 0;
        request = api(
          '/conversations/' +
            id +
            '?after=' +
            after +
            (!after && !anchorRef.current ? '&limit=500' : '') +
            (!anchorRef.current ? '&inputFrom=' + (after ? cached?.events[0]?.id || 0 : 0) : ''),
        ).then((value) => ({
          ...value,
          hasOlderEvents:
            value.hasOlderEvents ??
            (after ? detailCache.current.get(id)?.hasOlderEvents : false) ??
            false,
          events: mergeConversationEvents(
            detailCache.current.get(id)?.events || [],
            value.events,
            value.deliveries,
          ),
        }));
        loading.current.set(id, request);
      }
      const version = loadVersions.current.get(id);
      let value: any;
      try {
        value = await request;
        value = { ...value, conversation: { ...value.conversation, ...patches.current.get(id) } };
      } finally {
        if (loading.current.get(id) === request) loading.current.delete(id);
      }
      if (loadVersions.current.get(id) !== version) return;
      detailCache.current.delete(id);
      detailCache.current.set(id, value);
      if (detailCache.current.size > 5)
        detailCache.current.delete(detailCache.current.keys().next().value!);
      if (selectedRef.current === id) {
        setDetail((old: any) => ({
          ...value,
          events: mergeConversationEvents(
            old?.conversation.id === id ? old.events : [],
            value.events,
            value.deliveries,
          ),
        }));
        reconcileStreams(value.streams);
      }
    },
    [selectedRef, setDetail, reconcileStreams],
  );
  const commitAttachments = (id: string, attachmentIds: string[], eventId: number) => {
    if (!attachmentIds.length || !eventId) return;
    // Acknowledged files cannot be reused while a new snapshot is in flight.
    loadVersions.current.set(id, (loadVersions.current.get(id) || 0) + 1);
    loading.current.delete(id);
    const sent = new Set(attachmentIds);
    const mark = (value: ConversationDetail) => ({
      ...value,
      attachments: value.attachments.map((a) =>
        sent.has(a.id) ? { ...a, messageEventId: eventId } : a,
      ),
    });
    const cached = detailCache.current.get(id);
    if (cached) detailCache.current.set(id, mark(cached));
    setDetail((old) => (old?.conversation.id === id ? mark(old) : old));
  };
  const invalidateConversation = (id: string) => {
    detailCache.current.delete(id);
    loadVersions.current.set(id, (loadVersions.current.get(id) || 0) + 1);
    loading.current.delete(id);
    patches.current.delete(id);
  };
  const update = async (data: any, targetId = selected) => {
    const key = targetId;
    if (!key) return;
    // The run ID is a server precondition. During a run, wait for confirmation
    // before showing a model destination or an approval preference as active.
    const { liveRunId, ...changes } = data;
    const pending = liveRunId ? undefined : { ...patches.current.get(key), ...changes };
    if (pending) {
      patches.current.set(key, pending);
      setDetail((old) =>
        old?.conversation.id === key
          ? { ...old, conversation: { ...old.conversation, ...pending } }
          : old,
      );
    }
    const operation = updateQueue.current
      .catch(() => {})
      .then(() => api('/conversations/' + key, data, 'PATCH'));
    updateQueue.current = operation;
    try {
      const saved = await operation;
      // Invalidate snapshots requested before this write, so they cannot undo the UI.
      loadVersions.current.set(key, (loadVersions.current.get(key) || 0) + 1);
      loading.current.delete(key);
      if (pending && patches.current.get(key) === pending) patches.current.delete(key);
      const current = { ...saved, ...patches.current.get(key) };
      setDetail((old) => (old?.conversation.id === key ? { ...old, conversation: current } : old));
      const cached = detailCache.current.get(key);
      if (cached) detailCache.current.set(key, { ...cached, conversation: current });
      setState((old) =>
        old
          ? { ...old, conversations: old.conversations.map((c) => (c.id === key ? current : c)) }
          : old,
      );
    } catch (error) {
      if (!pending || patches.current.get(key) === pending) {
        if (pending) patches.current.delete(key);
        loading.current.delete(key);
        await load(key);
      }
      throw error;
    } finally {
      if (updateQueue.current === operation) updateQueue.current = Promise.resolve();
    }
  };
  const loadOlderButtonRef = useRef<HTMLButtonElement>(null);
  const loadingOlderLockRef = useRef(false);
  const all = detail?.events || [];
  const starts = all.map((e, i) => (e.type === 'user.message' ? i : -1)).filter((i) => i >= 0);
  const offset = starts.length > visibleTurns ? starts[starts.length - visibleTurns] : 0;
  const hasOlder = offset > 0 || !!detail?.hasOlderEvents;
  const onOlderIntersection = useEffectEvent((entries: IntersectionObserverEntry[]) => {
    const entry = entries[entries.length - 1];
    if (
      entry?.target === loadOlderButtonRef.current &&
      entry.isIntersecting &&
      !loadingOlder &&
      !stick.current &&
      !loadingOlderLockRef.current
    )
      void loadOlder();
  });
  useEffect(() => {
    const button = loadOlderButtonRef.current;
    if (!button || !scroll.current || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(onOlderIntersection, {
      root: scroll.current,
      rootMargin: '120px 0px 0px 0px',
    });
    observer.observe(button);
    return () => observer.disconnect();
  }, [selected, page, hasOlder]);
  async function loadOlder() {
    if (!selected || !detail || loadingOlder || loadingOlderLockRef.current) return;
    loadingOlderLockRef.current = true;
    stick.current = false;
    const container = scroll.current,
      height = container?.scrollHeight || 0,
      top = container?.scrollTop || 0;
    try {
      if (!offset && detail.hasOlderEvents) {
        setLoadingOlder(true);
        const earlier = await api<ConversationDetail>(
          '/conversations/' + selected + '?inputFrom=0&limit=500&before=' + all[0].id,
        );
        const latest = detailCache.current.get(selected) || detail;
        const merged = {
          ...latest,
          hasOlderEvents: earlier.hasOlderEvents,
          inputs: [
            ...new Map(
              [...earlier.inputs, ...latest.inputs].map((input) => [input.id, input]),
            ).values(),
          ],
          events: mergeConversationEvents(earlier.events, latest.events),
        };
        detailCache.current.set(selected, merged);
        if (selectedRef.current !== selected) return;
        // Keep any SSE events and optimistic settings received during the page read.
        setDetail((current) =>
          current?.conversation.id === selected
            ? {
                ...current,
                hasOlderEvents: earlier.hasOlderEvents,
                events: mergeConversationEvents(merged.events, current.events),
                inputs: [
                  ...new Map(
                    [...merged.inputs, ...current.inputs].map((input) => [input.id, input]),
                  ).values(),
                ],
              }
            : current,
        );
      }
      setVisibleTurns((n) => n + 6);
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => {
          if (container && selectedRef.current === selected)
            container.scrollTop = top + container.scrollHeight - height;
          resolve();
        }),
      );
    } catch (e: any) {
      notify(e.message);
    } finally {
      loadingOlderLockRef.current = false;
      setLoadingOlder(false);
    }
  }
  return {
    detailCache,
    invalidateConversation,
    commitAttachments,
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
  };
}
