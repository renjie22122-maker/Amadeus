import { DatabaseSync } from 'node:sqlite';
import { execute } from './process.js';
import { TerminalChannel, appendOutput } from './terminal.js';
import { NotStartedError, errorMessage } from '../foundation/errors.js';
import type { CommandResult } from '../contracts/ports.js';
import type { BrokerLaunch, BrokerPacket, BrokerAck, BrokerSnapshot } from './terminal-broker.js';

// This process owns exactly one command. No PID import, network listener, startup
// command in a database row or executable request received over the data plane.
async function supervise({ path, job, settings, ticket, owner }: BrokerLaunch) {
  if (!process.send || !job.terminal?.policyDigest) return;
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout=1500');
  const key = [job.id, ticket] as const;
  const poll = db.prepare(
    'SELECT owner,packet,cancelled FROM terminal_sessions WHERE id=? AND ticket=?',
  );
  const publish = db.prepare(
    'UPDATE terminal_sessions SET confirmed=?, heartbeat=?, version=version+1, snapshot=?, done=? WHERE id=? AND ticket=?',
  );
  const controller = new AbortController();
  const { signal } = controller;
  let authorized = false;
  let opened = false;
  let changed = true;
  let last = 0;
  let ack: BrokerAck | undefined;
  const terminal = job.terminal;
  const channel = new TerminalChannel(
    job,
    () => {
      changed = true;
    },
    () => signal.throwIfAborted(),
  );
  const disconnect = () => {
    if (!opened) controller.abort();
  };
  process.once('disconnect', disconnect);
  const guard = async (snapshotRoot?: string) => {
    if (!process.connected)
      throw new NotStartedError('TERMINAL_LAUNCH', 'Parent disconnected before authorization.');
    await new Promise<void>((resolve, reject) => {
      const fail = () =>
        finish(new NotStartedError('TERMINAL_LAUNCH', 'Live launch approval unavailable.'));
      const receive = (reply: any) => {
        if (reply?.go === ticket) finish();
        else finish(new NotStartedError('TERMINAL_LAUNCH', 'Launch denied.'));
      };
      const finish = (err?: Error) => {
        clearTimeout(timer);
        process.off('message', receive);
        signal.removeEventListener('abort', fail);
        if (err) reject(err);
        else resolve();
      };
      const timer = setTimeout(fail, 30000);
      signal.addEventListener('abort', fail, { once: true });
      process.once('message', receive);
      process.send!({ check: true, snapshotRoot }, (err) => {
        if (err) fail();
      });
    });
    authorized = true;
  };
  const save = (end?: Pick<BrokerSnapshot, 'result' | 'error' | 'notStarted'>) => {
    const snapshot: BrokerSnapshot = {
      stdout: job.stdout,
      stderr: job.stderr,
      outputEnd: job.outputEnd!,
      readyObserved: job.readyObserved,
      inputOpen: terminal.inputOpen,
      revision: terminal.revision,
      ack,
      ...end,
    };
    if (!publish.run(owner, Date.now(), JSON.stringify(snapshot), end ? 1 : 0, ...key).changes)
      controller.abort();
    changed = false;
    last = Date.now();
  };
  let busy: Promise<void> | undefined;
  const deliver = async (packet: BrokerPacket) => {
    let lease;
    try {
      if (
        packet.owner !== owner ||
        !Number.isFinite(packet.expires) ||
        Date.now() > packet.expires ||
        signal.aborted ||
        (packet.data !== null &&
          (typeof packet.data !== 'string' ||
            packet.data.length > 2049 ||
            !packet.data.endsWith('\n') ||
            /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(packet.data.slice(0, -1))))
      )
        throw new NotStartedError('TERMINAL_STALE', 'Expired input.');
      lease = channel.reserve(packet.position);
      await lease.commit(packet.data, () => {});
      ack = { id: packet.id };
    } catch (error) {
      ack = {
        id: packet.id,
        error: error instanceof NotStartedError ? error.code : 'EXECUTION_OUTCOME_UNKNOWN',
      };
    } finally {
      lease?.release();
      changed = true;
    }
  };
  const tick = () => {
    try {
      const row = poll.get(...key);
      if (!row || row.cancelled) {
        controller.abort();
        return;
      }
      // A different controller must prove a fresh round trip before input.
      if (row.owner !== owner && !busy) {
        owner = String(row.owner);
        terminal.revision++;
        ack = undefined;
        changed = true;
      }
      if (opened && !busy && row.packet && row.owner === owner) {
        const packet = JSON.parse(String(row.packet)) as BrokerPacket;
        // Atomically consume once BEFORE writing. A crash is never a retry.
        const consumed = db
          .prepare(
            'UPDATE terminal_sessions SET packet=NULL WHERE id=? AND ticket=? AND packet=? AND owner=? AND cancelled=0',
          )
          .run(...key, row.packet, owner);
        if (consumed.changes)
          busy = deliver(packet).finally(() => {
            busy = undefined;
          });
      }
      if (changed) save();
      else if (Date.now() - last >= 2000) {
        db.prepare('UPDATE terminal_sessions SET heartbeat=? WHERE id=? AND ticket=?').run(
          Date.now(),
          ...key,
        );
        last = Date.now();
      }
    } catch {
      controller.abort();
    }
  };
  const interval = setInterval(tick, 90);
  let result: CommandResult | undefined, error: string | undefined, notStarted: string | undefined;
  try {
    if (settings.commandBackend === 'approval-host') await guard();
    result = await execute(
      job.command,
      job.cwd,
      signal,
      job.timeoutSeconds * 1000,
      settings,
      (stream, chunk) => {
        appendOutput(job, stream === 'stdout' ? 'stdout' : 'stderr', chunk);
        if (job.readyText && job.stdout.includes(job.readyText)) job.readyObserved = true;
        changed = true;
      },
      undefined,
      {
        policyDigest: terminal.policyDigest!,
        validateSources: guard,
        validate() {
          if (
            !authorized ||
            signal.aborted ||
            !process.connected ||
            !db
              .prepare(
                'UPDATE terminal_sessions SET armed=1 WHERE id=? AND ticket=? AND owner=? AND cancelled=0 AND armed=0',
              )
              .run(...key, owner).changes
          )
            throw new NotStartedError(
              'TERMINAL_LAUNCH',
              'Parent unavailable or permission changed.',
            );
          opened = true;
        },
      },
      undefined,
      (stream) => channel.attach(stream),
    );
  } catch (e) {
    error = errorMessage(e);
    if (e instanceof NotStartedError) notStarted = e.code;
  } finally {
    clearInterval(interval);
    channel.close();
    await busy;
    save({ result, error, notStarted });
    db.close();
    if (process.connected) process.disconnect();
  }
}
if (process.send)
  process.once(
    'message',
    (launch: BrokerLaunch) => void supervise(launch).catch(() => process.exit(1)),
  );
