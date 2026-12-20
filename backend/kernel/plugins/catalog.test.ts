import { afterEach, test, expect } from 'bun:test';
import { channelPair } from '../channel.ts';
import { settingsRoutes } from '../config/routes.ts';
import { bool } from '../config/settings/index.ts';
import { testHub, running, waitFor } from '../testing.ts';
import { declareHub, declareValues } from './declarations.ts';
import { contribution, defineHubPlugin, service, type HubPlugin } from './plugin.ts';
import { restartRequest, type PluginsDocument } from '../../../packages/hub-contract/src/plugins.ts';

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});
async function fixture() {
  const t = testHub({ catalog: [], storage: { hubId: 'test', settingsPath: '' } });
  const { hub, settings } = t;
  const detach = settingsRoutes(hub.http, { settings, pages: hub.pages });
  const stop = running(hub);
  stops.push(async () => {
    detach();
    await stop();
  });
  await hub.ready;
  const read = async (path: string) => (await t.request('GET', path)).json();
  const document = () => read('/api/plugins') as Promise<PluginsDocument>;
  const restart = (doc: PluginsDocument) => t.request('POST', '/api/plugins/restart', { body: JSON.stringify(restartRequest(doc)) });
  return { ...t, runtime: hub.plugins, read, document, restart };
}

function example(version: string, reload = false, dispose = async () => {}) {
  const manifest = {
    id: 'demo',
    order: 1,
    operation: 'hub' as const,
    hub: { reload, toggle: false as const, uiCapabilities: { demo: 'demo.setting' } },
  };
  const info = declareHub(manifest, {
    routes: [{ method: 'GET', path: '/api/p/demo' }],
    settings: {
      sections: [{ id: 'demo', order: 1 }],
      settings: { 'demo.setting': bool({ owner: 'backend', section: 'demo', default: true }) },
    },
    capabilities: ['demo.' + version],
    wsEvents: [
      { type: 'hello', direction: 'in' },
      { type: 'world', direction: 'out' },
    ],
  });
  return defineHubPlugin(manifest, info, (ctx) => {
    ctx.pages.on('hello', (page) => page.send({ t: 'world', version }));
    ctx.http.api.get('/', (c) => c.json({ version, setting: ctx.settings.bool('demo.setting') }));
    ctx.dispose(dispose);
  });
}

test('one connection follows catalog commits, late page attachment, replacement and unregistration', async () => {
  const { hub, runtime, read, document, settings } = await fixture();
  const messages: { t: string; version?: string; document?: PluginsDocument }[] = [];
  const { a, b } = channelPair();
  a.adopt((ch) => hub.pages.connect(ch, { client: 'desktop', who: {} }));
  b.adopt(() => ({
    message: (m) => {
      messages.push(JSON.parse(String(m)));
    },
  }));
  const hello = () => b.send(JSON.stringify({ t: 'hello' }));
  const path = '/api/p/demo';
  const gate = Promise.withResolvers<void>(),
    draining = Promise.withResolvers<void>();
  try {
    expect((await document()).plugins).toEqual([]);
    await runtime.change({
      add: [
        example('one', false, async () => {
          draining.resolve();
          await gate.promise;
        }),
      ],
    });
    expect(await read(path)).toEqual({ version: 'one', setting: true });
    expect(await read('/api/ui/capabilities')).toMatchObject({ available: { demo: 1 } });
    hello();
    await waitFor('first handler', () => messages.some((m) => m.version === 'one'));
    const update = runtime.change({ remove: ['demo'], add: [example('two')] });
    await draining.promise;
    expect(await read(path)).toMatchObject({ error: 'plugin_unavailable' });
    expect(runtime.capabilities).toContain('demo.one');
    settings.set('demo.setting', '', false);
    gate.resolve();
    await update;
    expect(await read(path)).toEqual({ version: 'two', setting: false });
    hello();
    await waitFor('new handler', () => messages.some((m) => m.version === 'two'));
    expect(runtime.capabilities).not.toContain('demo.one');
    expect((await document()).capabilities).toContain('demo.two');
    await runtime.change({ remove: ['demo'] });
    expect(await read(path)).toMatchObject({ error: 'not_found' });
    expect(settings.lookup('demo.setting')).toBeUndefined();
    expect(settings.state().problems).toContainEqual(expect.objectContaining({ code: 'unknown', key: 'demo.setting' }));
    expect(runtime.capabilities).not.toContain('demo.two');
    expect(hub.pages.declaredEvents('/ws').some((e) => ['hello', 'world'].includes(e.type))).toBe(false);
    expect(messages.filter((m) => m.t === 'plugins').at(-1)?.document?.plugins).toEqual([]);
    await runtime.change({ add: [example('three')] });
    expect(await read(path)).toEqual({ version: 'three', setting: false });
    expect(messages.filter((m) => m.t === 'world').map((m) => m.version)).toEqual(['one', 'two']);
  } finally {
    gate.resolve();
    b.close();
  }
});

test('all claims are validated before any withdrawal, even for a disabled contributor', async () => {
  const { runtime, document, read, settings } = await fixture();
  await runtime.change({ add: [example('one')] });
  const before = await document(),
    revision = settings.defsRev('backend');
  const candidate = example('two');
  const info = candidate.declarations();
  const other = (extra: Partial<ReturnType<HubPlugin['declarations']>>) =>
    defineHubPlugin({ id: 'other', order: 1, hub: { defaultOff: true } }, { id: 'other', routes: [], ...extra }, () => {});
  await expect(runtime.change({ add: [candidate] })).rejects.toThrow('duplicate');
  for (const conflict of [
    other({ routes: info.routes }),
    other({ routes: [{ ...info.routes[0]!, path: '/api/:group/settings' }] }),
    other({ routes: [{ ...info.routes[0]!, path: '/api/plugins' }] }),
    other({ wsEvents: info.wsEvents }),
    other({ wsEvents: [{ direction: 'out', type: 'plugins' }] }),
    other({ settings: info.settings }),
    other({ uiCapabilities: info.uiCapabilities }),
  ])
    await expect(runtime.change({ remove: ['demo'], add: [candidate, conflict] })).rejects.toThrow();
  expect(await document()).toEqual(before);
  expect(settings.defsRev('backend')).toBe(revision);
  expect(await read('/api/p/demo')).toMatchObject({ version: 'one' });
});

test('active reload removal and replacement keep the old reservations until the confirmed restart', async () => {
  const { runtime, document, restart, read, settings } = await fixture();
  await runtime.change({ add: [example('one', true)] });
  const before = await document();
  const replacement = example('two', true);
  await runtime.change({
    remove: ['demo'],
    add: [
      {
        ...replacement,
        declarations: () => ({ ...replacement.declarations(), uiCapabilities: { future: 'demo.setting' } }),
      },
    ],
  });
  const stale = await document();
  const competing = defineHubPlugin(
    { id: 'competitor', order: 2, hub: {} },
    {
      id: 'competitor',
      routes: [],
      uiCapabilities: { future: 'demo.setting' },
    },
    () => {},
  );
  await expect(runtime.change({ add: [competing] })).rejects.toThrow('duplicate UI capability');
  await runtime.change({});
  expect(await document()).toEqual(stale);
  expect(stale.plugins[0]).toMatchObject({ pending: 'replace', state: before.plugins[0]!.state });
  await runtime.change({ remove: ['demo'], add: [example('three', true)] });
  expect((await restart(stale)).status).toBe(409);
  expect(await read('/api/p/demo')).toMatchObject({ version: 'one' });
  expect((await restart(await document())).status).toBe(202);
  await runtime.idle();
  expect(await read('/api/p/demo')).toMatchObject({ version: 'three' });
  await runtime.change({ remove: ['demo'] });
  expect((await document()).plugins[0]).toMatchObject({ pending: 'remove', desired: false, applied: true, state: { kind: 'active' } });
  expect(settings.lookup('demo.setting')).toBeDefined();
  expect((await restart(await document())).status).toBe(202);
  await runtime.idle();
  expect((await document()).plugins).toEqual([]);
  expect(settings.lookup('demo.setting')).toBeUndefined();
  expect(await read('/api/p/demo')).toMatchObject({ error: 'not_found' });
});

test('live catalog values and optional contributions follow membership, required consumers rebind in order', async () => {
  const { runtime, document } = await fixture();
  const m = { id: 'source', order: 1, hub: { provides: ['name'], uses: ['observer'] } } as const;
  const target = { id: 'observer', order: 2, hub: { uses: ['source'] } } as const;
  const name = service<string>()(m, 'name');
  const purposes = contribution<{ id: string }>()(target, 'uses');
  const extra = contribution<string>()(target, 'extra');
  const changes: string[] = [],
    reads: string[] = [],
    held: string[] = [];
  const observer = defineHubPlugin(target, { id: 'observer', routes: [] }, (ctx) => {
    const values = ctx.catalog(purposes),
      extensions = ctx.contributions(extra);
    values.subscribe(() => {
      changes.push(
        values
          .current()
          .map((o) => o.id)
          .join(),
      );
    });
    extensions.subscribe(() => {
      reads.push(
        extensions
          .current()
          .map((o) => o.current())
          .join(),
      );
    });
  });
  const client = defineHubPlugin({ id: 'client', order: 0, hub: { requires: ['source'] } }, { id: 'client', routes: [] }, (ctx) => {
    const value = ctx.required(name);
    held.push('using ' + value);
    ctx.dispose(() => {
      held.push('leaving ' + value);
    });
  });
  const source = (id: string) =>
    defineHubPlugin(m, { id: 'source', routes: [], catalog: [declareValues(purposes, [{ id }])] }, (ctx) => {
      ctx.provide(name, id);
      ctx.contribute(extra, id);
      ctx.dispose(() => {
        held.push('gone ' + id);
      });
    });
  await runtime.change({ add: [observer, client] });
  await runtime.change({ add: [source('one')] });
  await runtime.change({ remove: ['source'], add: [source('two')] });
  await runtime.change({ remove: ['source'] });
  expect(held).toEqual(['using one', 'leaving one', 'gone one', 'using two', 'leaving two', 'gone two']);
  expect(changes).toEqual(['', 'one', 'two', '']);
  expect(reads).toEqual(['', 'one', '', 'two', '']);
  expect((await document()).plugins.find((p) => p.id === 'client')?.state).toEqual({ kind: 'blocked', by: { plugin: 'source' } });
});
