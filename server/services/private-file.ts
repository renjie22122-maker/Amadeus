import { execFileSync } from 'node:child_process';
import { writeFileSync, chmodSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
// On Windows, applying inheritable permissions to an existing data directory
// propagates to its descendants even if the parent rules have not changed.
// Inspect only the directory, never cache the result or infer ACLs from names.
export function privateDirectoryMatches(path: string) {
  if (process.platform !== 'win32') return false;
  const probe = `$ErrorActionPreference='Stop'
  $path=[Environment]::GetEnvironmentVariable('AMADEUS_ACL_CHECK')
  $acl=[IO.Directory]::GetAccessControl($path)
  if (!$acl.AreAccessRulesProtected) { exit 1 }
  $ids=@([Security.Principal.WindowsIdentity]::GetCurrent().User.Value,'S-1-5-18','S-1-5-32-544')
  $rules=$acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
  if ($rules.Count -ne 3) { exit 1 }
  foreach($r in $rules) {
    $id=$r.IdentityReference.Value
    if ($r.IsInherited -or $r.AccessControlType -ne 'Allow' -or
        $r.FileSystemRights -ne 'FullControl' -or $r.PropagationFlags -ne 'None' -or
        [int]$r.InheritanceFlags -ne 3 -or $id -notin $ids) { exit 1 }
    $ids=@($ids | Where-Object { $_ -ne $id })
  }
  if ($ids.Count -ne 0) { exit 1 }
  [Console]::Out.Write('match')`;
  try {
    return (
      execFileSync(
        join(
          process.env.SystemRoot || 'C:/Windows',
          'System32/WindowsPowerShell/v1.0/powershell.exe',
        ),
        ['-NoProfile', '-NonInteractive', '-Command', probe],
        {
          env: { ...process.env, AMADEUS_ACL_CHECK: path },
          encoding: 'utf8',
          windowsHide: true,
          timeout: 3500,
          stdio: ['ignore', 'pipe', 'ignore'],
        },
      ) === 'match'
    );
  } catch {
    // Unknown or changed state takes the original permission-setting path.
    return false;
  }
}

let sid: string | undefined;
export function secureDirectory(path: string) {
  mkdirSync(path, { recursive: true });
  // Small private subdirectories still use the inexpensive direct setup.
  if (existsSync(join(path, 'agent.sqlite')) && privateDirectoryMatches(path)) return;
  protect(path, true);
}
function protect(path: string, directory = false) {
  if (process.platform === 'win32') {
    sid ||= execFileSync('whoami.exe', ['/user', '/fo', 'csv', '/nh'], {
      encoding: 'utf8',
      windowsHide: true,
    }).match(/S-1-5-[0-9-]+/)?.[0];
    if (!sid) throw Error('Cannot identify current Windows user; secret file was not written.');
    const rights = directory ? '(OI)(CI)(F)' : '(F)';
    execFileSync(
      'icacls.exe',
      [
        path,
        '/inheritance:r',
        '/grant:r',
        '*' + sid + ':' + rights,
        '*S-1-5-18:' + rights,
        '*S-1-5-32-544:' + rights,
      ],
      { stdio: 'pipe', windowsHide: true },
    );
  } else chmodSync(path, directory ? 0o700 : 0o600);
}
export function writePrivate(path: string, text: string) {
  secureDirectory(dirname(path));
  writeFileSync(path, '', { mode: 0o600 });
  protect(path);
  writeFileSync(path, text, { mode: 0o600 });
}
