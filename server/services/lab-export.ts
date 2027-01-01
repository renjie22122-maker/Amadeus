import type { Store } from '../storage/store.js';
import type { Conversation, Project } from '../../shared/types.js';
import type { ConfigurationPort } from '../contracts/ports.js';
import { randomUUID } from 'node:crypto';
import { assert } from '../foundation/errors.js';
import { workspaceAllowed } from '../../shared/lab-workspace.js';
import { LabStore } from './lab-store.js';

interface ExportFile {
  projectId: string;
  conversationId: string;
  runId: string;
  key: string;
  version: number;
  format: 'json' | 'md' | 'csv';
  body: string;
}
type Ticket = ExportFile & { expires: number; timer: ReturnType<typeof setTimeout> };
const tickets = new WeakMap<Store, Map<string, Ticket>>();
const lifetime = 5 * 60_000;

// A download is one in-memory capability for one previously approved snapshot.
// No arbitrary filename or destination is accepted; restarting invalidates it.
export function issueLabExport(store: Store, file: ExportFile) {
  const cache = tickets.get(store) ?? new Map<string, Ticket>();
  tickets.set(store, cache);
  assert(
    cache.size < 32 && Buffer.byteLength(file.body) <= 1024 * 1024,
    'LAB_EXPORT_LIMIT',
    'Too many pending or oversized reports.',
  );
  const token = randomUUID();
  const timer = setTimeout(() => cache.delete(token), lifetime);
  timer.unref();
  cache.set(token, { ...file, expires: Date.now() + lifetime, timer });
  return token;
}

export function takeLabExport(
  store: Store,
  config: ConfigurationPort,
  token: string,
  conversationId: string,
  runId: string,
) {
  const cache = tickets.get(store);
  const ticket = cache?.get(token);
  const unavailable = '下载已失效或无权限，请在原本机项目中重新申请导出。';
  assert(
    ticket &&
      ticket.expires > Date.now() &&
      ticket.conversationId === conversationId &&
      ticket.runId === runId,
    'LAB_EXPORT_GONE',
    unavailable,
    410,
  );
  const live = store.maybe<Conversation>('conversation', conversationId);
  const project = store.maybe<Project>('project', ticket.projectId);
  const run = store.maybeRunHeader(runId);
  assert(
    live &&
      live.projectId === ticket.projectId &&
      !live.archived &&
      !live.allowedTools &&
      !live.remoteChatOnly &&
      !live.remoteMemoryOnly &&
      !live.remoteSharedKnowledge &&
      !live.parentId &&
      !live.isolationId &&
      live.permission !== 'read-only' &&
      project &&
      !project.removedAt &&
      run?.commandMode === 'lab' &&
      run.conversationId === conversationId &&
      run.status === 'completed' &&
      !run.parentRunId &&
      !run.scheduledTaskId &&
      !run.controlTicket &&
      workspaceAllowed(config.get().labWorkspacePolicy, 'export'),
    'LAB_EXPORT_SCOPE',
    unavailable,
    403,
  );
  const current = new LabStore(store, ticket.projectId, conversationId).get(ticket.key);
  assert(
    current && !current.archived && current.version === ticket.version,
    'LAB_EXPORT_STALE',
    unavailable,
    409,
  );
  cache!.delete(token);
  clearTimeout(ticket.timer);
  return {
    fileName: 'lab-' + ticket.key + '-v' + ticket.version + '.' + ticket.format,
    body: ticket.body,
  };
}
