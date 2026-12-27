import { useEffect, useRef, useState } from 'react';
import type { ConversationDetail, RunView } from '../types';
import { api } from '../api';
import { finished } from '../swarm';

// One visible member at a time. All-member history is opt-in and limited
// to three parallel requests. Completed runs are fetched once per revision.
export function useSwarmViews(runs: RunView[], zh: boolean) {
  const [views, setViews] = useState<Record<string, ConversationDetail>>({});
  const cache = useRef<Record<string, ConversationDetail>>({});
  const [error, setError] = useState('');
  const [version, setVersion] = useState(0);
  const [paging, setPaging] = useState(false);
  const loadEarlierController = useRef<AbortController | undefined>(undefined);
  const key = JSON.stringify(runs.map((r) => [r.id, r.conversationId, r.status]).sort());
  const refresh = () => setVersion((n) => n + 1);
  useEffect(() => {
    const targets = JSON.parse(key) as [string, string, string][];
    const ctrl = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    setError('');
    setPaging(false);
    const update = async (first: boolean) => {
      if (document.visibilityState !== 'hidden') {
        const pending = targets.filter(
          ([id, , status]) => first || !cache.current[id] || !finished(status),
        );
        let failed = false;
        let index = 0;
        const read = async () => {
          while (index < pending.length && !ctrl.signal.aborted) {
            const [id, chat] = pending[index++];
            const prior = cache.current[id];
            const after = prior?.events.at(-1)?.id;
            try {
              const value = await api<ConversationDetail>(
                '/conversations/' +
                  encodeURIComponent(chat) +
                  '?runId=' +
                  encodeURIComponent(id) +
                  (after
                    ? '&inputFrom=' + (after + 1) + '&after=' + after
                    : '&inputFrom=0&limit=100'),
                undefined,
                'GET',
                {},
                ctrl.signal,
              );
              if (ctrl.signal.aborted) return;
              if (value.conversation.id !== chat) throw Error('Scope changed');
              const latest = cache.current[id];
              cache.current = {
                ...cache.current,
                [id]: {
                  ...value,
                  hasOlderEvents: latest?.hasOlderEvents ?? value.hasOlderEvents,
                  events: [
                    ...new Map(
                      [...(latest?.events || []), ...value.events].map((e) => [e.id, e]),
                    ).values(),
                  ].sort((a, b) => a.id - b.id),
                },
              };
              if (first && pending.length <= 3) setViews(cache.current);
            } catch {
              failed = true;
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(3, pending.length) }, read));
        if (ctrl.signal.aborted) return;
        setViews(cache.current);
        setError(
          failed
            ? zh
              ? '部分成员暂时无法更新，请重试。'
              : 'Some members could not update. Try again.'
            : '',
        );
        if (!failed && targets.every(([, , status]) => finished(status))) return;
      }
      if (!ctrl.signal.aborted && targets.length)
        timer = setTimeout(() => void update(false), 3500);
    };
    void update(true);
    return () => {
      ctrl.abort();
      clearTimeout(timer);
      loadEarlierController.current?.abort();
    };
  }, [key, version, zh]);
  const earlier = async (run: RunView) => {
    const first = cache.current[run.id]?.events[0]?.id;
    if (!first || paging) return;
    const ctrl = new AbortController();
    loadEarlierController.current = ctrl;
    setPaging(true);
    try {
      const page = await api<ConversationDetail>(
        '/conversations/' +
          encodeURIComponent(run.conversationId) +
          '?runId=' +
          encodeURIComponent(run.id) +
          '&inputFrom=0&limit=100&before=' +
          first,
        undefined,
        'GET',
        {},
        ctrl.signal,
      );
      if (ctrl.signal.aborted || page.conversation.id !== run.conversationId) return;
      const latest = cache.current[run.id];
      cache.current = {
        ...cache.current,
        [run.id]: {
          ...latest,
          hasOlderEvents: page.hasOlderEvents,
          events: [
            ...new Map([...page.events, ...latest.events].map((e) => [e.id, e])).values(),
          ].sort((a, b) => a.id - b.id),
        },
      };
      setViews(cache.current);
    } catch {
      if (!ctrl.signal.aborted)
        setError(zh ? '无法加载更早的记录。' : 'Could not load earlier activity.');
    } finally {
      if (!ctrl.signal.aborted) setPaging(false);
    }
  };
  return { views, error, refresh, earlier, paging };
}
