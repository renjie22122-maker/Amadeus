import { NotStartedError } from './errors.js';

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
