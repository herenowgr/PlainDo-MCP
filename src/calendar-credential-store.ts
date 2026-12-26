import { spawn } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';

import { macKeychainScript, windowsCredentialScript } from './calendar-credential-scripts.js';

export type CredentialReference = { id: string; credentialRef: string };
export type CalendarCredentialStore = {
  read(reference: CredentialReference): Promise<string | undefined>;
  write(reference: CredentialReference, password: string): Promise<void>;
  remove(reference: CredentialReference): Promise<void>;
};

const unavailable = () => new Error('The system password store is unavailable.');

function runHelper(command: string, args: string[], input = '', env?: NodeJS.ProcessEnv) {
  return new Promise<{ code: number | null; output: string; reportedError: boolean }>((resolve, reject) => {
    const child = spawn(command, args, {
      windowsHide: true, signal: AbortSignal.timeout(30_000), stdio: ['pipe', 'pipe', 'pipe'], env,
    });
    const output: Buffer[] = [];
    let size = 0;
    let reportedError = false;
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 32_768) {
        child.kill();
        reject(unavailable());
      } else output.push(chunk);
    });
    child.stderr.on('data', () => { reportedError = true; });
    child.on('error', () => reject(unavailable()));
    child.on('close', (code) => resolve({ code, output: Buffer.concat(output).toString('utf8').trim(), reportedError }));
    child.stdin.on('error', () => { /* The process exit reports failed requests. */ });
    child.stdin.end(input);
  });
}

function key({ id, credentialRef }: CredentialReference) {
  return id + '/' + credentialRef;
}

async function linuxSessionEnvironment() {
  if (process.env.DBUS_SESSION_BUS_ADDRESS) return;
  const uid = process.getuid?.();
  if (uid === undefined) return;
  // Some MCP hosts forward only a minimal environment to their STDIO servers.
  const bus = `/run/user/${uid}/bus`;
  const endpoint = await lstat(bus).catch(() => undefined);
  if (endpoint?.isSocket() && endpoint.uid === uid) {
    return { ...process.env, DBUS_SESSION_BUS_ADDRESS: 'unix:path=' + bus };
  }
}

async function systemPassword(service: string, operation: 'read' | 'write' | 'remove', reference: CredentialReference, password?: string) {
  const account = key(reference);
  const value = password === undefined ? undefined : Buffer.from(password, 'utf8').toString('base64');
  let result: Awaited<ReturnType<typeof runHelper>>;
  if (process.platform === 'win32') {
    if (password !== undefined && Buffer.byteLength(password, 'utf8') > 2560) {
      throw new Error('This password is too long for Windows Credential Manager.');
    }
    const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const script = Buffer.from(windowsCredentialScript, 'utf16le').toString('base64');
    result = await runHelper(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', script],
      JSON.stringify({ operation, target: service + '/' + account, value }));
  } else if (process.platform === 'darwin') {
    result = await runHelper('/usr/bin/osascript', ['-l', 'JavaScript', '-e', macKeychainScript],
      JSON.stringify({ operation, service, account, value }));
  } else if (process.platform === 'linux') {
    const attributes = ['application', service, 'account', account];
    const args = operation === 'write' ? ['store', '--label=' + service, ...attributes]
      : [operation === 'read' ? 'lookup' : 'clear', ...attributes];
    result = await runHelper('secret-tool', args, value, await linuxSessionEnvironment());
    if (result.code === 1 && !result.reportedError && operation !== 'write') return;
  } else throw unavailable();

  if (result.code !== 0) throw unavailable();
  if (operation !== 'read' || !result.output) return;
  const bytes = Buffer.from(result.output, 'base64');
  if (bytes.toString('base64') !== result.output) throw unavailable();
  return bytes.toString('utf8');
}

function systemCredentialStore(service: string): CalendarCredentialStore {
  return {
    read: (reference) => systemPassword(service, 'read', reference),
    async write(reference, password) { await systemPassword(service, 'write', reference, password); },
    async remove(reference) { await systemPassword(service, 'remove', reference); },
  };
}

export const systemCalendarCredentials = systemCredentialStore('PlainDo-MCP CalDAV');
export const systemWebDavCredentials = systemCredentialStore('PlainDo-MCP WebDAV');
