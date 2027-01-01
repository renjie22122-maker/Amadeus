import { captureWindow } from './desktop-capture.js';
import { NotStartedError } from '../foundation/errors.js';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const exec = promisify(execFile);
let building: Promise<string> | undefined;
async function compile() {
  if (process.platform !== 'win32') throw Error('Windows desktop backend required.');
  const source = fileURLToPath(new URL('./desktop-native.cs', import.meta.url));
  const hash = createHash('sha256')
    .update(await readFile(source))
    .digest('hex');
  const dir = join(
    process.env.AGENTDEMO_DATA_DIR ||
      fileURLToPath(
        new URL(
          import.meta.url.endsWith('.ts') ? '../../.data/' : '../../../.data/',
          import.meta.url,
        ),
      ),
    'native-tools',
  );
  await mkdir(dir, { recursive: true });
  const target = join(dir, 'desktop-' + hash + '.exe');
  if (existsSync(target)) return target;
  const compiler = join(
    process.env.SystemRoot || 'C:\\Windows',
    'Microsoft.NET',
    'Framework64',
    'v4.0.30319',
    'csc.exe',
  );
  if (!existsSync(compiler))
    throw Error(
      'Windows .NET Framework compiler unavailable. Configure a separately installed desktop MCP backend.',
    );
  const temp = target + '.' + process.pid + '.exe';
  await exec(
    compiler,
    [
      '/nologo',
      '/target:exe',
      '/out:' + temp,
      '/r:System.Windows.Forms.dll',
      '/r:System.Drawing.dll',
      '/r:System.Web.Extensions.dll',
      '/r:' +
        join(
          process.env.SystemRoot || 'C:\\Windows',
          'Microsoft.NET',
          'Framework64',
          'v4.0.30319',
          'WPF',
          'UIAutomationClient.dll',
        ),
      '/r:' +
        join(
          process.env.SystemRoot || 'C:\\Windows',
          'Microsoft.NET',
          'Framework64',
          'v4.0.30319',
          'WPF',
          'UIAutomationTypes.dll',
        ),
      '/r:' +
        join(
          process.env.SystemRoot || 'C:\\Windows',
          'Microsoft.NET',
          'Framework64',
          'v4.0.30319',
          'WPF',
          'WindowsBase.dll',
        ),
      source,
    ],
    { windowsHide: true, timeout: 30000 },
  );
  await rename(temp, target);
  return target;
}
// A short-lived, non-input helper. Only the originating session holds the pipe
// that clears it. Closing the MCP connection also closes stdin in the helper.
function showGuide(executable: string, action: Record<string, unknown>, signal?: AbortSignal) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ['--guide'], {
      windowsHide: true,
      signal,
      timeout: 12_000,
    });
    const closed = new Promise<void>((done) => child.once('close', () => done()));
    const dismiss = async () => {
      const active = child.exitCode === null && !child.killed;
      child.stdin.end();
      await closed;
      return active;
    };
    let reply = '',
      reason = '';
    child.once('error', reject);
    child.stdin.on('error', () => {
      /* a rejected guide may close its pipe first */
    });
    child.stderr.on('data', (data) => {
      reason = (reason + data).slice(0, 1000);
    });
    child.stdout.on('data', (data) => {
      reply = (reply + data).slice(0, 1024);
      if (!reply.includes('\n')) return;
      try {
        const status = JSON.parse(reply);
        if (status.overlayShown === true && status.geometryMatched === true && !signal?.aborted) {
          resolve({ geometryMatched: true, overlayShown: true, dismiss });
          return;
        }
      } catch {
        // Dismiss below. Never assume success from malformed output.
      }
      void dismiss();
      reject(Error('DESKTOP_POINT: invalid guide response.'));
    });
    child.once('close', () => reject(Error(reason.trim() || 'DESKTOP_POINT: guide unavailable.')));
    // Keep the annotation out of the command line and never expose the pipe to the model.
    child.stdin.write(Buffer.from(JSON.stringify(action)).toString('base64') + '\n');
  });
}
export async function desktopAction(
  action: Record<string, unknown>,
  signal?: AbortSignal,
  beforeDispatch?: () => void,
) {
  signal?.throwIfAborted();
  if (action.action === 'open_url' && !beforeDispatch)
    throw new NotStartedError('DESKTOP_URL', 'An approved native browser handoff is required.');
  if (action.action === 'screenshot' && action.windowId && action.captureBackend !== 'print-window')
    return captureWindow(
      String(action.windowId),
      signal,
      action.expectedProcessId as number | undefined,
    );
  building ||= compile().catch((e) => {
    building = undefined;
    throw new NotStartedError('DESKTOP_HELPER', e.message);
  });
  const executable = await building;
  signal?.throwIfAborted();
  if (action.action === 'point' && action.overlay === true)
    return showGuide(executable, action, signal);
  // Compilation may take seconds. Recheck authority at the dispatch boundary
  // and only now begin the effect, before the first possible input.
  beforeDispatch?.();
  try {
    const { stdout } = await exec(
      executable,
      [Buffer.from(JSON.stringify(action)).toString('base64')],
      {
        windowsHide: true,
        timeout: 20000,
        maxBuffer: 32 * 1024 * 1024,
        // Allow an in-flight input to release mouse buttons and modifier keys.
        signal: [
          'screenshot',
          'point',
          'inspect',
          'cursor',
          'windows',
          'await_foreground',
        ].includes(String(action.action))
          ? signal
          : undefined,
      },
    );
    return JSON.parse(stdout);
  } catch (e: any) {
    const marker = 'DESKTOP_NOT_STARTED: ';
    if (
      e.code === 11 &&
      !e.killed &&
      !e.signal &&
      typeof e.stderr === 'string' &&
      e.stderr.startsWith(marker)
    )
      throw new NotStartedError(
        'DESKTOP_NO_INPUT',
        e.stderr.slice(marker.length).trim().slice(0, 1000),
      );
    throw Error(
      typeof e.stderr === 'string' && e.stderr.trim()
        ? e.stderr.trim().slice(0, 1000)
        : 'Desktop operation failed or timed out. Inspect state before retrying.',
    );
  }
}
