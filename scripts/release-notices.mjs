import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { supplementalLicenses } from './supplemental-licenses.mjs';

const noticeFile = /^(?:licen[cs]e|copying|notice|copyright)(?:[._-].*)?$/iu;
const licenseFile = /^(?:licen[cs]e|copying)(?:[._-].*)?$/iu;

const { values } = parseArgs({ options: {
  output: { type: 'string' },
  'node-license': { type: 'string' },
} });
if (!values.output || !values['node-license']) {
  throw new Error('Provide --output and --node-license.');
}

const root = fileURLToPath(new URL('../', import.meta.url));
const lock = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8'));
const nodeLicense = await readFile(values['node-license'], 'utf8');
if (!nodeLicense.startsWith('Node.js is licensed for use as follows:')) {
  throw new Error('The Node.js license file is invalid.');
}

await mkdir(values.output);
await copyFile(join(root, 'LICENSE'), join(values.output, 'PlainDo-MCP-LICENSE.txt'));
await copyFile(values['node-license'], join(values.output, 'Node.js-LICENSE.txt'));
for (const name of ['inter-OFL.txt', 'manrope-OFL.txt']) {
  await copyFile(join(root, 'assets', 'calendar-setup', name), join(values.output, name));
}

for (const [path, dependency] of Object.entries(lock.packages)) {
  if (!path.startsWith('node_modules/') || dependency.dev || dependency.link) continue;
  const packageRoot = join(root, path);
  const files = (await readdir(packageRoot, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && noticeFile.test(entry.name))
    .map((entry) => entry.name);
  const supplemental = supplementalLicenses.get(`${path}@${dependency.version}`);
  if (!files.some((name) => licenseFile.test(name)) && !supplemental) {
    throw new Error(`Missing license material for ${path}.`);
  }
  const destination = join(values.output, path);
  await mkdir(destination, { recursive: true });
  for (const name of files) {
    await copyFile(join(packageRoot, name), join(destination, name));
  }
  if (supplemental) await copyFile(supplemental, join(destination, 'LICENSE'));
}

await writeFile(join(values.output, 'node-source-url.txt'),
  `https://nodejs.org/dist/v${process.versions.node}/node-v${process.versions.node}.tar.xz\n`);
