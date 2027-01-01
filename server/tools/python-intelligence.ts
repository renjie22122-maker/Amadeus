import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type { ToolContext } from '../contracts/tool-context.js';
import type { Conversation, Project } from '../../shared/types.js';
import { executionSettings } from '../../shared/execution.js';
import { commandOutcome } from '../core/tool-outcome.js';
import { NotStartedError } from '../foundation/errors.js';
import { approvalSnapshot } from './approval-snapshot.js';
import { diagnosticPaths, executableHash } from './project-diagnostics.js';
import { matchingRules } from '../services/action-policy.js';
import { capabilityDecision } from '../services/capability-kernel.js';
import { guardApprovedInstructions } from '../services/message-source.js';
import { execute, prepareCommand } from '../services/process.js';
import type { ToolRegistry } from './registry.js';

const position = z.number().int().min(1).max(1000000);
const query = z.object({
  path: z.string().min(1).max(800).describe('Project-relative Python file, e.g. @0/src/main.py'),
  operation: z.enum(['definition', 'references', 'diagnostic', 'hover', 'rename']),
  line: position.optional(),
  column: position.optional(),
  newName: z.string().min(1).max(128).optional(),
  limit: z.number().int().min(1).max(100).default(40),
});
type Query = z.infer<typeof query>;
const role = z.enum(['assignment', 'parameter', 'reference', 'function', 'class', 'unresolved']);
const report = z
  .object({
    state: z.enum([
      'invalid',
      'limit',
      'syntax',
      'clean',
      'no-symbol',
      'candidates',
      'local',
      'invalid-target',
      'unsafe-rename',
      'preview',
    ]),
    symbol: z.string().max(256).optional(),
    kind: role.optional(),
    replacement: z.string().max(128).optional(),
    line: position.optional(),
    column: position.optional(),
    message: z.string().max(360).optional(),
    total: z.number().int().min(0).max(5000).optional(),
    truncated: z.boolean().optional(),
    locations: z
      .array(
        z.object({ line: position, column: position, endColumn: position, kind: role }).strict(),
      )
      .max(100)
      .optional(),
  })
  .strict();
const digest = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');

function reject(message: string): never {
  throw new NotStartedError('PYTHON_ANALYSIS_DENIED', message);
}
function access(ctx: ToolContext) {
  const conversation = ctx.store.get<Conversation>('conversation', ctx.run.conversationId);
  const live = { ...ctx, conversation };
  const project =
    conversation.projectId && ctx.store.maybe<Project>('project', conversation.projectId);
  if (
    !project ||
    project.removedAt ||
    conversation.id !== ctx.conversation.id ||
    conversation.projectId !== ctx.conversation.projectId ||
    JSON.stringify(project.folders) !== JSON.stringify(ctx.files.roots) ||
    ['python_intelligence', 'debug_project', 'run_command'].some(
      (name) => !capabilityDecision(live, name, 'execute').allowed,
    )
  )
    reject(
      'Requires an authorized local project, opted-in host diagnostics and a fresh human approval.',
    );
  return live;
}

async function plan(c: ToolContext, a: Query) {
  const runtime = diagnosticPaths('python');
  if (!runtime)
    reject('No configured diagnostic Python runtime or helper. Do not fall back to a shell.');
  const path = join(dirname(runtime.helper), 'python-intelligence.py');
  const stat = await lstat(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 100000)
    reject('Untrusted analysis helper.');
  const helper = await realpath(path);
  const bytes = await c.files.readBytes(a.path, 256000);
  if (bytes.includes(0) || !bytes.equals(Buffer.from(bytes.toString('utf8'))))
    reject('Requires UTF-8 Python text.');
  const snapshot = JSON.stringify({
    source: bytes
      .toString('utf8')
      .replace(/^\uFEFF/, '')
      .replace(/\r\n?/g, '\n'),
    operation: a.operation,
    line: a.line,
    column: a.column,
    newName: a.newName,
    limit: a.limit,
  });
  const args = ['-I', '-S', '-B', helper, digest(snapshot)];
  const metadata = {
    entrySha256: digest(bytes),
    runtimeSha256: await executableHash(runtime.executable, c.signal),
    helperSha256: digest(await readFile(helper)),
    command: JSON.stringify([runtime.executable, ...args]),
    cwd: dirname(helper),
  };
  return { metadata, direct: { executable: runtime.executable, args, snapshot } };
}

async function run(a: Query, c: ToolContext) {
  const live = access(c);
  if (
    !/^(?:@\d+[\\/])?[^:]+\.py$/u.test(a.path) ||
    a.path.split(/[\\/]/).some((part) => !part || part === '.' || part === '..') ||
    /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(a.path) ||
    (a.operation !== 'diagnostic' && (!a.line || !a.column)) ||
    (a.operation === 'rename'
      ? !a.newName || !/^[\p{ID_Start}_][\p{ID_Continue}]*$/u.test(a.newName)
      : a.newName !== undefined)
  )
    reject(
      'Use a relative .py path and 1-based code-point line/column for symbols; supply newName only for rename.',
    );
  const check = approvalSnapshot(c);
  const instructions = guardApprovedInstructions(c.store, c.conversation.id);
  const settings = executionSettings(c.config.get(), live.conversation);
  const first = await plan(c, a);
  const approved = first.metadata;
  const prepared = await prepareCommand(settings, approved.cwd, c.signal);
  const checkRules = async () => {
    for (const name of ['python_intelligence', 'debug_project', 'run_command']) {
      if (
        (await matchingRules(access(c), name, { command: approved.command, path: a.path })).some(
          (rule) => rule.decision === 'deny',
        )
      )
        reject('An action rule denies this analysis.');
    }
  };
  await checkRules();
  check();
  instructions();
  await c.inputs.request(
    c.run,
    'approval',
    {
      action: 'python-intelligence',
      forceManual: true,
      backend: 'approval-host',
      policy: prepared.policy,
      policyDigest: prepared.policyDigest,
      ...approved,
      timeoutSeconds: 10,
      path: a.path,
      operation: a.operation,
      line: a.line,
      column: a.column,
      newName: a.newName,
      reason:
        '仅用本机 Python 解析单文件快照 ' +
        a.path +
        ' · ' +
        a.operation +
        (a.line ? ' · ' + a.line + ':' + a.column : '') +
        (a.newName ? ' → ' + a.newName : '') +
        ' · SHA-256 ' +
        approved.entrySha256,
    },
    c.signal,
  );
  check();
  instructions();
  await checkRules();
  const fresh = await plan(c, a);
  if (JSON.stringify(fresh.metadata) !== JSON.stringify(approved))
    reject('Source, helper or Python changed after approval. Request a new review.');
  const result = await execute(
    approved.command,
    approved.cwd,
    c.signal,
    10000,
    settings,
    undefined,
    undefined,
    {
      policyDigest: prepared.policyDigest,
      validate() {
        access(c);
        check();
        instructions();
        c.beforeExecution?.();
      },
    },
    fresh.direct,
  );
  const outcome = commandOutcome({ ...result, stdout: '' });
  let analysis: z.infer<typeof report> | undefined;
  if (outcome.status === 'succeeded' && !result.truncated && result.stdout.length <= 24000) {
    try {
      analysis = report.parse(JSON.parse(result.stdout));
    } catch {
      /* Do not return unvalidated stdout. */
    }
  }
  return {
    outcome:
      outcome.status === 'succeeded' && (!analysis || analysis.state === 'invalid')
        ? { ...outcome, status: 'failed' as const, code: 'PYTHON_ANALYSIS_INCOMPLETE' }
        : outcome,
    content: JSON.stringify({
      operation: a.operation,
      path: a.path,
      entrySha256: approved.entrySha256,
      runtimeSha256: approved.runtimeSha256,
      helperSha256: approved.helperSha256,
      analysis: analysis ?? null,
      scope:
        'Single-file static syntax and lexical candidates, not cross-file types or runtime resolution. No source execution or edits. Positions are 1-based Unicode code points. Confirm dynamic, external and ambiguous uses manually before edits.',
    }),
  };
}

export function installPythonIntelligence(registry: ToolRegistry) {
  registry.add({
    name: 'python_intelligence',
    effect: 'execute',
    schema: query,
    description:
      'Opt-in Python project diagnostics on the host. Requires a fresh manual approval per request. Statically inspect one UTF-8 .py snapshot for syntax diagnostics, lexical definitions/references, symbol hover or bounded rename preview. No project imports, source execution or changes. Provide 1-based Unicode line and column except for diagnostic. Prefer existing evidence when unattended. Never rerun a refused probe through a shell.',
    run,
  });
}
