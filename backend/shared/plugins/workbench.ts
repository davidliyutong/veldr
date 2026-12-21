// The same module names drive both the standalone compiler and the two
// execution hosts. Programs share the host's classes, codecs and services.
// There is no filesystem lookup in an installed program.
const common = [
  'plugin-api/schema',
  'shared/contracts/errors',
  'shared/contracts/languages',
  'shared/contracts/protocol',
  'shared/host/path',
  'shared/host/regular',
  'shared/lib/brand',
  'shared/lib/fail',
  'shared/lib/syserr',
  'shared/lib/wait',
  'shared/vendor/zod',
];

export const backendModules = {
  hub: [
    ...common,
    'plugin-api/access',
    'plugin-api/async',
    'plugin-api/brand',
    'plugin-api/channels',
    'plugin-api/errors',
    'plugin-api/filesystem',
    'plugin-api/http',
    'plugin-api/log',
    'plugin-api/network',
    'plugin-api/plugin',
    'plugin-api/settings',
    'plugin-api/store',
    'plugin-api/userfile',
    'plugin-api/worker',
    'shared/vendor/mongodb',
    'shared/vendor/mysql',
    'shared/vendor/pg',
  ],
  machine: [
    ...common,
    'machine/feature',
    'machine/guard',
    'machine/programs',
    'machine/sys/file-identity',
    'machine/sys/file-stamp',
    'machine/sys/fs',
    'machine/sys/ignore',
    'machine/sys/proc',
    'machine/sys/project',
    'machine/taskSlots',
    'shared/vendor/execa',
    'shared/vendor/re2',
  ],
};
