import { createHash } from 'node:crypto';
import type { Attachment, Run } from '../../shared/types.js';
import type { Store } from '../storage/store.js';
import { assert } from '../foundation/errors.js';

export interface MessageOptions {
  localComposer?: boolean;
  commandMode?: import('../../shared/command-modes.js').CommandMode;
  clientMessageId?: string;
  attachmentIds?: string[];
  maxSteps?: number;
  origin?: 'user' | 'resume';
}
export interface StartOptions extends MessageOptions {
  boardSource?: { runId: string; revision: number; latestRunId: string };
  parentRunId?: string;
  depth?: number;
  fresh?: boolean;
  runId?: string;
  recoveredFrom?: string;
  controlTicket?: string;
  scheduledTrigger?: { id: string; name: string };
  /** Host-projected remote context, replaced each turn rather than protected as user text. */
  chatContext?: string;
}

type Receipt = Omit<Run, 'checkpoints'> & {
  runId: string;
  eventId: number;
  queued: boolean;
  clientMessageId?: string;
};
const hash = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');

/** Check a lost acknowledgement without calling the submission path or returning run metadata. */
export function lookupMessageReceipt(
  store: Store,
  conversationId: string,
  clientMessageId: string,
) {
  const record = store.maybe<{ conversationId: string; receipt: Receipt }>(
    'message-receipt',
    hash([conversationId, clientMessageId]),
  );
  if (
    record?.conversationId !== conversationId ||
    record.receipt.conversationId !== conversationId ||
    record.receipt.clientMessageId !== clientMessageId
  )
    return null;
  const { eventId, runId } = record.receipt;
  return { conversationId, clientMessageId, runId, eventId };
}

/** The receipt, attachment ownership and inbox entry share the outer SQLite transaction. */
export function acceptOnce(
  store: Store,
  conversationId: string,
  content: string,
  options: MessageOptions,
  accept: () => { run: Run; eventId: number; queued: boolean },
) {
  return store.transaction(() => {
    const { clientMessageId } = options;
    const key = clientMessageId ? hash([conversationId, clientMessageId]) : undefined;
    const fingerprint = hash([
      content,
      options.attachmentIds,
      options.maxSteps || 0,
      options.origin || 'user',
      ...(options.commandMode ? [options.commandMode] : []),
    ]);
    if (key) {
      const prior = store.maybe<{ fingerprint: string; receipt: Receipt }>('message-receipt', key);
      if (prior) {
        assert(
          prior.fingerprint === fingerprint,
          'MESSAGE_CONFLICT',
          'This message ID was already used for different content.',
          409,
        );
        return { ...prior.receipt, duplicate: true };
      }
    }
    const { run, eventId, queued } = accept();
    const { checkpoints: _checkpoints, ...metadata } = run;
    const receipt: Receipt = { ...metadata, runId: run.id, eventId, queued, clientMessageId };
    if (key)
      store.put('message-receipt', {
        id: key,
        conversationId,
        runId: run.id,
        fingerprint,
        receipt,
      });
    return { ...receipt, duplicate: false };
  });
}

export function recordInput(
  store: Store,
  run: Pick<Run, 'id' | 'conversationId'>,
  content: string,
  steering: boolean,
  options: StartOptions,
) {
  const { conversationId, id: runId } = run;
  const { attachmentIds, scheduledTrigger, clientMessageId } = options;
  const origin = scheduledTrigger ? 'schedule' : options.origin || 'user';
  let attachments: Attachment[] = [];
  if (origin === 'user') {
    // Only legacy callers omit the list. Explicit [] never consumes a different draft.
    attachments =
      attachmentIds === undefined
        ? store
            .forConversation<Attachment & { remoteInboxId?: string }>('attachment', conversationId)
            .filter((a) => !a.messageEventId && !a.remoteInboxId)
        : [...new Set(attachmentIds)].map((key) => {
            const attachment = store.get<Attachment>('attachment', key);
            assert(
              attachment.conversationId === conversationId && !attachment.messageEventId,
              'ATTACHMENT_SCOPE',
              'Attachment is unavailable or belongs to another message.',
            );
            return attachment;
          });
  } else {
    assert(!attachmentIds?.length, 'ATTACHMENT_SCOPE', 'Only a new user message can attach files.');
  }
  const event = store.event(conversationId, runId, 'user.message', {
    text: content,
    clientMessageId,
    origin,
    scheduledTrigger,
    steering,
    attachments: attachments.map(({ id, name, mime, size }) => ({ id, name, mime, size })),
  });
  for (const a of attachments) store.put('attachment', { ...a, messageEventId: event.id });
  store.put('user-inbox', {
    id: String(event.id),
    conversationId,
    runId,
    state: 'pending',
    steering,
    origin,
    content,
    attachmentIds: attachments.map((a) => a.id),
  });
  return event.id;
}

export function recordNotification(
  store: Store,
  run: Run,
  content: string,
  origin: 'team' | 'automation',
  senderRunId?: string,
) {
  const { conversationId, id: runId } = run;
  const event = store.event(conversationId, runId, 'team.message.received', {
    origin,
    senderRunId,
    text: content,
  });
  store.put('runtime-inbox', {
    id: 'team:' + String(event.id).padStart(18, '0'),
    conversationId,
    runId,
    state: 'pending',
    origin,
    senderRunId,
    content: '[Internal ' + origin + ' message; no new user authorization]\n' + content,
  });
  return event.id;
}
