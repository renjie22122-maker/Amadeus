import { goalBudgetSummary } from './goal-budget.js';
import { randomBytes, createHash } from 'node:crypto';
import { defaultReasoning } from '../../shared/model-metadata.js';
import { z } from 'zod';
import { Store, id } from '../storage/store.js';
import { AppError, assert } from '../foundation/errors.js';
import type { Runtime } from '../core/runtime.js';
import type { Conversation } from '../../shared/types.js';
import type { ScheduledWork } from './scheduled-work.js';
import { executionWindowSchema } from './schedule-window.js';
import { inheritedMemory } from './memory-policy.js';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
export const goalFields = z.object({
  title: z.string().trim().min(1).max(120),
  objective: z.string().trim().min(1).max(6000),
  success: z.string().trim().min(1).max(2000),
  intervalMs: z
    .number()
    .int()
    .min(60000)
    .max(30 * 86400000),
  maxRuns: z.number().int().min(1).max(1000),
  endAt: z.number().int().positive(),
  executionWindow: executionWindowSchema.nullable().optional(),
});
export interface PersonalIdentity {
  id: string;
  name: string;
  conversationId: string;
  createdAt: number;
}
export interface PairedDevice {
  id: string;
  name: string;
  tokenHash: string;
  conversationId: string;
  scopes: string[];
  createdAt: number;
  revokedAt?: number;
  lastSeenAt?: number;
  capabilities?: string[];
}
export class PersonalAgent {
  constructor(
    readonly store: Store,
    readonly runtime: Runtime,
  ) {}
  identity() {
    return this.store.maybe<PersonalIdentity>('personal-identity', 'primary');
  }
  configure(name: string, conversationId: string) {
    const c = this.available(conversationId);
    const old = this.identity();
    assert(
      !old || old.conversationId === c.id,
      'IDENTITY_BOUND',
      'The primary identity keeps its original conversation.',
    );
    return this.store.put('personal-identity', {
      id: 'primary',
      name,
      conversationId: c.id,
      createdAt: old?.createdAt || Date.now(),
    });
  }
  available(key: string) {
    const c = this.store.get<Conversation>('conversation', key);
    assert(
      !c.archived && !c.parentId && !c.isolationId,
      'SCOPE',
      'Choose an available top-level conversation.',
    );
    if (c.projectId)
      assert(
        !this.store.get<any>('project', c.projectId).removedAt,
        'SCOPE',
        'Restore the project first.',
      );
    return c;
  }
  conversation(device: PairedDevice, key = device.conversationId) {
    const conversation = this.available(key);
    assert(
      key === device.conversationId ||
        (device.scopes.includes('workspace') &&
          !conversation.remoteChatOnly &&
          !conversation.remoteMemoryOnly),
      'DEVICE_SCOPE',
      'Workspace conversation access has not been granted to this device.',
      403,
    );
    return conversation;
  }
  conversations(device: PairedDevice) {
    this.require(device, 'read');
    return this.store
      .conversations()
      .filter(
        (c) =>
          !c.archived &&
          !c.parentId &&
          !c.isolationId &&
          ((device.scopes.includes('workspace') && !c.remoteChatOnly && !c.remoteMemoryOnly) ||
            c.id === device.conversationId) &&
          (!c.projectId || !this.store.maybe<any>('project', c.projectId)?.removedAt),
      )
      .map(({ id, title, projectId, profileId, pinned, updatedAt }) => ({
        id,
        title,
        projectId,
        profileId,
        pinned,
        updatedAt,
      }));
  }
  createConversation(device: PairedDevice, projectId: string | null) {
    this.require(device, 'workspace');
    this.require(device, 'message');
    if (projectId)
      assert(
        !this.store.get<any>('project', projectId).removedAt,
        'PROJECT',
        'Restore the project first.',
      );
    const now = Date.now();
    const { profiles, defaultProfileId } = this.runtime.config.get();
    const c: Conversation = {
      id: id(),
      title: 'New chat',
      projectId,
      profileId: defaultProfileId,
      reasoning: defaultReasoning(profiles.find((p) => p.id === defaultProfileId)),
      permission: 'ask',
      createdAt: now,
      updatedAt: now,
      pinned: false,
      archived: false,
      parentId: null,
      forkEvent: null,
      skillIds: [],
      knowledge: true,
      memory: true,
    };
    Object.assign(c, inheritedMemory(this.store, this.runtime.config, c));
    return this.store.put('conversation', c);
  }
  snapshot() {
    const identity = this.identity();
    return {
      identity: identity || null,
      now: Date.now(),
      hostRequired: true,
      goals: this.store.list<any>('personal-goal').map((g) => ({
        ...g,
        task: this.store.maybe('scheduled-work', g.scheduleId),
        goalBudget: goalBudgetSummary(this.store, g.scheduleId, g.conversationId),
        progress: this.store.maybe('personal-goal-progress', g.id),
      })),
      devices: this.devices(),
    };
  }
  createGoal(input: unknown) {
    const d = goalFields.parse(input),
      identity = this.identity();
    assert(identity, 'SETUP', 'Choose a primary conversation first.');
    assert(
      d.endAt > Date.now() && d.endAt <= Date.now() + 366 * 86400000,
      'DEADLINE',
      'Choose a future deadline within one year.',
    );
    const c = this.available(identity.conversationId),
      profile = this.runtime.config.profile(c.profileId);
    const key = id(),
      scheduleId = id();
    return this.store.transaction(() => {
      this.store.put('scheduled-work', {
        id: scheduleId,
        personalGoalId: key,
        conversationId: c.id,
        name: d.title,
        enabled: true,
        status: 'waiting',
        dueAt: Date.now(),
        intervalMs: d.intervalMs,
        maxRuns: d.maxRuns,
        endAt: d.endAt,
        executionWindow: d.executionWindow,
        destination: 'same-chat',
        notifications: 'meaningful',
        target: JSON.stringify([profile.id, profile.baseUrl, c.projectId]),
        prompt: `You are ${identity.name}, the user's persistent personal agent. Continue this authorized goal using the conversation history and available tools.\nGoal: ${d.objective}\nCompletion criteria: ${d.success}\nInspect prior results before acting; do not repeat effects or treat activity as success. Ask when blocked. Report evidence and remaining work. Only report complete when the completion criteria are met. Current time is supplied by the host; elapsed time alone is not evidence of progress.`,
      });
      return this.store.put('personal-goal', {
        id: key,
        ...d,
        scheduleId,
        conversationId: c.id,
        createdAt: Date.now(),
        revision: 1,
      });
    });
  }
  updateGoal(key: string, input: unknown) {
    const request = goalFields
      .partial()
      .extend({ revision: z.number().int().nonnegative() })
      .strict()
      .parse(input);
    const goal = this.store.get<any>('personal-goal', key),
      task = this.store.get<ScheduledWork>('scheduled-work', goal.scheduleId);
    this.available(goal.conversationId);
    assert(
      !task.runId,
      'BUSY',
      'Wait for the active goal turn before changing its instructions.',
      409,
    );
    assert(
      (goal.revision || 0) === request.revision,
      'CONFLICT',
      'Goal changed; refresh before saving.',
      409,
    );
    const d = goalFields.parse({ ...goal, ...request });
    assert(
      d.endAt > Date.now() && d.endAt <= Date.now() + 366 * 86400000,
      'DEADLINE',
      'Choose a future deadline within one year.',
    );
    assert(
      d.maxRuns >= (task.dispatchCount || 0),
      'LIMIT',
      'The total run budget cannot be below runs already used.',
    );
    return this.store.transaction(() => {
      this.store.put('personal-goal-revision', { ...goal, id: key + ':' + (goal.revision || 0) });
      const next = this.store.put('personal-goal', {
        ...goal,
        ...d,
        revision: (goal.revision || 0) + 1,
        updatedAt: Date.now(),
      });
      this.store.put('scheduled-work', {
        ...task,
        personalGoalId: key,
        // Preserve evidence and spending, but do not bind a different objective
        // to the old board just because its timer is reused.
        ...(goal.objective !== d.objective || goal.success !== d.success
          ? { planSourceRunId: undefined, planRecoveryFrom: undefined, idleRecoveryFrom: undefined }
          : {}),
        name: d.title,
        intervalMs: d.intervalMs,
        maxRuns: d.maxRuns,
        endAt: d.endAt,
        executionWindow: d.executionWindow,
        prompt: `Continue this authorized goal.\nGoal: ${d.objective}\nCompletion criteria: ${d.success}\nInspect previous results and checkpoint evidence before acting. Do not replay uncertain side effects. Report complete only when all completion criteria are met. Existing permissions apply.`,
      });
      return next;
    });
  }
  goalAction(key: string, action: 'pause' | 'resume' | 'wake', eventId?: string) {
    const goal = this.store.get<any>('personal-goal', key),
      task = this.store.get<ScheduledWork>('scheduled-work', goal.scheduleId);
    if (action === 'pause')
      return this.store.put('scheduled-work', {
        ...task,
        enabled: false,
        status: task.runId ? task.status : 'paused',
      });
    if (action === 'wake' && eventId && this.store.maybe('personal-wake', key + ':' + eventId))
      return task;
    this.available(goal.conversationId);
    assert(!task.runId, 'BUSY', 'Wait for the current turn to settle.', 409);
    assert(
      task.status !== 'completed',
      'REVIEW',
      'Completed goals stay completed; create a new goal for new work.',
    );
    assert(
      this.store.unknownEffects(goal.conversationId).length === 0,
      'UNKNOWN_EFFECT',
      'Inspect uncertain effects before resuming; they will not be replayed.',
      409,
    );
    assert(
      (task.dispatchCount || 0) < (task.maxRuns || 0) && (task.endAt || 0) > Date.now(),
      'LIMIT',
      'Goal budget or deadline reached.',
    );
    return this.store.transaction(() => {
      if (action === 'wake') {
        assert(eventId, 'EVENT', 'A wake event ID is required.');
        const eventKey = key + ':' + eventId;
        if (this.store.maybe('personal-wake', eventKey)) return task;
        this.store.put('personal-wake', { id: eventKey, at: Date.now() });
      }
      return this.store.put('scheduled-work', {
        ...task,
        enabled: true,
        status: 'waiting',
        ...(action === 'wake' ? { dueAt: Date.now(), deferredUntil: undefined } : {}),
      });
    });
  }
  devices() {
    return this.store.list<PairedDevice>('paired-device').map(({ tokenHash: _, ...d }) => d);
  }
  invite(name: string, scopes: string[]) {
    const identity = this.identity();
    assert(identity, 'SETUP', 'Configure the personal agent first.');
    const secret = randomBytes(24).toString('base64url');
    const invite = {
      id: hash(secret),
      name,
      conversationId: identity.conversationId,
      scopes,
      expiresAt: Date.now() + 300000,
    };
    this.store.put('device-invite', invite);
    return { code: secret, expiresAt: invite.expiresAt };
  }
  pair(secret: string) {
    return this.store.transaction(() => {
      const invite = this.store.maybe<any>('device-invite', hash(secret));
      assert(
        invite && invite.expiresAt > Date.now(),
        'PAIRING',
        'Pairing code is invalid or expired.',
        401,
      );
      this.available(invite.conversationId);
      const token = randomBytes(32).toString('base64url'),
        key = id();
      this.store.remove('device-invite', invite.id);
      this.store.put('paired-device', {
        id: key,
        name: invite.name,
        tokenHash: hash(token),
        conversationId: invite.conversationId,
        scopes: invite.scopes,
        createdAt: Date.now(),
      });
      return { deviceId: key, token, scopes: invite.scopes, identity: this.identity() };
    });
  }
  authenticate(token: string) {
    const digest = hash(token),
      device = this.store
        .list<PairedDevice>('paired-device')
        .find((d) => d.tokenHash === digest && !d.revokedAt);
    assert(device, 'DEVICE_AUTH', 'Device authorization required.', 401);
    this.available(device.conversationId);
    return device;
  }
  require(device: PairedDevice, scope: string) {
    assert(
      !this.store.get<PairedDevice>('paired-device', device.id).revokedAt &&
        device.scopes.includes(scope),
      'DEVICE_SCOPE',
      'This device is not authorized for this operation.',
      403,
    );
  }
  revoke(key: string) {
    const device = this.store.get<PairedDevice>('paired-device', key);
    this.store.put('paired-device', { ...device, revokedAt: Date.now() });
    for (const command of this.store
      .list<any>('device-command')
      .filter((c) => c.deviceId === key && c.status === 'queued'))
      this.store.put('device-command', { ...command, status: 'cancelled' });
    return { ok: true };
  }
  message(
    device: PairedDevice,
    requestId: string,
    text: string,
    attachmentIds: string[] = [],
    conversationId = device.conversationId,
  ) {
    this.require(device, 'message');
    this.conversation(device, conversationId);
    const key = device.id + ':' + requestId;
    const old = this.store.maybe<any>('device-request', key);
    const textHash = hash(JSON.stringify([text, attachmentIds, conversationId]));
    if (old) {
      assert(
        old.textHash === textHash,
        'REPLAY',
        'Request ID reused with a different message.',
        409,
      );
      return old;
    }
    assert(
      !this.runtime.active(conversationId),
      'BUSY',
      'Agent is busy; wait or stop the current turn.',
      409,
    );
    const receipt = { id: key, runId: id(), textHash, status: 'dispatching', at: Date.now() };
    this.store.put('device-request', receipt);
    try {
      this.runtime.start(conversationId, text, 0, { runId: receipt.runId, attachmentIds });
      return this.store.put('device-request', { ...receipt, status: 'accepted' });
    } catch (e) {
      // A validation failure before a run exists is editable. Once admission
      // may have happened, a client must check its original request ID.
      if (
        e instanceof AppError &&
        e.status >= 400 &&
        e.status < 500 &&
        !this.store.maybeRunHeader(receipt.runId)
      ) {
        this.store.remove('device-request', key);
        throw e;
      }
      // Never automatically replay a reserved request after an uncertain failure.
      this.store.put('device-request', { ...receipt, status: 'needs_attention' });
      if (e instanceof AppError && e.status < 500)
        throw new AppError(
          'DELIVERY_UNKNOWN',
          'Check the original message receipt before retrying.',
          503,
        );
      throw e;
    }
  }
}
