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
    $acl = Get-Acl -LiteralPath $env:DSH_TEST_PATH
    $allow = @($acl.GetAccessRules($true, $true, $sid) | Where-Object {
      $_.AccessControlType -eq 'Allow' -and -not ($_.PropagationFlags -band [System.Security.AccessControl.PropagationFlags]::InheritOnly)
    } | ForEach-Object { $_.IdentityReference.Value })
    @{
      user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
      owner = $acl.GetOwner($sid).Value
      allow = $allow
    } | ConvertTo-Json -Compress
  `;
  const access = JSON.parse(execFileSync(
    join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { encoding: 'utf8', env: { ...process.env, DSH_TEST_PATH: path }, timeout: 15000 },
  ));
  const trusted = new Set([access.user, 'S-1-5-18', 'S-1-5-32-544']);
  assert.ok(trusted.has(access.owner), 'unexpected owner of private state');
  assert.ok(access.allow.length > 0, 'missing private DACL');
  for (const sid of access.allow) assert.ok(trusted.has(sid), 'unexpected allow entry on private state: ' + sid);
}
