import { afterEach, describe, expect, it, vi } from 'vitest';
import * as L from '../../core/layout';
import {
  confirmSession,
  rememberAgents,
  rememberedSession,
  replaceTerminal,
  RESOLVE_TIMEOUT_MS,
  resumeSession,
  takeResume,
} from '../../core/restore';
import { FakeHub, settle } from '../fakeTerms';

const S1 = '0b6f5c1e-8d3a-4c2b-9e1f-2a3b4c5d6e7f';
const S2 = '1b6f5c1e-8d3a-4c2b-9e1f-2a3b4c5d6e7f';
const S3 = '2b6f5c1e-8d3a-4c2b-9e1f-2a3b4c5d6e7f';

/** Values of a leaf's session that must never reach a shell. */
const HOSTILE = [
  'x; rm -rf ~',
  `${S1}; rm -rf ~`,
  '$(reboot)',
  '`reboot`',
  `${S1}\n`,
  `${S1}\nrm -rf ~`,
  S1.toUpperCase(),
  `${S1}0`,
  ` ${S1}`,
  `'${S1}'`,
  `${S1} --dangerously-skip-permissions`,
  '',
];

const layoutOf = (...leaves: L.TerminalLeaf[]): L.Layout => ({
  version: 2,
  workspaces: [
    {
      id: 'wwwwwwww',
      name: '',
      cwd: '',
      tabs: leaves.map((leaf) => ({ id: leaf.terminal, root: leaf, focused: leaf.terminal })),
      selected: 0,
    },
  ],
  selected: 0,
});
const leaves = (l: L.Layout) => l.workspaces.flatMap((w) => w.tabs.flatMap((t) => L.leavesOf(t.root)));
const leaf = (l: L.Layout | undefined, address: string) => (l ? (L.findLeaf(l, address) as L.TerminalLeaf | undefined) : undefined);
const never = () => false;
/** A terminal's pane, attached, that records what is typed into it. */
const into = (typed: string[]) => ({ attached: true, type: (text: string) => void typed.push(text) });
const claude = (extra: Record<string, unknown> = {}) => FakeHub.term('t1', { pid: 7, agent: 'claude', ...extra });

/** An answer of the resolve route. */
const answer = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status }));

/** Waits until pending promises, messages and the page's writes ran. */
async function flush() {
  for (let i = 0; i < 8; i++) await settle();
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('the session a leaf remembers', () => {
  it('is the one the machine found from the agent’s process, and follows the record', () => {
    let r = claude({ agent_session: S1, agent_session_source: 'pid' });
    const get = () => r;
    const l = rememberAgents(layoutOf({ terminal: 't1' }), get, never);
    expect(leaves(l)).toEqual([{ terminal: 't1', agent: 'claude', pid: 7, session: S1 }]);
    expect(rememberAgents(l, get, never)).toBe(l);
    // /clear: the agent runs another session.
    r = claude({ agent_session: S2, agent_session_source: 'pid' });
    const cleared = rememberAgents(l, get, never);
    expect(leaves(cleared)).toEqual([{ terminal: 't1', agent: 'claude', pid: 7, session: S2 }]);
    // A guess, a source this page does not know, or none: the leaf keeps its own.
    for (const source of ['guess', '', 'other', undefined]) {
      r = claude({ agent_session: S3, agent_session_source: source });
      expect(rememberAgents(cleared, get, never), String(source)).toBe(cleared);
    }
    // No session known: the leaf keeps its own.
    r = claude();
    expect(rememberAgents(cleared, get, never)).toBe(cleared);
  });

  it('is never a guess, nor a value that is no session id', () => {
    for (const source of ['pid', 'fd', 'user'])
      expect(rememberedSession(claude({ agent_session: S1, agent_session_source: source })), source).toBe(S1);
    for (const source of ['argv', 'hook', 'start', 'recent', 'text', 'guess', '', 'Guess', 'pid ', undefined, 7])
      expect(rememberedSession(claude({ agent_session: S1, agent_session_source: source })), String(source)).toBeUndefined();
    for (const bad of [...HOSTILE, 7, null]) {
      const r = claude({ agent_session: bad, agent_session_source: 'pid' });
      expect(rememberedSession(r), String(bad)).toBeUndefined();
      expect(leaves(rememberAgents(layoutOf({ terminal: 't1' }), () => r, never)), String(bad)).toEqual([
        { terminal: 't1', agent: 'claude', pid: 7 },
      ]);
    }
    const guessed = rememberAgents(layoutOf({ terminal: 't1' }), () => claude({ agent_session: S1, agent_session_source: 'guess' }), never);
    expect(leaves(guessed)).toEqual([{ terminal: 't1', agent: 'claude', pid: 7 }]);
  });

  it('named by the leaf before any record has one is kept until a record names another', () => {
    const l = layoutOf({ terminal: 't1', session: S1 });
    expect(
      rememberAgents(
        l,
        () => FakeHub.term('t1', { pid: 7 }),
        () => true,
      ),
    ).toBe(l);
    const seen = rememberAgents(l, () => claude(), never);
    expect(leaves(seen)).toEqual([{ terminal: 't1', session: S1, agent: 'claude', pid: 7 }]);
    expect(rememberAgents(seen, () => claude({ agent_session: S2, agent_session_source: 'guess' }), never)).toBe(seen);
    const named = rememberAgents(seen, () => claude({ agent_session: S2, agent_session_source: 'pid' }), never);
    expect(leaf(named, 't1')?.session).toBe(S2);
  });

  it('is forgotten with the agent', () => {
    const l = layoutOf({ terminal: 't1', font: 12, agent: 'claude', pid: 7, session: S1 });
    const without = () => FakeHub.term('t1', { pid: 7 });
    expect(rememberAgents(l, without, never)).toBe(l);
    expect(leaves(rememberAgents(l, without, (a) => a === 't1'))).toEqual([{ terminal: 't1', font: 12 }]);
  });

  it('is another agent’s no longer when another agent runs in the terminal', () => {
    const l = layoutOf({ terminal: 't1', agent: 'claude', pid: 7, session: S1 });
    const codex = (extra: Record<string, unknown> = {}) => FakeHub.term('t1', { pid: 7, agent: 'codex', ...extra });
    expect(leaves(rememberAgents(l, () => codex(), never))).toEqual([{ terminal: 't1', agent: 'codex', pid: 7 }]);
    expect(leaves(rememberAgents(l, () => codex({ agent_session: S2, agent_session_source: 'fd' }), never))).toEqual([
      { terminal: 't1', agent: 'codex', pid: 7, session: S2 },
    ]);
  });

  it('drops the hint if a different agent is started in the replacement shell', () => {
    const previous = layoutOf({ terminal: 't1', recover: 'codex', session: S1 });
    expect(leaves(rememberAgents(previous, () => claude(), never))).toEqual([{ terminal: 't1', agent: 'claude', pid: 7 }]);
  });

  it('stays when the agent’s program was lost, for its resume', () => {
    const l = layoutOf({ terminal: 't1', agent: 'claude', pid: 7, session: S1 });
    const lost = rememberAgents(l, () => FakeHub.term('t1', { pid: 70 }), never);
    expect(leaves(lost)).toEqual([{ terminal: 't1', session: S1, recover: 'claude' }]);
    // Asked for while the new shell runs: unchanged until it is taken.
    expect(
      rememberAgents(
        lost,
        () => FakeHub.term('t1', { pid: 70 }),
        () => true,
      ),
    ).toBe(lost);
  });
});

describe('a terminal started in place of one that ended with its core', () => {
  it('says which one it replaced, and keeps the leaf’s other fields and its session', () => {
    const l = layoutOf({ terminal: 't1', font: 12, session: S1, before: 't0', agent: 'claude', pid: 7 });
    expect(leaves(replaceTerminal(l, 't1', 't5'))).toEqual([{ terminal: 't5', font: 12, session: S1, before: 't1', recover: 'claude' }]);
    // An address of a form no leaf may name as `before`: the stale one goes.
    const odd = layoutOf({ terminal: 't1.x', before: 't0' });
    expect(leaves(replaceTerminal(odd, 't1.x', 't5'))).toEqual([{ terminal: 't5' }]);
  });
});

describe('the session a leaf asks to resume', () => {
  it('is one of an agent that resumes by id, and a session id', () => {
    expect(resumeSession(layoutOf({ terminal: 't1', resume: 'claude', session: S1 }), 't1')).toEqual({ agent: 'claude', session: S1 });
    expect(resumeSession(layoutOf({ terminal: 't1', resume: 'codex', session: S2 }), 't1')).toEqual({ agent: 'codex', session: S2 });
    expect(resumeSession(layoutOf({ terminal: 't1', resume: 'claude' }), 't1')).toBeUndefined();
    expect(resumeSession(layoutOf({ terminal: 't1', session: S1, agent: 'claude' }), 't1')).toBeUndefined();
    expect(resumeSession(layoutOf({ terminal: 't1', resume: 'gemini', session: S1 }), 't1')).toBeUndefined();
    expect(resumeSession(layoutOf({ terminal: 't1', resume: 'rm -rf ~', session: S1 }), 't1')).toBeUndefined();
    expect(resumeSession(layoutOf({ terminal: 't1', resume: 'claude', session: S1 }), 't2')).toBeUndefined();
    for (const bad of [...HOSTILE, 7, null])
      expect(resumeSession(layoutOf({ terminal: 't1', resume: 'claude', session: bad as string }), 't1'), String(bad)).toBeUndefined();
  });

  it('is resumed only by its confirmed id', () => {
    const l = layoutOf({ terminal: 't1', resume: 'claude', session: S1 });
    expect(takeResume(l, 't1', { agent: 'claude', session: S1 })).toEqual({
      layout: layoutOf({ terminal: 't1', session: S1 }),
      command: `claude --resume ${S1}`,
    });
    expect(takeResume(layoutOf({ terminal: 't1', resume: 'codex', session: S1 }), 't1', { agent: 'codex', session: S1 })!.command).toBe(
      `codex resume ${S1}`,
    );
    // Not confirmed, confirmed for another session or agent: no command.
    expect(takeResume(l, 't1')?.command).toBeUndefined();
    expect(takeResume(l, 't1', { agent: 'claude', session: S2 })?.command).toBeUndefined();
    expect(takeResume(l, 't1', { agent: 'codex', session: S1 })?.command).toBeUndefined();
    // A hostile session is never put into the command, confirmed or not.
    for (const bad of HOSTILE) {
      const hostile = layoutOf({ terminal: 't1', resume: 'claude', session: bad });
      expect(takeResume(hostile, 't1', { agent: 'claude', session: bad })?.command, bad).toBeUndefined();
      expect(takeResume(hostile, 't1')?.command, bad).toBeUndefined();
    }
  });
});

describe('the machine’s confirmation of a session', () => {
  it('asks the agents plugin about the kind, the session and the directory', async () => {
    const fetch = vi.fn(() => answer({ ok: true }));
    vi.stubGlobal('fetch', fetch);
    expect(await confirmSession('m 1', 'claude', S1, '/srv/a b&c')).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    const u = new URL(url, 'http://host');
    expect(u.pathname).toBe('/api/m/m%201/p/agents/resolve');
    expect([...u.searchParams]).toEqual([
      ['kind', 'claude'],
      ['session', S1],
      ['cwd', '/srv/a b&c'],
    ]);
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('is no confirmation for any other answer', async () => {
    for (const [name, reply] of [
      ['other directory', () => answer({ ok: false, code: 'other_cwd' })],
      ['no such session', () => answer({ ok: false, code: 'not_found' })],
      ['compressed', () => answer({ ok: false, code: 'compressed' })],
      ['plugin off', () => answer({ error: 'plugin_disabled' }, 404)],
      ['offline', () => answer({ error: 'offline' }, 409)],
      ['ok in an error', () => answer({ ok: true }, 500)],
      ['ok not a boolean', () => answer({ ok: 'true' })],
      ['not JSON', () => Promise.resolve(new Response('<html>', { status: 200 }))],
      ['a list', () => answer([true])],
      ['failed', () => Promise.reject(new TypeError('network'))],
    ] as const) {
      vi.stubGlobal('fetch', vi.fn(reply));
      expect(await confirmSession('m', 'claude', S1, '/srv/app'), name).toBe(false);
    }
  });

  it('makes no request for what the route would refuse', async () => {
    const fetch = vi.fn(() => answer({ ok: true }));
    vi.stubGlobal('fetch', fetch);
    for (const bad of [...HOSTILE, 7 as unknown as string]) expect(await confirmSession('m', 'claude', bad, '/srv/app'), bad).toBe(false);
    for (const agent of ['gemini', 'nobody', '__proto__', 'claude '])
      expect(await confirmSession('m', agent, S1, '/srv/app'), agent).toBe(false);
    for (const cwd of [undefined, '', 'srv/app', '~/app', './app', '/srv/\0app', `/${'x'.repeat(4096)}`])
      expect(await confirmSession('m', 'claude', S1, cwd), String(cwd)).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
    expect(await confirmSession('m', 'claude', S1, `/${'x'.repeat(4095)}`)).toBe(true);
  });

  it('is none after the time to answer, and a later answer is ignored', async () => {
    vi.useFakeTimers();
    let reply!: (r: Response) => void;
    let signal: AbortSignal | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init: RequestInit) => {
        signal = init.signal ?? undefined;
        return new Promise<Response>((resolve) => (reply = resolve));
      }),
    );
    let result: boolean | undefined;
    void confirmSession('m', 'claude', S1, '/srv/app').then((ok) => (result = ok));
    await vi.advanceTimersByTimeAsync(RESOLVE_TIMEOUT_MS - 1);
    expect(result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(result).toBe(false);
    expect(signal?.aborted).toBe(true);
    reply(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(result).toBe(false);
  });

  it('retries transient 429 and 503 answers within RESOLVE_TIMEOUT_MS', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const fetch = vi.fn(() => {
      calls++;
      if (calls === 1) return answer({ error: 'busy' }, 429);
      if (calls === 2) return answer({ error: 'unavailable' }, 503);
      return answer({ ok: true }, 200);
    });
    vi.stubGlobal('fetch', fetch);
    const p = confirmSession('m', 'claude', S1, '/srv/app');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await p).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});

describe('a page resuming an agent', () => {
  /** A machine with explicit session requests in /srv/app. */
  const machine = (sessions: Array<string | undefined>, agent = 'claude') => {
    const hub = new FakeHub();
    const records = sessions.map((_, i) => FakeHub.term(`t${i + 1}`, { pid: 70 + i, cwd: '/srv/app' }));
    const tabs = sessions.map((session, i) => ({
      terminal: `t${i + 1}`,
      resume: agent,
      resumeFor: `${70 + i}/1`,
      ...(session === undefined ? {} : { session }),
    }));
    const fm = hub.machine('m', records, layoutOf(...tabs));
    return { hub, fm };
  };
  const resolveCalls = (fetch: ReturnType<typeof vi.fn>) =>
    fetch.mock.calls.map((c) => Object.fromEntries(new URL(c[0] as string, 'http://host').searchParams));

  it('brings two agents of one kind in one directory back in their own sessions', async () => {
    const { hub } = machine([S1, S2]);
    const fetch = vi.fn(() => answer({ ok: true }));
    vi.stubGlobal('fetch', fetch);
    const model = hub.install();
    model.subscribe('m');
    await flush();
    expect(leaves(model.layout('m')!)).toEqual([
      { terminal: 't1', session: S1, resume: 'claude', resumeFor: '70/1' },
      { terminal: 't2', session: S2, resume: 'claude', resumeFor: '71/1' },
    ]);
    const t1: string[] = [];
    const t2: string[] = [];
    model.resumeAgent('m', 't1', into(t1));
    model.resumeAgent('m', 't2', into(t2));
    await flush();
    expect(t1).toEqual([`claude --resume ${S1}\r`]);
    expect(t2).toEqual([`claude --resume ${S2}\r`]);
    expect(resolveCalls(fetch)).toEqual([
      { kind: 'claude', session: S1, cwd: '/srv/app' },
      { kind: 'claude', session: S2, cwd: '/srv/app' },
    ]);
    expect(leaves(hub.layout('m')!)).toEqual([
      { terminal: 't1', session: S1 },
      { terminal: 't2', session: S2 },
    ]);
    // Taken once: nothing is asked or typed again.
    model.resumeAgent('m', 't1', into(t1));
    await flush();
    expect(t1).toHaveLength(1);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('resumes a Codex session by its id', async () => {
    const { hub } = machine([S1], 'codex');
    vi.stubGlobal(
      'fetch',
      vi.fn(() => answer({ ok: true })),
    );
    const model = hub.install();
    model.subscribe('m');
    await flush();
    const typed: string[] = [];
    model.resumeAgent('m', 't1', into(typed));
    await flush();
    expect(typed).toEqual([`codex resume ${S1}\r`]);
  });

  it('does not submit anything when the machine does not confirm the session', async () => {
    for (const [name, reply] of [
      ['other directory', () => answer({ ok: false, code: 'other_cwd' })],
      ['no such session', () => answer({ ok: false, code: 'not_found' })],
      ['plugin off', () => answer({ error: 'plugin_disabled' }, 404)],
      ['failed', () => Promise.reject(new TypeError('network'))],
    ] as const) {
      const { hub } = machine([S1]);
      const fetch = vi.fn(reply);
      vi.stubGlobal('fetch', fetch);
      const model = hub.install();
      model.subscribe('m');
      await flush();
      const typed: string[] = [];
      model.resumeAgent('m', 't1', into(typed));
      await flush();
      expect(fetch, name).toHaveBeenCalledTimes(1);
      expect(typed, name).toEqual([]);
      expect(leaves(hub.layout('m')!), name).toEqual([{ terminal: 't1', session: S1, recover: 'claude' }]);
    }
  });

  it('skips validation and input for a leaf without a session or with a hostile one', async () => {
    for (const session of [undefined, ...HOSTILE]) {
      const { hub } = machine([session]);
      const fetch = vi.fn(() => answer({ ok: true }));
      vi.stubGlobal('fetch', fetch);
      const model = hub.install();
      model.subscribe('m');
      await flush();
      const typed: string[] = [];
      model.resumeAgent('m', 't1', into(typed));
      await flush();
      expect(fetch, String(session)).not.toHaveBeenCalled();
      expect(typed, String(session)).toEqual([]);
    }
  });

  it('keeps the recovery hint when the machine does not answer in time, and ignores a later answer', async () => {
    const { hub } = machine([S1]);
    let reply!: (r: Response) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise<Response>((resolve) => (reply = resolve))),
    );
    const model = hub.install();
    model.subscribe('m');
    await flush();
    vi.useFakeTimers();
    const typed: string[] = [];
    model.resumeAgent('m', 't1', into(typed));
    await vi.advanceTimersByTimeAsync(RESOLVE_TIMEOUT_MS - 1);
    expect(typed).toEqual([]);
    // Still asked for while the answer is on its way.
    expect(leaf(hub.layout('m'), 't1')?.resume).toBe('claude');
    await vi.advanceTimersByTimeAsync(1);
    vi.useRealTimers();
    await flush();
    expect(typed).toEqual([]);
    reply(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    await flush();
    expect(typed).toEqual([]);
    expect(leaves(hub.layout('m')!)).toEqual([{ terminal: 't1', session: S1, recover: 'claude' }]);
  });

  it('asks once while an answer is on its way, and types into the newest pane', async () => {
    const { hub } = machine([S1]);
    let reply!: (r: Response) => void;
    const fetch = vi.fn(() => new Promise<Response>((resolve) => (reply = resolve)));
    vi.stubGlobal('fetch', fetch);
    const model = hub.install();
    model.subscribe('m');
    await flush();
    const first: string[] = [];
    const second: string[] = [];
    model.resumeAgent('m', 't1', into(first));
    model.resumeAgent('m', 't1', into(second));
    await flush();
    expect(fetch).toHaveBeenCalledTimes(1);
    reply(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    await flush();
    expect(first).toEqual([]);
    expect(second).toEqual([`claude --resume ${S1}\r`]);
  });

  it('types nothing when its write of the layout lost', async () => {
    const { hub, fm } = machine([S1]);
    vi.stubGlobal(
      'fetch',
      vi.fn(() => answer({ ok: true })),
    );
    const model = hub.install();
    model.subscribe('m');
    await flush();
    const handle = hub.handle.bind(hub);
    let first = true;
    hub.handle = (msg) => {
      if (first && msg.t === 'call' && msg.method === 'doc.set') {
        first = false;
        // Another page took the request (and typed) just before.
        fm.layout = layoutOf({ terminal: 't1', session: S1 });
        fm.version++;
      }
      handle(msg);
    };
    const typed: string[] = [];
    model.resumeAgent('m', 't1', into(typed));
    await flush();
    expect(hub.calls.filter((c) => c.method === 'doc.set').length).toBeGreaterThan(0);
    expect(typed).toEqual([]);
    expect(leaves(model.layout('m')!)).toEqual([{ terminal: 't1', session: S1 }]);
  });

  it('types nothing when another page took the request while the answer was on its way', async () => {
    const { hub, fm } = machine([S1]);
    let reply!: (r: Response) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise<Response>((resolve) => (reply = resolve))),
    );
    const model = hub.install();
    model.subscribe('m');
    await flush();
    const typed: string[] = [];
    model.resumeAgent('m', 't1', into(typed));
    await flush();
    fm.layout = layoutOf({ terminal: 't1', session: S1 });
    fm.version++;
    hub.event('m', 'doc', '', { name: 'layout', version: fm.version });
    await flush();
    const writes = hub.calls.filter((c) => c.method === 'doc.set').length;
    reply(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    await flush();
    expect(typed).toEqual([]);
    expect(hub.calls.filter((c) => c.method === 'doc.set').length).toBe(writes);
  });

  it('resumes by the id only while the leaf names the session confirmed', async () => {
    const { hub, fm } = machine([S1]);
    let reply!: (r: Response) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise<Response>((resolve) => (reply = resolve))),
    );
    const model = hub.install();
    model.subscribe('m');
    await flush();
    const typed: string[] = [];
    model.resumeAgent('m', 't1', into(typed));
    await flush();
    // Another client wrote another session meanwhile.
    fm.layout = layoutOf({ terminal: 't1', session: S2, resume: 'claude', resumeFor: '70/1' });
    fm.version++;
    hub.event('m', 'doc', '', { name: 'layout', version: fm.version });
    await flush();
    reply(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    await flush();
    expect(typed).toEqual([]);
  });

  /** A machine whose t1 asks for its agent back, a question for its
   * session on its way, and a pane of it: answer() replies. */
  async function asking() {
    const { hub, fm } = machine([S1]);
    const replies: Array<(r: Response) => void> = [];
    const fetch = vi.fn(() => new Promise<Response>((resolve) => replies.push(resolve)));
    vi.stubGlobal('fetch', fetch);
    const model = hub.install();
    model.subscribe('m');
    await flush();
    const typed: string[] = [];
    const pane = into(typed);
    model.resumeAgent('m', 't1', pane);
    await flush();
    const confirm = async () => {
      replies.shift()!(new Response(JSON.stringify({ ok: true }), { status: 200 }));
      await flush();
    };
    return { hub, fm, model, fetch, typed, pane, confirm };
  }

  it.each(['restart', 'reconnect'])('isolates a late confirmation after %s even if all program fields match', async (change) => {
    const { hub, fm, model, typed, fetch, confirm } = await asking();
    if (change === 'restart') hub.event('m', 'restarted', 't1', fm.terminals[0]);
    else {
      hub.push({ t: 'backend', m: 'm', state: 'error', code: 'machine_offline' });
      hub.handle({ t: 'sub', m: 'm' });
    }
    await settle();
    const latest: string[] = [];
    model.resumeAgent('m', 't1', into(latest));
    if (change === 'restart') {
      expect(fetch).toHaveBeenCalledTimes(1);
      await confirm();
      expect(typed).toEqual([]);
      expect(latest).toEqual([]);
      expect(leaf(hub.layout('m'), 't1')?.recover).toBe('claude');
      return;
    }
    expect(fetch).toHaveBeenCalledTimes(2);
    await confirm();
    expect(typed).toEqual([]);
    expect(latest).toEqual([]);
    expect(leaf(hub.layout('m'), 't1')?.resume).toBe('claude');
    await confirm();
    expect(latest).toEqual([`claude --resume ${S1}\r`]);
  });

  it.each(['confirmation', 'write'])('holds the %s reply across a refresh of the same core', async (phase) => {
    const { hub, fm, typed, confirm } = await asking();
    const handle = hub.handle.bind(hub);
    const refresh = () => hub.push({ t: 'snapshot', m: 'm', terminals: fm.terminals });
    let read: Record<string, unknown> | undefined;
    hub.handle = (msg) => {
      if (msg.method === 'doc.get') {
        read = msg;
        return;
      }
      if (phase === 'write' && msg.method === 'doc.set') refresh();
      handle(msg);
    };
    if (phase === 'confirmation') refresh();
    await confirm();
    expect(typed).toEqual([]);
    handle(read!);
    await settle();
    expect(typed).toEqual([`claude --resume ${S1}\r`]);
  });

  it('leaves the request for the next attach when the pane is not attached, or gone, once the answer came', async () => {
    const { hub, model, fetch, typed, pane, confirm } = await asking();
    // Attaching again (for a prelude), or unmounted: input reaches nothing.
    pane.attached = false;
    await confirm();
    expect(typed).toEqual([]);
    expect(leaf(hub.layout('m'), 't1')?.resume).toBe('claude');
    // Its next attach asks again and types.
    pane.attached = true;
    model.resumeAgent('m', 't1', pane);
    await flush();
    expect(fetch).toHaveBeenCalledTimes(2);
    await confirm();
    expect(typed).toEqual([`claude --resume ${S1}\r`]);
    expect(leaf(hub.layout('m'), 't1')?.resume).toBeUndefined();
  });

  it('requires another choice when the terminal got another program while the answer was on its way', async () => {
    const { hub, typed, confirm } = await asking();
    hub.event('m', 'restarted', 't1', FakeHub.term('t1', { pid: 71, cwd: '/srv/app' }));
    await flush();
    await confirm();
    expect(typed).toEqual([]);
    expect(leaf(hub.layout('m'), 't1')?.recover).toBe('claude');
  });

  it('leaves the request when the user started a program in the shell meanwhile, and types once the shell waits again', async () => {
    const { hub, model, typed, pane, confirm } = await asking();
    hub.event('m', 'foreground', 't1', { pid: 900, name: 'vim', cwd: '/srv/app' });
    await flush();
    await confirm();
    expect(typed).toEqual([]);
    expect(leaf(hub.layout('m'), 't1')?.resume).toBe('claude');
    // The shell at its prompt again: its own program in the foreground.
    hub.event('m', 'foreground', 't1', { pid: 70, name: 'zsh', cwd: '/srv/app' });
    await flush();
    model.resumeAgent('m', 't1', pane);
    await flush();
    await confirm();
    expect(typed).toEqual([`claude --resume ${S1}\r`]);
  });

  it.each(['foreground', 'restart', 'detached', 'reattached'])(
    'checks the program and latest pane at write confirmation (%s)',
    async (change) => {
      const { hub, fm, model, typed, pane, confirm } = await asking();
      const handle = hub.handle.bind(hub);
      const latest: string[] = [];
      hub.handle = (msg) => {
        if (msg.t === 'call' && msg.method === 'doc.set') {
          if (change === 'foreground') hub.event('m', 'foreground', 't1', { pid: 900, name: 'vim', cwd: '/srv/app' });
          else if (change === 'restart') hub.event('m', 'restarted', 't1', fm.terminals[0]);
          else {
            pane.attached = false;
            if (change === 'reattached') model.resumeAgent('m', 't1', into(latest));
          }
        }
        handle(msg);
      };
      await confirm();
      expect(typed).toEqual([]);
      expect(latest).toEqual(change === 'reattached' ? [`claude --resume ${S1}\r`] : []);
      expect(leaf(hub.layout('m'), 't1')?.resume).toBeUndefined();
    },
  );

  it('remembers the session the record names, follows /clear, and never writes a guess', async () => {
    const hub = new FakeHub();
    hub.machine(
      'm',
      [FakeHub.term('t1', { pid: 70, agent: 'claude', agent_session: S1, agent_session_source: 'guess' })],
      layoutOf({ terminal: 't1' }),
    );
    const model = hub.install();
    model.subscribe('m');
    await flush();
    expect(leaves(hub.layout('m')!)).toEqual([{ terminal: 't1', agent: 'claude', pid: 70 }]);
    hub.event('m', 'agent', 't1', { agent_session: S1, agent_session_source: 'pid' });
    await flush();
    expect(leaves(hub.layout('m')!)).toEqual([{ terminal: 't1', agent: 'claude', pid: 70, session: S1 }]);
    // /clear starts another session.
    hub.event('m', 'agent', 't1', { agent_session: S2, agent_session_source: 'pid' });
    await flush();
    expect(leaf(hub.layout('m'), 't1')?.session).toBe(S2);
    hub.event('m', 'agent', 't1', { agent_session: S3, agent_session_source: 'guess' });
    await flush();
    expect(leaf(hub.layout('m'), 't1')?.session).toBe(S2);
  });
});
