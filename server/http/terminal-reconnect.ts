import type { FastifyInstance } from 'fastify';
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Conversation, PendingInput, Project } from '../../shared/types.js';
import { commandPolicy, executionSettings } from '../../shared/execution.js';
import type { Runtime } from '../core/runtime.js';
import { AppError, assert, NotStartedError } from '../foundation/errors.js';
import { matchingRules } from '../services/action-policy.js';
import { waitingForEffect } from '../services/effect-recovery-protocols.js';
import { prepareCommand } from '../services/process.js';
import { requireInteractive } from '../tools/terminal.js';

const offset = z.number().int().nonnegative();
const request = z
  .object({
    inputPosition: z.object({ stdout: offset, stderr: offset, revision: offset }).strict(),
    line: z
      .string()
      .max(2048)
      .refine((s) => !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(s), 'Use a single printable line.')
      .nullable(),
  })
  .strict();
const confirmation = request.extend({ token: z.string().length(64), confirmed: z.literal(true) });
type Target = { id: string; job: string };
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const stale =
  '终端状态或权限已变化，请检查日志并重新预览。 Review the current prompt and preview again.';

// Only mounted on the authenticated loopback app. No MCP, mobile or model tool
// inherits this operator channel. A restart discards all pending confirmations.
export function terminalReconnectRoutes(app: FastifyInstance, runtime: Runtime) {
  const { store, background } = runtime;
  const previews = new Map<string, { fingerprint: string; expiresAt: number }>();
  const local = (remote?: string) =>
    assert(
      !!remote && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote),
      'LOCAL_ONLY',
      'Use the local Amadeus window.',
      403,
    );
  const inspect = ({ id, job: key }: Target) => {
    const j = background.get(id, key),
      term = j.terminal;
    const owner = store.runHeader(j.runId);
    const chat = store.get<Conversation>('conversation', id);
    assert(
      j.id === key &&
        j.conversationId === id &&
        owner.conversationId === id &&
        owner.id === j.runId &&
        j.status === 'running' &&
        term?.inputOpen &&
        term.reconnectedAt &&
        term.projectId &&
        term.policyDigest &&
        owner.status === 'interrupted' &&
        owner.depth === 0 &&
        !owner.parentRunId &&
        !owner.scheduledTaskId &&
        !owner.controlTicket &&
        !chat.archived &&
        !chat.parentId &&
        !chat.isolationId &&
        !chat.remoteChatOnly &&
        !chat.remoteMemoryOnly &&
        !chat.remoteSharedKnowledge &&
        chat.projectId === term.projectId &&
        ['ask', 'auto', 'trusted'].includes(chat.permission) &&
        !store
          .list<{ conversationId: string }>('chat-connection')
          .some((c) => c.conversationId === id),
      'TERMINAL_SCOPE',
      '仅可在本机接续已恢复的原项目终端。 Only a restored local project terminal accepts input.',
      403,
    );
    const p = store.get<Project>('project', term.projectId);
    const approval = j.approvalId && store.maybe<PendingInput>('input', j.approvalId);
    const settings = executionSettings(runtime.config.get(), chat);
    assert(
      !p.removedAt &&
        p.folders.includes(j.cwd) &&
        settings.commandBackend === term.backend &&
        approval &&
        approval.status === 'answered' &&
        approval.kind === 'approval' &&
        approval.runId === owner.id &&
        approval.conversationId === id &&
        approval.payload.forceManual === true &&
        approval.payload.interactive === true &&
        approval.payload.policyDigest === term.policyDigest &&
        approval.payload.command === j.command &&
        approval.payload.cwd === j.cwd &&
        approval.payload.backend === term.backend,
      'TERMINAL_ORIGIN',
      stale,
      409,
    );
    const effects = store.unknownEffects(id);
    assert(
      effects.some((e) => e.id === j.effectId && waitingForEffect(store, e, id)?.jobId === j.id) &&
        effects.every((e) => !!waitingForEffect(store, e, id)) &&
        !runtime.active(id),
      'TERMINAL_BUSY',
      '请先核对未决操作并等待当前轮结束。 Inspect uncertain actions and wait for the current turn to end.',
      409,
    );
    const stamp = digest([
      id,
      j.id,
      j.effectId,
      j.approvalId,
      j.command,
      j.cwd,
      owner.id,
      owner.status,
      owner.recoveryOnly,
      owner.commandMode,
      owner.executionBlock,
      p,
      chat.permission,
      chat.allowedTools,
      chat.execution,
      term.reconnectedAt,
      term.policyDigest,
      commandPolicy(settings),
      settings.actionRules,
      store.selectedEvents(id, ['user.message'], 1)[0]?.id,
    ]);
    return { owner, j, term, settings, stamp };
  };
  const check = async (target: Target, body: z.infer<typeof request>) => {
    const { owner, j, term, settings, stamp } = inspect(target);
    const ctx = await runtime.context(owner);
    requireInteractive(ctx);
    const folder = ctx.files.roots.indexOf(j.cwd);
    assert(folder >= 0, 'TERMINAL_WORKSPACE', stale, 409);
    await ctx.files.resolve('@' + folder + '/.');
    const rules = await Promise.all([
      matchingRules(ctx, 'terminal_input', {
        id: j.id,
        line: body.line,
        inputPosition: body.inputPosition,
        command: body.line,
        eof: body.line === null,
      }),
      matchingRules(ctx, 'run_command', { command: j.command, folder }),
      ...(body.line === null
        ? []
        : [matchingRules(ctx, 'run_command', { command: body.line, folder })]),
    ]);
    assert(
      !rules.flat().some((r) => r.decision === 'deny'),
      'POLICY_DENIED',
      '当前操作被规则禁止。 Blocked by policy.',
      403,
    );
    const prepared = await prepareCommand(settings, j.cwd, AbortSignal.timeout(10000));
    const recheck = () => {
      assert(
        prepared.policyDigest === term.policyDigest && inspect(target).stamp === stamp,
        'TERMINAL_CHANGED',
        stale,
        409,
      );
      requireInteractive(ctx);
    };
    recheck();
    const fingerprint = digest([stamp, body.inputPosition, body.line]);
    return {
      fingerprint,
      recheck,
      j,
      term,
      notices: [...new Set(rules.flat().map((r) => r.reason))],
    };
  };
  const prefix = '/api/conversations/:id/commands/:job';
  app.post<{ Params: Target }>(prefix + '/input-preview', async (req) => {
    local(req.raw.socket.remoteAddress);
    const body = request.parse(req.body);
    const { j, term, fingerprint, notices } = await check(req.params, body);
    const lease = background.reserveRestoredInput(j.conversationId, j.id, body.inputPosition);
    lease.release();
    const token = randomBytes(32).toString('hex');
    for (const [key, v] of previews) if (v.expiresAt <= Date.now()) previews.delete(key);
    if (previews.size >= 128) previews.delete(previews.keys().next().value!);
    const expiresAt = Date.now() + 60000;
    previews.set(token, { fingerprint, expiresAt });
    return {
      token,
      expiresAt,
      id: j.id,
      command: j.command,
      cwd: j.cwd,
      backend: term.backend,
      notices,
    };
  });
  app.post<{ Params: Target }>(prefix + '/input-confirm', async (req) => {
    local(req.raw.socket.remoteAddress);
    const body = confirmation.parse(req.body);
    const preview = previews.get(body.token);
    previews.delete(body.token);
    assert(preview && preview.expiresAt > Date.now(), 'PREVIEW_EXPIRED', stale, 409);
    const { j, fingerprint, recheck } = await check(req.params, body);
    assert(fingerprint === preview.fingerprint, 'PREVIEW_CHANGED', stale, 409);
    const lease = background.reserveRestoredInput(j.conversationId, j.id, body.inputPosition);
    let effectId = '';
    try {
      await lease.commit(body.line === null ? null : body.line + '\n', () => {
        assert(
          !req.raw.aborted && !lease.signal.aborted && preview.expiresAt > Date.now(),
          'PREVIEW_EXPIRED',
          stale,
          409,
        );
        recheck();
        // Metadata only. An interrupted delivery remains uncertain and is never replayed.
        effectId = store.beginEffect(j.runId, 'terminal_input', {
          id: j.id,
          inputPosition: body.inputPosition,
          eof: body.line === null,
          localOperator: true,
        });
      });
      assert(effectId, 'TERMINAL_RECEIPT', 'Missing input receipt.', 409);
      const receipt = {
        id: j.id,
        revision: body.inputPosition.revision + 1,
        eof: body.line === null,
        deliveredToPipe: true,
      };
      store.transaction(() => {
        store.endEffect(effectId, JSON.stringify(receipt));
        store.event(j.conversationId, j.runId, 'terminal.input-delivered', receipt);
      });
      return receipt;
    } catch (e) {
      if (!effectId) throw e;
      if (e instanceof NotStartedError) {
        store.endEffect(effectId, e.code, 'not_started');
        throw e;
      }
      throw new AppError(
        'EXECUTION_OUTCOME_UNKNOWN',
        '发送结果待核对，请检查现有日志，勿重复发送。 Delivery uncertain. Inspect logs before further action.',
        409,
      );
    } finally {
      lease.release();
    }
  });
}
