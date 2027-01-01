import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { desktopAction } from '../server/services/desktop-native.js';
import { createDesktopSession } from '../server/services/desktop-session.js';

// The fixture reports only its own window and foreground status. Never enumerate
// other windows, capture the desktop, click, type, move the cursor or hook input.
const fixture = `
using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;
class Target {
 [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
 [STAThread] static void Main(){
  var f=new Form {Text="Amadeus guidance test",Size=new Size(480,320),StartPosition=FormStartPosition.CenterScreen,BackColor=Color.Navy};
  var watchdog=new System.Windows.Forms.Timer {Interval=25000};
  watchdog.Tick+=delegate {f.Close();};
  f.Shown+=delegate {
   watchdog.Start();
   f.Activate();
   Console.WriteLine(f.Handle.ToInt64());Console.Out.Flush();
   ThreadPool.QueueUserWorkItem(delegate {
    while(true){
     var cmd=Console.ReadLine();
     if(cmd==null){f.BeginInvoke((Action)delegate {f.Close();});break;}
     f.Invoke((Action)delegate {
      if(cmd=="shift")f.Left+=32;
      Console.WriteLine(GetForegroundWindow()==f.Handle?"foreground":"background");Console.Out.Flush();
     });
    }
   });
  };
  Application.Run(f);
 }
}
`;

test(
  'Windows foreground guide validates PID, preserves focus and clears on window movement',
  {
    skip:
      process.platform !== 'win32' || process.env.AGENTDEMO_GUIDE_TEST !== '1'
        ? 'Requires an interactive Windows session and explicit test opt-in'
        : false,
    timeout: 45000,
  },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'amadeus-guide-'));
    const exe = join(dir, 'target.exe');
    const source = join(dir, 'target.cs');
    await writeFile(source, fixture);
    await promisify(execFile)(
      join(
        process.env.SystemRoot || 'C:\\Windows',
        'Microsoft.NET',
        'Framework64',
        'v4.0.30319',
        'csc.exe',
      ),
      [
        '/nologo',
        '/target:winexe',
        '/r:System.Windows.Forms.dll',
        '/r:System.Drawing.dll',
        '/out:' + exe,
        source,
      ],
      { windowsHide: true, timeout: 15000 },
    );
    const previous = process.env.AGENTDEMO_DATA_DIR;
    process.env.AGENTDEMO_DATA_DIR = dir;
    const fixtureWindow = spawn(exe, [], { windowsHide: false });
    const terminated = once(fixtureWindow, 'close');
    const lines = createInterface({ input: fixtureWindow.stdout });
    async function status(command = 'status') {
      const pending = once(lines, 'line');
      fixtureWindow.stdin.write(command + '\n');
      return (await pending)[0];
    }
    try {
      const [windowId] = await once(lines, 'line');
      const pid = fixtureWindow.pid!;
      assert.match(windowId, /^[0-9]+$/);
      const native = (a: Record<string, unknown>, signal?: AbortSignal) =>
        desktopAction({ ...a, expectedProcessId: pid }, signal);
      const run = createDesktopSession(native);
      const prior = await run({ action: 'inspect', windowId });
      assert.equal(prior.processId, pid);
      await assert.rejects(
        desktopAction({ action: 'inspect', windowId, expectedProcessId: pid + 1 }),
        /STALE/,
      );
      await assert.rejects(
        native({ action: 'activate', windowId, expectedPointer: { x: 1000000, y: 1000000 } }),
        /DESKTOP_POINTER_CHANGED/,
      );
      const shot = await run({ action: 'screenshot', windowId, captureBackend: 'print-window' });
      const mark = {
        action: 'point',
        windowId,
        screenshotId: shot.screenshotId,
        x: 120,
        y: 120,
        overlay: true,
      };
      const clear = { action: 'point', windowId, clear: true };
      if ((await status()) !== 'foreground') {
        await assert.rejects(run(mark), /DESKTOP_STALE/);
        const activation = await native({ action: 'activate', windowId });
        if (activation.failed) {
          assert.equal(activation.code, 'ACTIVATION_DENIED');
          assert.equal(activation.inputDispatched, false);
          t.diagnostic(
            'Verified process, takeover and background rejection. OS denied fixture focus.',
          );
          t.skip(
            'Windows denied foreground to the temporary fixture. No visible overlay was tested.',
          );
          return;
        }
        assert.equal(activation.activated, true);
      }
      const receipt = await run({ ...mark, toX: 190, toY: 180, label: 'Demo' });
      assert.equal(receipt.overlayShown, true);
      assert.equal(receipt.inputDispatched, false);
      assert.equal(await status(), 'foreground');
      assert.equal((await run(clear)).cleared, true);
      assert.equal((await run(mark)).overlayShown, true);
      await status('shift');
      await delay(450);
      assert.equal((await run(clear)).cleared, false);
      await assert.rejects(run(mark), /STALE/);
    } finally {
      fixtureWindow.stdin.end();
      lines.close();
      if (previous === undefined) delete process.env.AGENTDEMO_DATA_DIR;
      else process.env.AGENTDEMO_DATA_DIR = previous;
      await terminated;
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  },
);
