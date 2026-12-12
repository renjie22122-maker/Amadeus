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
import type { AgentEvent } from '../../shared/types';
import { bootstrap } from '../api';
import { connectLive } from '../live';
import type { ConversationDetail } from '../types';

interface LiveOptions {
  selectedRef: RefObject<string | null>;
  pageRef: RefObject<string>;
  authenticated: RefObject<boolean>;
  loadedRevisions: RefObject<Record<string, string | undefined>>;
  setDetail: Dispatch<SetStateAction<ConversationDetail | null>>;
  refresh: () => Promise<unknown>;
  loadConversation: (id: string) => Promise<void>;
  conversationHasRun: (id: string, runId: AgentEvent['runId']) => boolean;
  notify: (text: string) => void;
}

export function useLiveEvents({
  selectedRef,
  pageRef,
  authenticated,
  loadedRevisions,
  setDetail,
  refresh,
  loadConversation,
  conversationHasRun,
  notify,
}: LiveOptions) {
  const load = useEffectEvent(loadConversation);
  const hasTeamRun = useEffectEvent(conversationHasRun);
  const [streams, setStreams] = useState<Record<string, ConversationDetail['streams'][number]>>({});
  const [connection, setConnection] = useState('Connecting');
  const reconnect = useRef<() => void>(() => {});
  const finishedMessages = useRef(new Set<string>());
  const reconcileStreams = useCallback((snapshot: ConversationDetail['streams']) => {
    setStreams((old) =>
      Object.fromEntries(
        snapshot
          .filter((s) => !finishedMessages.current.has(s.messageId))
          .map((s) => [
            s.runId,
            old[s.runId]?.messageId === s.messageId && old[s.runId].text.length > s.text.length
              ? old[s.runId]
              : s,
          ]),
      ),
    );
  }, []);
  useEffect(() => {
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    const chunks = new Map<string, { event: any; parts: string[] }>();
    const flush = () => {
      flushTimer = undefined;
      const pending = [...chunks.values()];
      chunks.clear();
      setStreams((old) => {
        let next = old;
        for (const { event: e, parts } of pending) {
          if (e.conversationId !== selectedRef.current || finishedMessages.current.has(e.messageId))
            continue;
          if (next === old) next = { ...old };
          next[e.runId] = {
            ...e,
            text:
              (next[e.runId]?.messageId === e.messageId ? next[e.runId].text : '') + parts.join(''),
          };
        }
        return next;
      });
    };
    const live = connectLive(
      '/api/events',
      {
        agent: (event) => {
          const e = JSON.parse((event as MessageEvent).data) as AgentEvent;
          if (e.type === 'conversation.title' && e.conversationId === selectedRef.current) {
            setDetail((d: any) =>
              d ? { ...d, conversation: { ...d.conversation, title: e.data.title } } : d,
            );
          }
          if (e.conversationId === selectedRef.current) {
            setDetail((d: any) =>
              d
                ? {
                    ...d,
                    events: d.events.some((x: AgentEvent) => x.id === e.id)
                      ? d.events
                      : [...d.events, e],
                  }
                : d,
            );
            if (e.type === 'assistant.message') {
              finishedMessages.current.add(e.data.messageId);
              setStreams((s) => {
                const copy = { ...s };
                delete copy[e.runId!];
                return copy;
              });
            }
            if (
              [
                'input.requested',
                'input.answered',
                'run.status',
                'attachment.added',
                'attachment.removed',
                'user.delivered',
              ].includes(e.type)
            )
              void load(e.conversationId).catch(() => {});
          }
          if (
            e.type === 'plan.updated' ||
            e.type === 'team.assigned' ||
            e.type === 'team.lifecycle' ||
            e.type === 'team.control' ||
            (e.type === 'tool.completed' &&
              [
                'create_plan',
                'extend_plan',
                'update_task',
                'record_verification',
                'handoff_task',
              ].includes(e.data.name))
          ) {
            const current = selectedRef.current;
            if (current && (e.conversationId === current || hasTeamRun(current, e.runId)))
              void load(current).catch(() => {});
          }
          if (
            [
              'input.requested',
              'input.answered',
              'run.status',
              'usage',
              'conversation.title',
              'child.started',
              'user.message',
            ].includes(e.type)
          )
            void refresh().catch(() => {});
        },
        delta: (event) => {
          const e = JSON.parse((event as MessageEvent).data);
          if (e.conversationId !== selectedRef.current || finishedMessages.current.has(e.messageId))
            return;
          const batch = chunks.get(e.messageId) || { event: e, parts: [] };
          batch.parts.push(e.text);
          chunks.set(e.messageId, batch);
          if (!flushTimer) flushTimer = setTimeout(flush, 80);
        },
        heartbeat: (event) => {
          const view = ['knowledge', 'memory', 'memories'].includes(pageRef.current)
            ? 'full'
            : 'shell';
          let revision;
          try {
            revision = JSON.parse(event.data)?.revisions?.[view];
          } catch {
            /* older servers */
          }
          if (!revision || revision !== loadedRevisions.current[view])
            void refresh().catch(() => {});
        },
        ready: () => {
          void refresh().catch((e) => notify(e.message));
          if (selectedRef.current) void load(selectedRef.current).catch((e) => notify(e.message));
        },
      },
      setConnection,
      async () => {
        await bootstrap();
        authenticated.current = true;
        await refresh();
      },
    );
    reconnect.current = live.retry;
    return () => {
      live.close();
      if (flushTimer) clearTimeout(flushTimer);
      chunks.clear();
    };
  }, [refresh, notify, selectedRef, pageRef, authenticated, loadedRevisions, setDetail]);
  return { streams, setStreams, reconcileStreams, connection, reconnect };
}
