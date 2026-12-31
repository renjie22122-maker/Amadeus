import type { Store } from '../storage/store.js';
import type { PendingInput } from '../../shared/types.js';
import { assert } from '../foundation/errors.js';

// A navigation read never becomes the durable event cursor. Bound both the
// timeline and the associated decision lookup, including jumps to old runs.
export function eventWindow(store: Store, conversationId: string, anchor: string) {
  const parsed =
    typeof anchor === 'string' && /^(run|input|previous|next)-([\w-]{1,128})$/.exec(anchor);
  assert(parsed, 'EVENT_CURSOR', 'Invalid conversation target.', 400);
  const [, kind, key] = parsed;
  const db = store.db;
  const size = 120;
  const missing = 'This item is no longer available in the selected conversation.';
  let target: number;
  if (kind === 'input') {
    const input = store.maybe<PendingInput>('input', key);
    assert(input?.conversationId === conversationId, 'EVENT_TARGET', missing, 404);
    target = Number(
      db
        .prepare(
          "SELECT id FROM events WHERE conversation_id=? AND run_id=? AND type='input.requested' AND json_extract(data,'$.id')=? ORDER BY id DESC LIMIT 1",
        )
        .get(conversationId, input.runId, key)?.id,
    );
  } else if (kind === 'run') {
    const run = store.maybeRunHeader(key);
    assert(run?.conversationId === conversationId, 'EVENT_TARGET', missing, 404);
    target = Number(
      db
        .prepare(
          "SELECT id FROM events WHERE conversation_id=? AND run_id=? AND type='user.message' AND NOT COALESCE(json_extract(data,'$.steering'),0) ORDER BY id LIMIT 1",
        )
        .get(conversationId, key)?.id,
    );
  } else {
    target = Number(key);
    assert(
      Number.isSafeInteger(target) &&
        target > 0 &&
        db
          .prepare('SELECT 1 FROM events WHERE conversation_id=? AND id=?')
          .get(conversationId, target),
      'EVENT_TARGET',
      missing,
      404,
    );
  }
  assert(Number.isSafeInteger(target) && target > 0, 'EVENT_TARGET', missing, 404);
  const follow = kind === 'previous' ? 0 : kind === 'input' ? Math.floor(size / 2) : size;
  const boundary = follow
    ? db
        .prepare(
          'SELECT id FROM events WHERE conversation_id=? AND id>=? ORDER BY id LIMIT 1 OFFSET ?',
        )
        .get(conversationId, target, kind === 'next' ? size + 1 : follow)?.id
    : target;
  const page = store.eventPage(conversationId, size, Number(boundary ?? Number.MAX_SAFE_INTEGER));
  // A short final page should not overlap the preceding window.
  const events = kind === 'next' ? page.events.filter((e) => e.id > target) : page.events;
  assert(
    events.length &&
      (kind === 'previous' || kind === 'next' || events.some((e) => e.id === target)),
    'EVENT_TARGET',
    missing,
    404,
  );
  const inputs: PendingInput[] = [];
  for (const event of events) {
    if (event.type === 'input.requested') {
      const value = store.maybe<PendingInput>('input', event.data.id);
      if (value?.conversationId === conversationId && value.runId === event.runId)
        inputs.push(value);
    }
    if (event.type === 'user.message') {
      const inbox = store.maybe<{ conversationId: string; state: string }>(
        'user-inbox',
        String(event.id),
      );
      if (inbox?.conversationId === conversationId) event.data.delivery = inbox.state;
    }
  }
  return {
    conversationId,
    target,
    events,
    inputs,
    hasOlderEvents: kind === 'next' || page.hasOlderEvents,
    hasNewerEvents: boundary !== undefined,
  };
}
