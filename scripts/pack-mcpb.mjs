import assert from 'node:assert/strict';
import { copyFile, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { packExtension } from '@anthropic-ai/mcpb/cli';
import { supplementalLicenses } from './supplemental-licenses.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const { values } = parseArgs({ options: { output: { type: 'string' } } });
const manifestPath = join(root, 'mcpb', 'manifest.json');
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
const project = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const lock = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8'));
assert.equal(manifest.version, project.version, 'Keep the manifest and package versions in sync.');
assert.equal(manifest.license, project.license, 'Keep the manifest and package licenses in sync.');

const temp = await realpath(tmpdir());
const stage = await mkdtemp(join(temp, 'gtdtxt mcpb stage '));
assert.equal(dirname(stage), temp);

try {
  await copyFile(manifestPath, join(stage, 'manifest.json'));
  await copyFile(join(root, 'LICENSE'), join(stage, 'LICENSE'));
  await cp(join(root, 'assets', 'calendar-setup'), join(stage, 'assets', 'calendar-setup'), { recursive: true });
  await writeFile(join(stage, 'package.json'), JSON.stringify({
    name: project.name, version: project.version, type: project.type, license: project.license, private: true,
  }, null, 2));
  await mkdir(join(stage, 'dist'));
  for (const file of await readdir(join(root, 'dist'))) {
    if (file.endsWith('.js')) await copyFile(join(root, 'dist', file), join(stage, 'dist', file));
  }

  for (const [path, dependency] of Object.entries(lock.packages)) {
    if (!path.startsWith('node_modules/') || dependency.dev || dependency.link) continue;
    const destination = join(stage, path);
    await mkdir(dirname(destination), { recursive: true });
    await cp(join(root, path), destination, { recursive: true });
    const supplemental = supplementalLicenses.get(`${path}@${dependency.version}`);
    if (supplemental) await copyFile(supplemental, join(destination, 'LICENSE'));
  }

  const output = values.output ? resolve(root, values.output) : join(root, 'dist', `${manifest.name}-${manifest.version}.mcpb`);
  assert.ok(await packExtension({ extensionPath: stage, outputPath: output, silent: true }), 'MCPB packing failed.');
  console.log(`Created ${relative(root, output)}`);
} finally {
  await rm(stage, { recursive: true, force: true });
}
