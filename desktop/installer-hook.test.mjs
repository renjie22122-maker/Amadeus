import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import test from 'node:test';

const source = readFileSync(new URL('./installer.nsh', import.meta.url), 'utf8');
const builder = createRequire(createRequire(import.meta.url).resolve('electron-builder'));
const templates = join(
  dirname(builder.resolve('app-builder-lib/package.json')),
  'templates',
  'nsis',
);
const template = (name) => readFileSync(join(templates, name), 'utf8');
function macro(text, name) {
  const match = text.match(
    new RegExp('^!macro ' + name + '\\s*\\r?\\n([\\s\\S]*?)^!macroend', 'im'),
  );
  assert.ok(match, 'Expected NSIS macro ' + name);
  return match[1];
}

test('the installed builder runs the backup hook before any previous version is removed', () => {
  // Check the actual builder dependency so a template upgrade cannot silently
  // move this hook after deletion or skip it during silent upgrades.
  const section = template('installSection.nsh');
  const beforeRemoval = section.split('!insertmacro uninstallOldVersion SHELL_CONTEXT')[0];
  assert.ok(beforeRemoval.length < section.length);
  assert.match(
    beforeRemoval,
    /\${ifNot} \${UAC_IsInnerInstance}\s+!insertmacro CHECK_APP_RUNNING/i,
  );
  const check = macro(template('include/allowOnlyOneInstallerInstance.nsh'), 'CHECK_APP_RUNNING');
  assert.match(check, /!ifmacrodef customCheckAppRunning\s+!insertmacro customCheckAppRunning/);
  const init = macro(source, 'customInit');
  for (const option of ['UAC_IsInnerInstance', 'isDeleteAppData', '$installMode == "all"']) {
    assert.ok(init.includes(option));
  }
  assert.match(init, /SetErrorLevel 12\s+Quit/);
  const hook = macro(source, 'customCheckAppRunning');
  assert.match(hook, /nsProcess::FindProcess[\s\S]+SetErrorLevel 11\s+Quit/);
  assert.match(
    hook,
    /!ifndef BUILD_UNINSTALLER\s+!insertmacro amadeusBackupBeforeInstall\s+!endif/,
  );
  assert.doesNotMatch(source, /KillProcess|taskkill|Stop-Process|CloseProcess/i);
  assert.equal(source.match(/!insertmacro amadeusBackupBeforeInstall/g)?.length, 1);
});

test('setup runs the incoming backup tool with both installation roots and the incoming version', () => {
  const step = macro(source, 'amadeusBackupBeforeInstall');
  assert.match(step, /ReadRegStr \$R2 SHELL_CONTEXT "\${INSTALL_REGISTRY_KEY}" InstallLocation/);
  assert.match(step, /UninstallString[\s\S]+Call GetFileParent[\s\S]+StrCpy \$R2 "\$INSTDIR"/);
  assert.ok(step.includes('"${BUILD_RESOURCES_DIR}\\node.exe"'));
  assert.ok(step.includes('"${PROJECT_DIR}\\desktop\\upgrade-backup.mjs"'));
  assert.ok(
    step.includes(
      '"$PLUGINSDIR\\backup-node.exe" "$PLUGINSDIR\\upgrade-backup.mjs" "$R2\\." "$INSTDIR\\." "${VERSION}"',
    ),
  );
  assert.doesNotMatch(step, /nsExec::[^\r\n]*\$INSTDIR\\resources|--delete-app-data/);
  assert.match(step, /IfErrors amadeusBackupError/);
  assert.match(step, /nsExec::ExecToStack "\$R3"\s+Pop \$R0\s+Pop \$R1/);
  assert.match(step, /StrCmp \$R0 "0" amadeusBackupReady/);
  assert.match(step, /StrCmp \$R0 "13" amadeusBackupSpaceError\s+amadeusBackupError:/);
  for (const code of [11, 12, 13, 14]) {
    assert.match(step, new RegExp('SetErrorLevel ' + code + '\\s+Quit'));
  }
  for (const line of step.split('\n').filter((line) => line.trim().startsWith('MessageBox'))) {
    assert.match(line, /\/SD IDOK/, 'Failure messages must not block silent installs');
    assert.match(line, /\p{Script=Han}/u, 'Installer errors must be readable in Chinese');
  }
});
