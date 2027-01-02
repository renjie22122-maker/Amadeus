import { EventEmitter } from 'node:events';
import { pendingReceipt } from '../foundation/job-receipt.js';
import type { Run, Settings } from '../../shared/types.js';
import { Store, id } from '../storage/store.js';
import { execute } from './process.js';
import { trackHostProcess } from './process-identity.js';
import { assert, abortError, errorMessage, NotStartedError } from '../foundation/errors.js';
import type {
  CommandJob,
  CommandGuard,
  TerminalCursor,
  TerminalPosition,
} from '../contracts/ports.js';
import { TerminalChannel, appendOutput, outputPage } from './terminal.js';
import { initializeTerminalBroker, TerminalBroker } from './terminal-broker.js';
export type { CommandJob } from '../contracts/ports.js';

/** Give the same host guidance on both the completion notification and later job inspection. */
export function backgroundGuidance(job: CommandJob) {
  if (job.status === 'running' && job.terminal?.reconnectedAt)
    return 'The original terminal has reconnected. Inspect current output. After an interrupted run only the local user can supply a new confirmed input via Background tasks. Never replay commands or previous input.';
  if (job.status === 'running' && job.terminal)
    return 'Use terminal_output with this job id and advance its next cursor. Reconnect to the same job after a UI disconnect. Inspect the current prompt. Only terminal_input with fresh human approval can send a line or EOF. Do not send secrets or auto-retry input. Close the session when done. An open stream does not prove the program needs input.';
  if (job.status === 'completed' && pendingReceipt(job.result?.stdout))
    return 'The local command ended with an outstanding external receipt. Check that same ID and verify output files before dependent steps. Never infer completion from the wrapper exit code or resubmit the job.';
  if (job.status === 'waiting_approval')
    return 'Approval snapshot only. The reviewer may decide asynchronously. Inspect background_commands with jobId before reporting a blocker. Do not resubmit or ask the user to approve an already answered request.';
  if (!job.notStarted) return;
  if (job.errorCode === 'PROCESS_IDENTITY_CHANGED')
    return 'Nothing started. Ownership changed. Never reuse a PID. Check the original job and prefer a non-disruptive alternative.';
  if (job.errorCode === 'REVIEW_DEFERRED')
    return 'No approval was granted. The command never started. Do not repeat the proposal. Finish independent work and report the pending decision.';
  if (job.errorCode === 'REVIEW_INSTRUCTIONS_CHANGED')
    return 'Nothing started. Consider the latest human instruction before proposing a new action. Do not repeat a cancelled action.';
  if (job.errorCode === 'REVIEW_NEEDS_EVIDENCE' || job.errorCode === 'REVIEW_SOURCE_CHANGED')
    return 'Command did NOT start. No approval was granted. First do independent read-only checks within existing permissions. Do not repeat the original command. Only request a new review with changed evidence or a narrower proposal.';
  return 'Command did not start. Respect the original decision and scope. Do not resubmit it automatically.';
}

export class BackgroundCommands {
  private active = new Map<
    string,
    {
      controller: AbortController;
      task: Promise<void>;
      job: CommandJob;
      channel?: TerminalChannel | TerminalBroker;
    }
  >();
  private events = new EventEmitter();
  constructor(
    private store: Store,
    private notify: (job: CommandJob) => void = () => {},
  ) {
    this.events.setMaxListeners(200);
    if (store.path && store.path !== ':memory:') initializeTerminalBroker(store);
    for (const job of store
      .list<CommandJob>('command-job')
      .filter((j) => ['running', 'waiting_approval'].includes(j.status))) {
      if (job.terminal) job.terminal.inputOpen = false;
      if (
        job.status === 'running' &&
        job.terminal?.policyDigest &&
        job.effectId &&
        job.approvalId &&
        store.path &&
        store.path !== ':memory:' &&
        store.db.prepare('SELECT 1 FROM terminal_sessions WHERE id=?').get(job.id)
      ) {
        delete job.terminal.reconnectedAt;
        store.put('command-job', job);
        this.follow(job, new AbortController().signal);
        continue;
      }
      const notStarted = job.status === 'waiting_approval';
      job.status = notStarted ? 'cancelled' : 'unknown';
      job.error = notStarted
        ? 'Service restarted before execution; request fresh approval.'
        : 'Service restarted during execution. Original process outcome is unknown; inspect, do not replay.';
      job.updatedAt = Date.now();
      store.put('command-job', job);
      store.event(job.conversationId, job.runId, 'command.background', this.view(job));
    }
  }
  view(job: CommandJob) {
    const guidance = backgroundGuidance(job);
    return {
      ...job,
      jobId: job.id,
      ...(guidance ? { guidance } : {}),
      stdout: job.stdout.slice(-12000),
      stderr: job.stderr.slice(-4000),
      result: job.result
        ? {
            ...job.result,
            stdout: job.result.stdout.slice(-12000),
            stderr: job.result.stderr.slice(-4000),
          }
        : undefined,
      note: 'Log readiness is only a marker, not a health check. Unknown outcomes must not be replayed.',
    };
  }
  get(conversationId: string, key: string) {
    const job = this.store.get<CommandJob>('command-job', key);
    assert(
      job.conversationId === conversationId,
      'COMMAND_SCOPE',
      'Background command belongs to another conversation.',
    );
    return job;
  }
  running(runId: string) {
    // Startup settles orphaned rows. Live jobs are owned here, so a wait
    // need not deserialize every historical command log across all chats.
    return [...this.active.values()]
      .filter(
        ({ job }) => job.runId === runId && ['running', 'waiting_approval'].includes(job.status),
      )
      .map(({ job }) => this.get(job.conversationId, job.id));
  }
  list(conversationId: string) {
    return this.store
      .forConversation<CommandJob>('command-job', conversationId)
      .map((j) => this.view(j));
  }
  start(
    run: Run,
    command: string,
    cwd: string,
    seconds: number,
    settings: Settings,
    signal: AbortSignal,
    readyText?: string,
    approval?: { id: string; authorize: (signal: AbortSignal) => Promise<void> },
    delivery?: { detached: boolean },
    guard?: CommandGuard,
    interactive?: { checkAccess: () => void },
  ) {
    signal.throwIfAborted();
    const backend = settings.commandBackend;
    if (
      interactive &&
      (!approval || !guard || delivery || !(backend === 'docker' || backend === 'approval-host'))
    )
      throw new NotStartedError(
        'TERMINAL_BACKEND',
        'Interactive commands require the guarded approval path and a supported backend.',
      );
    const job = this.store.transaction(() => {
      const effectId = '';
      const job: CommandJob = {
        id: id(),
        runId: run.id,
        conversationId: run.conversationId,
        command,
        cwd,
        status: approval ? 'waiting_approval' : 'running',
        approvalId: approval?.id,
        explicitlyBackground: !delivery,
        outputEnd: { stdout: 0, stderr: 0 },
        ...(interactive &&
          (backend === 'docker' || backend === 'approval-host') && {
            terminal: {
              inputOpen: false,
              backend,
              revision: 0,
              mode: 'stdin' as const,
              projectId:
                this.store.maybe<{ projectId?: string }>('conversation', run.conversationId)
                  ?.projectId ?? undefined,
              policyDigest: guard?.policyDigest,
            },
          }),
        createdAt: Date.now(),
        updatedAt: Date.now(),
        timeoutSeconds: seconds,
        effectId,
        stdout: '',
        stderr: '',
        readyText,
        readyObserved: false,
      };
      this.store.put('command-job', job);
      this.store.event(run.conversationId, run.id, 'command.background', this.view(job));
      return job;
    });
    return this.follow(job, signal, { settings, approval, delivery, guard, interactive });
  }
  private follow(
    job: CommandJob,
    signal: AbortSignal,
    launch?: {
      settings: Settings;
      approval?: { id: string; authorize: (signal: AbortSignal) => Promise<void> };
      delivery?: { detached: boolean };
      guard?: CommandGuard;
      interactive?: { checkAccess: () => void };
    },
  ) {
    const { command, cwd, timeoutSeconds: seconds, readyText } = job;
    const { approval, delivery, guard, interactive } = launch ?? {};
    const controller = new AbortController();
    const cancel = () => controller.abort();
    signal.addEventListener('abort', cancel, { once: true });
    let lastSaved = 0;
    const save = () => {
      job.updatedAt = Date.now();
      this.store.put('command-job', job);
      this.events.emit(job.id);
    };
    const broker =
      job.terminal && this.store.path && this.store.path !== ':memory:'
        ? new TerminalBroker(
            this.store,
            job,
            controller.signal,
            save,
            interactive?.checkAccess ?? (() => {}),
            !launch,
          )
        : undefined;
    const direct =
      !broker && interactive ? new TerminalChannel(job, save, interactive.checkAccess) : undefined;
    const channel = broker ?? direct;
    let flush: ReturnType<typeof setTimeout> | undefined;
    const heartbeat = setInterval(() => {
      save();
      this.store.event(job.conversationId, job.runId, 'command.background', this.view(job));
    }, 5000);
    const task = (async () => {
      try {
        if (approval) await approval.authorize(controller.signal);
        controller.signal.throwIfAborted();
        if (launch) {
          this.store.transaction(() => {
            job.effectId = this.store.beginEffect(job.runId, 'background_command', {
              command,
              cwd,
              timeoutSeconds: seconds,
              ...(interactive && { interactive: true }),
            });
            this.store.put('effect-reference', {
              id: job.effectId,
              runId: job.runId,
              protocol: 'command-job',
              jobId: job.id,
            });
            job.status = 'running';
            save();
          });
          this.store.event(job.conversationId, job.runId, 'command.background', this.view(job));
        }
        const result = broker
          ? await broker.supervise(
              launch ? { settings: launch.settings, guard: guard! } : undefined,
            )
          : await execute(
              command,
              cwd,
              controller.signal,
              seconds * 1000,
              launch!.settings,
              (stream, chunk) => {
                const field = stream === 'stdout' ? 'stdout' : 'stderr';
                appendOutput(job, field, chunk);
                if (readyText && job.stdout.includes(readyText)) job.readyObserved = true;
                // Flush the last small prompt too, without persisting every chunk.
                if (!flush) {
                  const delay = 500 - (Date.now() - lastSaved);
                  if (delay <= 0) {
                    lastSaved = Date.now();
                    save();
                  } else
                    flush = setTimeout(() => {
                      flush = undefined;
                      lastSaved = Date.now();
                      save();
                    }, delay);
                }
              },
              (child, before, after) => trackHostProcess(this.store, job, child, before, after),
              guard,
              undefined,
              direct ? (stream) => direct.attach(stream) : undefined,
            );
        if (!result) return;
        job.result = result;
        // Backends without streaming expose their output only at exit. Never
        // rewind live cursors to the truncated prefix in CommandResult.
        if (!job.outputEnd?.stdout) appendOutput(job, 'stdout', result.stdout);
        if (!job.outputEnd?.stderr) appendOutput(job, 'stderr', result.stderr);
        job.readyObserved ||= !!readyText && result.stdout.includes(readyText);
        job.status =
          controller.signal.aborted || result.aborted
            ? 'cancelled'
            : result.code === 0 && !result.timedOut
              ? 'completed'
              : 'failed';
        this.store.transaction(() => {
          save();
          this.store.endEffect(job.effectId, JSON.stringify(result).slice(0, 20000));
          const prompt = pendingReceipt(result.stdout);
          if (
            prompt &&
            job.status === 'completed' &&
            !result.aborted &&
            !result.truncated &&
            result.execution?.backend === 'approval-host'
          )
            this.store.event(job.conversationId, job.runId, 'unattended.receipt', {
              jobId: job.id,
              prompt,
            });
        });
      } catch (error) {
        job.error = errorMessage(error);
        job.notStarted = error instanceof NotStartedError;
        job.errorCode = error instanceof NotStartedError ? error.code : undefined;
        job.status = !job.effectId
          ? controller.signal.aborted
            ? 'cancelled'
            : error instanceof NotStartedError && error.code === 'APPROVAL_DENIED'
              ? 'denied'
              : 'failed'
          : error instanceof NotStartedError
            ? 'failed'
            : 'unknown';
        if (job.effectId && error instanceof NotStartedError)
          this.store.endEffect(job.effectId, job.error, 'not_started');
      } finally {
        clearInterval(heartbeat);
        clearTimeout(flush);
        channel?.close();
        signal.removeEventListener('abort', cancel);
        save();
        this.active.delete(job.id);
        broker?.dispose();
        if (broker?.detached) return;
        this.store.event(job.conversationId, job.runId, 'command.background', this.view(job));
        if (delivery?.detached !== false) this.notify(job);
      }
    })();
    this.active.set(job.id, { controller, task, job, channel });
    if (signal.aborted) cancel();
    return this.view(job);
  }
  async output(
    conversationId: string,
    key: string,
    cursor: TerminalCursor,
    limit: number,
    signal: AbortSignal,
    seconds = 0,
  ) {
    signal.throwIfAborted();
    const snapshot = () => {
      const saved = this.get(conversationId, key);
      const live = this.active.get(key)?.job;
      return live?.conversationId === conversationId && live.runId === saved.runId ? live : saved;
    };
    const job = snapshot(),
      page = outputPage(job, cursor, limit);
    if (
      seconds <= 0 ||
      page.stdout ||
      page.stderr ||
      !['running', 'waiting_approval'].includes(job.status)
    )
      return page;
    const open = job.terminal?.inputOpen,
      status = job.status;
    await this.wait(
      conversationId,
      key,
      signal,
      seconds,
      false,
      (j) =>
        j.status !== status ||
        j.terminal?.inputOpen !== open ||
        (j.outputEnd?.stdout ?? 0) > cursor.stdout ||
        (j.outputEnd?.stderr ?? 0) > cursor.stderr,
    );
    return outputPage(snapshot(), cursor, limit);
  }
  reserveRestoredInput(conversationId: string, key: string, position: TerminalPosition) {
    const job = this.get(conversationId, key),
      active = this.active.get(key);
    if (
      !job.terminal?.reconnectedAt ||
      !(active?.channel instanceof TerminalBroker) ||
      active.job.runId !== job.runId ||
      active.job.conversationId !== conversationId ||
      active.job.effectId !== job.effectId ||
      !active.job.terminal?.reconnectedAt ||
      this.store.maybeRunHeader(job.runId)?.status !== 'interrupted'
    )
      throw new NotStartedError(
        'TERMINAL_CLOSED',
        'No reconnected terminal owned by this interrupted run.',
      );
    return active.channel.reserve(position);
  }
  reserveInput(run: Run, key: string, position: TerminalPosition) {
    const job = this.get(run.conversationId, key),
      active = this.active.get(key);
    if (
      job.terminal?.reconnectedAt ||
      job.runId !== run.id ||
      active?.job.runId !== run.id ||
      active.job.conversationId !== run.conversationId ||
      active.job.effectId !== job.effectId ||
      !active.channel ||
      active.controller.signal.aborted ||
      job.status !== 'running'
    )
      throw new NotStartedError(
        'TERMINAL_CLOSED',
        'No owned live terminal in this run. Inspect existing results. Never attach by PID or replay.',
      );
    return active.channel.reserve(position);
  }
  wake(conversationId: string) {
    this.events.emit('steering:' + conversationId);
  }
  async wait(
    conversationId: string,
    key: string,
    signal: AbortSignal,
    seconds = 0,
    untilReady = false,
    changedOutput?: (job: CommandJob) => boolean,
  ) {
    const job = this.get(conversationId, key);
    const done = () =>
      !['running', 'waiting_approval'].includes(job.status) ||
      (untilReady && job.readyObserved) ||
      changedOutput?.(job);
    if (done()) return this.view(job);
    const pending = () =>
      !!this.store.db
        .prepare(
          "SELECT 1 FROM records WHERE kind='user-inbox' AND json_extract(data,'$.conversationId')=? AND json_extract(data,'$.state')='pending' LIMIT 1",
        )
        .get(conversationId);
    if (pending()) return { ...this.view(job), waitReason: 'user-input' };
    let steered = false;
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(timer);
        this.events.removeListener(key, changed);
        this.events.removeListener('steering:' + conversationId, wake);
        signal.removeEventListener('abort', abort);
        error ? reject(error) : resolve();
      };
      const changed = () => {
        const latest = this.get(conversationId, key);
        Object.assign(job, latest);
        if (done()) finish();
      };
      const abort = () => finish(abortError());
      const wake = () => {
        steered = true;
        finish();
      };
      const timer = seconds > 0 ? setTimeout(() => finish(), seconds * 1000) : undefined;
      this.events.on(key, changed);
      this.events.once('steering:' + conversationId, wake);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      else if (pending()) wake();
      else changed();
    });
    return {
      ...this.view(this.get(conversationId, key)),
      waitReason: steered ? 'user-input' : 'status-or-timeout',
    };
  }
  async cancel(conversationId: string, key: string) {
    const job = this.get(conversationId, key),
      active = this.active.get(key);
    if (active) {
      active.controller.abort();
      await active.task;
    }
    return this.view(this.get(conversationId, job.id));
  }
  async stopRun(runId: string) {
    await Promise.all(this.running(runId).map((j) => this.cancel(j.conversationId, j.id)));
  }
  async parkTerminals() {
    const parked: Promise<void>[] = [];
    for (const item of this.active.values()) {
      if (item.channel instanceof TerminalBroker && item.channel.park()) parked.push(item.task);
    }
    await Promise.allSettled(parked);
  }
  async shutdown() {
    await this.parkTerminals();
    for (const item of this.active.values()) item.controller.abort();
    await Promise.allSettled([...this.active.values()].map((i) => i.task));
  }
}
