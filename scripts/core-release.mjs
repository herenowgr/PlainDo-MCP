export const corePackageNames = ['dav-core', 'gtdtxt-core', 'gtdtxt-dav'];
export const coreRelease = {
  repository: 'herenowgr/PlainDo-core',
  version: '0.1.15',
  commit: '55eab7edf7e9d07647c6eb3ae4acd77bd98562ac',
  license: 'MIT',
};

export function coreTarball(name) {
  const { repository, version } = coreRelease;
  return `https://github.com/${repository}/releases/download/v${version}/plaindo-${name}-${version}.tgz`;
}
