import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';

// Node's Windows stat mode only distinguishes read-only and writable. Inspect
// effective allow entries instead of treating Windows 0666 as a POSIX grant.
export async function assertPrivate(path, mode) {
  const info = await lstat(path);
  assert.equal(info.isSymbolicLink(), false);
  assert.ok(mode === 0o700 ? info.isDirectory() : info.isFile());
  if (process.platform !== 'win32') {
    assert.equal(info.mode & 0o777, mode);
    assert.equal(info.uid, process.getuid());
    return;
  }

  // Pass the path as data, never as part of the command. The OS and local
  // administrators are trusted in addition to this user on Windows.
  const script = `
    $ErrorActionPreference = 'Stop'
    $sid = [System.Security.Principal.SecurityIdentifier]
    $path = $env:DSH_TEST_PATH
    if ([System.IO.Directory]::Exists($path)) {
      $acl = [System.IO.Directory]::GetAccessControl($path)
    } else {
      $acl = [System.IO.File]::GetAccessControl($path)
    }
    [Console]::WriteLine([System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value)
    [Console]::WriteLine($acl.GetOwner($sid).Value)
    foreach ($rule in $acl.GetAccessRules($true, $true, $sid)) {
      if ($rule.AccessControlType -eq 'Allow' -and -not ($rule.PropagationFlags -band [System.Security.AccessControl.PropagationFlags]::InheritOnly)) {
        [Console]::WriteLine($rule.IdentityReference.Value)
      }
    }
  `;
  // A pwsh runner may set PSModulePath for a different PowerShell version.
  // Keep the Windows PowerShell process independent of imported cmdlets.
  const [user, owner, ...allow] = execFileSync(
    join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { encoding: 'utf8', env: { ...process.env, DSH_TEST_PATH: path }, timeout: 15000 },
  ).trim().split(/\r?\n/u);
  assert.match(user, /^S-1-\d+(?:-\d+)+$/u, 'missing Windows user SID');
  const trusted = new Set([user, 'S-1-5-18', 'S-1-5-32-544']);
  assert.ok(trusted.has(owner), 'unexpected owner of private state');
  assert.ok(allow.length > 0, 'missing private DACL');
  for (const sid of allow) assert.ok(trusted.has(sid), 'unexpected allow entry on private state: ' + sid);
}
