import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, copyFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

test(
  'Windows launcher returns the script status when a detached service holds stdout and stderr',
  { skip: process.platform !== 'win32' },
  (t) => {
    const root = mkdtempSync(join(tmpdir(), 'amadeus-pipes-'));
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
    copyFileSync(new URL('./Launcher.cs', import.meta.url), join(root, 'Launcher.cs'));
    writeFileSync(
      join(root, 'stub.cjs'),
      [
        "const {spawn}=require('node:child_process');",
        "console.log('STAGE window');",
        "const service=spawn(process.execPath,['-e','setTimeout(()=>{},8000)'],{stdio:'inherit',detached:true,windowsHide:true,cwd:require('node:os').tmpdir()});",
        "service.unref();console.error('started '+service.pid);process.exitCode=62;",
      ].join('\n'),
    );
    writeFileSync(
      join(root, 'Probe.cs'),
      [
        'using System;using System.Diagnostics;using System.IO;',
        'class Probe { public static int Main(string[] a){',
        'using(var p=new Process()){var log=new StringWriter();string stage="";',
        'p.StartInfo=new ProcessStartInfo(a[0],"stub.cjs"){UseShellExecute=false,CreateNoWindow=true,RedirectStandardOutput=true,RedirectStandardError=true};',
        'var code=Launcher.RunLogged(p,log,line=>stage=line);',
        'File.WriteAllText("result.txt",stage+Environment.NewLine+log.ToString());return code;}}}',
      ].join('\n'),
    );
    const opt = { cwd: root, encoding: 'utf8', windowsHide: true };
    const csc = join(
      process.env.SystemRoot,
      'Microsoft.NET',
      'Framework64',
      'v4.0.30319',
      'csc.exe',
    );
    const compile = spawnSync(
      csc,
      [
        '/nologo',
        '/codepage:65001',
        '/target:exe',
        '/main:Probe',
        '/out:Probe.exe',
        'Launcher.cs',
        'Probe.cs',
      ],
      { ...opt, timeout: 20000 },
    );
    assert.equal(compile.status, 0, compile.stdout + compile.stderr);
    const run = spawnSync(join(root, 'Probe.exe'), [process.execPath], {
      ...opt,
      stdio: 'ignore',
      timeout: 6000,
    });
    assert.ifError(run.error);
    assert.equal(run.status, 62);
    const observed = readFileSync(join(root, 'result.txt'), 'utf8');
    assert.match(observed, /STAGE window/);
    assert.match(observed, /started \d+/);
  },
);
