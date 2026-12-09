// @vitest-environment jsdom
//
// The chat plugin's views: the chat pane (its header: agent, title renamed
// in place, directory, state; what keeps a chat from going on: it is no
// more, not connected, its agent failed; the conversation of its source;
// read-only), the Chats panel (attention first; showing, closing and
// deleting a chat), and the status bar's chat.usage.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, Fragment } from 'react';
import { createRoot, type Root } from 'react-dom/client';
// The desktop app's transcript menu, find, links and machines' images.
import '../desktopHosts';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {}, retry: vi.fn() } }));
vi.mock('../components/TerminalView', () => ({ TerminalView: () => null }));

import { actions } from '../actions';
import { CHAT_NOTICES } from '../conversation/model';
import { chatPlugin } from '../plugins/chat';
import { ChatsActions } from '../plugins/chat/ChatsActions';
import { ChatsPanel, panelOrder } from '../plugins/chat/ChatsPanel';
import { ChatUsageItem } from '../plugins/chat/UsageItem';
import type { ChatState } from '../plugins/chat/protocol';
import { dropSources } from '../plugins/chat/source';
import { applyStates, liveKey, resetChats, upsertState, useChats } from '../plugins/chat/state';
import { machineLabel, useChatUi } from '../plugins/chat/ops';
import { resetHostReminders, watchHosts } from '../plugins/chat/hostReminder';
import { definePlugins } from '../plugins/registry';
import { useSettings } from '../settings';
import { useStore } from '../state/store';
import { useDialog } from '../dialog';
import { isItem, useMenu, closeMenu } from '../contextMenu';
import { ContextMenu } from '../components/ContextMenu';
import { LeafIcon } from '../components/PluginPane';
import { PaneHeader } from '../components/PaneHeader';
import { Workspace } from '../components/Workspace';
import { setLocale, t } from '../i18n';
import type { MachineState } from '../lib/machine';
import * as L from '../term/layout';
import { FakeHub, settle } from './fakeTerms';
import { FakeChatHub } from './chatFake';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const A = 'c00000000000000a1';
const B = 'c00000000000000b2';
const C = 'c00000000000000c3';
const D = 'c00000000000000d4';

const st = (id: string, extra: Partial<ChatState> = {}): ChatState => ({
  id,
  kind: 'claude',
  title: '',
  cwd: '/home/u/proj',
  state: 'idle',
  status: 'idle',
  updated: '2026-11-22T10:00:00Z',
  seq: 1,
  sessionId: '',
  ...extra,
});
const view = (chat: string, extra: Record<string, unknown> = {}): L.PluginView => ({
  id: `v${chat.slice(-2)}`,
  plugin: 'chat',
  kind: 'chat',
  chat,
  agent: 'claude',
  ...extra,
});

let chats: FakeChatHub;
let hub: FakeHub;
let host: HTMLDivElement;
let root: Root;
let calls: Array<{ url: string; method: string }>;

const q = <E extends Element = HTMLElement>(sel: string) => host.querySelector<E>(sel as never) as E | null;
const qa = (sel: string) => Array.from(host.querySelectorAll<HTMLElement>(sel));
const tick = () => act(async () => void (await settle()));

beforeEach(async () => {
  setLocale('en');
  calls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), method: init?.method ?? 'GET' });
      return new Response('{}', { status: 200 });
    }),
  );
  definePlugins([chatPlugin]);
  useSettings.setState({ values: {} });
  resetChats();
  chats = new FakeChatHub();
  chats.auto = true;
  chats.install();
  hub = new FakeHub();
  hub.machine('m', [FakeHub.term('p1')], {
    version: 2,
    workspaces: [
      {
        id: 'w1w1w1w1',
        name: 'one',
        cwd: '/src',
        tabs: [
          { root: { terminal: 'p1' }, focused: 'p1' },
          { root: { view: view(B) }, focused: L.viewKey(view(B).id) },
        ],
        selected: 0,
      },
    ],
    selected: 0,
  });
  hub.install();
  const s = useStore.getState();
  s.setViewOnly(false);
  s.setMachines([{ id: 'm', label: 'box', kind: 'ssh', status: 'ready', info: { home: '/home/u' } } as unknown as MachineState]);
  s.selectMachine('m');
  hub.model.subscribe('m');
  await settle();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  closeMenu(false);
  useDialog.setState({ current: undefined });
  useChatUi.setState({ renaming: undefined });
  dropSources();
  chats.conn.close();
  resetChats();
  definePlugins([]);
  vi.unstubAllGlobals();
});

async function pane(v: L.PluginView, m = 'm') {
  const Pane = chatPlugin.paneViews!.chat.component;
  const key = L.viewKey(v.id);
  await act(async () =>
    root.render(
      createElement(
        'div',
        { className: 'pane focused' },
        createElement(PaneHeader, { m, pane: key, leaf: { view: v }, ws: 'w1w1w1w1', focused: true, zoomed: false }),
        createElement(Pane, { m, pane: key, view: v, focused: true }),
      ),
    ),
  );
  await tick();
}

describe('the chat pane', () => {
  it('marks a side chat with a pill that leads back to the chat it is of, and takes /btw from its composer', async () => {
    const caps = { images: true, queue: true, fork: true };
    chats.chat(B, { kind: 'claude', title: 'Fix the build', cwd: '/w', state: 'idle', capabilities: caps }, [
      { seq: 1, t: 'user', content: [{ type: 'text', text: 'Why does it fail?' }] },
      { seq: 2, t: 'update', item: 'm1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'An import.' } } },
      { seq: 3, t: 'turn', stopReason: 'end_turn' },
    ]);
    chats.chat(A, { kind: 'claude', title: 'why?', cwd: '/w', state: 'idle', capabilities: caps });
    await pane(view(A));
    // An ordinary chat has no pill.
    expect(q('.pane-header [data-chat-side]')).toBeNull();
    await act(async () => {
      upsertState('m', st(B, { title: 'Fix the build' }));
      upsertState('m', st(A, { title: 'why?', sideOf: B }));
    });
    const pill = q<HTMLButtonElement>('.pane-header button[data-chat-side]')!;
    expect(pill.textContent).toBe(t('chat.side'));
    expect(pill.title).toBe(t('chat.sideOfHint', { title: 'Fix the build' }));
    await act(async () => pill.click());
    await tick();
    // The origin's pane (a tab of the workspace) is the focused one.
    expect(L.focusedPane(hub.layout('m')!)).toBe(L.viewKey(view(B).id));
    // Its origin gone, the pill leads nowhere.
    await act(async () => applyStates('m', [st(A, { title: 'why?', sideOf: B })], true));
    expect(q('.pane-header button[data-chat-side]')).toBeNull();
    expect(q('.pane-header span[data-chat-side]')!.title).toBe(t('chat.sideOfGone'));
  });

  it('names the agent, the chat, its directory and state, and draws the conversation', async () => {
    chats.chat(A, { kind: 'claude', title: 'Fix the build', cwd: '/home/u/proj', state: 'idle', capabilities: { images: true } }, [
      { seq: 1, t: 'user', content: [{ type: 'text', text: 'Why does it fail?' }] },
      {
        seq: 2,
        t: 'update',
        item: 'm1',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'A missing import.' } },
      },
    ]);
    await pane(view(A));
    expect(q('.chat-head')).toBeNull();
    expect(qa('.pane-header')).toHaveLength(1);
    expect(qa('.pane-header .dot')).toHaveLength(1);
    expect(qa('.pane-header .pane-kind')).toHaveLength(1);
    expect(q('.pane-header .chat-agent')!.textContent).toBe('Claude Code');
    expect(q('.pane-header [data-chat-title]')!.textContent).toBe('Fix the build');
    expect(q('.pane-header [data-chat-cwd]')!.textContent).toBe('~/proj');
    expect(q('.pane-header .chat-state')!.textContent).toBe(t('chat.state.idle'));
    expect(q('.pane-header [data-chat-action="fork"]')).not.toBeNull();
    expect(q('.pane-header .pane-actions')).not.toBeNull();
    await vi.waitFor(async () => {
      await tick();
      expect(host.textContent).toContain('A missing import.');
    });
    expect(host.textContent).toContain('Why does it fail?');
    expect(q<HTMLTextAreaElement>('textarea')!.disabled).toBe(false);
    // The state follows the chat's events.
    await act(async () => chats.event(A, { seq: 3, t: 'state', state: 'working' }));
    expect(q('.pane-header .chat-state')!.textContent).toBe(t('chat.state.working'));
  });

  it('passes machine and cwd to unified Markdown so relative images and HTML render safely in Chat', async () => {
    chats.chat(A, { kind: 'claude', title: 'Plots', cwd: '/home/u/proj', state: 'idle' }, [
      {
        seq: 1,
        t: 'update',
        item: 'm1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: '<!-- hidden --><img src="./chart.png" alt="Chart" width="180"><script>alert(1)</script>',
          },
        },
      },
    ]);
    await pane(view(A));
    await vi.waitFor(async () => {
      await tick();
      expect(q('.conv-agent img')).not.toBeNull();
    });
    const img = q<HTMLImageElement>('.conv-agent img')!;
    // Read through the media cache (MachineImage): its object URL.
    await vi.waitFor(() => expect(img.getAttribute('src')).toMatch(/^blob:/));
    expect(img.getAttribute('width')).toBe('180');
    expect(host.textContent).not.toContain('hidden');
    expect(q('.conv-agent script')).toBeNull();
  });

  it('renames the chat in place', async () => {
    chats.chat(A, { kind: 'claude', title: 'Old', state: 'idle' });
    await pane(view(A));
    await act(async () => q('[data-chat-title]')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    const input = q<HTMLInputElement>('.chat-title-edit')!;
    expect(input.value).toBe('Old');
    input.value = 'New name';
    await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    await tick();
    expect(chats.ops('command').map((c) => c.cmd)).toEqual([{ op: 'rename', title: 'New name' }]);
    expect(q('.chat-title-edit')).toBeNull();
    // From the pane's menu too.
    await act(async () => useChatUi.setState({ renaming: `m\n${view(A).id}` }));
    expect(q('.chat-title-edit')).not.toBeNull();
  });

  it('keeps the chat’s title in its leaf, for its header and tab', async () => {
    chats.chat(B, { kind: 'claude', title: 'Named', state: 'idle' });
    await pane(view(B));
    await tick();
    const leaf = () => hub.layout('m')!.workspaces[0].tabs[1].root as L.PluginLeaf;
    expect(leaf().view.title).toBe('Named');
    expect(chatPlugin.paneViews!.chat.title('m', leaf().view)).toBe('Named');
    expect(chatPlugin.paneViews!.chat.title('m', { ...view(A), title: 'Kept' })).toBe('Kept');
  });

  it('shows a rename on the chat’s tab at once, whichever of the host’s info and states comes first', async () => {
    chats.chat(B, { kind: 'claude', title: 'Old', state: 'idle' });
    applyStates('m', [st(B, { title: 'Old' })], false);
    await act(async () => root.render(createElement(Workspace)));
    await tick();
    const label = () => qa('.tab[role="tab"]')[1].querySelector('.tab-label')?.textContent;
    expect(label()).toBe('Old');
    // In a tab not shown (its pane not drawn), from the states.
    chats.chat(B, { kind: 'claude', title: 'Renamed', state: 'idle' });
    await act(async () => applyStates('m', [st(B, { title: 'Renamed' })], false));
    expect(label()).toBe('Renamed');
    // Shown, from the info event of its attached chat, before the states.
    await act(async () => hub.model.mutate('m', (l) => L.selectTab(l, 'w1w1w1w1', 1)));
    await vi.waitFor(async () => {
      await tick();
      expect(q('.pane-header [data-chat-title]')?.textContent).toBe('Renamed');
    });
    await act(async () => chats.event(B, { seq: 2, t: 'info', chat: { id: B, kind: 'claude', title: 'From the header', state: 'idle' } }));
    await tick();
    expect(q('.pane-header [data-chat-title]')!.textContent).toBe('From the header');
    expect(label()).toBe('From the header');
  });

  it('offers full access as the machine’s setting allows, and trusts the chat’s folder', async () => {
    const modes = {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      currentValue: 'default',
      options: [
        { value: 'default', name: 'Default' },
        { value: 'yolo', name: 'YOLO', full: true },
      ],
    };
    chats.chat(A, { kind: 'kimi', title: 'T', cwd: '/home/u/proj', state: 'idle', config: [modes] }, [
      { seq: 1, t: 'notice', method: CHAT_NOTICES.untrustedFolder, params: { cwd: '/home/u/proj' } },
    ]);
    await pane(view(A, { agent: 'kimi' }));
    const modeBtn = () => q<HTMLButtonElement>('button.conv-select[data-config="mode"]')!;
    await vi.waitFor(() => expect(modeBtn()).toBeTruthy());
    await act(async () => modeBtn().click());
    const yolo = () => document.body.querySelector<HTMLElement>('.conv-select-menu[data-config="mode"] [data-value="yolo"]')!;
    await vi.waitFor(() => expect(yolo()?.getAttribute('aria-disabled')).toBe('true'));
    expect(yolo().textContent).toBe(t('conversation.config.fullOff', { name: 'YOLO' }));
    await act(async () =>
      useSettings.setState({ values: { 'chat.allowFullAccess': { value: false, source: 'global', machines: { m: true } } } }),
    );
    expect(yolo().getAttribute('aria-disabled')).toBeNull();
    await act(async () => modeBtn().click());
    const trust = qa('.conv-notice button').find((b) => b.textContent === t('conversation.notice.trust'))!;
    await act(async () => trust.click());
    await tick();
    expect(calls.filter((c) => c.method === 'POST').map((c) => c.url)).toEqual([
      `/api/m/m/p/chat/trust?cwd=${encodeURIComponent('/home/u/proj')}`,
    ]);
    expect(q('.conv-notice-text')!.textContent).toBe(t('conversation.notice.trusted'));
    // And taken back from the same notice.
    const untrust = qa('.conv-notice button').find((b) => b.textContent === t('conversation.notice.untrust'))!;
    await act(async () => untrust.click());
    await tick();
    expect(calls.filter((c) => c.method === 'POST').map((c) => c.url)).toEqual([
      `/api/m/m/p/chat/trust?cwd=${encodeURIComponent('/home/u/proj')}`,
      `/api/m/m/p/chat/untrust?cwd=${encodeURIComponent('/home/u/proj')}`,
    ]);
    expect(q('.conv-notice-text')!.textContent).toBe(t('conversation.notice.untrustedFolder'));
  });

  it('compacts immediately by default and shows focus instructions when chat.compactOptions is enabled', async () => {
    chats.chat(A, {
      kind: 'claude',
      title: 'T',
      cwd: '/home/u/proj',
      state: 'idle',
      capabilities: { compact: true },
      usage: { used: 50_000, size: 200_000 },
    });
    await pane(view(A));
    const ring = () => q<HTMLButtonElement>('[data-compact]')!;
    await vi.waitFor(() => expect(ring()).toBeTruthy());

    // Default (chat.compactOptions off): clicking ring pins details + link; clicking link sends compact directly.
    await act(async () => ring().click());
    expect(document.body.querySelector('.conv-compact-input')).toBeNull();
    await act(async () => document.body.querySelector<HTMLButtonElement>('.conv-ctx-compact-link')!.click());
    await tick();
    expect(chats.ops('command').map((c) => c.cmd)).toEqual([{ op: 'compact' }]);

    // Enabling chat.compactOptions restores the focus-instructions input and confirmation.
    await act(async () => {
      useSettings.setState({ values: { 'chat.compactOptions': { value: true, source: 'global' } } });
    });
    await act(async () => ring().click());
    const input = document.body.querySelector<HTMLInputElement>('.conv-compact-input')!;
    expect(input).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'keep decisions');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => document.body.querySelector<HTMLButtonElement>('.conv-compact-actions .primary')!.click());
    await tick();
    expect(chats.ops('command').map((c) => c.cmd)).toEqual([{ op: 'compact' }, { op: 'compact', instructions: 'keep decisions' }]);
  });

  it('draws the messages’ minimap unless chat.minimap is off', async () => {
    chats.chat(A, { kind: 'claude', title: 'T', cwd: '/home/u/proj', state: 'idle' }, [
      { seq: 1, t: 'user', content: [{ type: 'text', text: 'Why does it fail?' }] },
      {
        seq: 2,
        t: 'update',
        item: 'm1',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'A missing import.' } },
      },
    ]);
    await pane(view(A));
    await vi.waitFor(async () => {
      await tick();
      expect(qa('.conv-minimap-mark').map((m) => m.getAttribute('data-role'))).toEqual(['user', 'agent']);
    });
    await act(async () => {
      useSettings.setState({ values: { 'chat.minimap': { value: false, source: 'global' } } });
    });
    expect(q('.conv-minimap')).toBeNull();
  });

  it('is read-only on a read-only page', async () => {
    useStore.getState().setViewOnly(true);
    chats.chat(A, { kind: 'claude', title: 'T', state: 'idle' });
    await pane(view(A));
    await act(async () => q('[data-chat-title]')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    expect(q('.chat-title-edit')).toBeNull();
    expect(q('.chat-action-rewind')).toBeNull();
    expect(q('[data-chat-action="fork"]')).toBeNull();
    expect(q('[data-chat-action="switch"]')).toBeNull();
    expect(q('[data-chat-action="export"]')).not.toBeNull();
    await vi.waitFor(() => expect(q<HTMLTextAreaElement>('textarea')?.disabled).toBe(true));
  });

  it('disables header Fork, Switch Agent, and Rewind buttons while a turn is working', async () => {
    chats.chat(A, { kind: 'claude', title: 'Busy', state: 'working' });
    await pane(view(A));
    expect(q<HTMLButtonElement>('.chat-action-rewind')?.disabled).toBe(true);
    expect(q<HTMLButtonElement>('[data-chat-action="fork"]')?.disabled).toBe(true);
    expect(q<HTMLButtonElement>('[data-chat-action="switch"]')?.disabled).toBe(true);
    // Export stays enabled even while working.
    expect(q<HTMLButtonElement>('[data-chat-action="export"]')?.disabled).toBe(false);
  });

  it('forks, switches agent, and exports Markdown from the header actions', async () => {
    const E = 'c00000000000000e5';
    const F = 'c00000000000000f6';
    const downloads: Array<{ name: string; text: string }> = [];
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const blobs = new Map<string, Blob>();
    URL.createObjectURL = vi.fn((obj: Blob | MediaSource) => {
      const u = `blob:test/${blobs.size}`;
      if (obj instanceof Blob) blobs.set(u, obj);
      return u;
    });
    URL.revokeObjectURL = vi.fn();
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      const b = blobs.get(this.href);
      void b?.text().then((text) => downloads.push({ name: this.download, text }));
    });
    try {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init?: RequestInit) => {
          const method = init?.method ?? 'GET';
          calls.push({ url: String(url), method });
          if (String(url) === '/api/m/m/p/chat/agents') {
            return new Response(
              JSON.stringify({
                agents: [
                  { kind: 'claude', available: true },
                  { kind: 'codex', available: true },
                ],
              }),
              { status: 200 },
            );
          }
          if (String(url) === '/api/m/m/p/chat/fork' && method === 'POST') {
            return new Response(JSON.stringify({ chat: st(E, { kind: 'claude', title: 'Forked' }) }), { status: 200 });
          }
          if (String(url) === '/api/m/m/p/chat/switch' && method === 'POST') {
            return new Response(JSON.stringify({ chat: st(F, { kind: 'codex', title: 'Switched' }) }), { status: 200 });
          }
          if (String(url) === `/api/m/m/p/chat/export?chat=${A}` && method === 'GET') {
            return new Response(JSON.stringify({ markdown: '# Conversation Handoff\n\n### User\n\nHello' }), { status: 200 });
          }
          if (String(url) === `/api/m/m/p/chat/export?chat=${A}&format=json` && method === 'GET') {
            return new Response(JSON.stringify({ format: 'json', data: { version: 1, chat: { id: A }, events: [] } }), { status: 200 });
          }
          return new Response('{}', { status: 200 });
        }),
      );
      chats.chat(
        A,
        { kind: 'claude', title: 'Orig / Spec', cwd: '/home/u/proj', state: 'idle', capabilities: { fork: true, rewind: true } },
        [
          { seq: 1, t: 'user', content: [{ type: 'text', text: 'First prompt' }] },
          { seq: 2, t: 'user', content: [{ type: 'text', text: 'Second prompt' }] },
        ],
      );
      await pane(view(A));
      // Rewind header button lists user turns newest-first and opens inline rewind confirmation.
      await act(async () => q<HTMLButtonElement>('.chat-action-rewind')!.click());
      const rewindEntries = useMenu.getState().menu?.entries ?? [];
      expect(rewindEntries.filter(isItem).map((e) => e.label)).toEqual(['#2 · Second prompt', '#1 · First prompt']);
      await act(async () => {
        const firstTurn = rewindEntries.find((e) => isItem(e) && e.label === '#1 · First prompt');
        if (firstTurn && isItem(firstTurn)) firstTurn.run?.();
      });
      await tick();
      expect(q('[data-edit="rewind"]')).not.toBeNull();

      await act(async () => q<HTMLButtonElement>('[data-chat-action="fork"]')!.click());
      await tick();
      expect(calls.some((c) => c.method === 'POST' && c.url === '/api/m/m/p/chat/fork')).toBe(true);
      expect(useChats.getState().states.m?.[E]?.title).toBe('Forked');

      await act(async () => q<HTMLButtonElement>('[data-chat-action="switch"]')!.click());
      const switchEntries = useMenu.getState().menu?.entries ?? [];
      expect(switchEntries.some((e) => isItem(e) && e.label === t('chat.handoff.budget') && !!e.submenu?.length)).toBe(true);
      const codexItem = switchEntries.find((e) => isItem(e) && e.label === 'Codex');
      expect(codexItem && isItem(codexItem)).toBe(true);
      await act(async () => {
        if (codexItem && isItem(codexItem)) codexItem.run?.();
      });
      await tick();
      expect(calls.some((c) => c.method === 'POST' && c.url === '/api/m/m/p/chat/switch')).toBe(true);
      expect(useChats.getState().states.m?.[F]?.kind).toBe('codex');

      // Export opens dropdown with Markdown, Raw JSON, and Digest Budget submenu.
      await act(async () => q<HTMLButtonElement>('[data-chat-action="export"]')!.click());
      const exportEntries = useMenu.getState().menu?.entries ?? [];
      const mdItem = exportEntries.find((e) => isItem(e) && e.label === t('chat.export.markdown'));
      const jsonItem = exportEntries.find((e) => isItem(e) && e.label === t('chat.export.json'));
      expect(mdItem && isItem(mdItem)).toBe(true);
      expect(jsonItem && isItem(jsonItem)).toBe(true);
      expect(exportEntries.some((e) => isItem(e) && e.label === t('chat.handoff.budget') && !!e.submenu?.length)).toBe(true);
      await act(async () => {
        if (mdItem && isItem(mdItem)) mdItem.run?.();
      });
      await tick();
      expect(calls.some((c) => c.method === 'GET' && c.url === `/api/m/m/p/chat/export?chat=${A}`)).toBe(true);
      await vi.waitFor(() => expect(downloads).toHaveLength(1));
      expect(downloads[0]).toEqual({
        name: `Orig-Spec-${A.slice(0, 8)}.md`,
        text: '# Conversation Handoff\n\n### User\n\nHello',
      });

      await act(async () => {
        if (jsonItem && isItem(jsonItem)) jsonItem.run?.();
      });
      await tick();
      expect(calls.some((c) => c.method === 'GET' && c.url === `/api/m/m/p/chat/export?chat=${A}&format=json`)).toBe(true);
      await vi.waitFor(() => expect(downloads).toHaveLength(2));
      expect(downloads[1].name).toBe(`Orig-Spec-${A.slice(0, 8)}.json`);
      expect(JSON.parse(downloads[1].text)).toEqual({ version: 1, chat: { id: A }, events: [] });

      // ACP chat without native rewind/fork (agy): header rewind shows unsupported notice,
      // and header fork warns via confirmDialog that the fork is lossy before calling POST /fork.
      chats.chat(
        C,
        { kind: 'agy', title: 'Agy Session', cwd: '/home/u/proj', state: 'idle', capabilities: { fork: false, rewind: false } },
        [{ seq: 1, t: 'user', content: [{ type: 'text', text: 'Hello agy' }] }],
      );
      await pane(view(C, { agent: 'agy' }));
      const agyRewind = q<HTMLButtonElement>('.chat-action-rewind')!;
      expect(agyRewind.classList.contains('is-unsupported')).toBe(true);
      await act(async () => agyRewind.click());
      const agyRewindEntries = useMenu.getState().menu?.entries ?? [];
      expect(agyRewindEntries.filter(isItem).map((e) => [e.label, e.disabled])).toEqual([
        [t('chat.rewindUnsupported', { agent: 'Antigravity' }), true],
      ]);

      const agyFork = q<HTMLButtonElement>('[data-chat-action="fork"]')!;
      expect(agyFork.dataset.lossy).toBe('true');
      calls = [];
      await act(async () => agyFork.click());
      // Waiting for lossy confirmation dialog; POST /fork has not fired yet.
      expect(calls.some((c) => c.url === '/api/m/m/p/chat/fork')).toBe(false);
      const dlg = useDialog.getState().current;
      expect(dlg?.kind).toBe('confirm');
      if (dlg?.kind === 'confirm') {
        expect(dlg.title).toBe(t('chat.forkLossyTitle'));
        expect(dlg.message).toBe(t('chat.forkLossyMessage', { agent: 'Antigravity' }));
        await act(async () => dlg.resolve(true));
      }
      await tick();
      expect(calls.some((c) => c.method === 'POST' && c.url === '/api/m/m/p/chat/fork')).toBe(true);
    } finally {
      clickSpy.mockRestore();
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  it('renders each agent kind’s brand icon in LeafIcon and on custom-named chat tabs', async () => {
    // Also register an Antigravity chat in state so agy resolves before and after make tokens.
    applyStates('m', [st(C, { kind: 'agy' })], false);
    for (const [leafView, colorVar] of [
      [view(A, { agent: 'claude' }), 'var(--usage-claude)'],
      [view(A, { agent: 'codex' }), 'var(--usage-codex)'],
      [view(C, { agent: 'agy' }), 'var(--usage-antigravity)'],
    ] as const) {
      await act(async () => root.render(createElement(LeafIcon, { m: 'm', leaf: { view: leafView }, className: 'tab-kind' })));
      const logo = q<HTMLElement>('.tab-kind.ai-logo');
      expect(logo, String(leafView.agent)).not.toBeNull();
      expect(logo!.style.color, String(leafView.agent)).toBe(colorVar);
    }

    // Custom-named chat tabs in Workspace still render their agent brand icon alongside the custom label.
    const codexView = view(A, { agent: 'codex', title: 'Codex task' });
    const agyView = view(C, { agent: 'agy', title: 'Agy task' });
    chats.chat(A, { kind: 'codex', title: 'Codex task', state: 'idle' });
    chats.chat(C, { kind: 'agy', title: 'Agy task', state: 'idle' });
    await act(async () =>
      hub.model.mutate('m', () => ({
        version: 2,
        workspaces: [
          {
            id: 'w1w1w1w1',
            name: 'one',
            cwd: '/src',
            tabs: [
              { root: { view: codexView }, focused: L.viewKey(codexView.id) },
              { name: 'My Review', root: { view: agyView }, focused: L.viewKey(agyView.id) },
            ],
            selected: 1,
          },
        ],
        selected: 0,
      })),
    );
    await tick();
    await act(async () => root.render(createElement(Workspace)));
    await tick();
    const tabs = qa('.tab[role="tab"]');
    expect(tabs).toHaveLength(2);
    expect(tabs[0].querySelector<HTMLElement>('.tab-kind.ai-logo')?.style.color).toBe('var(--usage-codex)');
    expect(tabs[1].querySelector('.tab-label')?.textContent).toBe('My Review');
    expect(tabs[1].querySelector<HTMLElement>('.tab-kind.ai-logo')?.style.color).toBe('var(--usage-antigravity)');
  });

  it('says that a chat is no more, and offers to close its pane', async () => {
    await pane(view(D));
    await vi.waitFor(async () => {
      await tick();
      expect(q('.chat-banner')?.textContent).toContain(t('chat.gone'));
    });
    expect(q('textarea')).toBeNull();
    expect(q('.chat-state')!.textContent).toBe(t('chat.state.deleted'));
    const useGone = chatPlugin.paneViews!.chat.useGone!;
    function Probe() {
      return createElement('i', null, useGone('m', view(D)) ?? 'there');
    }
    const probeHost = document.createElement('div');
    const probe = createRoot(probeHost);
    await act(async () => probe.render(createElement(Probe)));
    expect(probeHost.textContent).toBe(t('chat.gone'));
    await act(async () => probe.unmount());
  });

  it('says when it is not connected, and what a failed agent wrote', async () => {
    chats.chat(A, { kind: 'codex', state: 'failed', error: { code: 'ended', message: 'exit 1', stderr: 'panic: boom' } });
    await pane(view(A, { agent: 'codex' }));
    expect(q('.chat-state')!.textContent).toBe(t('chat.state.failed'));
    const details = q<HTMLDetailsElement>('.chat-stderr')!;
    expect(details.querySelector('summary')!.textContent).toBe(t('chat.stderr'));
    details.open = true;
    await act(async () => details.dispatchEvent(new Event('toggle')));
    expect(details.querySelector('pre')!.textContent).toBe('panic: boom');
    await act(async () => chats.drop());
    expect(q('.chat-banner')!.textContent).toContain(t('chat.offline'));
    expect(q('.chat-state')!.textContent).toBe(t('chat.state.offline'));
  });

  it('says an attach failed and attaches again now on Retry Now', async () => {
    chats.chat(A, { kind: 'codex', state: 'idle' });
    await pane(view(A, { agent: 'codex' }));
    const sub = chats.ops('attach').at(-1)!.sub;
    await act(async () => chats.push({ t: 'detached', sub, error: { code: 'start_failed', message: 'host did not start' } }));
    await settle();
    const banner = q('.chat-banner.error')!;
    const retry = [...banner.querySelectorAll('button')].find((b) => b.textContent === t('chat.retryNow'))!;
    const before = chats.ops('attach').length;
    await act(async () => retry.click());
    await settle();
    expect(chats.ops('attach').length).toBe(before + 1);
    expect(q('.chat-banner.error')).toBeNull();
  });

  it('says that a leaf names no chat', async () => {
    await pane(view('nope'));
    expect(q('.chat-pane')).toBeNull();
    expect(q('.empty-state')!.textContent).toBe(t('chat.noChat'));
    expect(chats.sockets).toHaveLength(0);
  });

  it('passes machine home and (path, line, col) from ChatPane file links to actions.openPath', async () => {
    const openSpy = vi.spyOn(actions, 'openPath').mockResolvedValue(undefined);
    try {
      chats.chat(A, { kind: 'claude', title: 'Paths', cwd: '/home/u/proj', state: 'idle' }, [
        {
          seq: 1,
          t: 'update',
          item: 'm1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Check `~/notes.md:12:4` and src/app.ts:42:8' },
          },
        },
      ]);
      const v = view(A);
      await pane(v);
      await vi.waitFor(async () => {
        await tick();
        expect(qa('.conv-agent a[data-file-path]')).toHaveLength(2);
      });
      const [homeLink, relLink] = qa('.conv-agent a[data-file-path]');
      await act(async () => void homeLink.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
      expect(openSpy).toHaveBeenLastCalledWith('m', '/home/u/notes.md', { line: 12, col: 4, from: L.viewKey(v.id) });

      await act(async () => void relLink.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
      expect(openSpy).toHaveBeenLastCalledWith('m', '/home/u/proj/src/app.ts', { line: 42, col: 8, from: L.viewKey(v.id) });
    } finally {
      openSpy.mockRestore();
    }
  });

  it('does not steal focus to the composer when user has a text selection or clicked inside .conv-scroll', async () => {
    chats.chat(A, { kind: 'claude', title: 'Focus', cwd: '/home/u/proj', state: 'idle' }, [
      {
        seq: 1,
        t: 'update',
        item: 'm1',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Selectable agent reply text.' } },
      },
    ]);
    await pane(view(A));
    await vi.waitFor(async () => {
      await tick();
      expect(q('.conv-agent p')).not.toBeNull();
    });
    const body = q<HTMLElement>('.chat-body')!;
    const input = q<HTMLTextAreaElement>('textarea.conv-input')!;
    const reply = q<HTMLElement>('.conv-agent p')!;

    // Normal focus on .chat-body redirects to composer textarea.
    await act(async () => body.focus());
    expect(document.activeElement).toBe(input);

    // Non-empty text selection blocks focus redirection to composer.
    // (Use FocusEvent('focusin') because jsdom's HTMLElement.focus() clears selection before firing focus.)
    const range = document.createRange();
    range.selectNodeContents(reply);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    input.blur();
    await act(async () => void body.dispatchEvent(new FocusEvent('focusin', { bubbles: true })));
    expect(document.activeElement).not.toBe(input);
    expect(sel.toString()).toBe('Selectable agent reply text.');
    sel.removeAllRanges();

    // A selection in another pane or plugin panel outside .chat-body does NOT block composer focus.
    const outside = document.createElement('p');
    outside.textContent = 'Other pane selection';
    document.body.appendChild(outside);
    try {
      const outsideRange = document.createRange();
      outsideRange.selectNodeContents(outside);
      sel.addRange(outsideRange);
      await act(async () => void body.dispatchEvent(new FocusEvent('focusin', { bubbles: true })));
      expect(document.activeElement).toBe(input);
    } finally {
      sel.removeAllRanges();
      outside.remove();
    }

    // Pointer-down inside .conv-scroll blocks focus stealing during click/drag.
    input.blur();
    await act(async () => {
      reply.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0, buttons: 1 }));
      body.focus();
    });
    expect(document.activeElement).not.toBe(input);
    await act(async () => {
      window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, button: 0, buttons: 0 }));
    });
    await tick();
    // After pointer release and empty selection, normal focus redirects to composer again.
    body.blur();
    await act(async () => body.focus());
    expect(document.activeElement).toBe(input);
  });
});

describe('the Chats panel', () => {
  // The panel with its header's actions (PanelDef.actions), as the sidebar draws them.
  const panel = () => createElement(Fragment, null, createElement(ChatsActions), createElement(ChatsPanel));
  const rows = () => qa('[data-chat] .ui-row-title .ellipsis').map((e) => e.textContent);

  it('lists the chats that need the user first, then those working, then the latest', async () => {
    applyStates(
      'm',
      [
        st(A, { title: 'old idle', updated: '2026-11-20T00:00:00Z' }),
        st(B, { title: 'working', status: 'working', state: 'working' }),
        st(C, { title: 'blocked', status: 'blocked', state: 'waiting', updated: '2026-01-01T00:00:00Z' }),
        st(D, { title: 'new closed', state: 'closed', updated: '2026-11-22T11:00:00Z' }),
        st('c00000000000000e5', { title: 'done', status: 'done' }),
      ],
      true,
    );
    expect(panelOrder(Object.values(useChats.getState().states.m)).map((s) => s.title)).toEqual([
      'blocked',
      'done',
      'working',
      'new closed',
      'old idle',
    ]);
    await act(async () => root.render(panel()));
    expect(rows()).toEqual(['blocked', 'done', 'working', 'new closed', 'old idle']);
    expect(qa('[data-chat] .ui-badge').map((e) => e.textContent)).toEqual([t('chat.state.waiting'), t('chat.state.closed')]);
  });

  it('shows a chat: its pane, else a new tab of it', async () => {
    applyStates('m', [st(A, { title: 'no pane', kind: 'codex' }), st(B, { title: 'in a pane' })], true);
    await act(async () => root.render(panel()));
    const row = (title: string) => qa('[data-chat] .ui-row-main').find((e) => e.textContent?.includes(title))!;
    await act(async () => row('in a pane').click());
    await tick();
    const ws = () => hub.layout('m')!.workspaces[0];
    expect(ws().selected).toBe(1);
    expect(ws().tabs).toHaveLength(2);
    await act(async () => row('no pane').click());
    await tick();
    expect(ws().tabs).toHaveLength(3);
    expect((ws().tabs[2].root as L.PluginLeaf).view).toMatchObject({ plugin: 'chat', kind: 'chat', chat: A, agent: 'codex' });
  });

  it('closes, archives and restores chats with a bottom-left toast, not on a read-only page', async () => {
    useStore.setState({ toasts: [] });
    applyStates('m', [st(A, { title: 'one' }), st(B, { title: 'two', state: 'closed' })], true);
    await act(async () => root.render(panel()));
    expect(qa(`[aria-label="${t('chat.closeNamed', { title: 'two' })}"]`)).toHaveLength(0);
    // The closed status label lives inside the row's open button while actions are a flex sibling (no overlap).
    const closedRow = qa('[data-chat]').find((r) => r.textContent?.includes('two'))!;
    expect(closedRow.querySelector('.ui-row-main .ui-badge')?.textContent).toBe(t('chat.state.closed'));
    expect(closedRow.querySelector('.ui-row-main .ui-row-actions')).toBeNull();
    expect(closedRow.querySelector(':scope > .ui-row-actions')).not.toBeNull();
    await act(async () => q<HTMLButtonElement>(`[aria-label="${t('chat.closeNamed', { title: 'one' })}"]`)!.click());
    await tick();
    expect(calls.filter((c) => c.method === 'POST').map((c) => c.url)).toEqual([`/api/m/m/p/chat/close?chat=${A}`]);
    const archiveBtn = q<HTMLButtonElement>(`[aria-label="${t('chat.archiveNamed', { title: 'two' })}"]`)!;
    expect(archiveBtn.title).toBe(t('chat.archive'));
    await act(async () => archiveBtn.click());
    await tick();
    expect(useDialog.getState().current).toBeUndefined();
    // Archived, not deleted: the chat is kept, listed apart and folded.
    expect(calls.filter((c) => c.method === 'DELETE')).toEqual([]);
    expect(calls.filter((c) => c.method === 'POST').map((c) => c.url)).toContain(`/api/m/m/p/chat/archive?chat=${B}`);
    expect(rows()).toEqual(['one']);
    expect(useStore.getState().toasts.at(-1)).toMatchObject({
      msg: t('chat.archived', { title: 'two' }),
      action: { label: t('chat.restore'), ttl: 4000 },
      position: 'bottom-left',
    });
    const toggle = q<HTMLButtonElement>('.chat-archived-toggle')!;
    expect(toggle.textContent).toBe(t('chat.panel.archived', { n: 1 }));
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    await act(async () => toggle.click());
    expect(rows()).toEqual(['one', 'two']);
    expect(q(`[aria-label="${t('chat.archiveNamed', { title: 'two' })}"]`)).toBeNull();
    expect(q(`[aria-label="${t('chat.deleteNamed', { title: 'two' })}"]`)).not.toBeNull();
    await act(async () => q<HTMLButtonElement>(`[aria-label="${t('chat.restoreNamed', { title: 'two' })}"]`)!.click());
    await tick();
    expect(calls.filter((c) => c.method === 'POST').map((c) => c.url)).toContain(`/api/m/m/p/chat/unarchive?chat=${B}`);
    expect(q('.chat-archived')).toBeNull();
    expect(rows()).toEqual(['one', 'two']);
    // The settings button opens the chats' page in the shown machine's scope,
    // where its chat host and trusted folders are.
    await act(async () => q<HTMLButtonElement>(`[aria-label="${t('chat.manage.open')}"]`)!.click());
    expect(useStore.getState().settingsTab).toEqual({ view: { page: 'chat', machine: 'm' }, active: true });
    useStore.getState().openSettings(false);
    await act(async () => useStore.getState().setViewOnly(true));
    expect(qa('[data-chat] .ui-row-actions')).toHaveLength(0);
    expect(q(`[aria-label="${t('chat.new')}"]`)).toBeNull();
  });

  it('selects chats with Ctrl and Shift without showing them, and acts on them all from the bar, the menu and Delete', async () => {
    useStore.setState({ toasts: [] });
    applyStates(
      'm',
      [
        st(A, { title: 'one', updated: '2026-11-22T10:04:00Z' }),
        st(B, { title: 'two', updated: '2026-11-22T10:03:00Z', state: 'closed' }),
        st(C, { title: 'three', updated: '2026-11-22T10:02:00Z' }),
        st(D, { title: 'four', updated: '2026-11-22T10:01:00Z' }),
      ],
      true,
    );
    await act(async () => root.render(createElement(Fragment, null, panel(), createElement(ContextMenu))));
    const main = (title: string) => qa('[data-chat] .ui-row-main').find((e) => e.textContent?.includes(title))!;
    const picked = () => qa('[data-chat].picked').map((e) => e.querySelector('.ellipsis')!.textContent);
    const click = (el: Element, o: MouseEventInit = {}) =>
      act(async () => void el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...o })));
    const tabsBefore = hub.layout('m')!.workspaces[0].tabs.length;
    // jsdom is no Mac: Ctrl toggles a row; Shift takes the rows from the last one clicked.
    await click(main('one'), { ctrlKey: true });
    await click(main('three'), { shiftKey: true });
    expect(picked()).toEqual(['one', 'two', 'three']);
    await tick();
    expect(hub.layout('m')!.workspaces[0].tabs).toHaveLength(tabsBefore);
    expect(q('[role="listbox"]')!.getAttribute('aria-multiselectable')).toBe('true');
    // The bar counts them; Close counts only the chats whose agent runs.
    const bar = q('.ui-selection-bar')!;
    expect(bar.textContent).toContain(t('ui.selection.count', { n: 3 }));
    const barButton = (label: string) => [...bar.querySelectorAll('button')].find((b) => b.textContent === label);
    expect(barButton(t('chat.closeN', { n: 2 }))).toBeDefined();
    // The rows' own buttons are the bar's while several are selected.
    expect(qa('[data-chat].picked .ui-row-actions')).toHaveLength(0);
    // A right click on one of them: the menu of all three.
    await act(
      async () =>
        void main('two').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })),
    );
    const labels = () => (useMenu.getState().menu?.entries ?? []).filter(isItem).map((e) => e.label);
    expect(labels()).toEqual([
      t('chat.openN', { n: 3 }),
      t('chat.exportN', { n: 3 }),
      t('chat.closeN', { n: 2 }),
      t('chat.archiveN', { n: 3 }),
      t('chat.deleteN', { n: 3 }),
    ]);
    closeMenu(false);
    // A right click outside the selection: that chat's menu, and the selection ends.
    await act(
      async () =>
        void main('four').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })),
    );
    expect(labels()).toEqual([t('chat.open'), t('chat.rename'), t('chat.export'), t('chat.close'), t('chat.archive'), t('chat.delete')]);
    closeMenu(false);
    expect(picked()).toEqual([]);
    // Archiving several: no question, one toast that restores them all.
    await click(main('three'), { ctrlKey: true });
    await click(main('four'), { ctrlKey: true });
    calls.length = 0;
    await act(async () => barButton2(t('chat.archiveN', { n: 2 })).click());
    await tick();
    expect(useDialog.getState().current).toBeUndefined();
    expect(calls.map((c) => c.url).sort()).toEqual([`/api/m/m/p/chat/archive?chat=${C}`, `/api/m/m/p/chat/archive?chat=${D}`]);
    expect(rows()).toEqual(['one', 'two']);
    const toast = useStore.getState().toasts.at(-1)!;
    expect(toast).toMatchObject({ msg: t('chat.archivedN', { n: 2 }), action: { label: t('chat.restoreAll') }, position: 'bottom-left' });
    calls.length = 0;
    await act(async () => toast.action!.run());
    await tick();
    expect(calls.map((c) => c.url).sort()).toEqual([`/api/m/m/p/chat/unarchive?chat=${C}`, `/api/m/m/p/chat/unarchive?chat=${D}`]);
    expect(rows()).toEqual(['one', 'two', 'three', 'four']);
    // Deleting several asks once, naming how many and what goes.
    await click(main('one'), { ctrlKey: true });
    await click(main('two'), { ctrlKey: true });
    calls.length = 0;
    await act(async () => barButton2(t('chat.deleteN', { n: 2 })).click());
    const asked = useDialog.getState().current!;
    expect(asked).toMatchObject({
      kind: 'confirm',
      title: t('chat.deleteN.title', { n: 2 }),
      confirm: t('chat.deleteN.confirm', { n: 2 }),
      danger: true,
    });
    expect((asked as { message: string }).message).toContain('“one”');
    expect(calls).toEqual([]);
    await act(async () => (asked as { resolve(v: boolean): void }).resolve(true));
    await tick();
    expect(
      calls
        .filter((c) => c.method === 'DELETE')
        .map((c) => c.url)
        .sort(),
    ).toEqual([`/api/m/m/p/chat/chat?chat=${A}`, `/api/m/m/p/chat/chat?chat=${B}`]);
    expect(rows()).toEqual(['three', 'four']);
    // Escape clears; Delete on the selection archives chats in use.
    await click(main('three'), { ctrlKey: true });
    await click(main('four'), { ctrlKey: true });
    const list = q('[role="listbox"]')!;
    await act(async () => void list.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    expect(picked()).toEqual([]);

    function barButton2(label: string): HTMLButtonElement {
      return [...q('.ui-selection-bar')!.querySelectorAll('button')].find((b) => b.textContent === label)!;
    }
  });

  it('exports the selected chats as one zip, also on a read-only page, saying those it could not', async () => {
    useStore.setState({ toasts: [], viewOnly: true });
    applyStates(
      'm',
      [
        st(A, { title: 'one', updated: '2026-11-22T10:04:00Z' }),
        st(B, { title: 'two', updated: '2026-11-22T10:03:00Z' }),
        st(C, { title: 'three', updated: '2026-11-22T10:02:00Z' }),
      ],
      true,
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const chat = new URL(String(url), 'http://x').searchParams.get('chat');
        if (chat === C) return new Response(JSON.stringify({ error: 'gone' }), { status: 404 });
        return new Response(JSON.stringify({ markdown: `# chat ${chat}` }), { status: 200 });
      }),
    );
    const saved: Array<{ name: string; bytes: Uint8Array }> = [];
    const blobs = new Map<string, Blob>();
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((b: Blob | MediaSource) => {
      const u = `blob:test/${blobs.size}`;
      blobs.set(u, b as Blob);
      return u;
    });
    URL.revokeObjectURL = vi.fn();
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      const b = blobs.get(this.href)!;
      void b.arrayBuffer().then((buf) => saved.push({ name: this.download, bytes: new Uint8Array(buf) }));
    });
    try {
      await act(async () => root.render(createElement(Fragment, null, panel(), createElement(ContextMenu))));
      const main = (title: string) => qa('[data-chat] .ui-row-main').find((e) => e.textContent?.includes(title))!;
      for (const title of ['one', 'two', 'three'])
        await act(async () => void main(title).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true })));
      const bar = q('.ui-selection-bar')!;
      // A read-only page has Export alone.
      expect([...bar.querySelectorAll('button')].map((b) => b.textContent).filter((l) => l !== t('ui.selection.clear'))).toContain(
        t('chat.exportN', { n: 3 }),
      );
      const exp = [...bar.querySelectorAll('button')].find((b) => b.textContent === t('chat.exportN', { n: 3 }))!;
      await act(async () => void exp.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })));
      const md = (useMenu.getState().menu?.entries ?? []).filter(isItem).find((e) => e.label === t('chat.export.markdown'))!;
      await act(async () => md.run!());
      await tick();
      await tick();
      expect(saved.map((x) => x.name)).toEqual([expect.stringMatching(/^chats-\d{4}-\d{2}-\d{2}-md\.zip$/)]);
      const text = new TextDecoder().decode(saved[0].bytes);
      expect(text).toContain(`one-${A.slice(0, 8)}.md`);
      expect(text).toContain(`# chat ${B}`);
      expect(text).not.toContain(`three-${C.slice(0, 8)}`);
      expect(useStore.getState().toasts.at(-1)!.msg).toContain(t('ui.batch.failed', { failed: 1, n: 3, error: '' }).slice(0, 8));
    } finally {
      clickSpy.mockRestore();
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
      useStore.setState({ viewOnly: false });
    }
  });

  it('renames a chat in its row: a double click on the title, F2 or the menu; Escape and an emptied field cancel', async () => {
    const renamed: string[] = [];
    const source = await import('../plugins/chat/source');
    const spy = vi.spyOn(source, 'withSource').mockImplementation(async (_m, _chat, run) => {
      await run({ rename: async (title: string) => void renamed.push(title) } as never);
      return undefined as never;
    });
    applyStates('m', [st(A, { title: 'one' }), st(B, { title: 'two' })], true);
    await act(async () => root.render(panel()));
    const title = (text: string) => qa('[data-chat] .ui-row-title .ellipsis').find((e) => e.textContent === text)!;
    const field = () => q<HTMLInputElement>('[data-chat] input.inline-edit');
    const type = (v: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field()!, v);
        field()!.dispatchEvent(new Event('input', { bubbles: true }));
      });
    const key = (el: Element, k: string, o: KeyboardEventInit = {}) =>
      act(async () => void el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...o })));
    // With Shift it is two selection clicks, not a rename.
    await act(async () => void title('one').dispatchEvent(new MouseEvent('dblclick', { bubbles: true, shiftKey: true })));
    expect(field()).toBeNull();
    await act(async () => void title('one').dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    expect(field()!.value).toBe('one');
    expect(document.activeElement).toBe(field());
    // An input method's Enter is its own.
    await type('uno');
    await key(field()!, 'Enter', { isComposing: true });
    expect(field()).not.toBeNull();
    await key(field()!, 'Enter');
    await tick();
    expect(field()).toBeNull();
    expect(renamed).toEqual(['uno']);
    // F2 on a row; Escape cancels; an emptied field keeps the title.
    const main = qa('[data-chat] .ui-row-main').find((e) => e.textContent?.includes('two'))!;
    await key(main, 'F2');
    expect(field()!.value).toBe('two');
    await type('x');
    await key(field()!, 'Escape');
    expect(field()).toBeNull();
    await key(
      qa('[data-chat] .ui-row-main').find((e) => e.textContent?.includes('two'))!,
      'F2',
    );
    await type('   ');
    await act(async () => field()!.blur());
    await tick();
    expect(renamed).toEqual(['uno']);
    // Not on a read-only page.
    await act(async () => useStore.getState().setViewOnly(true));
    await act(async () => void title('two').dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    expect(field()).toBeNull();
    spy.mockRestore();
  });

  it('says a chat host of another build, reminds of it once when no chat runs, and restarts it', async () => {
    useStore.setState({ toasts: [] });
    resetHostReminders();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        calls.push({ url: String(url), method });
        // The old host is gone once asked to end.
        if (String(url) === '/api/m/m/p/chat/agents' && method === 'GET')
          return new Response('{"error":"not_running","message":"no chat host"}', { status: 409 });
        return new Response('{}', { status: 200 });
      }),
    );
    const version = 'v0.5.0-3-gabc-dirty.1700000001';
    applyStates('m', [st(A, { title: 'one', status: 'working', state: 'working' })], true);
    useChats.setState({ hosts: { m: { version, outdated: true } } });
    watchHosts();
    await act(async () => root.render(panel()));
    expect(q('.chat-host-outdated span')!.textContent).toBe(t('chat.host.outdatedBanner', { version }));
    const restart = q<HTMLButtonElement>('.chat-host-outdated button')!;
    expect(restart.textContent).toBe(t('chat.host.restart'));
    expect(restart.disabled).toBe(true);
    const said = () => useStore.getState().toasts.filter((x) => x.msg === t('chat.host.outdated', { machine: machineLabel('m'), version }));
    // A chat works: not said yet.
    expect(said()).toHaveLength(0);
    await act(async () => applyStates('m', [st(A, { title: 'one', status: 'done', state: 'idle' })], false));
    expect(said()).toHaveLength(1);
    expect(said()[0].action?.label).toBe(t('chat.host.restart'));
    await act(async () => applyStates('m', [st(A, { title: 'one', state: 'idle' })], false));
    expect(said()).toHaveLength(1);

    expect(restart.disabled).toBe(false);
    const before = calls.length;
    await act(async () => restart.click());
    await vi.waitFor(() => expect(q('.chat-host-outdated')).toBeNull());
    // Asked to end, looked for until gone, then this build's started.
    expect(calls.slice(before).map((c) => `${c.method} ${c.url}`)).toEqual([
      'POST /api/m/m/p/chat/host/stop',
      'GET /api/m/m/p/chat/agents',
      'POST /api/m/m/p/chat/agents',
    ]);
    expect(useStore.getState().toasts.at(-1)?.msg).toBe(t('chat.host.restarted', { machine: machineLabel('m') }));
    resetHostReminders();
  });

  it('says when the machine is not connected or has no chats', async () => {
    useChats.setState({ full: { m: true }, states: { m: {} } });
    await act(async () => root.render(panel()));
    expect(host.textContent).toContain(t('chat.panel.none'));
    await act(async () =>
      useStore.getState().setMachines([{ id: 'm', label: 'box', kind: 'ssh', status: 'connecting' } as unknown as MachineState]),
    );
    expect(host.textContent).toContain(t('chat.panel.offline'));
  });
});

describe('the status bar’s chat usage', () => {
  it('shows the focused chat’s cost and context without duplicating rate limits', async () => {
    const usage = {
      used: 37_000,
      size: 100_000,
      cost: { amount: 0.5, currency: 'USD' },
      limits: [
        { id: 'week', label: 'week', usedPercent: 20 },
        { id: '5h', windowMinutes: 300, usedPercent: 80 },
      ],
    };
    await act(async () => root.render(createElement(ChatUsageItem)));
    expect(host.textContent).toBe('');
    useChats.setState({ live: { [liveKey('m', B)]: { link: 'attached', usage } } });
    // The chat's tab is shown and its pane focused.
    await act(async () => hub.model.mutate('m', (l) => L.selectTab(l, 'w1w1w1w1', 1)));
    await tick();
    const item = q('.chat-usage-item')!;
    expect(Array.from(item.querySelectorAll('[data-usage-part]')).map((e) => e.textContent)).toEqual([
      '$0.50',
      t('chat.usage.context', { pct: 37 }),
    ]);
    expect(item.className).not.toContain('warn');
    // Only limits (no cost/context): renders nothing (AI Usage plugin displays quotas).
    await act(async () => {
      useChats.setState({ live: { [liveKey('m', B)]: { link: 'attached', usage: { used: 0, size: 0, limits: usage.limits } } } });
    });
    expect(q('.chat-usage-item')).toBeNull();
    // Another pane focused: nothing.
    await act(async () => {
      useChats.setState({ live: { [liveKey('m', B)]: { link: 'attached', usage } } });
      hub.model.mutate('m', (l) => L.selectTab(l, 'w1w1w1w1', 0));
    });
    await tick();
    expect(q('.chat-usage-item')).toBeNull();
  });
});
