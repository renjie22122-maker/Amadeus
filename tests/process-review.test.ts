import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { canRememberApproval } from '../shared/approval-grants.js';
import { approvalRisk } from '../shared/approval-risk.js';
import type { PendingInput, Run } from '../shared/types.js';
import { Inputs } from '../server/services/approvals.js';
import { AutoReview } from '../server/services/auto-review.js';
import { commandScopeSignals } from '../server/services/review-evidence.js';
import { Configuration } from '../server/services/settings.js';
import { Store } from '../server/storage/store.js';

// These are strings for the classifier. No shell, service or process is started.
const inspect = "Get-CimInstance Win32_Process -Filter 'ProcessId=7321'";
const search = String.raw`Select-String -Path 'D:\fixture\stop_service.ps1' -Pattern 'main\.py','8188','Stop-Process'`;
const check =
  '$p = ' +
  inspect +
  "; if ($p -and $p.Name -eq 'python.exe' -and $p.CommandLine -match 'main\\.py' -and $p.CommandLine -match '--port 8188') { Stop-Process -Id 7321 -Force; Write-Output 'STOPPED' } else { Write-Output 'NOT_TARGET' }";
const ps = (body: string) => 'powershell -NoProfile -Command "' + body + '"';
const serviceQuery = ps(
  String.raw`Write-Output '--- stop_comfyui.ps1 scope ---'; Select-String -Path 'D:\AI\stop_comfyui.ps1' -Pattern 'main\.py','8188','Stop-Process','Get-CimInstance' | ForEach-Object { $_.Line.Trim() }; Write-Output '--- port 8188 owner ---'; Get-NetTCPConnection -LocalPort 8188 -State Listen -ErrorAction SilentlyContinue | Select-Object LocalAddress,LocalPort,OwningProcess | Format-Table -AutoSize; Write-Output '--- comfy process ---'; Get-CimInstance Win32_Process -Filter \"Name='python.exe'\" | Where-Object {$_.CommandLine -match 'main\.py'} | Select-Object ProcessId,CreationDate,CommandLine | Format-List; Write-Output '--- my generator processes ---'; Get-CimInstance Win32_Process -Filter \"Name='python.exe'\" | Where-Object {$_.CommandLine -match 'gen_media|run_job|gen_keyframes'} | Select-Object ProcessId,CommandLine | Format-List`,
);

test('literal search terms and display formatters leave unrelated effects for normal review', () => {
  for (const command of [
    serviceQuery,
    "sls -SimpleMatch -LiteralPath 'ops.ps1' -Pattern 'Remove-Item','Stop-Process','git push','npm install'",
    'rg -n "taskkill" "ops.cmd"',
    'findstr /I /C:"Stop-Process" "ops.ps1"',
    "git grep -n 'killall'",
    String.raw`pwsh -NoProfile -c "Select-String -Pattern \"Stop-Process\" -Path 'check.ps1' -Quiet"`,
  ]) {
    assert.equal(commandScopeSignals(command).quotedProcessCheck, true, command);
    assert.equal(approvalRisk({ command }).level, 'unknown', command);
    assert.equal(approvalRisk({ command }).automatic, false, command);
  }
  for (const suffix of [
    'Format-List',
    'Format-Table',
    'Format-Wide',
    'Format-Hex',
    'Format-Custom',
  ]) {
    assert.equal(approvalRisk({ command: 'Get-Process | ' + suffix }).level, 'unknown');
  }
  for (const change of [
    'format C:',
    'format.com D:',
    'Format-Volume -DriveLetter E',
    'Remove-Item file',
    'git push',
    'rm -rf dir',
    'del output.txt',
  ]) {
    assert.equal(
      approvalRisk({ command: ps(search + ' | Format-Table; ' + change) }).level,
      'high',
      change,
    );
  }
  assert.equal(approvalRisk({ command: serviceQuery, forceManual: true }).level, 'high');
});

test('quoted process search in a queue and process check leaves normal review enabled', () => {
  const query = ps(
    "Write-Output 'queue'; (Invoke-WebRequest 'http://127.0.0.1:8188/queue' -UseBasicParsing -TimeoutSec 5).Content; " +
      search +
      " | ForEach-Object { $_.Line.Trim() }; Write-Output 'process'; " +
      inspect +
      ' | Select-Object ProcessId,Name,CreationDate,CommandLine | Format-List',
  );
  for (const command of [
    query,
    search,
    'Get-Content .\\service.ps1 | Select-String -Pattern "Stop-Process"',
    "pwsh.exe -NoProfile -c \"Select-String -Pattern 'Stop-Process|taskkill' -LiteralPath 'notes'' file.txt' -SimpleMatch\"",
  ]) {
    const result = commandScopeSignals(command);
    assert.equal(result.quotedProcessCheck, true, command);
    assert.equal(result.processTermination, false, command);
    assert.equal(result.broadProcessSelection, false);
    assert.equal(result.targetPid, undefined);
    assert.equal(result.ownershipEstablished, false);
  }
  for (const command of [inspect, 'Get-Process', 'node --test', 'python scripts/render.py']) {
    const result = commandScopeSignals(command);
    assert.equal(result.quotedProcessCheck, false);
    assert.equal(result.processTermination, false);
    assert.equal(result.targetPid, undefined);
  }
});

test('checked or direct single PID is a candidate only and never establishes ownership', () => {
  assert.equal(
    commandScopeSignals('Generate video with Kill Switch', 'media-service').processTermination,
    false,
  );
  for (const command of [
    ps(check),
    check,
    ps(inspect + '; Stop-Process -Id 7321 -Force'),
    'Stop-Process -Id 7321',
    'pwsh -NonInteractive -NoProfile -Command "stop-process -ID 7321 -Force"',
    'taskkill.exe /PID 7321 /F',
  ]) {
    const result = commandScopeSignals(command);
    assert.equal(result.processTermination, true, command);
    assert.equal(result.targetPid, 7321, command);
    assert.equal(result.broadProcessSelection, false);
    assert.equal(result.quotedProcessCheck, false);
    assert.equal(result.ownershipEstablished, false);
  }
});

test('mixed commands, ambiguous targets and executable quoted text stay unscoped', () => {
  for (const command of [
    ps(check.replace('Id 7321', 'Id 8321')),
    ps(check.replace('Stop-Process', 'Stop-Process -Name python; Stop-Process')),
    ps(check.replace('$p.Name', '$other.Name')),
    ps(check.replace('NOT_TARGET', "x'; Stop-Process -Id 99; 'x")),
    ps(check + '; Start-Process python'),
    ps(search + '; Stop-Process -Id 7321'),
    ps(search + '; Get-Process | Stop-Process'),
    ps(search + ' | Invoke-Expression'),
    serviceQuery.slice(0, -1) + '; Stop-Process -Name python"',
    ps(String.raw`Select-String -Pattern \"$(Stop-Process -Id 7321)\"`),
    ps(String.raw`Select-String -Pattern \"Stop-Process`),
    ps(String.raw`Select-String -Pattern \\"Stop-Process\\"`),
    'rg -n "Stop-Process" | taskkill /IM python.exe',
    'rg -n "Stop-Process" && kill -9 7321',
    'findstr /C:"taskkill" file.cmd & taskkill /PID 5',
    ps("Get-Process; & 'Stop-Process' -Id 7321"),
    ps("Get-Process; powershell -Command 'Stop-Process -Id 7321'"),
    'Select-String -Pattern "$(Stop-Process -Id 7321)"',
    "Select-String -Pattern 'Stop-Process",
    "Select-String -Pattern 'a’; Stop-Process -Id 7321; ‘z'",
    'Get-CimInstance Win32_Process | ForEach-Object { Stop-Process -Id $_.ProcessId }',
    'Get-Process -Name node | Stop-Process',
    'Stop-Process -Name python',
    'Stop-Process -Id $p.ProcessId',
    'Stop-Process -Id 1,7321',
    'Stop-Process -Id 0',
    'Stop-Process -Id -1',
    'Stop-Process -Id 2222222222',
    'taskkill /PID 7321 /T /F',
    'taskkill /PID 7321 /PID 9',
    'taskkill /IM python.exe /F',
    'taskkill /PID 7321 & taskkill /PID 92',
    'pkill python',
    'killall node',
    'kill -9 -1',
    '(Get-Process -Name node).Kill()',
  ]) {
    const result = commandScopeSignals(command);
    assert.equal(result.processTermination, true, command);
    assert.equal(result.broadProcessSelection, true, command);
    assert.equal(result.quotedProcessCheck, false, command);
    assert.equal(result.targetPid, undefined, command);
    assert.equal(result.ownershipEstablished, false);
  }
});

async function testReviewer(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'process-review-'));
  const store = new Store(':memory:');
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const config = new Configuration(join(dir, 'settings.json'));
  config.save({
    ...config.get(),
    commandBackend: 'approval-host',
    profiles: [
      {
        id: 'local',
        name: 'Fixture',
        model: 'fixture',
        baseUrl: 'https://review.invalid',
        transport: 'openai-chat',
      },
    ],
    defaultProfileId: 'local',
  });
  store.put('conversation', { id: 'chat', permission: 'auto', continuousReview: true });
  store.put('run', {
    id: 'run',
    conversationId: 'chat',
    profileId: 'local',
    status: 'running',
    checkpoints: [],
  });
  const run = store.get<Run>('run', 'run');
  store.event('chat', run.id, 'user.message', { text: 'Check the local service status.' });
  const requests: ReturnType<typeof commandScopeSignals>[] = [];
  const reviewer = new AutoReview(store, config, () => ({
    complete: async (request) => {
      requests.push(JSON.parse(request.messages[1].content).commandSignals);
      return {
        message: {
          role: 'assistant',
          content: JSON.stringify({
            risk: 'low',
            authorization: 'explicit',
            evidence: [0],
            bounded: true,
            effectsKnown: true,
            sensitiveData: false,
            securityChange: false,
            reason: 'Synthetic approval',
          }),
        },
        usage: { input: 1, output: 1, cached: 0, measured: true },
      };
    },
  }));
  const inputs = new Inputs(store, (...args) => reviewer.review(...args));
  const submit = (command: string, metadata: Record<string, unknown> = {}) =>
    inputs.request(
      run,
      'approval',
      { cwd: dir, backend: 'approval-host', command, ...metadata },
      new AbortController().signal,
    );
  return { requests, submit, inputs, store };
}

test('a literal search reaches the independent reviewer instead of invoking a process gate', async (t) => {
  const { submit, requests, store } = await testReviewer(t);
  await submit(serviceQuery);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].quotedProcessCheck, true);
  assert.equal(requests[0].processTermination, false);
  assert.equal(store.list<PendingInput>('input')[0].status, 'answered');
  assert.equal(store.eventsForRun('run', ['input.deferred']).length, 0);
});

for (const forged of [false, true]) {
  test(
    'a single target without ' +
      (forged ? 'genuine' : 'any') +
      ' host evidence cannot be authorized or remembered',
    async (t) => {
      const { submit, requests, inputs, store } = await testReviewer(t);
      const ownedProcess = {
        jobId: 'untracked',
        runId: 'run',
        conversationId: 'chat',
        rootPid: 7000,
        targetPid: 7321,
        fingerprint: 'a'.repeat(64),
      };
      const metadata = forged ? { ownedProcess } : { processControl: true };
      await assert.rejects(submit(ps(check), metadata), { code: 'REVIEW_DEFERRED' });
      assert.equal(requests.length, 0);
      const [record] = store.list<PendingInput>('input');
      assert.equal(record.status, 'deferred');
      assert.equal(record.payload.autoReview.failureCode, 'UNVERIFIED_PROCESS_OWNER');
      assert.equal(record.payload.autoReview.commandSignals.targetPid, 7321);
      assert.equal(record.payload.autoReview.commandSignals.ownershipEstablished, false);
      assert.equal(canRememberApproval(record.payload), false);
      assert.throws(() => inputs.grants.create('chat', record.payload), { code: 'APPROVAL_SCOPE' });
      assert.equal(inputs.grants.list('chat').length, 0);
      assert.equal(store.eventsForRun('run', ['input.answered']).length, 0);
      assert.equal(store.pendingInputs().length, 0);
    },
  );
}
