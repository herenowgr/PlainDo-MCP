import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { debuglog } from 'node:util';

// Paths travel as JSON data on stdin. The helper runs built-in Windows ACL APIs
// without a shell, user profile, or evaluation of caller-supplied commands.
const script = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$sidType = [Security.Principal.SecurityIdentifier]
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User
$trusted = @($user.Value, 'S-1-5-18', 'S-1-5-32-544')
$fields = [Security.AccessControl.AccessControlSections]::Access -bor [Security.AccessControl.AccessControlSections]::Owner
$null = [Reflection.Assembly]::LoadWithPartialName('System.Web.Extensions')
$json = [System.Web.Script.Serialization.JavaScriptSerializer]::new()
function ForeignAllows($acl, [long]$mask) {
  $raw = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
  if ($null -eq $raw.DiscretionaryAcl) { return $true }
  foreach ($ace in $acl.GetAccessRules($true, $true, $sidType)) {
    if ($ace.AccessControlType -eq 'Allow' -and -not ($ace.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -and
        $trusted -notcontains $ace.IdentityReference.Value -and ([long]$ace.FileSystemRights -band $mask)) { return $true }
  }
  return $false
}
function TrustOwner($acl) {
  $owner = $acl.GetOwner($sidType).Value
  if ($trusted -notcontains $owner -and $owner -ne 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464') {
    throw 'Untrusted Windows object owner.'
  }
}
function ReadAccess([string]$path) {
  if ([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::Directory) { return [IO.Directory]::GetAccessControl($path) }
  return [IO.File]::GetAccessControl($path)
}
function WriteAccess([string]$path, $acl) {
  if ([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::Directory) { [IO.Directory]::SetAccessControl($path, $acl) }
  else { [IO.File]::SetAccessControl($path, $acl) }
}
function CompareAccess($descriptor) {
  # Windows can recalculate these two bookkeeping bits when it rebuilds an inherited DACL.
  # Keep the owner, inheritance protection, and the complete ordered ACE list in the comparison.
  $automatic = [Security.AccessControl.ControlFlags]::DiscretionaryAclAutoInherited -bor
    [Security.AccessControl.ControlFlags]::DiscretionaryAclAutoInheritRequired
  $descriptor.SetFlags(($descriptor.ControlFlags -band (-bnot $automatic)))
  return $descriptor.GetSddlForm($fields)
}
function TraceDirectory([string]$step) {
  if ($env:NODE_DEBUG -eq 'gtdtxt-acl') { [Console]::WriteLine(('{"step":"' + $step + '"}')) }
}
[Console]::WriteLine('{"ready":true}')
while ($line = [Console]::ReadLine()) {
  try {
    $r = $json.DeserializeObject($line)
    $value = $null
    if ($r.action -ne 'directory') { $acl = ReadAccess $r.path }
    switch ($r.action) {
      'private' {
        TrustOwner $acl
        if (ForeignAllows $acl 4294967295) { throw 'Windows access includes another principal.' }
      }
      'privateContainer' {
        TrustOwner $acl
        $readOnly = [long][Security.AccessControl.FileSystemRights]::ReadAndExecute -bor [long][Security.AccessControl.FileSystemRights]::Synchronize
        if (ForeignAllows $acl (4294967295 -band (-bnot $readOnly))) { throw 'Another principal can modify this state directory.' }
      }
      'protect' {
        TrustOwner $acl
        $acl.SetAccessRuleProtection($true, $false)
        foreach ($ace in $acl.GetAccessRules($true, $false, $sidType)) { $acl.RemoveAccessRuleSpecific($ace) }
        $inherit = [Security.AccessControl.InheritanceFlags]::None
        if ($r.directory) { $inherit = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit' }
        foreach ($id in $trusted) {
          $ace = [Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($id),
            [Security.AccessControl.FileSystemRights]::FullControl, $inherit, [Security.AccessControl.PropagationFlags]::None,
            [Security.AccessControl.AccessControlType]::Allow)
          $acl.AddAccessRule($ace)
        }
        WriteAccess $r.path $acl
      }
      'directory' {
        TraceDirectory 'checking NTFS volume'
        $item = [IO.DirectoryInfo]::new($r.path)
        $drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($item.FullName))
        if ($drive.DriveType -ne 'Fixed' -or $drive.DriveFormat -ne 'NTFS') { throw 'Writes require a local NTFS volume.' }
        $leaf = $true
        while ($item) {
          if (-not $item.Exists -or -not ($item.Attributes -band [IO.FileAttributes]::Directory) -or
              ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'Write directory contains a reparse point.'
          }
          $rules = ReadAccess $item.FullName
          TrustOwner $rules
          # A foreign principal may traverse ancestors but cannot replace them or delete their children.
          $mask = if ($leaf) { 1343029590 } else { 1343029312 }
          if (ForeignAllows $rules $mask) { throw 'Write directory or ancestor is externally writable.' }
          $leaf = $false
          $item = $item.Parent
        }
        TraceDirectory 'directory access verified'
      }
      'read' {
        TrustOwner $acl
        if (ForeignAllows $acl 1343029590) { throw 'Another principal can modify this file.' }
        $value = $acl.GetSecurityDescriptorSddlForm($fields)
      }
      'apply' {
        $original = [Security.AccessControl.RawSecurityDescriptor]::new([string]$r.descriptor)
        $replacement = [Security.AccessControl.RawSecurityDescriptor]::new([string]$r.descriptor)
        $protected = $original.ControlFlags -band [Security.AccessControl.ControlFlags]::DiscretionaryAclProtected
        if (-not $protected) {
          # Staging and target have the same parent. Let Windows supply inherited
          # entries from that parent instead of submitting inherited copies as input.
          for ($index = $replacement.DiscretionaryAcl.Count - 1; $index -ge 0; $index--) {
            if ($replacement.DiscretionaryAcl[$index].IsInherited) { $replacement.DiscretionaryAcl.RemoveAce($index) }
          }
        }
        $acl.SetSecurityDescriptorSddlForm($replacement.GetSddlForm($fields), $fields)
        WriteAccess $r.path $acl
        $result = ReadAccess $r.path
        $actual = [Security.AccessControl.RawSecurityDescriptor]::new($result.GetSecurityDescriptorSddlForm($fields))
        if ((CompareAccess $actual) -cne (CompareAccess $original)) { throw 'Original Windows access could not be preserved.' }
      }
      default { throw 'Unknown ACL operation.' }
    }
    [Console]::WriteLine($json.Serialize(@{id=$r.id; ok=$true; value=$value}))
  } catch {
    [Console]::WriteLine($json.Serialize(@{id=$r.id; ok=$false; value=$_.Exception.Message}))
  }
}
`;

type AclRequest = { action: 'private' | 'privateContainer' | 'protect' | 'directory' | 'read' | 'apply'; path: string; directory?: boolean; descriptor?: string };
type Reply = { id: number; ok: boolean; value: string | null } | { ready: true } | { step: string };
type Pending = { action: AclRequest['action']; line: string; resolve: (value: string | undefined) => void; reject: (error: Error) => void; timeout: ReturnType<typeof setTimeout> };
let helper: ChildProcessWithoutNullStreams | undefined;
let helperReady = false;
let sequence = 0;
let idle: ReturnType<typeof setTimeout> | undefined;
const pending = new Map<number, Pending>();
const debug = debuglog('gtdtxt-acl');
process.once('exit', () => helper?.kill());

export class WindowsAccessError extends Error {
  constructor(reason: string) {
    // Never expose arbitrary PowerShell exception text (it may contain local paths).
    super(/^(?:Untrusted Windows object owner|Windows access includes another principal|Another principal can modify this (?:state directory|file)|Writes require a local NTFS volume|Write directory contains a reparse point|Write directory or ancestor is externally writable|Original Windows access could not be preserved|Windows access verification stopped|Windows access verification timed out)\.$/u.test(reason)
      ? reason : 'Windows ACL API error.');
  }
}

function openHelper() {
  const executable = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // The helper uses only Windows' built-in cmdlets. Avoid probing user and
  // machine module paths when PowerShell starts under a desktop client or CI.
  const env = { ...process.env, PSModulePath: join(dirname(executable), 'Modules') };
  const child = spawn(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { windowsHide: true, env });
  debug('Started PowerShell ACL helper');
  helper = child;
  helperReady = false;
  const reader = createInterface({ input: child.stdout });
  child.stderr.resume();
  function fail() {
    if (helper !== child) return;
    helper = undefined;
    helperReady = false;
    clearTimeout(idle);
    for (const request of pending.values()) {
      clearTimeout(request.timeout);
      request.reject(new WindowsAccessError('Windows access verification stopped.'));
    }
    pending.clear();
  }
  child.once('error', fail);
  child.stdin.once('error', fail);
  child.once('exit', fail);
  reader.on('line', (line) => {
    let response: Reply;
    try { response = JSON.parse(line.replace(/^\uFEFF/u, '')) as Reply; } catch { return; }
    if ('ready' in response) {
      if (helper !== child) return;
      helperReady = true;
      debug('PowerShell ACL helper is ready');
      for (const request of pending.values()) child.stdin.write(request.line);
      return;
    }
    if ('step' in response) {
      debug('%s', response.step);
      return;
    }
    const request = pending.get(response.id);
    if (!request) return;
    pending.delete(response.id);
    clearTimeout(request.timeout);
    if (response.ok) request.resolve(response.value ?? undefined);
    else {
      const error = new WindowsAccessError(response.value || 'Windows access verification failed.');
      debug('PowerShell ACL helper rejected %s (%s)', request.action, error.message);
      request.reject(error);
    }
    if (!pending.size) idle = setTimeout(() => {
      if (helper === child) helper = undefined;
      child.stdin.end();
    }, 1000).unref();
  });
  child.unref();
  return child;
}

async function windowsAcl(request: AclRequest): Promise<string | undefined> {
  if (process.platform !== 'win32') return;
  clearTimeout(idle);
  const child = helper ?? openHelper();
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      debug('PowerShell ACL helper timed out handling %s', request.action);
      pending.delete(id);
      child.kill();
      reject(new WindowsAccessError('Windows access verification timed out.'));
    }, 30_000);
    const line = `${JSON.stringify({ ...request, id })}\n`;
    pending.set(id, { action: request.action, line, resolve, reject, timeout });
    if (helperReady) child.stdin.write(line);
  });
}

export async function assertPrivateWindowsObject(path: string) { await windowsAcl({ action: 'private', path }); }
export async function assertPrivateWindowsContainer(path: string) { await windowsAcl({ action: 'privateContainer', path }); }
export async function protectWindowsObject(path: string, directory = false) { await windowsAcl({ action: 'protect', path, directory }); }
export async function assertTrustedWindowsDirectory(path: string) { await windowsAcl({ action: 'directory', path }); }
export function readWindowsAccess(path: string) { return windowsAcl({ action: 'read', path }); }
export async function applyWindowsAccess(path: string, descriptor: string | undefined) {
  if (descriptor) await windowsAcl({ action: 'apply', path, descriptor });
}
