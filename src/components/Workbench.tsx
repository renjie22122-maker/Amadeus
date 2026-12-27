import { OperationConsole, type WorkbenchTools } from './OperationConsole';
import { Network } from 'lucide-react';
import { textPreviewName } from '../../shared/attachment-preview';
import { attachmentAction } from '../attachment-action';
import { attachmentKind } from '../attachment-kind';
import { lazy, Suspense, useEffect, useState, type ReactNode, type CSSProperties } from 'react';
import { X, Monitor, Download } from 'lucide-react';
import { api } from '../api';
import { Markdown } from './LazyMarkdown';
import { previewDocument } from '../markdown-rich';
import type { AgentEvent } from '../../shared/types';
import { WorkbenchContext as Context, type WorkbenchFile as File } from '../workbench-context';
import { OfficePreview } from './OfficePreview';
import { MediaImage, MediaVideo } from './MediaViewer';
const PdfPreview = lazy(() => import('./PdfPreview'));
function FileView({
  file,
  zh,
  onDirty,
  onSaved,
}: {
  file: File;
  zh: boolean;
  onDirty: (dirty: boolean) => void;
  onSaved: (file: File) => void;
}) {
  const [result, setResult] = useState<{
    text: string;
    truncated: boolean;
    sha256: string;
    encoding?: string;
  } | null>(null);
  const [error, setError] = useState(''),
    [source, setSource] = useState(false);
  const [mediaFailed, setMediaFailed] = useState(false);
  const [mediaAttempt, setMediaAttempt] = useState(0);
  const [editing, setEditing] = useState(false),
    [draft, setDraft] = useState(''),
    [saving, setSaving] = useState(false),
    [saveError, setSaveError] = useState('');
  useEffect(() => {
    onDirty(editing && draft !== result?.text);
  }, [editing, draft, result, onDirty]);
  async function save() {
    setSaving(true);
    setSaveError('');
    try {
      const saved = await api('/attachments/' + encodeURIComponent(file.id) + '/revisions', {
        text: draft,
        sha256: result!.sha256,
      });
      onDirty(false);
      onSaved(saved);
    } catch (e) {
      setSaveError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }
  const url = '/api/attachments/' + encodeURIComponent(file.id);
  const kind = attachmentKind(file);
  const image = kind === 'image';
  const media = kind === 'video' || kind === 'audio';
  const html = /\.html?$/i.test(file.name);
  const svg = /\.svg$/i.test(file.name);
  const latex = /\.(tex|latex)$/i.test(file.name);
  const fullLatex = latex && /\\(?:documentclass|begin\s*\{document\})/.test(result?.text || '');
  const markdown = /\.(md|markdown)$/i.test(file.name);
  const pdf = /\.pdf$/i.test(file.name) || file.mime === 'application/pdf';
  const office = /\.(docx|xlsx|pptx)$/i.test(file.name);
  useEffect(() => {
    if (image || media || pdf || office || !textPreviewName.test(file.name)) return;
    const controller = new AbortController();
    api(
      '/attachments/' + encodeURIComponent(file.id) + '?view=text',
      undefined,
      undefined,
      {},
      controller.signal,
    )
      .then(setResult)
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, [file.id, file.name, image, media, pdf, office]);
  return (
    <>
      <div className="workbench-actions">
        <a href={url} download={file.name}>
          <Download size={15} />
          {zh ? '下载' : 'Download'}
        </a>
        <button
          onClick={() => {
            setSaveError('');
            void attachmentAction(file.id, 'reveal').catch((e) => setSaveError(e.message));
          }}
        >
          {zh ? '打开所在位置' : 'Show in folder'}
        </button>
        {!editing && result && (markdown || html || svg || latex) && !result.truncated && (
          <button onClick={() => setSource(!source)}>
            {source ? (zh ? '预览' : 'Preview') : zh ? '源码' : 'Source'}
          </button>
        )}
        {result && !result.truncated && !editing && (
          <button
            onClick={() => {
              setDraft(result.text);
              setEditing(true);
            }}
          >
            {zh ? '编辑' : 'Edit'}
          </button>
        )}
        {editing && (
          <>
            <small>
              {result?.encoding || '—'} · {zh ? '新版本保存为 UTF-8' : 'New versions use UTF-8'}
            </small>
            <button disabled={saving} onClick={save}>
              {saving ? (zh ? '保存中…' : 'Saving…') : zh ? '保存新版本' : 'Save new version'}
            </button>
            <button
              disabled={saving}
              onClick={() => {
                if (
                  draft === result?.text ||
                  window.confirm(zh ? '放弃未保存的修改？' : 'Discard unsaved changes?')
                )
                  setEditing(false);
              }}
            >
              {zh ? '取消编辑' : 'Cancel edit'}
            </button>
          </>
        )}
      </div>
      {mediaFailed && (
        <p role="alert">
          {zh
            ? '播放器未能读取或解码这份媒体。'
            : 'The player could not read or decode this media.'}
          <button
            onClick={() => {
              setMediaFailed(false);
              setMediaAttempt((n) => n + 1);
            }}
          >
            {zh ? '重试播放' : 'Retry playback'}
          </button>
        </p>
      )}
      {saveError && <p role="alert">{saveError}</p>}
      {editing ? (
        <>
          <p>
            {zh
              ? '保存为当前对话的新附件，保留原文件，不覆盖项目源码或自动发送到聊天平台。'
              : 'Save a new attachment in this conversation; preserve the original without changing workspace files or sending chat messages.'}
          </p>
          <textarea
            aria-label={zh ? '编辑文件内容' : 'Edit file content'}
            className="workbench-editor"
            value={draft}
            disabled={saving}
            onChange={(e) => setDraft(e.target.value)}
          />
        </>
      ) : image ? (
        <MediaImage className="workbench-image" alt={file.name} src={url + '?preview=1'} />
      ) : media ? (
        kind === 'video' ? (
          <MediaVideo
            key={mediaAttempt}
            onError={() => setMediaFailed(true)}
            name={file.name}
            src={url + '?inline=1'}
          />
        ) : (
          <audio
            key={mediaAttempt}
            onError={() => setMediaFailed(true)}
            controls
            preload="metadata"
            src={url + '?inline=1'}
          />
        )
      ) : pdf ? (
        <Suspense fallback={<p>{zh ? '正在加载 PDF…' : 'Loading PDF…'}</p>}>
          <PdfPreview url={url + '?view=pdf'} zh={zh} />
        </Suspense>
      ) : office ? (
        <OfficePreview id={file.id} zh={zh} />
      ) : !textPreviewName.test(file.name) ? (
        <p>
          {zh ? '工作台暂不能预览此格式' : 'No built-in viewer for this format'} (
          {file.name.split('.').pop() || file.mime}).{' '}
          {zh
            ? '可以打开所在文件夹，用本机应用查看原文件。'
            : 'Show the file in its folder to open it with a local application.'}
        </p>
      ) : error ? (
        <p role="alert">
          {error} {zh ? '可下载原文件查看。' : 'Download the original to view.'}
        </p>
      ) : result ? (
        <>
          {result.truncated && (
            <p role="status">
              {zh
                ? '文件超过预览上限，仅显示前 256 KiB；HTML 不执行截断内容，请下载完整文件查看。'
                : 'Only the first 256 KiB is shown. Truncated HTML is not executed; download the complete file to view.'}
            </p>
          )}
          {!source && (html || svg) && !result.truncated ? (
            <>
              <p className="inspection-note">
                {zh
                  ? '隔离网页预览：支持内嵌样式与脚本；外部资源、网络请求和持久存储不可用。'
                  : 'Sandboxed web preview: embedded styles and scripts work; external resources, network requests and persistent storage are unavailable.'}
              </p>
              <iframe
                title={file.name}
                allow="fullscreen 'none'"
                sandbox={svg ? '' : 'allow-scripts'}
                referrerPolicy="no-referrer"
                srcDoc={previewDocument(result.text)}
              />
            </>
          ) : !source && latex && !result.truncated ? (
            fullLatex ? (
              <>
                <p role="status">
                  {zh
                    ? '这是完整 LaTeX 文档，需要 TeX 编译器生成 PDF；此处保留源码查看与编辑。'
                    : 'This is a full LaTeX document. Compile it with a TeX engine to PDF; source viewing and editing remain available.'}
                </p>
                <pre>{result.text}</pre>
              </>
            ) : (
              <>
                <p className="inspection-note">
                  {zh
                    ? 'LaTeX 数学片段预览（KaTeX），不执行 TeX 命令或读取外部文件。'
                    : 'LaTeX math preview (KaTeX); no TeX commands or external files are executed.'}
                </p>
                <Markdown
                  text={
                    '$$\n' +
                    result.text
                      .trim()
                      .replace(/^\$\$([\s\S]*)\$\$$/, '$1')
                      .replace(/^\\\[([\s\S]*)\\\]$/, '$1') +
                    '\n$$'
                  }
                />
              </>
            )
          ) : !source && markdown ? (
            <Markdown text={result.text} />
          ) : (
            <pre>{result.text}</pre>
          )}
        </>
      ) : (
        <p role="status">{zh ? '正在加载…' : 'Loading…'}</p>
      )}
    </>
  );
}
export function WorkbenchProvider({
  tools,
  children,
  events,
  zh,
}: {
  children: ReactNode;
  tools?: WorkbenchTools;
  events: AgentEvent[];
  zh: boolean;
}) {
  const [file, setFile] = useState<File | null>(null),
    [mode, setMode] = useState<'file' | 'operations' | null>(null);
  const [ratio, setRatio] = useState(() => {
    const value = Number(localStorage.getItem('amadeus.workbench.width'));
    return value >= 25 && value <= 75 ? value : 48;
  });
  const resize = (value: number) => setRatio(Math.round(Math.max(25, Math.min(75, value))));
  const persist = () => localStorage.setItem('amadeus.workbench.width', String(ratio));
  const [dirty, setDirty] = useState(false);
  const canLeave = () =>
    !dirty || window.confirm(zh ? '放弃未保存的文件修改？' : 'Discard unsaved file changes?');
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    const guard = (event: Event) => {
      if (!event.defaultPrevented && !canLeave()) event.preventDefault();
    };
    document.addEventListener('amadeus:before-navigate', guard);
    window.addEventListener('beforeunload', warn);
    return () => {
      document.removeEventListener('amadeus:before-navigate', guard);
      window.removeEventListener('beforeunload', warn);
    };
  }, [dirty, zh]);
  useEffect(() => {
    const show = () => {
      if (canLeave()) {
        setDirty(false);
        setMode('operations');
      }
    };
    document.addEventListener('amadeus:operations', show);
    return () => document.removeEventListener('amadeus:operations', show);
  }, [dirty, zh]);
  useEffect(() => {
    if (
      tools?.active &&
      ['computer', 'guide', 'browser'].includes(tools.run?.commandMode || '') &&
      !dirty &&
      !matchMedia('(max-width: 900px)').matches
    )
      setMode('operations');
  }, [tools?.run?.id]);
  return (
    <Context.Provider
      value={(f) => {
        if (!canLeave()) return;
        setDirty(false);
        setFile(f);
        setMode('file');
      }}
    >
      <div className="workbench-shell">
        <div className="workbench-tools">
          {tools && (
            <button type="button" className="workbench-toggle" onClick={tools.onSwarm}>
              <Network size={15} /> {zh ? '协作中心' : 'Swarm'}
              {tools.workers > 0 && <span className="worker-count">{tools.workers}</span>}
            </button>
          )}
          <button
            aria-expanded={mode === 'operations'}
            className="workbench-toggle"
            onClick={() => {
              if (canLeave()) {
                setDirty(false);
                setMode(mode === 'operations' ? null : 'operations');
              }
            }}
          >
            <Monitor size={15} />
            {zh ? '操作视图' : 'Operations'}
          </button>
        </div>
        <div
          className="workbench-layout"
          style={{ '--workbench-width': ratio + '%' } as CSSProperties}
        >
          <div className="workbench-chat">{children}</div>
          {mode && (
            <div
              className="workbench-divider"
              role="separator"
              tabIndex={0}
              aria-orientation="vertical"
              aria-label={zh ? '调整文件面板宽度' : 'Resize workbench'}
              aria-valuemin={25}
              aria-valuemax={75}
              aria-valuenow={ratio}
              onPointerDown={(e) => {
                if (e.button === 0) {
                  e.preventDefault();
                  e.currentTarget.setPointerCapture(e.pointerId);
                }
              }}
              onPointerMove={(e) => {
                if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                  const box = e.currentTarget.parentElement!.getBoundingClientRect();
                  resize(((box.right - e.clientX) * 100) / box.width);
                }
              }}
              onLostPointerCapture={persist}
              onKeyDown={(e) => {
                if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) {
                  e.preventDefault();
                  resize(
                    e.key === 'Home'
                      ? 25
                      : e.key === 'End'
                        ? 75
                        : ratio + (e.key === 'ArrowLeft' ? 2 : -2),
                  );
                }
              }}
              onKeyUp={persist}
              onDoubleClick={() => {
                resize(48);
                localStorage.setItem('amadeus.workbench.width', '48');
              }}
            />
          )}
          {mode && (
            <aside className="workbench" aria-label={zh ? '工作面板' : 'Workbench'}>
              <header>
                <strong>
                  {mode === 'file'
                    ? file?.name
                    : zh
                      ? '浏览器 / Computer Use'
                      : 'Browser / Computer Use'}
                </strong>
                <button
                  aria-label={zh ? '关闭面板' : 'Close panel'}
                  onClick={() => {
                    if (canLeave()) {
                      setDirty(false);
                      setMode(null);
                    }
                  }}
                >
                  <X size={17} />
                </button>
              </header>
              <div className="workbench-body">
                {mode === 'file' && file ? (
                  <FileView
                    key={file.id}
                    file={file}
                    zh={zh}
                    onDirty={setDirty}
                    onSaved={setFile}
                  />
                ) : (
                  <OperationConsole
                    tools={tools}
                    events={events}
                    zh={zh}
                    close={() => setMode(null)}
                  />
                )}
              </div>
            </aside>
          )}
        </div>
      </div>
    </Context.Provider>
  );
}
