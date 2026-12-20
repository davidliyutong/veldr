import { manifest } from '../manifest.gen.ts';
import { declarations } from './declarations.ts';
import { realpath } from 'node:fs/promises';
import { posix } from 'node:path';
import type { ExtensionCtx as Ctx } from '../../../backend/plugin-api/http.ts';
import { z } from '../../../backend/shared/vendor/zod.ts';
import { referenceParams, references } from './references.ts';
import { machineReply } from '../../../backend/plugin-api/http.ts';
import { defineExtensionPlugin } from '../../../backend/plugin-api/plugin.ts';
import { Fail, forbidden } from '../../../backend/plugin-api/errors.ts';
import { readBody } from '../../../backend/plugin-api/http.ts';
import { HubFileAction, isLocalHubPathDenied } from '../../../backend/plugin-api/access.ts';
import { compileParams, latexProtocol, sourceParams } from '../protocol.ts';

async function body<T>(req: Request, schema: z.ZodType<T>, limit: number): Promise<T> {
  try {
    return schema.parse(JSON.parse(Buffer.from(await readBody(req, limit)).toString('utf8')));
  } catch {
    throw new Fail('bad_request', 400);
  }
}

export const latexPlugin = (options?: Parameters<typeof references>[0]) =>
  defineExtensionPlugin(manifest, declarations, (ctx) => {
    ctx.http.machine.get('/tools', async (c) => {
      return machineReply(c, (signal) => ctx.call(c.var.machine, latexProtocol, 'tools', {}, { signal }));
    });
    async function projectAccess(c: Ctx, requested: string, names: string[]) {
      const machine = c.var.machine;
      if (posix.resolve(requested) !== requested) throw forbidden();
      const root = machine.local
        ? await realpath(requested).catch(() => {
            throw forbidden();
          })
        : requested;
      const paths = names.flatMap((name) => [posix.join(root, name), posix.join(requested, name)]);
      if (isLocalHubPathDenied({ machine, settingsPath: ctx.settings.path, action: HubFileAction.Read, paths })) {
        ctx.audit.log(c.var.who, 'denied.hub_file', { machine: machine.id, path: root });
        throw forbidden();
      }
      return root;
    }
    ctx.http.machine.post('/source', async (c) => {
      const params = await body(c.req.raw, sourceParams, 16 << 10);
      const machine = c.var.machine;
      const root = await projectAccess(c, params.root, [params.name]);
      return machineReply(c, (signal) =>
        ctx.call(machine, latexProtocol, 'source', { root, name: params.name, pinned: machine.local }, { signal }),
      );
    });
    const lookup = references(options ?? { offline: ctx.host.offline });
    ctx.http.machine.post('/reference', async (c) => {
      const params = await body(c.req.raw, referenceParams, 1024);
      return machineReply(c, (signal) => lookup(params, signal));
    });
    ctx.http.machine.post('/compile', async (c) => {
      const params = await body(c.req.raw, compileParams, 6 << 20);
      const root = params.graphics ? await projectAccess(c, params.graphics.root, params.graphics.names) : undefined;
      const input = root && params.graphics ? { ...params, pinned: c.var.machine.local, graphics: { ...params.graphics, root } } : params;
      return machineReply(
        c,
        async (signal, taskTrace) => {
          const start = performance.now();
          const result = await ctx.call(c.var.machine, latexProtocol, 'compile', input, { signal, taskTrace });
          return { result, hubMs: Math.round(performance.now() - start) };
        },
        ({ result: { nodeTiming, ...build }, hubMs }) => ({
          ...build,
          execution: { hubMs, ...(nodeTiming ? { node: nodeTiming } : {}) },
        }),
      );
    });
  });

export { latexPlugin as createPlugin };
