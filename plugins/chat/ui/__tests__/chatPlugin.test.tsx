// @vitest-environment jsdom
//
// The chat plugin's parts outside its pane: the chats' states (the hub's
// messages numbered by rev, the snapshot, chats that are no more), the
// panes' agent statuses (viewStatus: status, paneOf, seen), the new-tab
// items (the agents a machine can start; a new chat in the focused
// terminal's directory, in the setting's permission mode) and the command
// chat.new, the pane's menu (rename, close, delete), and the
// status an agent's row among the AI providers gets (no connected machine
// has it).

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { supplyProviders, agent } from '@test/providers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../renderer/src/lib/conn', () => ({ conn: { setTheme: () => {}, retry: vi.fn() } }));

import { chatPlugin } from '..';
import revisions from '../../../../spec/vectors/chat-revisions.json';
import {
  LAST_MODEL,
  fullAccessAllowed,
  modelUnavailable,
  permissionMode,
  readState,
  readStates,
  rememberModel,
  startModelOptions,
} from '../api';
import { chatMenu, chatPaneClosed, cleanDir, kindsMenu, openSideChat, useChatUi } from '../ops';
import { STATES_PATH, type ChatState } from '@workspace/conversation/wire';
import { dropSources, withSource } from '../source';
import { agentReach, ChatAgentReach } from '../AgentReach';
import { ChatsPanel } from '../ChatsPanel';
import { ChatUsageItem } from '../UsageItem';
import {
  applyMessage,
  chatGone,
  hasPendingChatStates,
  liveKey,
  loadSnapshot,
  loadAgents,
  setLive,
  resetChats,
  SNAPSHOT_GAP_MS,
  SNAPSHOT_RETRY_BASE_MS,
  useChats,
} from '../state';
import { resetSeen, SEEN_RETRY_MAX_MS, SEEN_RETRY_MS, SEEN_TRIES } from '../status';
import { definePlugins } from '../../../../renderer/src/plugin-host/registry';
import { serviceRegistry, WorkspaceEnvService } from '../../../../renderer/src/plugin-host/platform';
import { useSettings } from '@host/settings';
import { storage } from '@workspace/client-core/brand';
import { loadPref, useStore } from '../../../../renderer/src/state/store';
import { terms } from '../../../../renderer/src/state/terms';
import { useDialog, type DialogRequest } from '@workspace/ui/dialogState';
import { isItem, useMenu, closeMenu, type MenuItem } from '@workspace/ui/contextMenu';
import { setLocale, t } from '../../../../renderer/src/i18n';
import type { MachineState } from '@host/machine';
import * as L from '@host/layout';
import { FakeHub, settle } from '@test/hub';
import { FakeChatHub } from './chatFake';
import { stubPlugin, withPlugins } from '@test/plugins';
import { hoverText } from '@test/hover';

const A = 'c00000000000000a1';
const B = 'c00000000000000b2';
const C = 'c00000000000000c3';

const st = (id: string, extra: Partial<ChatState> = {}): ChatState => ({
  id,
  kind: 'claude',
  title: '',
  cwd: '/w',
  state: 'idle',
  status: 'idle',
  updated: '2026-11-22T10:00:00Z',
  seq: 1,
  sessionId: '',
  ...extra,
});
const msg = (states: ChatState[], rev: number, full = false) => ({ t: 'states', states, full, rev });
const view = (chat: string, extra: Record<string, unknown> = {}): L.PluginView => ({
  id: `v${chat.slice(-2)}`,
  plugin: 'chat',
  kind: 'chat',
  chat,
  agent: 'claude',
  ...extra,
});
const status = (m: string, v: L.PluginView) => chatPlugin.viewStatus!.status(m, v);

type Call = { url: string; method: string; body?: unknown };
let calls: Call[];
let answers: Record<string, () => Response | Promise<Response>>;
let hub: FakeHub;
let chats: FakeChatHub;

function routeOf(url: string, method: string) {
  const u = new URL(url, 'http://x');
  return `${method} ${u.pathname}`;
}

withPlugins([chatPlugin]);

beforeEach(async () => {
  showOnly([]);
  setLocale('en');
  calls = [];
  answers = { [`GET ${STATES_PATH}`]: () => Response.json({ machines: {} }) };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      calls.push({ url: String(url), method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      const a = answers[routeOf(String(url), method)];
      return a ? a() : new Response('{}', { status: 200 });
    }),
  );
  useSettings.setState({ values: {} });
  resetChats();
  resetSeen();
  chats = new FakeChatHub();
  chats.auto = true;
  chats.install();
  hub = new FakeHub();
  hub.machine('m', [FakeHub.term('p1', { cwd: '/src/proj' })], {
    version: 2,
    workspaces: [
      { id: 'w1w1w1w1', name: 'one', cwd: '/src', tabs: [{ root: { terminal: 'p1' }, focused: 'p1' }], selected: 0 },
      { id: 'w2w2w2w2', name: 'two', cwd: '/other', tabs: [{ root: { view: view(B) }, focused: `view:${view(B).id}` }], selected: 0 },
    ],
    selected: 0,
  });
  hub.install();
  const s = useStore.getState();
  s.setConnected(true);
  s.setMachines([{ id: 'm', label: 'box', kind: 'ssh', status: 'ready', info: { home: '/home/u' } } as unknown as MachineState]);
  s.selectMachine('m');
  hub.model.subscribe('m');
  await settle();
});

afterEach(() => {
  closeMenu(false);
  useDialog.setState({ current: undefined });
  dropSources();
  chats.conn.close();
  resetChats();
  vi.unstubAllGlobals();
});

/** The registry's Claude Code entry, showing only these models ([] all). */
function showOnly(visibleModels: string[]) {
  supplyProviders(
    ['claude', 'codex', 'agy', 'kimi', 'grok', 'pi'].map((kind) =>
      agent(kind, {
        visibleModels: kind === 'claude' ? visibleModels : [],
        caps: [],
      }),
    ),
  );
}

describe('the chats’ states', () => {
  it('observes the shared chat revision stream per machine', () => {
    for (const step of revisions) {
      const state = step.deleted ? st(A, { state: 'deleted' }) : st(A, { title: step.title });
      applyMessage(step.machine, msg([state], step.rev, step.full));
      expect(useChats.getState().states[step.machine]?.[A]?.title ?? null).toBe(step.visible);
    }
  });

  it('takes the hub’s messages in the order of their revs', () => {
    applyMessage('m', msg([st(A), st(B)], 4, true));
    expect(Object.keys(useChats.getState().states.m)).toEqual([A, B]);
    applyMessage('m', msg([st(A, { status: 'working', state: 'working' })], 5));
    applyMessage('m', msg([st(A, { status: 'idle' })], 5)); // again: passed over
    applyMessage('m', msg([st(A, { status: 'done' })], 3)); // older: passed over
    expect(useChats.getState().states.m[A].status).toBe('working');
    applyMessage('m', msg([st(B, { state: 'deleted' })], 6));
    const s = useChats.getState();
    expect(Object.keys(s.states.m)).toEqual([A]);
    expect(chatGone(s, 'm', B)).toBe(true);
    expect(chatGone(s, 'm', A)).toBe(false);
    // A full list: a chat not in it is gone.
    applyMessage('m', msg([st(C)], 7, true));
    expect(chatGone(useChats.getState(), 'm', A)).toBe(true);
    // What is no message is passed over.
    for (const bad of [null, 'x', {}, { t: 'other' }]) applyMessage('m', bad);
    expect(hasPendingChatStates('m')).toBe(false);
    // A damaged push cannot retire C or consume its revision.
    const damaged = msg([st(A), st('../x')], 8, true);
    applyMessage('unknown', damaged);
    expect(hasPendingChatStates('unknown')).toBe(false);
    applyMessage('m', damaged);
    expect(Object.keys(useChats.getState().states.m)).toEqual([C]);
    expect(hasPendingChatStates('m')).toBe(true);
    applyMessage('m', msg([st(B)], 8, true));
    expect(Object.keys(useChats.getState().states.m)).toEqual([B]);
    expect(hasPendingChatStates('m')).toBe(false);
  });

  it('publishes each revision and its host capabilities together even when a subscriber delivers the next update', () => {
    const seen: string[] = [];
    const stop = useChats.subscribe((s) => {
      const title = s.states.m?.[A]?.title;
      if (!title) return;
      seen.push(`${title}/${s.hosts?.m?.version}`);
      if (seen.length === 1) applyMessage('m', { ...msg([st(A, { title: 'next' })], 2), hostVersion: 'two', hostModes: ['auto'] });
    });
    try {
      applyMessage('m', { ...msg([st(A, { title: 'initial' })], 1, true), hostVersion: 'one' });
      expect(seen).toEqual(['initial/one', 'next/two']);
      expect(useChats.getState().hosts?.m).toMatchObject({ version: 'two', modes: ['auto'] });
    } finally {
      stop();
    }
  });

  it('reads the snapshot first, and the messages that came meanwhile after it', async () => {
    let release!: (reply: Response) => void;
    answers[`GET ${STATES_PATH}`] = () => new Promise<Response>((resolve) => (release = resolve));
    const done = loadSnapshot();
    // Before the snapshot: a change waits for it.
    applyMessage('m', msg([st(A, { status: 'blocked', state: 'waiting' })], 11));
    applyMessage('m', msg([st(C)], 9));
    expect(useChats.getState().states.m).toBeUndefined();
    release(Response.json({ machines: { m: msg([st(A), st(B)], 10, true) } }));
    await done;
    const s = useChats.getState().states.m;
    expect(Object.keys(s).sort()).toEqual([A, B]);
    expect(s[A].status).toBe('blocked');
  });

  it('reads the snapshot while the plugin is on, and when the page connects again', async () => {
    const reads = () => calls.filter((c) => routeOf(c.url, c.method) === `GET ${STATES_PATH}`).length;
    useSettings.setState({ values: { 'plugins.chat.enabled': { value: false, source: 'global' } } });
    chatPlugin.viewStatus!.subscribe(() => {});
    await settle();
    expect(reads()).toBe(0);
    useSettings.setState({ values: { 'plugins.chat.enabled': { value: true, source: 'global' } } });
    await settle();
    expect(reads()).toBe(1);
    useStore.getState().setConnected(false);
    useStore.getState().setConnected(true);
    await settle();
    expect(reads()).toBe(2);
  });

  it('forgets, after the page connects again, the machines the new snapshot does not have', async () => {
    answers[`GET ${STATES_PATH}`] = () =>
      new Response(JSON.stringify({ machines: { m: msg([st(A)], 3, true), n: msg([st(B)], 4, true) } }), { status: 200 });
    chatPlugin.viewStatus!.subscribe(() => {});
    await settle();
    expect(Object.keys(useChats.getState().states).sort()).toEqual(['m', 'n']);
    // A hub that started again has read only machine m so far.
    answers[`GET ${STATES_PATH}`] = () => new Response(JSON.stringify({ machines: { m: msg([st(A)], 1, true) } }), { status: 200 });
    useStore.getState().setConnected(false);
    useStore.getState().setConnected(true);
    await settle();
    await settle();
    const s = useChats.getState();
    expect(Object.keys(s.states)).toEqual(['m']);
    expect(s.full.n).toBeUndefined();
    expect(chatGone(s, 'n', B)).toBe(false);
    expect(s.deleted.n?.[B]).toBeUndefined();
  });

  it('ignores an old connection snapshot even when it has the higher revision', async () => {
    let resolve!: (res: Response) => void;
    const first = new Promise<Response>((r) => {
      resolve = r;
    });
    const fetch = globalThis.fetch as unknown as ReturnType<typeof vi.fn<(url: string, init?: RequestInit) => Promise<Response>>>;
    fetch.mockImplementationOnce(() => first);
    const pending = loadSnapshot();
    applyMessage('m', msg([st(A)], 10, true));
    useStore.getState().setConnected(false);
    useStore.getState().setConnected(true);
    applyMessage('m', msg([st(B)], 1, true));
    resolve(new Response(JSON.stringify({ machines: { m: msg([st(C)], 99, true) } })));
    await pending;
    expect(Object.keys(useChats.getState().states.m)).toEqual([B]);
  });

  it('publishes a baseline with its contiguous queued deletion atomically', async () => {
    const seen: string[] = [];
    const stop = useChats.subscribe((s) => {
      if (s.states.m?.[A]) seen.push(A);
    });
    try {
      answers[`GET ${STATES_PATH}`] = () => new Response(JSON.stringify({ machines: { m: msg([st(A)], 10, true) } }));
      const pending = loadSnapshot();
      applyMessage('m', msg([st(A, { state: 'deleted' })], 11));
      await pending;
      expect(seen).toEqual([]);
      expect(chatGone(useChats.getState(), 'm', A)).toBe(true);
      applyMessage('m', msg([st(A, { status: 'blocked' })], 13));
      expect(useChats.getState().states.m?.[A]).toBeUndefined();
      applyMessage('m', msg([st(B)], 12));
      expect(useChats.getState().states.m?.[A]?.status).toBe('blocked');
    } finally {
      stop();
    }
  });

  it('reads again after an unnumbered push overlaps a legacy snapshot', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const legacy = (id: string) => ({ t: 'states', full: true, states: [st(id)] });
      const reply = (id: string) => new Response(JSON.stringify({ machines: { m: legacy(id) } }));
      answers[`GET ${STATES_PATH}`] = () => reply(A);
      const pending = loadSnapshot();
      applyMessage('m', legacy(B));
      await pending;
      expect(useChats.getState().states.m).toBeUndefined();
      answers[`GET ${STATES_PATH}`] = () => reply(C);
      await vi.advanceTimersByTimeAsync(SNAPSHOT_GAP_MS);
      expect(Object.keys(useChats.getState().states.m)).toEqual([C]);
      // A quiet legacy read has no numbered watermark to protect.
      answers[`GET ${STATES_PATH}`] = () => Response.json({ machines: {} });
      applyMessage('m', legacy(B));
      await vi.advanceTimersByTimeAsync(SNAPSHOT_GAP_MS);
      expect(useChats.getState().states.m).toBeUndefined();
      expect(hasPendingChatStates('m')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not publish a snapshot separated from a queued deletion by a gap', async () => {
    answers[`GET ${STATES_PATH}`] = () => new Response(JSON.stringify({ machines: { m: msg([st(A)], 10, true) } }));
    const pending = loadSnapshot();
    applyMessage('m', msg([st(A, { state: 'deleted' })], 13));
    await pending;
    expect(useChats.getState().states.m).toBeUndefined();
    answers[`GET ${STATES_PATH}`] = () => Response.json({ machines: {} });
    await loadSnapshot();
    expect(hasPendingChatStates('m')).toBe(true);
    answers[`GET ${STATES_PATH}`] = () => new Response(JSON.stringify({ machines: { m: msg([st(A), st(B)], 12, true) } }));
    await loadSnapshot();
    expect(Object.keys(useChats.getState().states.m)).toEqual([B]);
  });

  it('reads the snapshot again after a gap', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      applyMessage('m', msg([st(A)], 1, true));
      await vi.advanceTimersByTimeAsync(SNAPSHOT_GAP_MS);
      calls = [];
      const reads = () => calls.filter((c) => routeOf(c.url, c.method) === `GET ${STATES_PATH}`).length;
      applyMessage('m', msg([st(B)], 5));
      expect(useChats.getState().states.m[B]).toBeUndefined();
      expect(reads()).toBe(1);
      // Another gap while it is read: once more, a while after.
      applyMessage('m', msg([st(C)], 9));
      applyMessage('m', msg([st(C)], 12));
      await vi.advanceTimersByTimeAsync(SNAPSHOT_GAP_MS / 2);
      expect(reads()).toBe(1);
      await vi.advanceTimersByTimeAsync(SNAPSHOT_GAP_MS);
      expect(reads()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the chat panes’ statuses', () => {
  it('are their chats’ statuses', () => {
    applyMessage('m', msg([st(A, { status: 'blocked' }), st(B, { status: 'nonsense' })], 1, true));
    expect(status('m', view(A))).toBe('blocked');
    expect(status('m', view(B))).toBeUndefined();
    expect(status('m', view(C))).toBeUndefined();
    expect(status('m', view('bad'))).toBeUndefined();
    expect(status('other', view(A))).toBeUndefined();
  });

  it('tell when the states change, not when an attached chat does', () => {
    const fn = vi.fn();
    const off = chatPlugin.viewStatus!.subscribe(fn);
    applyMessage('m', msg([st(A)], 1, true));
    expect(fn).toHaveBeenCalledTimes(1);
    useChats.setState((s) => ({ live: { ...s.live, x: { link: 'attached' } } }));
    expect(fn).toHaveBeenCalledTimes(1);
    off();
    applyMessage('m', msg([st(B)], 2));
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('point a chat’s notification to the pane that shows it', () => {
    const paneOf = chatPlugin.viewStatus!.paneOf!;
    expect(paneOf('m', { terminal: '', chat: B })).toBe(L.viewKey(view(B).id));
    expect(paneOf('m', { terminal: '', chat: A })).toBeUndefined();
    expect(paneOf('m', { terminal: '', chat: 7 })).toBeUndefined();
    expect(paneOf('nobody', { terminal: '', chat: B })).toBeUndefined();
  });

  it('say once that a done chat was seen, up to its last seq', async () => {
    applyMessage('m', msg([st(A, { status: 'done', seq: 42 })], 1, true));
    const seen = chatPlugin.viewStatus!.seen!;
    seen('m', view(A));
    seen('m', view(A));
    expect(status('m', view(A))).toBe('idle');
    await settle();
    const posts = calls.filter((c) => c.method === 'POST');
    expect(posts.map((c) => c.url)).toEqual([`/api/m/m/p/chat/seen?chat=${A}&seq=42`]);
    // Only a newer revision can establish that the journal was rewound.
    applyMessage('m', msg([st(A, { seq: 2 })], 1, true));
    applyMessage('m', msg([st(A, { status: 'done', seq: 42 })], 2));
    seen('m', view(A));
    expect(status('m', view(A))).toBe('done');
    applyMessage('m', msg([st(A, { seq: 2 })], 3));
    applyMessage('m', msg([st(A, { status: 'done', seq: 8 })], 4));
    seen('m', view(A));
    expect(status('m', view(A))).toBe('idle');
    expect(calls.filter((c) => c.url.includes('/seen?')).map((c) => new URL(c.url, 'http://x').searchParams.get('seq'))).toEqual([
      '42',
      '8',
    ]);
  });

  it('reads seen/unread/stale state fields and exposes unopened chats and openTarget', async () => {
    expect(
      readState({
        id: A,
        kind: 'claude',
        title: 'Unread chat',
        cwd: '/proj',
        state: 'sleeping',
        status: 'done',
        updated: '2026-11-22T10:00:00Z',
        seq: 12,
        sessionId: '',
        seen: 10,
        unread: true,
        stale: true,
      }),
    ).toMatchObject({ id: A, seen: 10, unread: true, stale: true });
    expect(readStates({ t: 'states', states: 'no' })).toBeUndefined();
    expect(readStates(msg(Array(3001).fill(st(A)), 2, true))).toBeUndefined();
    expect(readStates(msg([st(A), st(B, { seq: -1 })], 2, true))).toBeUndefined();
    expect(readStates({ t: 'states', states: [], full: true, rev: 2, stale: true })).toMatchObject({ full: true, rev: 2, stale: true });

    applyMessage(
      'm',
      msg(
        [
          st(B, { title: 'Open', status: 'blocked', state: 'waiting' }),
          st(A, { title: 'Wait here', cwd: '/a', status: 'blocked', state: 'waiting' }),
          st(C, { kind: 'codex', title: '', cwd: '/b', status: 'done', state: 'idle' }),
          st('c00000000000000d4', { title: 'Old', cwd: '/c', status: 'idle', state: 'closed' }),
        ],
        10,
        true,
      ),
    );
    const unopened = chatPlugin.viewStatus!.unopened!('m');
    expect(unopened.map((u) => [u.id, u.title, u.directory, u.status])).toEqual([
      [`chat:${A}`, 'Wait here', '/a', 'blocked'],
      [`chat:${C}`, 'Codex', '/b', 'done'],
    ]);
    await chatPlugin.viewStatus!.openTarget!({ kind: 'chat', machine: 'm', chat: C });
    await settle();
    expect(hub.layout('m')!.workspaces[0].tabs).toHaveLength(2);
    expect(chatPlugin.viewStatus!.unopened!('m').map((u) => u.id)).toEqual([`chat:${A}`]);
  });

  it('bypasses told cache when seen is called with force: true and lets unopened chats dismiss without opening a pane', async () => {
    applyMessage('m', msg([st(A, { status: 'done', seq: 42 })], 1, true));
    const seen = chatPlugin.viewStatus!.seen!;
    expect(chatPlugin.viewStatus!.fingerprint!('m', view(A))).toBe('done:42');

    // First auto-seen caches seq=42 in `told` and flips status to idle.
    seen('m', view(A));
    expect(status('m', view(A))).toBe('idle');
    await settle();
    expect(calls.filter((c) => c.method === 'POST').map((c) => c.url)).toEqual([`/api/m/m/p/chat/seen?chat=${A}&seq=42`]);

    // Watch-stream race replays status='done' at the same seq=42.
    applyMessage('m', msg([st(A, { status: 'done', seq: 42 })], 2));
    expect(status('m', view(A))).toBe('done');
    calls = [];

    // Non-forced auto-seen is deduplicated by `told`.
    seen('m', view(A));
    expect(status('m', view(A))).toBe('done');
    expect(calls).toEqual([]);

    // Explicit user click/dismiss with { force: true } bypasses `told`, clears locally, and re-sends POST seen.
    seen('m', view(A), { force: true });
    expect(status('m', view(A))).toBe('idle');
    await settle();
    expect(calls.filter((c) => c.method === 'POST').map((c) => c.url)).toEqual([`/api/m/m/p/chat/seen?chat=${A}&seq=42`]);

    // Unopened done chat exposes seq and dismiss() which marks it seen directly without opening a pane.
    applyMessage('m', msg([st(C, { status: 'done', seq: 77 })], 3));
    const tabsBefore = hub.layout('m')!.workspaces[0].tabs.length;
    const u = chatPlugin.viewStatus!.unopened!('m').find((x) => x.id === `chat:${C}`)!;
    expect(u.seq).toBe(77);
    calls = [];
    u.dismiss!();
    await settle();
    expect(useChats.getState().states.m[C].status).toBe('idle');
    expect(hub.layout('m')!.workspaces[0].tabs.length).toBe(tabsBefore);
    expect(calls.filter((c) => c.method === 'POST').map((c) => c.url)).toEqual([`/api/m/m/p/chat/seen?chat=${C}&seq=77`]);
  });

  it('prunes removed machines, clears revs for forgotten machines, and retries failed GET states snapshots', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      // Initial snapshot has machines m and n.
      answers[`GET ${STATES_PATH}`] = () =>
        new Response(JSON.stringify({ machines: { m: msg([st(A)], 10, true), n: msg([st(B)], 10, true) } }), { status: 200 });
      useStore
        .getState()
        .setMachines([
          { id: 'm', label: 'box', kind: 'ssh', status: 'ready' } as unknown as MachineState,
          { id: 'n', label: 'old', kind: 'ssh', status: 'ready' } as unknown as MachineState,
        ]);
      chatPlugin.viewStatus!.subscribe(() => {});
      await vi.advanceTimersByTimeAsync(0);
      expect(Object.keys(useChats.getState().states).sort()).toEqual(['m', 'n']);

      // Removing machine n immediately prunes its stale chat states and clears its rev so a future rev=1 works.
      useStore.getState().setMachines([{ id: 'm', label: 'box', kind: 'ssh', status: 'ready' } as unknown as MachineState]);
      expect(useChats.getState().states.n).toBeUndefined();
      expect(useChats.getState().full.n).toBeUndefined();
      // If n later returns with rev=1 (< previous rev=10), it is NOT dropped by a stale rev entry!
      applyMessage('n', msg([st(C, { status: 'done' })], 1, true));
      expect(useChats.getState().states.n?.[C]?.status).toBe('done');

      // Neither a failed GET nor a partial reply may retire n or replace m.
      let attempt = 0;
      answers[`GET ${STATES_PATH}`] = () => {
        attempt++;
        if (attempt === 1) return new Response('unavailable', { status: 503 });
        if (attempt === 2) return Response.json({ machines: { m: msg([st(B)], 2, true), bad: 'x' } });
        return Response.json({ machines: { m: msg([st(A)], 2, true) } });
      };
      useStore.getState().setConnected(false);
      useStore.getState().setConnected(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(attempt).toBe(1);
      expect(useChats.getState().states.n).toBeDefined();

      await vi.advanceTimersByTimeAsync(SNAPSHOT_RETRY_BASE_MS + 10);
      expect(attempt).toBe(2);
      expect(Object.keys(useChats.getState().states.m)).toEqual([A]);
      expect(useChats.getState().states.n).toBeDefined();
      await vi.advanceTimersByTimeAsync(2 * SNAPSHOT_RETRY_BASE_MS);
      expect(attempt).toBe(3);
      expect(useChats.getState().states.n).toBeUndefined();
      expect(Object.keys(useChats.getState().states)).toEqual(['m']);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('a seen that fails', () => {
  const seenPosts = () => calls.filter((c) => c.method === 'POST' && c.url.includes('/seen?')).length;
  afterEach(() => void vi.useRealTimers());

  it('retires retries on rewind and ignores a late refusal for a reused sequence', async () => {
    vi.useFakeTimers();
    let release!: (response: Response) => void;
    const late = new Promise<Response>((resolve) => (release = resolve));
    const failure = () => Response.json({ error: 'offline' }, { status: 409 });
    answers['POST /api/m/m/p/chat/seen'] = () => failure();
    const done = st(A, { status: 'done', seq: 50 });
    const seen = () => chatPlugin.viewStatus!.seen!('m', view(A));
    applyMessage('m', msg([done], 1, true));
    seen();
    await vi.advanceTimersByTimeAsync(0);
    applyMessage('m', msg([st(A)], 2));
    await vi.advanceTimersByTimeAsync(SEEN_RETRY_MS);
    expect(seenPosts()).toBe(1);
    answers['POST /api/m/m/p/chat/seen'] = () => late;
    applyMessage('m', msg([done], 3));
    seen();
    expect(seenPosts()).toBe(2);
    answers['POST /api/m/m/p/chat/seen'] = () => Response.json({});
    useStore.getState().setConnected(false);
    useStore.getState().setConnected(true);
    applyMessage('m', msg([done], 1, true));
    seen();
    release(failure());
    await vi.advanceTimersByTimeAsync(SEEN_RETRY_MS * 2);
    expect(seenPosts()).toBe(3);
  });

  it('is tried again later, never at once, and the status is not flipped back', async () => {
    let refuse = true;
    answers['POST /api/m/m/p/chat/seen'] = () =>
      refuse ? new Response('{"error":"offline","message":"m"}', { status: 409 }) : new Response('{}', { status: 200 });
    applyMessage('m', msg([st(A, { status: 'done', seq: 50 })], 1, true));
    vi.useFakeTimers();
    const seen = chatPlugin.viewStatus!.seen!;
    seen('m', view(A));
    await vi.advanceTimersByTimeAsync(0);
    expect(seenPosts()).toBe(1);
    expect(status('m', view(A))).toBe('idle');
    // Looking again sends nothing: the retry is on its way.
    seen('m', view(A));
    await vi.advanceTimersByTimeAsync(SEEN_RETRY_MS - 10);
    expect(seenPosts()).toBe(1);
    expect(status('m', view(A))).toBe('idle');
    await vi.advanceTimersByTimeAsync(20);
    expect(seenPosts()).toBe(2);
    refuse = false;
    await vi.advanceTimersByTimeAsync(2 * SEEN_RETRY_MS + 10);
    expect(seenPosts()).toBe(3);
    await vi.advanceTimersByTimeAsync(10 * SEEN_RETRY_MAX_MS);
    expect(seenPosts()).toBe(3);
  });

  it('is given up after SEEN_TRIES, and asked again by the next state that says done', async () => {
    answers['POST /api/m/m/p/chat/seen'] = () => new Response('{"error":"offline","message":"m"}', { status: 409 });
    applyMessage('m', msg([st(A, { status: 'done', seq: 50 })], 1, true));
    vi.useFakeTimers();
    const seen = chatPlugin.viewStatus!.seen!;
    seen('m', view(A));
    await vi.advanceTimersByTimeAsync(SEEN_TRIES * SEEN_RETRY_MAX_MS);
    expect(seenPosts()).toBe(SEEN_TRIES);
    await vi.advanceTimersByTimeAsync(10 * SEEN_RETRY_MAX_MS);
    expect(seenPosts()).toBe(SEEN_TRIES);
    applyMessage('m', msg([st(A, { status: 'done', seq: 50, title: 'again' })], 2));
    expect(status('m', view(A))).toBe('done');
    seen('m', view(A));
    await vi.advanceTimersByTimeAsync(0);
    expect(seenPosts()).toBe(SEEN_TRIES + 1);
  });
});

describe('new chats', () => {
  const agents = (list: unknown[]) => () => new Response(JSON.stringify({ agents: list }), { status: 200 });
  const newChat =
    (id = A, kind = 'codex') =>
    () =>
      new Response(JSON.stringify({ chat: { ...st(id, { kind, state: 'starting' }), capabilities: {} } }), { status: 200 });

  it('are offered for the agents the machine can start', async () => {
    // Each by the agent's name alone: the group is the chats'.
    const items = () => chatPlugin.newTabItems!('m').map((i) => [i.id, i.label]);
    expect(items()).toEqual([
      ['chat.claude', 'Claude Code'],
      ['chat.codex', 'Codex'],
      ['chat.agy', 'Antigravity'],
      ['chat.kimi', 'Kimi Code'],
      ['chat.grok', 'Grok'],
    ]);
    answers['GET /api/m/n/p/chat/agents'] = agents([
      { kind: 'codex', available: true, version: '0.171.0' },
      { kind: 'claude', available: false, reason: 'not_found' },
      { kind: 'opencode', available: true },
      'junk',
    ]);
    chatPlugin.newTabItems!('n');
    await settle();
    expect(chatPlugin.newTabItems!('n').map((i) => i.id)).toEqual(['chat.codex']);
  });

  it('leave out of the new-tab menu the agents the user took out of it, which New Agent Chat still offers', () => {
    useSettings.setState({
      values: {
        'chat.newTabMenu.codex': { value: false, source: 'global' },
        'chat.newTabMenu.kimi': { value: true, source: 'global' },
      },
    });
    expect(chatPlugin.newTabItems!('m').map((i) => i.id)).toEqual(['chat.claude', 'chat.agy', 'chat.kimi', 'chat.grok']);
    expect(kindsMenu('m').map((e) => (typeof e === 'object' ? e.label : e))).toContain('Codex');
  });

  it('start in the focused terminal’s directory, in the setting’s mode, in a new tab', async () => {
    answers['POST /api/m/m/p/chat/new'] = newChat();
    answers['GET /api/m/m/p/chat/agents'] = agents([{ kind: 'codex', available: true }]);
    useSettings.setState({ values: { 'chat.permissionMode': { value: 'default', source: 'global', machines: { m: 'acceptEdits' } } } });
    const item = chatPlugin.newTabItems!('m').find((i) => i.id === 'chat.codex')!;
    // The model lookup yields before creation. Even a round trip to the
    // same SSH address cannot move that decision to the next connection.
    const machines = useStore.getState().machines;
    const stale = item.run('m', 'w1w1w1w1');
    useStore.setState({ machines: { m: { ...machines.m, target: 'other@box' } } });
    useStore.setState({ machines });
    await stale;
    await settle();
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
    await item.run('m', 'w1w1w1w1');
    await settle();
    const post = calls.find((c) => c.method === 'POST')!;
    expect(post.url).toBe('/api/m/m/p/chat/new');
    expect(post.body).toEqual({ kind: 'codex', cwd: '/src/proj', options: { mode: 'acceptEdits' }, workspace: 'w1w1w1w1' });
    const ws = hub.layout('m')!.workspaces[0];
    expect(ws.tabs).toHaveLength(2);
    const leaf = ws.tabs[1].root as L.PluginLeaf;
    expect(leaf.view).toMatchObject({ plugin: 'chat', kind: 'chat', chat: A, agent: 'codex' });
    expect(useChats.getState().states.m[A]).toMatchObject({ kind: 'codex', state: 'starting' });
    // Shown again: its pane, not another.
    await chatPlugin.newTabItems!('m')[0].run('m', 'w1w1w1w1');
    await settle();
    expect(hub.layout('m')!.workspaces[0].tabs).toHaveLength(2);
  });

  it('leave full access to the machine unless it allows it', () => {
    const values = (v: Record<string, unknown>) =>
      Object.fromEntries(Object.entries(v).map(([k, value]) => [k, { value, source: 'global' as const }]));
    expect(permissionMode(values({ 'chat.permissionMode': 'full' }), 'm')).toBeUndefined();
    expect(permissionMode(values({ 'chat.permissionMode': 'full', 'chat.allowFullAccess': true }), 'm')).toBe('full');
    expect(permissionMode(values({ 'chat.permissionMode': 'plan' }), 'm')).toBe('plan');
    expect(permissionMode(values({ 'chat.permissionMode': 'rm -rf' }), 'm')).toBe('default');
    expect(permissionMode({}, 'm')).toBe('default');
    // Per-agent permission mode overrides global chat.permissionMode when not 'inherit',
    // and still enforces allowFullAccess.
    expect(
      permissionMode(
        values({
          'chat.permissionMode': 'default',
          'chat.permissionMode.agy': 'full',
          'chat.permissionMode.claude': 'plan',
          'chat.permissionMode.codex': 'inherit',
        }),
        'm',
        'agy',
      ),
    ).toBeUndefined();
    expect(
      permissionMode(
        values({
          'chat.permissionMode': 'default',
          'chat.permissionMode.agy': 'full',
          'chat.permissionMode.claude': 'plan',
          'chat.permissionMode.codex': 'inherit',
          'chat.allowFullAccess': true,
        }),
        'm',
        'agy',
      ),
    ).toBe('full');
    expect(
      permissionMode(
        values({ 'chat.permissionMode': 'acceptEdits', 'chat.permissionMode.claude': 'plan', 'chat.permissionMode.codex': 'inherit' }),
        'm',
        'claude',
      ),
    ).toBe('plan');
    expect(
      permissionMode(
        values({ 'chat.permissionMode': 'acceptEdits', 'chat.permissionMode.claude': 'plan', 'chat.permissionMode.codex': 'inherit' }),
        'm',
        'codex',
      ),
    ).toBe('acceptEdits');
    // A machine's own value first, then the app's; off by default.
    expect(fullAccessAllowed({}, 'm')).toBe(false);
    const own = { 'chat.allowFullAccess': { value: false, source: 'global' as const, machines: { m: true } } };
    expect([fullAccessAllowed(own, 'm'), fullAccessAllowed(own, 'n')]).toEqual([true, false]);
    expect(cleanDir('/a//b/./c/../d/')).toBe('/a/b/d');
    expect(cleanDir('rel')).toBeUndefined();
  });

  it('start on a shown model when the agent’s default is hidden from the picker (not the hidden default)', async () => {
    answers['POST /api/m/m/p/chat/new'] = newChat(A, 'claude');
    answers['GET /api/m/m/p/chat/agents'] = agents([{ kind: 'claude', available: true }]);
    answers['GET /api/m/m/p/chat/models'] = () =>
      new Response(
        JSON.stringify({
          models: [
            { value: 'default', name: 'Default (recommended)' },
            { value: 'opus', name: 'Opus' },
            { value: 'sonnet', name: 'Sonnet' },
            { value: 'haiku', name: 'Haiku' },
          ],
        }),
        { status: 200 },
      );
    showOnly(['haiku', 'opus']);
    const item = chatPlugin.newTabItems!('m').find((i) => i.id === 'chat.claude')!;
    await item.run('m', 'w1w1w1w1');
    await settle();
    const post = calls.find((c) => c.method === 'POST')!;
    // In the agent's order, the hidden default left out.
    expect(post.body).toMatchObject({ kind: 'claude', options: { mode: 'default', model: 'opus', models: ['haiku'] } });
  });

  it('start on the model the settings name, the one chosen last, or the first shown the agent offers', () => {
    const values = (v: Record<string, unknown>) =>
      Object.fromEntries(Object.entries(v).map(([k, value]) => [k, { value, source: 'global' as const }]));
    const offered = ['default', 'opus', 'sonnet', 'haiku'];
    // Every model shown, no choice: the agent's own default.
    expect(startModelOptions({}, 'claude', offered)).toEqual({});
    // A choice: that model; with every model shown nothing else is asked.
    expect(startModelOptions(values({ 'purpose.chat.claude': 'claude/sonnet' }), 'claude', offered)).toEqual({ model: 'sonnet' });
    // A choice the agent no longer lists (its cached list): the agent's own default.
    expect(startModelOptions(values({ 'purpose.chat.claude': 'claude/opus-old' }), 'claude', offered)).toEqual({});
    // Unknown list: the choice is asked, the adapter checks it against the agent's.
    expect(startModelOptions(values({ 'purpose.chat.claude': 'claude/opus-old' }), 'claude')).toEqual({ model: 'opus-old' });
    // Only some shown (the registry's entry): the choice first, then the shown ones in the agent's order.
    showOnly(['haiku', 'sonnet']);
    const some = {};
    expect(startModelOptions(values({ ...some, 'purpose.chat.claude': 'claude/haiku' }), 'claude', offered)).toEqual({
      model: 'haiku',
      models: ['sonnet'],
    });
    // A hidden choice or one withdrawn is passed over.
    expect(startModelOptions(values({ ...some, 'purpose.chat.claude': 'claude/opus' }), 'claude', offered)).toEqual({
      model: 'sonnet',
      models: ['haiku'],
    });
    expect(startModelOptions(values({ ...some, 'purpose.chat.claude': 'claude/haiku' }), 'claude', ['default', 'sonnet'])).toEqual({
      model: 'sonnet',
    });
    // Every shown model withdrawn: the agent's own.
    expect(startModelOptions(values(some), 'claude', ['default', 'opus'])).toEqual({});
    // The one chosen last; none chosen yet: as the agent's default.
    showOnly([]);
    expect(
      startModelOptions(values({ 'purpose.chat.claude': `claude/${LAST_MODEL}`, 'chat.lastModel.claude': 'opus' }), 'claude', offered),
    ).toEqual({
      model: 'opus',
    });
    expect(startModelOptions(values({ 'purpose.chat.claude': `claude/${LAST_MODEL}` }), 'claude', offered)).toEqual({});
    // Why a choice cannot start a chat.
    showOnly(['haiku', 'sonnet']);
    expect(modelUnavailable(values(some), 'claude', 'opus', offered)).toBe('hidden');
    expect(modelUnavailable(values(some), 'claude', 'haiku', ['sonnet'])).toBe('withdrawn');
    expect(modelUnavailable(values(some), 'claude', 'haiku', offered)).toBeUndefined();
  });

  it('remember the model chosen in a chat in client prefs without writing settings.json', async () => {
    storage.remove('chat.lastModel.claude');
    const put = () => calls.filter((c) => c.method === 'PUT' && c.url.includes('/settings')).map((c) => c.body);
    try {
      await rememberModel('claude', 'opus');
      expect(put()).toEqual([]);
      expect(loadPref('chat.lastModel.claude', '')).toBe('');
      useSettings.setState({ values: { 'purpose.chat.claude': { value: `claude/${LAST_MODEL}`, source: 'global' } } });
      await rememberModel('claude', 'opus');
      // Never writes MRU state to settings.json; stores in local prefs instead.
      expect(put()).toEqual([]);
      expect(loadPref('chat.lastModel.claude', '')).toBe('opus');
    } finally {
      storage.remove('chat.lastModel.claude');
    }
  });

  it('say why one did not start', async () => {
    answers['POST /api/m/m/p/chat/new'] = () => new Response('{"error":"not_found","message":"no codex"}', { status: 404 });
    const toast = vi.fn(() => 0);
    useStore.setState({ toast });
    await chatPlugin.newTabItems!('m')[1].run('m', 'w1w1w1w1');
    await settle();
    await settle();
    expect(toast).toHaveBeenCalledWith(t('conversation.error.not_found', { agent: 'Codex' }), undefined, undefined, 'error');
    expect(hub.layout('m')!.workspaces[0].tabs).toHaveLength(1);
  });

  it('start from the command: the machine’s one agent, else a menu of them', async () => {
    answers['GET /api/m/m/p/chat/agents'] = agents([{ kind: 'claude', available: true }]);
    answers['POST /api/m/m/p/chat/new'] = newChat(C, 'claude');
    const cmd = chatPlugin.commands!['chat.new'];
    expect(cmd.enabled!()).toBe(true);
    await useChats.setState({ agents: { m: { list: [{ kind: 'claude', available: true }], at: Date.now() } } });
    cmd.run();
    await settle();
    await settle();
    expect(calls.find((c) => c.method === 'POST')?.body).toMatchObject({ kind: 'claude' });
    useChats.setState({
      agents: {
        m: {
          list: [
            { kind: 'claude', available: true },
            { kind: 'grok', available: true },
          ],
          at: Date.now(),
        },
      },
    });
    cmd.run();
    expect((useMenu.getState().menu?.entries ?? []).filter(isItem).map((e) => e.label)).toEqual(['Claude Code', 'Grok']);
    closeMenu(false);
    // None it can start: said, not an empty menu.
    const toast = vi.fn(() => 0);
    useStore.setState({ toast });
    useChats.setState({ agents: { m: { list: [{ kind: 'claude', available: false, reason: 'not_found' }], at: Date.now() } } });
    cmd.run();
    expect(useMenu.getState().menu).toBeUndefined();
    expect(toast).toHaveBeenCalledWith(t('chat.noAgents', { machine: 'box' }));
  });

  const notRunning = () => new Response('{"error":"not_running","message":"no chat host"}', { status: 409 });

  const agentPosts = () => calls.filter((c) => c.method === 'POST' && c.url.includes('/chat/agents')).map((c) => c.url);

  it('discards a late host-start decision after its connection has gone away', async () => {
    let reply!: (r: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      reply = resolve;
    });
    answers['GET /api/m/m/p/chat/agents'] = () => pending;
    chatPlugin.newTabItems!('m');
    const done = loadAgents('m', { start: true });
    useStore.getState().setConnected(false);
    reply(notRunning());
    await done;
    await settle();
    expect(agentPosts()).toEqual([]);
    expect(useChats.getState().agents.m).toBeUndefined();
  });

  it('a fresh probe supersedes a pending cached response without publishing its older list', async () => {
    let reply!: (r: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      reply = resolve;
    });
    answers['GET /api/m/m/p/chat/agents'] = () => pending;
    const first = loadAgents('m');
    const fresh = loadAgents('m', { force: true, fresh: true, start: true });
    answers['GET /api/m/m/p/chat/agents'] = agents([{ kind: 'pi', available: true }]);
    const seen: string[] = [];
    const off = useChats.subscribe((s) => {
      if (s.agents.m) seen.push(s.agents.m.list[0].kind);
    });
    try {
      reply(agents([{ kind: 'claude', available: true }])());
      await Promise.all([first, fresh]);
      expect(seen).toEqual(['pi']);
      expect(calls.filter((c) => c.url.includes('/chat/agents')).map((c) => c.url)).toEqual([
        '/api/m/m/p/chat/agents',
        '/api/m/m/p/chat/agents?refresh=1',
      ]);
    } finally {
      off();
    }
  });

  it('a ready machine is asked which agents it can start, its host started to ask; the others are not offered', async () => {
    answers['GET /api/m/m/p/chat/agents'] = notRunning;
    answers['POST /api/m/m/p/chat/agents'] = agents([
      { kind: 'codex', available: true },
      { kind: 'claude', available: false, reason: 'not_found' },
    ]);
    // Until it answers, nothing is known: every enabled kind.
    expect(chatPlugin.newTabItems!('m')).toHaveLength(5);
    await settle();
    expect(agentPosts()).toEqual(['/api/m/m/p/chat/agents']);
    expect(chatPlugin.newTabItems!('m').map((i) => i.id)).toEqual(['chat.codex']);
  });

  it('rechecks availability when the machine permits Full and hides it immediately on revocation', async () => {
    answers['GET /api/m/m/p/chat/agents'] = agents([{ kind: 'pi', available: false }]);
    chatPlugin.newTabItems!('m');
    await settle();
    expect(chatPlugin.newTabItems!('m')).toEqual([]);
    answers['GET /api/m/m/p/chat/agents'] = agents([{ kind: 'pi', available: true }]);
    const policy = (value: boolean) =>
      useSettings.setState({
        values: { 'chat.permissionMode.pi': { value: 'full', source: 'global' }, 'chat.allowFullAccess': { value, source: 'global' } },
      });
    policy(true);
    await settle();
    expect(chatPlugin.newTabItems!('m').map((i) => i.id)).toEqual(['chat.pi']);
    policy(false);
    expect(chatPlugin.newTabItems!('m')).toEqual([]);
    await settle();
  });

  it('a new workspace asks its machine again, past the hub’s cache', async () => {
    answers['GET /api/m/m/p/chat/agents'] = notRunning;
    answers['POST /api/m/m/p/chat/agents'] = agents([{ kind: 'codex', available: true }]);
    chatPlugin.newTabItems!('m');
    await settle();
    answers['POST /api/m/m/p/chat/agents'] = agents([
      { kind: 'codex', available: true },
      { kind: 'claude', available: true },
    ]);
    calls = [];
    const { actions } = await import('../../../../renderer/src/actions');
    await actions.newWorkspace('m', '/src/new', 'new');
    await settle();
    expect(agentPosts()).toEqual(['/api/m/m/p/chat/agents?refresh=1']);
    expect(chatPlugin.newTabItems!('m').map((i) => i.id)).toEqual(['chat.claude', 'chat.codex']);
  });

  it('starts no host while the plugin is off, and asks the ready machines once it is turned on', async () => {
    answers['GET /api/m/m/p/chat/agents'] = notRunning;
    answers['POST /api/m/m/p/chat/agents'] = agents([{ kind: 'codex', available: true }]);
    useSettings.setState({ values: { 'plugins.chat.enabled': { value: false, source: 'global' } } });
    chatPlugin.newTabItems!('m');
    chatPlugin.workspaceCreated!('m', 'w1w1w1w1');
    await settle();
    expect(agentPosts()).toEqual([]);
    useSettings.setState({ values: {} });
    await settle();
    expect(agentPosts()).toEqual(['/api/m/m/p/chat/agents']);
    expect(chatPlugin.newTabItems!('m').map((i) => i.id)).toEqual(['chat.codex']);
  });

  it('a chat whose agent is not found has the machine asked again, past the hub’s cache', async () => {
    answers['GET /api/m/m/p/chat/agents'] = agents([{ kind: 'grok', available: false, reason: 'not_found' }]);
    setLive('m', A, { state: 'starting' });
    await settle();
    useChats.setState({ agents: { m: { list: [{ kind: 'grok', available: true }], at: Date.now() } } });
    calls = [];
    const error = { code: 'not_found', message: 'grok is not in the user’s PATH' };
    setLive('m', A, { state: 'failed', error });
    await settle();
    // Once per failure, not for each change that repeats it.
    setLive('m', A, { state: 'failed', error });
    await settle();
    expect(calls.filter((c) => c.url.includes('/chat/agents')).map((c) => c.url)).toEqual(['/api/m/m/p/chat/agents?refresh=1']);
    expect(chatPlugin.newTabItems!('m')).toEqual([]);
    // The chat still says why it failed.
    expect(useChats.getState().live[liveKey('m', A)]).toMatchObject({ state: 'failed', error: { code: 'not_found' } });
  });
});

describe('a chat’s folder', () => {
  it.each(['trust', 'untrust'] as const)('allows %s through the hub’s route until handover', async (action) => {
    applyMessage('m', msg([st(A, { cwd: '/home/u/my proj' })], 1, true));
    const run = () => withSource('m', A, (source) => source[action]());
    await run();
    const post = calls.find((c) => c.method === 'POST')!;
    expect(post.url).toBe(`/api/m/m/p/chat/${action}?cwd=%2Fhome%2Fu%2Fmy+proj`);
    expect(post.body).toBeUndefined();
    answers[`POST /api/m/m/p/chat/${action}`] = () => new Response('{"error":"offline"}', { status: 409 });
    await expect(run()).rejects.toMatchObject({ code: 'offline' });
    applyMessage('m', msg([st(A, { handedOverTo: B })], 2, true));
    calls = [];
    await expect(run()).rejects.toMatchObject({ code: 'handed_over' });
    expect(calls).toEqual([]);
  });
});

describe('a chat pane’s menu', () => {
  const labels = (list: ReturnType<typeof chatMenu>) => list.map((e) => (isItem(e) ? e.label : '-'));
  const entry = (list: ReturnType<typeof chatMenu>, label: string) => list.find((e) => isItem(e) && e.label === label) as MenuItem;

  it('renames, forks, switches agent, exports, copies its ids, stops its agent, archives and deletes the chat', async () => {
    applyMessage('m', msg([st(B, { title: 'Fix it', sessionId: 'sess-1' })], 1, true));
    const v = view(B);
    const list = chatMenu('m', v);
    expect(labels(list)).toEqual([
      t('chat.rename'),
      t('chat.fork'),
      t('chat.switchAgent'),
      t('chat.export'),
      '-',
      t('chat.copyId'),
      t('chat.copySessionId'),
      '-',
      t('chat.close'),
      t('chat.archive'),
      t('chat.delete'),
    ]);
    // An idle agent stops at once; nothing to hold.
    expect(entry(list, t('chat.close')).hold).toBeUndefined();
    expect(entry(list, t('chat.archive')).hold).toBeUndefined();
    const sw = entry(list, t('chat.switchAgent'));
    expect((sw.submenu ?? []).filter(isItem).map((e) => e.label)).not.toContain('Claude Code');
    expect((sw.submenu ?? []).filter(isItem).map((e) => e.label)).toContain('Codex');
    entry(list, t('chat.rename')).run!();
    expect(useChatUi.getState().renaming).toBe(`m\n${v.id}`);
    entry(list, t('chat.close')).run!();
    await settle();
    expect(calls.filter((c) => c.method === 'POST').map((c) => c.url)).toEqual([`/api/m/m/p/chat/close?chat=${B}`]);
    entry(list, t('chat.delete')).run!();
    await settle();
    const req = useDialog.getState().current as Extract<DialogRequest, { kind: 'confirm' }>;
    expect(req).toMatchObject({ kind: 'confirm', danger: true });
    expect(req.message).toContain('Fix it');
    useDialog.setState({ current: undefined });
    req.resolve(true);
    await settle();
    await settle();
    expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.url)).toEqual([`/api/m/m/p/chat/chat?chat=${B}`]);
    expect(chatGone(useChats.getState(), 'm', B)).toBe(true);
    expect(hub.layout('m')!.workspaces.flatMap((w) => L.pluginViews(w, 'chat'))).toEqual([]);
  });

  it('has nothing for a closed chat’s close or a leaf without a chat', () => {
    applyMessage('m', msg([st(B, { state: 'closed', archived: true })], 1, true));
    expect(labels(chatMenu('m', view(B)))).toEqual([
      t('chat.rename'),
      t('chat.fork'),
      t('chat.switchAgent'),
      t('chat.export'),
      '-',
      t('chat.copyId'),
      '-',
      t('chat.delete'),
    ]);
    expect(chatMenu('m', view('nope'))).toEqual([]);
  });

  it('holds Stop Agent and Archive while the agent works, naming what ends', () => {
    applyMessage('m', msg([st(B, { state: 'working', status: 'working' })], 1, true));
    const list = chatMenu('m', view(B));
    expect(entry(list, t('chat.close')).hold).toBe(t('chat.stopHold', { agent: 'Claude Code' }));
    expect(entry(list, t('chat.archive')).hold).toBe(t('chat.stopHold', { agent: 'Claude Code' }));
    expect(entry(list, t('chat.fork')).disabled).toBe(true);
  });

  it('confirms lossy fork from context menu and passes workspace + reports vault status on fork', async () => {
    const F = 'c00000000000000f9';
    const reportInjectionResult = vi.fn();
    const offEnv = serviceRegistry.provide(WorkspaceEnvService, {
      reportInjectionResult,
    });
    try {
      applyMessage('m', msg([st(B, { kind: 'agy', title: 'Agy Chat' })], 1, true));
      useChats.setState((s) => ({
        live: {
          ...s.live,
          [`m\n${B}`]: {
            link: 'attached',
            info: {
              id: B,
              kind: 'agy',
              title: 'Agy Chat',
              cwd: '/w',
              state: 'idle',
              config: [],
              commands: [],
              capabilities: {
                images: false,
                compact: false,
                queue: false,
                plan: false,
                questions: false,
                effort: false,
                model: false,
                cancelQueued: false,
                fork: false,
              },
            },
          },
        },
      }));
      answers[`POST /api/m/m/p/chat/fork`] = () =>
        new Response(
          JSON.stringify({
            chat: st(F, { kind: 'agy', title: 'Agy Chat (fork)' }),
            vault: { injected: 0, locked: true },
          }),
          { status: 200 },
        );

      const list = chatMenu('m', view(B, { agent: 'agy' }));
      entry(list, t('chat.fork')).run!();
      await settle();
      const dlg = useDialog.getState().current as Extract<DialogRequest, { kind: 'confirm' }>;
      expect(dlg?.kind).toBe('confirm');
      expect(dlg?.title).toBe(t('chat.forkLossyTitle'));
      useDialog.setState({ current: undefined });
      dlg.resolve(true);
      await settle();
      await settle();

      const forkCall = calls.find((c) => c.method === 'POST' && c.url === '/api/m/m/p/chat/fork');
      expect(forkCall).toBeDefined();
      expect(forkCall!.body).toMatchObject({ chat: B, workspace: 'w2w2w2w2' });
      await vi.waitFor(() => expect(reportInjectionResult).toHaveBeenCalledWith(expect.objectContaining({ locked: true })));
    } finally {
      offEnv.dispose();
    }
  });

  it('titles the pane by the chat, else the agent, and marks a chat that is no more', () => {
    const pane = chatPlugin.paneViews!.chat;
    expect(pane.title('m', view(B))).toBe('Claude Code');
    applyMessage('m', msg([st(B, { title: 'Fix it', cwd: '/x/y' })], 1, true));
    expect(pane.title('m', view(B))).toBe('Fix it');
    expect(pane.directory!('m', view(B))).toBe('/x/y');
    expect(pane.title('m', view(B, { agent: 'nobody' }))).toBe('Fix it');
    expect(pane.title('m', view(A, { agent: 'nobody' }))).toBe(t('chat.pane'));
  });
});

describe('an agent’s row among the AI providers', () => {
  const claude = agent('claude');
  const said = (kind: string, available: boolean) => ({ list: [{ kind, available }], at: Date.now() });

  it('knows an agent on no ready machine that answered, and nothing while none answered', () => {
    expect(agentReach('claude', ['m'], {})).toBe('unknown');
    expect(agentReach('claude', ['m'], { m: said('claude', false) })).toBe('none');
    expect(agentReach('claude', ['m', 'n'], { m: said('claude', false), n: said('claude', true) })).toBe('some');
    // A machine that is not connected is not asked.
    expect(agentReach('claude', ['m'], { m: said('claude', false), n: said('claude', true) })).toBe('none');
    expect(agentReach('claude', [], { m: said('claude', false) })).toBe('unknown');
  });

  it('says so in a neutral badge, only with the plugin on', async () => {
    const host = document.createElement('div');
    const root = createRoot(host);
    const render = () => act(async () => root.render(createElement(ChatAgentReach, { provider: claude })));
    await render();
    expect(host.innerHTML).toBe('');
    await act(async () => useChats.setState({ agents: { m: said('claude', false) } }));
    const badge = host.querySelector('[data-agent-reach=claude]');
    expect(badge?.getAttribute('data-status')).toBe('unavailable');
    expect(badge?.textContent).toBe(t('chat.agent.nowhere'));
    await act(async () => useChats.setState({ agents: { m: said('claude', true) } }));
    expect(host.innerHTML).toBe('');
    await act(async () => {
      useChats.setState({ agents: { m: said('claude', false) } });
      useSettings.setState({ values: { 'plugins.chat.enabled': { value: false, source: 'global' } } });
    });
    expect(host.innerHTML).toBe('');
    await act(async () => root.unmount());
  });
});

describe('a side chat (/btw)', () => {
  const F = 'c00000000000000f6';
  const G = 'c00000000000000g7';
  const from = `view:${view(B).id}`;
  const forks = () => calls.filter((c) => c.method === 'POST' && c.url === '/api/m/m/p/chat/fork');
  const panes = (id: string) => hub.layout('m')!.workspaces.find((w) => w.id === id)!;
  const answerFork = (id: string, then?: () => void) => {
    chats.chat(id, { kind: 'claude', cwd: '/w', state: 'idle', config: [], commands: [] });
    answers['POST /api/m/m/p/chat/fork'] = () => {
      then?.();
      return new Response(JSON.stringify({ chat: st(id, { title: 'why is X?', sideOf: B }) }), { status: 200 });
    };
  };
  beforeEach(async () => {
    applyMessage('m', msg([st(B, { title: 'Fix it', state: 'working', status: 'working' })], 1, true));
    terms.mutate('m', (l) => L.focusPane(l, from));
    await settle();
  });

  it('forks beside the chat that goes on, takes the selection, and sends the question there', async () => {
    answerFork(F);
    expect(readState({ ...st(F), sideOf: B })!.sideOf).toBe(B);
    expect(readState({ ...st(F), sideOf: 'nope' })!.sideOf).toBeUndefined();
    const id = await openSideChat('m', B, { question: '  why is\n X?  ', from });
    await settle();
    expect(id).toBe(F);
    // The host says where the fork ends: the page names no bound.
    expect(forks().map((c) => c.body)).toEqual([{ chat: B, side: true, title: 'why is X?', workspace: 'w2w2w2w2' }]);
    expect(useChats.getState().states.m![F]!.sideOf).toBe(B);
    // Split beside its origin in the origin's tab, and selected.
    const ws = panes('w2w2w2w2');
    expect(ws.tabs).toHaveLength(1);
    expect(L.pluginViews(ws, 'chat').map((v) => v.view.chat)).toEqual([B, F]);
    const side = L.pluginViews(ws, 'chat').find((v) => v.view.chat === F)!;
    expect(L.focusedPane(hub.model.layout('m')!)).toBe(side.key);
    // The question is the side chat's first message, never the origin's.
    const prompts = chats.ops('command').filter((m) => (m.cmd as { op: string }).op === 'prompt');
    expect(prompts.map((m) => [m.chat, (m.cmd as { content: unknown }).content])).toEqual([[F, [{ type: 'text', text: 'why is\n X?' }]]]);
  });

  it('does not take the selection once the user went elsewhere, and offers to show it', async () => {
    const toast = vi.fn(() => 0);
    useStore.setState({ toast });
    answerFork(F, () => terms.mutate('m', (l) => L.focusPane(l, 'p1')));
    await openSideChat('m', B, { from });
    await settle();
    expect(L.focusedPane(hub.model.layout('m')!)).toBe('p1');
    expect(L.pluginViews(panes('w2w2w2w2'), 'chat').map((v) => v.view.chat)).toEqual([B, F]);
    expect(toast).toHaveBeenCalledWith(t('chat.sideOpened'), expect.objectContaining({ label: t('chat.sideShow') }), undefined, 'info');
    // Opened empty: nothing was sent.
    expect(chats.ops('command')).toEqual([]);
  });

  it('keeps a side chat whose question was not taken, and asks again there instead of forking again', async () => {
    answerFork(F);
    chats.refuse.set('prompt', { code: 'busy', message: 'starting' });
    await expect(openSideChat('m', B, { question: 'why?', from })).rejects.toMatchObject({ code: 'busy' });
    chats.refuse.delete('prompt');
    terms.mutate('m', (l) => L.focusPane(l, from));
    expect(await openSideChat('m', B, { question: 'why?', from })).toBe(F);
    expect(forks()).toHaveLength(1);
    expect(chats.ops('command').filter((m) => m.chat === F)).toHaveLength(2);
  });

  it('reports a refused fork without opening a side chat', async () => {
    answers['POST /api/m/m/p/chat/fork'] = () =>
      new Response(JSON.stringify({ error: { code: 'unsupported', message: 'the agent does not fork this session' } }), { status: 400 });
    await expect(openSideChat('m', B, { question: 'why?', from })).rejects.toBeDefined();
    expect(L.pluginViews(panes('w2w2w2w2'), 'chat').map((v) => v.view.chat)).toEqual([B]);
    expect(forks()).toHaveLength(1);
  });

  it('ends its agent when its pane closes; a shown, a closed or an ordinary chat is left alone', async () => {
    const closes = () => calls.filter((c) => c.method === 'POST' && c.url.startsWith('/api/m/m/p/chat/close')).map((c) => c.url);
    answerFork(F);
    await openSideChat('m', B, { from });
    await settle();
    // Shown: nothing ends.
    chatPaneClosed('m', F);
    // The origin, an ordinary chat, closes its pane without ending.
    chatPaneClosed('m', A);
    applyMessage('m', msg([st(A), st(G, { sideOf: B, state: 'closed' })], 2));
    chatPaneClosed('m', A);
    chatPaneClosed('m', G);
    await settle();
    expect(closes()).toEqual([]);
    const side = L.pluginViews(panes('w2w2w2w2'), 'chat').find((v) => v.view.chat === F)!;
    terms.mutate('m', (l) => L.closePane(l, side.key));
    chatPaneClosed('m', F);
    await settle();
    expect(closes()).toEqual([`/api/m/m/p/chat/close?chat=${F}`]);
  });

  it('reuses an idle side-chat pane of the same origin chat, and splits instead when busy', async () => {
    answerFork(F);
    await openSideChat('m', B, { from });
    await settle();
    expect(L.pluginViews(panes('w2w2w2w2'), 'chat').map((v) => v.view.chat)).toEqual([B, F]);

    // Refocus origin and open a second side chat while F is idle: F's pane is reused.
    const F2 = 'c00000000000000a7';
    const F3 = 'c00000000000000b8';
    terms.mutate('m', (l) => L.focusPane(l, from));
    await settle();
    answerFork(F2);
    await openSideChat('m', B, { from });
    await settle();
    expect(L.pluginViews(panes('w2w2w2w2'), 'chat').map((v) => v.view.chat)).toEqual([B, F2]);

    // Mark F2 as working and open another side chat: F2 must not be stolen, so a new split opens.
    applyMessage('m', msg([st(F2, { sideOf: B, state: 'working', status: 'working' })], 3));
    terms.mutate('m', (l) => L.focusPane(l, from));
    await settle();
    answerFork(F3);
    await openSideChat('m', B, { from });
    await settle();
    expect(L.pluginViews(panes('w2w2w2w2'), 'chat').map((v) => v.view.chat)).toEqual([B, F3, F2]);
  });

  it('marks side chats in ChatsPanel rows and shows LoadingState before full state arrives', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      useChats.setState({ states: {}, full: {} });
      await act(async () => root.render(createElement(ChatsPanel)));
      expect(host.querySelector('.ui-loading')).not.toBeNull();

      await act(async () => {
        applyMessage('m', msg([st(B, { title: 'Origin Chat' }), st(F, { title: 'Quick side', sideOf: B })], 2, true));
      });
      const sideRow = host.querySelector<HTMLElement>(`[data-chat="${F}"]`)!;
      const badge = sideRow.querySelector<HTMLElement>('[data-chat-side]')!;
      expect(badge).not.toBeNull();
      expect(badge.textContent).toContain(t('chat.side'));
      expect(hoverText(badge)).toBe(t('chat.sideOfHint', { title: 'Origin Chat' }));
      expect(host.querySelector(`[data-chat="${B}"] [data-chat-side]`)).toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('makes ChatUsageItem toggle the usage panel when the usage plugin is enabled', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const prevPanel = useStore.getState().panel;
    useStore.setState({ panel: undefined });
    try {
      setLive('m', B, { usage: { cost: { amount: 0.12, currency: 'USD' }, used: 20_000, size: 100_000 } });
      definePlugins([chatPlugin, stubPlugin('usage'), stubPlugin('pricing')]);
      await act(async () => root.render(createElement(ChatUsageItem)));
      const btn = host.querySelector<HTMLButtonElement>('button.chat-usage-item')!;
      expect(btn).not.toBeNull();
      await act(async () => btn.click());
      expect(useStore.getState().panel).toBe('usage');

      // When usage plugin is disabled, a click pins its hover card instead
      // (what the session cost and the context), and no panel shows.
      useStore.setState({ panel: undefined });
      await act(async () =>
        useSettings.setState({ values: { ...useSettings.getState().values, 'plugins.usage.enabled': { value: false, source: 'global' } } }),
      );
      const item = host.querySelector<HTMLButtonElement>('button.chat-usage-item')!;
      expect(item.getAttribute('aria-haspopup')).toBe('dialog');
      await act(async () => item.click());
      expect(useStore.getState().panel).toBeUndefined();
      let card = document.querySelector('[data-chat-usage-card]')!;
      expect(card.textContent).toContain('$0.12');
      expect(card.textContent).toContain(t('chat.usage.contextOf', { used: '20k', size: '100k', pct: 20 }));

      // When pricing plugin is disabled, dollar cost disappears from pill and shows Unknown in card while context stays.
      await act(async () =>
        useSettings.setState({
          values: { ...useSettings.getState().values, 'plugins.pricing.enabled': { value: false, source: 'global' } },
        }),
      );
      const parts = Array.from(host.querySelectorAll('[data-usage-part]')).map((e) => e.textContent);
      expect(parts).toEqual([t('chat.usage.context', { pct: 20 })]);
      card = document.querySelector('[data-chat-usage-card]')!;
      expect(card.textContent).toContain(t('chat.usage.costUnknown'));
      expect(card.textContent).not.toContain('$0.12');
      expect(card.textContent).toContain(t('chat.usage.contextOf', { used: '20k', size: '100k', pct: 20 }));
    } finally {
      await act(async () => root.unmount());
      host.remove();
      useStore.setState({ panel: prevPanel });
    }
  });
});
