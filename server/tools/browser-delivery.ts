import type { ToolContext } from '../contracts/tool-context.js';
import { deliverFile } from '../services/file-delivery.js';
import { renderBrowserReport } from '../services/browser-report.js';
import { attachmentMediaType } from '../services/attachment-media.js';

// Called only for successful bundled-tool returns. Raw evidence never becomes model-visible
// content, even when the chat is multimodal or publishing fails.
export async function browserDelivery(c: ToolContext, tool: string, result: any) {
  const report = tool === 'browser_acceptance';
  const data = result.structuredContent;
  try {
    if (!data || data.kind !== (report ? 'responsive' : 'webm') || !data.summary)
      throw Error('Missing local evidence');
    const { summary } = data;
    if (!report && (typeof data.video !== 'string' || data.video.length > 8500000))
      throw Error('Invalid recording');
    const bytes = report
      ? Buffer.from(renderBrowserReport(summary, data.snapshots, c.run.id), 'utf8')
      : Buffer.from(data.video, 'base64');
    if (
      !bytes.length ||
      bytes.length > (report ? 256 * 1024 : 6 * 1024 * 1024) ||
      (!report && attachmentMediaType(bytes) !== 'video/webm')
    )
      throw Error('Invalid attachment');
    const delivery = await deliverFile(
      c.store,
      c.conversation.id,
      c.run.id,
      report ? 'browser-acceptance.html' : 'browser-recording.webm',
      [bytes],
      c.signal,
    );
    const ok = report ? summary.passed === true : summary.partial === false;
    const code = ok ? 'OK' : report ? 'BROWSER_CHECK_FAILED' : 'BROWSER_RECORDING_PARTIAL';
    return {
      content: JSON.stringify({ tool, summary, delivery, code }),
      outcome: { status: ok ? ('succeeded' as const) : ('failed' as const), code },
    };
  } catch {
    return {
      content: JSON.stringify({
        tool,
        error:
          'Evidence attachment unavailable. Inspect existing results; do not replay prior actions.',
      }),
      outcome: { status: 'failed' as const, code: 'BROWSER_EVIDENCE_UNAVAILABLE' },
    };
  }
}
