import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import type { FilePort } from '../contracts/ports.js';

export const verificationFileLimit = 128_000_000;
export const verificationTimeoutMs = 15_000;

interface ScanOptions {
  signal?: AbortSignal;
  expectedHash?: string;
  maxBytes?: number;
  /** Chunks are provisional. Only use selected excerpts once the scan succeeds. */
  onChunk?: (chunk: Buffer, offset: number) => void | Promise<void>;
}

// The port reads from a pinned handle. Match the name on both sides as well:
// another writer can replace a path without modifying the original handle.
export async function scanVerificationFile(
  files: FilePort,
  name: string,
  options: ScanOptions = {},
) {
  const timeout = AbortSignal.timeout(verificationTimeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  signal.throwIfAborted();
  const limit = Math.min(verificationFileLimit, options.maxBytes ?? verificationFileLimit);
  const file = await files.resolve(name);
  const before = await lstat(file, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n) throw Error('Invalid verification input');
  if (!Number.isSafeInteger(limit) || before.size > limit) throw Error('Verification byte limit');

  const digest = createHash('sha256');
  let size = 0;
  for await (const chunk of files.readChunks(name, signal)) {
    signal.throwIfAborted();
    const offset = size;
    size += chunk.byteLength;
    if (size > limit || size > before.size) throw Error('Input grew during verification');
    digest.update(chunk);
    if (options.onChunk) await options.onChunk(chunk, offset);
  }
  const resolved = await files.resolve(name);
  const after = await lstat(resolved, { bigint: true });
  signal.throwIfAborted();
  if (
    file !== resolved ||
    !after.isFile() ||
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    before.nlink !== after.nlink ||
    before.size !== after.size ||
    BigInt(size) !== after.size ||
    before.mtimeNs !== after.mtimeNs ||
    before.ctimeNs !== after.ctimeNs
  )
    throw Error('Input changed during verification');
  const hash = digest.digest('hex');
  if (options.expectedHash !== undefined && hash !== options.expectedHash)
    throw Error('Verification version mismatch');
  return { hash, size };
}
