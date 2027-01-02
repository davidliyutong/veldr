// @covers-plugin statistics machines
// Migrated from plugins/statistics/tests/sync.spec.ts into `make e2e-headless`.

import { describe, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { nextProject, pluginCli } from '../harness/plugins.ts';
import { waitFor } from '../harness/wait.ts';
import { dockerSkipReason, withInstance, withSshd } from './harness.ts';

const noDocker = Boolean(dockerSkipReason());

describe('headless statistics plugin SSH sync', () => {
  test.skipIf(noDocker)(
    'the first scan after reconnect uses a statistics release updated while the machine was offline',
    async () => {
      await withInstance({}, async (instance) => {
        await withSshd(instance, {}, async (sshd) => {
          const cli = pluginCli(instance.work, { HOME: instance.home, TMPDIR: join(instance.home, 'tmp') });
          const dir = (
            await sshd.user('mkdir project && cd project && echo "let n=1;" > main.ts && cp main.ts generated.ts && pwd')
          ).trim();
          await instance.api('POST', '/api/machines', { target: sshd.alias, label: '' });
          const ready = () =>
            waitFor(async () => (await instance.machines()).find((m) => m.id !== 'local' && m.status === 'ready'), {
              what: 'the statistics machine',
              timeout: 60_000,
            });
          const machine = await ready();
          const base = '/api/m/' + machine.id;
          const path = base + '/p/statistics/scan';
          const scan = () => instance.api('POST', path, { dir });
          expect(await scan()).toMatchObject({ status: 'complete', languages: [{ files: 2 }] });
          await instance.api('PUT', base + '/enabled', { before: true, after: false });

          // This release changes only the machine's file selection. The Hub and
          // the request are identical, so a stale session would count both files.
          const { src, zip, manifest } = nextProject(instance.work, 'statistics');
          manifest.entrypoints.machine = 'machine/filtered.ts';
          writeFileSync(join(src, 'manifest.json'), JSON.stringify(manifest));
          writeFileSync(
            join(src, manifest.entrypoints.machine),
            `
    import { defineMachine } from '@workspace/backend/machine/feature';
    import { statisticsProtocol } from '../protocol.ts';
    import { scan } from './index.ts';

    export function createPlugin() {
      return defineMachine(statisticsProtocol, () => ({
        actions: {
          scan({ dir, exclude = [] }, ctx) {
            return scan(dir, ctx.signal, { exclude: [...exclude, dir + '/generated.ts'] });
          }
        }
      }));
    }
  `,
          );
          cli('pack', src, '--out', zip);
          cli('update', zip, '--instance', instance.name);
          await instance.api('PUT', base + '/enabled', { before: false, after: true });
          expect((await ready()).id).toBe(machine.id);
          expect(await scan()).toMatchObject({ status: 'complete', languages: [{ files: 1 }] });
        });
      });
    },
    120_000,
  );
});
