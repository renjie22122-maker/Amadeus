import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { open, unlink, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppError, assert } from '../foundation/errors.js';

const pageBytes = 512 * 1024;
const storageError = () =>
  new AppError('MODEL_STREAM_STORAGE', 'Could not buffer a large model event securely.', 502);

// Only a single unfinished event can spill. Remove the directory entry before writing
// anything. The OS reclaims the file on close (including process exit), and the
// per-event key never leaves memory. Never include a path or payload in an error.
class EventSpill {
  private readonly key = randomBytes(32);
  private readonly iv = randomBytes(12);
  private readonly cipher = createCipheriv('aes-256-gcm', this.key, this.iv);
  private file?: FileHandle;
  private written = 0;

  async write(page: Uint8Array) {
    try {
      if (!this.file) {
        const path = join(tmpdir(), 'amadeus-sse-' + randomUUID());
        this.file = await open(path, 'wx+', 0o600);
        try {
          await unlink(path);
        } catch {
          await this.file.close();
          await unlink(path);
          throw storageError();
        }
      }
      await this.file.writeFile(this.cipher.update(page));
      this.written += page.length;
    } catch {
      throw storageError();
    }
  }

  async read(page: Buffer) {
    try {
      const file = this.file!;
      await file.writeFile(this.cipher.final());
      const decipher = createDecipheriv('aes-256-gcm', this.key, this.iv);
      decipher.setAuthTag(this.cipher.getAuthTag());
      const decoder = new TextDecoder();
      let result = '';
      for (let offset = 0; offset < this.written;) {
        const { bytesRead } = await file.read(page, 0, page.length, offset);
        if (!bytesRead) throw storageError();
        result += decoder.decode(decipher.update(page.subarray(0, bytesRead)), { stream: true });
        offset += bytesRead;
      }
      return result + decoder.decode(decipher.final());
    } catch {
      throw storageError();
    }
  }

  async close() {
    this.key.fill(0);
    await this.file?.close().catch(() => {
      throw storageError();
    });
  }
}

/** Scan LF/CRLF boundaries once, before decoding, even across split UTF-8 sequences.
 * Complete events in the current read need no copy or disk access. */
export class SseEvents {
  private readonly decoder = new TextDecoder();
  private page?: Buffer;
  private used = 0;
  private spill?: EventSpill;
  private bytes = 0;
  private lineBytes = 0;
  private lastByte = 0;
  private lines = 0;

  constructor(private readonly limit: number) {}

  get incomplete() {
    return this.bytes > 0;
  }

  private async append(data: Uint8Array) {
    this.page ??= Buffer.allocUnsafe(pageBytes);
    for (let start = 0; start < data.length;) {
      if (this.used === pageBytes) {
        this.spill ??= new EventSpill();
        await this.spill.write(this.page);
        this.used = 0;
      }
      const length = Math.min(pageBytes - this.used, data.length - start);
      this.page.set(data.subarray(start, start + length), this.used);
      this.used += length;
      start += length;
    }
  }

  private async finish() {
    const tail = this.page!.subarray(0, this.used);
    this.used = 0;
    if (!this.spill) return this.decoder.decode(tail);
    try {
      await this.spill.write(tail);
      return await this.spill.read(this.page!);
    } finally {
      await this.close();
    }
  }

  async close() {
    const spill = this.spill;
    this.spill = undefined;
    await spill?.close();
  }

  async *push(chunk: Uint8Array) {
    let start = 0;
    for (let position = 0; position < chunk.length;) {
      const newline = chunk.indexOf(10, position);
      const end = newline < 0 ? chunk.length : newline;
      this.lineBytes += end - position;
      if (end > position) this.lastByte = chunk[end - 1];
      position = newline < 0 ? end : end + 1;
      assert(
        this.bytes + position - start <= this.limit && this.lines <= 65_536,
        'RESPONSE_SIZE',
        'A single model event exceeded the buffer limit.',
        502,
      );
      if (newline < 0) break;
      const blank = !this.lineBytes || (this.lineBytes === 1 && this.lastByte === 13);
      this.lineBytes = 0;
      this.lines++;
      if (!blank) continue;
      const part = chunk.subarray(start, position);
      let event: string;
      if (this.bytes) {
        await this.append(part);
        event = await this.finish();
      } else event = this.decoder.decode(part);
      this.bytes = this.lines = 0;
      start = position;
      const data = event
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n');
      if (data) yield data;
    }
    if (start < chunk.length) {
      this.bytes += chunk.length - start;
      await this.append(chunk.subarray(start));
    }
  }
}
