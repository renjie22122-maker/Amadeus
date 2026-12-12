import { useEffect, useRef, useState } from 'react';
import {
  getDocument,
  GlobalWorkerOptions,
  type PDFDocumentProxy,
  type RenderTask,
} from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
GlobalWorkerOptions.workerSrc = workerUrl;
export default function PdfPreview({ url, zh }: { url: string; zh: boolean }) {
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null),
    [page, setPage] = useState(1),
    [error, setError] = useState('');
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    let live = true;
    const task = getDocument({ url, enableXfa: false });
    task.promise
      .then((value) => {
        if (live) setDoc(value);
      })
      .catch((e) => {
        if (live) setError(e.message);
      });
    return () => {
      live = false;
      void task.destroy();
    };
  }, [url]);
  useEffect(() => {
    if (!doc || !canvas.current) return;
    let live = true,
      render: RenderTask | undefined;
    doc
      .getPage(page)
      .then(async (p) => {
        if (!live || !canvas.current) return;
        const natural = p.getViewport({ scale: 1 });
        const viewport = p.getViewport({
          scale: Math.min(2, 1800 / Math.max(natural.width, natural.height)),
        });
        const el = canvas.current;
        el.width = Math.ceil(viewport.width);
        el.height = Math.ceil(viewport.height);
        render = p.render({ canvas: el, viewport });
        await render.promise;
      })
      .catch((e) => {
        if (live) setError(e.message);
      });
    return () => {
      live = false;
      render?.cancel();
    };
  }, [doc, page]);
  if (error) return <p role="alert">{error}</p>;
  return (
    <section>
      <div className="workbench-actions">
        <button disabled={page <= 1} onClick={() => setPage(page - 1)}>
          {zh ? '上一页' : 'Previous'}
        </button>
        <span>
          {page} / {doc?.numPages ?? '…'}
        </span>
        <button disabled={!doc || page >= doc.numPages} onClick={() => setPage(page + 1)}>
          {zh ? '下一页' : 'Next'}
        </button>
      </div>
      <canvas ref={canvas} aria-label={'PDF · ' + page} style={{ width: '100%', height: 'auto' }} />
    </section>
  );
}
