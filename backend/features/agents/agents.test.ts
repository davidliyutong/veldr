// The agents feature's route: its checks before the machine is asked, the
// bound on resolves at once, and what passes from a machine (a fake agent
// answering the feature's actions) to the page.
import { afterEach, expect, test } from 'bun:test';
import { Op, readBody, writeLine, type Header, type Reply } from '#shared/proto/agentproto/index.ts';
import type { Level } from '#kernel/access/index.ts';
import { hubModules } from '#kernel/config/registry.ts';
import { Settings } from '#kernel/config/settings/index.ts';
import { enableSetting } from '#kernel/feature.ts';
import { closeStream, type AgentStream } from '#kernel/machines/transport/session.ts';
import { agentDialer, checkGuarded, running, sshSpec, TEST_ORIGIN, testHub, testMachines, waitFor, type TestHub } from '#kernel/testing.ts';
import { agentsFeature, MAX_CWD, MAX_RESOLVING, queryOf } from './hub.ts';
import { agentsProtocol, RESOLVE_MS } from './protocol.ts';

const sid1 = 'e6cdc860-1055-488f-9ed2-8b8019061bb9';
const sid2 = '01a1ffa2-e43b-7c13-8240-7eb9e6fa29f3';
const resolveQuery = `kind=claude&session=${sid1}&cwd=/x`;

/** A call a machine got. */
interface Call {
  m: string;
  action: string;
  params: Record<string, unknown>;
  /** Resolves when the hub closed the call's stream. */
  closed: Promise<void>;
}

/** The test's machines: what they were asked, and how they answer. Every
 * action waits while block is set (or until the hub gives up on it). */
interface Agents {
  calls: Call[];
  block?: Promise<void>;
  reply?: (action: string, params: Record<string, unknown>) => Reply;
}

/** A hub with the feature over machines box and gpu, whose agents answer
 * the plugin op as a.reply says. */
async function setup(a: Agents, o: { level?: Level } = {}) {
  const serve = (m: string) => async (h: Header, conn: AgentStream) => {
    const closed = new Promise<void>((r) => conn.stream.once('close', () => r()));
    try {
      if (h.op !== Op.Plugin || h.plugin !== 'agents') return void (await writeLine(conn.stream, { ok: false, error: 'unsupported' }));
      const params = (h.params_length ? await readBody(conn.reader, h.params_length) : (h.params ?? {})) as Record<string, unknown>;
      a.calls.push({ m, action: h.action ?? '', params, closed });
      if (a.block) await Promise.race([a.block, closed]);
      const rep: Reply = a.reply?.(h.action ?? '', params) ?? { ok: true, plugin: { ok: true } };
      await writeLine(conn.stream, rep).catch(() => {});
    } finally {
      conn.reader.release();
      closeStream(conn.stream);
    }
  };
  const machines = testMachines([sshSpec('box'), sshSpec('gpu'), sshSpec('far', 'far', 'far', false)], {
    dial: async (spec) => {
      const d = agentDialer({ serve: serve(spec.id) });
      return d(spec, new AbortController().signal, () => {});
    },
  });
  const tc = testHub({ features: [agentsFeature()], machines, level: o.level, settings: { 'plugins.agents.enabled': true } });
  stops.push(running(tc.hub));
  for (const id of ['box', 'gpu']) await waitFor(`${id} ready`, () => machines.get(id)!.ready);
  return tc;
}

const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const s of stops.splice(0)) await s();
});

const resolve = async (tc: TestHub, m: string, q: string, signal?: AbortSignal) => {
  const res = await tc.hub.fetch(new Request(`http://127.0.0.1:7780/api/m/${m}/p/agents/resolve?${q}`, { signal }), {
    remote: '127.0.0.1',
    desktop: false,
  });
  return { status: res.status, body: await res.text(), cache: res.headers.get('Cache-Control') };
};
const code = (body: string) => (JSON.parse(body) as { error?: string }).error;

// The feature has no settings of its own: its switch is plugins.agents.enabled, on by default.
test('switch', () => {
  const f = agentsFeature();
  expect([f.id, f.settings, enableSetting(f, 'remote'), enableSetting(f, 'desktop')]).toEqual([
    'agents',
    undefined,
    'plugins.agents.enabled',
    'plugins.agents.enabled',
  ]);
  expect(new Settings('', { modules: hubModules([f]) }).get('plugins.agents.enabled')).toBe(true);
});

// The reading routes are a machine's reads: answered to a viewer, not
// audited, and 404 plugin_disabled while the feature is off; choosing a
// terminal's session is refused below operate.
test('routes', async () => {
  const hub = (level: Level) => testHub({ features: [agentsFeature()], level, settings: { 'plugins.agents.enabled': true } });
  const { problems, checked } = await checkGuarded(hub('admin'), hub('view'), { machine: 'local' });
  expect([problems, checked]).toEqual([[], ['POST /api/m/:id/p/agents/choose']]);
  const viewer = hub('view');
  expect(viewer.hub.http.app.routes.filter((r) => r.path.includes('/p/agents')).map((r) => `${r.method} ${r.path}`)).toContain(
    'GET /api/m/:id/p/agents/resolve',
  );
  let r = await resolve(viewer, 'local', resolveQuery);
  expect([r.status, code(r.body)]).toEqual([409, 'offline']);
  expect(viewer.audit.records().filter((x) => String(x.event).startsWith('agents'))).toEqual([]);
  viewer.settings['plugins.agents.enabled'] = false;
  r = await resolve(viewer, 'local', resolveQuery);
  expect([r.status, code(r.body)]).toEqual([404, 'plugin_disabled']);
});

// A resolve's kind, session and directory are checked before the machine
// is asked; its answer passes with the reply's members only.
test('resolve', async () => {
  const a: Agents = { calls: [] };
  const tc = await setup(a);
  const bad: Array<Record<string, string>> = [
    {},
    { kind: 'claude', session: sid1 },
    { kind: 'gemini', session: sid1, cwd: '/x' },
    { kind: '', session: sid1, cwd: '/x' },
    { kind: 'claude', session: '../' + sid1, cwd: '/x' },
    { kind: 'claude', session: sid1.toUpperCase(), cwd: '/x' },
    { kind: 'claude', session: sid1, cwd: 'x' },
    { kind: 'claude', session: sid1, cwd: './x' },
    { kind: 'claude', session: sid1, cwd: '~/x' },
    { kind: 'claude', session: sid1, cwd: 'C:\\x' },
    { kind: 'claude', session: sid1, cwd: '' },
    { kind: 'claude', session: sid1, cwd: '/x\0' },
    { kind: 'claude', session: sid1, cwd: '/' + 'a'.repeat(MAX_CWD) },
  ];
  for (const q of bad) {
    const r = await resolve(tc, 'box', new URLSearchParams(q).toString());
    expect([q, r.status, code(r.body)]).toEqual([q, 400, 'bad_request']);
  }
  // A directory that is not UTF-8.
  const r0 = await resolve(tc, 'box', `kind=claude&session=${sid1}&cwd=/%FF`);
  expect([r0.status, code(r0.body)]).toEqual([400, 'bad_request']);
  expect(a.calls).toEqual([]);

  const cwd = '/' + 'a'.repeat(MAX_CWD - 1);
  a.reply = () => ({ ok: true, plugin: { ok: false, code: 'other_cwd', cwd: '/home/u/elsewhere' } });
  const r = await resolve(tc, 'box', new URLSearchParams({ kind: 'codex', session: sid2, cwd }).toString());
  expect([r.status, r.body, r.cache]).toEqual([200, '{"ok":false,"code":"other_cwd"}', 'no-store']);
  expect(a.calls.map(({ m, action, params }) => ({ m, action, params }))).toEqual([
    { m: 'box', action: 'resolve', params: { kind: 'codex', session: sid2, cwd } },
  ]);
  expect(agentsProtocol.actions.resolve.timeoutMs).toBe(RESOLVE_MS);
  // The machine's own failure keeps its code.
  a.reply = () => ({ ok: false, code: 'bad_request', error: 'resolve: bad session' });
  const r2 = await resolve(tc, 'box', resolveQuery);
  expect([r2.status, code(r2.body)]).toEqual([400, 'bad_request']);
  // No session with the machine: offline.
  const r3 = await resolve(tc, 'far', resolveQuery);
  expect([r3.status, code(r3.body)]).toEqual([409, 'offline']);
});

// The sessions offered for a terminal's agent: the terminal's address is
// checked before the machine is asked, and the answer passes as the
// protocol's schema has it. Choosing one: a terminal and a session id or
// "" (none of them), audited, the machine's code passed on.
test('candidates and choose', async () => {
  const a: Agents = { calls: [] };
  const tc = await setup(a);
  for (const terminal of ['', '-t1', 't1/../x', 'x'.repeat(65), 't 1']) {
    const res = await tc.request('GET', `/api/m/box/p/agents/candidates?${new URLSearchParams({ terminal })}`);
    expect([terminal, res.status, code(await res.text())]).toEqual([terminal, 400, 'bad_request']);
  }
  const offered = { id: sid2, reason: 'start', cwd: '~/proj', started: 1, modified: 2, title: 'Fix the login bug' };
  a.reply = (action) =>
    action === 'candidates' ? { ok: true, plugin: { kind: 'codex', candidates: [offered] } } : { ok: true, plugin: { ok: true } };
  const got = await tc.request('GET', '/api/m/box/p/agents/candidates?terminal=t7');
  expect([got.status, got.headers.get('Cache-Control'), await got.json()]).toEqual([
    200,
    'no-store',
    { kind: 'codex', candidates: [offered] },
  ]);

  const origin = TEST_ORIGIN;
  const choose = (body: unknown) =>
    tc.request('POST', '/api/m/box/p/agents/choose', {
      origin,
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json' },
    });
  for (const body of [
    {},
    { terminal: 't7' },
    { terminal: 't7', session: 'x' },
    { terminal: '../t', session: sid1 },
    { terminal: 't7', session: 7 },
  ]) {
    const res = await choose(body);
    expect([body, res.status, code(await res.text())]).toEqual([body, 400, 'bad_request']);
  }
  for (const session of [sid1, '']) {
    const res = await choose({ terminal: 't7', session });
    expect([res.status, await res.json()]).toEqual([200, { ok: true }]);
  }
  a.reply = () => ({ ok: true, plugin: { ok: false, code: 'gone' } });
  const gone = await choose({ terminal: 't7', session: sid1 });
  expect(await gone.json()).toEqual({ ok: false, code: 'gone' });
  expect(a.calls.map(({ action, params }) => ({ action, params }))).toEqual([
    { action: 'candidates', params: { terminal: 't7' } },
    { action: 'choose', params: { terminal: 't7', session: sid1 } },
    { action: 'choose', params: { terminal: 't7', session: '' } },
    { action: 'choose', params: { terminal: 't7', session: sid1 } },
  ]);
  expect(tc.audit.records().filter((x) => x.event === 'agents.choose').length).toBe(8);
});

// The request to the machine ends when the page's request does.
test('a resolve ends with its request', async () => {
  const a: Agents = { calls: [], block: new Promise(() => {}) };
  const tc = await setup(a);
  const ac = new AbortController();
  const pending = resolve(tc, 'box', resolveQuery, ac.signal).catch(() => undefined);
  await waitFor('the machine is asked', () => a.calls.length === 1);
  let streamClosed = false;
  void a.calls[0]!.closed.then(() => {
    streamClosed = true;
  });
  ac.abort();
  await pending;
  await waitFor('the machine stream closed', () => streamClosed, 3000);
  // Its place is free again: MAX_RESOLVING more run at once.
  a.block = undefined;
  expect((await resolve(tc, 'box', resolveQuery)).status).toBe(200);
});

// At most MAX_RESOLVING distinct resolves run at once per machine (more: 429
// busy); duplicate concurrent resolves coalesce onto one call and hit the hub
// cache; another machine is not held up.
test('busy', async () => {
  let release!: () => void;
  const a: Agents = { calls: [], block: new Promise<void>((r) => (release = r)) };
  const tc = await setup(a);
  const q = (i: number) => `kind=claude&session=00000000-0000-4000-8000-${String(i).padStart(12, '0')}&cwd=/x`;
  // Duplicate concurrent requests share one slot and one upstream call.
  const dup = [resolve(tc, 'box', q(0)), resolve(tc, 'box', q(0))];
  const rest = Array.from({ length: MAX_RESOLVING - 1 }, (_, i) => resolve(tc, 'box', q(i + 1)));
  const flying = [...dup, ...rest];
  await waitFor('all asked', () => a.calls.length === MAX_RESOLVING);
  const over = await resolve(tc, 'box', q(MAX_RESOLVING));
  expect([over.status, code(over.body)]).toEqual([429, 'busy']);
  expect(a.calls.length).toBe(MAX_RESOLVING);
  // Another machine.
  const other = resolve(tc, 'gpu', q(0));
  await waitFor('gpu asked', () => a.calls.length === MAX_RESOLVING + 1);
  release();
  expect((await other).status).toBe(200);
  for (const r of await Promise.all(flying)) expect(r.status).toBe(200);
  // Cached hit avoids asking the machine again.
  expect((await resolve(tc, 'box', q(0))).status).toBe(200);
  expect(a.calls.length).toBe(MAX_RESOLVING + 1);
  a.block = undefined;
  expect((await resolve(tc, 'box', q(MAX_RESOLVING + 1))).status).toBe(200);
});

test('resolve does not cache transient not_found misses, while caching ok and compressed hits', async () => {
  const a: Agents = { calls: [] };
  const tc = await setup(a);
  let calls = 0;
  a.reply = () => {
    calls++;
    if (calls === 1) return { ok: true, plugin: { ok: false, code: 'not_found' } };
    return { ok: true, plugin: { ok: true, id: sid1 } };
  };
  const r1 = await resolve(tc, 'box', resolveQuery);
  expect([r1.status, JSON.parse(r1.body)]).toEqual([200, { ok: false, code: 'not_found' }]);
  // Second call immediately after a transient not_found MUST re-query the machine!
  const r2 = await resolve(tc, 'box', resolveQuery);
  expect([r2.status, JSON.parse(r2.body)]).toEqual([200, { ok: true }]);
  expect(a.calls).toHaveLength(2);
  // Third call hits the cache for the positive result.
  const r3 = await resolve(tc, 'box', resolveQuery);
  expect([r3.status, JSON.parse(r3.body)]).toEqual([200, { ok: true }]);
  expect(a.calls).toHaveLength(2);

  // Compressed results are permanent and stay cached.
  a.reply = () => ({ ok: true, plugin: { ok: false, code: 'compressed' } });
  const q2 = `kind=codex&session=${sid2}&cwd=/x`;
  expect(JSON.parse((await resolve(tc, 'box', q2)).body)).toEqual({ ok: false, code: 'compressed' });
  expect(JSON.parse((await resolve(tc, 'box', q2)).body)).toEqual({ ok: false, code: 'compressed' });
  expect(a.calls).toHaveLength(3);
});

test('queryOf', () => {
  const q = queryOf('http://h/p?a=1&a=2&b=x+y&c=%2F%E2%9C%93&f;g=1&h')!;
  expect([...q]).toEqual([
    ['a', '1'],
    ['a', '2'],
    ['b', 'x y'],
    ['c', '/✓'],
    ['f;g', '1'],
    ['h', ''],
  ]);
  // A bad escape, or bytes that are not UTF-8: no query.
  for (const bad of ['?d=%FF', '?e=%zz', '?f=%E2%9C']) expect([bad, queryOf('http://h/p' + bad)]).toEqual([bad, null]);
});

const tail = async (tc: TestHub, m: string, q: string, signal?: AbortSignal) => {
  const res = await tc.hub.fetch(new Request(`http://127.0.0.1:7780/api/m/${m}/p/agents/tail?${q}`, { signal }), {
    remote: '127.0.0.1',
    desktop: false,
  });
  return { status: res.status, body: await res.text(), cache: res.headers.get('Cache-Control') };
};

test('tail route validation, OpenCode ses_* support, and no-store responses', async () => {
  const a: Agents = { calls: [] };
  const tc = await setup(a);

  for (const bad of [
    '',
    's=gemini~' + sid1 + '~0',
    's=claude~../etc~0',
    's=claude~' + sid1 + '~-1',
    's=claude~' + sid1 + '~0~x',
    's=claude~' + sid1 + '~0&wait=-5',
  ]) {
    const r = await tail(tc, 'box', bad);
    expect([bad, r.status, code(r.body)]).toEqual([bad, 400, 'bad_request']);
  }
  // OpenCode ses_* ID is accepted for opencode, rejected for claude.
  const badForClaude = await tail(tc, 'box', 's=claude~ses_abc12345~0~b');
  expect([badForClaude.status, code(badForClaude.body)]).toEqual([400, 'bad_request']);
  expect(a.calls).toEqual([]);

  a.reply = () => ({
    ok: true,
    plugin: {
      tails: [
        {
          kind: 'opencode',
          session: 'ses_abc12345',
          file: 'deadbeef01234567',
          first: 0,
          next: 2,
          events: [{ seq: 0, t: 'user', content: [{ type: 'text', text: 'Hi' }] }],
        },
      ],
    },
  });
  const ok = await tail(tc, 'box', 's=opencode~ses_abc12345~0~b');
  expect(ok.status).toBe(200);
  expect(ok.cache).toBe('no-store');
  expect(JSON.parse(ok.body)).toMatchObject({
    tails: [{ kind: 'opencode', session: 'ses_abc12345', first: 0, next: 2 }],
  });
  expect(a.calls[0]?.action).toBe('tail');
  expect(a.calls[0]?.params).toEqual({
    refs: [{ kind: 'opencode', session: 'ses_abc12345', from: 0, back: true }],
  });
});
