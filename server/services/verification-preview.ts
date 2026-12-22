import type { FilePort } from '../contracts/ports.js';
import { assert } from '../foundation/errors.js';
import { ReviewFiles } from './board-recheck.js';
import { scanVerificationFile, verificationFileLimit } from './verification-stream.js';

// Keep even a minified, single-line file comfortably below the tool spill limit.
const previewLimit = 12_000;

export async function readVerificationPreview(
  files: FilePort,
  { path, startLine, lines }: { path: string; startLine: number; lines: number },
  expectedHash: string | undefined,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  assert(
    expectedHash,
    'VERIFICATION_INCOMPLETE',
    'No stable artifact snapshot. Check for concurrent edits and the ' +
      verificationFileLimit +
      ' byte verification limit. Do not rewrite deliverables to bypass the limit.',
  );
  // Keep the caller's original port and restrictions, and additionally exclude
  // the same sensitive names as automatic board review.
  const safePath = await new ReviewFiles(files.roots).resolve(path);
  assert(safePath === (await files.resolve(path)), 'REVIEW_PATH', 'Artifact path changed.');
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let line = 1;
  let excerpt = '';
  let clipped = false;
  const collect = (chunk: string) => {
    assert(!chunk.includes('\0'), 'FILE_ENCODING', 'read_file requires UTF-8 text.');
    if (line >= startLine + lines || clipped) return;
    let offset = 0;
    while (offset < chunk.length && line < startLine) {
      if (chunk.charCodeAt(offset++) === 10) line++;
    }
    const end = Math.min(chunk.length, offset + previewLimit - excerpt.length);
    let cursor = offset;
    while (cursor < end && line < startLine + lines) {
      if (chunk.charCodeAt(cursor++) === 10) line++;
    }
    excerpt += chunk.slice(offset, cursor);
    clipped = cursor < chunk.length && line < startLine + lines;
  };
  const { hash, size } = await scanVerificationFile(files, path, {
    signal,
    expectedHash,
    onChunk: (chunk) => collect(decoder.decode(chunk, { stream: true })),
  });
  collect(decoder.decode());
  assert(excerpt, 'READ_RANGE', 'No text in this range. Select an earlier startLine.');
  const numbered = excerpt
    .replace(/[\uD800-\uDBFF]$/, '')
    .replace(/\n$/, '')
    .split('\n')
    .map((value, index) => startLine + index + ': ' + value)
    .join('\n');
  return (
    '[Artifact file observation: streamed ' +
    size +
    ' bytes, SHA-256 ' +
    hash +
    '. Excerpt only' +
    (clipped ? ', truncated' : '') +
    '. Semantic and independent checks remain separate.]\n' +
    numbered
  );
}
