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
import { decodeFrame } from '../../shared/live-events';
import { bootstrap } from '../api';
import { appendDelta, type StreamDelta, type Stream } from '../stream-merge';
import { workspaceView } from './useWorkspaceRefresh';
import { connectLive } from '../live';
import { InferenceFeed } from '../inference-feed';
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
  const [streams, publish] = useState<Record<string, Stream>>({});
  const active = useRef<Record<string, Stream>>({});
  const setStreams = useCallback((next: Record<string, Stream>) => {
    active.current = next;
    publish(next);
  }, []);
  const [connection, setConnection] = useState('Connecting');
  const [inference] = useState(() => new InferenceFeed());
  const reconnect = useRef<() => void>(() => {});
  const finishedMessages = useRef(new Set<string>());
  const reconcileStreams = useCallback(
    (snapshot: ConversationDetail['streams']) => {
      const old = active.current;
      setStreams(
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
    },
    [setStreams],
  );
  useEffect(() => {
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    const chunks: StreamDelta[] = [];
    const flush = () => {
      flushTimer = undefined;
      const next = { ...active.current };
      let gap = false;
      for (const e of chunks.splice(0)) {
        if (e.conversationId !== selectedRef.current || finishedMessages.current.has(e.messageId))
          continue;
        const base = next[e.runId]?.messageId === e.messageId ? next[e.runId].text : '';
        const text = appendDelta(base, e);
        if (text === null) {
          gap = true;
          continue;
        }
        next[e.runId] = { ...e, text };
      }
      setStreams(next);
      const id = selectedRef.current;
      if (gap && id) void load(id).catch((error) => notify(error.message));
    };
    const live = connectLive(
      '/api/events',
      {
        inference: inference.receive,
        agent: (event) => {
          const frame = decodeFrame('agent', event.data);
          if (frame?.kind !== 'agent') throw new Error('Invalid event');
          const e = frame.value;
          if (e.type === 'conversation.title' && e.conversationId === selectedRef.current) {
            setDetail((d: any) =>
              d?.conversation.id === e.conversationId
                ? { ...d, conversation: { ...d.conversation, title: e.data.title } }
                : d,
            );
          }
          if (e.conversationId === selectedRef.current) {
            setDetail((d: any) =>
              d?.conversation.id === e.conversationId
                ? {
                    ...d,
                    events: d.events.some((x: AgentEvent) => x.id === e.id)
                      ? d.events
                      : [...d.events, e],
                  }
                : d,
            );
            if (e.type === 'assistant.message' && typeof e.data.messageId === 'string') {
              finishedMessages.current.add(e.data.messageId);
              if (finishedMessages.current.size > 512)
                finishedMessages.current.delete(finishedMessages.current.values().next().value!);
              if (e.runId && active.current[e.runId]?.messageId === e.data.messageId) {
                const copy = { ...active.current };
                delete copy[e.runId];
                setStreams(copy);
              }
            }
            // The card reads waitingFor from the conversation snapshot. Refresh
            // when jobs settle, without fetching on every running heartbeat.
            const jobSettled =
              (e.type === 'command.background' || e.type === 'mcp.background') &&
              ['completed', 'failed', 'denied', 'cancelled', 'unknown'].includes(e.data.status);
            if (
              jobSettled ||
              [
                'input.requested',
                'input.answered',
                'input.superseded',
                'input.reopened',
                'input.reconciled',
                'effect.reconciled',
                'effect.review-deferred',
                'effect.user-attested',
                'effect.retry-authorized',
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
            (e.type === 'plan.resumed' && !e.data.member) ||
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
              'input.reconciled',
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
          const frame = decodeFrame('delta', event.data);
          if (frame?.kind !== 'delta') throw new Error('Invalid stream chunk');
          const e = frame.value;
          if (e.conversationId !== selectedRef.current || finishedMessages.current.has(e.messageId))
            return;
          chunks.push(e);
          if (!flushTimer) flushTimer = setTimeout(flush, 80);
        },
        heartbeat: (event) => {
          const view = workspaceView(pageRef.current);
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
          inference.clear();
          void refresh().catch((e) => notify(e.message));
          if (selectedRef.current) void load(selectedRef.current).catch((e) => notify(e.message));
        },
      },
      (status) => {
        if (status !== 'Connected') inference.clear();
        setConnection(status);
      },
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
      chunks.length = 0;
    };
  }, [
    refresh,
    notify,
    selectedRef,
    pageRef,
    authenticated,
    loadedRevisions,
    inference,
    setDetail,
    setStreams,
  ]);
  return { streams, setStreams, reconcileStreams, connection, reconnect, inference };
}
