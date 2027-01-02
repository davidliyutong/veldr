import { afterEach, expect, test } from 'bun:test';
import { SessionFrom, type DetectEvent } from '../../../../backend/shared/proto/agentproto/index.ts';
import { extended } from '../../../../backend/shared/testdata/extended.ts';
import { waitFor } from '../../../../backend/kernel/testing.ts';
import { checkSession, detectEvent } from '../agents.ts';
import { rig, type Rig } from '../../tests/fixtures/testing.ts';

const S1 = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const S2 = '22222222-2222-4222-8222-222222222222';

const rigs: Rig[] = [];
const start = async (o: Parameters<typeof rig>[0] = {}) => {
  const r = await rig(o);
  rigs.push(r);
  return r;
};
afterEach(async () => {
  for (const r of rigs.splice(0)) await r.stop();
});

/** Terminal t1's record as a new subscriber gets it. */
async function record(r: Rig): Promise<Record<string, unknown>> {
  const c = await r.client();
  c.send({ t: 'sub', m: 'x' });
  const list = (await c.until('snapshot')).terminals as Record<string, unknown>[];
  c.close();
  return list.find((t) => t.address === 't1')!;
}

/** A record's session: its members are there when it is known and absent
 * when it is not. */
function wantSession(m: Record<string, unknown>, session: string, source: string) {
  expect([m.agent_session, m.agent_session_source, 'agent_session' in m, 'agent_session_source' in m]).toEqual([
    session || undefined,
    source || undefined,
    session !== '',
    source !== '',
  ]);
}

/** An agent event's session: its members are always there, null when it
 * is not known. */
function wantEventSession(d: Record<string, unknown>, session: string, source: string) {
  expect('agent_session' in d && 'agent_session_source' in d).toBe(true);
  expect([d.agent_session, d.agent_session_source]).toEqual([session || null, source || null]);
}

const ev = (agent: string, status: string, session = '', source = ''): DetectEvent => ({
  terminal: 't1',
  agent,
  status,
  ...(session ? { session } : {}),
  ...(source ? { session_source: source } : {}),
});

test('OSC activity reaches subscribers during a detection gap and survives a late session update', async () => {
  const r = await start();
  const c = await r.client();
  await c.ready();
  const agents = r.backend().agents;
  const core = r.sim.core!;
  agents.apply(ev('codex', 'idle', S1, SessionFrom.PID));
  await c.agentData();
  agents.suspend(true);
  wantEventSession(await c.agentData(), '', '');

  const report = (state: string) => ({ status: { state, app: 'codex' }, reported: true });
  core.event('status', 't1', report('working'));
  const activity = await c.agentData();
  expect(activity.agent_status).toBe('working');
  const current = await record(r);
  expect(current).toMatchObject({ agent: 'codex', agent_status: 'working', agent_status_ms: activity.agent_status_ms });
  wantSession(current, '', '');
  expect(agents.isUnconfirmed('t1')).toBe(true);

  agents.resume();
  agents.applyDetected(ev('codex', 'idle', S2, SessionFrom.PID));
  const updated = await c.agentData();
  wantEventSession(updated, S2, SessionFrom.PID);
  expect(updated).toMatchObject({ agent_status: 'working', agent_status_ms: current.agent_status_ms });
  agents.applyDetected(ev('codex', 'working', S2, SessionFrom.PID));
  expect(r.ws).toMatchObject([{ agent_status: 'idle' }, { agent_status: 'working' }]);

  core.event('status', 't1', report('blocked'));
  expect((await c.agentData()).agent_status).toBe('blocked');
  core.event('status', 't1', { ...report('done'), turn: 1 });
  expect((await c.agentData()).agent_status).toBe('done');
  agents.seen('t1');
  expect((await c.agentData()).agent_status).toBe('idle');
  agents.applyDetected(ev('codex', 'done', S2, SessionFrom.PID));
  expect((await record(r)).agent_status).toBe('idle');
});

test('a replacement snapshot supplies OSC activity until the program clears its report', async () => {
  const r = await start();
  const c = await r.client();
  await c.ready();
  await c.until('snapshot');
  const agents = r.backend().agents;
  agents.apply(ev('codex', 'idle'));
  await c.agentData();
  agents.suspend(true);
  const terminal = { address: 't1', state: 'live', status: { state: 'working' }, reported: true };
  r.sim.core!.notify(JSON.stringify({ method: 'missed', params: { seq: 3, terminals: [terminal] } }));
  expect((await c.until('snapshot')).terminals).toMatchObject([{ agent: 'codex', agent_status: 'working' }]);
  agents.resume();
  agents.applyDetected(ev('codex', 'done'));
  expect((await record(r)).agent_status).toBe('working');
  r.sim.core!.event('status', 't1', { status: null });
  expect(await c.until('event')).toMatchObject({ type: 'status', data: { status: null } });
  agents.applyDetected(ev('codex', 'blocked'));
  expect((await c.agentData()).agent_status).toBe('blocked');
});

// A terminal's session reaches its record and the terminal protocol's
// agent events; a change of the session alone is no news: no /ws message,
// and the status stays the core's. Sessions that are not session ids with
// a known source are dropped.
test('agent sessions', async () => {
  const r = await start();
  const c = await r.client();
  await c.ready();
  const b = r.backend();
  b.agents.apply(ev('claude', 'working'));
  wantEventSession(await c.agentData(), '', '');
  b.agents.apply(ev('claude', 'working', S1, SessionFrom.PID));
  let d = await c.agentData();
  expect([d.agent, d.agent_status]).toEqual(['claude', 'working']);
  wantEventSession(d, S1, SessionFrom.PID);
  wantSession(await record(r), S1, SessionFrom.PID);
  expect(r.ws.length).toBe(1);

  // A status change carries the session and is news as before.
  b.agents.apply(ev('claude', 'done', S1, SessionFrom.PID));
  d = await c.agentData();
  expect(d.agent_status).toBe('done');
  wantEventSession(d, S1, SessionFrom.PID);
  expect(r.ws.length).toBe(2);
  expect(r.ws[1]).toMatchObject({ agent_status: 'done' });
  expect(JSON.stringify(r.ws[1])).not.toContain('session');
  c.send({ t: 'attach', rid: 1, m: 'x', terminal: 't1', cols: 80, rows: 24 });
  const sid = (await c.until('attached')).s;
  c.send({ t: 'focus', s: sid, focused: true });
  expect((await c.agentData()).agent_status).toBe('idle');
  c.send({ t: 'focus', s: sid, focused: false });
  c.send({ t: 'ping', rid: 2 });
  await c.until('pong');

  // The machine still says done when the session changes (/clear): the
  // turn stays seen.
  b.agents.apply(ev('claude', 'done', S2, SessionFrom.PID));
  d = await c.agentData();
  expect(d.agent_status).toBe('idle');
  wantEventSession(d, S2, SessionFrom.PID);
  expect(r.ws.length).toBe(3);

  // A genuine status change arriving with a new session updates BOTH status
  // and session and still notifies /ws.
  b.agents.apply(ev('claude', 'working', S1, SessionFrom.PID));
  d = await c.agentData();
  expect(d.agent_status).toBe('working');
  wantEventSession(d, S1, SessionFrom.PID);
  expect(r.ws.length).toBe(4);
  expect(r.ws[3]).toMatchObject({ agent_status: 'working' });
  b.agents.apply(ev('claude', 'done', S2, SessionFrom.PID));
  d = await c.agentData();
  expect(d.agent_status).toBe('done');
  wantEventSession(d, S2, SessionFrom.PID);
  expect(r.ws.length).toBe(5);
  expect(r.ws[4]).toMatchObject({ agent_status: 'done' });
  b.seen('t1');
  expect((await c.agentData()).agent_status).toBe('idle');
  expect(r.ws.length).toBe(6);

  // A record the core replaces gets the session again right behind.
  r.sim.core!.event('labels', 't1', {
    labels: { a: 'b' },
    record: { address: 't1', state: 'live', cols: 80, rows: 24, labels: { a: 'b' } },
  });
  wantEventSession(await c.agentData(), S2, SessionFrom.PID);
  wantSession(await record(r), S2, SessionFrom.PID);

  // What is not a session id with a known source is dropped.
  for (const [session, source] of [
    ['../../etc/passwd', SessionFrom.PID],
    [S1.toUpperCase(), SessionFrom.PID],
    [S1, 'bogus'],
    [S1, ''],
  ]) {
    b.agents.apply(ev('claude', 'done', session, source));
    wantEventSession(await c.agentData(), '', '');
    wantSession(await record(r), '', '');
    b.agents.apply(ev('claude', 'done', S2, SessionFrom.PID));
    wantEventSession(await c.agentData(), S2, SessionFrom.PID);
  }
  expect(r.ws.length).toBe(6);

  // The agent leaves: no session either.
  b.agents.apply(ev('claude', 'idle', S1, SessionFrom.Argv));
  await c.agentData();
  b.agents.apply(ev('', ''));
  d = await c.agentData();
  expect([d.agent, d.agent_status]).toEqual([null, null]);
  wantEventSession(d, '', '');
  const rec = await record(r);
  expect('agent' in rec).toBe(false);
  wantSession(rec, '', '');
});

test('checkSession', () => {
  const cases: Array<[DetectEvent, boolean]> = [
    [{ terminal: '', agent: 'claude', status: '', session: S1, session_source: SessionFrom.Argv }, true],
    [{ terminal: '', agent: 'codex', status: '', session: S1, session_source: SessionFrom.Start }, true],
    [{ terminal: '', agent: 'codex', status: '', session: S1, session_source: SessionFrom.FD }, true],
    [{ terminal: '', agent: 'claude', status: '', session: S1, session_source: SessionFrom.Hook }, true],
    [{ terminal: '', agent: 'claude', status: '', session: S1, session_source: SessionFrom.Guess }, true],
    [{ terminal: '', agent: '', status: '', session: S1, session_source: SessionFrom.PID }, false],
    [{ terminal: '', agent: 'claude', status: '', session: S1 + '\n', session_source: SessionFrom.PID }, false],
    [{ terminal: '', agent: 'claude', status: '', session: '', session_source: SessionFrom.PID }, false],
    [{ terminal: '', agent: 'claude', status: '', session: S1, session_source: 'PID' }, false],
  ];
  for (const [input, keep] of cases) {
    const out = checkSession(input);
    expect([input, out.session ?? '', out.session_source ?? '']).toEqual([
      input,
      keep ? input.session! : '',
      keep ? input.session_source! : '',
    ]);
  }
});

// A session that ends leaves the agent events and the record: when another
// agent takes the place of the one that had it, when that one leaves and
// another starts, and when the machine reports the agent without it.
test('a session ends', async () => {
  const r = await start();
  const c = await r.client();
  await c.ready();
  const b = r.backend();
  const known = async () => {
    b.agents.apply(ev('claude', 'idle', S1, SessionFrom.Argv));
    wantEventSession(await c.agentData(), S1, SessionFrom.Argv);
    wantSession(await record(r), S1, SessionFrom.Argv);
  };
  await known();
  b.agents.apply(ev('codex', 'idle'));
  let d = await c.agentData();
  expect(d.agent).toBe('codex');
  wantEventSession(d, '', '');
  wantSession(await record(r), '', '');

  await known();
  b.agents.apply(ev('', ''));
  wantEventSession(await c.agentData(), '', '');
  wantSession(await record(r), '', '');
  b.agents.apply(ev('codex', 'working'));
  wantEventSession(await c.agentData(), '', '');
  wantSession(await record(r), '', '');

  await known();
  b.agents.apply(ev('claude', 'idle'));
  d = await c.agentData();
  expect([d.agent, d.agent_status]).toEqual(['claude', 'idle']);
  wantEventSession(d, '', '');
  wantSession(await record(r), '', '');
});

// An agent known before its detection ended (a lost stream or connection,
// a switch of the sessions, the hub observing the machine again) against
// the new detection's first word: the same agent and status, or its ended
// turn seen or not, is no news anywhere (the record kept it); another
// status or agent is news as ever; an agent whose screen the new detection
// has not read yet (unknown) settles nothing until its status comes.
test('detected again', async () => {
  const r = await start();
  const c = await r.client();
  await c.ready();
  const b = r.backend();
  const statuses = (from: number) => r.ws.slice(from).map((x) => (x as { agent_status: unknown }).agent_status);
  const again = async (before: DetectEvent, after: DetectEvent, status: string, ...news: string[]) => {
    if (b.agents.get('t1')) {
      b.agents.apply(ev('', ''));
      await c.agentData();
    }
    b.agents.apply(before);
    await c.agentData();
    const n = r.ws.length;
    b.agents.suspend(true);
    expect((await record(r)).agent_status).toBe(before.status);
    b.agents.resume();
    b.agents.applyDetected(after);
    if (news.length > 0) expect((await c.agentData()).agent_status).toBe(status);
    expect([before, after, (await record(r)).agent_status, statuses(n)]).toEqual([before, after, status, news]);
    expect(b.agents.isUnconfirmed('t1')).toBe(false);
  };
  await again(ev('claude', 'done'), ev('claude', 'done'), 'done');
  await again(ev('claude', 'blocked'), ev('claude', 'blocked'), 'blocked');
  await again(ev('claude', 'done'), ev('claude', 'idle'), 'done');
  await again(ev('claude', 'working'), ev('claude', 'done'), 'done', 'done');
  await again(ev('claude', 'done'), ev('codex', 'done'), 'done', 'done');
  await again(ev('claude', 'working'), ev('claude', 'working'), 'working');
  await again(ev('claude', 'blocked'), ev('claude', 'working'), 'working', 'working');

  // Its screen not read yet: still blocked, until the status comes.
  b.agents.apply(ev('claude', 'blocked'));
  await c.agentData();
  let n = r.ws.length;
  b.agents.suspend(true);
  b.agents.resume();
  b.agents.applyDetected(ev('claude', 'unknown'));
  expect([b.agents.isUnconfirmed('t1'), (await record(r)).agent_status]).toEqual([true, 'blocked']);
  b.agents.applyDetected(ev('claude', 'blocked'));
  expect([b.agents.isUnconfirmed('t1'), r.ws.length - n]).toEqual([false, 0]);

  // A done the clients saw stays seen.
  b.agents.apply(ev('claude', 'done'));
  await c.agentData();
  b.seen('t1');
  expect((await c.agentData()).agent_status).toBe('idle');
  n = r.ws.length;
  b.agents.suspend(true);
  b.agents.resume();
  b.agents.applyDetected(ev('claude', 'done'));
  expect([(await record(r)).agent_status, r.ws.length - n]).toEqual(['idle', 0]);
  // Taken by the first word: what follows is news.
  b.agents.applyDetected(ev('claude', 'working'));
  await c.agentData();
  b.agents.applyDetected(ev('claude', 'done'));
  expect((await c.agentData()).agent_status).toBe('done');
  expect(statuses(n)).toEqual(['working', 'done']);
});

// The agents a new detection does not report within the grace are gone:
// the clients are told so then, /ws with agent_left. What it said of one
// whose screen it had not read by then (unknown) is what is told.
test('not detected again', async () => {
  const r = await start({ options: { timing: { redetectGraceMs: 30 } } });
  const c = await r.client();
  await c.ready();
  const b = r.backend();
  b.agents.apply(ev('claude', 'blocked'));
  await c.agentData();
  const n = r.ws.length;
  b.agents.suspend(true);
  b.agents.resume();
  const d = await c.agentData();
  expect([d.agent, d.agent_status]).toEqual([null, null]);
  expect(r.ws.slice(n)).toEqual([
    { agent: null, agent_status: null, agent_status_ms: null, display_agent: null, terminal: 't1', title: '', agent_left: true },
  ]);
  expect('agent' in (await record(r))).toBe(false);

  b.agents.apply(ev('claude', 'blocked'));
  await c.agentData();
  b.agents.suspend(true);
  b.agents.resume();
  b.agents.applyDetected(ev('claude', 'unknown'));
  expect((await c.agentData()).agent_status).toBe('unknown');
  expect(r.ws.at(-1)).toMatchObject({ agent: 'claude', agent_status: 'unknown' });
});

/** Waits until the detect stream opened again (streams in all) and its
 * first word settled terminal t1's agent. */
async function redetected(r: Rig, streams: number): Promise<void> {
  await waitFor('the stream opened again', () => r.sim.detects.length >= streams && !r.backend().agents.isUnconfirmed('t1'));
}

// Through the machine's agent: the detect stream asks for sessions while
// the agents feature is on; its events reach the record, a session without
// a /ws message; switching sessions off closes the stream and
// drops its session binding.
test('sessions from the machine', async () => {
  const r = await start({
    sim: (s) =>
      (s.onDetect = (h) => (h.sessions ? [ev('claude', 'idle'), ev('claude', 'idle', S1, SessionFrom.PID)] : [ev('claude', 'idle')])),
  });
  const c = await r.client();
  await c.ready();
  let d = await c.agentData();
  expect([d.agent, d.agent_status]).toEqual(['claude', 'idle']);
  wantEventSession(d, '', '');
  d = await c.agentData();
  wantEventSession(d, S1, SessionFrom.PID);
  expect(d.agent_status).toBe('idle');
  wantSession(await record(r), S1, SessionFrom.PID);
  expect(r.ws.length).toBe(1);
  expect(r.sim.detects.map((x) => x.sessions)).toEqual([true]);

  r.tc.setSetting('plugins.agents.enabled', false);
  // The last status remains, without session authority.
  d = await c.agentData();
  expect([d.agent, d.agent_status]).toEqual(['claude', 'idle']);
  wantEventSession(d, '', '');
  wantSession(await record(r), '', '');
  expect(r.ws.length).toBe(1);
  await waitFor('detection stopped', () => r.sim.detects[0].closed);
  expect(r.sim.detects).toHaveLength(1);
});

// Switching sessions off and on again makes the machine detect the agent
// again, whose turn's end the clients were told of once only: /ws is never
// told the agent left meanwhile, and a client that follows /ws alone keeps
// it as it was.
test('a switch notifies once', async () => {
  const r = await start({ sim: (s) => (s.onDetect = () => [ev('claude', 'done')]) });
  const c = await r.client();
  await c.ready();
  expect(await c.agentData()).toMatchObject({ agent: 'claude', agent_status: 'done' });
  for (const [i, on] of [false, true].entries()) {
    r.tc.setSetting('plugins.agents.enabled', on);
    if (on) await redetected(r, 2);
    else await waitFor('detection stopped', () => r.sim.detects[0].closed);
    expect((await record(r)).agent_status).toBe('done');
    await new Promise((res) => setTimeout(res, 0));
    expect([i, r.ws]).toEqual([i, [expect.objectContaining({ agent: 'claude', agent_status: 'done' })]]);
  }
});

test('changing the plugin interrupts a detect retry delay', async () => {
  const r = await start({
    options: { timing: { detectRetryMs: 60_000 } },
    sim: (s) => (s.onDetect = () => [ev('claude', 'idle')]),
  });
  const c = await r.client();
  await c.ready();
  expect(await c.agentData()).toMatchObject({ agent: 'claude' });
  r.sim.detects[0].send({ terminal: 123 });
  await waitFor('the stream ended', () => r.backend().agents.isUnconfirmed('t1'));
  expect(r.sim.detects).toHaveLength(1);
  r.tc.setSetting('plugins.agents.enabled', false);
  await r.tc.hub.plugins.idle();
  expect(r.sim.detects).toHaveLength(1);
  r.tc.setSetting('plugins.agents.enabled', true);
  await redetected(r, 2);
  expect(r.sim.detects.map((x) => x.sessions)).toEqual([true, true]);
  expect([(await record(r)).agent, r.ws.length]).toEqual(['claude', 1]);
});

// A lost connection leaves the agents it detected as they were, in the
// records of the next one too, until its detection reports them again:
// the same agent and status is no news; one it does not report within the
// grace is gone, and only then are the clients told.
extended('agents outlive a lost connection until the next one', async () => {
  let words = [ev('codex', 'working')];
  const r = await start({ options: { timing: { redetectGraceMs: 300 } }, sim: (s) => (s.onDetect = () => words) });
  const c = await r.client();
  await c.ready();
  expect((await c.agentData()).agent).toBe('codex');
  r.sim.core!.drop();
  let snap: Record<string, unknown>[];
  do snap = (await c.until('snapshot')).terminals as Record<string, unknown>[];
  while (snap.length === 0);
  expect(snap[0]).toMatchObject({ address: 't1', agent: 'codex', agent_status: 'working' });
  await redetected(r, 2);
  await Bun.sleep(400);
  expect(r.ws).toHaveLength(1);

  // The next connection's detection does not find it.
  words = [];
  r.sim.core!.drop();
  for (;;) {
    const m = await c.until('event');
    if (m.type !== 'agent' || m.terminal !== 't1') continue;
    expect((m.data as Record<string, unknown>).agent).toBeNull();
    break;
  }
  expect(r.ws).toHaveLength(2);
  expect(r.ws.at(-1)).toMatchObject({ terminal: 't1', agent: null, agent_left: true });
});

// While the hub cannot observe the machine (its connection lost, the core
// gone), the agents stand agentsStaleMs, then they are gone.
extended('agents the hub cannot observe for long are gone', async () => {
  const r = await start({
    options: { timing: { agentsStaleMs: 300 } },
    sim: (s) => (s.onDetect = () => [ev('codex', 'blocked')]),
  });
  const c = await r.client();
  await c.ready();
  expect((await c.agentData()).agent_status).toBe('blocked');
  const core = r.sim.core!;
  r.sim.core = null;
  core.drop();
  await Bun.sleep(150);
  expect(r.ws).toHaveLength(1);
  await waitFor('the agent is gone', () => r.ws.length === 2);
  expect(r.ws[1]).toMatchObject({ terminal: 't1', agent: null, agent_left: true });
});

test('ambiguous session status propagates to record and clears on resolution', async () => {
  const r = await start();
  const c = await r.client();
  await c.ready();
  const b = r.backend();
  b.agents.apply({ terminal: 't1', agent: 'codex', status: 'idle', session_status: 'ambiguous' });
  let d = await c.agentData();
  expect(d.agent_session).toBeNull();
  expect(d.agent_session_status).toBe('ambiguous');
  expect((await record(r)).agent_session_status).toBe('ambiguous');

  // OpenCode ses_* session resolves and clears ambiguous status.
  b.agents.apply({ terminal: 't1', agent: 'opencode', status: 'idle', session: 'ses_live1234', session_source: SessionFrom.Start });
  d = await c.agentData();
  expect(d.agent_session).toBe('ses_live1234');
  expect(d.agent_session_status).toBeNull();
  const rec = await record(r);
  expect(rec.agent_session).toBe('ses_live1234');
  expect('agent_session_status' in rec).toBe(false);
});

// The user's choice reaches the record as its source (user), and a
// declined choice as the session's status; an unknown status is dropped.
test('a chosen session and a declined choice', async () => {
  const r = await start();
  const c = await r.client();
  await c.ready();
  const b = r.backend();
  const id = '01a2378b-9432-75c2-88a8-d2fa1d9a90e0';
  b.agents.apply({ terminal: 't1', agent: 'codex', status: 'idle', session: id, session_source: SessionFrom.User });
  let d = await c.agentData();
  expect([d.agent_session, d.agent_session_source, d.agent_session_status]).toEqual([id, 'user', null]);
  b.agents.apply({ terminal: 't1', agent: 'codex', status: 'idle', session_status: 'declined' });
  d = await c.agentData();
  expect([d.agent_session, d.agent_session_status]).toEqual([null, 'declined']);
  expect((await record(r)).agent_session_status).toBe('declined');
  expect(detectEvent({ terminal: 't1', agent: 'agy', status: 'idle', session_status: 'declined' })?.session_status).toBe('declined');
  expect(detectEvent({ terminal: 't1', agent: 'agy', status: 'idle', session_status: 'whatever' })?.session_status).toBeUndefined();
  expect(checkSession({ terminal: 't1', agent: 'agy', status: 'idle', session: id, session_source: 'recent' })).toMatchObject({
    session: id,
    session_source: 'recent',
  });
});
