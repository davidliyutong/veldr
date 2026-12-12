import { afterEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { Op, readLine, type Reply } from '#shared/proto/agentproto/index.ts';
import { channelPair, type Message } from './channel.ts';
import { defineFeature, type FeatureContext } from './feature.ts';
import { Fail } from './fail.ts';
import { jsonBody } from './http/app.ts';
import { agentDialer, localSpec, running, sshSpec, testHub, testMachines, waitFor } from './testing.ts';

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const s of stops.splice(0)) await s();
});

/** A feature whose routes answer their names under /api, as several
 * features' routes share that prefix. */
const apiFeature = (id: string, extra: Partial<Parameters<typeof defineFeature>[0]> = {}) =>
  defineFeature({
    id,
    ...extra,
    setup(ctx) {
      ctx.route('/api').get(`/${id}`, (c) => c.json({ id }));
      ctx.route('/api/m/:id').get(`/${id}`, (c) => c.json({ id, machine: c.var.machine.id }));
      ctx.api.get('/', (c) => c.json({ id, own: true }));
      ctx.machineApi.get('/x', (c) => c.json({ id, machine: c.var.machine.id }));
    },
  });

const json = async (res: Response) => [res.status, await res.json()] as const;

describe('features', () => {
  // A toggleable feature's routes answer 404 plugin_disabled while it is
  // off, under its own prefixes and under prefixes it shares; the routes of
  // other features under the same prefix are not affected. A feature that
  // is always on has no switch.
  test('the switch of a feature reaches its routes only', async () => {
    const t = testHub({
      features: [apiFeature('a'), apiFeature('b', { toggle: false }), apiFeature('c'), apiFeature('d', { toggle: 'custom.d' })],
      settings: { 'plugins.a.enabled': false, 'plugins.c.enabled': true, 'custom.d': true },
    });
    expect(await json(await t.request('GET', '/api/a'))).toEqual([404, { error: 'plugin_disabled', message: 'plugin_disabled' }]);
    expect(await json(await t.request('GET', '/api/p/a'))).toEqual([404, { error: 'plugin_disabled', message: 'plugin_disabled' }]);
    expect((await t.request('GET', '/api/m/local/a')).status).toBe(404);
    expect((await t.request('GET', '/api/m/local/p/a/x')).status).toBe(404);
    expect(await json(await t.request('GET', '/api/b'))).toEqual([200, { id: 'b' }]);
    expect(await json(await t.request('GET', '/api/c'))).toEqual([200, { id: 'c' }]);
    expect(await json(await t.request('GET', '/api/d'))).toEqual([200, { id: 'd' }]);
    expect(await json(await t.request('GET', '/api/p/c'))).toEqual([200, { id: 'c', own: true }]);
    expect(await json(await t.request('GET', '/api/m/local/b'))).toEqual([200, { id: 'b', machine: 'local' }]);
    expect(await json(await t.request('GET', '/api/m/local/p/c/x'))).toEqual([200, { id: 'c', machine: 'local' }]);
    // The machine of the path: unknown ones are not found.
    expect(await json(await t.request('GET', '/api/m/nope/b'))).toEqual([404, { error: 'unknown', message: 'unknown machine' }]);
    expect(await json(await t.request('GET', '/api/m/nope/p/c/x'))).toEqual([404, { error: 'unknown', message: 'unknown machine' }]);
    // Switched at runtime.
    t.settings['plugins.a.enabled'] = true;
    t.settings['plugins.c.enabled'] = false;
    t.settings['custom.d'] = false;
    expect(await json(await t.request('GET', '/api/a'))).toEqual([200, { id: 'a' }]);
    expect((await t.request('GET', '/api/c')).status).toBe(404);
    expect((await t.request('GET', '/api/d')).status).toBe(404);
    expect((await t.request('GET', '/api/b')).status).toBe(200);
    // No route: not_found, as JSON.
    expect(await json(await t.request('GET', '/api/none'))).toEqual([404, { error: 'not_found', message: 'no route for GET /api/none' }]);
  });

  // A route of one feature that would take the requests of another's (a
  // middleware or a wildcard under a shared prefix, the same route twice)
  // is refused when the hub is made: its gate and middleware would run
  // before the other's handler. Under a prefix of its own a feature's
  // middleware reaches its own routes only.
  test('routes of features do not overlap', async () => {
    const b = defineFeature({ id: 'b', toggle: false, setup: (ctx) => void ctx.route('/api').get('/b', (c) => c.text('b')) });
    const cases: Array<[string, (ctx: FeatureContext) => void, string]> = [
      [
        'use',
        (ctx) => void ctx.route('/api').use(async (_c, next) => next()),
        'feature a: ALL /api/* takes the requests of GET /api/b of feature b',
      ],
      [
        'all',
        (ctx) => void ctx.route('/api').all('/*', (c) => c.text('a')),
        'feature a: ALL /api/* takes the requests of GET /api/b of feature b',
      ],
      [
        'same',
        (ctx) => void ctx.route('/api').get('/b', (c) => c.text('a')),
        'feature a: GET /api/b takes the requests of GET /api/b of feature b',
      ],
      [
        'param',
        (ctx) => void ctx.route('/api').get('/:x', (c) => c.text('a')),
        'feature a: GET /api/:x takes the requests of GET /api/b of feature b',
      ],
    ];
    for (const [, setup, want] of cases) {
      const a = defineFeature({ id: 'a', setup });
      expect(() => testHub({ features: [a, b] })).toThrow(want);
    }
    // Other methods, other paths and the features' own prefixes are fine.
    const seen: string[] = [];
    const a = defineFeature({
      id: 'a',
      setup(ctx) {
        ctx.route('/api').post('/b', (c) => c.text('a'));
        ctx.route('/api').get('/b/c', (c) => c.text('a'));
        ctx.api.use(async (c, next) => {
          seen.push(c.req.path);
          await next();
        });
        ctx.api.get('/x', (c) => c.text('x'));
      },
    });
    const t = testHub({ features: [a, b], settings: { 'plugins.a.enabled': false } });
    expect((await t.request('GET', '/api/b')).status).toBe(200);
    expect((await t.request('GET', '/api/p/a/x')).status).toBe(404);
    t.settings['plugins.a.enabled'] = true;
    expect(await (await t.request('GET', '/api/p/a/x')).text()).toBe('x');
    expect(await (await t.request('GET', '/api/b')).text()).toBe('b');
    expect(seen).toEqual(['/api/p/a/x']);
  });

  test('enabledFor', () => {
    let ctx!: FeatureContext;
    const t = testHub({
      features: [defineFeature({ id: 'vs', setup: (c) => void (ctx = c) })],
      settings: { 'plugins.vs.enabled': true },
    });
    expect([ctx.enabledFor('desktop'), ctx.enabledFor('remote')]).toEqual([true, true]);
    t.settings['plugins.vs.enabled'] = false;
    expect([ctx.enabledFor('desktop'), ctx.enabledFor('remote')]).toEqual([false, false]);
  });

  // Two features may not serve the same agent op.
  test('agent ops are served once', () => {
    const f = (id: string) => defineFeature({ id, setup: (ctx) => ctx.agentStream('x.op', () => {}) });
    expect(() => testHub({ features: [f('a'), f('b')] })).toThrow('agent op x.op is served by a already');
  });
});

describe('mutating routes', () => {
  // A route that changes state is audited as <audit prefix>.<event> once it
  // answered: the feature (for one that can be off), the machine and the
  // path's parameters, what the handler named, the status, and the error's
  // code when it failed; a handler may name another event.
  const feature = (o: { toggle?: false; audit?: string }) =>
    defineFeature({
      id: 'thing',
      ...o,
      setup(ctx) {
        const one = ctx.route('/api/m/:id/things/:name');
        one.put('/', ctx.mutating('put'), jsonBody(z.object({ v: z.number() })), (c) => {
          c.var.audit.v = c.req.valid('json').v;
          if (c.req.valid('json').v < 0) throw new Fail('negative', 422, 'below zero');
          if (c.req.valid('json').v === 0) c.set('event', 'clear');
          return c.json({ ok: true });
        });
        one.delete('/', ctx.mutating(), (c) => c.json({ error: 'busy' }, 409));
        ctx.api.post('/plain', ctx.mutating('plain'), (c) => c.text('no', 500));
        ctx.api.post('/crash', ctx.mutating('crash'), () => {
          throw new Error('boom');
        });
        ctx.api.post('/w', ctx.writable, (c) => c.json({ ok: true }));
      },
    });

  test('audit records', async () => {
    const t = testHub({ features: [feature({ audit: 'stuff' })], settings: { 'plugins.thing.enabled': true } });
    const put = (v: string) => t.request('PUT', '/api/m/local/things/n1', { body: v });
    expect((await put('{"v":1}')).status).toBe(200);
    expect((await put('{"v":0}')).status).toBe(200);
    expect(await json(await put('{"v":-1}'))).toEqual([422, { error: 'negative', message: 'below zero' }]);
    expect((await put('{"v":"x"}')).status).toBe(400);
    expect((await t.request('DELETE', '/api/m/local/things/n2')).status).toBe(409);
    expect((await t.request('POST', '/api/p/thing/plain')).status).toBe(500);
    expect(await json(await t.request('POST', '/api/p/thing/crash'))).toEqual([500, { error: 'failed', message: 'boom' }]);
    // A refused request is not the route's event.
    expect((await t.request('PUT', '/api/m/nope/things/n1', { body: '{"v":1}' })).status).toBe(404);
    t.settings['plugins.thing.enabled'] = false;
    expect((await put('{"v":1}')).status).toBe(404);

    const recs = t.audit.records().map(({ time, ...r }) => (expect(typeof time).toBe('string'), r));
    const base = { remote: '127.0.0.1', plugin: 'thing', machine: 'local', name: 'n1' };
    expect(recs).toEqual([
      { ...base, event: 'stuff.put', v: 1, status: 200 },
      { ...base, event: 'stuff.clear', v: 0, status: 200 },
      { ...base, event: 'stuff.put', v: -1, status: 422, error: 'negative' },
      { ...base, event: 'stuff.put', status: 400, error: 'bad_request' },
      { ...base, event: 'stuff', name: 'n2', status: 409, error: 'busy' },
      { remote: '127.0.0.1', plugin: 'thing', event: 'stuff.plain', status: 500, error: 'failed' },
      { remote: '127.0.0.1', plugin: 'thing', event: 'stuff.crash', status: 500, error: 'failed' },
    ]);
  });

  // A feature that is always on has no plugin field; its id is the prefix
  // without an audit prefix of its own.
  test('a feature that is always on', async () => {
    const t = testHub({ features: [feature({ toggle: false })] });
    expect((await t.request('PUT', '/api/m/local/things/n1', { body: '{"v":1}' })).status).toBe(200);
    const { time: _, ...rec } = t.audit.records()[0];
    expect(rec).toEqual({ remote: '127.0.0.1', event: 'thing.put', machine: 'local', name: 'n1', v: 1, status: 200 });
  });

  // For a viewer (a user below operate) both refuse, before the body is
  // read, and nothing is audited, on the routes of an operation a viewer
  // may use (the chats'). A route of another operation, or of none, access
  // refuses a viewer before them, audited as denied.access.
  test('a viewer', async () => {
    const chat = defineFeature({
      id: 'chat',
      setup(ctx) {
        ctx.machineApi.put('/things/:name', ctx.mutating('put'), jsonBody(z.object({ v: z.number() })), (c) => c.json({ ok: true }));
        ctx.api.post('/w', ctx.writable, (c) => c.json({ ok: true }));
      },
    });
    const t = testHub({ features: [chat], settings: { 'plugins.chat.enabled': true }, level: 'view' });
    expect(await json(await t.request('PUT', '/api/m/local/p/chat/things/n1', { body: '{' }))).toEqual([
      403,
      { error: 'forbidden', message: 'not allowed' },
    ]);
    expect(await json(await t.request('POST', '/api/p/chat/w'))).toEqual([403, { error: 'forbidden', message: 'not allowed' }]);
    expect(t.audit.lines).toEqual([]);

    const other = testHub({ features: [feature({})], settings: { 'plugins.thing.enabled': true }, level: 'view' });
    expect(await json(await other.request('PUT', '/api/m/local/things/n1', { body: '{' }))).toEqual([
      403,
      { error: 'forbidden', message: 'not allowed' },
    ]);
    expect(await json(await other.request('POST', '/api/p/thing/w'))).toEqual([403, { error: 'forbidden', message: 'not allowed' }]);
    expect(other.audit.records().map((r) => [r.event, r.path])).toEqual([
      ['denied.access', '/api/m/local/things/n1'],
      ['denied.access', '/api/p/thing/w'],
    ]);
  });

  // Who did it: authenticated Peer.user only (HTTP proxy headers are ignored).
  test('who', async () => {
    const t = testHub({ features: [feature({ toggle: false })] });
    await t.request('PUT', '/api/m/local/things/n1', {
      body: '{"v":1}',
      user: 'ann',
      headers: { 'X-Forwarded-For': '10.1.1.1', 'Tailscale-User-Login': 'spoofed', 'Remote-User': 'spoofed' },
      host: 'localhost:7780',
    });
    const r = t.audit.records()[0];
    expect([r.remote, r.user]).toEqual(['127.0.0.1', 'ann']);

    const noUser = testHub({ features: [feature({ toggle: false })] });
    await noUser.request('PUT', '/api/m/local/things/n1', {
      body: '{"v":1}',
      headers: { 'X-Forwarded-For': '10.1.1.1', 'Remote-User': 'ann' },
      host: 'localhost:7780',
    });
    const r2 = noUser.audit.records()[0];
    expect([r2.remote, r2.user]).toEqual(['127.0.0.1', undefined]);
  });
});

describe('agent streams', () => {
  // The streams agents open towards the hub go to the feature that serves
  // their op, while it is on for any client; otherwise they are refused.
  test('dispatched by op', async () => {
    const got: Array<[string, string]> = [];
    const f = defineFeature({
      id: 'vault',
      setup(ctx) {
        ctx.agentStream('vault.get', (m, conn, h) => {
          got.push([m.id, h.op]);
          void conn.stream.end(JSON.stringify({ ok: true }) + '\n');
        });
      },
    });
    const dial = agentDialer();
    const machines = testMachines([sshSpec('x')], { dial });
    const t = testHub({ features: [f], machines, settings: { 'plugins.vault.enabled': true } });
    stops.push(running(t.hub.machines));
    await waitFor('ready', () => machines.get('x')!.ready);
    const agent = dial.agents[0];
    const ask = async (op: string) => readLine<Reply>((await agent.open({ op: op as never })).reader);

    expect(await ask('vault.get')).toEqual({ ok: true });
    expect(got).toEqual([['x', 'vault.get']]);
    expect(await ask('nobody.op')).toEqual({ ok: false, error: 'unsupported op' });
    t.settings['plugins.vault.enabled'] = false;
    expect(await ask('vault.get')).toEqual({ ok: false, error: 'plugin is off', code: 'plugin_disabled' });
    expect(got.length).toBe(1);
    // Still the node's own op.
    expect(await ask(Op.NodeDrain)).toEqual({ ok: true });
  });
});

describe('the rest of the context', () => {
  // broadcast reaches every page as a plugin message; forget runs every
  // feature's onForget, whatever fails; services run until the hub stops.
  test('broadcast, forget, services', async () => {
    const forgotten: string[] = [];
    let ctx!: FeatureContext;
    let serviceStarted = false;
    let serviceEnded = false;
    const f = defineFeature({
      id: 'p',
      setup(c) {
        ctx = c;
        c.onForget(() => {
          throw new Error('one fails');
        });
        c.onForget((id) => void forgotten.push(id));
        c.service('loop', async (signal) => {
          serviceStarted = true;
          await new Promise((r) => signal.addEventListener('abort', r, { once: true }));
          serviceEnded = true;
        });
        c.service('fails', async () => {
          throw new Error('at once');
        });
      },
    });
    const t = testHub({ features: [f], machines: testMachines([localSpec()]) });
    const { a, b } = channelPair();
    const received: Message[] = [];
    a.adopt((ch) => t.hub.pages.connect(ch, { client: 'remote', level: 'admin', who: {} }));
    b.adopt(() => ({ message: (m) => void received.push(m) }));
    ctx.broadcast({ hello: 1 }, 'm1');
    ctx.broadcast('two');
    await waitFor('broadcasts', () => received.length === 2);
    expect(received.map((m) => JSON.parse(m as string))).toEqual([
      { t: 'plugin', plugin: 'p', m: 'm1', data: { hello: 1 } },
      { t: 'plugin', plugin: 'p', m: '', data: 'two' },
    ]);
    ctx.forget('gone');
    t.hub.forget('gone2');
    expect(forgotten).toEqual(['gone', 'gone2']);

    const stop = running(t.hub);
    await waitFor('service started', () => serviceStarted);
    expect(serviceEnded).toBe(false);
    await stop();
    expect(serviceEnded).toBe(true);
  });

  test('onEnabledChange tracks transitions, ignores always-on features, and cleans up on unsubscribe and shutdown', async () => {
    const eventsA: boolean[] = [];
    const eventsB: boolean[] = [];
    const eventsCustom: boolean[] = [];
    const eventsAlwaysOn: boolean[] = [];
    let unsubA!: () => void;

    const fA = defineFeature({
      id: 'fa',
      setup(ctx) {
        unsubA = ctx.onEnabledChange((on) => void eventsA.push(on));
        ctx.onEnabledChange(() => {
          throw new Error('listener boom');
        });
        ctx.onEnabledChange((on) => void eventsB.push(on));
      },
    });
    const fCustom = defineFeature({
      id: 'fc',
      toggle: 'custom.fc',
      setup(ctx) {
        ctx.onEnabledChange((on) => void eventsCustom.push(on));
      },
    });
    const fAlways = defineFeature({
      id: 'fw',
      toggle: false,
      setup(ctx) {
        ctx.onEnabledChange((on) => void eventsAlwaysOn.push(on));
      },
    });

    const t = testHub({
      features: [fA, fCustom, fAlways],
      settings: { 'plugins.fa.enabled': false, 'custom.fc': true },
    });

    // Unrelated setting changes and no-op writes do not fire.
    t.setSetting('unrelated.key', true);
    t.setSetting('plugins.fa.enabled', false);
    expect(eventsA).toEqual([]);
    expect(eventsB).toEqual([]);
    expect(eventsCustom).toEqual([]);
    expect(eventsAlwaysOn).toEqual([]);

    // Transition false -> true -> false fires both listeners even when one throws.
    t.setSetting('plugins.fa.enabled', true);
    t.setSetting('plugins.fa.enabled', false);
    t.setSetting('custom.fc', false);
    expect(eventsA).toEqual([true, false]);
    expect(eventsB).toEqual([true, false]);
    expect(eventsCustom).toEqual([false]);
    expect(eventsAlwaysOn).toEqual([]);

    // Unsubscribing stops delivery for that listener only.
    unsubA();
    unsubA();
    t.setSetting('plugins.fa.enabled', true);
    expect(eventsA).toEqual([true, false]);
    expect(eventsB).toEqual([true, false, true]);

    // Hub shutdown cleans up remaining listeners.
    const stop = running(t.hub);
    await flush();
    await stop();
    t.setSetting('plugins.fa.enabled', false);
    t.setSetting('custom.fc', true);
    expect(eventsB).toEqual([true, false, true]);
    expect(eventsCustom).toEqual([false]);
  });

  test('service with whileEnabled waits when disabled, aborts cleanly on disable, respawns on re-enable, and stops on hub abort', async () => {
    const timeline: string[] = [];
    const signals: AbortSignal[] = [];
    let releaseCleanup: (() => void) | undefined;
    let alwaysRunning = false;

    const fToggle = defineFeature({
      id: 'worker',
      setup(ctx) {
        ctx.service(
          'gated',
          async (signal) => {
            const runId = signals.length + 1;
            signals.push(signal);
            timeline.push(`start:${runId}`);
            await new Promise<void>((resolve) => {
              if (signal.aborted) return resolve();
              signal.addEventListener('abort', () => resolve(), { once: true });
            });
            timeline.push(`aborted:${runId}`);
            // On run 1, pause cleanup so we can verify re-enable waits for clean shutdown.
            if (runId === 1) {
              await new Promise<void>((resolve) => {
                releaseCleanup = resolve;
              });
            }
            timeline.push(`stopped:${runId}`);
          },
          { whileEnabled: true },
        );
        // Default service (without whileEnabled) still runs even while feature starts disabled.
        ctx.service('always', async (signal) => {
          alwaysRunning = true;
          await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
          alwaysRunning = false;
        });
      },
    });

    const t = testHub({
      features: [fToggle],
      settings: { 'plugins.worker.enabled': false },
    });

    // 1. Starts disabled: gated service must NOT start, while default service runs.
    const stop = running(t.hub);
    await waitFor('default service started', () => alwaysRunning);
    await flush();
    expect(timeline).toEqual([]);
    expect(signals).toHaveLength(0);

    // 2. Enable: gated service spawns run 1 with an active signal.
    t.setSetting('plugins.worker.enabled', true);
    await waitFor('run 1 started', () => timeline.includes('start:1'));
    expect(signals[0]!.aborted).toBe(false);

    // 3. Disable: child signal aborts and waits for async cleanup; rapid re-enable
    //    during cleanup must NOT overlap run 2 until run 1 finishes stopping.
    t.setSetting('plugins.worker.enabled', false);
    await waitFor('run 1 aborted', () => timeline.includes('aborted:1'));
    expect(signals[0]!.aborted).toBe(true);
    expect(timeline).toEqual(['start:1', 'aborted:1']);

    // Toggle back on BEFORE run 1 finishes its cleanup.
    t.setSetting('plugins.worker.enabled', true);
    await flush();
    expect(timeline).toEqual(['start:1', 'aborted:1']);

    // Finish run 1 cleanup -> run 2 spawns immediately with a fresh AbortController.
    releaseCleanup!();
    await waitFor('run 2 started', () => timeline.includes('start:2'));
    expect(timeline).toEqual(['start:1', 'aborted:1', 'stopped:1', 'start:2']);
    expect(signals[1]).not.toBe(signals[0]);
    expect(signals[1]!.aborted).toBe(false);

    // 4. Disable cleanly again, then re-enable (run 3) and test hub abort.
    t.setSetting('plugins.worker.enabled', false);
    await waitFor('run 2 stopped', () => timeline.includes('stopped:2'));
    t.setSetting('plugins.worker.enabled', true);
    await waitFor('run 3 started', () => timeline.includes('start:3'));
    expect(signals[2]!.aborted).toBe(false);

    // 5. Hub abort aborts active run 3 and awaits its clean shutdown before stop() resolves.
    await stop();
    expect(signals[2]!.aborted).toBe(true);
    expect(alwaysRunning).toBe(false);
    expect(timeline).toEqual([
      'start:1',
      'aborted:1',
      'stopped:1',
      'start:2',
      'aborted:2',
      'stopped:2',
      'start:3',
      'aborted:3',
      'stopped:3',
    ]);
  });

  test('service with whileEnabled resolves cleanly on hub abort while disabled, and runs immediately for always-on features', async () => {
    let gatedStarted = false;
    let alwaysStarted = false;
    let alwaysStopped = false;

    const fDisabled = defineFeature({
      id: 'off',
      setup(ctx) {
        ctx.service(
          'never',
          async () => {
            gatedStarted = true;
          },
          { whileEnabled: true },
        );
      },
    });
    const fAlways = defineFeature({
      id: 'core',
      toggle: false,
      setup(ctx) {
        ctx.service(
          'core-svc',
          async (signal) => {
            alwaysStarted = true;
            await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
            alwaysStopped = true;
          },
          { whileEnabled: true },
        );
      },
    });

    const t = testHub({
      features: [fDisabled, fAlways],
      settings: { 'plugins.off.enabled': false },
    });
    const stop = running(t.hub);
    await waitFor('always-on service started', () => alwaysStarted);
    await flush();
    expect(gatedStarted).toBe(false);
    await stop();
    expect(gatedStarted).toBe(false);
    expect(alwaysStopped).toBe(true);
  });
});

describe('/ws', () => {
  test('needs an upgrade', async () => {
    const t = testHub({ features: [] });
    const res = await t.request('GET', '/ws');
    expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([426, 'upgrade_required']);
  });

  test("adopts the channel as a page, compressed, with the client and the user's level", async () => {
    const t = testHub({ features: [], level: 'view' });
    const { a, b } = channelPair();
    const got: unknown[] = [];
    b.adopt(() => ({ message: (m) => void got.push(JSON.parse(m as string)) }));
    let compress: boolean | undefined;
    const res = await t.request('GET', '/ws', {
      desktop: true,
      upgrade: (open, opts) => {
        compress = opts?.compress;
        a.adopt(open);
        return new Response(null);
      },
    });
    expect(res.status).toBe(200);
    expect(compress).toBe(true);
    expect(t.hub.pages.size).toBe(1);
    b.send(JSON.stringify({ t: 'ping', rid: 7 }));
    await waitFor('pong', () => got.length > 0);
    expect(got).toEqual([{ t: 'pong', rid: 7 }]);
  });
});
