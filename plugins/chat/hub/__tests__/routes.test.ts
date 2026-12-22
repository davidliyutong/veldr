import { CLAUDE_SDK, tarballURL } from '../../../../backend/shared/artifacts/pins/claude-sdk.ts';
import { afterEach, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import * as agentkinds from '../../../../backend/shared/agents/kinds.ts';
import * as chat from '../../../../backend/shared/proto/chatproto/index.ts';
import { tempDir } from '../../../../backend/shared/testdata/tempdir.ts';
import { checkGuarded, type TestHub } from '../../../../backend/kernel/testing.ts';
import { Registry } from '../../../providers/hub/registry.ts';
import { registry as registryToken } from '../../../providers/hub/contract.ts';
import { SavedHandoverStore } from '../handover.ts';
import { hostSettings } from '../settings.ts';
import { chatState, rig, testChat, type Rig, type RigOptions } from '../../tests/fixtures/testing.ts';

const rigs: Rig[] = [];
const start = async (o: RigOptions = {}) => {
  const r = await rig(o);
  rigs.push(r);
  return r;
};
afterEach(async () => {
  for (const r of rigs.splice(0)) await r.stop();
});

const m = (path: string) => `/api/m/gpu/p/chat/${path}`;
const kinds = agentkinds.chatKinds().map((k) => k.id);

describe('routes', () => {
  test('cold ordinary and refreshed session reads share one host request and overlay independent rows', async () => {
    const r = await start();
    r.host.sessions = [{ sessionId: 's-coalesce', cwd: '/work', title: 'shared' }];
    const options = { kind: 'codex', cwd: '/work', cursor: '', signal: new AbortController().signal };
    const [first, second] = await Promise.all([r.board.sessions('gpu', { ...options, refresh: true }), r.board.sessions('gpu', options)]);
    expect(r.host.count(chat.Op.Sessions)).toBe(1);
    expect(first.sessions).toEqual(second.sessions);
    expect(first.sessions[0]).not.toBe(second.sessions[0]);
    r.board.invalidateMachine('gpu');
    await r.board.sessions('gpu', options);
    expect(r.host.count(chat.Op.Sessions)).toBe(2);
  });

  test('Full-only availability follows policy even with a warm cache and an initially unconfigured host', async () => {
    const r = await start();
    r.settings.onChange((ch) => r.board.settingsChanged(ch, AbortSignal.timeout(5000)));
    r.host.agents.set('pi', true);
    const available = async () => {
      const [code, out] = await r.call('POST', m('agents'));
      expect(code).toBe(200);
      return (out.agents as { kind: string; available: boolean }[]).find((a) => a.kind === 'pi')!.available;
    };
    expect(await available()).toBe(false);
    r.settings.set('chat.allowFullAccess', 'gpu', true);
    const n = r.host.requests.length;
    expect(await available()).toBe(true);
    expect(r.host.ops(n)).toEqual(['configure', 'agents']);
    r.settings.set('chat.allowFullAccess', 'gpu', false);
    expect(await available()).toBe(false);
  });
  test("a user's hidden sessions are left out of their list only, and shown again", async () => {
    const r = await start({
      host: (f) =>
        void (f.sessions = [
          { sessionId: 's1', cwd: '/w' },
          { sessionId: 's2', cwd: '/w' },
        ]),
    });
    const as = async (user: string, method: string, path: string, body?: string) => {
      const res = await r.request(method, path, { body, user });
      return [res.status, (await res.json()) as Record<string, unknown>] as const;
    };
    const list = async (user: string) =>
      (
        (await as(user, 'POST', m('sessions?kind=codex&cwd=/w&refresh=1')))[1].sessions as Array<{ sessionId: string; hidden?: boolean }>
      ).map((s) => `${s.sessionId}${s.hidden ? ' hidden' : ''}`);
    const hide = (user: string, body: Record<string, unknown>) => as(user, 'POST', m('sessions/hide'), JSON.stringify(body));
    expect(await hide('ann', { kind: 'codex', sessionId: 's1', hidden: true })).toEqual([200, { ok: true }]);
    expect(r.lastAudit()).toMatchObject({ event: 'chat.sessions_hide', kind: 'codex', session: 's1', hidden: true });
    expect(await list('ann')).toEqual(['s1 hidden', 's2']);
    // Another user, another kind: not hidden.
    expect(await list('bob')).toEqual(['s1', 's2']);
    expect(
      ((await as('ann', 'POST', m('sessions?kind=claude&cwd=/w&refresh=1')))[1].sessions as Array<{ hidden?: boolean }>).some(
        (s) => s.hidden,
      ),
    ).toBe(false);
    for (const bad of [
      { kind: 'bash', sessionId: 's1', hidden: true },
      { kind: 'codex', sessionId: '../x', hidden: true },
      { kind: 'codex', sessionId: 's1' },
    ])
      expect((await hide('ann', bad))[0]).toBe(400);
    expect(await hide('ann', { kind: 'codex', sessionId: 's1', hidden: false })).toEqual([200, { ok: true }]);
    expect(await list('ann')).toEqual(['s1', 's2']);
    // A removed machine takes them.
    await hide('ann', { kind: 'codex', sessionId: 's2', hidden: true });
    r.hub.forget('gpu');
    expect(await list('ann')).toEqual(['s1', 's2']);
  });

  test('the routes, and the guards of those that change', async () => {
    const r = await start();
    const routes = r.hub.http.app.routes
      .filter((x) => x.path.includes('/p/chat'))
      .map((x) => `${x.method} ${x.path}`)
      .filter((x, i, all) => all.indexOf(x) === i);
    expect(routes).toEqual([
      'GET /api/p/chat/hosts',
      'GET /api/p/chat/states',
      'GET /api/p/chat/ws',
      'GET /api/m/:id/p/chat/agents',
      'POST /api/m/:id/p/chat/agents',
      'GET /api/m/:id/p/chat/chats',
      'POST /api/m/:id/p/chat/sessions',
      'POST /api/m/:id/p/chat/sessions/hide',
      'POST /api/m/:id/p/chat/new',
      'POST /api/m/:id/p/chat/close',
      'DELETE /api/m/:id/p/chat/chat',
      'POST /api/m/:id/p/chat/archive',
      'POST /api/m/:id/p/chat/unarchive',
      'POST /api/m/:id/p/chat/seen',
      'POST /api/m/:id/p/chat/handoff',
      'POST /api/m/:id/p/chat/trust',
      'POST /api/m/:id/p/chat/untrust',
      'GET /api/m/:id/p/chat/trusted',
      'POST /api/m/:id/p/chat/trusted',
      'POST /api/m/:id/p/chat/host/stop',
      'POST /api/m/:id/p/chat/host/restart',
      'GET /api/m/:id/p/chat/models',
      'POST /api/m/:id/p/chat/models',
      'POST /api/m/:id/p/chat/fork',
      'POST /api/m/:id/p/chat/switch',
      'POST /api/m/:id/p/chat/collab',
      'GET /api/m/:id/p/chat/export',
      'GET /api/m/:id/p/chat/events',
    ]);
    const { problems, checked } = await checkGuarded({ ...r, subjects: new Set(['chat']) } as unknown as TestHub, { machine: 'gpu' });
    expect(problems).toEqual([]);
    expect(checked.length).toBe(19);
    // Off, every route answers plugin_disabled.
    r.settings.set('plugins.chat.enabled', '', false);
    await r.hub.plugins.idle();
    expect(await r.call('GET', '/api/p/chat/states')).toEqual([404, { error: 'plugin_disabled', message: 'plugin_disabled' }]);
  });

  // Each route is one request of the machine's chat host, which a change
  // starts when none serves; what it takes is checked on the hub first.
  // A POST while a GET is under way starts the host: it does not share the
  // GET's listing, which finds none running.
  test('a POST of agents does not join a GET under way', async () => {
    const r = await start();
    r.host.running = false;
    r.host.agents.set('claude', true);
    const [peek, started] = await Promise.all([r.call('GET', m('agents')), r.call('POST', m('agents'))]);
    expect(peek).toMatchObject([409, { error: 'not_running' }]);
    expect(started[0]).toBe(200);
    expect(r.host.running).toBe(true);
  });

  test('requests', async () => {
    const r = await start();
    const f = r.host;
    f.running = false;
    f.agents.set('claude', true);
    f.sessions = [{ sessionId: '0c1d', cwd: '/w', title: 'earlier' }];

    // A GET finds no host and starts none.
    expect(await r.call('GET', m('agents'))).toMatchObject([409, { error: 'not_running' }]);
    expect(f.running).toBe(false);
    let [code, out] = await r.call('POST', m('agents'));
    expect(code).toBe(200);
    const agents = out.agents as Array<Record<string, unknown>>;
    expect(agents.map((a) => a.kind)).toEqual(kinds);
    expect(agents[0]).toEqual({ kind: 'claude', available: true });
    expect(f.opens).toEqual([false, true]);
    expect(f.requests[0].kinds).toEqual(kinds);
    expect(r.lastAudit()).toMatchObject({ event: 'chat.agents', plugin: 'chat', machine: 'gpu', status: 200 });
    [code, out] = await r.call('GET', m('agents'));
    expect([code, (out.agents as unknown[]).length]).toEqual([200, kinds.length]);

    [code, out] = await r.call('GET', m('chats'));
    expect([code, out]).toEqual([200, { chats: [] }]);

    for (const q of [
      'kind=bash&cwd=/w',
      'kind=claude&cwd=w',
      'kind=claude&cwd=/w/../x',
      'kind=claude&cwd=/w/',
      'kind=claude&cwd=/w&cursor=' + 'x'.repeat(4097),
    ])
      expect([q, ...(await r.call('POST', m('sessions?' + q)))]).toMatchObject([q, 400, { error: 'bad_request' }]);
    [code, out] = await r.call('POST', m('sessions?kind=codex&cwd=/w/x&cursor=c1'));
    expect([code, out]).toEqual([200, { sessions: [{ sessionId: '0c1d', cwd: '/w', title: 'earlier' }], nextCursor: 'next', hides: true }]);
    expect(r.lastAudit()).toMatchObject({ event: 'chat.sessions', kind: 'codex', cwd: '/w/x', status: 200 });
    expect(f.requests.at(-1)).toEqual({ op: 'sessions', kind: 'codex', cwd: '/w/x', cursor: 'c1' });
    // Listing sessions may run the agent: the host took the settings before.
    expect(f.requests.at(-2)?.op).toBe(chat.Op.Configure);

    for (const body of [
      '{',
      '{"kind":"bash","cwd":"/w"}',
      '{"kind":"claude","cwd":"rel"}',
      '{"kind":"claude","cwd":"/w","resume":"-x"}',
      '{"kind":"claude","cwd":"/w","import":true}',
      '{"kind":"claude","cwd":"/w","options":{"mode":"yolo"}}',
      '{"kind":"claude","cwd":"/w","options":{"model":"a\\nb"}}',
      '{"kind":"claude","cwd":"/w","options":{"models":["ok",""]}}',
      '{"kind":"claude","cwd":"/w","options":{"models":"m"}}',
      `{"kind":"claude","cwd":"/w","options":{"models":${JSON.stringify(Array.from({ length: chat.MAX_START_MODELS + 1 }, (_, i) => `m${i}`))}}}`,
      `{"kind":"claude","cwd":"/w","pad":"${'x'.repeat(64 << 10)}"}`,
    ])
      expect([body.slice(0, 60), ...(await r.call('POST', m('new'), body))]).toMatchObject([
        body.slice(0, 60),
        400,
        { error: 'bad_request' },
      ]);
    // A host started again takes the settings anew before a new chat.
    f.pid = 2;
    let n = f.requests.length;
    [code, out] = await r.call(
      'POST',
      m('new'),
      '{"kind":"claude","cwd":"/w","resume":"5f0c","import":true,"options":{"model":"m","mode":"full","models":["n","o"]}}',
    );
    const c = out.chat as chat.Chat;
    expect(code).toBe(200);
    expect(chat.validChatID(c.id)).toBe(true);
    expect(f.requests[n]).toEqual({ op: 'configure', settings: hostSettings(r.settings, 'gpu') });
    expect(f.requests[n + 1]).toEqual({
      op: 'new',
      kind: 'claude',
      cwd: '/w',
      resume: '5f0c',
      import: true,
      options: { model: 'm', mode: 'full', models: ['n', 'o'] },
      managed: { enabled: false, version: '' },
    });
    expect(r.lastAudit()).toMatchObject({
      event: 'chat.new',
      kind: 'claude',
      cwd: '/w',
      resume: '5f0c',
      import: true,
      mode: 'full',
      chat: c.id,
    });
    n = f.requests.length;
    await r.call('POST', m('new'), '{"kind":"codex","cwd":"/w"}');
    expect(f.ops(n)).toEqual(['new']);
    // As the watch does.
    r.settings.onChange((ch) => r.board.settingsChanged(ch, AbortSignal.timeout(5000)));
    r.settings.set('chat.allowFullAccess', 'gpu', true);
    n = f.requests.length;
    await r.call('POST', m('new'), '{"kind":"codex","cwd":"/w"}');
    expect(f.ops(n)).toEqual(['configure', 'new']);
    expect(f.requests[n].settings?.allowFull).toBe(true);

    const id = c.id;
    for (const [method, path, op] of [
      ['POST', `close?chat=${id}`, 'close'],
      ['DELETE', `chat?chat=${id}`, 'delete'],
      ['POST', `archive?chat=${id}`, 'archive'],
      ['POST', `unarchive?chat=${id}`, 'unarchive'],
      ['POST', `seen?chat=${id}&seq=12`, 'seen'],
    ]) {
      expect(await r.call(method, m(path))).toEqual([200, {}]);
      expect(f.requests.at(-1)).toMatchObject({ op, chat: id });
      expect(r.lastAudit()).toMatchObject({ event: `chat.${op}`, chat: id, status: 200 });
    }
    expect(f.requests.at(-1)?.seq).toBe(12);
    expect(await r.call('POST', m('trust?cwd=/w/p'))).toEqual([200, {}]);
    expect(f.requests.at(-1)).toEqual({ op: 'trust', cwd: '/w/p' });
    expect(r.lastAudit()).toMatchObject({ event: 'chat.trust', cwd: '/w/p' });
    expect(await r.call('POST', m('untrust?cwd=/w/p'))).toEqual([200, {}]);
    expect(f.requests.at(-1)).toEqual({ op: 'untrust', cwd: '/w/p' });
    for (const path of [
      'close',
      'close?chat=x',
      `seen?chat=${id}`,
      `seen?chat=${id}&seq=-1`,
      'handoff?chat=C0123',
      'trust',
      'trust?cwd=rel',
      'trust?cwd=/a/../b',
      'untrust',
      'untrust?cwd=rel',
      'untrust?cwd=/a/../b',
    ])
      expect([path, (await r.call('POST', m(path)))[0]]).toEqual([path, 400]);
    expect((await r.call('DELETE', m('chat')))[0]).toBe(400);
  });

  // A GET route (which a browser sends without Origin from any page) never
  // starts the machine's chat host: it answers not_running.
  test('a GET starts no host', async () => {
    const r = await start();
    r.host.running = false;
    for (const path of ['agents', 'chats']) expect(await r.call('GET', m(path))).toMatchObject([409, { error: 'not_running' }]);
    expect((await r.call('GET', '/api/p/chat/states'))[0]).toBe(200);
    expect([404, 405]).toContain((await r.call('GET', m('sessions?kind=codex&cwd=/w')))[0]);
    expect(r.host.opens).toEqual([false, false]);
    expect(r.host.running).toBe(false);
    expect(r.host.requests).toEqual([]);
  });

  // The host's refusals keep their codes, with a status that fits; a host
  // of another protocol and a machine that is not connected are errors of
  // their own.

  test('the dependency doctor loses and reacquires only the current chat SDK probe', async () => {
    const r = await start();
    const status = async () => {
      const [code, report] = await r.call('GET', '/api/p/deps/doctor');
      expect(code).toBe(200);
      return (report.machines as { id: string; sdk: { state: string } }[]).find((m) => m.id === 'gpu')!.sdk.state;
    };
    const use = async () => {
      const [code] = await r.call('POST', m('new'), '{"kind":"claude","cwd":"/w"}');
      expect(code).toBe(200);
      expect(await status()).toBe('ready');
    };
    await use();
    for (const on of [false, true]) {
      r.settings.set('plugins.chat.enabled', '', on);
      await r.hub.plugins.idle();
      expect(await status()).toBe('unknown');
    }
    await use();
    expect(r.host.sdkAsks).toHaveLength(2);
  });

  test("a Claude Code chat waits for the machine's Agent SDK; one the machine cannot get is sdk_unavailable", async () => {
    const r = await start();
    const m = (p: string) => `/api/m/gpu/p/chat/${p}`;
    // Installed: the chat starts; another kind never asks.
    expect((await r.call('POST', m('new'), '{"kind":"claude","cwd":"/w"}'))[0]).toBe(200);
    expect(r.host.sdkAsks).toEqual([undefined]);
    expect((await r.call('POST', m('new'), '{"kind":"kimi","cwd":"/w"}'))[0]).toBe(200);
    expect(r.host.sdkAsks).toHaveLength(1);
    // Asked once per agent session.
    expect((await r.call('POST', m('new'), '{"kind":"claude","cwd":"/w"}'))[0]).toBe(200);
    expect(r.host.sdkAsks).toHaveLength(1);
    // Without it, and with the hub offline and no operator's copy, the
    // chat is refused and the host never asked.
    r.board.o.sdk.forget('gpu');
    r.host.sdk = 'missing';
    const news = r.host.requests.filter((q) => q.op === chat.Op.New).length;
    const [status, body] = await r.call('POST', m('new'), '{"kind":"claude","cwd":"/w"}');
    expect(status).toBe(503);
    expect(body.error).toBe(chat.Code.SdkUnavailable);
    expect(String(body.message)).toContain('the hub is offline');
    expect(String(body.message)).toContain('--seed-dir');
    expect(r.host.requests.filter((q) => q.op === chat.Op.New)).toHaveLength(news);
  });

  // What a machine or a download says of a URL reaches the page and the
  // audit log by its origin and path only: the user information, query and
  // fragment, where credentials go, never.
  test('an sdk_unavailable answer and its audit record name URLs by their origin and path only', async () => {
    const reg = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('no', { status: 404 }) });
    try {
      const registry = `http://127.0.0.1:${reg.port}`;
      const r = await start({ sdk: { offline: false, registry } });
      r.host.sdk = 'missing';
      r.host.sdkError =
        'download https://u:s3cret@mirror.example/npm/x.tgz?token=t0ken: exit status 22 (https://u:s3cret@mirror.example/a#fr4g)';
      const [status, body] = await r.call('POST', m('new'), '{"kind":"claude","cwd":"/w"}');
      expect([status, body.error]).toEqual([503, chat.Code.SdkUnavailable]);
      expect(r.host.sdkAsks).toEqual([tarballURL(CLAUDE_SDK, registry)]);
      const rec = r.audit.records().filter((a) => a.event === 'chat.sdk_install');
      expect(rec).toEqual([expect.objectContaining({ plugin: 'chat', machine: 'gpu', source: 'download', ok: false })]);
      for (const text of [JSON.stringify(body), JSON.stringify(rec)]) {
        for (const secret of ['s3cret', 't0ken', 'fr4g']) expect(text).not.toContain(secret);
        expect(text).toContain('https://mirror.example/npm/x.tgz');
      }
      expect(String(body.message)).toContain(`the hub could not download ${registry}/@anthropic-ai/claude-agent-sdk/-/`);
    } finally {
      reg.stop(true);
    }
  });

  test('errors', async () => {
    const r = await start();
    const f = r.host;
    const id = chat.newChatID();
    for (const [code, status] of [
      [chat.Code.UnknownChat, 404],
      [chat.Code.Busy, 409],
      [chat.Code.ProbeBusy, 429],
      [chat.Code.TooMany, 409],
      [chat.Code.BadRequest, 400],
      [chat.Code.StartFailed, 502],
      [chat.Code.Unsupported, 422],
      [chat.Code.NotAllowed, 403],
      [chat.Code.Sleeping, 409],
      ['not_running', 409],
      ['upgrading', 503],
      ['no_terminal_core', 503],
      [chat.Code.UnsafeFolder, 403],
    ] as const) {
      f.reqErr.set(chat.Op.Close, { code, message: 'm' });
      expect([code, ...(await r.call('POST', m(`close?chat=${id}`)))]).toEqual([code, status, { error: code, message: 'm' }]);
      expect(r.lastAudit()).toMatchObject({ event: 'chat.close', chat: id, status, error: code });
    }
    f.proto = 1;
    expect(await r.call('GET', m('chats'))).toMatchObject([502, { error: 'protocol' }]);
    f.proto = chat.PROTO;
    // A host that refuses its settings still gets the request.
    f.reqErr.set(chat.Op.Configure, { code: chat.Code.BadRequest, message: 'm' });
    expect((await r.call('POST', m('new'), '{"kind":"claude","cwd":"/w"}'))[0]).toBe(200);
    expect(f.count(chat.Op.New)).toBe(1);
    f.openErr = 'offline';
    expect(await r.call('GET', m('chats'))).toMatchObject([409, { error: 'offline' }]);
    f.openErr = '';
    // A machine without a session.
    await r.setEnabled('gpu', false);
    expect(await r.call('GET', m('chats'))).toMatchObject([409, { error: 'offline' }]);
    expect(await r.call('GET', '/api/m/nope/p/chat/chats')).toMatchObject([404, { error: 'unknown' }]);
  });

  // A handoff attaches without the log, sends the command and answers what
  // the host answered it.
  test('handoff', async () => {
    const id = chat.newChatID();
    const r = await start({ host: (h) => h.chats.set(id, testChat({ id, kind: 'claude' })) });
    const f = r.host;
    expect(await r.call('POST', m(`handoff?chat=${id}`))).toEqual([200, {}]);
    expect(r.lastAudit()).toMatchObject({ event: 'chat.handoff', chat: id, status: 200 });
    const req = f.requests.at(-1)!;
    expect([req.op, req.chat]).toEqual(['attach', id]);
    // After every stored event, as the largest sequence number the chat
    // host takes (a larger one is refused as bad_request).
    expect(req.from).toBe(chat.AFTER_ALL);
    expect(chat.AFTER_ALL).toBe(Number.MAX_SAFE_INTEGER);
    expect(f.commands.map((c) => c.op)).toEqual(['handoff']);
    f.ackErr.set(chat.CommandOp.Handoff, { code: chat.Code.Busy, message: 'a turn runs' });
    expect(await r.call('POST', m(`handoff?chat=${id}`))).toMatchObject([409, { error: 'busy' }]);
    expect(await r.call('POST', m(`handoff?chat=${chat.newChatID()}`))).toMatchObject([404, { error: 'unknown_chat' }]);
  });

  test('trusted folders and the hosts', async () => {
    const r = await start();
    const f = r.host;
    f.running = false;
    f.trusted = [{ cwd: '/work/proj', at: '2026-01-01T00:00:00Z' }];

    // GET trusted never starts a stopped host; POST trusted does.
    expect((await r.call('GET', m('trusted')))[0]).toBe(409);
    expect(f.running).toBe(false);
    // GET hosts lists the machines without starting any host.
    let [code, out] = await r.call('GET', '/api/p/chat/hosts');
    expect(code).toBe(200);
    expect(out.hosts).toEqual([
      { machine: 'gpu', label: 'gpu', machineStatus: 'ready', running: false, status: 'stopped', totalChats: 0, sessions: [] },
      { machine: 'box', label: 'box', machineStatus: 'disabled', running: false, status: 'offline', totalChats: 0, sessions: [] },
    ]);
    expect(f.running).toBe(false);

    [code, out] = await r.call('POST', m('trusted'));
    expect([code, out]).toEqual([200, { trusted: [{ cwd: '/work/proj', at: '2026-01-01T00:00:00Z' }] }]);
    expect(r.lastAudit()).toMatchObject({ event: 'chat.trusted', status: 200 });
    expect((await r.call('GET', m('trusted')))[0]).toBe(200);

    f.hostStatus = {
      proto: chat.PROTO,
      version: 'v1.2.3',
      pid: 4242,
      terminalId: 't3',
      startedAt: '2026-01-01T00:00:00Z',
      conns: 0,
      watchers: 0,
      liveAgents: 1,
      totalChats: 2,
      totalBytes: 0,
      ending: 0,
      settings: chat.defaultHostSettings(),
      sessions: [
        {
          chat: 'c0123456789abcdef',
          kind: 'claude',
          title: 'Fix bug',
          cwd: '/work/proj',
          sessionId: '',
          state: chat.State.Idle,
          status: chat.Status.Idle,
          pid: 5555,
          updated: '2026-01-01T00:00:00Z',
          bytes: 0,
        },
      ],
    };
    [code, out] = await r.call('GET', '/api/p/chat/hosts?refresh=1');
    const [gpu, box] = out.hosts as Array<Record<string, unknown>>;
    expect(gpu).toEqual({
      machine: 'gpu',
      label: 'gpu',
      machineStatus: 'ready',
      running: true,
      status: 'running',
      pid: 4242,
      version: 'v1.2.3',
      proto: chat.PROTO,
      terminalId: 't3',
      startedAt: '2026-01-01T00:00:00Z',
      liveAgents: 1,
      totalChats: 2,
      settings: chat.defaultHostSettings(),
      sessions: f.hostStatus.sessions,
    });
    expect(box).toMatchObject({ running: false, status: 'offline' });

    // A host that cannot tell its status is an error of its own.
    f.reqErr.set(chat.Op.HostStatus, { code: chat.Code.Failed, message: 'no status' });
    [code, out] = await r.call('GET', '/api/p/chat/hosts?refresh=1');
    expect((out.hosts as unknown[])[0]).toEqual({
      machine: 'gpu',
      label: 'gpu',
      machineStatus: 'ready',
      running: false,
      status: 'error',
      totalChats: 0,
      sessions: [],
      error: 'failed',
      message: 'no status',
    });
    f.reqErr.delete(chat.Op.HostStatus);

    // host/stop ends a host that runs nothing, refused while one works.
    f.reqErr.set(chat.Op.Shutdown, { code: chat.Code.Busy, message: 'working' });
    expect((await r.call('POST', m('host/stop')))[0]).toBe(409);
    const [busy, body] = await r.call('POST', m('host/restart'));
    expect([busy, body.error]).toEqual([409, 'busy']);
    f.reqErr.delete(chat.Op.Shutdown);
    expect(await r.call('POST', m('host/restart'))).toEqual([200, { version: 'test', modes: [...chat.MODES] }]);
    expect((await r.call('POST', m('host/stop')))[0]).toBe(200);
    expect(r.lastAudit()).toMatchObject({ event: 'chat.host_stop', status: 200 });
    expect(f.running).toBe(false);
    expect((await r.call('POST', m('host/restart')))[0]).toBe(409);
    expect((await r.call('POST', m('host/stop')))[0]).toBe(409);
  });

  test('new chat with workspace injects vault preset env, reports summary, and never audits values', async () => {
    let locked = false;
    const seen: Array<{ machine: string; ws: string }> = [];
    const r = await start({
      workspaceEnv: async (machine, ws) => {
        seen.push({ machine, ws });
        if (locked) return { env: {} as Record<string, string>, names: [], presets: ['p1'], missing: [], locked: true };
        return {
          env: { CHAT_SECRET: 'chat-secret-val' } as Record<string, string>,
          names: ['CHAT_SECRET'],
          presets: ['p1'],
          missing: ['OLD_KEY'],
          locked: false,
        };
      },
    });
    const [code, body] = await r.call('POST', m('new'), JSON.stringify({ kind: 'claude', cwd: '/w', workspace: 'ws-9' }));
    expect(code).toBe(200);
    expect(seen).toEqual([{ machine: 'gpu', ws: 'ws-9' }]);
    expect(body.vault).toEqual({ injected: 1, missing: ['OLD_KEY'] });
    const req = r.host.requests.find((q) => q.op === chat.Op.New)!;
    expect(req.env).toEqual({ CHAT_SECRET: 'chat-secret-val' });
    expect(r.lastAudit()).toMatchObject({ event: 'chat.new', vault_env: ['CHAT_SECRET'], vault_presets: ['p1'] });
    expect(r.audit.text()).not.toContain('chat-secret-val');

    locked = true;
    const [code2, body2] = await r.call('POST', m('new'), JSON.stringify({ kind: 'claude', cwd: '/w', workspace: 'ws-9' }));
    expect(code2).toBe(200);
    expect(body2.vault).toEqual({ injected: 0, locked: true });
    expect(r.host.requests.filter((q) => q.op === chat.Op.New).at(-1)!.env).toBeUndefined();

    // Fork and switch resolve fresh workspaceEnv too: fail closed when locked or workspace omitted,
    // inject fresh env and audit only names (never values) when unlocked.
    const srcId = (body.chat as chat.Chat).id;
    const [fkLockedCode, fkLockedBody] = await r.call('POST', m('fork'), JSON.stringify({ chat: srcId, workspace: 'ws-9' }));
    expect(fkLockedCode).toBe(200);
    expect(fkLockedBody.vault).toEqual({ injected: 0, locked: true });
    expect(r.host.requests.filter((q) => q.op === chat.Op.Fork).at(-1)!.env).toBeUndefined();

    const [swNoWsCode, swNoWsBody] = await r.call('POST', m('switch'), JSON.stringify({ chat: srcId, targetKind: 'codex' }));
    expect(swNoWsCode).toBe(200);
    expect(swNoWsBody.vault).toBeUndefined();
    expect(r.host.requests.filter((q) => q.op === chat.Op.Switch).at(-1)!.env).toBeUndefined();

    locked = false;
    const [fkCode, fkBody] = await r.call('POST', m('fork'), JSON.stringify({ chat: srcId, workspace: 'ws-9' }));
    expect(fkCode).toBe(200);
    expect(fkBody.vault).toEqual({ injected: 1, missing: ['OLD_KEY'] });
    expect(r.host.requests.filter((q) => q.op === chat.Op.Fork).at(-1)!.env).toEqual({ CHAT_SECRET: 'chat-secret-val' });
    expect(r.lastAudit()).toMatchObject({ event: 'chat.fork', vault_env: ['CHAT_SECRET'], vault_presets: ['p1'] });

    const [swCode, swBody] = await r.call('POST', m('switch'), JSON.stringify({ chat: srcId, targetKind: 'codex', workspace: 'ws-9' }));
    expect(swCode).toBe(200);
    expect(swBody.vault).toEqual({ injected: 1, missing: ['OLD_KEY'] });
    expect(r.host.requests.filter((q) => q.op === chat.Op.Switch).at(-1)!.env).toEqual({ CHAT_SECRET: 'chat-secret-val' });
    expect(r.lastAudit()).toMatchObject({ event: 'chat.switch', vault_env: ['CHAT_SECRET'], vault_presets: ['p1'] });
    expect(r.audit.text()).not.toContain('chat-secret-val');
  });

  test('models, fork, switch and export routes', async () => {
    const r = await start();
    const registry = r.hub.plugins.optional(registryToken).current() as Registry;
    const known = (machine = 'gpu') => registry.models(registry.agent('claude')!, { machine });
    const f = r.host;
    f.modelsByKind.set('claude', {
      models: [{ value: 'claude-sonnet-4-6', name: 'Sonnet 4.6' }],
      fetchedAt: '2026-01-02T03:04:05Z',
    });

    // GET /models validates kind and does not start host when stopped.
    f.running = false;
    expect((await r.call('GET', m('models?kind=nope')))[0]).toBe(400);
    expect(await r.call('GET', m('models?kind=claude'))).toMatchObject([409, { error: 'not_running' }]);
    expect(await known()).toMatchObject({ models: [], unavailable: true });
    expect(await known('box')).toMatchObject({ models: [], unavailable: true });
    expect(f.running).toBe(false);

    // POST /models starts host, ensures Claude SDK, refreshes models and audits.
    let [code, out] = await r.call('POST', m('models'), JSON.stringify({ kind: 'claude', cwd: '/w' }));
    expect(code).toBe(200);
    expect(out).toEqual({
      models: [{ value: 'claude-sonnet-4-6', name: 'Sonnet 4.6' }],
      fetchedAt: '2026-01-02T03:04:05Z',
    });
    expect(f.requests.at(-1)).toEqual({ op: chat.Op.Models, kind: 'claude', cwd: '/w', refresh: true });
    expect(r.lastAudit()).toMatchObject({ event: 'chat.models', kind: 'claude', cwd: '/w', refresh: true, status: 200 });

    // GET /models now reads cached list from the running host.
    [code, out] = await r.call('GET', m('models?kind=claude'));
    expect(code).toBe(200);
    expect(out.models).toEqual([{ value: 'claude-sonnet-4-6', name: 'Sonnet 4.6' }]);
    expect(f.requests.at(-1)).toEqual({ op: chat.Op.Models, kind: 'claude', refresh: false });
    expect((await known()).models).toEqual([{ id: 'claude-sonnet-4-6', name: 'Sonnet 4.6' }]);
    f.modelsByKind.delete('claude');
    expect(await known()).toEqual({ models: [], discoveredCount: 0 });

    // Create a chat, then fork, switch, and export it.
    const [, created] = await r.call('POST', m('new'), JSON.stringify({ kind: 'claude', cwd: '/w' }));
    const srcId = (created.chat as chat.Chat).id;

    expect((await r.call('POST', m('fork'), JSON.stringify({ chat: 'bad' })))[0]).toBe(400);
    [code, out] = await r.call('POST', m('fork'), JSON.stringify({ chat: srcId, upToSeq: 4, title: 'Branch A' }));
    expect(code).toBe(200);
    const forkedId = (out.chat as chat.Chat).id;
    expect(chat.validChatID(forkedId)).toBe(true);
    expect(f.requests.at(-1)).toEqual({
      op: chat.Op.Fork,
      chat: srcId,
      upToSeq: 4,
      title: 'Branch A',
      managed: { enabled: false, version: '' },
    });
    expect(r.lastAudit()).toMatchObject({ event: 'chat.fork', chat: srcId, upToSeq: 4, forked_chat: forkedId, status: 200 });
    // A side chat: the host says where it forks, so a bound is not passed on.
    [code, out] = await r.call('POST', m('fork'), JSON.stringify({ chat: srcId, side: true, upToSeq: 4, title: 'why?' }));
    expect(code).toBe(200);
    expect(f.requests.at(-1)).toEqual({
      op: chat.Op.Fork,
      chat: srcId,
      side: true,
      title: 'why?',
      managed: { enabled: false, version: '' },
    });
    expect(r.lastAudit()).toMatchObject({ event: 'chat.fork', chat: srcId, side: true, status: 200 });
    expect((await r.call('POST', m('fork'), JSON.stringify({ chat: srcId, side: 'yes' })))[0]).toBe(400);

    expect((await r.call('POST', m('switch'), JSON.stringify({ chat: srcId, targetKind: 'nope' })))[0]).toBe(400);
    [code, out] = await r.call(
      'POST',
      m('switch'),
      JSON.stringify({ chat: srcId, targetKind: 'codex', options: { model: 'gpt-5', mode: 'plan' } }),
    );
    expect(code).toBe(200);
    const switchedId = (out.chat as chat.Chat).id;
    expect((out.chat as chat.Chat).kind).toBe('codex');
    expect(f.requests.at(-1)).toEqual({
      op: chat.Op.Switch,
      chat: srcId,
      targetKind: 'codex',
      options: { model: 'gpt-5', mode: 'plan' },
      managed: { enabled: false, version: '' },
    });
    expect(r.lastAudit()).toMatchObject({
      event: 'chat.switch',
      chat: srcId,
      targetKind: 'codex',
      mode: 'plan',
      switched_chat: switchedId,
      status: 200,
    });

    f.exportedMarkdown = '# Conversation Handoff\n\n### User\n\nhi';
    [code, out] = await r.call('GET', m(`export?chat=${srcId}&upToSeq=2`));
    expect([code, out]).toEqual([200, { markdown: '# Conversation Handoff\n\n### User\n\nhi' }]);
    expect(f.requests.at(-1)).toEqual({ op: chat.Op.Export, chat: srcId, upToSeq: 2 });

    // Custom maxBytes and lossless raw JSON export.
    [code, out] = await r.call('GET', m(`export?chat=${srcId}&maxBytes=65536`));
    expect(code).toBe(200);
    expect(f.requests.at(-1)).toEqual({ op: chat.Op.Export, chat: srcId, maxBytes: 65536 });
    expect((await r.call('GET', m(`export?chat=${srcId}&maxBytes=100`)))[0]).toBe(400);
    expect((await r.call('GET', m(`export?chat=${srcId}&format=xml`)))[0]).toBe(400);

    f.exportedData = {
      version: 1,
      exportedAt: '2026-01-01T00:00:00Z',
      chat: {
        id: srcId,
        kind: 'claude',
        title: 'Test',
        cwd: '/w',
        sessionId: '',
        state: chat.State.Idle,
        created: '2026-01-01T00:00:00Z',
        updated: '2026-01-01T00:00:00Z',
        seq: 1,
      },
      events: [{ seq: 1, t: chat.EventType.Turn, state: chat.TurnState.Error, error: { code: 'failed', message: 'm', stderr: 'SECRET' } }],
    };
    [code, out] = await r.call('GET', m(`export?chat=${srcId}&format=json`));
    expect(code).toBe(200);
    expect(out.format).toBe('json');
    expect((out.data as chat.ChatExport).events[0]?.error?.stderr).toBe('SECRET');
    expect(f.requests.at(-1)).toEqual({ op: chat.Op.Export, chat: srcId, format: 'json' });

    // Sessions cache hit vs ?refresh=1 bypass.
    f.sessions = [{ sessionId: 's-cache', cwd: '/w', title: 'cached' }];
    const beforeSess = f.count(chat.Op.Sessions);
    expect((await r.call('POST', m('sessions?kind=claude&cwd=/w')))[0]).toBe(200);
    expect((await r.call('POST', m('sessions?kind=claude&cwd=/w')))[0]).toBe(200);
    expect(f.count(chat.Op.Sessions)).toBe(beforeSess + 1);
    expect((await r.call('POST', m('sessions?kind=claude&cwd=/w&refresh=1')))[0]).toBe(200);
    expect(f.count(chat.Op.Sessions)).toBe(beforeSess + 2);
  });

  test('events route validates bounds, pages before/after, and never starts host', async () => {
    const id = chat.newChatID();
    const evs: chat.Event[] = [
      { seq: 1, t: chat.EventType.User, content: [{ type: 'text', text: 'one' }] },
      { seq: 2, t: chat.EventType.User, content: [{ type: 'text', text: 'two' }] },
      {
        seq: 3,
        t: chat.EventType.Turn,
        state: chat.TurnState.Error,
        error: { code: 'failed', message: 'boom', stderr: 'SECRET_TOKEN' },
      },
      { seq: 4, t: chat.EventType.User, content: [{ type: 'text', text: 'four' }] },
    ];
    const r = await start({
      host: (h) => {
        h.chats.set(id, testChat({ id, kind: 'claude', seq: 4 }));
        h.events.set(id, evs);
      },
    });
    // Validation errors.
    for (const q of [
      `events?chat=${id}`,
      `events?chat=${id}&before=3&after=1`,
      `events?chat=${id}&before=0`,
      `events?chat=${id}&after=-1`,
      `events?chat=${id}&before=4&limit=0`,
      `events?chat=${id}&before=4&limit=${chat.MAX_EVENTS_LIMIT + 1}`,
      'events?chat=bad&before=2',
    ]) {
      expect([q, (await r.call('GET', m(q)))[0]]).toEqual([q, 400]);
    }
    // Paging before and after.
    let [code, out] = await r.call('GET', m(`events?chat=${id}&before=4&limit=2`));
    expect(code).toBe(200);
    expect(out).toMatchObject({ first: 1, last: 4, hasEarlier: true, hasLater: true });
    expect((out.events as chat.Event[]).map((e) => e.seq)).toEqual([2, 3]);
    expect((out.events as chat.Event[])[1]?.error?.stderr).toBe('SECRET_TOKEN');
    expect(r.host.requests.at(-1)).toEqual({ op: chat.Op.Events, chat: id, before: 4, limit: 2 });

    [code, out] = await r.call('GET', m(`events?chat=${id}&after=2&limit=2`));
    expect(code).toBe(200);
    expect(out).toMatchObject({ first: 1, last: 4, hasEarlier: true, hasLater: false });
    expect((out.events as chat.Event[]).map((e) => e.seq)).toEqual([3, 4]);
    expect(r.host.requests.at(-1)).toEqual({ op: chat.Op.Events, chat: id, after: 2, limit: 2 });

    // Never starts a stopped host.
    r.host.end(false);
    expect(await r.call('GET', m(`events?chat=${id}&before=4`))).toMatchObject([409, { error: 'not_running' }]);
    expect(r.host.running).toBe(false);
  });

  test('cross-version Mode.Auto negotiation returns 409 chat_host_outdated on older hosts without sending bad_request', async () => {
    const srcId = chat.newChatID();
    const r = await start({
      host: (h) => {
        // Simulate an older chat host that does not advertise `modes` (no Mode.Auto support).
        h.modes = undefined;
        h.chats.set(srcId, testChat({ id: srcId, kind: 'claude' }));
      },
    });

    // Global defaultMode='auto' is downgraded to 'default' on Op.Configure for older hosts.
    r.settings.set('chat.permissionMode', 'gpu', chat.Mode.Auto);

    // POST /new with mode='auto' is intercepted by the hub with 409 chat_host_outdated
    // and never sent as Op.New to the older host (avoiding a bad_request failure there).
    let [code, out] = await r.call('POST', m('new'), JSON.stringify({ kind: 'agy', cwd: '/w', options: { mode: 'auto' } }));
    expect(code).toBe(409);
    expect(out.error).toBe('chat_host_outdated');
    const cfgReq = r.host.requests.find((req) => req.op === chat.Op.Configure);
    expect(cfgReq?.settings?.defaultMode).toBe(chat.Mode.Default);
    expect(r.host.requests.some((req) => req.op === chat.Op.New)).toBe(false);

    // POST /switch with mode='auto' is likewise intercepted with 409 chat_host_outdated.
    [code, out] = await r.call('POST', m('switch'), JSON.stringify({ chat: srcId, targetKind: 'agy', options: { mode: 'auto' } }));
    expect(code).toBe(409);
    expect(out.error).toBe('chat_host_outdated');
    expect(r.host.requests.some((req) => req.op === chat.Op.Switch)).toBe(false);

    // Once the host upgrades and advertises Mode.Auto, POST /new succeeds with 200!
    r.host.modes = [...chat.MODES];
    [code, out] = await r.call('POST', m('new'), JSON.stringify({ kind: 'agy', cwd: '/w', options: { mode: 'auto' } }));
    expect(code).toBe(200);
    expect(r.host.requests.at(-1)).toMatchObject({ op: chat.Op.New, kind: 'agy', options: { mode: 'auto' } });
  });

  test('a standalone handover that committed before an error keeps its successor', async () => {
    const from = chat.newChatID();
    const handovers = new SavedHandoverStore(join(tempDir('chat-hand-'), 'hub.db'), () => {});
    const save = handovers.markHandedOver.bind(handovers);
    handovers.markHandedOver = (...args) => {
      save(...args);
      throw new Error('after commit');
    };
    const rig = await start({
      handovers,
      host: (h) => {
        h.chats.set(from, testChat({ id: from, kind: 'claude' }));
      },
    });
    const watch = rig.board.watch.record('gpu');
    watch.known = true;
    watch.states.set(from, { ...chatState('idle', 'idle', 1), id: from });
    const rev = watch.rev;
    const [status, body] = await rig.call('POST', m('switch'), JSON.stringify({ chat: from, targetKind: 'codex', handover: true }));
    expect(status).toBe(200);
    const link = { id: from, handedOverTo: (body.chat as chat.Chat).id };
    expect(watch.rev).toBeGreaterThan(rev);
    expect((await rig.call('GET', '/api/p/chat/states'))[1]).toMatchObject({
      machines: { gpu: { states: expect.arrayContaining([expect.objectContaining(link)]) } },
    });
    expect((await rig.call('GET', m('chats')))[1].chats).toContainEqual(expect.objectContaining(link));
    expect(rig.host.requests.some((req) => req.op === chat.Op.Delete)).toBe(false);
    expect(body.handover).toMatchObject({ fromSessionId: from, toSessionId: (body.chat as chat.Chat).id });
  });

  for (const confirmable of [true, false]) {
    test(`a separate writer's committed successor survives an uncertain reply, readable=${confirmable}`, async () => {
      const file = join(tempDir('chat-link-'), 'hub.db');
      const handovers = new SavedHandoverStore(file, () => {});
      const writer = new SavedHandoverStore(file, () => {});
      const source = chat.newChatID();
      handovers.markHandedOver = (...args) => {
        writer.markHandedOver(...args);
        throw new Error('commit response lost');
      };
      const confirm = handovers.confirmedBy.bind(handovers);
      if (!confirmable)
        handovers.confirmedBy = () => {
          throw new Error('storage unavailable');
        };
      const r = await start({
        handovers,
        host: (h) => {
          h.chats.set(source, testChat({ id: source, kind: 'claude' }));
        },
      });
      const [status, body] = await r.call('POST', m('switch'), JSON.stringify({ chat: source, targetKind: 'codex', handover: true }));
      const successor = writer.supersededBy('gpu', source);
      expect(successor).toBeTruthy();
      expect(r.host.requests.some((q) => q.op === chat.Op.Delete)).toBe(false);
      expect(status).toBe(confirmable ? 200 : 503);
      if (confirmable) {
        expect(body.handover).toMatchObject({ toSessionId: successor });
        expect(handovers.supersededBy('gpu', source)).toBe(successor);
      } else {
        expect(body.error).toBe('handover_unconfirmed');
        const retry = () => r.call('POST', m('switch'), JSON.stringify({ chat: source, targetKind: 'codex', handover: true }));
        expect((await retry())[0]).toBe(503);
        handovers.confirmedBy = confirm;
        expect((await retry())[1].error).toBe('already_superseded');
        expect(r.host.requests.filter((q) => q.op === chat.Op.Switch)).toHaveLength(1);
      }
    });
  }

  test('handover serializes concurrent requests, fails & rolls back when Op.Close fails, and persists read-only state across restart without collab', async () => {
    const dir = tempDir('chat-handover-db-');
    const dbFile = join(dir, 'hub.db');

    // 1. Concurrent POST /switch { handover: true } requests on the same chat:
    // only one succeeds with 200 and runs Op.Switch; the second is rejected with 409 busy.
    const srcId = chat.newChatID();
    let releaseSwitch!: () => void;
    const switchGate = new Promise<void>((resolve) => {
      releaseSwitch = resolve;
    });
    const store1 = new SavedHandoverStore(dbFile, () => {});
    let switchStarted!: () => void;
    const onSwitchStarted = new Promise<void>((resolve) => {
      switchStarted = resolve;
    });
    const r1 = await start({
      handovers: store1,
      host: (h) => {
        h.chats.set(srcId, testChat({ id: srcId, kind: 'claude' }));
        h.beforeRequest = async (req) => {
          if (req.op === chat.Op.Switch) {
            switchStarted();
            await switchGate;
          }
        };
      },
    });
    const p1 = r1.call('POST', m('switch'), JSON.stringify({ chat: srcId, targetKind: 'codex', handover: true }));
    await onSwitchStarted;
    // Second request arrives while first is in-flight -> must fail synchronously with 409 busy.
    const [s2, b2] = await r1.call('POST', m('switch'), JSON.stringify({ chat: srcId, targetKind: 'codex', handover: true }));
    expect([s2, b2.error]).toEqual([409, 'busy']);
    releaseSwitch();
    const [s1, b1] = await p1;
    expect(s1).toBe(200);
    const successorId = (b1.chat as chat.Chat).id;
    expect(r1.host.requests.filter((req) => req.op === chat.Op.Switch)).toHaveLength(1);
    expect(b1.handover).toMatchObject({ fromSessionId: srcId, toSessionId: successorId });

    // 2. Restart hub (fresh SavedHandoverStore on same SQLite DB, no collabChats):
    // source chat remains read-only (POST /handoff -> 409 handed_over, second handover -> 409 already_superseded).
    const store2 = new SavedHandoverStore(dbFile, () => {});
    const r2 = await start({
      handovers: store2,
      host: (h) => {
        h.chats.set(srcId, testChat({ id: srcId, kind: 'claude' }));
      },
    });
    const [hoStatus, hoBody] = await r2.call('POST', m(`handoff?chat=${srcId}`));
    expect([hoStatus, hoBody.error]).toEqual([409, 'handed_over']);
    const [dupStatus, dupBody] = await r2.call('POST', m('switch'), JSON.stringify({ chat: srcId, targetKind: 'codex', handover: true }));
    expect([dupStatus, dupBody.error]).toEqual([409, 'already_superseded']);

    // 3. Real Op.Close failure during handover must NOT report 200 or mark source handed over,
    // rolls back the newly created successor chat, and allows clean retry once Op.Close recovers.
    const srcCloseFail = chat.newChatID();
    const r3 = await start({
      host: (h) => {
        h.chats.set(srcCloseFail, testChat({ id: srcCloseFail, kind: 'claude' }));
        h.reqErr.set(chat.Op.Close, { code: chat.Code.Failed, message: 'agent stuck' });
      },
    });
    const [failStatus, failBody] = await r3.call(
      'POST',
      m('switch'),
      JSON.stringify({ chat: srcCloseFail, targetKind: 'codex', handover: true }),
    );
    expect([failStatus, failBody.error]).toEqual([502, 'failed']);
    // Best-effort Op.Delete cleaned up the uncommitted successor chat.
    expect(r3.host.requests.some((req) => req.op === chat.Op.Delete)).toBe(true);
    // Source chat was NOT marked handed over; once Op.Close recovers, handover succeeds cleanly.
    r3.host.reqErr.delete(chat.Op.Close);
    const [okStatus, okBody] = await r3.call(
      'POST',
      m('switch'),
      JSON.stringify({ chat: srcCloseFail, targetKind: 'codex', handover: true }),
    );
    expect(okStatus).toBe(200);
    expect(okBody.handover).toMatchObject({ fromSessionId: srcCloseFail });
  });
});
