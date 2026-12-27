import { useCommandMenu } from './CommandMenu';
import type { CommandId } from '../commands';
import type { CommandMode } from '../../shared/command-modes';
import { useComposerHeight } from '../use-composer-height';
import { InlineEditor, completionSuffix } from './InlineEditor';
import { ModelControl } from './ModelControl';
import { AttachmentPreview } from './AttachmentPreview';
import { useState, useRef, useEffect } from 'react';
import { DraftPreview } from './DraftPreview';
import { shouldAttachPaste, hasMarkdown, insertPaste } from '../composer-paste';
import { TaskProgress } from './TaskProgress';
import { inspectTaskBoard } from './TaskBoardPanel';
import { SecurityControl } from './SecurityControl';
import { VoiceInput } from './VoiceInput';
import { TeamAutomationControls } from './TeamAutomationControls';
import { DelegationControl } from './DelegationControl';
import { ReasoningSlider } from './ReasoningSlider';
import {
  ArrowDown,
  ArrowUp,
  LoaderCircle,
  Plus,
  SlidersHorizontal,
  Square,
  UserRoundMinus,
  X,
} from 'lucide-react';
import type { PendingMessage } from '../message-submission';
import type { Dispatch, RefObject, SetStateAction } from 'react';
import type { Conversation, Project, PublicProfile } from '../../shared/types';
import { defaultReasoning } from '../../shared/model-metadata';
import { api } from '../api';
import type { Action, ConversationDetail, RunView, UiState } from '../types';

interface ComposerProps {
  ensureConversation: () => Promise<string>;
  run: RunView | undefined;
  running: boolean | undefined;
  detail: ConversationDetail | null;
  send: (text?: string, mode?: CommandMode) => Promise<void>;
  onCommand?: (id: CommandId, argument?: string) => void;
  draft: string;
  setDraft: Dispatch<SetStateAction<string>>;
  drag: boolean;
  setDrag: Dispatch<SetStateAction<boolean>>;
  action: Action;
  removeAttachment: (id: string) => Promise<void>;
  addFiles: (files: FileList | File[]) => Promise<void>;
  draftRef: RefObject<HTMLTextAreaElement | null>;
  upload: RefObject<HTMLInputElement | null>;
  profile: PublicProfile | undefined;
  state: UiState;
  conversation: Conversation | undefined;
  update: (data: Record<string, unknown>, id?: string) => Promise<void>;
  onConfigureModels: () => void;
  project: Project | undefined;
  zh: boolean;
  t: (key: string) => string;
  stick: RefObject<boolean>;
  bottom: RefObject<HTMLDivElement | null>;
  sending: boolean;
  ready: boolean;
  openVoice: () => Promise<void>;
  startVoice: boolean;
  voiceStarted: () => void;
  uploading: boolean;
  pending: PendingMessage | null;
  retrySend: () => void;
  dismissPending: () => void;
  attachmentIssue?: { message: string; needsRefresh: boolean };
  resolveAttachmentIssue: () => void;
  pasteFailure?: { text: string; error: string };
  attachText: (text: string) => Promise<void>;
  restorePaste: () => void;
}
export function Composer({
  ensureConversation,
  onCommand,
  onConfigureModels,
  run,
  running,
  detail,
  send,
  draft,
  setDraft,
  drag,
  setDrag,
  action,
  addFiles,
  removeAttachment,
  draftRef,
  upload,
  profile,
  state,
  conversation,
  update,
  project,
  zh,
  t,
  stick,
  bottom,
  attachmentIssue,
  resolveAttachmentIssue,
  sending,
  ready,
  startVoice,
  openVoice,
  voiceStarted,
  uploading,
  pending,
  retrySend,
  dismissPending,
  pasteFailure,
  attachText,
  restorePaste,
}: ComposerProps) {
  const modelBusy = useRef(false);
  const [modelSaving, setModelSaving] = useState(false);
  const [optionSaving, setOptionSaving] = useState(false);
  const localChat =
    !!conversation &&
    !conversation.remoteChatOnly &&
    !conversation.remoteMemoryOnly &&
    !conversation.parentId &&
    !conversation.isolationId &&
    !conversation.archived;
  const limitedRun =
    !!running &&
    (!localChat ||
      !run ||
      run.conversationId !== conversation?.id ||
      !!run.parentRunId ||
      run.depth > 0 ||
      !!run.scheduledTaskId ||
      !!run.recoveredFrom ||
      !!run.recoveryOnly ||
      !!run.controlTicket);
  const optionsLocked = !ready || sending || modelSaving || optionSaving || limitedRun;
  function saveOptions(patch: Record<string, unknown>, id = conversation?.id) {
    return update(running && run ? { ...patch, liveRunId: run.id } : patch, id);
  }
  function changeOption(patch: Record<string, unknown>) {
    if (optionsLocked) return;
    void action(async () => {
      setOptionSaving(true);
      try {
        await saveOptions(patch, conversation?.id ?? (await ensureConversation()));
      } finally {
        setOptionSaving(false);
      }
    });
  }
  const [preview, setPreview] = useState(false);
  useComposerHeight(draftRef, draft, preview);
  const [more, setMore] = useState(false);
  const [normal, setNormal] = useState(false);
  useEffect(() => {
    const reset = () => setNormal(false);
    reset();
    document.addEventListener('amadeus:vim', reset);
    return () => document.removeEventListener('amadeus:vim', reset);
  }, [conversation?.id]);
  useEffect(() => {
    if (!draft) setPreview(false);
  }, [draft]);
  const [suggestEnabled, setSuggestEnabled] = useState(
    () => localStorage.getItem('amadeus-next-prompt') === 'on',
  );
  const [composing, setComposing] = useState(false);
  const [candidate, setCandidate] = useState<{
    scope: string;
    prefix: string;
    text: string;
  } | null>(null);
  const skipped = useRef('');
  const suggestionScope = JSON.stringify([
    conversation?.id,
    conversation?.profileId,
    run?.id,
    run?.status,
  ]);
  const suggestionFor = (text: string) => suggestionScope + text;
  const suggestionKey = suggestionFor(draft);
  const eligible =
    localChat &&
    ready &&
    !limitedRun &&
    !modelSaving &&
    !sending &&
    !preview &&
    !composing &&
    !uploading &&
    !pending &&
    !draft.trimStart().startsWith('/') &&
    (running ? !!draft.trim() : run?.status === 'completed');
  useEffect(() => {
    setCandidate(null);
    skipped.current = '';
  }, [conversation?.id, conversation?.profileId]);
  // Typing into a prediction consumes its matching prefix without requesting another turn.
  const matching =
    candidate?.scope === suggestionScope &&
    draft.startsWith(candidate.prefix) &&
    candidate.text.startsWith(draft);
  const visibleCandidate =
    suggestEnabled && eligible && matching ? candidate.text.slice(draft.length) : '';
  useEffect(() => {
    if (
      !suggestEnabled ||
      !eligible ||
      matching ||
      skipped.current === suggestionKey ||
      !conversation?.id
    )
      return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const result = await api(
          '/composer/next-prompt',
          {
            conversationId: conversation.id,
            profileId: conversation.profileId,
            draft: draft.slice(-2000),
            mode: 'followup',
          },
          'POST',
          {},
          controller.signal,
        );
        if (!controller.signal.aborted) {
          const suffix = completionSuffix(draft, result.suggestion);
          setCandidate(
            suffix ? { scope: suggestionScope, prefix: draft, text: draft + suffix } : null,
          );
        }
      } catch {
        /* Suggestions are optional. The draft stays editable on failure. */
      }
    }, 1200);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [
    suggestEnabled,
    eligible,
    matching,
    suggestionScope,
    suggestionKey,
    conversation?.id,
    conversation?.profileId,
    draft,
  ]);
  const blocked = !ready || sending || uploading || modelSaving || optionSaving || !!pending;
  const menu = useCommandMenu({
    draft,
    setDraft,
    zh,
    input: draftRef,
    skills: state.skills,
    adapters: state.settings.mcp || [],
    nativeDesktop: state.settings.desktopAssistant?.enabled,
    disabled: blocked || preview,
    composing,
    onCommand,
    onMode: (mode) => void send(undefined, mode),
    running,
  });
  const canSend =
    !blocked &&
    (menu.local ||
      (!menu.missing &&
        !(running && menu.mode) &&
        !attachmentIssue &&
        !pasteFailure &&
        !!state.settings.profiles.length &&
        (!!draft.trim() || detail?.attachments.some((a) => !a.messageEventId))));
  const sendReady = () => {
    if (canSend && !modelBusy.current && !menu.submit()) void send();
  };
  const selectedProfile = conversation
    ? profile
    : state.settings.profiles.find((p) => p.id === state.settings.defaultProfileId);
  const hint = running
    ? t('draft')
    : project
      ? project.folders.length +
        (zh ? ' 个文件夹 · ' : ' folder(s) · ') +
        t(
          conversation?.permission === 'auto'
            ? zh
              ? '帮我审批'
              : 'Approve for me'
            : conversation?.permission === 'trusted'
              ? 'trusted'
              : conversation?.permission === 'read-only'
                ? 'readOnly'
                : 'askMode',
        )
      : t('artifacts');
  return (
    <div className="composer-area">
      <div className="composer-width">
        {detail && detail.conversation.id === conversation?.id && (
          <TaskProgress
            key={conversation.id + ':' + run?.id}
            detail={detail}
            run={run}
            zh={zh}
            onInspect={(target) => {
              stick.current = false;
              inspectTaskBoard(target);
            }}
          />
        )}
        {pending && (
          <div className="submission-pending" role="alert">
            <span>
              {zh
                ? '上一条消息尚未确认，请先核对对话记录。'
                : 'Last submission unconfirmed. Check the conversation first.'}
            </span>
            <details>
              <summary>{zh ? '查看原请求' : 'View original request'}</summary>
              <pre>{pending.body.text}</pre>
              {!!pending.body.attachmentIds.length && (
                <span>
                  {t('attachments')} · {pending.body.attachmentIds.length}
                </span>
              )}
            </details>
            <button disabled={sending || uploading || !ready} onClick={retrySend}>
              {zh ? '重试原请求' : 'Retry original request'}
            </button>
            <button onClick={dismissPending}>
              {zh ? '不再重试，保留草稿' : 'Dismiss and keep draft'}
            </button>
          </div>
        )}
        {run && ['interrupted', 'failed'].includes(run.status) && (
          <button
            className="resume-button"
            disabled={blocked}
            onClick={() =>
              void send(
                'Continue the unfinished task. Inspect existing results first. Do not replay completed or unknown side effects.',
              )
            }
          >
            ↻{' '}
            {detail?.unknownEffects.length
              ? zh
                ? '只读检查并继续讨论'
                : 'Inspect safely and discuss'
              : t('resume')}
          </button>
        )}
        <div
          className={'composer ' + (drag ? 'dragging' : '')}
          onDragOver={(e) => {
            e.preventDefault();
            setDrag(true);
          }}
          onDragLeave={() => setDrag(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDrag(false);
            void action(() => addFiles(e.dataTransfer.files));
          }}
        >
          {detail && detail.attachments.some((a) => !a.messageEventId) && (
            <div
              className="attachment-chips"
              role="region"
              aria-label={
                zh ? '待发送附件，可横向滚动' : 'Pending attachments, horizontally scrollable'
              }
              tabIndex={0}
            >
              {detail.attachments
                .filter((a) => !a.messageEventId)
                .map((a: any) => (
                  <span className="draft-attachment" key={a.id}>
                    <AttachmentPreview attachment={a} compact />
                    <button
                      type="button"
                      disabled={blocked}
                      aria-label={(!zh ? 'Remove attachment: ' : '删除附件：') + a.name}
                      onClick={() => void action(() => removeAttachment(a.id))}
                    >
                      <X size={14} />
                    </button>
                  </span>
                ))}
            </div>
          )}
          {(draft.length > 0 || preview || uploading) && (
            <div className="draft-mode" role="group" aria-label={zh ? '草稿显示' : 'Draft display'}>
              <button
                type="button"
                aria-pressed={!preview}
                onClick={() => {
                  setPreview(false);
                  requestAnimationFrame(() => draftRef.current?.focus());
                }}
              >
                {zh ? '编辑' : 'Edit'}
              </button>
              <button type="button" aria-pressed={preview} onClick={() => setPreview(true)}>
                {zh ? '预览' : 'Preview'}
              </button>
              {uploading && (
                <span role="status">{zh ? '正在处理附件…' : 'Updating attachments…'}</span>
              )}
            </div>
          )}
          {attachmentIssue && (
            <div role="alert" className="draft-paste-error">
              <p>{attachmentIssue.message}</p>
              <button
                type="button"
                disabled={uploading || sending}
                onClick={resolveAttachmentIssue}
              >
                {attachmentIssue.needsRefresh
                  ? zh
                    ? '重新加载附件清单'
                    : 'Reload attachment list'
                  : zh
                    ? '已核对，保留现有附件'
                    : 'Keep the files shown above'}
              </button>
            </div>
          )}
          {pasteFailure && (
            <div className="draft-paste-error" role="alert">
              <p>
                {zh ? '附件保存失败，原文已保留：' : 'Attachment failed; original text retained: '}
                {pasteFailure.error}
              </p>
              <button
                type="button"
                disabled={blocked}
                onClick={() => void attachText(pasteFailure.text)}
              >
                {zh ? '重试' : 'Retry'}
              </button>
              <button
                type="button"
                onClick={() => {
                  restorePaste();
                  setPreview(false);
                }}
              >
                {zh ? '放回草稿' : 'Restore to draft'}
              </button>
              <details>
                <summary>{zh ? '查看原文' : 'View original'}</summary>
                <pre>{pasteFailure.text}</pre>
              </details>
            </div>
          )}
          {menu.panel}
          {preview && <DraftPreview text={draft} />}
          <InlineEditor
            input={draftRef}
            draft={draft}
            suffix={visibleCandidate}
            zh={zh}
            hidden={preview}
            onAccept={(next) => {
              skipped.current = suggestionFor(next);
              setCandidate(null);
              setDraft(next);
            }}
            onDismiss={() => {
              skipped.current = suggestionKey;
              setCandidate(null);
            }}
          >
            <textarea
              hidden={preview}
              ref={draftRef}
              {...menu.aria}
              readOnly={sending}
              aria-label={zh ? '消息' : 'Message'}
              value={draft}
              placeholder={running ? t('followup') : t('ask')}
              onChange={(e) => setDraft(e.target.value)}
              onPaste={(e) => {
                if (sending) {
                  e.preventDefault();
                  return;
                }
                const images = Array.from(e.clipboardData.files);
                if (images.length) {
                  e.preventDefault();
                  void action(() => addFiles(images));
                  return;
                }
                const text = e.clipboardData.getData('text/plain');
                if (shouldAttachPaste(text)) {
                  e.preventDefault();
                  if (uploading || pasteFailure) {
                    setDraft((d) => d + text);
                    return;
                  }
                  void attachText(text);
                } else if (hasMarkdown(text)) {
                  e.preventDefault();
                  setDraft(
                    insertPaste(
                      draft,
                      text,
                      e.currentTarget.selectionStart,
                      e.currentTarget.selectionEnd,
                    ),
                  );
                  setPreview(true);
                }
              }}
              onCompositionStart={() => setComposing(true)}
              onCompositionEnd={() => setComposing(false)}
              onKeyDown={(e) => {
                if (composing || e.nativeEvent.isComposing || e.keyCode === 229 || menu.key(e))
                  return;
                if (
                  !e.ctrlKey &&
                  !e.metaKey &&
                  !e.altKey &&
                  localStorage.getItem('amadeus.vim') === '1'
                ) {
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    setNormal(true);
                    return;
                  }
                  if (normal) {
                    e.preventDefault();
                    const field = e.currentTarget;
                    const pos = field.selectionStart;
                    const left = draft.slice(0, pos).lastIndexOf('\n') + 1;
                    const right =
                      draft.indexOf('\n', pos) < 0 ? draft.length : draft.indexOf('\n', pos);
                    const prev = draft.slice(0, Math.max(0, left - 1)).lastIndexOf('\n') + 1;
                    const end = draft.indexOf('\n', right + 1);
                    const next: Record<string, number> = {
                      h: Math.max(pos - 1, 0),
                      l: pos + 1,
                      '0': left,
                      $: right,
                      k: left ? Math.min(left - 1, prev + pos - left) : pos,
                      j:
                        right === draft.length
                          ? pos
                          : Math.min(end === -1 ? draft.length : end, right + 1 + pos - left),
                    };
                    if (e.key === 'i' || e.key === 'a') {
                      if (e.key === 'a') field.setSelectionRange(pos + 1, pos + 1);
                      setNormal(false);
                    } else if (Object.hasOwn(next, e.key))
                      field.setSelectionRange(next[e.key], next[e.key]);
                    return;
                  }
                }
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  sendReady();
                }
              }}
            />
          </InlineEditor>
          {normal && (
            <small role="status">{zh ? '导航模式 · i 返回输入' : 'Normal · i to insert'}</small>
          )}
          {more && (
            <div
              id="composer-options"
              className="composer-options"
              role="group"
              aria-label={zh ? '更多输入选项' : 'More message options'}
            >
              <button
                type="button"
                aria-pressed={suggestEnabled}
                title={
                  zh
                    ? '用本会话模型根据最近消息和草稿预测下一句，可能产生费用'
                    : 'Use the chat model on recent messages and the draft to suggest a follow-up; model charges may apply'
                }
                onClick={() => {
                  localStorage.setItem('amadeus-next-prompt', suggestEnabled ? 'off' : 'on');
                  setSuggestEnabled(!suggestEnabled);
                  setCandidate(null);
                  skipped.current = '';
                }}
              >
                {zh ? '输入建议' : 'Suggestions'}
              </button>

              {conversation && (
                <DelegationControl
                  running={!!running}
                  mode={conversation.teamMode || 'auto'}
                  onModeChange={(teamMode) => changeOption({ teamMode })}
                  management={
                    detail?.teamSpace ? (
                      <TeamAutomationControls
                        id={detail.teamSpace.id}
                        policy={detail.teamAutomation}
                        recovery={detail.teamRecovery || []}
                        events={detail.teamControlEvents || []}
                        zh={zh}
                        action={action}
                      />
                    ) : undefined
                  }
                  value={conversation.teamStrategy || 'auto'}
                  disabled={optionsLocked}
                  zh={zh}
                  onChange={(teamStrategy) => changeOption({ teamStrategy })}
                  depth={state.settings.maxAgentDepth}
                  total={state.settings.maxChildren}
                  parallel={state.settings.maxParallelRuns}
                />
              )}
            </div>
          )}
          <div className="composer-controls">
            <button
              className="icon"
              disabled={blocked}
              title={t('attachments')}
              onClick={() => upload.current?.click()}
            >
              <Plus size={20} />
            </button>
            <input
              hidden
              multiple
              ref={upload}
              type="file"
              onChange={(e) => {
                if (e.target.files) void action(() => addFiles(e.target.files!));
                e.target.value = '';
              }}
            />

            {menu.trigger}
            <div className="composer-pickers">
              <ModelControl
                key={conversation?.id || 'new'}
                profiles={state.settings.profiles}
                profileId={conversation?.profileId || state.settings.defaultProfileId}
                policy={conversation?.subagentModels}
                running={!!running}
                locked={!ready || limitedRun || sending || optionSaving}
                zh={zh}
                onConfigure={onConfigureModels}
                onBusy={(busy) => {
                  modelBusy.current = busy;
                  setModelSaving(busy);
                }}
                onSave={async (patch) => {
                  const id = await ensureConversation();
                  await saveOptions(patch, id);
                }}
              />
              {selectedProfile && (
                <ReasoningSlider
                  key={(conversation?.id || 'new') + ':' + selectedProfile.id + ':' + optionSaving}
                  label={t('reasoning')}
                  zh={zh}
                  disabled={optionsLocked}
                  value={conversation?.reasoning ?? defaultReasoning(selectedProfile)}
                  efforts={selectedProfile.efforts || ['auto']}
                  qwen4={selectedProfile.reasoningFormat === 'qwen4'}
                  running={!!running}
                  effective={
                    run &&
                    run.conversationId === conversation?.id &&
                    run.profileId === selectedProfile.id
                      ? run.effectiveReasoning
                      : undefined
                  }
                  onChange={(reasoning) => changeOption({ reasoning })}
                />
              )}
              {conversation && (
                <SecurityControl
                  conversation={conversation}
                  settings={state.settings as any}
                  running={!!running}
                  disabled={optionsLocked}
                  zh={zh}
                  onChange={changeOption}
                />
              )}
            </div>
            <button
              type="button"
              className="icon"
              aria-label={zh ? '更多输入选项' : 'More message options'}
              title={zh ? '输入建议与协作' : 'Suggestions and delegation'}
              aria-expanded={more}
              aria-controls="composer-options"
              onClick={() => setMore((v) => !v)}
            >
              <SlidersHorizontal size={16} />
            </button>
            <div className="row composer-actions" data-team={detail?.teamSpace ? true : undefined}>
              {running && run && detail?.teamSpace && (
                <button
                  type="button"
                  className="stop-member"
                  aria-label={zh ? '仅停止当前成员' : 'Stop this member only'}
                  title={zh ? '仅停止当前成员' : 'Stop this member only'}
                  onClick={() => void action(() => api('/runs/' + run.id + '/stop-member', {}))}
                >
                  <UserRoundMinus size={16} />
                  <span>{zh ? '仅停成员' : 'Stop member'}</span>
                </button>
              )}
              {running && run && (
                <button
                  className="stop-button"
                  aria-label={t('stop')}
                  title={t('stop')}
                  onClick={() => void action(() => api('/runs/' + run.id + '/stop', {}))}
                >
                  <Square size={13} />
                </button>
              )}
              <VoiceInput
                key={conversation?.id || 'new'}
                conversationId={conversation?.id}
                prepare={openVoice}
                autoStart={startVoice}
                onStart={voiceStarted}
                enabled={!!state.settings.media?.transcriptionId}
                zh={zh}
                onText={(text: string) => setDraft((d) => d + (d ? '\n' : '') + text)}
              />
              <button
                className="send-button"
                aria-label={sending ? (!zh ? 'Sending' : '正在发送') : t('send')}
                aria-busy={sending}
                title={sending ? (!zh ? 'Sending' : '正在发送') : t('send')}
                disabled={!canSend}
                onClick={sendReady}
              >
                {sending ? (
                  <LoaderCircle size={19} className="send-progress-icon" />
                ) : (
                  <ArrowUp size={19} />
                )}
              </button>
            </div>
          </div>
        </div>
        <div className="composer-foot">
          <span title={hint}>
            {conversation?.permission === 'auto' && conversation.continuousReview === true && (
              <strong>{zh ? '持续值守已开启 · ' : 'Continuous review on · '}</strong>
            )}
            {hint}
          </span>
          <button
            title={zh ? '最新消息' : 'Latest message'}
            onClick={() => {
              stick.current = true;
              bottom.current?.scrollIntoView({ behavior: 'smooth' });
            }}
          >
            <ArrowDown size={13} />
          </button>
        </div>
      </div>
    </div>
  );
}
