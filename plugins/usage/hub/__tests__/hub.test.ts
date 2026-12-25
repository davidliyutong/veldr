import { priceProvider } from '../../../pricing/tests/fixtures/provider.ts';
// The feature's routes in a hub whose machines' agents answer the usage
// actions as a node does: what is guarded, the ETags, the refresh, the
// DeepSeek key, and a session's numbers.
import { afterEach, expect, test } from 'bun:test';
import { discard } from '../../../../backend/shared/lib/log.ts';
import { Op, readBody, writeLine, type Header, type Reply } from '../../../../backend/shared/proto/agentproto/index.ts';
import { catalogModules } from '../../../../backend/kernel/config/registry.ts';
import { Settings } from '../../../../backend/kernel/config/settings/index.ts';
import { createHub } from '../../../../backend/kernel/hub.ts';
import { Guard } from '../../../../backend/kernel/http/guard.ts';
import { closeStream, type AgentStream } from '../../../../backend/kernel/machines/transport/session.ts';
import {
  agentDialer,
  checkGuarded,
  testPeer,
  memoryAudit,
  running,
  sshSpec,
  testHub,
  testMachines,
  waitFor,
} from '../../../../backend/kernel/testing.ts';
import type { PricingService } from '../../../pricing/hub/contract.ts';
import { fakePricing } from '../../tests/fixtures/testing.ts';
import { MAX_SESSION_READS, sessionProvider, usagePlugin } from '../index.ts';

const SESSION = 'e6cdc860-1055-488f-9ed2-8b8019061bb9';
const SWITCH = 'plugins.usage.enabled';

const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const s of stops.splice(0)) await s();
});

test('guards', async () => {
  const hub = testHub({
    catalog: [usagePlugin()],
    machines: testMachines([sshSpec('x', 'x', 'x', false)]),
    settings: { [SWITCH]: true },
  });
  const { problems, checked } = await checkGuarded(hub, { machine: 'x' });
  expect(problems).toEqual([]);
  expect(checked.sort()).toEqual(['POST /api/m/:id/p/usage/agy-read', 'POST /api/p/usage/refresh', 'PUT /api/m/:id/p/usage/deepseek-key']);
});

test('the kinds whose sessions are priced', () => {
  expect(['claude', 'codex', 'opencode', 'gemini', 'kimi', 'grok', 'agy', 'Claude', ''].map(sessionProvider)).toEqual([
    'claude',
    'codex',
    'opencode',
    undefined,
    'kimi',
    'grok',
    'antigravity',
    undefined,
    undefined,
  ]);
});

type Answer = (action: string, params: Record<string, unknown>) => Reply | Promise<Reply>;

/** A hub with the feature whose machines box and gpu answer with answer
 * (far is off); every call is recorded. */
async function withHub(
  answer: Answer,
  opts: {
    offline?: boolean;
    now?: () => number;
    useEventDriven?: boolean;
    pricing?: PricingService;
  } = {},
) {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const serve = async (h: Header, conn: AgentStream) => {
    try {
      if (h.op !== Op.Plugin || h.plugin !== 'usage')
        return void (await writeLine(conn.stream, {
          ok: false,
          error: 'unsupported',
        }));
      const params = (h.params_length ? await readBody(conn.reader, h.params_length) : (h.params ?? {})) as Record<string, unknown>;
      const { pricingScope, pricingBinding: _binding, pricingRevision, ...recorded } = params;
      calls.push([h.action ?? '', recorded]);
      const reply =
        h.action === 'pricing' && !opts.pricing ? { ok: true, plugin: { present: true } } : await answer(h.action ?? '', params);
      if (reply.ok && reply.plugin && pricingRevision) Object.assign(reply.plugin, { priceVersion: pricingRevision });
      await writeLine(conn.stream, reply).catch(() => {});
    } finally {
      conn.reader.release();
      closeStream(conn.stream);
    }
  };
  const machines = testMachines([sshSpec('box'), sshSpec('gpu'), sshSpec('far', 'far', 'far', false)], { dial: agentDialer({ serve }) });
  const pricing = opts.pricing ?? fakePricing();
  const prices = priceProvider(pricing);
  const st = new Settings('', {
    catalog: catalogModules([usagePlugin(), prices]),
  });
  const audit = memoryAudit();
  const hub = createHub({
    guard: new Guard(),
    audit: audit.audit,
    logger: discard,
    machines,
    settings: st,
    catalog: [
      prices,
      usagePlugin({
        offline: opts.offline ?? false,
        ...(opts.useEventDriven ? {} : { tickMs: 20 }),
        ...(opts.now ? { now: opts.now } : {}),
        status: () => Promise.reject(new Error('no status pages in tests')),
      }),
    ],
  });
  stops.push(running(hub));
  await hub.ready;
  await waitFor('machines ready', () => machines.get('box')!.ready && machines.get('gpu')!.ready);
  const request = (method: string, path: string, o: { body?: string; headers?: Record<string, string> } = {}) =>
    hub.fetch(
      new Request(`http://127.0.0.1:7780${path}`, {
        method,
        body: o.body,
        headers: { Host: '127.0.0.1:7780', ...o.headers },
      }),
      testPeer(),
    );
  return {
    request,
    async enablePricing(on: boolean) {
      st.set('plugins.pricing.enabled', '', on);
      await hub.plugins.idle();
    },
    calls,
    st,
    audit,
    machines,
    of: (action: string) => calls.filter(([a]) => a === action).map(([, p]) => p),
  };
}

const usageOf = (model = 'claude-opus-5-5') =>
  ({
    ok: true,
    plugin: {
      model,
      input: 10,
      cached: 2000,
      cacheWrite: 300,
      output: 40,
      requests: 2,
      cost: 0.5,
      priced: true,
      contextUsed: 2310,
    },
  }) satisfies Reply;

/** The agents' default answers. */
const answers: Answer = (action) => {
  switch (action) {
    case 'pricing':
      return { ok: true, plugin: { present: true } };
    case 'limits':
      return {
        ok: true,
        plugin: {
          accounts: [
            {
              provider: 'claude',
              id: 'acc-1',
              status: 'ok',
              windows: [{ kind: 'weekly', usedPct: 40 }],
            },
          ],
        },
      };
    case 'cost':
      return {
        ok: true,
        plugin: {
          files: 1,
          etag: 'e1',
          rows: [
            {
              day: '2026-11-16',
              provider: 'claude',
              model: 'm',
              cost: 1,
              priced: true,
            },
          ],
        },
      };
    case 'setDeepseekKey':
      return { ok: true, plugin: { set: true } };
    case 'session':
      return usageOf();
  }
  return { ok: false, code: 'bad_params', error: 'unknown' };
};

// The scheduler polls the machines once they connect; the snapshot and the
// spend answer 304 to their ETags.
test('snapshot and spend', async () => {
  const { request, of } = await withHub(answers);
  await waitFor('a poll', () => of('limits').length >= 2);
  // Startup background poll omits claudeKeychain (no Keychain prompt at Hub boot).
  expect(of('limits')[0]?.claudeKeychain).toBeUndefined();
  // The second machine is told to skip the account the first read.
  expect(of('limits')[1]).toMatchObject({ skip: ['claude:acc-1'] });
  expect(of('limits')[1]?.claudeKeychain).toBeUndefined();
  let res!: Response;
  // Both machines were asked; their answers join the snapshot as they come.
  await waitFor('both answers', async () => {
    res = await request('GET', '/api/p/usage?watch=1');
    const s = (await res.json()) as {
      accounts: { key: string; machines: string[] }[];
    };
    return Bun.deepEquals(
      s.accounts.map((a) => [a.key, a.machines.toSorted()]),
      [['claude:acc-1', ['box', 'gpu']]],
    );
  });
  const etag = res.headers.get('ETag')!;
  res = await request('GET', '/api/p/usage', {
    headers: { 'If-None-Match': etag },
  });
  expect([res.status, await res.text(), res.headers.get('ETag')]).toEqual([304, '', etag]);

  res = await request('GET', '/api/p/usage/cost?days=7&tz=480');
  const cost = (await res.json()) as {
    days: number;
    tzOffset: number;
    rows: { machine: string }[];
  };
  expect([cost.days, cost.tzOffset, cost.rows.map((r) => r.machine)]).toEqual([7, 480, ['box', 'gpu']]);
  const costTag = res.headers.get('ETag')!;
  res = await request('GET', '/api/p/usage/cost?days=7&tz=480', {
    headers: { 'If-None-Match': costTag },
  });
  expect(res.status).toBe(304);
  // Days and the time zone are bounded.
  res = await request('GET', '/api/p/usage/cost?days=900&tz=9999');
  expect(((await res.json()) as { days: number; tzOffset: number }).days).toBe(90);
  expect(of('cost').at(-1)).not.toHaveProperty('tzOffset');
});

test('refresh and the DeepSeek key', async () => {
  let savedKey = false;
  const { request, of, audit } = await withHub((action, p) => {
    if (action === 'setDeepseekKey') {
      savedKey = Boolean(p.key);
      return { ok: true, plugin: { set: savedKey } };
    }
    if (action === 'deepseekKeyStatus') return { ok: true, plugin: { saved: savedKey } };
    return answers(action, p);
  });
  let res = await request('GET', '/api/m/box/p/usage/deepseek-key');
  expect([res.status, await res.json()]).toEqual([200, { saved: false }]);
  res = await request('POST', '/api/p/usage/refresh');
  const r = (await res.json()) as { queued: boolean; at: number };
  expect([res.status, r.queued, typeof r.at]).toEqual([202, true, 'number']);
  res = await request('PUT', '/api/m/box/p/usage/deepseek-key', {
    body: JSON.stringify({ key: 'sk-secret' }),
  });
  expect([res.status, await res.json()]).toEqual([200, { ok: true }]);
  expect(of('setDeepseekKey')).toEqual([{ key: 'sk-secret' }]);
  res = await request('GET', '/api/m/box/p/usage/deepseek-key');
  expect([res.status, await res.json()]).toEqual([200, { saved: true }]);
  res = await request('PUT', '/api/m/box/p/usage/deepseek-key', {
    body: 'x'.repeat(5000),
  });
  expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([400, 'bad_request']);
  // A body without its key is not one that removes it.
  res = await request('PUT', '/api/m/box/p/usage/deepseek-key', {
    body: 'null',
  });
  expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([400, 'bad_request']);
  expect(of('setDeepseekKey')).toHaveLength(1);
  // The key is not audited.
  expect(audit.text()).not.toContain('sk-secret');
  expect(audit.records().map((a) => a.event)).toEqual(['usage.refresh', 'usage.deepseek_key', 'usage.deepseek_key', 'usage.deepseek_key']);

  // Older node without deepseekKeyStatus degrades gracefully to { saved: false }.
  const old = await withHub((action, p) =>
    action === 'deepseekKeyStatus'
      ? {
          ok: false,
          code: 'bad_params',
          error: 'unknown action "deepseekKeyStatus"',
        }
      : answers(action, p),
  );
  const oldRes = await old.request('GET', '/api/m/box/p/usage/deepseek-key');
  expect([oldRes.status, await oldRes.json()]).toEqual([200, { saved: false }]);
});

const session = (request: Awaited<ReturnType<typeof withHub>>['request'], kind: string, id: string, m = 'box') =>
  request('GET', `/api/m/${m}/p/usage/session?${new URLSearchParams({ kind, session: id })}`);

test('withdrawal retries a live session unpriced, then the same table is renegotiated under a new binding', async () => {
  const entered = Promise.withResolvers<void>();
  const old = Promise.withResolvers<void>();
  const reads: Record<string, unknown>[] = [];
  const withdrawn: unknown[] = [];
  const { request, enablePricing, machines } = await withHub(
    async (action, params) => {
      if (action === 'pricing' && params.withdraw) withdrawn.push(params.binding);
      if (action !== 'session') return answers(action, params);
      reads.push(params);
      if (reads.length === 1) {
        entered.resolve();
        await old.promise;
      }
      const result = usageOf();
      if (params.pricingDisabled) Object.assign(result.plugin, { priced: false, cost: 0 });
      return result;
    },
    { pricing: fakePricing() },
  );
  const peer = machines.get('box')!.live();
  const fetch = async () => {
    const res = await session(request, 'claude', SESSION);
    expect(res.status).toBe(200);
    return res.json();
  };
  try {
    const inFlight = fetch();
    await entered.promise;
    await enablePricing(false);
    expect(await inFlight).toMatchObject({
      priced: false,
      cost: 0,
      input: 10,
      output: 40,
    });
    expect(reads[1]).toMatchObject({ pricingDisabled: true });
    expect(reads[1]!.pricingRevision).toBeUndefined();
    expect(withdrawn).toContain(reads[0]!.pricingBinding);
    await enablePricing(true);
    old.resolve();
    expect(await fetch()).toMatchObject({ priced: true, cost: 0.5 });
    expect(reads).toHaveLength(3);
    expect(reads[2]!.pricingBinding as number).toBeGreaterThan(reads[0]!.pricingBinding as number);
    expect(reads[2]!.pricingRevision).toBe(reads[0]!.pricingRevision);
    expect(machines.get('box')!.live()).toBe(peer);
  } finally {
    old.resolve();
  }
});

test('a session’s numbers', async () => {
  const marker = 'MARKER-a71d';
  const pricing = fakePricing();
  pricing.setLines(['gpt-6.1-sol 3 0.3 20']);
  const { request, of } = await withHub(
    (action, p) =>
      action === 'session'
        ? {
            ok: true,
            plugin: {
              model: 'gpt-6.1-sol',
              input: 7,
              cached: 0,
              cacheWrite: 0,
              output: 3,
              requests: 1,
              cost: 0.01,
              priced: true,
              text: marker,
              path: marker,
            },
          }
        : answers(action, p),
    { pricing },
  );
  const res = await session(request, 'codex', SESSION);
  const body = await res.text();
  expect(res.status).toBe(200);
  expect(body).not.toContain(marker);
  expect(JSON.parse(body)).toEqual({
    priceVersion: pricing.active().version,
    model: 'gpt-6.1-sol',
    input: 7,
    cached: 0,
    cacheWrite: 0,
    output: 3,
    requests: 1,
    cost: 0.01,
    priced: true,
  });
  expect(of('session')).toEqual([
    {
      kind: 'codex',
      session: SESSION,
      prices: {
        'gpt-6.1-sol': { inputMax: null, input: 3, cached: 0.3, output: 20 },
      },
    },
  ]);
});

// Only a kind whose sessions are priced and a valid session id (or absolute cwd) reach the machine.
test('a session’s params', async () => {
  const { request, of, st } = await withHub(answers);
  for (const [kind, id] of [
    ['', SESSION],
    ['nope', SESSION],
    ['Claude', SESSION],
    ['gemini', SESSION],
    ['claude', ''],
    ['claude', 'ses_abc1234'],
    ['claude', '../x'],
    ['claude', SESSION.toUpperCase()],
    ['claude', SESSION.slice(0, 35)],
    ['claude', SESSION + '\n'],
    ['claude', SESSION + '/../../etc/passwd'],
    ['claude', '$(id)'],
  ]) {
    const res = await session(request, kind!, id!);
    expect([kind, id, res.status, ((await res.json()) as { error: string }).error]).toEqual([kind, id, 400, 'bad_request']);
  }
  // Relative cwd or invalid pid is refused before reaching the machine.
  for (const qs of ['kind=grok&cwd=relative/path', 'kind=grok&cwd=/work&pid=-1', 'kind=grok&cwd=/work&pid=abc']) {
    const res = await request('GET', `/api/m/box/p/usage/session?${qs}`);
    expect([qs, res.status, ((await res.json()) as { error: string }).error]).toEqual([qs, 400, 'bad_request']);
  }
  expect(of('session')).toEqual([]);
  // Only valid queries reach the node.
  for (const kind of ['claude', 'codex', 'grok', 'kimi', 'agy']) expect((await session(request, kind, SESSION)).status).toBe(200);
  expect((await session(request, 'opencode', 'ses_test1234')).status).toBe(200);
  expect((await request('GET', '/api/m/box/p/usage/session?kind=grok&cwd=/work/repo&pid=42')).status).toBe(200);
  st.set('usage.codexHomes', '', ['/srv/codex-alt']);
  expect((await request('GET', '/api/m/box/p/usage/session?kind=codex&cwd=/work/repo')).status).toBe(200);
  expect(of('session')).toEqual([
    { kind: 'claude', session: SESSION },
    { kind: 'codex', session: SESSION },
    { kind: 'grok', session: SESSION },
    { kind: 'kimi', session: SESSION },
    { kind: 'agy', session: SESSION },
    { kind: 'opencode', session: 'ses_test1234' },
    { kind: 'grok', session: '', cwd: '/work/repo', pid: 42 },
    {
      kind: 'codex',
      session: '',
      cwd: '/work/repo',
      codexHomes: ['/srv/codex-alt'],
    },
  ]);
});

test('a session of a provider turned off', async () => {
  const { request, of, st } = await withHub(answers);
  st.set('usage.providers.claude', '', false);
  const res = await session(request, 'claude', SESSION);
  expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([404, 'provider_off']);
  expect((await session(request, 'codex', SESSION)).status).toBe(200);
  expect(of('session').map((p) => p.kind)).toEqual(['codex']);
});

test('a session read cannot cross a retired machine connection', async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const h = await withHub(async (action, p) => {
    if (action !== 'session') return answers(action, p);
    started.resolve();
    await release.promise;
    return usageOf('withheld');
  });
  const pending = session(h.request, 'claude', SESSION);
  await started.promise;
  h.machines.get('box')!.live().suppressLost();
  release.resolve();
  const response = await pending;
  expect(response.status).toBe(409);
  expect(await response.text()).not.toContain('withheld');
});

test('a session’s failures', async () => {
  let fail: Reply = { ok: false };
  const { request } = await withHub((action, p) => (action === 'session' ? fail : answers(action, p)));
  for (const [code, status] of [
    ['not_found', 404],
    ['too_large', 400],
    ['compressed', 400],
  ] as const) {
    fail = { ok: false, code, error: 'usage: …' };
    const res = await session(request, 'claude', SESSION);
    expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([status, code]);
  }
  const res = await session(request, 'claude', SESSION, 'far');
  expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([409, 'offline']);
});

// At most MAX_SESSION_READS distinct session requests are under way per machine
// (more: 429 busy, the machine not asked); duplicate requests for the same
// session coalesce onto one read and reuse the hub cache; another machine is
// not held up, and a request ended gives its place back.
test('a machine busy reading sessions', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { request, of } = await withHub(async (action, p) => {
    if (action !== 'session') return answers(action, p);
    if (of('session').length <= MAX_SESSION_READS) await gate;
    return usageOf();
  });
  const sid = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
  // Concurrent reads of the same session coalesce into a single machine call.
  const coalesced = [session(request, 'claude', sid(0)), session(request, 'claude', sid(0))];
  const rest = Array.from({ length: MAX_SESSION_READS - 1 }, (_, i) => session(request, 'claude', sid(i + 1)));
  const held = [...coalesced, ...rest];
  await waitFor('the reads under way', () => of('session').length === MAX_SESSION_READS);
  let res = await session(request, 'claude', sid(MAX_SESSION_READS));
  expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([429, 'busy']);
  expect(of('session')).toHaveLength(MAX_SESSION_READS);
  // Another machine is not held up.
  res = await session(request, 'claude', sid(0), 'gpu');
  expect(res.status).toBe(200);
  release();
  expect((await Promise.all(held)).map((r) => r.status)).toEqual(Array(held.length).fill(200));
  // Cached hit does not call the machine again.
  expect((await session(request, 'claude', sid(0))).status).toBe(200);
  expect(of('session')).toHaveLength(MAX_SESSION_READS + 1);
  // A fresh distinct session succeeds once slots free up.
  expect((await session(request, 'claude', sid(MAX_SESSION_READS + 1))).status).toBe(200);
});

test('session cache key is injective across codexHomes and prices', async () => {
  let calls = 0;
  const { request, st } = await withHub((action, p) => {
    if (action !== 'session') return answers(action, p);
    return usageOf(`model-${++calls}`);
  });
  st.set('usage.codexHomes', '', ['/a', '/b']);
  const r1 = (await (await request('GET', '/api/m/box/p/usage/session?kind=codex&cwd=/work')).json()) as { model: string };
  st.set('usage.codexHomes', '', ['/a']);
  const r2 = (await (await request('GET', '/api/m/box/p/usage/session?kind=codex&cwd=/work')).json()) as { model: string };
  expect([r1.model, r2.model]).toEqual(['model-1', 'model-2']);
});

// Reading Antigravity with agy, which the user asked for on one machine
// (usage.antigravityCli off): that machine, in the next forced poll, once.
test('a read with agy is asked of one machine, once', async () => {
  let now = 1_800_000_000_000;
  const { request, of } = await withHub(answers, {
    now: () => now,
    useEventDriven: true,
  });
  await waitFor('startup poll', () => of('limits').length >= 2);
  now += 60_000;
  const res = await request('POST', '/api/m/box/p/usage/agy-read');
  expect(res.status).toBe(202);
  await waitFor('the poll with agy', () => of('limits').length >= 4);
  const poll = of('limits').slice(2, 4);
  expect(poll.every((p) => p.force === true)).toBe(true);
  expect(poll.filter((p) => p.antigravityCli === true)).toHaveLength(1);
  now += 60_000;
  await request('POST', '/api/p/usage/refresh');
  await waitFor('the next poll', () => of('limits').length >= 6);
  expect(
    of('limits')
      .slice(4, 6)
      .some((p) => p.antigravityCli === true),
  ).toBe(false);
});

test('event-driven hub scheduler omits claudeKeychain at startup and enables it on manual refresh', async () => {
  let now = 1_800_000_000_000;
  const { request, of } = await withHub(answers, {
    now: () => now,
    useEventDriven: true,
  });
  await waitFor('startup poll without tickMs', () => of('limits').length >= 2);
  expect(
    of('limits')
      .slice(0, 2)
      .every((p) => p.claudeKeychain === undefined && p.force === undefined),
  ).toBe(true);

  // Advance past MIN_REFRESH_GAP and trigger POST /api/p/usage/refresh: wakes immediately with claudeKeychain + force.
  now += 60_000;
  const res = await request('POST', '/api/p/usage/refresh');
  expect(res.status).toBe(202);
  await waitFor('refresh poll', () => of('limits').length >= 4);
  expect(
    of('limits')
      .slice(2, 4)
      .every((p) => p.claudeKeychain === true && p.force === true),
  ).toBe(true);
});

test('a price version crosses the agent protocol only on a miss and separates session caches', async () => {
  const { price } = await import('../../../../backend/shared/testdata/pricing.ts');

  let selected = price();
  const pricing = fakePricing({ selected });
  let held = '';
  let misses = 0;
  const { request, of } = await withHub(
    async (action, p) => {
      if (action === 'pricing') {
        if (p.providers) {
          held = (await import('../../../pricing/shared/index.ts')).createPricing(p.providers).version;
        }
        return { ok: true, plugin: { present: held === p.revision } };
      }
      if (action === 'session') {
        if (misses++ === 0) {
          held = '';
          return {
            ok: false,
            code: 'pricing_missing',
            error: 'session replaced',
          };
        }
        if (p.pricingRevision !== held) return { ok: false, code: 'bad_params', error: 'wrong revision' };
        return {
          ok: true,
          plugin: { ...usageOf().plugin, priceVersion: selected.version },
        };
      }
      return answers(action, p);
    },
    { pricing },
  );
  const read = async (id: string) => (await session(request, 'codex', id)).json();
  expect(await read(SESSION)).toMatchObject({
    priceVersion: selected.version,
    cost: 0.5,
    priced: true,
  });
  expect(of('pricing').filter((p) => p.providers)).toHaveLength(2);
  expect(await read(SESSION.slice(0, -1) + 'a')).toMatchObject({
    priceVersion: selected.version,
  });
  expect(of('pricing').filter((p) => p.providers)).toHaveLength(2);
  selected = price(14);
  pricing.state.selected = selected;
  pricing.notify();
  expect(await read(SESSION)).toMatchObject({
    priceVersion: selected.version,
    priced: true,
  });
  expect(of('pricing').filter((p) => p.providers)).toHaveLength(3);
});

test('disabled pricing passes pricingDisabled, keeps all token counts, omits priceVersion/priceRevision, and skips pricing negotiation', async () => {
  const { price } = await import('../../../../backend/shared/testdata/pricing.ts');

  const selected = price();
  const pricing = fakePricing({
    enabled: false,
    selected,
    own: {
      'gpt-6.1-sol': { inputMax: null, input: 3, cached: 0.3, output: 20 },
    },
  });
  const { request, of } = await withHub(
    (action, p) => {
      if (action === 'cost') {
        return {
          ok: true,
          plugin: {
            files: 1,
            etag: 'e-off',
            rows: [
              {
                day: '2026-11-16',
                provider: 'claude',
                model: 'claude-opus-5-5',
                input: 1000,
                cached: 200,
                cacheWrite: 50,
                output: 120,
                reasoning: 30,
                requests: 2,
                cost: 0,
                priced: false,
              },
            ],
            recent: [
              {
                at: 1_800_000_000,
                provider: 'claude',
                tokens: 1370,
                requests: 2,
                cost: 0,
                priced: false,
              },
            ],
          },
        };
      }
      if (action === 'session') {
        return {
          ok: true,
          plugin: {
            model: 'claude-opus-5-5',
            input: 10,
            cached: 2000,
            cacheWrite: 300,
            output: 40,
            reasoning: 12,
            requests: 2,
            cost: 0,
            priced: false,
            contextUsed: 2310,
          },
        };
      }
      return answers(action, p);
    },
    { pricing },
  );

  const snap = (await (await request('GET', '/api/p/usage')).json()) as {
    priceVersion?: string;
    priceRevision?: string;
  };
  expect(snap.priceVersion).toBeUndefined();
  expect(snap.priceRevision).toBeUndefined();

  const cost = (await (await request('GET', '/api/p/usage/cost?days=7')).json()) as {
    priceVersion?: string;
    priceRevision?: string;
    rows: Array<Record<string, unknown>>;
    recent: Array<Record<string, unknown>>;
  };
  expect(cost.priceVersion).toBeUndefined();
  expect(cost.priceRevision).toBeUndefined();
  expect(cost.rows).toHaveLength(2);
  for (const row of cost.rows) {
    expect(row).toMatchObject({
      input: 1000,
      cached: 200,
      cacheWrite: 50,
      output: 120,
      reasoning: 30,
      requests: 2,
      cost: 0,
      priced: false,
    });
  }
  expect(of('cost').every((p) => p.pricingDisabled === true && p.prices === undefined && p.pricingRevision === undefined)).toBe(true);
  expect(of('pricing')).toEqual([]);

  const sess = (await (await session(request, 'claude', SESSION)).json()) as Record<string, unknown>;
  expect(sess).toEqual({
    model: 'claude-opus-5-5',
    input: 10,
    cached: 2000,
    cacheWrite: 300,
    output: 40,
    reasoning: 12,
    requests: 2,
    cost: 0,
    priced: false,
    contextUsed: 2310,
  });
  expect(of('session')).toEqual([{ kind: 'claude', session: SESSION, pricingDisabled: true }]);
  expect(of('pricing')).toEqual([]);

  // Re-enabling pricing notifies usage to invalidate caches and re-query with pricing enabled.
  pricing.state.enabled = true;
  pricing.state.selected = undefined;
  pricing.state.own = undefined;
  pricing.notify();
  const snapOn = (await (await request('GET', '/api/p/usage')).json()) as {
    priceVersion?: string;
    priceRevision?: string;
  };
  expect(snapOn.priceVersion).toMatch(/^[0-9a-f]{64}$/);
  expect(snapOn.priceRevision).toMatch(/^[0-9a-f]{64}$/);
  const costOn = (await (await request('GET', '/api/p/usage/cost?days=7')).json()) as { priceVersion?: string; priceRevision?: string };
  expect(costOn.priceVersion).toBe(snapOn.priceVersion);
  expect(costOn.priceRevision).toBe(snapOn.priceRevision);
  expect(of('cost').length).toBe(4);
});

test('a prefix collision counts once per node and model, even with multiple days', async () => {
  const { request } = await withHub((action, p) =>
    action !== 'cost'
      ? answers(action, p)
      : {
          ok: true,
          plugin: {
            files: 2,
            rows: ['2026-11-16', '2026-11-15'].map((day) => ({
              day,
              provider: 'codex',
              model: 'gpt-5.99',
              priced: false,
              priceBasis: ['prefix-conflict'],
            })),
          },
        },
  );
  const response = await request('GET', '/api/p/usage/cost?days=7');
  expect(await response.json()).toMatchObject({
    machines: { gpu: { prefixConflicts: 1 }, box: { prefixConflicts: 1 } },
  });
});

test('offline usage rejects both refresh routes and keeps reading spend from local logs', async () => {
  const { request, of } = await withHub(answers, {
    offline: true,
    useEventDriven: true,
  });
  for (const path of ['/api/p/usage/refresh', '/api/m/box/p/usage/agy-read']) {
    const res = await request('POST', path);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'offline' });
  }
  expect((await request('GET', '/api/p/usage/cost?days=7')).status).toBe(200);
  expect(of('cost')).toHaveLength(2);
  expect(of('limits')).toHaveLength(0);
});
