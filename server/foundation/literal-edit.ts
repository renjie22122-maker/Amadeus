import { NotStartedError } from './errors.js';
import { createHash } from 'node:crypto';

export function editContent(
  original: string,
  edit: { oldText: string; newText: string; appendAfterSha256?: string },
) {
  if (edit.appendAfterSha256 === undefined) return replaceOnce(original, edit);
  if (
    edit.oldText !== '' ||
    !edit.newText ||
    createHash('sha256').update(original).digest('hex') !== edit.appendAfterSha256
  )
    throw new NotStartedError(
      'EDIT_CONFLICT',
      'Append requires the current SHA-256, empty oldText and a nonempty new section. Verify the file before continuing.',
    );
  const content = original + edit.newText;
  if (Buffer.byteLength(content) > 1_000_000)
    throw new NotStartedError(
      'FILE_SIZE',
      'The next section exceeds the verifiable file size. Use a separate part and keep the existing file.',
    );
  return content;
}

/** A replacement string is user data, never a JavaScript replacement template. */
export function replaceOnce(
  original: string,
  { oldText, newText }: { oldText: string; newText: string },
  code = 'EDIT_CONFLICT',
) {
  const at = original.indexOf(oldText);
  if (!oldText || at < 0 || original.indexOf(oldText, at + 1) !== -1)
    throw new NotStartedError(
      code,
      code === 'PATCH_CONFLICT'
        ? 'Each hunk must match exactly once in sequence.'
        : 'Expected exactly one match. Read the current file and retry.',
    );
  return original.replace(oldText, () => newText);
}
