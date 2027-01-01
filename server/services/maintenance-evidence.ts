import { setImmediate as yieldLoop } from 'node:timers/promises';
import type { Store } from '../storage/store.js';

// Events are append-only. Index only candidate IDs, never evidence text or eligibility.
// A replay/restart can always reconstruct this disposable, process-local index.
export class MaintenanceEvidence {
  private pages = new Map<string, { through: number; ids: number[]; born: number }>();
  constructor(private store: Store) {}
  async warm(conversation: string, signal: AbortSignal) {
    const db = this.store.db;
    const last = Number(
      db
        .prepare(
          "SELECT max(id) AS id FROM events WHERE conversation_id=? AND type='tool.completed'",
        )
        .get(conversation)?.id || 0,
    );
    const old = this.pages.get(conversation);
    const state =
      old && old.through <= last && Date.now() - old.born < 3600000
        ? old
        : { through: 0, ids: [], born: Date.now() };
    if (old === state && state.through === last) return;
    const read =
      db.prepare(`SELECT id, json_extract(data,'$.verification.passed') IS NOT NULL OR json_extract(data,'$.outcome.status')='failed' AS candidate
      FROM events INDEXED BY events_conversation_type WHERE conversation_id=? AND type='tool.completed' AND id>? AND id<=? ORDER BY id LIMIT 32`);
    while (state.through < last) {
      signal.throwIfAborted();
      const rows = read.all(conversation, state.through, last);
      if (!rows.length) break;
      for (const row of rows) {
        state.through = Number(row.id);
        if (row.candidate) state.ids.push(state.through);
      }
      // No live SQLite iterator, reader or write transaction across ticks.
      await yieldLoop();
    }
    this.pages.delete(conversation);
    if (this.pages.size >= 512) this.pages.delete(this.pages.keys().next().value!);
    this.pages.set(conversation, state);
  }
  current(conversation: string) {
    const state = this.pages.get(conversation);
    const ids = state?.ids || [];
    const db = this.store.db;
    const where =
      "conversation_id=? AND type='tool.completed' AND (json_extract(data,'$.verification.passed') IS NOT NULL OR json_extract(data,'$.outcome.status')='failed')";
    // Always re-check actual rows, including after model latency. Deleted evidence
    // cannot be resurrected by a cache hit. New receipts remain visible immediately.
    const rows = [];
    for (let start = 0; start < ids.length; start += 128) {
      const part = ids.slice(start, start + 128);
      rows.push(
        ...db
          .prepare(
            `SELECT id,data,created_at,run_id FROM events NOT INDEXED WHERE id IN (${part.map(() => '?').join(',')}) AND ${where} ORDER BY id`,
          )
          .all(...part, conversation),
      );
    }
    rows.push(
      ...db
        .prepare(
          `SELECT id,data,created_at,run_id FROM events INDEXED BY events_conversation_type WHERE ${where} AND id>? ORDER BY id`,
        )
        .all(conversation, state?.through || 0),
    );
    return rows as { id: number; data: string; created_at: number; run_id: string }[];
  }
}
