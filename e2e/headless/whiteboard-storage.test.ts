// @covers-plugin whiteboard machines
// Migrated from plugins/whiteboard/tests/storage.spec.ts into `make e2e-headless`.

import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { pluginCli } from '../harness/plugins.ts';
import { waitFor } from '../harness/wait.ts';
import { dockerSkipReason, pollExpect, withInstance, withSshd } from './harness.ts';

const noDocker = Boolean(dockerSkipReason());

describe('headless whiteboard storage', () => {
  test.skipIf(noDocker)(
    'a retained board loses only the deleted machine while its ZIP is uninstalled',
    async () => {
      await withInstance({}, async (instance) => {
        await withSshd(instance, {}, async (sshd) => {
          const cli = pluginCli(instance.work, { HOME: instance.home, TMPDIR: join(instance.home, 'tmp') });
          const file = join(instance.work, 'board.zip');
          cli('export', 'whiteboard', '--out', file);
          await instance.api('POST', '/api/machines', { target: sshd.alias, label: '' });
          const machine = await waitFor(
            async () => (await instance.machines()).find((m) => m.id !== 'local' && m.status === 'ready') ?? null,
            {
              what: 'the whiteboard workspace machine',
              timeout: 60_000,
            },
          );
          const local = { machine: 'local', workspace: 'local-folder' };
          const path = '/api/p/whiteboard/boards';
          const board = await instance.api<{ id: string; bindingsVersion: number }>('POST', path, {
            title: 'Shared work',
            workspaces: [local, { machine: machine.id, workspace: 'remote-folder' }],
          });
          cli('uninstall', 'whiteboard', '--instance', instance.name);
          expect((await instance.fetch('GET', path)).status).toBe(404);
          expect(await instance.api('DELETE', '/api/m/' + machine.id)).toEqual({ removed: machine.id });
          cli('install', file, '--instance', instance.name);
          await pollExpect(
            () => instance.api('GET', path + '/' + board.id),
            (got) => {
              expect(got).toMatchObject({
                id: board.id,
                title: 'Shared work',
                workspaces: [local],
                bindingsVersion: board.bindingsVersion + 1,
              });
            },
            { what: 'retained board bindings pruned after reinstall' },
          );
        });
      });
    },
    120_000,
  );
});
