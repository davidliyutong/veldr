import { join, dirname, resolve, relative, isAbsolute } from 'node:path';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { digest } from '#shared/plugins/signing.ts';
import { backendModules } from '#shared/plugins/workbench.ts';
import type { Side } from '#shared/plugins/package.ts';
import { iconSource } from './workbench-icons.ts';

// Keep React, service tokens and the UI kit on the workbench side. Each
// import module is resolved through the host's public export table, never
// through a URL or import path supplied to the renderer.
export function workbenchBuild(
  side: Side,
  entry: string,
  imports: Set<string>,
  descriptor: { panel?: string; service?: boolean },
): Bun.BunPlugin {
  const sdk = 'globalThis[Symbol.for("workbench.sdk")]';
  return {
    name: 'workbench',
    setup(builder) {
      // A copy of a source project is self-contained: the checked-in
      // manifest projection is for type checking and source tooling only.
      builder.onResolve({ filter: /\/manifest\.gen(?:\.ts)?$/ }, ({ path, resolveDir }) =>
        resolve(resolveDir, path).replace(/\.ts$/, '') === join(dirname(entry), '..', 'manifest.gen')
          ? { path: 'manifest', namespace: 'descriptor' }
          : undefined,
      );
      builder.onLoad({ filter: /.*/, namespace: 'descriptor' }, () => ({
        loader: 'js',
        contents: 'export const manifest=' + JSON.stringify(descriptor) + ';',
      }));
      if (side === 'hub' || side === 'machine') {
        builder.onResolve({ filter: /\?(?:base64|gzip)$/ }, ({ path, resolveDir }) => {
          const [file, format] = path.split('?');
          const asset = realpathSync(resolve(resolveDir, file!));
          const local = relative(join(dirname(entry), '..'), asset);
          if (isAbsolute(local) || local.startsWith('..')) throw Error('asset outside package');
          return { path: asset, namespace: 'asset-' + format };
        });
        builder.onLoad({ filter: /.*/, namespace: 'asset-base64' }, ({ path }) => ({
          loader: 'js',
          contents: 'export default ' + JSON.stringify(readFileSync(path).toString('base64')),
        }));
        builder.onLoad({ filter: /.*/, namespace: 'asset-gzip' }, ({ path }) => {
          const bytes = readFileSync(path);
          const gz = gzipSync(bytes, { level: 9 }).toString('base64');
          return { loader: 'js', contents: 'export default ' + JSON.stringify({ gz, digest: digest(bytes) }) };
        });
      }
      if (side === 'desktop') {
        builder.onResolve({ filter: /^@workspace\/desktop-contract(?:\/|$)/ }, ({ path }) => ({
          path: Bun.resolveSync(path, join(import.meta.dir, '../../../desktop')),
        }));
      }
      if (side === 'extension') {
        builder.onResolve({ filter: /^@workspace\/services\/rpc$/ }, ({ path }) => ({ path, namespace: 'rpc' }));
        builder.onLoad({ filter: /.*/, namespace: 'rpc' }, async () => {
          const rpc = Bun.isStandaloneExecutable
            ? Bun.embeddedFiles.find((f) => (f as File).name === 'plugin-rpc.bin')
            : Bun.file(join(import.meta.dir, '../../../packages/services/src/rpc.ts'));
          if (!rpc) throw Error('RPC SDK unavailable');
          return { loader: 'ts', contents: await rpc.text() };
        });
      }
      if (side === 'ui') {
        builder.onResolve({ filter: /\.svg\?raw$/ }, ({ path, resolveDir }) => ({
          path: resolve(resolveDir, path.slice(0, -4)),
          namespace: 'inline-svg',
        }));
        builder.onLoad({ filter: /.*/, namespace: 'inline-svg' }, ({ path }) => ({ loader: 'text', contents: readFileSync(path, 'utf8') }));
        builder.onResolve(
          {
            filter: /^(?:@host\/|@workspace\/|react(?:$|\/)|react-dom(?:$|\/)|zustand(?:$|\/)|lucide-react$)/,
          },
          ({ path }) => (path.endsWith('.css') ? undefined : { path, namespace: 'workbench' }),
        );
        builder.onLoad({ filter: /.*/, namespace: 'workbench' }, async ({ path }) => {
          if (path === 'lucide-react') return { loader: 'js', contents: await iconSource() };
          imports.add(path);
          return { loader: 'js', contents: 'module.exports=' + sdk + '.get(' + JSON.stringify(path) + ');' };
        });
        builder.onLoad({ filter: /\.(?:[cm]?[jt]s|[jt]sx)$/ }, ({ path }) => {
          if (path !== entry) return;
          const messages = existsSync(join(dirname(entry), 'i18n', 'en.ts'))
            ? "\nexport {en as messagesEn} from './i18n/en.ts';\nexport {zhCN as messagesZh} from './i18n/zh-CN.ts';\n"
            : '';
          // The descriptor has already validated the export name. A named
          // import lets the compiler reject typos and discard unused icons.
          const panel = descriptor.panel ? `\nexport { ${descriptor.panel} as panelIcon } from 'lucide-react';\n` : '';
          if (!messages && !panel) return;
          const contents = readFileSync(path, 'utf8') + messages + panel;
          return { loader: path.endsWith('x') ? 'tsx' : 'ts', contents };
        });
      }
      if (side === 'hub' || side === 'machine') {
        const modules = backendModules[side];
        if (descriptor.service) {
          // Transitive imports must use the same initialized host services
          // as direct imports, including the native addon and storage.
          const backend = join(import.meta.dir, '../..');
          builder.onResolve({ filter: /^(?:\.{1,2}\/|#(?:machine|shared)\/)/ }, ({ path, resolveDir }) => {
            const name = (
              path.startsWith('#') ? path.slice(1) : relative(backend, resolve(resolveDir, path)).replaceAll('\\', '/')
            ).replace(/\.ts$/, '');
            if (modules.includes(name)) return { path: name, namespace: 'backend' };
          });
        }
        builder.onResolve({ filter: /^(?:(?:\.\.\/)+backend\/|@workspace\/backend\/)/ }, ({ path }) => {
          const name = path.slice(path.indexOf('backend/') + 'backend/'.length).replace(/\.ts$/, '');
          if (descriptor.service && !modules.includes(name) && path.startsWith('.')) return;
          if (!modules.includes(name)) throw Error('unknown ' + side + ' SDK module: ' + name);
          return { path: name, namespace: 'backend' };
        });
        builder.onLoad({ filter: /.*/, namespace: 'backend' }, ({ path }) => {
          return {
            loader: 'js',
            contents: 'module.exports={__esModule:true,...globalThis[Symbol.for("workspace.sdk")].get(' + JSON.stringify(path) + ')};',
          };
        });
      }
    },
  };
}
