export const corePackageNames = ['dav-core', 'gtdtxt-core', 'gtdtxt-dav'];
export const coreRelease = {
  repository: 'herenowgr/PlainDo-core',
  version: '0.1.10',
  commit: '61f765d0292df9ee65a72bb610638d02e3de79f2',
  license: 'MIT',
};

export function coreTarball(name) {
  const { repository, version } = coreRelease;
  return `https://github.com/${repository}/releases/download/v${version}/plaindo-${name}-${version}.tgz`;
}
