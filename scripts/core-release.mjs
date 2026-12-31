export const corePackageNames = ['dav-core', 'gtdtxt-core', 'gtdtxt-dav'];
export const coreRelease = {
  repository: 'herenowgr/PlainDo-core',
  version: '0.1.14',
  commit: '14cc2ee8cc855cd021ac9fdf5bdabc18a57df1b3',
  license: 'MIT',
};

export function coreTarball(name) {
  const { repository, version } = coreRelease;
  return `https://github.com/${repository}/releases/download/v${version}/plaindo-${name}-${version}.tgz`;
}
