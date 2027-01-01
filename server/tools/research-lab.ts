import { existsSync, realpathSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { z } from 'zod';
import type { Conversation, Settings, ToolResult } from '../../shared/types.js';
import type { ToolContext } from '../contracts/tool-context.js';
import type { ToolRegistry } from './registry.js';
import { approvalSnapshot } from './approval-snapshot.js';
import { NotStartedError } from '../foundation/errors.js';
import { guardApprovedInstructions, humanInput } from '../services/message-source.js';
import { execute, prepareCommand } from '../services/process.js';
import {
  labImage,
  labCommand,
  labInput,
  labChecks,
  labWorkspace,
  labReport,
  labProgramHash,
} from '../services/research-lab.js';
import { enforceActionPolicy, matchingRules } from '../services/action-policy.js';
import { inside } from '../services/paths.js';
import { realpath } from 'node:fs/promises';

const schema = z
  .object({
    check: z
      .enum(labChecks)
      .default('sample')
      .describe(
        'isolation = local container checks, sample = synthetic package example. package or tsconfig also requires a file path explicitly named by the user.',
      ),
    path: z
      .string()
      .max(256)
      .regex(/^(?:@(?:[0-9]|1[01])\/)?(?:[\p{L}\p{N}_-]{1,60}\/){0,8}(?:package|tsconfig)\.json$/u)
      .optional()
      .describe(
        'One project-relative package.json or tsconfig.json. UTF-8 strict JSON, 128 KiB maximum. No other paths, scripts or commands.',
      ),
  })
  .strict();
type Input = z.infer<typeof schema>;
const name = 'research_lab';
const timeout = 25;
function fail(message: string): never {
  throw new NotStartedError('LAB_SCOPE', message);
}
function liveContext(c: ToolContext) {
  const live = c.store.get<Conversation>('conversation', c.conversation.id);
  const r = c.run;
  if (
    r.commandMode !== 'lab' ||
    r.depth !== 0 ||
    r.parentRunId ||
    r.scheduledTaskId ||
    r.recoveryOnly ||
    r.controlTicket ||
    !live.projectId ||
    !c.files.roots.length ||
    live.id !== r.conversationId ||
    live.projectId !== c.conversation.projectId ||
    live.permission === 'read-only' ||
    live.archived ||
    live.parentId ||
    live.remoteChatOnly ||
    live.remoteMemoryOnly ||
    live.remoteSharedKnowledge ||
    live.isolationId ||
    live.allowedTools ||
    c.store.maybe('chat-proactive-run', r.id)
  )
    fail('Only an explicit local /lab project turn may run this check.');
  return { ...c, conversation: live };
}
function checkFile(c: ToolContext, { check, path }: Input) {
  if (check === 'sample' || check === 'isolation') {
    if (path !== undefined) fail('Built-in fixtures cannot receive a project file.');
    return;
  }
  if (!path || !path.endsWith(check + '.json') || !schema.shape.path.safeParse(path).success)
    fail(
      'Supply exactly one matching package.json or tsconfig.json explicitly named in this turn.',
    );
  const text = c.store.eventsForRun(c.run.id, ['user.message']).filter(humanInput).at(-1)
    ?.data.text;
  const named =
    typeof text === 'string' &&
    text
      .replaceAll('\\', '/')
      .split(/[\s"'，。、！？，；：（）《》<>:,;()`\[\]]+/u)
      .some((t) => t === path);
  if (!named)
    fail(
      'Ask the user to name the exact file with spaces around it, e.g. /lab 检查 @0/package.json 。',
    );
}
function isolatedSettings(c: ToolContext): Settings {
  const supplied = c.config.get();
  if (supplied.dockerImage !== labImage)
    fail(
      'Select the installed node:24-bookworm-slim image in Docker settings. No pull or host fallback.',
    );
  return {
    ...supplied,
    commandBackend: 'docker',
    dockerUser: '1000:1000',
    dockerWorkspace: 'snapshot',
    dockerImage: labImage,
    dockerLimits: { cpus: 1, memoryMiB: 256, pids: 32 },
  };
}
// Docker's preflight and launch run with different source directories. Do not
// let either resolve its CLI from a secondary workspace or a directory link.
function checkCli(roots: string[]) {
  for (const part of (process.env.PATH || '').split(delimiter)) {
    if (!isAbsolute(part)) continue;
    const path = join(part, process.platform === 'win32' ? 'docker.exe' : 'docker');
    if (!existsSync(path)) continue;
    if (roots.some((root) => inside(root, path)))
      fail('The Docker CLI search path must be outside all project folders.');
    const cli = realpathSync(path);
    if (roots.some((root) => inside(root, cli)))
      fail('Docker CLI must be outside all project folders.');
    return;
  }
}
async function checkRules(c: ToolContext, a: Input) {
  // Evaluate the actual Docker policy even for chats normally configured for the host.
  const docker = {
    ...c,
    conversation: {
      ...c.conversation,
      execution: { backend: 'docker' as const, network: 'deny' as const },
    },
  };
  for (const tool of a.path ? [name, 'run_command', 'read_file'] : [name, 'run_command']) {
    const matches = await matchingRules(docker, tool, { ...a, command: labCommand });
    if (matches.some((r) => r.decision === 'deny'))
      fail('An action rule denies this Docker check.');
  }
}
type Drivers = { prepare: typeof prepareCommand; execute: typeof execute };
const drivers: Drivers = { prepare: prepareCommand, execute };

export async function runLab(a: Input, c: ToolContext, io: Drivers = drivers): Promise<ToolResult> {
  const live = liveContext(c);
  checkFile(c, a);
  const approved = approvalSnapshot(c);
  const instruction = guardApprovedInstructions(c.store, c.conversation.id);
  const validate = () => {
    approved();
    instruction();
    liveContext(c);
  };
  const settings = isolatedSettings(c);
  validate();
  await checkRules(live, a);
  if (a.path) await enforceActionPolicy(live, 'read_file', { path: a.path });
  validate();
  const input = await labInput(a.check, a.path, c.files);
  validate();
  // Only inspect the user's configured local daemon and image. No pull, no host launch.
  checkCli(c.files.roots);
  const prepared = await io.prepare(settings, c.files.roots[0], c.signal);
  const { target, policy, policyDigest } = prepared;
  if (
    !target ||
    policy.backend !== 'docker' ||
    policy.workspace !== 'snapshot' ||
    policy.network !== 'deny' ||
    policy.image !== labImage
  )
    fail('Cannot establish a disposable offline local Docker environment.');
  for (const root of c.files.roots)
    if (inside(await realpath(root), target.cli))
      fail('Docker CLI must be outside all project folders.');
  validate();
  await c.inputs.request(
    c.run,
    'approval',
    {
      action: 'defensive-lab',
      forceManual: true,
      command: labCommand,
      backend: 'docker',
      policy,
      policyDigest,
      cwd: 'Disposable lab · no project mount',
      imageId: target.imageId,
      timeoutSeconds: timeout,
      check: a.check,
      checkedFile: a.path,
      sourceSha256: input.digest,
      probeSha256: labProgramHash,
      reason:
        '安全研究模式 · ' +
        a.check +
        '。离线临时容器只接收内置检查程序和布尔值，不会运行或挂载项目。' +
        (a.path
          ? '所选配置 ' + a.path + '，SHA-256 ' + input.digest + '。'
          : '仅使用合成样例或环境自检。'),
    },
    c.signal,
  );
  validate();
  const stage = await labWorkspace(input.projected, c.files.roots);
  let result: ToolResult | undefined;
  try {
    validate();
    checkCli(c.files.roots);
    const execution = await io.execute(
      labCommand,
      stage.folder,
      c.signal,
      timeout * 1000,
      settings,
      undefined,
      undefined,
      {
        policyDigest,
        validateSources: async (snapshot) => {
          await stage.verify(snapshot);
          validate();
          await checkRules(liveContext(c), a);
          const verified = await labInput(a.check, a.path, c.files);
          if (verified.digest !== input.digest || verified.projected !== input.projected)
            throw new NotStartedError(
              'LAB_CHANGED',
              'The selected configuration changed. Review it again.',
            );
          validate();
        },
        validate: () => {
          validate();
          c.beforeExecution?.();
        },
      },
    );
    const uncertain = execution.aborted || execution.timedOut || execution.code === null;
    const report =
      !uncertain && execution.code === 0 && !execution.truncated
        ? labReport(execution.stdout)
        : undefined;
    const ok = !!report?.observationsPassed;
    result = {
      outcome: {
        status: uncertain ? 'unknown' : ok ? 'succeeded' : 'failed',
        code: uncertain
          ? 'LAB_OUTCOME_UNKNOWN'
          : ok
            ? 'OK'
            : report
              ? 'LAB_BOUNDARY_FAILED'
              : 'LAB_REPORT_UNAVAILABLE',
        executionStarted: true,
      },
      content: JSON.stringify({
        check: a.check,
        synthetic: !a.path,
        configSha256: input.digest,
        projectMounted: false,
        sourceCodeRun: false,
        imageId: target.imageId,
        policyDigest,
        policy,
        exitCode: execution.code,
        timedOut: execution.timedOut,
        aborted: !!execution.aborted,
        cleanupWarning: execution.stderr.includes('Temporary CLI or snapshot cleanup incomplete.'),
        report: report ?? null,
        note: uncertain
          ? 'Outcome unknown. Inspect existing results only. Do not relaunch.'
          : !report
            ? 'No verified report. Check the installed local Docker image and runtime.'
            : 'Only observed runtime flags and explicitly declared configuration fields. No effective inherited configuration, external checks or security certification.',
      }),
    };
    return result;
  } finally {
    try {
      await stage.dispose();
    } catch {
      if (result)
        result.content = JSON.stringify({ ...JSON.parse(result.content), cleanupWarning: true });
      else c.store.event(c.conversation.id, c.run.id, 'lab.cleanup_pending', { callId: c.callId });
    }
  }
}
export function installResearchLab(registry: ToolRegistry) {
  registry.add({
    name,
    effect: 'execute',
    schema,
    description:
      'Offline defensive lab in a disposable Docker container. Default sample uses only synthetic facts. No project mount or application execution. For a single configuration, name the exact file from the latest human message. Reports contain bounded observations, not assurance or authorization.',
    run: (args, c) => runLab(args, c),
  });
}
