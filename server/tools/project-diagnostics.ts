import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { existsSync, statSync, realpathSync, readFileSync } from 'node:fs';
import { basename, extname, isAbsolute, join, relative, sep } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { executionSettings } from '../../shared/execution.js';
import type { Conversation } from '../../shared/types.js';
import type { ToolContext } from '../contracts/tool-context.js';
import { NotStartedError } from '../foundation/errors.js';
import { execute, prepareCommand } from '../services/process.js';
import { commandOutcome } from '../core/tool-outcome.js';
import { guardApprovedInstructions } from '../services/message-source.js';
import { approvalSnapshot } from './approval-snapshot.js';
import { capabilityDecision } from '../services/capability-kernel.js';
import { matchingRules } from '../services/action-policy.js';
import type { ToolRegistry } from './registry.js';

const helpers = { python: 'python-probe.py', node: 'node-probe.cjs', java: 'AmadeusProbe.java' };
type Language = keyof typeof helpers;
const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex');
export async function executableHash(path: string, signal: AbortSignal) {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(path, { signal })) h.update(chunk);
  return h.digest('hex');
}
const sourceKey = (c: ToolContext, file: string) =>
  hash(Buffer.from(JSON.stringify([c.conversation.projectId, c.files.roots, file])));
function denied(message: string): never {
  throw new NotStartedError('DEBUG_SCOPE', message);
}
function candidates(k: Language) {
  const win = process.platform === 'win32';
  const local = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  const jdk = process.env.JAVA_HOME;
  if (k === 'node')
    return /^node(?:\.exe)?$/i.test(basename(process.execPath))
      ? [process.execPath]
      : [join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs', 'node.exe')];
  if (k === 'python')
    return win
      ? [
          join(homedir(), 'anaconda3', 'python.exe'),
          join(homedir(), 'miniconda3', 'python.exe'),
          ...['314', '313', '312', '311', '310'].map((v) =>
            join(local, 'Programs', 'Python', 'Python' + v, 'python.exe'),
          ),
        ]
      : ['/usr/bin/python3', '/usr/local/bin/python3', '/opt/homebrew/bin/python3'];
  return [
    ...(jdk && isAbsolute(jdk) ? [join(jdk, 'bin', win ? 'java.exe' : 'java')] : []),
    ...(win
      ? [
          join(
            process.env.ProgramFiles || 'C:\\Program Files',
            'Android',
            'Android Studio',
            'jbr',
            'bin',
            'java.exe',
          ),
        ]
      : ['/usr/bin/java']),
  ];
}
export function diagnosticPaths(k: Language) {
  const helper = fileURLToPath(new URL('../../native/diagnostics/' + helpers[k], import.meta.url));
  const bin = candidates(k).find((f) => isAbsolute(f) && existsSync(f) && statSync(f).isFile());
  return bin && existsSync(helper) ? { executable: realpathSync(bin), helper } : undefined;
}
const count = z.number().int().nonnegative().safe();
const frames = z.array(count).max(16);
const schema = z.object({
  version: z.literal(1),
  runtime: z.enum(['node', 'python', 'java']),
  status: z.enum(['ok', 'exit', 'error', 'invalid']),
  exitCode: z.number().int(),
  elapsedMs: z.number().finite().nonnegative(),
  cpuMs: z.number().finite().nonnegative().nullable(),
  peakBytes: count.nullable(),
  memoryKind: z.string().regex(/^[a-z0-9_-]{1,32}$/i),
  hits: z.array(z.object({ line: count, count, resolvedLine: count.optional(), frames })).max(32),
  hotLines: z
    .array(z.object({ line: count, count }))
    .max(40)
    .optional(),
  exceptions: z
    .array(z.object({ kind: z.string().regex(/^[a-z0-9._$]{1,60}$/i), line: count, frames }))
    .max(24),
  truncated: z.boolean(),
});
export function readProbe(stdout: string, runtime: Language) {
  const rows = stdout.split(/\r?\n/).filter((line) => line.startsWith('AMADEUS_PROBE='));
  if (rows.length !== 1 || rows[0].length > 10000) return null;
  try {
    const v = schema.safeParse(JSON.parse(rows[0].slice('AMADEUS_PROBE='.length)));
    return v.success && v.data.runtime === runtime ? v.data : null;
  } catch {
    return null;
  }
}
function current(c: ToolContext) {
  return { ...c, conversation: c.store.get<Conversation>('conversation', c.conversation.id) };
}
function access(c: ToolContext) {
  const live = current(c);
  if (
    !capabilityDecision(live, 'debug_project', 'execute').allowed ||
    !capabilityDecision(live, 'run_command', 'execute').allowed
  )
    denied(
      'Diagnostic launch is disabled, out of scope, or not on an approved host project. Do not use a different executor.',
    );
  return executionSettings(c.config.get(), live.conversation);
}
const launchSchema = z.object({
  path: z
    .string()
    .min(1)
    .max(800)
    .describe('Relative entry e.g. @0/src/main.py, app.cjs, Main.java. No arguments.'),
  lines: z.array(z.number().int().min(1).max(9999999)).max(32).default([]),
  timeoutSeconds: z.number().int().min(1).max(120).default(30),
  reason: z.string().trim().min(1).max(700),
});
type Args = z.infer<typeof launchSchema>;
async function plan(a: Args, c: ToolContext) {
  if (
    /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069:]/u.test(a.path) ||
    isAbsolute(a.path) ||
    a.path.split(/[\\/]/).some((x) => x === '..' || !x)
  )
    denied('Use a project-relative source entry.');
  const alias = a.path.match(/^@(\d+)[\\/]/);
  const cwd = c.files.roots[alias ? Number(alias[1]) : 0];
  const file = await c.files.resolve(a.path);
  const rel = cwd && relative(cwd, file);
  if (!rel || isAbsolute(rel) || rel.split(sep).includes('..') || !statSync(file).isFile())
    denied('Choose an ordinary project source file.');
  const ext = extname(file);
  const kind: Language =
    ext === '.py'
      ? 'python'
      : ext === '.java'
        ? 'java'
        : ['.js', '.cjs', '.mjs'].includes(ext)
          ? 'node'
          : denied('Only .py, .js, .cjs, .mjs or standalone .java entries are supported.');
  if (kind === 'java' && a.lines.length)
    denied(
      'Java supports sampling without line breakpoints. Use lines=[] for a standalone Java entry.',
    );
  const p = diagnosticPaths(kind);
  if (!p) denied('Runtime or helper unavailable. Use inspect_debug_setup.');
  const fingerprint = hash(await c.files.readBytes(a.path, 4 * 1024 * 1024));
  const lines = [...new Set(a.lines)].sort((a, b) => a - b).join(',') || '0';
  const flags = kind === 'python' ? ['-I', '-B'] : kind === 'java' ? ['--source', '17'] : [];
  const args = [...flags, p.helper, file, lines];
  const command = JSON.stringify([p.executable, ...args]);
  return {
    kind,
    cwd,
    command,
    args,
    executable: p.executable,
    fingerprint,
    helperHash: hash(readFileSync(p.helper)),
    engineHash: await executableHash(p.executable, c.signal),
    sourceKey: sourceKey(c, file),
  };
}
export async function runDiagnostic(a: Args, c: ToolContext) {
  const settings = access(c),
    recheck = approvalSnapshot(c);
  const before = await plan(a, c);
  const prepared = await prepareCommand(settings, before.cwd, c.signal);
  const commandArgs = { command: before.command, path: a.path };
  // Host action denies still apply. The diagnostic approval itself is always human-only.
  const checkRules = async () => {
    const rules = await matchingRules(current(c), 'run_command', commandArgs);
    if (rules.some((rule) => rule.decision === 'deny'))
      denied('Host execution denied by an action rule.');
  };
  await checkRules();
  recheck();
  const instructions = guardApprovedInstructions(c.store, c.conversation.id);
  await c.inputs.request(
    c.run,
    'approval',
    {
      action: 'debug-project',
      forceManual: true,
      backend: 'approval-host',
      policy: prepared.policy,
      policyDigest: prepared.policyDigest,
      cwd: before.cwd,
      command: before.command,
      timeoutSeconds: a.timeoutSeconds,
      reason:
        '启动新进程调试，入口 SHA-256 ' +
        before.fingerprint +
        '。依赖文件也可执行，未逐一核验。 ' +
        a.reason,
      entrySha256: before.fingerprint,
      helperSha256: before.helperHash,
      runtimeSha256: before.engineHash,
    },
    c.signal,
  );
  recheck();
  instructions();
  const fresh = await plan(a, c);
  if (JSON.stringify(fresh) !== JSON.stringify(before))
    denied('Source, helper or runtime changed after review. Request a fresh approval.');
  await checkRules();
  const started = Date.now();
  const heartbeat = setInterval(
    () =>
      c.store.event(c.conversation.id, c.run.id, 'command.progress', {
        callId: c.callId,
        elapsedSeconds: Math.floor((Date.now() - started) / 1000),
        timeoutSeconds: a.timeoutSeconds,
        outputTail: '',
        lastOutputAt: null,
        note: 'Project diagnostics running. Wait for its receipt; do not relaunch.',
      }),
    5000,
  );
  const result = await execute(
    before.command,
    before.cwd,
    c.signal,
    a.timeoutSeconds * 1000,
    settings,
    undefined,
    undefined,
    {
      policyDigest: prepared.policyDigest,
      validate() {
        access(c);
        recheck();
        instructions();
        c.beforeExecution?.();
      },
    },
    { executable: before.executable, args: before.args },
  ).finally(() => clearInterval(heartbeat));
  const report = readProbe(result.stdout, before.kind);
  const outcome = commandOutcome({ ...result, stdout: '' });
  const usable =
    !!report &&
    report.exitCode === result.code &&
    !result.aborted &&
    !result.timedOut &&
    report.status !== 'invalid';
  return {
    outcome:
      outcome.status === 'succeeded' && !usable
        ? { ...outcome, status: 'failed' as const, code: 'DIAGNOSTIC_INCOMPLETE' }
        : outcome,
    content: JSON.stringify({
      runtime: before.kind,
      entry: a.path,
      entrySha256: before.fingerprint,
      code: result.code,
      sourceKey: before.sourceKey,
      runtimeSha256: before.engineHash,
      helperSha256: before.helperHash,
      requestedLines: a.lines,
      timedOut: result.timedOut,
      aborted: result.aborted,
      outputTruncated: result.truncated,
      stderrPresent: !!result.stderr,
      report,
      usable,
      note: 'Local program output is untrusted. No stdout/stderr or variables returned. This is not an acceptance verdict. Do not repeat a launch without fresh approval.',
    }),
  };
}
export function installProjectDiagnostics(registry: ToolRegistry) {
  registry.add({
    name: 'inspect_debug_history',
    effect: 'read',
    parallelSafe: true,
    description:
      'Compare recent existing diagnostic receipts for one source entry in this conversation and workspace. Read-only, no program launch. Check whether the current file still matches before considering another run.',
    schema: z.object({
      path: launchSchema.shape.path,
      limit: z.number().int().min(1).max(8).default(4),
    }),
    run: async (a, c) => {
      const live = current(c);
      if (
        !live.conversation.projectId ||
        live.conversation.projectId !== c.conversation.projectId ||
        live.conversation.id !== c.run.conversationId ||
        !capabilityDecision(live, 'inspect_debug_history', 'read').allowed
      )
        denied('Requires the original local project.');
      const key = sourceKey(c, await c.files.resolve(a.path));
      const digest = hash(await c.files.readBytes(a.path, 4 * 1024 * 1024));
      const rows = c.store.db
        .prepare(
          "SELECT id,json_extract(data,'$.output') AS output FROM events WHERE conversation_id=? AND type='tool.completed' AND json_extract(data,'$.name')='debug_project' ORDER BY id DESC LIMIT 100",
        )
        .all(c.conversation.id);
      const records = [];
      for (const row of rows) {
        if (typeof row.output !== 'string' || row.output.length > 16000) continue;
        try {
          const v = JSON.parse(row.output);
          if (v.sourceKey !== key || !/^[a-f0-9]{64}$/.test(v.entrySha256)) continue;
          const parsed = schema.safeParse(v.report);
          const report = parsed.success ? parsed.data : null;
          records.push({
            event: row.id,
            entrySha256: v.entrySha256,
            sameEntryBytes: digest === v.entrySha256,
            measurementKey: hash(
              Buffer.from(JSON.stringify([v.runtimeSha256, v.helperSha256, v.requestedLines])),
            ),
            exitCode: Number.isInteger(v.code) ? v.code : null,
            usable: v.usable === true && !!report,
            timedOut: !!v.timedOut,
            aborted: !!v.aborted,
            report,
          });
          if (records.length >= a.limit) break;
        } catch {
          /* An error string is not a diagnostic receipt. */
        }
      }
      const [last, prior] = records;
      const sameProbe = !!(
        last?.usable &&
        prior?.usable &&
        last.measurementKey === prior.measurementKey
      );
      return {
        content: JSON.stringify({
          recentFirst: records,
          scanned: rows.length,
          currentEntrySha256: digest,
          sameProbe,
          change:
            sameProbe && last.report && prior.report
              ? {
                  elapsedMs: last.report.elapsedMs - prior.report.elapsedMs,
                  cpuMs:
                    last.report.cpuMs !== null && prior.report.cpuMs !== null
                      ? last.report.cpuMs - prior.report.cpuMs
                      : null,
                  peakBytes:
                    last.report.memoryKind === prior.report.memoryKind &&
                    last.report.peakBytes !== null &&
                    prior.report.peakBytes !== null
                      ? last.report.peakBytes - prior.report.peakBytes
                      : null,
                }
              : null,
          note: 'Last 100 diagnostic events at most. Inputs, imports and machine load may differ. No acceptance, execution or retry is implied.',
        }),
      };
    },
  });
  registry.add({
    name: 'inspect_debug_setup',
    effect: 'read',
    parallelSafe: true,
    schema: z.object({}),
    description:
      'REA project debugger readiness. Lists configured local runtime availability and launch scope. Never starts a program.',
    run: (_a, c) => {
      const decision = capabilityDecision(c, 'debug_project', 'execute');
      return {
        content: JSON.stringify({
          enabled: !!c.config.get().projectDiagnostics,
          canRequest: decision.allowed,
          reason: decision.reason,
          installed: Object.fromEntries(
            (Object.keys(helpers) as Language[]).map((k) => [k, !!diagnosticPaths(k)]),
          ),
          owner: 'local main project run',
          backend: 'approval-host',
          manualApprovalEveryLaunch: true,
          existingProcess: false,
          modes: {
            python: 'line hits, exceptions, CPU, traced allocation peak',
            node: 'in-process inspector, line hits, exceptions, CPU, RSS',
            java: 'JDK 17 single source file, line sampling, CPU, memory',
          },
        }),
      };
    },
  });
  registry.add({
    name: 'debug_project',
    effect: 'execute',
    schema: launchSchema,
    description:
      'REA developer diagnostics. With a fresh manual approval launch one local project source on the host. Python and Node trace listed source lines and resume immediately. Java samples a standalone source with lines omitted. Returns bounded exception, line, CPU and memory data. No existing PID or debugger port. Never replay an interrupted launch.',
    run: runDiagnostic,
  });
}
