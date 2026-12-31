import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, copyFile, mkdtemp, open, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { build } from 'esbuild';
import { inject } from 'postject';
import { corePackageNames } from './core-release.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const { values } = parseArgs({ options: {
  output: { type: 'string' },
  'linux-runtime': { type: 'string' },
  'macos-runtime': { type: 'string' },
  ldid: { type: 'string' },
} });
const nodeVersion = '26.15.1';
if (process.versions.node !== nodeVersion) {
  throw new Error(`Build the executable with Node.js ${nodeVersion}.`);
}

const linuxRuntime = values['linux-runtime'];
const macosRuntime = values['macos-runtime'];
if (linuxRuntime && macosRuntime) throw new Error('Provide only one target runtime.');
const platform = macosRuntime ? 'darwin' : linuxRuntime ? 'linux' : process.platform;
const runtimeInput = macosRuntime || linuxRuntime;
const runtime = runtimeInput ? resolve(root, runtimeInput) : process.execPath;
const ldid = values.ldid && resolve(root, values.ldid);
if (platform === 'darwin' && process.platform !== 'darwin' && !ldid) {
  throw new Error('Supply the path to ldid when building a macOS candidate on another platform.');
}

let architecture = process.arch;
if (platform === 'linux' || platform === 'darwin') {
  const header = Buffer.alloc(20);
  const handle = await open(runtime);
  try { await handle.read(header, 0, header.length, 0); } finally { await handle.close(); }
  if (platform === 'linux') {
    const elfMachine = header.readUInt16LE(18);
    if (!header.subarray(0, 6).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1])) || ![62, 183].includes(elfMachine)) {
      throw new Error('Use an official x64 or arm64 Linux Node.js executable.');
    }
    architecture = elfMachine === 62 ? 'x64' : 'arm64';
  } else {
    const cpu = header.readUInt32LE(4);
    if (header.readUInt32LE(0) !== 0xfeedfacf || ![0x01000007, 0x0100000c].includes(cpu)) {
      throw new Error('Use an official x64 or arm64 macOS Node.js executable.');
    }
    architecture = cpu === 0x01000007 ? 'x64' : 'arm64';
  }
} else if (!(platform === 'win32' && architecture === 'x64')) {
  throw new Error('Build on Windows x64, Linux x64/arm64, or macOS x64/arm64.');
}

const label = platform === 'darwin' ? 'macos' : platform;
const filename = platform === 'win32' ? 'plaindo-mcp.exe' : `plaindo-mcp-${label}-${architecture}`;
const output = values.output ? resolve(root, values.output) : join(root, 'dist', filename);
const base = await realpath(tmpdir());
const stage = await mkdtemp(join(base, 'gtdtxt exe build '));
assert.equal(dirname(stage), base);

try {
  // Node embeds the main filename in the executable. Keep the build directory private.
  const script = 'server.cjs';
  const bundle = await build({
    entryPoints: [join(root, 'dist', 'server.js')],
    bundle: true,
    platform: 'node',
    target: 'node26',
    format: 'cjs',
    outfile: join(stage, script),
    metafile: true,
  });
  for (const { imports } of Object.values(bundle.metafile.outputs)) {
    assert.ok(imports.every(({ external, path }) => !external || isBuiltin(path)), 'The standalone bundle requires an external package.');
  }

  const config = join(stage, 'sea-config.json');
  const blob = join(stage, 'server.blob');
  const setupAssets = join(root, 'assets', 'calendar-setup');
  const setupFiles = await readdir(setupAssets);
  await writeFile(config, JSON.stringify({
    main: script, output: blob, disableExperimentalSEAWarning: true, useSnapshot: false, useCodeCache: false,
    assets: {
      ...Object.fromEntries(setupFiles.map((name) => [name, join(setupAssets, name)])),
      'PlainDo-MCP-LICENSE': join(root, 'LICENSE'),
      ...Object.fromEntries(corePackageNames.map((name) =>
        [`${name}-LICENSE`, join(root, 'node_modules', '@plaindo', name, 'LICENSE')])),
    },
  }));
  execFileSync(process.execPath, ['--experimental-sea-config', config], { cwd: stage, stdio: 'inherit' });
  const payload = await readFile(blob);
  assert.ok(!payload.includes(stage), 'The executable payload contains the build directory.');

  const executable = join(stage, filename);
  await copyFile(runtime, executable);
  if (platform === 'darwin') {
    const command = ldid || '/usr/bin/codesign';
    execFileSync(command, [ldid ? '-r' : '--remove-signature', executable], { stdio: 'inherit' });
  }
  await inject(executable, 'NODE_SEA_BLOB', payload, {
    sentinelFuse: 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
    ...(platform === 'darwin' ? { machoSegmentName: 'NODE_SEA' } : {}),
  });
  if (platform === 'darwin') {
    if (ldid) {
      execFileSync(ldid, ['-S', '-Cadhoc', executable], { stdio: 'inherit' });
      execFileSync(ldid, ['-h', executable], { stdio: 'inherit' });
    } else {
      execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', executable], { stdio: 'inherit' });
      execFileSync('/usr/bin/codesign', ['--verify', '--strict', executable], { stdio: 'inherit' });
    }
  }
  await copyFile(executable, output);
  if (process.platform !== 'win32' && platform !== 'win32') await chmod(output, 0o755);
  console.log(`Created ${relative(root, output)} (${platform} ${architecture}, embedded Node.js ${nodeVersion}).`);
} finally {
  await rm(stage, { recursive: true, force: true });
}
