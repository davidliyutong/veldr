import { manifest } from '../manifest.gen.ts';
import { declarations } from './declarations.ts';
import { z } from '../../../backend/shared/vendor/zod.ts';
import { aggregateRoot } from '../../../backend/plugin-api/access.ts';
import { machineReply } from '../../../backend/plugin-api/http.ts';
import { defineExtensionPlugin } from '../../../backend/plugin-api/plugin.ts';
import { Fail, forbidden, offline } from '../../../backend/plugin-api/errors.ts';
import { readBody } from '../../../backend/plugin-api/http.ts';
import { directory, statisticsProtocol } from '../protocol.ts';

const request = z.strictObject({ dir: directory });
export const statisticsPlugin = () =>
  defineExtensionPlugin(manifest, declarations, (ctx) => {
    ctx.http.machine.post('/scan', async (c) => {
      let body;
      try {
        body = request.parse(JSON.parse(Buffer.from(await readBody(c.req.raw, 16 << 10)).toString('utf8')));
      } catch {
        throw new Fail('bad_request', 400);
      }
      const machine = c.var.machine;
      // Windows hosts have no local POSIX node. Never normalize a
      // machine path to a drive-letter path before encoding the request.
      if (machine.local && process.platform === 'win32') throw offline();
      const params = aggregateRoot({ machine, settingsPath: ctx.settings.path }, body.dir);
      if (!params) {
        ctx.audit.log(c.var.who, 'denied.hub_file', { machine: machine.id, path: body.dir });
        throw forbidden();
      }
      return machineReply(
        c,
        async (signal, taskTrace) => {
          const start = performance.now();
          const deadline = AbortSignal.timeout(35_000);
          try {
            const result = await ctx.call(machine, statisticsProtocol, 'scan', params, {
              taskTrace,
              signal: AbortSignal.any([signal, deadline]),
            });
            return { result, hubMs: Math.round(performance.now() - start) };
          } catch (e) {
            if (deadline.aborted) throw new Fail('timeout', 504);
            throw e;
          }
        },
        ({ result: { walk, ...data }, hubMs }) => ({
          ...data,
          execution: { hubMs, outcome: data.status, ...(walk ? { node: walk } : {}) },
        }),
      );
    });
  });

export { statisticsPlugin as createPlugin };
