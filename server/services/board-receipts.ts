import path from 'node:path';
import { createHash } from 'node:crypto';
import type { Conversation, Project, Run } from '../../shared/types.js';
import type { CommandJob } from '../contracts/ports.js';
import { batchNotComplete } from '../foundation/job-receipt.js';
import type { Store } from '../storage/store.js';
import type { Board, BoardTask } from './task-board.js';
import type { ArtifactStamp, TaskObservation } from './verification.js';

// Execution facts, never instructions or authorization. "Current" means matching
// input hashes. "Corroborated" is weaker: a known check with matching scope,
// positive counters and file chronology. Neither alone grants acceptance.
export interface BoardReceipt {
  eventId: number;
  runId: string;
  at: number;
  status: 'passed' | 'failed' | 'uncertain';
  binding: 'current' | 'corroborated' | 'historical' | 'partial';
  paths: string[];
  checks: string[];
  summary: string;
}

const canonical = (p: string) => p.replaceAll('\\', '/').replace(/^@0\//, '').replace(/^\.\//, '');
const safeName = /^(?:[\p{L}\p{N}_-][\p{L}\p{N}_.-]*\/)*[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u;
function local(c?: Conversation) {
  return (
    c &&
    c.projectId &&
    !c.archived &&
    !c.remoteChatOnly &&
    !c.remoteMemoryOnly &&
    !c.remoteSharedKnowledge &&
    !c.parentId &&
    !c.isolationId &&
    (!c.allowedTools || c.allowedTools.includes('read_file'))
  );
}
function ordinary(r: Run) {
  return (
    !r.parentRunId &&
    !r.depth &&
    !r.controlTicket &&
    !r.scheduledTaskId &&
    !r.recoveryOnly &&
    !r.recoveredFrom &&
    ['completed', 'interrupted', 'failed'].includes(r.status)
  );
}

type Check = { file: string; name: string };
type Observation = Pick<BoardReceipt, 'eventId' | 'runId' | 'at' | 'status'> & {
  start: number;
  startedAt: number;
  checks: Check[];
  versions: TaskObservation[];
  reports: Map<string, string>;
  counts: string;
};
// Recognize a deliberately small, literal check grammar. A log that merely
// spells a command, a dynamic shell expression or a permissive pipeline is not a check.
function checks(command: string, folder: number) {
  const result: Check[] = [];
  if (command.length > 1024 || /[^\p{N}\p{L}_.:/ =\-\\&]/u.test(command)) return [];
  const segments = command.split(/\s*&&\s*/);
  if (segments.length > 8) return [];
  for (const part of segments) {
    const normalized = part.trim().replaceAll('\\', '/');
    if (/^set (?:PYTHONIOENCODING=utf-?8|PYTHONUTF8=1)$/i.test(normalized)) continue;
    if (/[&:]/.test(normalized)) return [];
    const prefix = folder ? '@' + folder + '/' : '';
    const test =
      /^(?:python(?:3(?:\.\d+)?)?|py) -m (?:unittest|pytest) ([\w./-]+)(?: -(?:v|q))?$/.exec(
        normalized,
      );
    if (test) {
      const key = test[1].endsWith('.py') ? test[1] : test[1].replaceAll('.', '/') + '.py';
      if (!safeName.test(key)) return [];
      result.push({ file: prefix + key, name: prefix + key + ' test' });
      continue;
    }
    const script =
      /^(?:python(?:3(?:\.\d+)?)?|py|node|tsx|bun|bash|sh|pwsh)(?: -X utf8)?(?: --test)? (?:\.\/)?([^ ]+\.(?:py|[cm]?[jt]s|sh|ps1))(?: (--(?:check|verify|validate|test)))?$/iu.exec(
        normalized,
      );
    if (!script || !safeName.test(script[1]) || script[1].length > 180) return [];
    const file = prefix + script[1];
    if (
      script[2] ||
      normalized.includes(' --test ') ||
      /(?:^|[./_-])(?:check|test|verify|validate|probe)(?:[._-]|$)/i.test(file)
    )
      result.push({ file, name: file + ' ' + (script[2] ?? 'test') });
  }
  return result;
}

function diagnostics(output: string) {
  // No raw command, path from a log or free-form stdout goes into the result.
  const counts = new Set<string>(),
    reports = new Map<string, string>();
  for (const m of output.matchAll(
    /(?:^|\n)\s*(?:Ran (\d{1,7}) tests?\b|(?:# |ℹ )?(?:pass(?:ed)?|tests) (\d{1,7})\b|(\d{1,7}) passed\b)/gi,
  )) {
    const total = Number(m[1] ?? m[2] ?? m[3]);
    if (total > 0) counts.add(total + ' tests');
  }
  if (/^\s*OK\s*$/m.test(output) && counts.size) counts.add('OK');
  for (const line of output.split(/\r?\n/)) {
    const row = /^([\w.-]{1,100})\s*\|\s*(.{1,600})$/.exec(line.trim());
    if (!row) continue;
    const facts = Array.from(
      row[2].matchAll(
        /\b\d{1,9}(?:\/\d{1,9})? (?:(?:checked |emitted )?(?:rows?|records?|files?|links?)|sources?|cells?|scenarios?|tests?|check ids?|checks?|cases?|entries|items?|ballots?|rules?|catalogs?|inputs?|outputs?|passed|complete|blocked)\b|(?:total|body|partial|points|paths|cases|independent|verified|marked|items|count|checks|errors)['"]?\s*:\s*\d{1,9}\b/gi,
      ),
      (m) => m[0].replace(/["']/g, ''),
    ).slice(0, 8);
    // A classifier may precede a count noun. Omit arbitrary labels.
    for (const m of row[2].matchAll(/\b(\d{1,9}) [a-z]{1,24} (files?|tests?|items?)\b/gi))
      facts.push(m[1] + ' ' + m[2]);
    if (facts.length) reports.set(row[1], facts.join(', '));
  }
  return { counts: [...counts].slice(0, 4).join(', '), reports };
}

function isRoot(cwd: unknown, root: string) {
  if (typeof cwd !== 'string') return false;
  const windows = /^[a-z]:[\\/]/i.test(root);
  const p = windows ? path.win32 : path.posix;
  return p.isAbsolute(root) && p.isAbsolute(cwd) && !p.relative(root, cwd);
}

// A dispatch snapshot may only mean "waiting for approval". Require the host's
// terminal event, durable job and completed effect to agree on this invocation.
function backgroundResult(
  store: Store,
  terminalId: number | undefined,
  launch: CommandJob & { jobId: string },
  context: {
    runId: string;
    chat: string;
    command: string;
    root: string;
    startedAt: number;
    dispatchId: number;
    dispatchAt: number;
  },
) {
  const { runId, chat, command, root, startedAt, dispatchId, dispatchAt } = context;
  if (
    !terminalId ||
    terminalId <= dispatchId ||
    launch.id !== launch.jobId ||
    launch.runId !== runId ||
    launch.conversationId !== chat ||
    launch.command !== command ||
    !isRoot(launch.cwd, root) ||
    !['waiting_approval', 'running'].includes(launch.status) ||
    launch.notStarted ||
    launch.error ||
    launch.result ||
    !Number.isSafeInteger(launch.createdAt) ||
    launch.createdAt < startedAt ||
    launch.createdAt > dispatchAt
  )
    return;
  const event = store.eventById(chat, terminalId);
  if (event?.type !== 'command.background' || event.runId !== runId || event.createdAt < dispatchAt)
    return;
  const job = store.maybe<CommandJob>('command-job', launch.jobId);
  if (
    !job?.result ||
    job.id !== launch.jobId ||
    job.runId !== runId ||
    job.conversationId !== chat ||
    job.command !== command ||
    job.cwd !== launch.cwd ||
    job.approvalId !== launch.approvalId ||
    job.explicitlyBackground !== launch.explicitlyBackground ||
    job.timeoutSeconds !== launch.timeoutSeconds ||
    job.createdAt !== launch.createdAt ||
    !Number.isSafeInteger(job.updatedAt) ||
    job.updatedAt < dispatchAt ||
    job.updatedAt > event.createdAt ||
    !['completed', 'failed'].includes(job.status) ||
    job.notStarted ||
    job.error ||
    job.errorCode ||
    !job.effectId ||
    (launch.effectId && launch.effectId !== job.effectId)
  )
    return;
  const final = event.data;
  const { result } = job;
  if (
    final.id !== job.id ||
    final.jobId !== job.id ||
    final.runId !== runId ||
    final.conversationId !== chat ||
    final.effectId !== job.effectId ||
    final.status !== job.status ||
    final.command !== command ||
    final.cwd !== job.cwd ||
    final.approvalId !== job.approvalId ||
    final.explicitlyBackground !== job.explicitlyBackground ||
    final.timeoutSeconds !== job.timeoutSeconds ||
    final.notStarted ||
    final.error ||
    final.errorCode ||
    final.createdAt !== job.createdAt ||
    final.updatedAt !== job.updatedAt ||
    typeof result.stdout !== 'string' ||
    typeof result.stderr !== 'string' ||
    job.stdout !== result.stdout ||
    job.stderr !== result.stderr ||
    !isRoot(result.execution?.cwd, root)
  )
    return;
  // The displayed tails and the effect ledger can truncate independently. Do
  // not reconstruct clipped receipts from an assistant answer or a later poll.
  const encoded = JSON.stringify(result);
  if (encoded.length > 20000 || JSON.stringify(final.result) !== encoded) return;
  const ref = store.maybe<{ id: string; runId: string; jobId: string; protocol: string }>(
    'effect-reference',
    job.effectId,
  );
  if (
    ref?.id !== job.effectId ||
    ref.runId !== runId ||
    ref.protocol !== 'command-job' ||
    ref.jobId !== job.id
  )
    return;
  const effect = store.db
    .prepare(
      `SELECT 1 FROM effects WHERE id=? AND run_id=? AND tool='background_command'
    AND state='completed' AND json_extract(args,'$.command')=? AND json_extract(args,'$.cwd')=?
    AND json_extract(args,'$.timeoutSeconds')=? AND result=?`,
    )
    .get(job.effectId, runId, command, job.cwd, job.timeoutSeconds, encoded);
  if (effect)
    return {
      eventId: terminalId,
      at: event.createdAt,
      result,
      completed:
        job.status === 'completed' && result.truncated === false && result.timedOut === false,
    };
}

// The scoped query reads only command receipts and changed path names. The
// matching start must belong to that very run, conversation and call ID.
function history(store: Store, source: Run, board: Board, peers: string[]) {
  const rows: Observation[] = [];
  const changes = new Map<string, number>();
  const chat = store.maybe<Conversation>('conversation', source.conversationId);
  if (
    !chat ||
    !local(chat) ||
    !ordinary(source) ||
    source.id !== board.id ||
    JSON.stringify(store.maybe('task-board', board.id)) !== JSON.stringify(board)
  )
    return { rows, changes };
  const project = store.maybe<Project>('project', chat.projectId!);
  if (!project || project.removedAt || !project.folders?.length) return { rows, changes };
  const roots = project.folders;
  const scope = JSON.stringify(roots);
  const key = createHash('sha256')
    .update(JSON.stringify([project.id, roots]))
    .digest('hex');
  const enrolled = (id: string) => store.maybe<{ key: string }>('board-workspace', id)?.key ?? key;
  if (enrolled(board.id) !== key) return { rows, changes };
  const metadata = store.maybeRunHeader(source.id);
  if (!metadata || metadata.conversationId !== chat.id || !ordinary(metadata))
    return { rows, changes };
  const floor = Number(
    store.db
      .prepare("SELECT min(id) AS id FROM events WHERE run_id=? AND type='plan.updated'")
      .get(source.id)?.id ?? 0,
  );
  const list = store.db.prepare(`
    SELECT e.id,e.run_id,e.created_at,e.type,
      CASE WHEN e.type='file.changed' THEN json_extract(e.data,'$.path')
           WHEN e.type='command.background' THEN json_extract(e.data,'$.jobId')
           WHEN length(e.data)<=512000 THEN e.data END AS value
    FROM events e INDEXED BY events_conversation_type
    JOIN run_metadata r ON e.run_id=r.id AND r.conversation_id=e.conversation_id
    WHERE e.conversation_id=? AND e.type=? AND e.id>=? AND r.created_at>=?
          AND (e.type='file.changed' OR (e.type='tool.completed' AND json_extract(e.data,'$.name')='run_command')
               OR (e.type='command.background' AND json_extract(e.data,'$.status') NOT IN ('running','waiting_approval')))
    ORDER BY e.id DESC LIMIT 257`);
  const starts = store.db.prepare(`
    SELECT id,created_at,data FROM events WHERE run_id=? AND type='tool.started'
      AND json_extract(data,'$.callId')=? AND conversation_id=? AND id<? AND id>=?
    ORDER BY id DESC LIMIT 2`);
  const eligible = new Map<string, boolean>();
  let oldest = 0;
  for (const id of new Set([chat.id, ...peers.slice(0, 8)])) {
    const c = store.maybe<Conversation>('conversation', id);
    if (
      !c ||
      !local(c) ||
      c.projectId !== project.id ||
      c.profileId !== chat.profileId ||
      store.unknownEffects(id).length ||
      // A newly authorized continuation has its initial input pending while
      // computing this digest. The caller separately rejects later steering.
      (id !== chat.id && store.pendingUserInbox(id).length)
    )
      continue;
    if (
      id !== chat.id &&
      store.db
        .prepare(
          "SELECT 1 FROM run_metadata WHERE conversation_id=? AND json_extract(data,'$.status') NOT IN ('completed','failed','interrupted') LIMIT 1",
        )
        .get(id)
    )
      continue;
    const terminals = new Map<string, number>();
    for (const type of ['file.changed', 'command.background', 'tool.completed']) {
      const events = list.all(id, type, floor, metadata.createdAt);
      if (events.length === 257) oldest = Math.max(oldest, Number(events.pop()!.id));
      for (const e of events) {
        if (typeof e.value !== 'string') continue;
        const eventId = Number(e.id);
        if (type === 'command.background') {
          // Multiple terminal events make this job ambiguous.
          terminals.set(e.value, terminals.has(e.value) ? 0 : eventId);
          continue;
        }
        if (type === 'file.changed') {
          const p = canonical(e.value);
          changes.set(p, Math.max(eventId, changes.get(p) ?? 0));
          continue;
        }
        const runId = String(e.run_id);
        if (!eligible.has(runId)) {
          const r = store.runHeader(runId);
          eligible.set(
            runId,
            ordinary(r) &&
              !store.maybe('team-space', runId) &&
              (!r.profileId || r.profileId === c.profileId) &&
              enrolled(runId) === key,
          );
        }
        if (!eligible.get(runId)) continue;
        const d = JSON.parse(e.value);
        if (
          d.parentCallId ||
          !d.callId ||
          typeof d.callId !== 'string' ||
          typeof d.output !== 'string' ||
          d.output.length > 32000
        )
          continue;
        const matching = starts.all(runId, d.callId, id, eventId, floor);
        if (matching.length !== 1) continue;
        const start = matching[0];
        const s = JSON.parse(String(start.data));
        if (s.name !== 'run_command' || s.parentCallId || typeof s.arguments?.command !== 'string')
          continue;
        const folder = s.arguments.folder ?? 0;
        if (!Number.isSafeInteger(folder) || !roots[folder]) continue;
        const scripts = checks(s.arguments.command, folder);
        if (!scripts.length) continue;
        let out;
        try {
          out = JSON.parse(d.output);
        } catch {
          continue;
        }
        const startedAt = Number(start.created_at),
          at = Number(e.created_at);
        if (startedAt < metadata.createdAt || startedAt > at) continue;
        const detached = s.arguments.background === true || d.outcome?.code === 'COMMAND_SCHEDULED';
        let terminal;
        if (detached) {
          if (
            typeof out?.jobId !== 'string' ||
            !out.jobId ||
            s.arguments.timeoutSeconds !== out.timeoutSeconds ||
            d.outcome?.status !== 'succeeded' ||
            (s.arguments.background === true
              ? d.outcome.code !== 'OK' || out.explicitlyBackground !== true
              : out.autoBackground !== true ||
                out.explicitlyBackground !== false ||
                d.outcome.executionStarted !== true)
          )
            continue;
          terminal = backgroundResult(store, terminals.get(out.jobId), out, {
            runId,
            chat: id,
            command: s.arguments.command,
            root: roots[folder],
            startedAt,
            dispatchId: eventId,
            dispatchAt: at,
          });
          if (!terminal) continue;
          out = terminal.result;
        } else if (out?.jobId) continue;
        if (
          !['approval-host', 'native-windows'].includes(out?.execution?.backend) ||
          !isRoot(out.execution.cwd, roots[folder])
        )
          continue;
        // A before/after stamp on dispatch does not bracket a background check.
        const versions: TaskObservation[] =
          !detached && Array.isArray(d.verification?.tasks) ? d.verification.tasks : [];
        if (versions.some((v) => v?.before?.scope !== scope || v?.after?.scope !== scope)) continue;

        const output = String(out.stdout ?? '') + '\n' + String(out.stderr ?? '');
        const failure =
          (Number.isInteger(out.code) && out.code !== 0) ||
          /^(?:FAIL(?:ED)?(?:\s|$)|(?:# |ℹ )?fail [1-9]|\d*[1-9]\d* failed\b|(?:error|traceback):)/im.test(
            output,
          );
        const ok =
          (terminal
            ? terminal.completed
            : d.outcome?.status === 'succeeded' &&
              d.outcome.code === 'OK' &&
              d.outcome.executionStarted === true) &&
          out.code === 0 &&
          !out.timedOut &&
          !out.aborted &&
          !out.error &&
          !out.notStarted &&
          !out.truncated &&
          (!out.status || out.status === 'completed') &&
          !batchNotComplete(out.stdout) &&
          d.verification?.passed !== false;
        rows.push({
          eventId: terminal?.eventId ?? eventId,
          at: terminal?.at ?? at,
          runId,
          start: Number(start.id),
          startedAt,
          checks: scripts,
          status: failure ? 'failed' : ok ? 'passed' : 'uncertain',
          versions: d.verification?.passed === true ? versions : [],
          ...diagnostics(output),
        });
      }
    }
  }
  return {
    rows: rows.filter((r) => r.start > oldest).sort((a, b) => b.eventId - a.eventId),
    changes,
    scope,
  };
}

// Callers must resolve these names through the guarded project FileScope before
// collecting metadata. No command string or generated path is ever evaluated.
export function receiptPaths(store: Store, source: Run, board: Board, peers: string[] = []) {
  return [
    ...new Set(
      history(store, source, board, peers).rows.flatMap((r) => r.checks.map((c) => c.file)),
    ),
  ].slice(0, 48);
}

function snapshot(t: BoardTask, version: ArtifactStamp, row: Observation) {
  const matches = row.versions.filter(
    (v) => v.taskId === t.id && v.before.scope === version.scope && v.after.scope === version.scope,
  );
  if (matches.length !== 1) return { exact: false, mismatch: false, overlap: false };
  const { before, after } = matches[0];
  let overlap = false,
    mismatch = false;
  for (const p of Object.keys(version.files)) {
    for (const stamp of [before, after]) {
      if (!stamp.files || !Object.hasOwn(stamp.files, p)) continue;
      if (stamp.files[p] !== version.files[p]) mismatch = true;
      else if (t.artifacts?.includes(p)) overlap = true;
    }
  }
  const exact =
    overlap &&
    !mismatch &&
    [before, after].every(
      (v) =>
        v.complete &&
        JSON.stringify(v.files) === JSON.stringify(version.files) &&
        JSON.stringify(v.manifests ?? []) === JSON.stringify(version.manifests ?? []) &&
        JSON.stringify(v.directories ?? []) === JSON.stringify(version.directories ?? []),
    );
  return { exact, mismatch, overlap };
}

export function collectBoardReceipts(
  store: Store,
  source: Run,
  board: Board,
  versions: Map<string, ArtifactStamp>,
  peers: string[] = [],
  fileTimes?: Map<string, number>,
) {
  const result = new Map<string, BoardReceipt[]>();
  const { rows, changes, scope } = history(store, source, board, peers);
  const times = new Map(Array.from(fileTimes ?? [], ([p, time]) => [canonical(p), time]));
  // A slow background check can finish after a newer failed check. Only a
  // fresh start after that failure can restore corroboration for this label.
  const latestFailure = new Map<string, number>();
  for (const row of rows) {
    if (row.status === 'passed') continue;
    for (const { name } of row.checks)
      if (!latestFailure.has(name)) latestFailure.set(name, row.eventId);
  }
  for (const t of board.tasks) {
    const v = versions.get(t.id);
    if (
      !v?.complete ||
      v.scope !== scope ||
      !t.artifacts?.length ||
      !t.artifacts.every((p) => Object.hasOwn(v.files, p) && v.files[p])
    )
      continue;
    const required = new Set(Object.keys(v.files).map(canonical));
    const cited = new Set(
      rows
        .filter(
          (r) =>
            r.runId === source.id &&
            r.status === 'passed' &&
            t.evidence.includes(r.eventId) &&
            r.versions.some((o) => o.taskId === t.id && o.after.scope === v.scope),
        )
        .flatMap((r) => r.checks.map((c) => c.name)),
    );
    const found: BoardReceipt[] = [];
    const requested = new Set(
      t.acceptance
        .replaceAll('\\', '/')
        .split(/[^\w./@ -]+/)
        .flatMap((p) => {
          const words = p.split(/ +/);
          return words.map((w, i) => w + ' ' + words[i + 1]);
        }),
    );
    for (const row of rows) {
      const checks = row.checks.filter(
        (c) => cited.has(c.name) || required.has(c.file) || requested.has(c.name),
      );
      const evidence = snapshot(t, v, row);
      const counters = t.artifacts.flatMap((p) => {
        const name = path.posix.basename(canonical(p));
        const facts = row.reports.get(name);
        return facts ? [name + ' ' + facts] : [];
      });
      if (!checks.length && !evidence.overlap && !counters.length) continue;
      const relevant = checks.length ? checks : row.checks;
      const labels = relevant.map((c) => c.name);
      const changed = (p: string) =>
        (changes.get(p) ?? 0) > row.start || (times.get(p) ?? 0) > row.startedAt;
      // Filesystem and wall clocks may have different granularity. Treat a
      // near-simultaneous edit as ambiguous unless its exact hash was captured.
      const precedes = (p: string) =>
        Number.isFinite(times.get(p)) && times.get(p)! > 0 && times.get(p)! + 2000 < row.startedAt;
      const files = [...required, ...relevant.map((c) => c.file)];
      const obsolete =
        files.some(changed) ||
        evidence.mismatch ||
        labels.some(
          (c) => (latestFailure.get(c) ?? 0) > row.start && latestFailure.get(c) !== row.eventId,
        );
      const stats = [...counters, row.counts].filter(Boolean).join('; ').slice(0, 420);
      const corroborated =
        files.every(precedes) &&
        !!stats &&
        (checks.length > 0 || (evidence.overlap && counters.length > 0));
      const binding = obsolete
        ? 'historical'
        : row.status !== 'passed'
          ? 'partial'
          : evidence.exact &&
              (checks.length || counters.length) &&
              relevant.every((c) => required.has(c.file) || precedes(c.file))
            ? 'current'
            : corroborated
              ? 'corroborated'
              : 'partial';
      found.push({
        eventId: row.eventId,
        runId: row.runId,
        at: row.at,
        status: row.status,
        binding,
        checks: labels,
        paths: t.artifacts,
        summary: stats,
      });
      if (found.length >= 8) break;
    }
    if (found.length) result.set(t.id, found);
  }
  return result;
}
