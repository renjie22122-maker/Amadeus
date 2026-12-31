import { api } from './api';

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

type ComposerEntry = (
  key: string,
  value?: string | null,
) => { legacy?: boolean; ok?: boolean; value?: string | null };
function entry(key: string, value?: string | null) {
  const bridge =
    typeof window !== 'undefined' &&
    (window as Window & { amadeusDesktop?: { composerEntry?: ComposerEntry } }).amadeusDesktop
      ?.composerEntry;
  if (bridge) {
    const result = bridge(key, value);
    if (!result?.legacy) {
      if (!result?.ok) throw Error('本地草稿存储不可用 / Composer storage unavailable');
      return result.value ?? null;
    }
  }
  const storage = key.startsWith('amadeus.pending.') ? sessionStorage : localStorage;
  if (value === undefined) return storage.getItem(key);
  if (value === null) storage.removeItem(key);
  else storage.setItem(key, value);
  return null;
}
export function writeComposerEntry(key: string, value: string | null) {
  entry(key, value);
}
export function readDraft(key: string) {
  try {
    return entry(key) ?? '';
  } catch {
    return '';
  }
}

export async function checkSubmission(id: string, clientId: string) {
  const { receipt } = await api(
    '/conversations/' + encodeURIComponent(id) + '/message-receipt/' + encodeURIComponent(clientId),
  );
  return receipt?.clientMessageId === clientId &&
    receipt?.conversationId === id &&
    Number.isSafeInteger(receipt?.eventId) &&
    receipt.eventId > 0
    ? (receipt.eventId as number)
    : null;
}

export function readPending(key: string): PendingMessage | null {
  try {
    const item = JSON.parse(entry('amadeus.pending.' + key) || 'null');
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
