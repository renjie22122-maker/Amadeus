import { workspaceIntent, parseLabWorkspace } from '../../shared/lab-workspace.js';
import { prepareWorkspace, workspaceGate } from '../services/lab-workspace.js';
import { labPathPattern, parseLabMcp } from '../../shared/lab-policy.js';
import { existsSync, realpathSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { z } from 'zod';
import type { Conversation, Settings, ToolResult } from '../../shared/types.js';
import type { ToolContext } from '../contracts/tool-context.js';
import type { ToolRegistry } from './registry.js';
import { approvalSnapshot } from './approval-snapshot.js';
import { AppError, NotStartedError } from '../foundation/errors.js';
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
        'isolation or sample, package or tsconfig for an explicitly named project file. workspace, mcp-sample and mcp-inventory are reserved for exact local /lab mcp selections.',
      ),
    path: z
      .string()
      .max(256)
      .regex(labPathPattern)
      .optional()
      .describe(
        'One project-relative package.json, tsconfig.json or anonymized lab-inventory.json. Strict UTF-8 JSON, 128 KiB maximum.',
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
    r.recoveredFrom ||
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
  const events = c.store.eventsForRun(c.run.id, ['user.message']).filter(humanInput);
  const text0 = String(events[0]?.data.text ?? '');
  if (check === 'workspace' || workspaceIntent(text0)) {
    const cmd = parseLabWorkspace(text0);
    if (
      check !== 'workspace' ||
      events.length !== 1 ||
      !cmd ||
      events[0].data.steering ||
      events[0].data.attachments?.length ||
      (cmd.action === 'import' ? cmd.args[0] : undefined) !== path
    )
      fail('Select one lab workspace action explicitly in the local composer.');
    workspaceGate(c, cmd);
    return cmd;
  }
  const selected = parseLabMcp(text0);
  if (check === 'mcp-sample' || check === 'mcp-inventory' || selected) {
    if (
      events.length !== 1 ||
      !selected ||
      events[0].data.steering ||
      events[0].data.attachments?.length ||
      selected.check !== check ||
      (selected.check === 'mcp-inventory' ? selected.path : undefined) !== path
    )
      fail('Choose a single matching built-in MCP check explicitly in this local turn.');
    return;
  }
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
  const workspace = checkFile(c, a);
  const initialPolicy = c.config.get().labWorkspacePolicy;
  const mcp = a.check === 'mcp-sample' || a.check === 'mcp-inventory';
  if (mcp || workspace) {
    // Claim before the first await. A refusal, timeout or concurrent request
    // cannot create another launch or a second approval for the same turn.
    if (c.store.eventsForRun(c.run.id, ['lab.selected']).length)
      fail('This selection was already used. Start a fresh local /lab turn.');
    c.store.event(c.run.conversationId, c.run.id, 'lab.selected', { check: a.check });
  }
  const approved = approvalSnapshot(c);
  const instruction = guardApprovedInstructions(c.store, c.conversation.id);
  const validate = () => {
    approved();
    instruction();
    liveContext(c);
    if (workspace) {
      workspaceGate(c, workspace);
      if (c.config.get().labWorkspacePolicy !== initialPolicy)
        throw new NotStartedError('LAB_CHANGED', 'Workspace permission changed.');
    }
  };
  const settings = isolatedSettings(c);
  validate();
  await checkRules(live, a);
  if (a.path) await enforceActionPolicy(live, 'read_file', { path: a.path });
  validate();
  const plan = workspace ? await prepareWorkspace(c, workspace) : undefined;
  const input = plan ?? (await labInput(a.check, a.path, c.files));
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
      ...(workspace
        ? { labLevel: workspace.level, labOperation: workspace.action, labWorkspace: workspace.key }
        : {}),
      reason: plan
        ? plan.reason
        : mcp
          ? '安全研究 · 单次内置 MCP。仅在断网临时 Docker 内分析' +
            (a.path ? a.path + ' 的匿名检查标记（SHA-256 ' + input.digest + '）' : '合成清单') +
            '。不挂载项目，不加载外部脚本，不调用对话模型。确认仅本次有效。'
          : '安全研究模式 · ' +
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
    const execution = await io
      .execute(labCommand, stage.folder, c.signal, timeout * 1000, settings, undefined, undefined, {
        policyDigest,
        validateSources: async (snapshot) => {
          await stage.verify(snapshot);
          validate();
          await checkRules(liveContext(c), a);
          const verified = workspace
            ? await prepareWorkspace(c, workspace)
            : await labInput(a.check, a.path, c.files);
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
      })
      .catch((error: unknown) => {
        if (c.signal.aborted || error instanceof NotStartedError) throw error;
        if (error instanceof AppError && error.code === 'EXECUTION_OUTCOME_UNKNOWN')
          throw new AppError(
            'EXECUTION_OUTCOME_UNKNOWN',
            'The disposable lab could not confirm cleanup. Do not retry automatically.',
          );
        throw new AppError(
          'LAB_EXECUTION',
          'No reliable lab result. Review the local Docker service before another check.',
        );
      });
    const uncertain = execution.aborted || execution.timedOut || execution.code === null;
    const report =
      !uncertain && execution.code === 0 && !execution.truncated
        ? labReport(execution.stdout, mcp || !!plan?.usesMcp)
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
        synthetic: !a.path && !workspace,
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
  } finally {
    try {
      await stage.dispose();
    } catch {
      if (result)
        result.content = JSON.stringify({ ...JSON.parse(result.content), cleanupWarning: true });
      else c.store.event(c.conversation.id, c.run.id, 'lab.cleanup_pending', { callId: c.callId });
    }
  }
  if (workspace && plan && result.outcome?.status === 'succeeded') {
    const receipt = JSON.parse(result.content);
    try {
      validate();
      if (receipt.cleanupWarning || receipt.report.review.length)
        throw new AppError('LAB_WORKSPACE_UNVERIFIED', 'Workspace probe incomplete.');
      await checkRules(liveContext(c), a);
      validate();
      const current = await prepareWorkspace(c, workspace);
      validate();
      if (current.digest !== plan.digest || current.projected !== plan.projected)
        throw new AppError('LAB_CHANGED', 'Workspace source changed.');
      // No awaits between the final check and the transactional publication.
      const workspaceText = current.finish(receipt.report.inventory);
      result.content = JSON.stringify({ ...receipt, workspaceText });
    } catch (error) {
      const code =
        error instanceof AppError && error.code.startsWith('LAB_')
          ? error.code
          : 'LAB_WORKSPACE_UNVERIFIED';
      result.outcome = { status: 'failed', code, executionStarted: true };
      result.content = JSON.stringify({ ...receipt, workspaceError: code });
    }
  }
  return result;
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
