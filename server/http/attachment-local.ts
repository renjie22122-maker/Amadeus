import { copyFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve, extname } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { assert } from '../core/errors.js';
export async function attachmentTarget(
  directory: string,
  a: { id: string; path: string; name?: string },
  action: unknown,
) {
  assert(action === 'open' || action === 'reveal', 'INVALID_ACTION', 'Unknown file action.');
  assert(/^[a-z0-9_-]+$/i.test(a.id), 'INVALID_ATTACHMENT', 'Invalid attachment.');
  const root = await realpath(directory),
    expected = join(root, 'attachments', a.id);
  const actual = await realpath(a.path).catch(() => null);
  assert(
    actual && resolve(dirname(actual)) === resolve(expected) && (await stat(actual)).isFile(),
    'NOT_FOUND',
    '附件副本不存在或不在此附件目录中。',
    404,
  );
  // Generated artifacts are stored as "file"/"media". Keep the delivered bytes immutable.
  let target = actual;
  if (['file', 'media'].includes(basename(actual)) && a.name && extname(a.name)) {
    const safe = basename(a.name)
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
      .replace(/[. ]+$/, '');
    const leaf = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])([.]|$)/i.test(safe) ? '_' + safe : safe;
    assert(leaf && leaf !== '.' && leaf !== '..', 'INVALID_ATTACHMENT', 'Invalid attachment name.');
    target = join(expected, leaf);
    try {
      await copyFile(actual, target, 1);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    assert(
      (await realpath(target)) === target && (await stat(target)).isFile(),
      'INVALID_ATTACHMENT',
      'Invalid local copy.',
    );
  }
  assert(
    action !== 'open' ||
      /^[.](pdf|docx|xlsx|pptx|txt|md|csv|png|jpe?g|webp|gif|bmp|mp3|wav|mp4|webm|html?)$/i.test(
        extname(basename(target)),
      ),
    'UNSUPPORTED_TYPE',
    '此类型请先打开所在位置，再自行选择打开方式。',
  );
  return target;
}
export async function openLocalAttachment(
  directory: string,
  a: { id: string; path: string; name?: string },
  action: unknown,
) {
  assert(process.platform === 'win32', 'NOT_SUPPORTED', '此操作需要 Windows 本机服务。');
  const file = await attachmentTarget(directory, a, action);
  const windows = process.env.SystemRoot || 'C:/Windows';
  if (action === 'reveal') {
    // Explorer /select may return a nonzero exit code even when it selected the file.
    const { spawn } = await import('node:child_process');
    const child = spawn(join(windows, 'explorer.exe'), ['/select,', file], {
      windowsHide: true,
      stdio: 'ignore',
    });
    await new Promise<void>((ok, no) => {
      child.once('error', no);
      child.once('spawn', () => {
        child.unref();
        ok();
      });
    });
  } else {
    await promisify(execFile)(
      join(windows, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "$ErrorActionPreference='Stop'; Invoke-Item -LiteralPath $env:AMADEUS_ATTACHMENT_TO_OPEN",
      ],
      {
        windowsHide: true,
        timeout: 10000,
        env: { ...process.env, AMADEUS_ATTACHMENT_TO_OPEN: file },
      },
    );
  }
}
