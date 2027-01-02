import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AppError, NotStartedError, errorMessage } from '../foundation/errors.js';
import type {
  CommandGuard,
  CommandJob,
  CommandResult,
  TerminalCursor,
  TerminalLease,
  TerminalPosition,
} from '../contracts/ports.js';
import type { Conversation, Project, Settings } from '../../shared/types.js';
import type { Store } from '../storage/store.js';

export type BrokerLaunch = {
  path: string;
  job: CommandJob;
  settings: Settings;
  ticket: string;
  owner: string;
};
export type BrokerPacket = {
  id: string;
  owner: string;
  position: TerminalPosition;
  data: string | null;
  expires: number;
};
export type BrokerAck = { id: string; error?: string };
export type BrokerSnapshot = {
  stdout: string;
  stderr: string;
  outputEnd: TerminalCursor;
  readyObserved: boolean;
  inputOpen: boolean;
  revision: number;
  ack?: BrokerAck;
  result?: CommandResult;
  error?: string;
  notStarted?: string;
};

type Launch = { guard: CommandGuard; settings: Settings };
const unknown = () =>
  new AppError(
    'EXECUTION_OUTCOME_UNKNOWN',
    'Terminal broker receipt unavailable. Inspect existing output. Never replay a command or input.',
  );
const stale = () =>
  new NotStartedError(
    'TERMINAL_CHANGED',
    'Terminal scope, position or owner changed. Inspect current output and request fresh approval.',
  );

// Private mailbox in the service database. Never export tickets, controller
// identifiers, queued input or launch arguments via the command-job projection.
export function initializeTerminalBroker(store: Store) {
  store.db.exec(`CREATE TABLE IF NOT EXISTS terminal_sessions(
    id TEXT PRIMARY KEY, ticket TEXT NOT NULL, binding TEXT NOT NULL,
    owner TEXT NOT NULL,confirmed TEXT,heartbeat INTEGER NOT NULL,
    version INTEGER NOT NULL DEFAULT 0,snapshot TEXT,packet TEXT,
    armed INTEGER NOT NULL DEFAULT 0,cancelled INTEGER NOT NULL DEFAULT 0,
    done INTEGER NOT NULL DEFAULT 0
  )`);
}

function binding(job: CommandJob) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        job.id,
        job.runId,
        job.conversationId,
        job.command,
        job.cwd,
        job.createdAt,
        job.timeoutSeconds,
        job.effectId,
        job.approvalId,
        job.terminal?.backend,
        job.terminal?.projectId,
        job.terminal?.policyDigest,
      ]),
    )
    .digest('hex');
}

export class TerminalBroker {
  private owner = randomUUID();
  private ticket = '';
  private version = -1;
  private bound = '';
  private closed = new AbortController();
  private busy = false;
  private parked = false;
  private worker?: ChildProcess;
  private lost = false;
  private authorized = false;
  private denial?: NotStartedError;
  private inflight?: { id: string; finish: (error?: Error) => void };
  constructor(
    private store: Store,
    private job: CommandJob,
    private signal: AbortSignal,
    private save: () => void,
    private checkAccess: () => void,
    private restored = false,
  ) {}

  private key() {
    return [this.job.id, this.ticket, this.owner] as const;
  }
  private launch({ settings, guard }: Launch) {
    const {
      commandBackend,
      hostCommandPolicy,
      dockerWorkspace,
      dockerImage,
      dockerUser,
      dockerLimits,
    } = settings;
    const env: NodeJS.ProcessEnv = {};
    for (const key of [
      'PATH',
      'Path',
      'PATHEXT',
      'SystemRoot',
      'WINDIR',
      'COMSPEC',
      'TEMP',
      'TMP',
      'USERPROFILE',
      'HOME',
      'LOCALAPPDATA',
      'APPDATA',
      'LANG',
      'XDG_RUNTIME_DIR',
      'DOCKER_HOST',
      'ELECTRON_RUN_AS_NODE',
    ])
      if (process.env[key]) env[key] = process.env[key];
    try {
      const source = import.meta.url.endsWith('.ts');
      const worker = (this.worker = fork(
        new URL(source ? './terminal-worker.ts' : './terminal-worker.js', import.meta.url),
        [],
        {
          detached: true,
          windowsHide: true,
          cwd: dirname(process.execPath),
          stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
          env,
          execArgv: source ? ['--import', import.meta.resolve('tsx')] : [],
        },
      ));
      worker.unref();
      worker.channel?.unref();
      const lost = () => {
        this.lost = true;
      };
      worker.once('exit', lost);
      worker.on('error', lost);
      worker.once('message', async (message: any) => {
        try {
          if (!message?.check || this.signal.aborted || !worker.connected) throw stale();
          if (settings.commandBackend === 'docker')
            await guard.validateSources?.(message.snapshotRoot);
          if (this.signal.aborted || !worker.connected || this.parked) throw stale();
          guard.validate();
          this.authorized = true;
          worker.send({ go: this.ticket }, (err) => {
            if (err) lost();
          });
        } catch (e) {
          this.denial =
            e instanceof NotStartedError
              ? e
              : new NotStartedError('TERMINAL_LAUNCH', errorMessage(e));
          if (worker.connected) worker.disconnect();
        }
      });
      const launch: BrokerLaunch = {
        path: resolve(this.store.path),
        job: this.job,
        settings: {
          commandBackend,
          hostCommandPolicy,
          dockerWorkspace,
          dockerImage,
          dockerUser,
          dockerLimits,
        } as Settings,
        ticket: this.ticket,
        owner: this.owner,
      };
      worker.send(launch, (err) => {
        if (err) lost();
      });
    } catch (e) {
      throw new NotStartedError(
        'TERMINAL_LAUNCH',
        'Cannot start terminal broker: ' + errorMessage(e),
      );
    }
  }

  private cancel = () => {
    if (this.parked) return;
    this.store.db
      .prepare(
        'UPDATE terminal_sessions SET cancelled=1,packet=NULL WHERE id=? AND ticket=? AND owner=?',
      )
      .run(...this.key());
    if (!this.authorized && this.worker?.connected) this.worker.disconnect();
  };
  park() {
    if (!this.ticket || this.signal.aborted) return false;
    const claimed = this.store.db
      .prepare(
        "UPDATE terminal_sessions SET packet=NULL,owner='' WHERE id=? AND ticket=? AND owner=? AND armed=1 AND cancelled=0 AND done=0",
      )
      .run(...this.key());
    if (!claimed.changes) return false;
    this.parked = true;
    this.close();
    return true;
  }
  get detached() {
    return this.parked;
  }
  close() {
    this.signal.removeEventListener('abort', this.cancel);
    if (this.worker?.connected) this.worker.disconnect();
    this.closed.abort();
    this.inflight?.finish(unknown());
    if (this.job.terminal) this.job.terminal.inputOpen = false;
  }
  dispose() {
    this.close();
    if (this.ticket && !this.parked)
      this.store.db
        .prepare('DELETE FROM terminal_sessions WHERE id=? AND ticket=? AND owner=?')
        .run(...this.key());
  }

  async supervise(launch?: Launch): Promise<CommandResult | undefined> {
    const { job, store } = this;
    const terminal = job.terminal!;
    this.bound = binding(job);
    const started = Date.now();
    if (launch) {
      this.ticket = randomUUID();
      store.db
        .prepare(
          'INSERT INTO terminal_sessions (id,ticket,binding,owner,heartbeat) VALUES(?,?,?,?,?)',
        )
        .run(job.id, this.ticket, this.bound, this.owner, started);
      this.launch(launch);
    } else {
      const joined = store.db
        .prepare(
          'UPDATE terminal_sessions SET owner=?, packet=NULL WHERE id=? AND binding=? RETURNING ticket',
        )
        .get(this.owner, job.id, this.bound);
      if (!joined) throw unknown();
      this.ticket = String(joined.ticket);
    }
    this.signal.addEventListener('abort', this.cancel, { once: true });
    if (this.signal.aborted) this.cancel();
    const poll = store.db.prepare(
      'SELECT confirmed,heartbeat,version,CASE WHEN version<>? THEN snapshot END AS snapshot,done,cancelled FROM terminal_sessions WHERE id=? AND ticket=? AND owner=?',
    );
    while (!this.parked) {
      const row = poll.get(this.version, ...this.key());
      if (!row) throw unknown();
      if (row.snapshot && (row.confirmed === this.owner || row.done)) {
        const data = JSON.parse(String(row.snapshot)) as BrokerSnapshot;
        this.version = Number(row.version);
        job.stdout = data.stdout;
        job.stderr = data.stderr;
        job.outputEnd = data.outputEnd;
        job.readyObserved = data.readyObserved;
        const wasOpen = terminal.inputOpen;
        terminal.revision = data.revision;
        terminal.inputOpen = !!(
          data.inputOpen &&
          !row.done &&
          !row.cancelled &&
          !this.closed.signal.aborted
        );
        if (this.restored && !row.done) terminal.reconnectedAt ??= Date.now();
        this.save();
        if (data.ack && data.ack.id === this.inflight?.id)
          this.inflight.finish(
            !data.ack.error
              ? undefined
              : data.ack.error === 'EXECUTION_OUTCOME_UNKNOWN'
                ? unknown()
                : stale(),
          );
        if (wasOpen && !terminal.inputOpen) this.closed.abort();
        if (row.done) {
          if (this.denial) throw this.denial;
          if (data.notStarted)
            throw new NotStartedError(data.notStarted, data.error || 'Launch failed.');
          if (!data.result)
            throw new AppError('EXECUTION_OUTCOME_UNKNOWN', data.error || unknown().message);
          return data.result;
        }
      }
      if (this.lost || Date.now() - Math.max(started, Number(row.heartbeat)) > 15000) {
        if (this.denial) throw this.denial;
        if (!this.authorized && launch)
          throw new NotStartedError(
            'TERMINAL_LAUNCH',
            'Terminal broker stopped before authorization.',
          );
        throw unknown();
      }
      await delay(80);
    }
  }

  private check(position: TerminalPosition) {
    this.checkAccess();
    const { store, job } = this;
    const current = store.get<CommandJob>('command-job', job.id);
    const conversation = store.get<Conversation>('conversation', job.conversationId);
    if (this.restored) {
      const project =
        conversation.projectId && store.maybe<Project>('project', conversation.projectId);
      const run = store.maybeRunHeader(job.runId);
      if (
        !project ||
        project.removedAt ||
        !project.folders.includes(job.cwd) ||
        run?.status !== 'interrupted' ||
        run.conversationId !== job.conversationId
      )
        throw stale();
    }
    if (
      this.closed.signal.aborted ||
      this.signal.aborted ||
      !job.terminal?.inputOpen ||
      current.status !== 'running' ||
      binding(current) !== this.bound ||
      binding(job) !== this.bound ||
      conversation.projectId !== job.terminal.projectId ||
      conversation.archived ||
      !store.db
        .prepare(
          "SELECT 1 FROM effects WHERE id=? AND run_id=? AND tool='background_command' AND state='started'",
        )
        .get(job.effectId, job.runId) ||
      position.revision !== job.terminal.revision ||
      position.stdout !== job.outputEnd?.stdout ||
      position.stderr !== job.outputEnd.stderr
    )
      throw stale();
  }
  reserve(expected: TerminalPosition): TerminalLease {
    this.check(expected);
    if (this.busy)
      throw new NotStartedError('TERMINAL_BUSY', 'Another terminal approval is pending.');
    this.busy = true;
    let used = false,
      released = false;
    return {
      signal: this.closed.signal,
      release: () => {
        if (!released) {
          this.busy = false;
          released = true;
        }
      },
      commit: async (data, before) => {
        if (used || released) throw stale();
        used = true;
        this.check(expected);
        const packet: BrokerPacket = {
          id: randomUUID(),
          owner: this.owner,
          position: expected,
          data,
          expires: Date.now() + 4000,
        };
        before();
        const claimed = this.store.db
          .prepare(
            'UPDATE terminal_sessions SET packet=? WHERE id=? AND ticket=? AND owner=? AND confirmed=owner AND version=? AND done=0 AND cancelled=0 AND packet IS NULL',
          )
          .run(JSON.stringify(packet), ...this.key(), this.version);
        if (!claimed.changes) throw stale();
        await new Promise<void>((resolve, reject) => {
          const finish = (err?: Error) => {
            clearTimeout(timer);
            this.inflight = undefined;
            if (err) reject(err);
            else resolve();
          };
          const timer = setTimeout(() => {
            this.closed.abort();
            this.job.terminal!.inputOpen = false;
            finish(unknown());
            this.save();
          }, 6000);
          this.inflight = { id: packet.id, finish };
        });
      },
    };
  }
}
