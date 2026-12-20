import { afterEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { Op, readLine, type Reply } from '#shared/proto/agentproto/index.ts';
import { channelPair, type Message } from './channel.ts';
import { defineHubPlugin } from './plugins/plugin.ts';
import { declareHub } from './plugins/declarations.ts';
import { bool, defineModule } from './config/settings/index.ts';
import { Fail } from './fail.ts';
import { jsonBody } from './http/app.ts';
import { agentDialer, running, sshSpec, testHub, testMachines, waitFor } from './testing.ts';

const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const s of stops.splice(0)) await s();
});

function apiPlugin(id: string, toggle?: string | false) {
  const m = { id, order: 1, operation: 'hub' as const, hub: { toggle } };
  const declarations = declareHub(m, {
    ...(toggle
      ? {
          settings: defineModule({
            sections: [{ id: 'custom', order: 1 }],
            settings: { [toggle]: bool({ owner: 'backend', section: 'custom', default: true }) },
          }),
        }
      : {}),
    routes: [
      { method: 'GET', path: '/api/' + id },
      { method: 'GET', path: '/api/m/:id/' + id, guard: true },
      { method: 'GET', path: '/api/p/' + id },
      { method: 'GET', path: '/api/m/:id/p/' + id + '/x', guard: true },
    ],
  });
  return defineHubPlugin(m, declarations, ({ http }) => {
    http.group('/api').get('/' + id, (c) => c.json({ id }));
    http.group('/api/m/:id').get('/' + id, (c) => c.json({ id, machine: c.var.machine.id }));
    http.api.get('/', (c) => c.json({ id, own: true }));
    http.machine.get('/x', (c) => c.json({ id, machine: c.var.machine.id }));
  });
}

const json = async (res: Response) => [res.status, await res.json()] as const;

describe('plugins', () => {
  // A toggleable feature's routes answer 404 plugin_disabled while it is
  // off, under its own prefixes and under prefixes it shares; the routes of
  // other features under the same prefix are not affected. A feature that
  // is always on has no switch.
  test('the switch of a feature reaches its routes only', async () => {
    const t = testHub({
      catalog: [apiPlugin('a'), apiPlugin('b', false), apiPlugin('c'), apiPlugin('d', 'custom.d')],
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
    await t.setSetting('plugins.a.enabled', true);
    await t.setSetting('plugins.c.enabled', false);
    await t.setSetting('custom.d', false);
    expect(await json(await t.request('GET', '/api/a'))).toEqual([200, { id: 'a' }]);
    expect((await t.request('GET', '/api/c')).status).toBe(404);
    expect((await t.request('GET', '/api/d')).status).toBe(404);
    expect((await t.request('GET', '/api/b')).status).toBe(200);
    // No route: not_found, as JSON.
    expect(await json(await t.request('GET', '/api/none'))).toEqual([404, { error: 'not_found', message: 'no route for GET /api/none' }]);
  });

  test('the host rejects a route shadowed by a disabled plugin before activating either owner', async () => {
    const one = apiPlugin('a');
    const b = apiPlugin('b');
    const t = testHub({
      catalog: [
        { ...one, declarations: () => ({ ...one.declarations(), routes: [{ ...one.declarations().routes[0]!, path: '/api/b' }] }) },
        b,
      ],
      settings: { 'plugins.a.enabled': false },
    });
    await expect(t.hub.ready).rejects.toThrow('takes the requests');
    t.hub.presence.close();
  });

  test('agent ops are served once', async () => {
    const plugin = (id: string) =>
      defineHubPlugin({ id, order: 1, hub: {} }, { id, routes: [], agentOps: ['x.op'] }, (ctx) => ctx.agentStream('x.op', () => {}));
    const { hub } = testHub({ catalog: [plugin('a'), plugin('b')] });
    await expect(hub.ready).rejects.toThrow('duplicate agent op: x.op');
    hub.presence.close();
  });
});

describe('mutating routes', () => {
  // A route that changes state is audited as <audit prefix>.<event> once it
  // answered: the feature (for one that can be off), the machine and the
  // path's parameters, what the handler named, the status, and the error's
  // code when it failed; a handler may name another event.
  const plugin = (o: { toggle?: false; audit?: string }) => {
    const m = { id: 'thing', order: 1, operation: 'hub' as const, hub: { toggle: o.toggle } };
    const prefix = o.audit ?? m.id;
    return defineHubPlugin(
      m,
      declareHub(m, {
        audit: o.audit,
        routes: [
          { method: 'PUT', path: '/api/m/:id/things/:name', guard: true, events: [prefix + '.put'] },
          { method: 'DELETE', path: '/api/m/:id/things/:name', guard: true, events: [prefix] },
          { method: 'POST', path: '/api/p/thing/plain', events: [prefix + '.plain'] },
          { method: 'POST', path: '/api/p/thing/crash', events: [prefix + '.crash'] },
        ],
      }),
      (ctx) => {
        const one = ctx.http.group('/api/m/:id/things/:name');
        one.put('/', jsonBody(z.object({ v: z.number() })), (c) => {
          c.var.audit.v = c.req.valid('json').v;
          if (c.req.valid('json').v < 0) throw new Fail('negative', 422, 'below zero');
          if (c.req.valid('json').v === 0) c.set('event', 'clear');
          return c.json({ ok: true });
        });
        one.delete('/', (c) => c.json({ error: 'busy' }, 409));
        ctx.http.api.post('/plain', (c) => c.text('no', 500));
        ctx.http.api.post('/crash', () => {
          throw new Error('boom');
        });
      },
    );
  };

  test('audit records', async () => {
    const t = testHub({ catalog: [plugin({ audit: 'stuff' })], settings: { 'plugins.thing.enabled': true } });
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
    await t.setSetting('plugins.thing.enabled', false);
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
    const t = testHub({ catalog: [plugin({ toggle: false })] });
    expect((await t.request('PUT', '/api/m/local/things/n1', { body: '{"v":1}' })).status).toBe(200);
    const { time: _, ...rec } = t.audit.records()[0];
    expect(rec).toEqual({ remote: '127.0.0.1', event: 'thing.put', machine: 'local', name: 'n1', v: 1, status: 200 });
  });

  // Who did it: authenticated Peer.user only (HTTP proxy headers are ignored).
  test('who', async () => {
    const t = testHub({ catalog: [plugin({ toggle: false })] });
    await t.request('PUT', '/api/m/local/things/n1', {
      body: '{"v":1}',
      user: 'ann',
      headers: { 'X-Forwarded-For': '10.1.1.1', 'Tailscale-User-Login': 'spoofed', 'Remote-User': 'spoofed' },
      host: 'localhost:7780',
    });
    const r = t.audit.records()[0];
    expect([r.remote, r.user]).toEqual(['127.0.0.1', 'ann']);

    const noUser = testHub({ catalog: [plugin({ toggle: false })] });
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
    const f = defineHubPlugin({ id: 'vault', order: 1, hub: {} }, { id: 'vault', routes: [], agentOps: ['vault.get'] }, (ctx) => {
      ctx.agentStream('vault.get', (m, conn, h) => {
        got.push([m.id, h.op]);
        void conn.stream.end(JSON.stringify({ ok: true }) + '\n');
      });
    });
    const dial = agentDialer();
    const machines = testMachines([sshSpec('x')], { dial });
    const t = testHub({ catalog: [f], machines, settings: { 'plugins.vault.enabled': true } });
    stops.push(running(t.hub));
    await t.hub.ready;
    await waitFor('ready', () => machines.get('x')!.ready);
    const agent = dial.agents[0];
    const ask = async (op: string) => readLine<Reply>((await agent.open({ op: op as never })).reader);

    expect(await ask('vault.get')).toEqual({ ok: true });
    expect(got).toEqual([['x', 'vault.get']]);
    expect(await ask('nobody.op')).toEqual({ ok: false, error: 'unsupported op' });
    await t.setSetting('plugins.vault.enabled', false);
    expect(await ask('vault.get')).toEqual({ ok: false, error: 'plugin_disabled', code: 'plugin_disabled' });
    expect(got.length).toBe(1);
    // Still the node's own op.
    expect(await ask(Op.NodeDrain)).toEqual({ ok: true });
  });
});

test('a hot plugin publishes only from a live activation and awaits each task before replacing it', async () => {
  const history: string[] = [];
  const forgotten: string[] = [];
  let send!: (data: unknown, machine?: string) => void;
  const p = defineHubPlugin({ id: 'p', order: 1, hub: {} }, { id: 'p', routes: [] }, (ctx) => {
    send = ctx.broadcast;
    ctx.machines.onForget(() => {
      throw Error('one fails');
    });
    ctx.machines.onForget((id) => void forgotten.push(id));
    ctx.start(async (signal) => {
      history.push('start');
      await new Promise<void>((r) => signal.addEventListener('abort', () => r(), { once: true }));
      history.push('end');
    });
    ctx.dispose(() => {
      history.push('closed');
    });
  });
  const t = testHub({ catalog: [p], settings: { 'plugins.p.enabled': false } });
  const stop = running(t.hub);
  const got: unknown[] = [];
  const { a, b } = channelPair();
  try {
    await t.hub.ready;
    a.adopt((ch) => t.hub.pages.connect(ch, { client: 'remote', who: {} }));
    b.adopt(() => ({
      message: (m: Message) => {
        const msg = JSON.parse(String(m));
        if (msg.t === 'plugin') got.push(msg);
      },
    }));
    expect(history).toEqual([]);
    await t.setSetting('plugins.p.enabled', true);
    const previous = send;
    send({ hello: 1 }, 'm1');
    await expect(t.hub.forget('gone')).rejects.toThrow('one fails');
    expect(forgotten).toEqual(['gone']);
    const off = t.setSetting('plugins.p.enabled', false);
    const on = t.setSetting('plugins.p.enabled', true);
    await Promise.all([off, on]);
    previous('late');
    send('two');
    await waitFor('both activations', () => got.length >= 2);
    expect(got).toEqual([
      { t: 'plugin', plugin: 'p', m: 'm1', data: { hello: 1 } },
      { t: 'plugin', plugin: 'p', m: '', data: 'two' },
    ]);
    expect(history).toEqual(['start', 'end', 'closed', 'start']);
  } finally {
    b.close();
    await stop();
  }
  expect(history.slice(-2)).toEqual(['end', 'closed']);
});

describe('/ws', () => {
  test('stopping the hub disconnects pages before retirement and never advertises an offline editor as switched off', async () => {
    const t = testHub({ catalog: [apiPlugin('a')] });
    const stop = running(t.hub);
    const { a, b } = channelPair();
    const states: string[] = [];
    const closed = Promise.withResolvers<number>();
    b.adopt(() => ({
      message: (data) => {
        const msg = JSON.parse(String(data));
        if (msg.t === 'plugins') states.push(msg.document.plugins[0].state.kind);
      },
      close: (code) => closed.resolve(code),
    }));
    await t.hub.ready;
    a.adopt((ch) => t.hub.pages.connect(ch, { client: 'remote', who: {} }));
    await stop();
    expect(await closed.promise).toBe(1001);
    expect(states).toEqual(['active']);
    expect((await t.request('GET', '/api/plugins')).status).toBe(503);
  });

  test('needs an upgrade', async () => {
    const t = testHub({ catalog: [] });
    const res = await t.request('GET', '/ws');
    expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([426, 'upgrade_required']);
  });

  test('adopts the channel as a page, compressed, with the client identity', async () => {
    const t = testHub({ catalog: [] });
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
    await waitFor('initial snapshot and pong', () => got.length >= 2);
    expect(got).toEqual([
      { t: 'plugins', document: t.hub.plugins.document() },
      { t: 'pong', rid: 7 },
    ]);
  });
});
