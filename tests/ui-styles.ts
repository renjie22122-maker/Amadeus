import { readFileSync } from 'node:fs';

/** addStyleTag uses about:blank, so inline the same entrypoint the app uses. */
export function uiStyles() {
  return readFileSync('src/style.css', 'utf8').replace(
    /@import ['"]\.\/(styles\/[\w-]+\.css)['"];/g,
    (_, path) => readFileSync('src/' + path, 'utf8'),
  );
}
