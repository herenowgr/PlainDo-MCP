import { fileURLToPath } from 'node:url';

// The npm archives omit these notices. Use the upstream license for the exact locked version.
export const supplementalLicenses = new Map([
  ['node_modules/saxes@6.0.0', fileURLToPath(new URL('../node_modules/@plaindo/dav-core/licenses/saxes-6.0.0.txt', import.meta.url))],
]);
