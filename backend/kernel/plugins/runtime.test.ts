import { bindNetwork, network, type HostControl, type ServiceEvent, type Supervisor, type WorkspaceControl } from '#shared/host/network.ts';
import { RpcError, RpcPeer, type BinaryPort, type Handlers } from '../../../packages/services/src/rpc.ts';
import { z } from 'zod';
import { channelPair, type ChannelHandlers } from '../channel.ts';
import { expect, test } from 'bun:test';
import { PluginRuntime, type CatalogEntry } from './runtime.ts';
import { declareHub } from './declarations.ts';
import { defineExtensionPlugin, type ExtensionModules } from './extensions/api.ts';
import { testExtensionHost } from './extensions/testing.ts';
import type { ExtensionHostProvider } from './extensions/contract.ts';
import type { ContributionPoint, ServiceToken } from '../../../packages/services/src/index.ts';
import { Guard } from '../http/guard.ts';
import { memoryAudit, testMachines } from '../testingMachines.ts';
import { Settings } from '../config/settings/index.ts';
import { PresenceArbitrator } from '../devices/presence.ts';
import { Pages } from '../pages.ts';
import { discard } from '#shared/lib/log.ts';
import { restartRequest, type PluginsDocument } from '../../../packages/hub-contract/src/plugins.ts';

type Activate = (context: import('./runtime.ts').Context) => void | Promise<void>;
const plugin = (id: string, activate: Activate, options: Partial<CatalogEntry['manifest']['hub']> = {}): CatalogEntry => ({
  manifest: { id, order: 1, hub: options },
  declarations: () => ({ id, routes: [] }),
  load: async () => ({ activate }),
});
function fixture(
  entries: CatalogEntry[],
  retireLimit?: () => AbortSignal,
  extra?: {
    activateLimit?: (plugin?: string) => AbortSignal;
    changed?: (doc: PluginsDocument) => void;
    extensionHost?: ExtensionHostProvider;
  },
) {
  const diagnostics: [string, string][] = [];
  const activate = new AbortController(),
    retire = new AbortController();
  const draining = Promise.withResolvers<void>();
  const core = { logger: discard, audit: memoryAudit().audit };
  const kernel = {
    ...core,
    settings: new Settings(),
    machines: testMachines([]),
    pages: new Pages(core),
    uiPages: new Pages({ ...core, trackActive: false }),
    host: {
      offline: true,
      home: () => '',
      verifyKey: '',
      controlDir: '',
      oneShot: {
        scratchRoot: '',
        create(): never {
          throw Error('unexpected host call');
        },
      },
    },
    presence: new PresenceArbitrator(),
  };
  const runtime = new PluginRuntime({
    kernel,
    hubId: 'hub',
    extensionHost: extra?.extensionHost,
    deadline: (stage, plugin) => {
      if (stage === 'retire') {
        draining.resolve();
        if (retireLimit) return retireLimit();
      }
      if (stage === 'activate' && extra?.activateLimit) return extra.activateLimit(plugin);
      const limit = stage === 'activate' ? activate : retire;
      return limit.signal.aborted ? new AbortController().signal : limit.signal;
    },
    changed: (doc) => extra?.changed?.(doc),
    report: (id, error) => diagnostics.push([id, String(error)]),
  });
  const state = (id: string) => runtime.document().plugins.find((p) => p.id === id)!.state;
  const request = () => restartRequest(runtime.document());
  return { runtime, start: () => runtime.change({ add: entries }), state, request, activate, retire, draining, kernel, diagnostics };
}

test('hublink advertises only catalog capabilities, including when their provider is off', async () => {
  const empty = fixture([]).runtime.capabilities;
  const { start, runtime } = fixture([
    {
      ...plugin('a', () => {}, { defaultOff: true }),
      declarations: () => ({ id: 'a', routes: [], capabilities: ['example.api'] }),
    },
  ]);
  const expected = [...empty, 'example.api'].sort();
  expect(runtime.capabilities).toEqual(empty);
  await start();
  expect(runtime.capabilities).toEqual(expected);
  await runtime.set('a', true);
  expect(runtime.capabilities).toEqual(expected);
});

test('restart reserves a complete reload selection, joins across generation changes and preserves queued hot switches', async () => {
  const gate = Promise.withResolvers<void>(),
    entered = Promise.withResolvers<void>();
  let starts = 0;
  const { start, runtime, state, request } = fixture([
    plugin('hot', () => {}),
    plugin('reload', () => {}, { reload: true }),
    plugin(
      'resident',
      async () => {
        if (++starts === 2) {
          entered.resolve();
          await gate.promise;
        }
      },
      { reload: true, toggle: false },
    ),
  ]);
  await start();
  await runtime.set('reload', false);
  expect(state('reload').kind).toBe('active');
  const first = request();
  expect(runtime.restart({ ...first, applied: {} })).toEqual({ error: 'plugins_changed' });
  const switching = runtime.set('hot', false);
  const result = runtime.restart(first);
  expect(result).toHaveProperty('restart');
  expect(runtime.restart(first)).toEqual(result);
  const late = runtime.set('reload', true);
  await switching;
  await entered.promise;
  expect(runtime.restart({ ...first, bootId: 'old' })).toEqual({ error: 'plugins_changed' });
  expect(runtime.restart(first)).toEqual(result);
  expect(runtime.restart(request())).toEqual({ error: 'restart_pending' });
  gate.resolve();
  await late;
  expect(state('hot').kind).toBe('off');
  expect(state('reload').kind).toBe('off');
  expect(runtime.restart(first)).toEqual({ error: 'plugins_changed' });
  expect(runtime.document().restart?.phase).toBe('finished');
});

test('a failed activation cannot publish partial services and off/on retries only after cleanup', async () => {
  const token: ServiceToken<number> = { id: 'a.value', pluginId: 'a' };
  let first = true;
  const log: string[] = [];
  const { start, runtime, state } = fixture([
    plugin(
      'a',
      (ctx) => {
        ctx.dispose(() => {
          log.push('first');
        });
        ctx.dispose(async () => {
          log.push('second');
        });
        ctx.provide(token, 42);
        if (first) throw Error('preparation failed');
      },
      { provides: ['value'] },
    ),
    plugin(
      'b',
      (ctx) => {
        log.push(String(ctx.required(token)));
      },
      { requires: ['a'] },
    ),
  ]);
  await start();
  expect(state('a')).toEqual({ kind: 'failed', code: 'activate_failed' });
  expect(state('b')).toEqual({ kind: 'blocked', by: { plugin: 'a' } });
  first = false;
  await runtime.set('a', false);
  await runtime.set('a', true);
  expect(log).toEqual(['second', 'first', '42']);
});

test('a stuck activation retains its required providers without taking healthy siblings offline', async () => {
  const entered = Promise.withResolvers<void>(),
    late = Promise.withResolvers<void>();
  let disposed = 0;
  const stuckActivate = new AbortController();
  const { start, runtime, state, retire, request, draining } = fixture(
    [
      plugin(
        'a',
        async () => {
          entered.resolve();
          await late.promise;
        },
        { requires: ['b'] },
      ),
      plugin(
        'b',
        (ctx) =>
          ctx.dispose(() => {
            disposed++;
          }),
        { requires: ['d'] },
      ),
      plugin('c', () => {}, { requires: ['b'] }),
      plugin('d', (ctx) =>
        ctx.dispose(() => {
          disposed++;
        }),
      ),
      plugin('other', () => {}),
    ],
    undefined,
    { activateLimit: (id) => (id === 'a' ? stuckActivate.signal : new AbortController().signal) },
  );
  const starting = start();
  await entered.promise;
  stuckActivate.abort();
  await draining.promise;
  retire.abort();
  await starting;
  expect(runtime.document().hubRestartRequired).toBe(true);
  expect(state('a')).toEqual({ kind: 'blocked', by: 'hubRestart' });
  late.resolve();
  for (const id of ['b', 'c']) expect(state(id).kind).toBe('active');
  await runtime.set('a', false);
  await runtime.set('a', true);
  expect(state('a').kind).toBe('blocked');
  expect(runtime.restart(request())).toHaveProperty('restart');
  await runtime.idle();
  expect(disposed).toBe(0);
  for (const id of ['a', 'b', 'c', 'd']) expect(state(id)).toEqual({ kind: 'blocked', by: 'hubRestart' });
  expect(state('other').kind).toBe('active');
});

test('an optional call retains the provider until completion and discards retired results', async () => {
  const token: ServiceToken<string> = { id: 'p.api', pluginId: 'p' };
  const stop = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let closed = false;
  let call!: () => Promise<string | undefined>;
  const { start, runtime } = fixture([
    plugin(
      'p',
      (ctx) => {
        ctx.provide(token, 'old');
        ctx.dispose(() => {
          closed = true;
        });
      },
      { provides: ['api'] },
    ),
    plugin(
      'c',
      (ctx) => {
        const ref = ctx.optional(token);
        call = () =>
          ref.call(async (value, signal) => {
            signal.addEventListener('abort', () => stop.resolve(), { once: true });
            await release.promise;
            return value;
          });
      },
      { uses: ['p'] },
    ),
  ]);
  await start();
  const pending = call();
  const retiring = runtime.set('p', false);
  await stop.promise;
  expect(closed).toBe(false);
  release.resolve();
  await retiring;
  expect(closed).toBe(true);
  expect(await pending).toBeUndefined();
});

test('contributions outlive the owner, notify once on attachment and cancel on contributor withdrawal', async () => {
  const point = { id: 'consumer.launch', pluginId: 'consumer' };
  const seen: number[] = [];
  const aborted = Promise.withResolvers<void>();
  let call!: () => Promise<unknown>;
  const { start, runtime } = fixture([
    plugin(
      'consumer',
      (ctx) => {
        const items = ctx.contributions(point);
        items.subscribe(() => {
          seen.push(items.current().length);
        });
        call = () =>
          items.current()[0]!.call(async (_, signal) => {
            signal.addEventListener('abort', () => aborted.resolve(), { once: true });
            await aborted.promise;
            return 'stale';
          });
      },
      { defaultOff: true },
    ),
    plugin('provider', (ctx) => ctx.contribute(point, 'env'), { uses: ['consumer'] }),
  ]);
  await start();
  await runtime.set('consumer', true);
  await runtime.set('consumer', false);
  await runtime.set('consumer', true);
  const pending = call();
  await runtime.set('provider', false);
  expect(await pending).toBeUndefined();
  await runtime.set('provider', true);
  expect(seen).toEqual([1, 1, 0, 1]);
});

for (const kind of ['optional', 'contribution'] as const) {
  test(kind + ' holds both activations after cancellation, including across a failed restart', async () => {
    const optional = kind === 'optional';
    const token: ServiceToken<() => boolean> = { id: 'p.read', pluginId: 'p' };
    const point: ContributionPoint<() => boolean> = { id: 'c.read', pluginId: 'c' };
    const gate = Promise.withResolvers<void>();
    const first = optional ? 'c' : 'p',
      second = optional ? 'p' : 'c';
    const stopping = { c: Promise.withResolvers<void>(), p: Promise.withResolvers<void>() };
    const closed: string[] = [];
    let deadline = new AbortController();
    let call!: () => Promise<number | undefined>;
    let afterAbort: boolean | undefined;
    const retain = (id: keyof typeof stopping, ctx: Parameters<Activate>[0]) => {
      ctx.signal.addEventListener('abort', () => stopping[id].resolve(), { once: true });
      ctx.dispose(() => {
        closed.push(id);
      });
    };
    const { start, runtime, request, state, diagnostics } = fixture(
      [
        plugin(
          'c',
          (ctx) => {
            retain('c', ctx);
            const get = optional ? ctx.optional(token) : ctx.contributions(point);
            call = () => {
              const source = 'call' in get ? get : get.current()[0]!;
              return source.call(async (read, signal) => {
                await gate.promise;
                afterAbort = signal.aborted && read();
                return 1;
              });
            };
          },
          optional ? { uses: ['p'] } : {},
        ),
        plugin(
          'p',
          (ctx) => {
            retain('p', ctx);
            const read = () => !closed.includes('p');
            if (optional) ctx.provide(token, read);
            else ctx.contribute(point, read);
          },
          optional ? { provides: ['read'] } : { uses: ['c'] },
        ),
        plugin('safe', () => {}, { uses: ['p'] }),
      ],
      () => deadline.signal,
    );
    await start();
    const pending = call();
    const disable = runtime.set(first, false);
    await stopping[first].promise;
    deadline.abort();
    await disable;
    expect(state(first)).toEqual({ kind: 'blocked', by: 'hubRestart' });
    expect(state(second).kind).toBe('active');
    await runtime.set(first, true);
    expect(state(first).kind).toBe('blocked');
    deadline = new AbortController();
    runtime.restart(request());
    await stopping[second].promise;
    deadline.abort();
    deadline = new AbortController();
    await runtime.idle();
    expect(closed).toEqual([]);
    for (const id of ['p', 'c']) expect(state(id)).toEqual({ kind: 'blocked', by: 'hubRestart' });
    expect(state('safe').kind).toBe('active');
    gate.resolve();
    expect(await pending).toBeUndefined();
    expect(afterAbort).toBe(true);
    runtime.restart(request());
    await runtime.idle();
    expect(
      diagnostics
        .filter(([, message]) => message.includes('late'))
        .map(([id]) => id)
        .sort(),
    ).toEqual(['c', 'p']);
    expect(runtime.document().hubRestartRequired).toBe(true);
    expect(state('safe').kind).toBe('active');
    for (const id of ['p', 'c']) expect(state(id)).toEqual({ kind: 'blocked', by: 'hubRestart' });
    await runtime.shutdown(deadline.signal);
    expect(closed).toEqual([]);
  });
}

test('validation isolates missing and duplicate services before any subscriber observes a partial publication', async () => {
  const value: ServiceToken<number> = { id: 'p.value', pluginId: 'p' };
  const seen: unknown[] = [];
  const { start, runtime, state } = fixture([
    plugin(
      'p',
      (ctx) => {
        ctx.provide(value, 1);
        ctx.provide(value, 2);
      },
      { provides: ['value'] },
    ),
    plugin('missing', () => {}, { provides: ['value'] }),
    plugin(
      'consumer',
      (ctx) => {
        ctx.required(value);
      },
      { requires: ['p'] },
    ),
    plugin(
      'wrong',
      (ctx) => {
        ctx.provide(value, 3);
      },
      { provides: ['value'] },
    ),
    plugin(
      'good',
      (ctx) => {
        ctx.provide({ id: 'good.api', pluginId: 'good' }, 42);
      },
      { provides: ['api'] },
    ),
    plugin(
      'invalid',
      (ctx) => {
        ctx.required({ id: 'good.missing', pluginId: 'good' });
      },
      { requires: ['good'] },
    ),
  ]);
  runtime.optional(value).subscribe((v) => seen.push(v));
  await start();
  expect(seen).toEqual([undefined]);
  for (const key of ['p', 'missing', 'wrong', 'invalid']) expect(state(key).kind).toBe('failed');
  expect(state('consumer')).toEqual({ kind: 'blocked', by: { plugin: 'p' } });
  expect(state('good').kind).toBe('active');
});

function router(entries: CatalogEntry[]) {
  const f = fixture(entries);
  const audit = memoryAudit();
  let lookups = 0;
  const http = f.runtime.http({
    audit: audit.audit,
    guard: new Guard(),
    logger: () => {},
    machine: () => {
      lookups++;
      return undefined;
    },
  });
  const request = async (path: string, body?: object) =>
    http.current.app.fetch(new Request('http://localhost' + path, body ? { method: 'POST', body: JSON.stringify(body) } : {}), {
      desktop: true,
    });
  return { ...f, http, audit, requestHttp: request, lookups: () => lookups };
}

test('HEAD cancels the unread GET body immediately and keeps the owner until cancellation completes', async () => {
  const route = { path: '/api/p/sample/download', method: 'GET', kind: 'http', owner: 'backend' } as const;
  const done = Promise.withResolvers<void>();
  let cancelled = false;
  const { start, runtime, http, draining, state } = router([
    {
      ...plugin('sample', (ctx) => {
        ctx.http.handle(route, () => {
          const body = new ReadableStream({
            cancel() {
              cancelled = true;
              return done.promise;
            },
          });
          return new Response(body, { headers: { 'Content-Length': '27' } });
        });
      }),
      declarations: () => ({ id: 'sample', routes: [route] }),
    },
  ]);
  await start();
  try {
    const req = new Request('http://localhost' + route.path, { method: 'HEAD' });
    const response = await http.current.app.fetch(req, { desktop: true });
    expect(response.headers.get('content-length')).toBe('27');
    expect(response.body).toBeNull();
    expect(cancelled).toBe(true);
    const stopping = runtime.set('sample', false);
    await draining.promise;
    expect(state('sample').kind).toBe('retiring');
    done.resolve();
    await stopping;
    expect(state('sample').kind).toBe('off');
  } finally {
    done.resolve();
    await runtime.shutdown(AbortSignal.timeout(1000));
  }
});

test('buffered c.json/c.text/c.body responses skip TransformStream while Content-Length ReadableStreams keep retirement tracking', async () => {
  const jsonRoute = { path: '/api/p/sample/json', method: 'GET', kind: 'http', owner: 'backend' } as const;
  const textRoute = { path: '/api/p/sample/text', method: 'GET', kind: 'http', owner: 'backend' } as const;
  const bytesRoute = { path: '/api/p/sample/bytes', method: 'GET', kind: 'http', owner: 'backend' } as const;
  const blobRoute = { path: '/api/p/sample/blob', method: 'GET', kind: 'http', owner: 'backend' } as const;
  const sizedStreamRoute = { path: '/api/p/sample/sized-stream', method: 'GET', kind: 'http', owner: 'backend' } as const;
  const closing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let bufferedJsonRes: Response | undefined;
  let blobRes: Response | undefined;

  const { start, runtime, http, draining, state } = router([
    {
      ...plugin('sample', (ctx) => {
        ctx.http.handle(jsonRoute, (c) => {
          bufferedJsonRes = c.json({ ok: true });
          return bufferedJsonRes;
        });
        ctx.http.handle(textRoute, (c) => c.text('hello-fast'));
        ctx.http.handle(bytesRoute, (c) => c.body(new Uint8Array([1, 2, 3]), 200, { 'Content-Length': '3' }));
        ctx.http.handle(blobRoute, (c) => {
          blobRes = c.newResponse(new Blob([new Uint8Array([4, 5, 6])]), 200);
          return blobRes;
        });
        ctx.http.handle(sizedStreamRoute, () => {
          const body = new ReadableStream<Uint8Array>({
            start(ctl) {
              ctl.enqueue(new Uint8Array([9, 8, 7]));
            },
            cancel() {
              closing.resolve();
              return release.promise;
            },
          });
          return new Response(body, { headers: { 'Content-Length': '100' } });
        });
      }),
      declarations: () => ({ id: 'sample', routes: [jsonRoute, textRoute, bytesRoute, blobRoute, sizedStreamRoute] }),
    },
  ]);
  await start();
  try {
    // 1. Buffered c.json / c.text / c.body responses return the exact Response without TransformStream wrapping.
    const jRes = await http.current.app.fetch(new Request('http://localhost' + jsonRoute.path), { desktop: true });
    expect(jRes).toBe(bufferedJsonRes!);
    expect(await jRes.json()).toEqual({ ok: true });

    const headJson = await http.current.app.fetch(new Request('http://localhost' + jsonRoute.path, { method: 'HEAD' }), { desktop: true });
    expect(headJson.status).toBe(200);
    expect(headJson.body).toBeNull();

    const tRes = await http.current.app.fetch(new Request('http://localhost' + textRoute.path), { desktop: true });
    expect(await tRes.text()).toBe('hello-fast');

    const bRes = await http.current.app.fetch(new Request('http://localhost' + bytesRoute.path), { desktop: true });
    expect([...new Uint8Array(await bRes.arrayBuffer())]).toEqual([1, 2, 3]);

    // Blob / Bun.file inputs are NOT in the buffered positive allowlist and stay wrapped by streamBody.
    const blRes = await http.current.app.fetch(new Request('http://localhost' + blobRoute.path), { desktop: true });
    expect(blRes).not.toBe(blobRes!);
    expect([...new Uint8Array(await blRes.arrayBuffer())]).toEqual([4, 5, 6]);

    // 2. A real ReadableStream WITH Content-Length STILL holds plugin retirement until cancel() completes.
    const sRes = await http.current.app.fetch(new Request('http://localhost' + sizedStreamRoute.path), { desktop: true });
    expect(sRes.status).toBe(200);
    expect(sRes.headers.get('content-length')).toBe('100');
    const stopping = runtime.set('sample', false);
    await closing.promise;
    await draining.promise;
    expect(state('sample').kind).toBe('retiring');
    await expect(sRes.arrayBuffer()).rejects.toBeDefined();
    release.resolve();
    await stopping;
    expect(state('sample').kind).toBe('off');
  } finally {
    release.resolve();
    await runtime.shutdown(AbortSignal.timeout(1000));
  }
});

test('a disabled route precedes machine lookup and audit, a stream holds retirement through source cancellation', async () => {
  const machine = {
    path: '/api/m/:id/test',
    method: 'POST',
    guard: true,
    kind: 'http',
    owner: 'backend',
    events: ['sample.write'],
  } as const;
  const stream = { path: '/api/p/sample/stream', method: 'GET', kind: 'http', owner: 'backend' } as const;
  const closing = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let disposed = false;
  const { start, runtime, requestHttp, audit, lookups } = router([
    {
      ...plugin(
        'sample',
        (ctx) => {
          ctx.dispose(() => {
            disposed = true;
          });
          ctx.http.handle(machine, (c) => c.json({ ok: true }));
          ctx.http.handle(
            stream,
            () =>
              new Response(
                new ReadableStream({
                  start(controller) {
                    // More than one queued chunk, with no reader. Retirement
                    // cannot depend on the client resuming consumption.
                    for (let i = 0; i < 3; i++) controller.enqueue(Uint8Array.of(i));
                  },
                  cancel() {
                    closing.resolve();
                    return release.promise;
                  },
                }),
              ),
          );
        },
        { defaultOff: true },
      ),
      declarations: () => ({ id: 'sample', routes: [machine, stream] }),
    },
  ]);
  await start();
  const denied = await requestHttp('/api/m/unknown/test', {});
  expect(denied.status).toBe(404);
  expect(await denied.json()).toMatchObject({ error: 'plugin_disabled' });
  expect(lookups()).toBe(0);
  expect(audit.records()).toEqual([]);
  await runtime.set('sample', true);
  expect((await requestHttp('/api/m/unknown/test', {})).status).toBe(404);
  expect(lookups()).toBe(1);
  const response = await requestHttp(stream.path);
  expect(response.status).toBe(200);
  const stopped = runtime.set('sample', false);
  await closing.promise;
  expect(disposed).toBe(false);
  await expect(response.arrayBuffer()).rejects.toBeDefined();
  const unavailable = await requestHttp(stream.path);
  expect(unavailable.status).toBe(503);
  expect(unavailable.headers.get('Retry-After')).toBe('1');
  release.resolve();
  await stopped;
  expect(disposed).toBe(true);
});

test('restart HTTP confirmation applies a reload switch and retries an always-on failure in the same generation change', async () => {
  let starts = 0;
  const route = { path: '/api/p/demo', method: 'GET', kind: 'http', owner: 'backend' } as const;
  const { start, runtime, requestHttp } = router([
    {
      ...plugin('demo', (ctx) => ctx.http.handle(route, (c) => c.text('available')), { reload: true }),
      declarations: () => ({ id: 'demo', routes: [route] }),
    },
    plugin(
      'resident',
      () => {
        if (++starts === 1) throw Error('first load failed');
      },
      { toggle: false, reload: true },
    ),
  ]);
  await start();
  await runtime.set('demo', false);
  expect(await (await requestHttp(route.path)).text()).toBe('available');
  const read = async () => (await (await requestHttp('/api/plugins')).json()) as PluginsDocument;
  const document = await read();
  const { generation, plugins } = document;
  expect(plugins.find((p) => p.id === 'resident')?.state.kind).toBe('failed');
  const body = restartRequest(document);
  const response = await requestHttp('/api/plugins/restart', body);
  expect(response.status).toBe(202);
  await runtime.idle();
  const after = await read();
  expect(after.generation).toBe(generation + 1);
  expect(after.plugins.find((p) => p.id === 'resident')?.state.kind).toBe('active');
  expect((await requestHttp(route.path)).status).toBe(404);
  expect((await requestHttp('/api/plugins/restart', body)).status).toBe(409);
});

test('an existing page rejoins once per activation, with validated, private refusals and no late replies', async () => {
  const open = z.object({ t: z.literal('open'), key: z.string() });
  const unavailable = z.object({ t: z.literal('denied'), key: z.string(), code: z.string(), transient: z.boolean() });
  let count = 0,
    closed = 0;
  const late: (() => void)[] = [];
  const { start, kernel, runtime, request } = fixture([
    {
      ...plugin(
        'sample',
        (ctx) => {
          ctx.pages.onOpen((p) => {
            count++;
            late.push(() => p.send({ t: 'hello' }));
            if (count === 1) throw Error('one bad opener');
            p.send({ t: 'hello' });
            return () => {
              closed++;
            };
          });
          ctx.pages.on('open', (p) => p.send({ t: 'hello' }));
        },
        { defaultOff: true },
      ),
      declarations: () => ({
        id: 'sample',
        routes: [],
        wsEvents: [
          { type: 'open', direction: 'in' },
          { type: 'hello', direction: 'out' },
        ],
        rejections: { open: { request: open, type: 'denied', fields: ['key'], response: unavailable, channel: 'plugin' } },
      }),
    },
  ]);
  function page() {
    const answers: unknown[] = [];
    const received = Promise.withResolvers<void>();
    const pair = channelPair();
    pair.a.adopt((ch) => kernel.pages.connect(ch, { who: {}, client: 'desktop' }));
    pair.b.adopt(() => ({
      message: (m) => {
        answers.push(JSON.parse(String(m)));
        received.resolve();
      },
    }));
    return { answers, client: pair.b, received: received.promise };
  }
  const a = page(),
    b = page();
  await start();
  a.client.send(JSON.stringify({ t: 'open', key: 1 }));
  a.client.send(JSON.stringify({ t: 'open', key: 'a', ignored: 3 }));
  await a.received;
  expect(a.answers).toEqual([
    { t: 'plugin', plugin: 'sample', m: '', data: { t: 'denied', key: 'a', code: 'plugin_disabled', transient: false } },
  ]);
  expect(b.answers).toEqual([]);
  await runtime.set('sample', true);
  expect(b.answers).toEqual([{ t: 'hello' }]);
  runtime.restart(request());
  await runtime.idle();
  expect(count).toBe(4);
  expect(closed).toBe(1);
  late[1]!();
  await Promise.resolve();
  expect(b.answers.length).toBe(2);
  a.client.close();
  await Promise.resolve();
  await runtime.set('sample', false);
  b.client.close();
  await Promise.resolve();
  expect(closed).toBe(3);
});

test('publication precedes observers, reentrant page opens and background tasks, even if an opener fails', async () => {
  const first: ServiceToken<number> = { pluginId: 'p', id: 'p.first' };
  const second: ServiceToken<number> = { pluginId: 'p', id: 'p.second' };
  const order: string[] = [];
  const { start, runtime, kernel, state, diagnostics } = fixture([
    plugin(
      'p',
      (ctx) => {
        ctx.provide(first, 1);
        ctx.provide(second, 2);
        ctx.pages.onOpen(() => {
          order.push('open ' + state('p').kind);
          if (order.length === 2) {
            connect();
            throw Error('opener rejected one page');
          }
          return () => {
            order.push('close');
          };
        });
        ctx.start(async () => {
          order.push('started');
        });
      },
      { provides: ['first', 'second'] },
    ),
  ]);
  function connect() {
    const { a } = channelPair();
    a.adopt((ch) => kernel.pages.connect(ch, { who: {}, client: 'desktop' }));
  }
  connect();
  const off = runtime.optional(first).subscribe((value) => {
    if (value !== undefined || order.length) order.push([state('p').kind, value, runtime.optional(second).current()].join('/'));
  });
  await start();
  expect(order).toEqual(['active/1/2', 'open active', 'open active', 'started']);
  expect(diagnostics).toEqual([['p', 'Error: opener rejected one page']]);
  await runtime.set('p', false);
  expect(order.slice(-2)).toEqual(['retiring//', 'close']);
  off();
});

test('repeated page faults suspend one owner and its required dependents, leaving other pages connected', async () => {
  let cleanups = 0;
  const { start, runtime, kernel, state } = fixture([
    plugin('a', (ctx) =>
      ctx.pages.onOpen(() => {
        throw Error('bad opener');
      }),
    ),
    plugin('b', () => {}, { requires: ['a'] }),
    plugin('c', (ctx) =>
      ctx.pages.onOpen(() => () => {
        cleanups++;
      }),
    ),
  ]);
  await start();
  const clients = Array.from({ length: 3 }, () => {
    const { a, b } = channelPair();
    a.adopt((ch) => kernel.pages.connect(ch, { who: {}, client: 'desktop' }));
    return b;
  });
  await Promise.resolve();
  await runtime.idle();
  expect(state('a').kind).toBe('failed');
  expect(state('b')).toEqual({ kind: 'blocked', by: { plugin: 'a' } });
  expect(state('c').kind).toBe('active');
  expect(cleanups).toBe(0);
  for (const client of clients) client.close();
  await Promise.resolve();
  expect(cleanups).toBe(3);
});

test('a cooperative activation timeout rolls back before retry and a late disposer never resumes cleanup', async () => {
  const entered = Promise.withResolvers<void>();
  const disposing = Promise.withResolvers<void>();
  const late = Promise.withResolvers<void>();
  const events: string[] = [];
  let tries = 0;
  const { start, runtime, state, activate, retire, diagnostics } = fixture([
    plugin('a', async (ctx) => {
      const n = ++tries;
      ctx.dispose(() => {
        events.push('closed ' + n);
      });
      if (n === 1) {
        entered.resolve();
        await new Promise<void>((done) => ctx.signal.addEventListener('abort', () => done(), { once: true }));
      } else {
        ctx.dispose(async () => {
          disposing.resolve();
          await late.promise;
          events.push('late');
        });
      }
    }),
  ]);
  const starting = start();
  await entered.promise;
  activate.abort();
  await starting;
  expect(state('a')).toEqual({ kind: 'failed', code: 'activate_timeout' });
  expect(events).toEqual(['closed 1']);
  await runtime.set('a', false);
  await runtime.set('a', true);
  const stop = runtime.set('a', false);
  await disposing.promise;
  retire.abort();
  await stop;
  late.resolve();
  await runtime.set('a', true);
  await runtime.shutdown(new AbortController().signal);
  expect(state('a')).toEqual({ kind: 'blocked', by: 'hubRestart' });
  expect(events).toEqual(['closed 1', 'late']);
  expect(diagnostics.some(([, text]) => text.includes('late settlement'))).toBe(true);
});

test('the preparing and sealed context cannot mutate the kernel or attach more handlers', async () => {
  let late!: () => void;
  let handles!: () => void;
  let called = 0;
  const { start, kernel } = fixture([
    plugin('bad', (ctx) => {
      const invalid = () => {
        ctx.settings.set('missing', '', true);
      };
      expect(invalid).toThrow('not_committed');
      handles = () => {
        ctx.machines.get('x')?.stop();
      };
      expect(handles).toThrow('not_committed');
      expect(() => ctx.machines.list()).toThrow('not_committed');
      expect(() => ctx.machines.must('x')).toThrow('not_committed');
      expect(ctx.machines.states()).toEqual([]);
      expect(() => ctx.call(null!, null!, '', null!)).toThrow('not_committed');
      expect(() => ctx.open(null!, null!, '', null!)).toThrow('not_committed');
      expect(() => ctx.machines.publishAgent({ m: 'x', data: {} })).toThrow('not_committed');
      expect(() => ctx.broadcast('no')).toThrow('not_committed');
      expect(() => ctx.host.oneShot!.create()).toThrow('not_committed');
      ctx.machines.subscribe({
        agent: () => {
          called++;
        },
      });
      late = () => {
        ctx.pages.onOpen(() => {});
      };
      throw Error('fault while preparing');
    }),
  ]);
  await start();
  expect(() => late()).toThrow('registration_closed');
  expect(handles).toThrow('plugin_unavailable');
  await kernel.machines.add({ id: 'x', target: 'x', label: 'x' });
  kernel.machines.publishAgent({ m: 'x', data: {} });
  expect(called).toBe(0);
});

test('an upgrade holds retirement until the transport confirms close, rejecting late adoption', async () => {
  const route = { path: '/ws/test', method: 'GET', owner: 'backend', kind: 'ws' } as const;
  let disposed = false,
    opens = 0;
  const closing = Promise.withResolvers<void>();
  const { start, runtime } = fixture([
    {
      ...plugin('sample', (ctx) => {
        ctx.dispose(() => {
          disposed = true;
        });
        ctx.http.handle(route, (c) =>
          c.env.upgrade!(() => {
            opens++;
            return { message() {} };
          }),
        );
      }),
      declarations: () => ({ id: 'sample', routes: [route] }),
    },
  ]);
  const http = runtime.http({ guard: new Guard(), audit: memoryAudit().audit, logger: discard, machine: () => undefined });
  await start();
  let transport!: ChannelHandlers;
  let adopt!: () => ChannelHandlers;
  await http.current.app.fetch(new Request('http://localhost/ws/test'), {
    desktop: true,
    upgrade(open) {
      adopt = () => open({ buffered: 0, send() {}, close: () => closing.resolve() });
      transport = adopt();
      return new Response(null);
    },
  });
  const retiring = runtime.set('sample', false);
  await closing.promise;
  expect(disposed).toBe(false);
  adopt();
  expect(opens).toBe(1);
  transport.close!(1000, '');
  await retiring;
  expect(disposed).toBe(true);
});

test('shutdown refuses new requests without publishing a plugin removal to connected machines', async () => {
  const removed = Promise.withResolvers<void>();
  const drain = Promise.withResolvers<void>();
  const states: string[] = [];
  const { start, runtime } = fixture(
    [
      plugin('one', (ctx) =>
        ctx.dispose(async () => {
          removed.resolve();
          await drain.promise;
        }),
      ),
    ],
    undefined,
    { changed: (doc) => states.push(doc.plugins[0]!.state.kind) },
  );
  const http = runtime.http({ logger: discard, audit: memoryAudit().audit, guard: new Guard(), machine: () => undefined });
  await start();
  const original = http.current;
  const stopping = runtime.shutdown(AbortSignal.timeout(1000));
  try {
    await removed.promise;
    for (const router of [original, http.current]) {
      const res = await router.app.fetch(new Request('http://localhost/api/plugins'), { desktop: true });
      expect(res.status).toBe(503);
    }
  } finally {
    drain.resolve();
    await stopping;
  }
  expect(states.at(-1)).toBe('active');
});

test('the shutdown deadline interrupts an already queued activation, without closing its resources', async () => {
  const entered = Promise.withResolvers<void>(),
    returnLate = Promise.withResolvers<void>();
  let disposed = 0;
  const { start, runtime, state } = fixture([
    plugin('waiting', async (ctx) => {
      ctx.dispose(() => {
        disposed++;
      });
      entered.resolve();
      await returnLate.promise;
    }),
  ]);
  const starting = start();
  await entered.promise;
  const deadline = new AbortController();
  const shutdown = runtime.shutdown(deadline.signal);
  deadline.abort();
  await Promise.all([starting, shutdown]);
  returnLate.resolve();
  await runtime.idle();
  expect(disposed).toBe(0);
  expect(state('waiting')).toEqual({ kind: 'blocked', by: 'hubRestart' });
});

test('a removed machine drains its body and channel before reuse, even when the plugin stays active', async () => {
  const ws = { path: '/api/m/:id/socket', method: 'GET', owner: 'backend', kind: 'ws', guard: true } as const;
  const file = { ...ws, path: '/api/m/:id/file', kind: 'http' } as const;
  const closing = Promise.withResolvers<void>(),
    cancel = Promise.withResolvers<void>(),
    finish = Promise.withResolvers<void>();
  let opens = 0,
    forgotten = false;
  const { start, runtime, kernel, state } = fixture([
    {
      ...plugin('sample', (ctx) => {
        ctx.machines.onForget(() => {
          forgotten = true;
        });
        ctx.http.handle(ws, (c) =>
          c.env.upgrade!(() => {
            opens++;
            return { message() {} };
          }),
        );
        ctx.http.handle(
          file,
          () =>
            new Response(
              new ReadableStream({
                cancel() {
                  cancel.resolve();
                  return finish.promise;
                },
              }),
            ),
        );
      }),
      declarations: () => ({ id: 'sample', routes: [ws, file] }),
    },
  ]);
  const { machines } = kernel;
  const spec = { id: 'ssh', label: 'host', target: 'box' };
  await machines.add(spec);
  const http = runtime.http(
    { guard: new Guard(), audit: memoryAudit().audit, logger: discard, machine: (id) => machines.get(id) },
    machines,
  );
  await start();
  let adopt!: () => ChannelHandlers;
  await http.current.app.request(
    '/api/m/ssh/socket',
    {},
    {
      desktop: true,
      upgrade(open) {
        adopt = () => open({ send() {}, buffered: 0, close: () => closing.resolve() });
        return new Response(null);
      },
    },
  );
  const live = adopt();
  const body = await http.current.app.request('/api/m/ssh/file', {}, { desktop: true });
  const read = body.arrayBuffer().catch(() => undefined);
  const retiring = machines.remove(spec.id);
  await Promise.all([cancel.promise, closing.promise]);
  expect(forgotten).toBe(false);
  live.close!(1000, '');
  await Promise.resolve();
  expect(forgotten).toBe(false);
  finish.resolve();
  await Promise.all([retiring, read]);
  expect(forgotten).toBe(true);
  await machines.add(spec);
  adopt();
  expect(opens).toBe(1);
  expect(state('sample').kind).toBe('active');
});

test('initial boot batches publish and HTTP rebuilds once while post-boot switches and changes keep per-plugin updates', async () => {
  const docs: PluginsDocument[] = [];
  const routeA = { path: '/api/p/a', method: 'GET', kind: 'http', owner: 'backend' } as const;
  const routeB = { path: '/api/p/b', method: 'GET', kind: 'http', owner: 'backend' } as const;
  const routeC = { path: '/api/p/c', method: 'GET', kind: 'http', owner: 'backend' } as const;
  const { start, runtime, state } = fixture(
    [
      {
        ...plugin('a', (ctx) => ctx.http.handle(routeA, (c) => c.text('a'))),
        declarations: () => ({ id: 'a', routes: [routeA] }),
      },
      {
        ...plugin('b', (ctx) => ctx.http.handle(routeB, (c) => c.text('b')), { requires: ['a'] }),
        declarations: () => ({ id: 'b', routes: [routeB] }),
      },
    ],
    undefined,
    { changed: (doc) => docs.push(doc) },
  );
  const http = runtime.http({ guard: new Guard(), audit: memoryAudit().audit, logger: discard, machine: () => undefined });
  await start();
  // Initial empty-catalog boot emits exactly one publish after both levels activate.
  expect(docs).toHaveLength(1);
  expect(docs[0]!.plugins.map((p) => [p.id, p.state.kind])).toEqual([
    ['a', 'active'],
    ['b', 'active'],
  ]);
  expect(await (await http.current.app.request('/api/p/a', {}, { desktop: true })).text()).toBe('a');
  expect(await (await http.current.app.request('/api/p/b', {}, { desktop: true })).text()).toBe('b');

  // Post-boot change is never batched (publishes install, activating, active, reconcile).
  const beforeChange = docs.length;
  await runtime.change({
    add: [
      {
        ...plugin('c', (ctx) => ctx.http.handle(routeC, (c) => c.text('c'))),
        declarations: () => ({ id: 'c', routes: [routeC] }),
      },
    ],
  });
  expect(docs.length - beforeChange).toBeGreaterThan(1);
  expect(state('c').kind).toBe('active');
  expect(await (await http.current.app.request('/api/p/c', {}, { desktop: true })).text()).toBe('c');

  // Post-boot hot switch emits intermediate states as well.
  const beforeSwitch = docs.length;
  await runtime.set('c', false);
  expect(docs.length - beforeSwitch).toBeGreaterThan(1);
  expect((await http.current.app.request('/api/p/c', {}, { desktop: true })).status).toBe(404);
});

test('same-level plugins prepare concurrently and commit sequentially in deterministic catalog order before the next level', async () => {
  const tokenA: ServiceToken<string> = { id: 'a.api', pluginId: 'a' };
  const tokenB: ServiceToken<string> = { id: 'b.api', pluginId: 'b' };
  const bothEntered = Promise.withResolvers<void>();
  const releaseA = Promise.withResolvers<void>();
  const events: string[] = [];
  const seqs = new Map<string, number>();
  let entered = 0;
  const markEntered = () => {
    if (++entered === 2) bothEntered.resolve();
  };
  const { start, runtime } = fixture([
    {
      manifest: { id: 'a', order: 1, hub: { provides: ['api'] } },
      declarations: () => ({ id: 'a', routes: [] }),
      load: async () => ({
        async activate(ctx) {
          seqs.set('a', ctx.activation.seq);
          events.push('prepare:a:start');
          markEntered();
          await bothEntered.promise;
          await releaseA.promise;
          ctx.provide(tokenA, 'from-a');
          ctx.start(async () => {
            events.push('commit:a');
          });
          events.push('prepare:a:end');
        },
      }),
    },
    {
      manifest: { id: 'b', order: 2, hub: { provides: ['api'] } },
      declarations: () => ({ id: 'b', routes: [] }),
      load: async () => ({
        async activate(ctx) {
          seqs.set('b', ctx.activation.seq);
          events.push('prepare:b:start');
          markEntered();
          await bothEntered.promise;
          ctx.provide(tokenB, 'from-b');
          ctx.start(async () => {
            events.push('commit:b');
          });
          events.push('prepare:b:end');
          // Let b finish preparing before releasing a so out-of-order prepare completion is exercised.
          releaseA.resolve();
        },
      }),
    },
    {
      manifest: { id: 'c', order: 0, hub: { requires: ['a', 'b'] } },
      declarations: () => ({ id: 'c', routes: [] }),
      load: async () => ({
        activate(ctx) {
          seqs.set('c', ctx.activation.seq);
          events.push('prepare:c:' + ctx.required(tokenA) + '+' + ctx.required(tokenB));
          ctx.start(async () => {
            events.push('commit:c');
          });
        },
      }),
    },
  ]);
  const observed: string[] = [];
  const offA = runtime.optional(tokenA).subscribe((v) => {
    if (v) observed.push('obs:' + v);
  });
  const offB = runtime.optional(tokenB).subscribe((v) => {
    if (v) observed.push('obs:' + v);
  });
  await start();
  offA();
  offB();
  // Both level-0 plugins started preparing before either finished.
  expect(events.slice(0, 2)).toEqual(['prepare:a:start', 'prepare:b:start']);
  // b finished preparing before a, yet Phase 2 commits and observer notifications run in catalog order (a then b) before c prepares.
  expect(events.indexOf('prepare:b:end')).toBeLessThan(events.indexOf('prepare:a:end'));
  expect(events.slice(4)).toEqual(['commit:a', 'commit:b', 'prepare:c:from-a+from-b', 'commit:c']);
  expect(observed).toEqual(['obs:from-a', 'obs:from-b']);
  expect(seqs.get('a')!).toBeLessThan(seqs.get('b')!);
  expect(seqs.get('b')!).toBeLessThan(seqs.get('c')!);
});

test('ExtensionHost coalesces concurrent level-0 activations behind one Session per generation including after peer loss', async () => {
  const entries: CatalogEntry[] = [];
  const moduleList: Array<[string, { readonly id: string; load(): Promise<ReturnType<typeof defineExtensionPlugin>> }]> = [];
  for (const [idx, id] of ['exta', 'extb', 'extc'].entries()) {
    const manifest = { id, order: idx, operation: 'hub', hub: { host: 'extension' } } as const;
    const info = declareHub(manifest, { routes: [{ method: 'GET', path: '/api/p/' + id }] });
    entries.push({ manifest, declarations: () => info, extension: id });
    moduleList.push([
      id,
      {
        id,
        load: async () =>
          defineExtensionPlugin(manifest, info, (ctx) => {
            ctx.http.api.get('/', (c) => c.json({ id }));
          }),
      },
    ]);
  }
  const modules: ExtensionModules = new Map(moduleList);
  const baseHost = testExtensionHost(modules);
  let spawns = 0;
  let releaseExit: (() => void) | undefined;
  let latestChild: ReturnType<ExtensionHostProvider['spawn']> | undefined;
  const secondSpawned = Promise.withResolvers<void>();
  const host: ExtensionHostProvider = {
    supports: baseHost.supports,
    spawn(log) {
      spawns++;
      if (spawns === 2) secondSpawned.resolve();
      const inner = baseHost.spawn(log);
      const exitGate = Promise.withResolvers<void>();
      let killCalled = false;
      const wrapped: ReturnType<ExtensionHostProvider['spawn']> = {
        port: inner.port,
        exited: inner.exited.then(() => (killCalled ? exitGate.promise : undefined)),
        kill() {
          killCalled = true;
          inner.kill();
        },
      };
      releaseExit = exitGate.resolve;
      latestChild = wrapped;
      return wrapped;
    },
  };
  const { start, runtime, state } = fixture(entries, undefined, { extensionHost: host });
  const http = runtime.http({ guard: new Guard(), audit: memoryAudit().audit, logger: discard, machine: () => undefined });
  try {
    await start();
    expect(spawns).toBe(1);
    for (const id of ['exta', 'extb', 'extc']) {
      expect(state(id).kind).toBe('active');
      expect(await (await http.current.app.request('/api/p/' + id, {}, { desktop: true })).json()).toEqual({ id });
    }

    // Kill the child with an async exit delay, then verify all 3 plugins recover into ONE new Session (2 spawns total, not 4).
    const releaseFirst = releaseExit!;
    latestChild!.kill();
    releaseFirst();
    await secondSpawned.promise;
    await runtime.idle();
    expect(spawns).toBe(2);
    for (const id of ['exta', 'extb', 'extc']) {
      expect(state(id).kind).toBe('active');
      expect(await (await http.current.app.request('/api/p/' + id, {}, { desktop: true })).json()).toEqual({ id });
    }
  } finally {
    releaseExit?.();
    await runtime.shutdown(AbortSignal.timeout(2000));
  }
});

function rpcPair(
  hostHandlers: Partial<Handlers<HostControl>>,
  onClose?: () => void,
): { workspace: Supervisor; host: RpcPeer<WorkspaceControl, HostControl, ServiceEvent, never> } {
  let wsRecv: ((chunk: Uint8Array) => void) | undefined;
  let wsClosed: (() => void) | undefined;
  let hostRecv: ((chunk: Uint8Array) => void) | undefined;
  let hostClosed: (() => void) | undefined;
  let closed = false;
  const end = () => {
    if (closed) return;
    closed = true;
    wsClosed?.();
    hostClosed?.();
    onClose?.();
  };
  const wsPort: BinaryPort = {
    listen(recv, onEnd) {
      wsRecv = recv;
      wsClosed = onEnd;
    },
    send(chunk) {
      queueMicrotask(() => {
        if (!closed) hostRecv?.(chunk);
      });
    },
    close: end,
  };
  const hostPort: BinaryPort = {
    listen(recv, onEnd) {
      hostRecv = recv;
      hostClosed = onEnd;
    },
    send(chunk) {
      queueMicrotask(() => {
        if (!closed) wsRecv?.(chunk);
      });
    },
    close: end,
  };
  const defaultHandlers: Handlers<HostControl> = {
    loopback: () => ({ value: null }),
    catalog: () => ({ value: null }),
    claim: () => ({ value: { highest: 0 } }),
    ready: () => ({ value: null }),
    stdout: () => ({ value: null }),
    rtc: () => ({ value: null }),
    machine: () => ({ value: null }),
    net: () => ({ value: null }),
    ...hostHandlers,
  };
  const workspace: Supervisor = new RpcPeer(
    wsPort,
    {
      network: (ev, { bytes }) => network!.receive(ev, bytes),
    },
    {
      event: (ev) => network?.event(ev),
    },
  );
  const host = new RpcPeer<WorkspaceControl, HostControl, ServiceEvent, never>(hostPort, defaultHandlers);
  return { workspace, host };
}

test('catalog registers only routes and forward without dispatch, survives withdraw failures, and retires cleanly if closed during register', async () => {
  const catalogOps: Array<HostControl['catalog']['input']> = [];
  let failWithdraw = false;
  let blockRegister: PromiseWithResolvers<void> | undefined;
  let registerStarted: PromiseWithResolvers<void> | undefined;
  let peerClosed = false;
  const { workspace, host } = rpcPair(
    {
      async catalog(cmd) {
        catalogOps.push(cmd);
        if (cmd.op === 'register' && blockRegister) {
          registerStarted?.resolve();
          await blockRegister.promise;
        }
        if (cmd.op === 'withdraw' && failWithdraw) throw new RpcError('rpc_busy');
        return { value: null };
      },
    },
    () => {
      peerClosed = true;
    },
  );
  bindNetwork(workspace);
  try {
    let pageReceived = 0;
    const pageHandled = Promise.withResolvers<void>();
    let disposed = 0;
    const manifest1 = { id: 'sample', order: 1, operation: 'hub', hub: {} } as const;
    const entry: CatalogEntry = {
      manifest: manifest1,
      declarations: () =>
        declareHub(manifest1, {
          routes: [{ method: 'GET', path: '/api/p/sample' }],
          wsEvents: [{ direction: 'in', type: 'sample.ping' }],
          agentOps: ['sample.op'],
          forward: true,
        }),
      load: async () => ({
        activate(ctx) {
          ctx.http.api.get('/', (c) => c.json({ ok: true }));
          ctx.pages.on('sample.ping', () => {
            pageReceived++;
            pageHandled.resolve();
          });
          ctx.agentStream('sample.op', async () => {});
          ctx.forward(async () => {
            throw Error('unused');
          });
          ctx.dispose(() => {
            disposed++;
          });
        },
      }),
    };
    const { start, runtime, state, kernel, diagnostics } = fixture([entry]);
    await start();
    expect(state('sample').kind).toBe('active');
    expect(catalogOps).toHaveLength(1);
    expect(catalogOps[0]).toEqual({
      op: 'register',
      binding: { plugin: 'sample', generation: 1, seq: 1 },
      endpoints: [{ kind: 'route', method: 'GET', path: '/api/p/sample' }, { kind: 'forward' }],
    });

    // Inbound page events never emit a catalog dispatch RPC.
    const pair = channelPair();
    pair.a.adopt((ch) => kernel.pages.connect(ch, { client: 'remote', who: {} }));
    pair.b.send(JSON.stringify({ t: 'sample.ping' }));
    await pageHandled.promise;
    expect(pageReceived).toBe(1);
    expect(catalogOps).toHaveLength(1);
    pair.b.close();

    // A failing catalog withdraw must not wedge the plugin in 'retiring',
    // and rpc_busy closes the peer via checkRelease.
    failWithdraw = true;
    await runtime.set('sample', false);
    expect(state('sample')).toEqual({ kind: 'off' });
    expect(disposed).toBe(1);
    expect(peerClosed).toBe(true);
    expect(diagnostics.some(([id, msg]) => id === 'sample' && msg.includes('rpc_busy'))).toBe(true);

    // Shutdown while register is in flight withdraws and transitions to 'off', not 'failed'.
    const pair2 = rpcPair({
      async catalog(cmd) {
        catalogOps.push(cmd);
        if (cmd.op === 'register' && blockRegister) {
          registerStarted?.resolve();
          await blockRegister.promise;
        }
        return { value: null };
      },
    });
    bindNetwork(pair2.workspace);
    try {
      catalogOps.length = 0;
      blockRegister = Promise.withResolvers<void>();
      registerStarted = Promise.withResolvers<void>();
      let disposed2 = 0;
      const manifest2 = { id: 'closing', order: 1, operation: 'hub', hub: {} } as const;
      const entry2: CatalogEntry = {
        manifest: manifest2,
        declarations: () => declareHub(manifest2, { routes: [{ method: 'GET', path: '/api/p/closing' }] }),
        load: async () => ({
          activate(ctx) {
            ctx.http.api.get('/', (c) => c.json({ ok: true }));
            ctx.dispose(() => {
              disposed2++;
            });
          },
        }),
      };
      const f2 = fixture([entry2]);
      const starting = f2.start();
      await registerStarted.promise;
      const stopping = f2.runtime.shutdown(AbortSignal.timeout(2000));
      blockRegister.resolve();
      await Promise.all([starting, stopping]);
      expect(f2.state('closing')).toEqual({ kind: 'off' });
      expect(disposed2).toBe(1);
      expect(catalogOps.map((c) => c.op)).toEqual(['register', 'withdraw']);
    } finally {
      pair2.workspace.close();
      pair2.host.close();
    }
  } finally {
    workspace.close();
    host.close();
    bindNetwork(undefined);
  }
});
