// All entry points discover the same plugin tests. Paths are repository
// relative until the runner switches to backend/ to load its Bun preload.
import { join, posix } from 'node:path';

// Whole trees: a new directory of what the hub runs is tested on Windows
// without being listed here. Only the machine side stays out.
const hubRoots = ['shared', 'kernel', 'hosts/bun', 'hosts/common', 'hosts/desktop'];

function tests(root: string, pattern: string, suffix = 'ts') {
  return [...new Bun.Glob(pattern + '/**/*.test.' + suffix).scanSync({ cwd: root })]
    .map((path) => path.replaceAll('\\', '/'))
    .filter((path) => !/(?:^|\/)(?:node_modules|dist)\//.test(path));
}

function pluginDir(id?: string) {
  if (id !== undefined && !/^[a-z][a-z0-9]*$/.test(id)) throw new Error('Invalid plugin id: ' + id);
  return 'plugins/' + (id ?? '*') + '/';
}

export function pluginUiTestFiles(root: string, id: string) {
  return tests(root, pluginDir(id) + 'ui/__tests__', '{ts,tsx}').sort();
}

export function pluginDesktopTestFiles(root: string, id: string) {
  return tests(root, pluginDir(id) + 'desktop/__tests__', '{ts,tsx}').sort();
}

export function pluginTestFiles(root: string, id?: string, hubOnly = false) {
  const dir = pluginDir(id);
  return (
    hubOnly
      ? tests(root, dir + '{hub,shared}/__tests__')
      : [...tests(root, dir + '{hub,machine,shared,scripts}/__tests__'), ...tests(root, dir + 'tests')]
  ).sort();
}

export function backendTestFiles(backend: string, hubOnly = false, id?: string) {
  const core =
    id !== undefined
      ? []
      : hubOnly
        ? hubRoots.flatMap((dir) => tests(backend, dir)).filter((file) => !file.includes('/testdata/'))
        : tests(backend, '{hosts,kernel,machine,scripts,shared}');
  const plugins = pluginTestFiles(join(backend, '..'), id, hubOnly).map((file) => posix.join('..', file));
  return [...core, ...plugins].sort();
}

export const hubTestFiles = (backend: string) => backendTestFiles(backend, true);
