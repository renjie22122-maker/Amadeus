import { useEffect, useState, useLayoutEffect, type RefObject } from 'react';
import { api } from '../api';
import type { ConversationDetail } from '../types';

interface WindowPage extends Pick<ConversationDetail, 'events' | 'inputs'> {
  conversationId: string;
  target: number;
  hasOlderEvents: boolean;
  hasNewerEvents: boolean;
  location: string;
}

export function useEventWindow(
  selected: string | null,
  page: string,
  detail: ConversationDetail | null,
  anchor: string,
  setAnchor: (id: string) => void,
  stick: RefObject<boolean>,
  scroll: RefObject<HTMLDivElement | null>,
  notify: (text: string) => void,
  expand: (id: string) => void,
) {
  const [location, setLocation] = useState<WindowPage>();
  const focus = location?.conversationId === selected && page === 'chat' ? location : undefined;
  const loaded = detail?.conversation.id === selected;
  useEffect(() => {
    setLocation(undefined);
  }, [selected, page]);
  const backToLatest = () => {
    setAnchor('');
    setLocation(undefined);
    stick.current = true;
  };
  useEffect(() => {
    if (!anchor || !selected || !loaded || page !== 'chat') return;
    stick.current = false;
    const controller = new AbortController();
    void api<WindowPage>(
      '/conversations/' +
        encodeURIComponent(selected) +
        '/window?anchor=' +
        encodeURIComponent(anchor),
      undefined,
      'GET',
      {},
      controller.signal,
    )
      .then((data) => {
        if (controller.signal.aborted) return;
        if (data.conversationId !== selected || !data.events?.length)
          throw Error('Conversation target unavailable.');
        const at = data.events.find((e) => e.id === data.target);
        if (anchor.startsWith('input-') && at?.runId) expand(at.runId);
        setLocation({ ...data, location: anchor });
      })
      .catch((error) => {
        if (!controller.signal.aborted) {
          setAnchor('');
          notify(error.message);
        }
      });
    return () => controller.abort();
  }, [anchor, selected, loaded, page, notify, setAnchor, stick, expand]);
  useLayoutEffect(() => {
    if (!focus || !anchor || focus.location !== anchor) return;
    const id = anchor.startsWith('input-')
      ? anchor
      : anchor.startsWith('run-')
        ? 'event-' + focus.target
        : '';
    const target = id && document.getElementById(id);
    if (target) {
      target.scrollIntoView({ block: anchor.startsWith('input-') ? 'center' : 'start' });
      target.focus({ preventScroll: true });
    } else if (scroll.current) scroll.current.scrollTop = 0;
    setAnchor('');
  }, [anchor, focus, scroll, setAnchor]);
  return { focus, backToLatest };
}
