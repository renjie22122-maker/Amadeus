import { useEffect, useMemo, useRef, useState, type RefObject, type SetStateAction } from 'react';
import { api } from '../api';
import { pastedTextFilename } from '../composer-paste';
import {
  createSubmission,
  draftKey,
  readPending,
  type PendingMessage,
} from '../message-submission';
import type { ConversationDetail } from '../types';

interface Options {
  selected: string | null;
  detail: ConversationDetail | null;
  newChat: () => Promise<string>;
  load: (id: string, fresh?: boolean) => Promise<void>;
  refresh: () => Promise<unknown>;
  commitAttachments: (id: string, attachmentIds: string[], eventId: number) => void;
  updateQueue: RefObject<Promise<unknown>>;
  stick: RefObject<boolean>;
  zh: boolean;
  notify: (message: string) => void;
}

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));
const pendingKey = (id: string) => 'amadeus.pending.' + id;

export function useComposerActions({
  selected,
  detail,
  newChat,
  load,
  refresh,
  updateQueue,
  stick,
  zh,
  notify,
  commitAttachments,
}: Options) {
  // Synchronous locks also cover Enter and drop events before React repaints.
  const busy = useRef(false);
  const [sending, setSending] = useState(false);
  const [microphoneTarget, setMicrophoneTarget] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [issues, setIssues] = useState<Record<string, { message: string; needsRefresh: boolean }>>(
    {},
  );
  const [pastes, setPastes] = useState<Record<string, { text: string; error: string }>>({});
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [pendingRevision, setPendingRevision] = useState(0);
  const key = draftKey(selected);
  const draft = drafts[key] ?? localStorage.getItem(key) ?? '';
  const pending = useMemo(
    () => (selected && !sending ? readPending(selected) : null),
    [selected, sending, pendingRevision],
  );
  useEffect(() => {
    if (microphoneTarget && microphoneTarget !== selected) setMicrophoneTarget(null);
  }, [microphoneTarget, selected]);
  const pasteFailure = pastes[key];
  const attachmentIssue = issues[key];
  function clearIssue(id: string | null) {
    setIssues((all) => {
      const next = { ...all };
      delete next[draftKey(id)];
      return next;
    });
  }

  // Preserve the in-memory draft even if localStorage is over quota.
  const volatileDrafts = useRef(new Map<string, string>());
  function currentText(name: string) {
    return volatileDrafts.current.get(name) ?? localStorage.getItem(name) ?? '';
  }
  function saveDraft(id: string | null, value: SetStateAction<string>) {
    const name = draftKey(id);
    const old = currentText(name);
    const text = typeof value === 'function' ? value(old) : value;
    try {
      if (text) localStorage.setItem(name, text);
      else localStorage.removeItem(name);
      volatileDrafts.current.delete(name);
    } catch {
      if (!volatileDrafts.current.has(name))
        notify(
          zh
            ? '本地存储空间不足，草稿仅在此页面保留。'
            : 'Storage is full. This draft is only kept in memory.',
        );
      volatileDrafts.current.set(name, text);
    }
    setDrafts((all) => ({ ...all, [name]: text }));
  }
  function setDraft(value: SetStateAction<string>) {
    saveDraft(selected, value);
  }
  function forget(id: string) {
    sessionStorage.removeItem(pendingKey(id));
    setPendingRevision((n) => n + 1);
  }
  function clearPastedText(id: string | null) {
    setPastes((all) => {
      const next = { ...all };
      delete next[draftKey(id)];
      return next;
    });
  }
  function clearConversation(id: string) {
    forget(id);
    clearPastedText(id);
    clearIssue(id);
    saveDraft(id, '');
  }
  const creating = useRef<Promise<string> | null>(null);
  function ensureConversation(): Promise<string> {
    if (selected) return Promise.resolve(selected);
    return (creating.current ??= newChat()
      .then((id) => {
        const text = currentText(draftKey(null));
        if (text) {
          saveDraft(id, text);
          saveDraft(null, '');
        }
        return id;
      })
      .finally(() => {
        creating.current = null;
      }));
  }
  async function submit(
    resume?: string,
    retry?: PendingMessage,
    commandMode?: import('../../shared/command-modes').CommandMode,
  ) {
    if (busy.current || (selected && !retry && readPending(selected))) return;
    if (
      !retry &&
      !resume &&
      (pasteFailure || attachmentIssue || (selected && detail?.conversation.id !== selected))
    )
      return;
    const body = retry?.body || createSubmission(draft, detail?.attachments || [], zh, resume);
    if (!body) return;
    if (commandMode && !resume && !retry) body.commandMode = commandMode;
    const record = retry ?? { body, draft: body.origin === 'user' ? draft : '' };
    busy.current = true;
    setSending(true);
    stick.current = true;
    try {
      const id = await ensureConversation();
      await updateQueue.current;
      // Explicit retries replay the exact envelope, including after page reload.
      sessionStorage.setItem(pendingKey(id), JSON.stringify(record));
      const receipt = await api('/conversations/' + id + '/message', body).catch((error) => {
        // A definitive refusal may be edited. Network failures keep the original ID for retries.
        if ([400, 401, 403, 404, 409, 413, 422].includes(error.status)) forget(id);
        throw error;
      });
      forget(id);
      commitAttachments(id, body.attachmentIds, receipt.eventId);
      if (body.origin === 'user' && currentText(draftKey(id)) === record.draft) saveDraft(id, '');
      void Promise.all([refresh(), load(id, true)]).catch((e) => notify(reason(e)));
    } catch (error) {
      notify(reason(error));
    } finally {
      busy.current = false;
      setSending(false);
    }
  }
  async function changeAttachments(files: File[], remove?: string, pastedText?: string) {
    if (busy.current) {
      if (pastedText) setDraft((old) => old + pastedText);
      else
        notify(
          zh ? '请等待当前操作完成后再添加附件。' : 'Wait for the current operation to finish.',
        );
      return;
    }
    busy.current = true;
    setUploading(true);
    let id = selected;
    const failures: string[] = [];
    let refreshError = '';
    try {
      id = await ensureConversation();
      if (remove) await api('/attachments/' + remove, undefined, 'DELETE');
      for (const file of files) {
        const form = new FormData();
        form.append('file', file);
        try {
          await api('/upload?conversationId=' + id, form);
        } catch (error) {
          failures.push(file.name + ': ' + reason(error));
        }
      }
      if (pastedText && !failures.length) clearPastedText(id);
      // A failed refresh must never cause a successfully uploaded paste to be uploaded twice.
      await load(id, true).catch((e) => {
        refreshError = reason(e);
      });
    } catch (error) {
      failures.push(reason(error));
    } finally {
      if (pastedText && failures.length) {
        const error = failures.join('\n');
        setPastes((all) => ({ ...all, [draftKey(id)]: { text: pastedText, error } }));
      }
      const messages = [...(pastedText ? [] : failures), refreshError].filter(Boolean);
      if (messages.length) {
        setIssues((all) => ({
          ...all,
          [draftKey(id)]: {
            message: messages.join('\n'),
            needsRefresh: !!refreshError,
          },
        }));
      } else clearIssue(id);
      busy.current = false;
      setUploading(false);
    }
  }
  return {
    draft,
    setDraft,
    saveDraft,
    sending,
    uploading,
    pending,
    pasteFailure,
    clearConversation,
    ensureConversation,
    attachmentIssue,
    resolveAttachmentIssue: () => {
      if (attachmentIssue?.needsRefresh) void changeAttachments([]);
      else clearIssue(selected);
    },
    openVoice: async () => {
      setMicrophoneTarget(await ensureConversation());
    },
    startVoice: !!selected && selected === microphoneTarget && detail?.conversation.id === selected,
    voiceStarted: () => setMicrophoneTarget(null),
    send: (resume?: string, commandMode?: import('../../shared/command-modes').CommandMode) =>
      submit(resume, undefined, commandMode),
    retrySend: () => {
      if (pending) void submit(undefined, pending);
    },
    dismissPending: () => {
      if (selected) forget(selected);
    },
    restorePaste: () => {
      if (!pasteFailure) return;
      setDraft((old) => old + pasteFailure.text);
      clearPastedText(selected);
    },
    attachText: (text: string) =>
      changeAttachments(
        [new File([text], pastedTextFilename(text), { type: 'text/markdown' })],
        undefined,
        text,
      ),
    addFiles: (files: FileList | File[]) => changeAttachments(Array.from(files)),
    removeAttachment: (id: string) => changeAttachments([], id),
  };
}
