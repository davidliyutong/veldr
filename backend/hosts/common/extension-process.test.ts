import { expect } from 'bun:test';
import { join } from 'node:path';
import { extended } from '#shared/testdata/extended.ts';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { writeLine } from '#shared/proto/agentproto/index.ts';
import { defineHubPlugin } from '#kernel/plugins/plugin.ts';
import { channelPair } from '#kernel/channel.ts';
import { closeStream } from '#kernel/machines/transport/session.ts';
import { agentDialer, running, sshSpec, testHub, testMachines, waitFor } from '#kernel/testing.ts';
import { restartRequest } from '../../../packages/hub-contract/src/plugins.ts';
import { fileURLToPath } from 'node:url';
import { extensionHost as processHost } from './testdata/sources.ts';
import { extensionHostFor } from './testdata/process.ts';
import { modules, sample } from './testdata/extension.ts';
import { builtins } from './source-fixtures.ts';

const extensions = () => builtins().filter((p) => p.manifest.hub.host === 'extension');

extended(
  'one independent host serves pages, mirrored settings and request-bound machine calls across hot changes and restart',
  async () => {
    const observed: string[] = [];
    const dial = agentDialer({
      serve: async (h, conn) => {
        try {
          observed.push(h.plugin + '.' + h.action);
          const plugin =
            h.plugin === 'latex'
              ? { available: ['pdflatex'] }
              : {
                  status: 'complete',
                  languages: [],
                  skipped: { binary: 0, large: 0, ignored: 0, link: 0, generated: 0, vendored: 0, unreadable: 0 },
                };
          await writeLine(conn.stream, { ok: true, plugin });
        } finally {
          conn.reader.release();
          closeStream(conn.stream);
        }
      },
    });
    const machines = testMachines([sshSpec('box')], { dial });
    const t = testHub({
      catalog: [],
      extensionHost: processHost,
      machines,
      storage: { hubId: 'instance', settingsPath: join(tempDir('extensions-'), 'settings.json') },
    });
    const { plugins, pages } = t.hub;
    const stop = running(t.hub);
    const { a, b } = channelPair();
    const joined: string[] = [];
    a.adopt((ch) => pages.connect(ch, { client: 'desktop', who: {} }));
    b.adopt(() => ({
      message: (data) => {
        const message = JSON.parse(String(data));
        if (message.t === 'plugin' && message.data.t === 'joined') joined.push(message.data.board);
      },
    }));
    const boards = '/api/p/whiteboard/boards';
    const get = async (path: string) => (await t.request('GET', path)).json();
    try {
      await t.hub.ready;
      const initial = plugins.extensionPid!;
      expect(initial).toBeGreaterThan(0);
      await plugins.change({ add: extensions() });
      await t.setSetting('plugins.databases.enabled', true);
      const pid = plugins.extensionPid!;
      expect(pid).toBe(initial);
      expect(pid).not.toBe(process.pid);
      await waitFor('node', () => machines.get('box')!.ready);
      expect(await get('/api/m/box/p/latex/tools')).toEqual({ available: ['pdflatex'] });
      const scan = await t.request('POST', '/api/m/box/p/statistics/scan', { body: JSON.stringify({ dir: '/tmp' }) });
      expect(await scan.json()).toMatchObject({ status: 'complete' });
      expect(observed).toEqual(['latex.tools', 'statistics.scan']);
      await t.setSetting('databases.maxSessions', 3);
      expect(await get('/api/p/databases/connections')).toMatchObject({ maxSessions: 3 });
      const create = await t.request('POST', boards, {
        body: JSON.stringify({
          title: 'isolated',
          data: { elements: [], appState: {}, files: {} },
          workspaces: [{ machine: 'box', workspace: 'ws' }],
        }),
      });
      const record = (await create.json()) as { id: string };
      expect(record).toHaveProperty('id');
      expect(t.audit.records()).toContainEqual(expect.objectContaining({ event: 'whiteboard.create', boardId: record.id }));
      const open = () => b.send(JSON.stringify({ t: 'whiteboard.open', board: record.id, window: 'a' }));
      open();
      await waitFor('board open', () => joined.length === 1);
      const board = extensions().find((e) => e.manifest.id === 'whiteboard')!;
      await plugins.change({ remove: ['whiteboard'], add: [board] });
      expect(plugins.extensionPid).toBe(pid);
      open();
      await waitFor('new binding', () => joined.length === 2);
      expect(plugins.restart(restartRequest(plugins.document()))).toHaveProperty('restart');
      await plugins.idle();
      expect(plugins.extensionPid).not.toBe(pid);
      expect(await get(boards + '/' + record.id)).toMatchObject({ title: 'isolated' });
      expect(await get('/api/p/databases/connections')).toMatchObject({ maxSessions: 3 });
      const beforeRemoval = plugins.extensionPid;
      await plugins.change({ remove: extensions().map((e) => e.manifest.id) });
      expect(plugins.extensionPid).toBe(beforeRemoval);
    } finally {
      b.close();
      await stop();
    }
  },
  30000,
);

extended(
  'an unexpected child exit releases in-flight work and recovers without replacing the core',
  async () => {
    const entered = Promise.withResolvers<void>(),
      closed = Promise.withResolvers<void>();
    const machines = testMachines([sshSpec('box')], {
      dial: agentDialer({
        serve: async (_h, conn) => {
          entered.resolve();
          conn.reader.release();
          await new Promise<void>((resolve) => conn.stream.once('close', () => resolve()));
          closed.resolve();
        },
      }),
    });
    const consumer = defineHubPlugin({ id: 'consumer', order: 1, hub: { requires: ['latex'] } }, { id: 'consumer', routes: [] }, () => {});
    const t = testHub({ catalog: [...extensions(), consumer], machines, extensionHost: processHost });
    const stop = running(t.hub);
    const { plugins } = t.hub;
    try {
      await t.hub.ready;
      const { bootId, generation } = plugins.document();
      const dependent = () => plugins.document().plugins.find((p) => p.id === 'consumer')!.state;
      const original = dependent();
      await waitFor('node', () => machines.get('box')!.ready);
      const pid = plugins.extensionPid!;
      const pending = t.request('GET', '/api/m/box/p/latex/tools');
      await entered.promise;
      expect(pid).toBeGreaterThan(0);
      expect(pid).not.toBe(process.pid);
      process.kill(pid, 'SIGKILL');
      expect((await pending).status).toBe(503);
      await closed.promise;
      await waitFor(
        'extension host recovery',
        () =>
          !!plugins.extensionPid &&
          pid !== plugins.extensionPid &&
          plugins.document().plugins.every((p) => !p.applied || p.state.kind === 'active'),
        10000,
      );
      expect(plugins.document()).toMatchObject({ bootId, generation, hubRestartRequired: false });
      expect(dependent()).not.toEqual(original);
      expect((await t.request('GET', '/api/p/whiteboard/boards')).status).toBe(200);

      for (let attempt = 0; attempt < 2; attempt++) {
        const previous = plugins.extensionPid!;
        process.kill(previous, 'SIGKILL');
        await waitFor(
          'automatic restart',
          () => !!plugins.extensionPid && plugins.extensionPid !== previous && dependent().kind === 'active',
          10000,
        );
      }
      const recovered = plugins.extensionPid!;
      expect(recovered).toBeGreaterThan(0);
      expect(recovered).not.toBe(process.pid);
      process.kill(recovered, 'SIGKILL');
      await waitFor('bounded recovery', () => !plugins.extensionPid && dependent().kind === 'blocked');
      expect(dependent()).toEqual({ kind: 'blocked', by: { plugin: 'latex' } });
      expect(await (await t.request('GET', '/api/p/whiteboard/boards')).json()).toMatchObject({ error: 'plugin_failed' });
      expect(plugins.restart(restartRequest(plugins.document()))).toHaveProperty('restart');
      await plugins.idle();
      expect(dependent()).toMatchObject({ kind: 'active' });
      expect((await t.request('GET', '/api/p/whiteboard/boards')).status).toBe(200);
      expect(plugins.document()).toMatchObject({ bootId, generation: generation + 1, hubRestartRequired: false });
    } finally {
      await stop();
    }
  },
  20000,
);

extended('a running host exchanges implementations by key without replacing its other members', async () => {
  const extensionHost = extensionHostFor(modules, [fileURLToPath(new URL('./testdata/extension.ts', import.meta.url))]);
  const t = testHub({ catalog: [sample('base', 'base')], extensionHost });
  const stop = running(t.hub);
  const { plugins } = t.hub;
  const { a, b } = channelPair();
  a.adopt((ch) => t.hub.pages.connect(ch, { client: 'desktop', who: {} }));
  b.adopt(() => ({ message() {} }));
  const get = async (id: string) => (await t.request('GET', '/api/p/' + id)).json();
  try {
    await t.hub.ready;
    const base = await get('base');
    const pid = plugins.extensionPid!;
    expect(pid).toBeGreaterThan(0);
    expect(base).toMatchObject({ pid, key: 'base' });
    await plugins.change({ add: [sample('demo', 'first')] });
    const previous = await get('demo');
    expect(previous).toMatchObject({ pid, key: 'first', pages: 1 });
    const replace = (key: string) => plugins.change({ remove: ['demo'], add: [sample('demo', key)] });
    await expect(replace('base')).rejects.toThrow('unavailable extension');
    expect(await get('demo')).toEqual(previous);
    await replace('second');
    expect(await get('demo')).toMatchObject({ pid, key: 'second', pages: 1 });
    await plugins.change({ remove: ['demo'] });
    expect((await t.request('GET', '/api/p/demo')).status).toBe(404);
    expect(await get('base')).toEqual(base);
    b.close();
    expect(await get('base')).toMatchObject({ pages: 0 });
  } finally {
    b.close();
    await stop();
  }
});
