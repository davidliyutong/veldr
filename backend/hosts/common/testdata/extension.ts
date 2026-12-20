import { declareHub } from '#kernel/plugins/declarations.ts';
import { defineExtensionPlugin, type ExtensionModules } from '#kernel/plugins/extensions/api.ts';
import { serveExtensions } from '#kernel/plugins/extensions/child.ts';
import { pipePort } from '../extension-pipe.ts';

export function sample(id: string, extension: string) {
  const manifest = { id, order: 1, operation: 'hub', hub: { host: 'extension' } } as const;
  const info = declareHub(manifest, { routes: [{ method: 'GET', path: '/api/p/' + id }] });
  return { manifest, extension, declarations: () => info };
}

function version(id: string, key: string) {
  const { manifest, declarations } = sample(id, key);
  return {
    id,
    load: async () =>
      defineExtensionPlugin(manifest, declarations(), (ctx) => {
        let pages = 0;
        ctx.pages.onOpen(() => {
          pages++;
          return () => {
            pages--;
          };
        });
        ctx.http.api.get('/', (c) => c.json({ key, pid: process.pid, seq: ctx.activation.seq, pages }));
      }),
  };
}

export const modules: ExtensionModules = new Map([
  ['base', version('base', 'base')],
  ['first', version('demo', 'first')],
  ['second', version('demo', 'second')],
]);

if (import.meta.main) {
  serveExtensions(pipePort(process.stdin, process.stdout), modules, () => process.exit(0));
  process.stdin.resume();
}
