import type { Store } from '../storage/store.js';

// Parts and attachments from one run must stay ordered. Legacy/control rows without
// a known key share a conservative FIFO. Unrelated runs stay independent.
const earlier = `b.connection_id=q.connection_id
  AND (b.created_at,b.rowid)<(q.created_at,q.rowid)`;
const sameReply = 'b.run_id IS q.run_id AND b.reply_key IS q.reply_key';
const review = "('failed','uncertain','held')";
const blocked = `EXISTS (SELECT 1 FROM chat_outbox b WHERE ${earlier}
  AND ${sameReply} AND b.state IN ('pending','sending','failed','uncertain','held'))`;

export function recoverChatOutbox(store: Store) {
  store.transaction(() => {
    store.db.exec(`CREATE INDEX IF NOT EXISTS chat_outbox_open
      ON chat_outbox(connection_id,run_id,reply_key,created_at)
      WHERE state IN ('pending','sending','failed','uncertain','held')`);
    // An attachment can finish well after the text attempt. Keep it visible
    // for review even if the transport never gets another opportunity to send.
    store.db.exec(`CREATE TRIGGER IF NOT EXISTS chat_outbox_hold_late_part
      AFTER INSERT ON chat_outbox WHEN NEW.state='pending' AND (NEW.run_id IS NOT NULL OR NEW.reply_key IS NOT NULL) AND EXISTS (
        SELECT 1 FROM chat_outbox b WHERE b.connection_id=NEW.connection_id
        AND b.run_id IS NEW.run_id AND b.reply_key IS NEW.reply_key
        AND b.state IN ${review}
        AND (b.created_at,b.rowid)<(NEW.created_at,NEW.rowid)
      ) BEGIN UPDATE chat_outbox SET state='held' WHERE rowid=NEW.rowid; END`);
    // Once, preserve the backlog hidden behind the old connection-wide stop.
    // Only a deliberate per-message decision may release it after the upgrade.
    if (!store.maybe('chat-outbox-policy', 'independent-runs')) {
      store.db.exec(`UPDATE chat_outbox AS q SET state='held'
        WHERE q.state='pending' AND EXISTS (SELECT 1 FROM chat_outbox b
        WHERE ${earlier} AND b.state IN ('failed','uncertain','sending'))`);
      store.put('chat-outbox-policy', { id: 'independent-runs' });
    }
    // A crash between the platform call and its receipt is not proof of failure.
    store.db.exec("UPDATE chat_outbox SET state='uncertain' WHERE state='sending'");
    holdDependentParts(store);
  });
}

// Protect tails even when the user dismisses the head. Never silently release
// part 2 of an interrupted reply, or an attachment without its explanation.
export function holdDependentParts(store: Store, connectionId?: string) {
  store.db
    .prepare(
      `UPDATE chat_outbox AS q SET state='held'
    WHERE ${connectionId ? 'q.connection_id=? AND' : ''} q.state='pending' AND EXISTS (
      SELECT 1 FROM chat_outbox b WHERE ${earlier}
      AND ${sameReply} AND b.state IN ${review})`,
    )
    .run(...(connectionId ? [connectionId] : []));
}

type ChatDelivery = {
  id: string;
  text: string;
  reference: string | null;
  attempts: number;
  reply_plan: string | null;
  run_id: string | null;
};
export function nextChatDelivery(store: Store, connectionId: string, now = Date.now()) {
  return store.db
    .prepare(
      `SELECT q.* FROM chat_outbox q
    WHERE q.connection_id=? AND q.state='pending' AND q.retry_at<=?
    AND NOT EXISTS (SELECT 1 FROM chat_outbox s WHERE s.connection_id=q.connection_id AND s.state='sending')
    AND NOT ${blocked}
    ORDER BY q.created_at,q.rowid LIMIT 1`,
    )
    .get(connectionId, now) as ChatDelivery | undefined;
}

export function reviewDeliveries(store: Store, connectionId: string) {
  return store.db
    .prepare(
      `SELECT q.id,q.state,q.text,q.created_at,q.attempts,q.reference IS NOT NULL AS media,
    ${blocked} AS blocked FROM chat_outbox q WHERE q.connection_id=? AND q.state IN ${review}
    ORDER BY blocked,q.created_at,q.rowid LIMIT 50`,
    )
    .all(connectionId);
}

export function decideDelivery(store: Store, connectionId: string, id: string, retry: boolean) {
  return store.transaction(() => {
    holdDependentParts(store, connectionId);
    return (
      store.db
        .prepare(
          `UPDATE chat_outbox AS q SET state=?,attempts=0,retry_at=0,attempt_key=NULL
      WHERE q.id=? AND q.connection_id=? AND q.state IN ${review} AND NOT ${blocked}`,
        )
        .run(retry ? 'pending' : 'cancelled', id, connectionId).changes === 1
    );
  });
}
