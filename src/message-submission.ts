export interface SubmittedMessage {
  clientMessageId: string;
  commandMode?: import('../shared/command-modes').CommandMode;
  text: string;
  origin: 'user' | 'resume';
  attachmentIds: string[];
}

export function createSubmission(
  draft: string,
  attachments: readonly { id: string; messageEventId?: number | null }[],
  zh: boolean,
  resume?: string,
): SubmittedMessage | null {
  const origin = resume === undefined ? 'user' : 'resume';
  const attachmentIds =
    origin === 'resume' ? [] : attachments.filter((a) => !a.messageEventId).map((a) => a.id);
  const value = resume ?? draft;
  if (!value.trim() && !attachmentIds.length) return null;
  return {
    clientMessageId: crypto.randomUUID(),
    origin,
    attachmentIds,
    text: value.trim() ? value : zh ? '请查看附件。' : 'Please examine the attached files.',
  };
}

export interface PendingMessage {
  body: SubmittedMessage;
  draft: string;
}

export function readPending(key: string): PendingMessage | null {
  try {
    const item = JSON.parse(sessionStorage.getItem('amadeus.pending.' + key) || 'null');
    if (
      typeof item?.body?.clientMessageId === 'string' &&
      typeof item?.body?.text === 'string' &&
      Array.isArray(item.body.attachmentIds) &&
      typeof item?.draft === 'string'
    )
      return item;
  } catch {
    // A damaged entry must not prevent opening the conversation.
  }
  return null;
}

export function draftKey(id: string | null) {
  return 'agentdemo.draft.' + id;
}
