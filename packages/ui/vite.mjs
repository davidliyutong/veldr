// One peer runtime per client. Use the same resolver for the production
// build, development server and tests of each linked workspace consumer.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const file = (path) => fileURLToPath(new URL(path, import.meta.url)).replaceAll('\\', '/');
const manifest = JSON.parse(readFileSync(file('./package.json'), 'utf8'));
const peers = Object.keys(manifest.peerDependencies);

// Plugins live outside the app's directory. Resolve its workspace dependencies
// from the app so both entry points see the same modules.
export function uiResolve(root, extra = [], aliases = []) {
  const { dependencies } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const workspace = Object.keys(dependencies).filter((name) => name.startsWith('@workspace/'));
  return {
    dedupe: [...workspace, ...peers, ...extra],
    alias: [{ find: /^use-sync-external-store\/shim(?:\/index\.js)?$/, replacement: file('./src/externalStore.ts') }, ...aliases],
  };
}

// Node would otherwise evaluate the libraries with their local React.
export function uiTestServer() {
  return {
    deps: { inline: [/[\\/]react-aria[\\/]/, /[\\/]react-stately[\\/]/, /[\\/]use-sync-external-store[\\/]/, /[\\/]zustand[\\/]/] },
  };
}

export function uiRuntime() {
  const entry = file('./src/i18n/kit.ts');
  const renderer = file('./src/i18n/kit.renderer.ts');
  return {
    name: 'shared-ui-runtime',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      if (process.env.VITEST || !/\/kit(?:\.ts)?$/.test(source)) return null;
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      return resolved?.id === entry ? renderer : null;
    },
    generateBundle() {
      const roots = new Map();
      for (const id of this.getModuleIds()) {
        if (id.startsWith('\0')) continue;
        const match = /^(.*\/node_modules\/(react|react-dom|zustand|lucide-react))\//.exec(id.replaceAll('\\', '/'));
        if (!match || !peers.includes(match[2])) continue;
        const [, root, name] = match;
        const previous = roots.get(name);
        if (previous && previous !== root) this.error('Multiple UI runtimes for ' + name + ': ' + previous + ' and ' + root);
        roots.set(name, root);
      }
    },
  };
}
