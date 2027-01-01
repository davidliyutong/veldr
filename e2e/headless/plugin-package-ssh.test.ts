// @covers-plugin machines databases monitor search
// Migrated from e2e/tests/plugin-package.spec.ts:310 into `make e2e-headless`
// (pure Hub + SSH Docker node test, zero Electron).

import { describe, expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PackageSnapshot } from '../../packages/hub-contract/src/plugins.ts';
import { paths } from '../harness/paths.ts';
import { pluginCli as cli } from '../harness/plugins.ts';
import { waitFor } from '../harness/wait.ts';
import { dockerSkipReason, pollExpect, withInstance, withSshd } from './harness.ts';

const noDocker = Boolean(dockerSkipReason());

describe('headless SSH plugin package sync', () => {
  test.skipIf(noDocker)(
    'one Hub install synchronizes machine-only code to SSH nodes and withdraws superseded releases',
    async () => {
      await withInstance({ settings: { 'plugins.databases.enabled': false } }, async (instance) => {
        await withSshd(instance, {}, async (sshd) => {
          const cliHere = cli(instance.work, { HOME: instance.home, TMPDIR: join(instance.home, 'tmp') });
          const src = join(instance.work, 'sshhello');
          const file = join(instance.work, 'sshhello.zip');
          cliHere('init', src);
          const first = cliHere('pack', src, '--out', file);
          cliHere('install', file, '--instance', instance.name);

          await instance.api('POST', '/api/machines', { target: sshd.alias, label: '' });
          const machine = await waitFor(
            async () => (await instance.machines()).find((m) => m.id !== 'local' && m.status === 'ready') ?? null,
            {
              what: 'the SSH node',
              timeout: 60_000,
            },
          );
          const inventory = () => instance.api<PackageSnapshot>('GET', '/api/plugins/packages');
          const selection = async () =>
            (await inventory()).nodes.map((node) => {
              if (node.status !== 'synced') return node.status;
              return node.installed.find((entry) => entry.id === 'sshhello')?.digest ?? null;
            });
          await pollExpect(selection, (v) => expect(v).toEqual([first.sha256, first.sha256]), {
            what: 'initial plugin synced on both nodes',
          });
          const platform = async () => {
            const reply = await instance.fetch('GET', `/api/m/${machine.id}/p/sshhello/platform`);
            return { status: reply.status, value: await reply.json() };
          };
          const copies = async () =>
            // A release held by a draining node has an empty lock file beside its code.
            (
              await sshd.user(
                `find .${paths.slug}-${instance.name}/hosts -type f -path '*/node-plugins/*/sshhello/*' ! \\( -name .lease -size 0 \\)`,
              )
            )
              .trim()
              .split('\n')
              .filter(Boolean);
          await pollExpect(copies, (v) => expect(v).toHaveLength(1), { what: 'one sshhello release on SSH node' });
          const list = async () =>
            (await sshd.user(`find .${paths.slug}-${instance.name}/hosts -type f -path '*/node-plugins/*/machine.mjs'`))
              .trim()
              .split('\n')
              .filter(Boolean)
              .map((f) => f.split('/').at(-4))
              .sort();
          // Compare the files with the hub's active machine contributions.
          // Other enabled packages can change with the test build.
          const baseline = (await inventory()).plugins
            .filter((p) => p.state === 'active' && p.entries.includes('machine'))
            .map((p) => p.id)
            .sort();
          expect(baseline).toEqual(expect.arrayContaining(['monitor', 'search', 'sshhello']));
          expect(baseline).not.toContain('databases');
          expect(await list()).toEqual(baseline);
          await instance.api('PUT', '/api/backend/settings', { key: 'plugins.databases.enabled', value: true });
          await pollExpect(list, (v) => expect(v).toEqual(['databases', ...baseline].sort()), { what: 'databases plugin synced' });
          await instance.api('PUT', '/api/backend/settings', { key: 'plugins.databases.enabled', value: false });
          await pollExpect(list, (v) => expect(v).toEqual(baseline), { what: 'databases plugin withdrawn' });
          const api = '/api/m/' + machine.id + '/p/';
          expect(await instance.api('GET', api + 'monitor/metrics?summary=1')).toMatchObject({ os: 'linux' });
          await sshd.user('mkdir -p package-search && echo zip-search-fixture > package-search/example.txt');
          expect(await instance.api('POST', api + 'search/search', { dir: '~/package-search', query: 'zip-search-fixture' })).toMatchObject(
            {
              matchCount: 1,
            },
          );
          const original = (await copies())[0]!;
          expect(original).toMatch(/\/sshhello\/1\.0\.0\/[a-f0-9]{64}\/machine\.mjs$/);
          expect(await platform()).toMatchObject({ status: 200, value: { platform: 'linux' } });
          const manifest = join(src, 'manifest.json');
          const next = JSON.parse(readFileSync(manifest, 'utf8'));
          next.version = '1.1.0';
          writeFileSync(manifest, JSON.stringify(next));
          writeFileSync(join(src, 'machine/index.ts'), 'export const actions = { platform: () => ({ changed: true }) };');
          const upgraded = cliHere('pack', src, '--out', file);
          cliHere('update', file, '--instance', instance.name);
          expect(await platform()).toEqual({ status: 200, value: { changed: true } });
          expect(await copies()).toHaveLength(1);
          expect((await copies())[0]).toContain('/sshhello/1.1.0/');
          await pollExpect(selection, (v) => expect(v).toEqual([upgraded.sha256, upgraded.sha256]), {
            what: 'upgraded sshhello synced',
          });
          const enabled = (after: boolean) => instance.api('PUT', '/api/m/' + machine.id + '/enabled', { before: !after, after });
          await enabled(false);
          await pollExpect(selection, (v) => expect(v).toContain('disabled'), { what: 'SSH machine disabled' });
          cliHere('uninstall', 'sshhello', '--instance', instance.name);
          await pollExpect(selection, (v) => expect(v).toContain(null), { what: 'local sshhello removed' });
          await enabled(true);
          await pollExpect(selection, (v) => expect(v).toEqual([null, null]), { timeoutMs: 60_000, what: 'SSH sshhello withdrawn' });
          await pollExpect(copies, (v) => expect(v).toEqual([]), { what: 'SSH node files cleaned up' });
          expect((await platform()).status).toBe(404);
        });
      });
    },
    180_000,
  );
});
