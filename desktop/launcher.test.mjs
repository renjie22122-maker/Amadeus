import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

test(
  'desktop cold start uses the prepared build without npm, compiler or source stamps',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'Amadeus cold '));
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 8 }));
    const probe = createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const port = probe.address().port;
    await new Promise((resolve) => probe.close(resolve));
    for (const path of [
      'node_modules/electron',
      'node_modules/fastify',
      'build/server',
      'dist',
      'scripts',
      'desktop',
    ]) {
      mkdirSync(join(root, path), { recursive: true });
    }
    for (const path of [
      'node_modules/electron/path.txt',
      'node_modules/fastify/package.json',
      'build/server/main.js',
      'dist/index.html',
    ]) {
      writeFileSync(join(root, path), '{}');
    }
    for (const name of ['Start-Amadeus-Desktop.ps1', 'Start-Amadeus.ps1', 'Launcher.Common.ps1']) {
      const source = readFileSync(new URL('../' + name, import.meta.url), 'utf8');
      writeFileSync(join(root, name), source.replaceAll('127.0.0.1:8810', '127.0.0.1:' + port));
    }
    writeFileSync(
      join(root, 'scripts/supervisor.mjs'),
      `
      import {createServer} from 'node:http';
      const server=createServer((req,res)=>{
        res.setHeader('Content-Type','application/json');
        res.end(JSON.stringify({application:'Amadeus',ready:true}));
        if(req.url==='/done') server.close();
      }).listen(${port},'127.0.0.1');
      setTimeout(()=>server.close(),15000).unref();
    `,
    );
    writeFileSync(
      join(root, 'desktop/launch.mjs'),
      `
      const url=process.env.AMADEUS_BACKEND_URL;
      if(url!=='http://127.0.0.1:${port}'||!process.argv.includes('--detach'))process.exit(1);
      await fetch(url+'/done');
      console.log('prepared launch OK');
    `,
    );
    const env = { ...process.env, AGENTDEMO_DATA_DIR: join(root, '.test') };
    delete env.AMADEUS_BACKEND_URL;
    const result = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        join(root, 'Start-Amadeus-Desktop.ps1'),
      ],
      {
        cwd: root,
        env,
        encoding: 'utf8',
        windowsHide: true,
        timeout: 35000,
      },
    );
    assert.equal(result.status, 0, result.error?.message || result.stderr);
    assert.match(result.stdout, /prepared launch OK/);
  },
);

test(
  'Windows bootstrap opens once, reports errors and retries repair without the user workspace',
  { skip: process.platform !== 'win32', timeout: 90000 },
  (t) => {
    const root = mkdtempSync(join(tmpdir(), 'Amadeus launch test '));
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
    mkdirSync(join(root, 'desktop'));
    for (const file of ['Install-Launcher.ps1', 'Launcher.cs', 'icon.png'])
      copyFileSync(new URL('./' + file, import.meta.url), join(root, 'desktop', file));
    writeFileSync(
      join(root, 'Start-Amadeus-Desktop.ps1'),
      `param([switch]$Repair)
Add-Content -LiteralPath (Join-Path $PSScriptRoot 'actions') -Value ([string]$Repair)
Write-Output 'STAGE check'
if($Repair){exit 0}
Start-Sleep -Milliseconds 1200
throw 'Missing fixture'
`,
    );
    writeFileSync(
      join(root, 'fixture.ps1'),
      `$ErrorActionPreference='Stop'
& (Join-Path $PSScriptRoot 'desktop/Install-Launcher.ps1')
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class LauncherFixture {
    public delegate bool Visitor(IntPtr window,IntPtr user);
    [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent,Visitor visit,IntPtr user);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern IntPtr SendMessage(IntPtr window,int msg,IntPtr size,StringBuilder text);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr window,StringBuilder text,int size);
    [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr window);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr window,int msg,IntPtr w,IntPtr l);
    public static bool ClickRepair(IntPtr parent){
        int count=0;
        IntPtr repair=IntPtr.Zero;
        EnumChildWindows(parent,(h,u)=>{
            var name = new StringBuilder(128);
            GetClassName(h,name,128);
            if(name.ToString().IndexOf("BUTTON",StringComparison.OrdinalIgnoreCase)<0)return true;
            count++;
            SendMessage(h,13,new IntPtr(128),name);
            if(name.ToString().Contains("/") && IsWindowEnabled(h))repair=h;
            return true;
        },IntPtr.Zero);
        return count==3 && repair!=IntPtr.Zero && PostMessage(repair,0xf5,IntPtr.Zero,IntPtr.Zero);
    }
}
'@
$exe=Join-Path $PSScriptRoot '.desktop-runtime/AmadeusLauncher.exe'
$a=Start-Process -FilePath $exe -PassThru -WindowStyle Hidden
try {
  if(!$a.WaitForInputIdle(10000)){throw 'No UI'}
  $b=Start-Process -FilePath $exe -PassThru -WindowStyle Hidden
  if(!$b.WaitForExit(10000)){throw 'Duplicate launcher did not exit'}
  $deadline=[DateTime]::UtcNow.AddSeconds(25)
  do {
    Start-Sleep -Milliseconds 200
    $a.Refresh()
    if($a.HasExited){throw 'Failure UI closed'}
    if(!$a.MainWindowHandle.ToInt64()){continue}
    $clicked=[LauncherFixture]::ClickRepair($a.MainWindowHandle)
    if($clicked){break}
  }while([DateTime]::UtcNow -lt $deadline)
  if(!$clicked){throw 'Repair button unavailable'}
  if(!$a.WaitForExit(20000)){throw 'Repair did not complete'}
  if(((Get-Content -LiteralPath (Join-Path $PSScriptRoot 'actions')) -join ',') -ne 'False,True'){throw 'Unexpected launch sequence'}
}finally{if(!$a.HasExited){$a.Kill(); $a.WaitForExit()}}
`,
    );
    const result = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(root, 'fixture.ps1')],
      {
        cwd: root,
        env: { ...process.env, AGENTDEMO_DATA_DIR: join(root, 'isolated') },
        windowsHide: true,
        encoding: 'utf8',
        timeout: 75000,
      },
    );
    assert.equal(result.status, 0, result.error?.message || result.stderr || result.stdout);
  },
);
