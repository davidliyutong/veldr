// One peer runtime per client. Use the same resolver for the production
// build, development server and tests of each linked workspace consumer.
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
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
    alias: [
      {
        find: /^use-sync-external-store\/shim(?:\/index\.js)?$/,
        replacement: file('./src/externalStore.ts'),
      },
      ...aliases,
    ],
  };
}

// Canonical single copies of Mermaid, KaTeX (0.19.1) and lru-cache across
// workspace packages (terminal, session-views) and app virtual stores so
// desktop and mobile builds never bundle duplicate copies.
export function sharedVendorAliases() {
  const sessionViewsRequire = createRequire(new URL('../session-views/package.json', import.meta.url));
  const katexDir = realpathSync(fileURLToPath(new URL('../terminal/node_modules/katex', import.meta.url))).replaceAll('\\', '/');
  const lruDir = realpathSync(fileURLToPath(new URL('../terminal/node_modules/lru-cache', import.meta.url))).replaceAll('\\', '/');
  return [
    { find: /^mermaid$/, replacement: sessionViewsRequire.resolve('mermaid') },
    { find: /^katex$/, replacement: katexDir + '/dist/katex.mjs' },
    {
      find: /^katex\/dist\/katex\.min\.css$/,
      replacement: katexDir + '/dist/katex.min.css',
    },
    {
      find: /^lru-cache$/,
      replacement: lruDir + '/dist/esm/browser/index.min.js',
    },
  ];
}

// Node would otherwise evaluate the libraries with their local React.
export function uiTestServer() {
  return {
    deps: {
      inline: [/[\\/]react-aria[\\/]/, /[\\/]react-stately[\\/]/, /[\\/]use-sync-external-store[\\/]/, /[\\/]zustand[\\/]/],
    },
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
      const resolved = await this.resolve(source, importer, {
        ...options,
        skipSelf: true,
      });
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
