import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { collectReleaseProvenance } from '../scripts/release-provenance.mjs';
import { corePackageNames, coreRelease, coreTarball } from '../scripts/core-release.mjs';

const integrity = 'sha512-' + Buffer.alloc(64).toString('base64');

async function fixture(t) {
  const base = await realpath(tmpdir());
  const folder = await mkdtemp(join(base, 'gtdtxt provenance '));
  assert.equal(dirname(folder), base);
  t.after(() => rm(folder, { recursive: true, force: true }));
  const mcpRoot = join(folder, 'PlainDo-MCP');
  await mkdir(join(mcpRoot, 'mcpb'), { recursive: true });
  const hooks = join(folder, 'empty-hooks');
  await mkdir(hooks);
  const git = (root, ...args) => execFileSync('git', ['-c', `core.hooksPath=${hooks}`, '-c', 'commit.gpgSign=false',
    '-c', 'user.name=Release provenance fixture', '-c', 'user.email=hello@plaindo.eu', ...args],
  { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const commit = (root) => {
    git(root, 'add', '--all');
    git(root, 'commit', '--quiet', '-m', 'Fixture source');
    return git(root, 'rev-parse', 'HEAD');
  };
  const releaseVersion = '0.1.0-alpha.1';
  const writeJson = (root, path, value) => writeFile(join(root, path), JSON.stringify(value));
  const dependencies = Object.fromEntries(corePackageNames.map((name) => [`@plaindo/${name}`, coreTarball(name)]));
  const lock = { version: releaseVersion, packages: {
    '': { version: releaseVersion, dependencies },
    ...Object.fromEntries(Object.entries(dependencies).map(([name, resolved]) => [
      `node_modules/${name}`, { version: coreRelease.version, resolved, integrity, license: coreRelease.license },
    ])),
  } };
  await Promise.all([
    writeJson(mcpRoot, 'package.json', { version: releaseVersion, dependencies }),
    writeJson(mcpRoot, 'package-lock.json', lock),
    writeJson(mcpRoot, 'mcpb/manifest.json', { version: releaseVersion }),
  ]);
  git(mcpRoot, 'init', '--quiet', '--template=');
  const options = { mcpRoot, mcpSha: commit(mcpRoot), releaseVersion };
  return { options, commit, writeJson, lock };
}

test('release provenance identifies the MCP commit and all three released Core artifacts', async (t) => {
  const { options } = await fixture(t);
  assert.deepEqual(await collectReleaseProvenance(options), {
    version: options.releaseVersion,
    mcp: { repository: 'herenowgr/PlainDo-MCP', commit: options.mcpSha },
    core: {
      ...coreRelease,
      sourceArchive: `https://codeload.github.com/${coreRelease.repository}/zip/${coreRelease.commit}`,
      packages: corePackageNames.map((name) => ({
        name: `@plaindo/${name}`, url: coreTarball(name), version: coreRelease.version, integrity,
      })),
    },
  });
  await assert.rejects(collectReleaseProvenance({ ...options, mcpSha: '0'.repeat(40) }), /PlainDo-MCP HEAD does not match/u);
  await writeFile(join(options.mcpRoot, 'local-change.txt'), '');
  await assert.rejects(collectReleaseProvenance(options), /PlainDo-MCP must have a clean worktree/u);
});

test('release provenance rejects a Core lock entry with a mismatched release URL', async (t) => {
  const { options, commit, writeJson, lock } = await fixture(t);
  lock.packages['node_modules/@plaindo/gtdtxt-dav'].resolved = coreTarball('dav-core');
  await writeJson(options.mcpRoot, 'package-lock.json', lock);
  options.mcpSha = commit(options.mcpRoot);
  await assert.rejects(collectReleaseProvenance(options), /@plaindo\/gtdtxt-dav dependency must match/u);
});

test('release provenance rejects inconsistent versions and tracked internal files', async (t) => {
  const { options, commit, writeJson } = await fixture(t);
  await writeJson(options.mcpRoot, 'mcpb/manifest.json', { version: '0.1.1' });
  options.mcpSha = commit(options.mcpRoot);
  await assert.rejects(collectReleaseProvenance(options), /requested version must match/u);

  await writeFile(join(options.mcpRoot, 'BACKLOG.md'), 'Private fixture');
  options.mcpSha = commit(options.mcpRoot);
  await assert.rejects(collectReleaseProvenance(options), /internal or generated file/u);
});

test('release provenance rejects a Core lock entry with an unexpected license', async (t) => {
  const { options, commit, writeJson, lock } = await fixture(t);
  lock.packages['node_modules/@plaindo/gtdtxt-dav'].license = 'UNLICENSED';
  await writeJson(options.mcpRoot, 'package-lock.json', lock);
  options.mcpSha = commit(options.mcpRoot);
  await assert.rejects(collectReleaseProvenance(options), /@plaindo\/gtdtxt-dav dependency must match/u);
});
