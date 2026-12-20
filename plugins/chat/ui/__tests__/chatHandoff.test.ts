// A chat continued in a terminal (plugins/chat/handoff.ts): offered while
// the chat's state (plugins/chat/state.ts) names an agent that resumes a
// session by its id and a session, no turn runs and the page may make
// changes; the machine's word on the chat (GET chats, the page's states
// while no chat host serves) decides its kind, session and directory; POST
// handoff first, and no terminal unless the host let the session go; then
// a new tab of the chat pane's workspace runs the machine's shell in the
// chat's directory, its leaf remembering the session and asking for the
// agent, whose resume command its pane types once attached, as a restore
// does (agentTerminal.ts, restore.ts); the shell stays when the agent
// exits, and its pane offers to continue in a chat; a terminal that
// already runs the session, or is about to (its leaf names the session and
// no agent was detected in it yet), is shown instead, and a handoff stays
// under way until the machine detects the agent in its terminal or
// HANDOFF_SETTLE_MS pass.

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { useStore } from '../../../../renderer/src/state/store';
import { useTerms } from '@host/terminals';
import { useSettings } from '@host/settings';
import { FakeHub, readyMachine, settle } from '@test/hub';
import { setLocale } from '../../../../renderer/src/i18n';
import * as L from '@host/layout';
import { resumeArgv } from '@workspace/client-core/agents';
import { resumeInTerminal, sessionTerminal } from '../agentTerminal';
import { canContinueInTerminal, continueInTerminal, HANDOFF_SETTLE_MS } from '../handoff';
import { chatPlugin } from '..';
import { PluginHost } from '../../../../renderer/src/plugin-host/platform';
import { actions } from '@host/workspace';
import { chatTarget } from '../../../agents/ui/ContinueInChat';
import { replaceTerminal, resumeSession } from '@host/restore';
import { applyStates, useChats } from '../state';
import type { ChatState } from '@workspace/conversation/wire';

const S = '55555555-5555-4555-8555-555555555555';
const CHAT = 'c00000000000000c3';
const DIR = '/home/u/proj';
const VIEW: L.PluginView = { id: 'v1', plugin: 'chat', kind: 'chat', chat: CHAT, agent: 'claude' };

/** The chat's state as the page has it, with changes. */
const stateOf = (o: Partial<ChatState> = {}): ChatState => ({
  id: CHAT,
  kind: 'claude',
  title: 'A chat',
  cwd: DIR,
  state: 'idle',
  status: 'idle',
  updated: '2026-11-22T10:00:00Z',
  seq: 9,
  sessionId: S,
  ...o,
});

/** The hub's chat routes of machine m, scripted. */
class FakeChats {
  requests: string[] = [];
  chats: unknown[] = [{ id: CHAT, kind: 'claude', cwd: DIR, sessionId: S, state: 'idle', status: 'idle' }];
  handoff: () => Response = () => new Response('{}', { status: 200 });
  /** No chat host serves: GET chats answers not_running. */
  notRunning = false;

  install() {
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const u = new URL(url, 'http://page');
      const method = init?.method ?? 'GET';
      this.requests.push(`${method} ${u.pathname}${u.search}`);
      if (u.pathname === '/api/m/m/p/chat/chats')
        return this.notRunning
          ? new Response('{"error":"not_running","message":"no chat host"}', { status: 409 })
          : new Response(JSON.stringify({ chats: this.chats }), { status: 200 });
      // The agents plugin confirms the session for the terminal's directory.
      if (u.pathname === '/api/m/m/p/agents/resolve') return new Response('{"ok":true}', { status: 200 });
      if (u.pathname === '/api/m/m/p/chat/handoff' && method === 'POST') return this.handoff();
      return new Response('{"error":"unknown"}', { status: 404 });
    });
  }
}

let chats: FakeChats;

beforeAll(() => setLocale('en'));

beforeEach(() => {
  chats = new FakeChats();
  chats.install();
  useSettings.setState({ values: {} });
  useChats.setState({ states: {}, full: {}, deleted: {} });
  useStore.setState({ toasts: [] });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Machine m: workspace w1 with terminal a and those of placed in tabs
 * of their own, and workspace w2 (selected) with the chat's pane;
 * terminals as given besides a. */
async function setup(terminals: Array<Record<string, unknown> & { address: string }> = [], placed: string[] = []) {
  const hub = new FakeHub();
  const tabs = ['a', ...placed].map((t) => ({ root: { terminal: t }, focused: t }));
  hub.machine('m', [FakeHub.term('a'), ...terminals], {
    version: 2,
    selected: 1,
    workspaces: [
      { id: 'w1', name: '', cwd: '', selected: 0, tabs },
      { id: 'w2', name: 'chats', cwd: '', selected: 0, tabs: [{ root: { view: VIEW }, focused: 'view:v1' }] },
    ],
  });
  await hub.mount(readyMachine('m', { label: 'box', kind: 'local' }));
  useStore.getState().setConnected(true);
  await settle();
  return { hub, model: hub.model };
}

const runs = (hub: FakeHub) => hub.calls.filter((c) => c.method === 'terminal.run').map((c) => c.params);
const toasts = () => useStore.getState().toasts.map((t) => t.msg);
const leafOf = (model: FakeHub['model'], address: string) => L.findLeaf(model.layout('m')!, address);

it('does not start a terminal if a newer chat list reports a handover', async () => {
  const { hub } = await setup();
  applyStates('m', [stateOf()], true);
  chats.chats = [stateOf({ handedOverTo: 'c1111111111111111' })];
  await continueInTerminal('m', VIEW);
  expect(chats.requests).toEqual(['GET /api/m/m/p/chat/chats']);
  expect(runs(hub)).toEqual([]);
});

it('retires a transfer on a temporary disconnection and releases its claim', async () => {
  const { hub } = await setup();
  const pending = continueInTerminal('m', VIEW);
  useStore.setState({ connected: false });
  useStore.setState({ connected: true });
  await pending;
  expect(chats.requests).toEqual(['GET /api/m/m/p/chat/chats']);
  expect(runs(hub)).toEqual([]);
  chats.handoff = () => new Response('{"error":"busy"}', { status: 409 });
  await continueInTerminal('m', VIEW);
  expect(chats.requests.at(-1)).toBe(`POST /api/m/m/p/chat/handoff?chat=${CHAT}`);
});

describe('an agent as a terminal’s program', () => {
  it('resumes a session by the kind’s own command, only with a session id', () => {
    expect(resumeArgv('claude', S)).toEqual(['claude', '--resume', S]);
    expect(resumeArgv('codex', S)).toEqual(['codex', 'resume', S]);
    expect(resumeArgv('kimi', S)).toEqual(['kimi', '--session', S]);
    expect(resumeArgv('grok', S)).toEqual(['grok', '--resume', S]);
    expect(resumeArgv('gemini', S)).toBeUndefined();
    expect(resumeArgv('claude', '--dangerously-skip-permissions')).toBeUndefined();
    expect(resumeArgv('claude', 'ABCDEF01-5555-4555-8555-555555555555')).toBeUndefined();
    expect(resumeArgv(undefined, S)).toBeUndefined();
  });

  it('starts the shell in a new tab of the workspace, its leaf asking for the agent in the session, which its pane types', async () => {
    const { hub, model } = await setup();
    const address = await resumeInTerminal('m', 'claude', S, { workspace: 'w1', cwd: DIR });
    await settle();
    expect(address).toBe('t1');
    expect(runs(hub)).toEqual([expect.objectContaining({ cwd: DIR, keep: true })]);
    expect(runs(hub)[0].argv).toBeUndefined();
    const ws = model.layout('m')!.workspaces.find((w) => w.id === 'w1')!;
    expect(ws.tabs.map((t) => L.tabPanes(t))).toEqual([['a'], ['t1']]);
    expect(L.selectedWorkspace(model.layout('m')!)!.id).toBe('w1');
    // No agent before the machine sees it: a leaf with an agent but not
    // its program's pid would read as one whose program is gone.
    expect(leafOf(model, 't1')).toEqual({ terminal: 't1', session: S, resumeFor: '100/1', resume: 'claude' });
    // Its pane attaches: the machine confirms the session, and the page
    // types the kind's command into the shell, once.
    const pane = { attached: true, type: vi.fn() };
    model.resumeAgent('m', 't1', pane);
    for (let i = 0; i < 4; i++) await settle();
    expect(pane.type.mock.calls).toEqual([[`claude --resume ${S}\r`]]);
    expect(leafOf(model, 't1')).toEqual({ terminal: 't1', session: S });
    model.resumeAgent('m', 't1', pane);
    for (let i = 0; i < 2; i++) await settle();
    expect(pane.type).toHaveBeenCalledTimes(1);
    // The machine detects the agent: the leaf remembers it with its pid
    // and keeps the session.
    hub.event('m', 'agent', 't1', { agent: 'claude' });
    await settle();
    await settle();
    expect(leafOf(model, 't1')).toEqual({ terminal: 't1', session: S, agent: 'claude', pid: 100 });
    // The agent exits; the shell stays, and its pane can continue the
    // session in a chat.
    hub.event('m', 'agent', 't1', { agent: null });
    await settle();
    await settle();
    const record = useTerms.getState().machines.m?.terminals.t1;
    expect(chatTarget(leafOf(model, 't1') as L.TerminalLeaf, record)).toEqual({ kind: 'claude', session: S });
    // A new shell requires an explicit choice.
    const restored = replaceTerminal(model.layout('m')!, 't1', 't9');
    expect(resumeSession(restored, 't9')).toBeUndefined();
  });

  it('takes only a session id and a kind that resumes by it', async () => {
    const { hub } = await setup();
    expect(await resumeInTerminal('m', 'codex', 'nope')).toBeUndefined();
    expect(await resumeInTerminal('m', 'gemini', S)).toBeUndefined();
    expect(runs(hub)).toHaveLength(0);
  });

  it('finds the live terminal whose agent runs a session', async () => {
    await setup([
      FakeHub.term('b', { agent: 'claude', agent_session: S, agent_session_source: 'pid' }),
      FakeHub.term('c', { agent_session: 'other' }),
      FakeHub.term('d', { agent: 'codex', agent_session: 'other', state: 'finished' }),
    ]);
    expect(sessionTerminal('m', 'claude', S)).toBe('b');
    expect(sessionTerminal('m', 'codex', S)).toBeUndefined();
    expect(sessionTerminal('m', 'claude', 'other')).toBeUndefined();
    expect(sessionTerminal('m', 'claude', '')).toBeUndefined();
  });

  it('does not treat a remembered session as a current binding after launch', async () => {
    const { hub } = await setup();
    const address = await resumeInTerminal('m', 'claude', S, { cwd: DIR });
    await settle();
    // Asked to resume, the agent not seen yet.
    expect(sessionTerminal('m', 'claude', S)).toBe(address);
    expect(sessionTerminal('m', 'claude', 'other')).toBeUndefined();
    // The machine sees the agent, without its session yet.
    hub.event('m', 'agent', address!, { agent: 'claude' });
    await settle();
    await settle();
    expect(sessionTerminal('m', 'claude', S)).toBeUndefined();
    // It quits: the leaf keeps the session to continue it in a chat, but
    // nothing runs it there.
    hub.event('m', 'agent', address!, { agent: null });
    await settle();
    await settle();
    expect(sessionTerminal('m', 'claude', S)).toBeUndefined();
  });
});

describe('a chat continued in a terminal', () => {
  it('is offered while the chat’s state names an agent that resumes by id and a session, no turn runs, on a page that may make changes', async () => {
    await setup();
    expect(canContinueInTerminal('m', VIEW)).toBe(false);
    applyStates('m', [stateOf()], true);
    expect(canContinueInTerminal('m', VIEW)).toBe(true);
    const offered = (o: Partial<ChatState>) => {
      applyStates('m', [stateOf(o)], true);
      return canContinueInTerminal('m', VIEW);
    };
    for (const o of [{ status: 'done' }, { state: 'sleeping' }, { state: 'closed' }, { state: 'failed' }, { kind: 'codex' }]) {
      expect(offered(o), JSON.stringify(o)).toBe(true);
    }
    for (const o of [
      { state: 'working', status: 'working' },
      { state: 'waiting', status: 'blocked' },
      { state: 'starting', sessionId: '' },
      { state: 'starting' },
      { sessionId: '' },
      { sessionId: 'not-a-uuid' },
      { kind: 'gemini' },
    ]) {
      expect(offered(o), JSON.stringify(o)).toBe(false);
    }
    applyStates('m', [stateOf()], true);
    expect(canContinueInTerminal('m', { ...VIEW, chat: 'c1' })).toBe(false);
  });

  it('hands the chat over, then resumes its session in a new tab of the pane’s workspace', async () => {
    const { hub, model } = await setup();
    await continueInTerminal('m', VIEW);
    await settle();
    expect(chats.requests).toEqual(['GET /api/m/m/p/chat/chats', `POST /api/m/m/p/chat/handoff?chat=${CHAT}`]);
    expect(runs(hub)).toEqual([expect.objectContaining({ cwd: DIR, keep: true })]);
    expect(runs(hub)[0].argv).toBeUndefined();
    const ws = model.layout('m')!.workspaces.find((w) => w.id === 'w2')!;
    expect(ws.tabs.map((t) => L.tabPanes(t))).toEqual([['view:v1'], ['t1']]);
    expect(leafOf(model, 't1')).toEqual({ terminal: 't1', session: S, resumeFor: '100/1', resume: 'claude' });
    expect(L.focusedPane(model.layout('m')!)).toBe('t1');
    expect(toasts()).toEqual([]);
  });

  it('goes by the machine’s kind and session, never the leaf’s', async () => {
    const { hub, model } = await setup();
    chats.chats = [{ id: CHAT, kind: 'codex', cwd: DIR, sessionId: S, state: 'sleeping' }];
    await continueInTerminal('m', VIEW);
    await settle();
    expect(runs(hub)).toHaveLength(1);
    expect(leafOf(model, 't1')).toEqual({ terminal: 't1', session: S, resumeFor: '100/1', resume: 'codex' });
  });

  it('goes by the page’s states of the chat while no chat host serves', async () => {
    const { hub, model } = await setup();
    chats.notRunning = true;
    chats.handoff = () => new Response('{"error":"sleeping","message":""}', { status: 409 });
    await continueInTerminal('m', VIEW);
    await settle();
    expect(toasts()).toEqual(['The chat is no longer on the machine.']);
    applyStates('m', [stateOf({ kind: 'codex', state: 'sleeping' })], true);
    await continueInTerminal('m', VIEW);
    await settle();
    expect(runs(hub)).toEqual([expect.objectContaining({ cwd: DIR })]);
    expect(leafOf(model, 't1')).toEqual({ terminal: 't1', session: S, resumeFor: '100/1', resume: 'codex' });
  });

  it('starts no terminal unless the host let the session go', async () => {
    const { hub } = await setup();
    chats.handoff = () => new Response('{"error":"busy","message":"a turn runs"}', { status: 409 });
    await continueInTerminal('m', VIEW);
    await settle();
    expect(runs(hub)).toEqual([]);
    expect(toasts()).toEqual(['The chat could not continue in a terminal: the agent is working; wait for its turn to end, or stop it']);
    // A chat without an agent process, or handed off before, has let it
    // go (each time the terminal before is gone).
    for (const code of ['sleeping', 'handed_off']) {
      chats.handoff = () => new Response(JSON.stringify({ error: code, message: '' }), { status: 409 });
      await continueInTerminal('m', VIEW);
      await settle();
      const started = runs(hub).length;
      hub.event('m', 'removed', `t${started}`);
      await settle();
      await settle();
    }
    expect(runs(hub)).toHaveLength(2);
  });

  it('starts no second terminal while the agent of the first is not detected, then shows that one', async () => {
    const { hub, model } = await setup();
    await Promise.all([continueInTerminal('m', VIEW), continueInTerminal('m', VIEW)]);
    await settle();
    expect(runs(hub)).toHaveLength(1);
    expect(chats.requests).toEqual(['GET /api/m/m/p/chat/chats', `POST /api/m/m/p/chat/handoff?chat=${CHAT}`]);
    // Under way until the machine detects the agent in t1: asking again
    // does nothing.
    await continueInTerminal('m', VIEW);
    await settle();
    expect(chats.requests).toHaveLength(2);
    // Detected: the next ask goes to the machine and shows t1.
    hub.event('m', 'agent', 't1', { agent: 'claude', agent_session: S, agent_session_source: 'pid' });
    await settle();
    await settle();
    actions.focusPane('m', 'view:v1');
    await settle();
    expect(L.focusedPane(model.layout('m')!)).toBe('view:v1');
    chats.handoff = () => new Response('{"error":"handed_off","message":""}', { status: 409 });
    await continueInTerminal('m', VIEW);
    await settle();
    expect(chats.requests).toHaveLength(4);
    expect(runs(hub)).toHaveLength(1);
    expect(L.focusedPane(model.layout('m')!)).toBe('t1');
    expect(toasts()).toEqual([]);
  });

  it('stays under way at most HANDOFF_SETTLE_MS without an agent detected, and then shows the terminal that is to run it', async () => {
    const timers = vi.spyOn(globalThis, 'setTimeout');
    try {
      const { hub, model } = await setup();
      await continueInTerminal('m', VIEW);
      await settle();
      expect(runs(hub)).toHaveLength(1);
      await continueInTerminal('m', VIEW);
      expect(chats.requests).toHaveLength(2);
      const settleTimer = timers.mock.calls.find((c) => c[1] === HANDOFF_SETTLE_MS);
      expect(HANDOFF_SETTLE_MS).toBe(15_000);
      (settleTimer![0] as () => void)();
      actions.focusPane('m', 'view:v1');
      await settle();
      chats.handoff = () => new Response('{"error":"handed_off","message":""}', { status: 409 });
      await continueInTerminal('m', VIEW);
      await settle();
      expect(chats.requests).toHaveLength(4);
      expect(runs(hub)).toHaveLength(1);
      expect(L.focusedPane(model.layout('m')!)).toBe('t1');
    } finally {
      timers.mockRestore();
    }
  });

  it('says why when the chat is gone, has no session yet, or the list cannot be read', async () => {
    const { hub } = await setup();
    chats.chats = [];
    await continueInTerminal('m', VIEW);
    chats.chats = [{ id: CHAT, kind: 'claude', cwd: DIR, sessionId: '', state: 'starting' }];
    await continueInTerminal('m', VIEW);
    chats.chats = [{ id: CHAT, kind: 'gemini', cwd: DIR, sessionId: S, state: 'idle' }];
    await continueInTerminal('m', VIEW);
    vi.stubGlobal('fetch', async () => new Response('{"error":"offline","message":"down"}', { status: 409 }));
    await continueInTerminal('m', VIEW);
    expect(toasts()).toEqual([
      'The chat is no longer on the machine.',
      'This chat has no session a terminal can continue yet.',
      'This chat has no session a terminal can continue yet.',
      'The chat could not continue in a terminal: the machine is not connected',
    ]);
    expect(chats.requests.filter((r) => r.startsWith('POST'))).toEqual([]);
    expect(runs(hub)).toEqual([]);
  });

  // The host let the session go, but the terminal protocol started no
  // terminal: the toast says so, why, and the command that resumes it.
  it('says the terminal could not be opened, why, and the command that resumes the session', async () => {
    const { hub } = await setup();
    const handle = hub.handle.bind(hub);
    hub.handle = (msg: Record<string, unknown>) =>
      msg.t === 'call' && msg.method === 'terminal.run'
        ? hub.push({ t: 'res', rid: msg.rid, error: { kind: 'unavailable' } })
        : handle(msg);
    await continueInTerminal('m', VIEW);
    await settle();
    expect(chats.requests.at(-1)).toBe(`POST /api/m/m/p/chat/handoff?chat=${CHAT}`);
    expect(toasts()).toEqual([
      `The chat let its session go, but no terminal could be opened: the connection to the machine’s terminals is down. Run “claude --resume ${S}” in a terminal of this machine to continue it.`,
    ]);
  });

  it('starts no terminal when the host says one the page does not know runs the session', async () => {
    const { hub } = await setup();
    chats.handoff = () => new Response('{"error":"in_terminal","message":"held"}', { status: 409 });
    await continueInTerminal('m', VIEW);
    await settle();
    expect(runs(hub)).toEqual([]);
    expect(toasts()).toEqual(['The chat could not continue in a terminal: the session runs in a terminal']);
  });

  it('shows the terminal that already runs the session instead of starting another', async () => {
    const { hub, model } = await setup(
      [FakeHub.term('b', { agent: 'claude', agent_session: S, agent_session_source: 'pid', pid: 300 })],
      ['b'],
    );
    await continueInTerminal('m', VIEW);
    await settle();
    expect(chats.requests.at(-1)).toBe(`POST /api/m/m/p/chat/handoff?chat=${CHAT}`);
    expect(runs(hub)).toEqual([]);
    expect(L.focusedPane(model.layout('m')!)).toBe('b');
  });

  it('finishes settleHandoff early and releases the claim when the write context invalidates', async () => {
    await setup();
    const timers = vi.spyOn(globalThis, 'setTimeout');
    try {
      await continueInTerminal('m', VIEW);
      await settle();
      expect(chats.requests).toHaveLength(2);
      expect(timers.mock.calls.some((c) => c[1] === HANDOFF_SETTLE_MS)).toBe(true);

      // Disconnect and reconnect invalidates the original write context -> claim releases immediately without waiting 15s.
      useStore.setState({ connected: false });
      useStore.setState({ connected: true });

      chats.handoff = () => new Response('{"error":"handed_off","message":""}', { status: 409 });
      await continueInTerminal('m', VIEW);
      await settle();
      expect(chats.requests).toHaveLength(4);
    } finally {
      timers.mockRestore();
    }
  });

  it('finishes settleHandoff early and releases the claim when the chat plugin deactivates', async () => {
    await setup();
    const host = new PluginHost();
    host.register({
      id: 'chat',
      activate: (ctx) => chatPlugin.activate?.(ctx),
    });
    await host.activate('chat');
    const timers = vi.spyOn(globalThis, 'setTimeout');
    try {
      await continueInTerminal('m', VIEW);
      await settle();
      expect(chats.requests).toHaveLength(2);
      expect(timers.mock.calls.some((c) => c[1] === HANDOFF_SETTLE_MS)).toBe(true);

      await host.deactivate('chat');
      chats.handoff = () => new Response('{"error":"handed_off","message":""}', { status: 409 });
      await continueInTerminal('m', VIEW);
      await settle();
      expect(chats.requests).toHaveLength(4);
    } finally {
      timers.mockRestore();
    }
  });
});
