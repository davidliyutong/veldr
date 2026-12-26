// @vitest-environment jsdom

import { fillInput } from '@workspace/ui/testing/input';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { act } from 'react';
import { withTestRoot } from '@test/teardown';
import { answerConfirm } from '@test/dialog';
import { createRoot } from 'react-dom/client';
// The desktop app's transcript menu, find, links and machines' images.
import '../../../../renderer/src/app/desktopHosts';

vi.mock('../../../../renderer/src/lib/conn', () => ({ conn: { setTheme: () => {}, retry: vi.fn() } }));
vi.mock('@host/terminalView', () => ({ registerTerminalRenderer: () => () => {}, TerminalView: () => null }));

import { actions } from '../../../../renderer/src/actions';
import { CHAT_NOTICES, type ChatEvent } from '@workspace/conversation/model';
import { chatPlugin } from '..';
import { ChatsPanel, panelOrder } from '../ChatsPanel';
import { ChatUsageItem } from '../UsageItem';
import type { ChatState } from '@workspace/conversation/wire';
import { dropSources } from '../source';
import { applyStates, liveKey, resetChats, upsertState, useChats } from '../state';
import { machineLabel, restartHost, useChatUi } from '../ops';

import { useSettings } from '@host/settings';
import { useStore } from '../../../../renderer/src/state/store';
import { PanelInstance, panelScopeKey } from '@host/panelScope';
import { useDialog } from '@workspace/ui/dialogState';
import { isItem, useMenu, closeMenu } from '@workspace/ui/contextMenu';
import { ContextMenu } from '@workspace/ui/Menu';
import { LeafIcon, PluginPane } from '@host/pluginPane';
import { PaneHeader } from '../../../../renderer/src/components/PaneHeader';
import { Workspace } from '../../../../renderer/src/components/Workspace';
import { setLocale, t } from '../../../../renderer/src/i18n';
import * as L from '@host/layout';
import { FakeHub, readyMachine, settle } from '@test/hub';
import { FakeChatHub } from './chatFake';
import { stubPlugin, withPlugins, withoutService } from '@test/plugins';
import { CollabLinkService, GitRepoService, serviceRegistry } from '../../../../renderer/src/plugin-host/platform';
import { inPanel, mockActionWidths } from '@test/panel';
import { key, tooltipText } from '@workspace/ui/testing';
import { pathRef } from '@workspace/ui/objects';
import { endObjectDrag, startObjectDrag } from '@workspace/ui/objectTransfer';
import { clearDrafts } from '@workspace/conversation/drafts';
import { CHAT_ACTION_PRIORITY } from '../ChatHeader';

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

const prompt = (text: string, seq = 1): ChatEvent => ({ seq, t: 'user', content: [{ type: 'text', text }] });
const reply = (text: string, seq = 1): ChatEvent => ({
  seq,
  t: 'update',
  item: 'm1',
  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
});
const box = readyMachine('m', { label: 'box' });

let chats: FakeChatHub;
let hub: FakeHub;
let calls: Array<{ url: string; method: string }>;

const q = <E extends Element = HTMLElement>(sel: string) => ui.host.querySelector<E>(sel);
const qa = (sel: string) => Array.from(ui.host.querySelectorAll<HTMLElement>(sel));
const tick = () => act(settle);
const items = () => (useMenu.getState().menu?.entries ?? []).filter(isItem);
const labels = () => items().map((e) => e.label);
const urls = (method: string) => calls.filter((c) => c.method === method).map((c) => c.url);

function recordRequests(respond?: (url: string, method: string) => Response | undefined) {
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ url, method });
    return respond?.(url, method) ?? Response.json({});
  });
}

function captureDownloads() {
  const saved: Array<{ name: string; blob: Blob }> = [];
  const blobs = new Map<string, Blob>();
  const { createObjectURL, revokeObjectURL } = URL;
  onTestFinished(() => {
    Object.assign(URL, { createObjectURL, revokeObjectURL });
  });
  URL.createObjectURL = (obj: Blob | MediaSource) => {
    const url = `blob:test/${blobs.size}`;
    if (obj instanceof Blob) blobs.set(url, obj);
    return url;
  };
  URL.revokeObjectURL = () => {};
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    saved.push({ name: this.download, blob: blobs.get(this.href)! });
  });
  return saved;
}

withPlugins([chatPlugin, stubPlugin('pricing'), stubPlugin('git')]);

beforeEach(async () => {
  setLocale('en');
  calls = [];
  recordRequests();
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
  await hub.mount(box);
  useStore.getState().setConnected(true);
});

afterEach(() => {
  closeMenu(false);
  useDialog.setState({ current: undefined });
  useChatUi.setState({ renaming: undefined });
  dropSources();
  chats.conn.close();
  resetChats();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const ui = withTestRoot();

async function pane(v: L.PluginView, m = 'm') {
  const key = L.viewKey(v.id);
  await ui.renderAsync(
    <div className="pane focused">
      <PaneHeader m={m} pane={key} leaf={{ view: v }} ws="w1w1w1w1" focused zoomed={false} />
      <PluginPane m={m} pane={key} view={v} focused />
    </div>,
  );
  await tick();
}

/** A chat action's button in the pane's header (ChatHeader.tsx chatActions). */
const action = (id: 'rewind' | 'fork' | 'switch' | 'terminal' | 'export') =>
  q<HTMLButtonElement>(`.pane-header [data-action="chat.${id}"]`);
const off = (b: HTMLElement | null) => b?.getAttribute('aria-disabled') === 'true';

describe('the chat pane', () => {
  it('links a side chat to its original pane until that chat disappears', async () => {
    const caps = { images: true, queue: true, fork: true };
    chats.chat(B, { kind: 'claude', title: 'Fix the build', cwd: '/w', state: 'idle', capabilities: caps }, [
      prompt('Why does it fail?'),
      reply('An import.', 2),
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
    expect(tooltipText(pill)).toBe(t('chat.sideOfHint', { title: 'Fix the build' }));
    await act(async () => pill.click());
    await tick();
    // The origin's pane (a tab of the workspace) is the focused one.
    expect(L.focusedPane(hub.model.layout('m')!)).toBe(L.viewKey(view(B).id));
    // Its origin gone, the pill leads nowhere.
    await act(async () => applyStates('m', [st(A, { title: 'why?', sideOf: B })], true));
    expect(q('.pane-header button[data-chat-side]')).toBeNull();
    expect(tooltipText(q('.pane-header span[data-chat-side]')!)).toBe(t('chat.sideOfGone'));
  });

  it('follows the collaboration indicator as its service comes and goes', async () => {
    withoutService(CollabLinkService);
    chats.chat(A, { kind: 'claude', title: 'Test chat', cwd: '/home/u', state: 'idle' });
    await pane(view(A));
    const title = q('.pane-header [data-chat-title]');
    expect(title?.textContent).toBe('Test chat');
    expect(q('[data-collab-badge]')).toBeNull();
    let dispose!: () => void;
    await act(async () => {
      const service = serviceRegistry.provide(CollabLinkService, { ChatIndicator: ({ chat }) => <span data-collab-badge={chat} /> });
      dispose = () => service.dispose();
    });
    expect(q('[data-collab-badge]')?.getAttribute('data-collab-badge')).toBe(A);
    await act(async () => dispose());
    expect(q('[data-collab-badge]')).toBeNull();
    expect(q('.pane-header [data-chat-title]')).toBe(title);
  });

  it('names the agent, the chat, its directory and state, and draws the conversation', async () => {
    chats.chat(A, { kind: 'claude', title: 'Fix the build', cwd: '/home/u/proj', state: 'idle', capabilities: { images: true } }, [
      prompt('Why does it fail?'),
      reply('A missing import.', 2),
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
    expect(action('fork')).not.toBeNull();
    expect(q('.pane-header .pane-actions')).not.toBeNull();
    await vi.waitFor(async () => {
      await tick();
      expect(ui.host.textContent).toContain('A missing import.');
      expect(qa('.conv-minimap-mark').map((m) => m.getAttribute('data-role'))).toEqual(['user', 'agent']);
    });
    expect(ui.host.textContent).toContain('Why does it fail?');
    expect(q<HTMLTextAreaElement>('textarea')!.disabled).toBe(false);
    await act(async () => useSettings.setState({ values: { 'chat.minimap': { value: false, source: 'global' } } }));
    expect(q('.conv-minimap')).toBeNull();
    await act(async () => chats.event(A, { seq: 3, t: 'state', state: 'working' }));
    expect(q('.pane-header .chat-state')!.textContent).toBe(t('chat.state.working'));
  });

  it('passes machine and cwd to unified Markdown so relative images and HTML render safely in Chat', async () => {
    chats.chat(A, { kind: 'claude', title: 'Plots', cwd: '/home/u/proj', state: 'idle' }, [
      reply('<!-- hidden --><img src="./chart.png" alt="Chart" width="180"><script>alert(1)</script>'),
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
    expect(ui.host.textContent).not.toContain('hidden');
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
    await ui.renderAsync(<Workspace />);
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
    const yolo = () =>
      document.body.querySelector<HTMLElement>(`[role="listbox"][aria-label="${t('conversation.config.mode')}"] [data-value="yolo"]`)!;
    await vi.waitFor(() => expect(yolo()?.getAttribute('aria-disabled')).toBe('true'));
    // It says why, as its second line.
    expect(yolo().querySelector('.picker-label')!.textContent).toBe('YOLO');
    expect(yolo().querySelector('.picker-reason')!.textContent).toBe(t('conversation.config.fullOffHint'));
    await act(async () =>
      useSettings.setState({ values: { 'chat.allowFullAccess': { value: false, source: 'global', machines: { m: true } } } }),
    );
    expect(yolo().getAttribute('aria-disabled')).toBeNull();
    await act(async () => modeBtn().click());
    const expected: string[] = [];
    for (const [op, message] of [
      ['trust', 'trusted'],
      ['untrust', 'untrustedFolder'],
    ] as const) {
      const button = qa('.conv-notice button').find((b) => b.textContent === t(`conversation.notice.${op}`))!;
      await act(async () => button.click());
      await tick();
      expected.push(`/api/m/m/p/chat/${op}?cwd=${encodeURIComponent('/home/u/proj')}`);
      expect(urls('POST')).toEqual(expected);
      expect(q('.conv-notice-text')!.textContent).toBe(t(`conversation.notice.${message}`));
    }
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
    await fillInput(input, 'keep decisions');
    await act(async () => document.body.querySelector<HTMLButtonElement>('.conv-compact-actions .primary')!.click());
    await tick();
    expect(chats.ops('command').map((c) => c.cmd)).toEqual([{ op: 'compact' }, { op: 'compact', instructions: 'keep decisions' }]);
  });

  it('folds its actions into the header’s “⋯” by how much a chat uses them, against the pane’s own', async () => {
    // Rewind outlasts the pane's own buttons; Export goes first.
    expect(CHAT_ACTION_PRIORITY.rewind).toBeGreaterThan(40);
    expect(CHAT_ACTION_PRIORITY.export).toBeLessThan(20);
    const resize = mockActionWidths((el) => {
      if (el.matches('.ui-action-bar:not(.pane-actions),.ui-action-custom')) return 0;
      if (el.classList.contains('ui-action-end')) return 24;
    });
    // B: a pane of the machine's layout, whose menu the "⋯" has.
    chats.chat(B, { kind: 'claude', title: 'Wide', state: 'idle', capabilities: { rewind: true, fork: true } });
    applyStates('m', [st(B, { title: 'Wide', sessionId: '0f6c2a51-9a1b-4c3d-8e2f-1a2b3c4d5e6f' })], false);
    await pane(view(B));
    const header = q('.pane-header')!;
    const shown = () =>
      [...header.querySelectorAll<HTMLButtonElement>('.pane-actions button')]
        .filter((b) => !b.closest('[data-folded], .ui-action-measure'))
        .map((b) => b.dataset.action ?? b.getAttribute('aria-label'));
    expect(shown()).toEqual([
      'chat.rewind',
      'chat.fork',
      'chat.switch',
      'chat.terminal',
      'chat.export',
      'pane.splitRight',
      'pane.splitDown',
      'pane.zoom',
      t('pane.more'),
      t('command.pane.close'),
    ]);
    // Narrower: Export, Continue in Terminal and the splits first.
    await resize(24 * 6);
    expect(shown()).toEqual(['chat.rewind', 'chat.fork', 'chat.switch', 'pane.zoom', t('pane.more'), t('command.pane.close')]);
    // Narrowest: Rewind stays longest.
    await resize(24 * 3);
    expect(shown()).toEqual(['chat.rewind', t('pane.more'), t('command.pane.close')]);
    // Folded, each is in the "⋯" once: the pane's menu has Fork, Export,
    // Continue in Terminal and (with another agent to switch to) Switch
    // Agent already.
    const more = async () => {
      await act(async () => closeMenu(false));
      await act(async () => header.querySelector<HTMLElement>('[data-action-more]')!.click());
      return labels();
    };
    const folded = await more();
    for (const name of [t('chat.fork'), t('chat.export'), t('chat.continueInTerminal')])
      expect(
        folded.filter((l) => l === name),
        name,
      ).toHaveLength(1);
    expect(folded.filter((l) => l === t('chat.switchAgent')).length).toBeLessThanOrEqual(1);
    expect(folded).not.toContain(t('chat.rewind'));
    await resize(24 * 2);
    expect((await more()).filter((l) => l === t('chat.rewind'))).toHaveLength(1);
  });

  it('disables header Fork, Switch Agent, and Rewind buttons while a turn is working', async () => {
    chats.chat(A, { kind: 'claude', title: 'Busy', state: 'working' });
    await pane(view(A));
    // Each says why (the kit's disabled reason), not a native disabled.
    expect(off(action('rewind'))).toBe(true);
    expect(off(action('fork'))).toBe(true);
    expect(off(action('switch'))).toBe(true);
    expect(tooltipText(action('fork')!)).toContain(t('ui.disabled.running'));
    // Export stays enabled even while working.
    expect(off(action('export'))).toBe(false);
  });

  it('forks, switches agent, and exports Markdown from the header actions', async () => {
    const E = 'c00000000000000e5';
    const F = 'c00000000000000f6';
    const downloads = captureDownloads();
    recordRequests((url, method) => {
      if (url === '/api/m/m/p/chat/agents')
        return Response.json({
          agents: [
            { kind: 'claude', available: true },
            { kind: 'codex', available: true },
          ],
        });
      if (url === '/api/m/m/p/chat/fork' && method === 'POST') return Response.json({ chat: st(E, { title: 'Forked' }) });
      if (url === '/api/m/m/p/chat/switch' && method === 'POST')
        return Response.json({ chat: st(F, { kind: 'codex', title: 'Switched' }) });
      if (url === `/api/m/m/p/chat/export?chat=${A}` && method === 'GET')
        return Response.json({ markdown: '# Conversation Handoff\n\n### User\n\nHello' });
      if (url === `/api/m/m/p/chat/export?chat=${A}&format=json` && method === 'GET')
        return Response.json({ format: 'json', data: { version: 1, chat: { id: A }, events: [] } });
    });
    chats.chat(
      A,
      { kind: 'claude', title: 'Orig / Spec', cwd: '/home/u/proj', state: 'idle', capabilities: { fork: true, rewind: true } },
      [prompt('First prompt'), prompt('Second prompt', 2)],
    );
    await pane(view(A));
    // Rewind header button lists user turns newest-first and opens inline rewind confirmation.
    await act(async () => action('rewind')!.click());
    expect(labels()).toEqual(['#2 · Second prompt', '#1 · First prompt']);
    await act(async () => items()[1].run!());
    await tick();
    expect(q('[data-edit="rewind"]')).not.toBeNull();

    await act(async () => action('fork')!.click());
    await tick();
    expect(urls('POST')).toContain('/api/m/m/p/chat/fork');
    expect(useChats.getState().states.m?.[E]?.title).toBe('Forked');

    const menu = async (name: 'switch' | 'export') => {
      await act(async () => action(name)!.click());
      const choices = items();
      expect(choices.find((e) => e.label === t('chat.handoff.budget'))?.submenu?.length).toBeGreaterThan(0);
      return async (label: string) => {
        const item = choices.find((e) => e.label === label);
        expect(item, label).toBeDefined();
        await act(async () => {
          item!.run!();
        });
        await tick();
      };
    };
    const switchTo = await menu('switch');
    await switchTo('Codex');
    expect(urls('POST')).toContain('/api/m/m/p/chat/switch');
    expect(useChats.getState().states.m?.[F]?.kind).toBe('codex');

    const exportAs = await menu('export');
    await exportAs(t('chat.export.markdown'));
    expect(urls('GET')).toContain(`/api/m/m/p/chat/export?chat=${A}`);
    await vi.waitFor(() => expect(downloads).toHaveLength(1));
    expect(downloads[0].name).toBe(`Orig-Spec-${A.slice(0, 8)}.md`);
    expect(await downloads[0].blob.text()).toBe('# Conversation Handoff\n\n### User\n\nHello');

    await exportAs(t('chat.export.json'));
    expect(urls('GET')).toContain(`/api/m/m/p/chat/export?chat=${A}&format=json`);
    await vi.waitFor(() => expect(downloads).toHaveLength(2));
    expect(downloads[1].name).toBe(`Orig-Spec-${A.slice(0, 8)}.json`);
    expect(JSON.parse(await downloads[1].blob.text())).toEqual({ version: 1, chat: { id: A }, events: [] });

    // ACP chat without native rewind/fork (agy): header rewind shows unsupported notice,
    // and header fork warns via confirmDialog that the fork is lossy before calling POST /fork.
    chats.chat(C, { kind: 'agy', title: 'Agy Session', cwd: '/home/u/proj', state: 'idle', capabilities: { fork: false, rewind: false } }, [
      prompt('Hello agy'),
    ]);
    await pane(view(C, { agent: 'agy' }));
    // Rewind says why it cannot (its tooltip) and opens no menu.
    await act(async () => closeMenu(false));
    const agyRewind = action('rewind')!;
    expect(off(agyRewind)).toBe(true);
    expect(tooltipText(agyRewind)).toContain(t('chat.rewindUnsupportedHint', { agent: 'Antigravity' }));
    await act(async () => agyRewind.click());
    expect(useMenu.getState().menu).toBeUndefined();

    const agyFork = action('fork')!;
    calls = [];
    await act(async () => agyFork.click());
    // Waiting for lossy confirmation dialog; POST /fork has not fired yet.
    expect(calls.some((c) => c.url === '/api/m/m/p/chat/fork')).toBe(false);
    const dlg = await act(() => answerConfirm());
    expect(dlg.title).toBe(t('chat.forkLossyTitle'));
    expect(dlg.message).toBe(t('chat.forkLossyMessage', { agent: 'Antigravity' }));
    await tick();
    expect(urls('POST')).toContain('/api/m/m/p/chat/fork');
  });

  it('renders each agent kind’s brand icon in LeafIcon and on custom-named chat tabs', async () => {
    // Also register an Antigravity chat in state so agy resolves before and after make tokens.
    applyStates('m', [st(C, { kind: 'agy' })], false);
    for (const [leafView, colorVar] of [
      [view(A, { agent: 'claude' }), 'var(--usage-claude)'],
      [view(A, { agent: 'codex' }), 'var(--usage-codex)'],
      [view(C, { agent: 'agy' }), 'var(--usage-antigravity)'],
    ] as const) {
      await ui.renderAsync(<LeafIcon m="m" leaf={{ view: leafView }} className="tab-kind" />);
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
              { id: 'codex', root: { view: codexView }, focused: L.viewKey(codexView.id) },
              { id: 'agy', name: 'My Review', root: { view: agyView }, focused: L.viewKey(agyView.id) },
            ],
            selected: 1,
          },
        ],
        selected: 0,
      })),
    );
    await tick();
    await ui.renderAsync(<Workspace />);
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
      expect(q('[data-chat-notice="gone"]')?.textContent).toContain(t('chat.gone'));
    });
    expect(q('textarea')).toBeNull();
    expect(q('.chat-state')!.textContent).toBe(t('chat.state.deleted'));
    const useGone = chatPlugin.paneViews!.chat.useGone!;
    function Probe() {
      return <i>{useGone('m', view(D)) ?? 'there'}</i>;
    }
    const probeHost = document.createElement('div');
    const probe = createRoot(probeHost);
    await act(async () => probe.render(<Probe />));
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
    expect(q('[data-chat-notice="offline"]')!.textContent).toContain(t('chat.offline'));
    expect(q('.chat-state')!.textContent).toBe(t('chat.state.offline'));
  });

  it('says an attach failed and attaches again now on Retry Now', async () => {
    chats.chat(A, { kind: 'codex', state: 'idle' });
    await pane(view(A, { agent: 'codex' }));
    const sub = chats.ops('attach').at(-1)!.sub;
    await act(async () => chats.push({ t: 'detached', sub, error: { code: 'start_failed', message: 'host did not start' } }));
    await settle();
    const banner = q('[data-chat-notice="failed"]')!;
    expect(banner.getAttribute('role')).toBe('alert');
    const retry = [...banner.querySelectorAll('button')].find((b) => b.textContent === t('chat.retryNow'))!;
    const before = chats.ops('attach').length;
    await act(async () => retry.click());
    await settle();
    expect(chats.ops('attach').length).toBe(before + 1);
    expect(q('[data-chat-notice="failed"]')).toBeNull();
  });

  it('says that a leaf names no chat', async () => {
    await pane(view('nope'));
    expect(q('.chat-pane')).toBeNull();
    expect(q('.empty-state')!.textContent).toBe(t('chat.noChat'));
    expect(chats.sockets).toHaveLength(0);
  });

  it('passes machine home and (path, line, col) from ChatPane file links to actions.openPath', async () => {
    const openSpy = vi.spyOn(actions, 'openPath').mockResolvedValue(undefined);
    chats.chat(A, { kind: 'claude', title: 'Paths', cwd: '/home/u/proj', state: 'idle' }, [
      reply('Check `~/notes.md:12:4` and src/app.ts:42:8'),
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
  });

  it('does not steal focus to the composer when user has a text selection or clicked inside .conv-scroll', async () => {
    chats.chat(A, { kind: 'claude', title: 'Focus', cwd: '/home/u/proj', state: 'idle' }, [reply('Selectable agent reply text.')]);
    await pane(view(A));
    await vi.waitFor(async () => {
      await tick();
      expect(q('.conv-agent p')).not.toBeNull();
    });
    const body = q<HTMLElement>('.chat-body')!;
    const input = q<HTMLTextAreaElement>('textarea.conv-input')!;
    const paragraph = q<HTMLElement>('.conv-agent p')!;

    // Normal focus on .chat-body redirects to composer textarea.
    await act(async () => body.focus());
    expect(document.activeElement).toBe(input);

    // Non-empty text selection blocks focus redirection to composer.
    // (Use FocusEvent('focusin') because jsdom's HTMLElement.focus() clears selection before firing focus.)
    const range = document.createRange();
    range.selectNodeContents(paragraph);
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
      paragraph.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0, buttons: 1 }));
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

  it('keeps post-send edits intact in ChatPane when a late wire ack or uncertain prompt arrives', async () => {
    clearDrafts();
    try {
      chats.chat(A, { kind: 'claude', title: 'Draft Receipts', cwd: '/home/u/proj', state: 'idle', capabilities: { images: true } });
      await pane(view(A));
      const ta = () => q<HTMLTextAreaElement>('textarea.conv-input')!;
      const dropFile = async (path: string) => {
        const box = q('.conv-box')!;
        const data = new Map<string, string>();
        const dt = {
          types: [] as string[],
          dropEffect: 'none',
          setData(type: string, value: string) {
            data.set(type, value);
            this.types = [...data.keys()];
          },
          getData: (type: string) => data.get(type) ?? '',
        };
        startObjectDrag(dt as unknown as DataTransfer, [pathRef('m', path)]);
        try {
          const ev = new Event('drop', { bubbles: true, cancelable: true });
          Object.defineProperty(ev, 'dataTransfer', { value: dt });
          await act(async () => void box.dispatchEvent(ev));
        } finally {
          endObjectDrag();
        }
      };

      // 1. In-flight wire command + file-chip edit before late ack: ChatPane keeps the edited draft.
      await dropFile('/home/u/proj/a.ts');
      await fillInput(ta(), 'first version');
      chats.auto = false;
      await act(async () => void ta().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
      await tick();

      const firstCmd = chats.ops('command').at(-1)!;
      expect(firstCmd.cmd).toMatchObject({
        op: 'prompt',
        content: [
          { type: 'resource_link', uri: 'file:///home/u/proj/a.ts', name: 'a.ts' },
          { type: 'text', text: 'first version' },
        ],
      });

      // User drops another file chip while the first command's wire ack is still pending.
      await dropFile('/home/u/proj/b.ts');
      expect(qa('.conv-file-chip').map((c) => c.textContent)).toEqual(['a.ts', 'b.ts']);

      // Late wire ack for the first command arrives: MUST NOT clear the edited draft.
      await act(async () => chats.push({ t: 'ack', id: firstCmd.id }));
      await tick();
      expect(ta().value).toBe('first version');
      expect(qa('.conv-file-chip').map((c) => c.textContent)).toEqual(['a.ts', 'b.ts']);

      // 2. Uncertain wire ack ('lost') + user edits text & removes a file chip -> late stored prompt
      //    for clientId2 MUST NOT clear the new draft, and the next send uses a fresh clientId.
      await act(async () => void ta().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
      await tick();
      const secondCmd = chats.ops('command').at(-1)!;
      const secondClientId = (secondCmd.cmd as { clientId: string }).clientId;
      expect(secondClientId).not.toBe((firstCmd.cmd as { clientId: string }).clientId);

      await act(async () => chats.push({ t: 'ack', id: secondCmd.id, error: { code: 'lost', message: 'lost' } }));
      await tick();
      expect(q('[data-unsure]')).not.toBeNull();

      await fillInput(ta(), 'edited after lost');
      await act(async () =>
        q<HTMLButtonElement>(`.conv-file-chip [aria-label="${t('conversation.attach.remove', { name: 'a.ts' })}"]`)!.click(),
      );
      expect(q('[data-unsure]')).toBeNull();

      // Late user event with secondClientId arrives on the stream: MUST NOT clear the edited draft.
      await act(async () =>
        chats.event(A, { seq: 10, t: 'user', clientId: secondClientId, content: [{ type: 'text', text: 'first version' }] }),
      );
      await tick();
      expect(ta().value).toBe('edited after lost');
      expect(qa('.conv-file-chip').map((c) => c.textContent)).toEqual(['b.ts']);

      // Re-sending submits the edited text + remaining file chip under a brand new clientId.
      chats.auto = true;
      await act(async () => void ta().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
      await tick();
      const thirdCmd = chats.ops('command').at(-1)!;
      expect((thirdCmd.cmd as { clientId: string }).clientId).not.toBe(secondClientId);
      expect(thirdCmd.cmd).toMatchObject({
        op: 'prompt',
        content: [
          { type: 'resource_link', uri: 'file:///home/u/proj/b.ts', name: 'b.ts' },
          { type: 'text', text: 'edited after lost' },
        ],
      });
      expect(ta().value).toBe('');
      expect(qa('.conv-file-chip')).toHaveLength(0);
    } finally {
      clearDrafts();
    }
  });
});

describe('the Chats panel', () => {
  const panel = () => inPanel(ChatsPanel);
  const panelWithMenu = () =>
    ui.renderAsync(
      <>
        {panel()}
        <ContextMenu />
      </>,
    );
  const rows = () => qa('[data-chat] .ui-row-title .ellipsis').map((e) => e.textContent);
  /** A chat's row of the list (the kit's), by its title. */
  const rowOf = (title: string) =>
    qa('[data-chat]')
      .find((e) => e.querySelector('.ui-row-title')?.textContent?.includes(title))!
      .closest<HTMLElement>('[role="row"]')!;
  const typeFilter = (v: string) => fillInput(q<HTMLInputElement>(`input[aria-label="${t('chat.panel.filter')}"]`)!, v);
  const click = (el: Element, init: MouseEventInit = {}) =>
    act(async () => void el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...init })));
  const contextMenu = (el: Element) =>
    act(async () => void el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })));
  const barButton = (label: string) => qa('.ui-selection-bar button').find((b) => b.textContent === label)!;
  async function selectRows(...titles: string[]) {
    for (const title of titles) await click(rowOf(title), { ctrlKey: true });
  }

  it('lists the chats that need the user first, then those working, then the latest, each saying what its agent waits for', async () => {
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
    await ui.renderAsync(panel());
    expect(rows()).toEqual(['blocked', 'done', 'working', 'new closed', 'old idle']);
    const waits = qa('[data-chat]').map((r) => r.querySelector('.chat-row-wait')?.textContent ?? '');
    expect(waits).toEqual([
      `${t('chat.panel.wait.answer')} · `,
      `${t('chat.panel.wait.reply')} · `,
      `${t('chat.panel.wait.working')} · `,
      '',
      `${t('chat.panel.wait.message')} · `,
    ]);
    // What waits for the user's answer is marked so.
    expect(qa('[data-wait="answer"]')).toHaveLength(1);
    // A state the wait line does not say has its badge.
    expect(qa('[data-chat] .ui-badge').map((e) => e.textContent)).toEqual([t('chat.state.closed')]);
  });

  it('shows a chat: its pane, else a new tab of it', async () => {
    applyStates('m', [st(A, { title: 'no pane', kind: 'codex' }), st(B, { title: 'in a pane' })], true);
    await ui.renderAsync(panel());
    await act(async () => rowOf('in a pane').click());
    await tick();
    const ws = () => hub.model.layout('m')!.workspaces[0];
    expect(ws().selected).toBe(1);
    expect(ws().tabs).toHaveLength(2);
    await act(async () => rowOf('no pane').click());
    await tick();
    expect(ws().tabs).toHaveLength(3);
    expect((ws().tabs[2].root as L.PluginLeaf).view).toMatchObject({ plugin: 'chat', kind: 'chat', chat: A, agent: 'codex' });
  });

  it('closes, archives and restores chats with a toast that restores', async () => {
    useStore.setState({ toasts: [] });
    applyStates('m', [st(A, { title: 'one' }), st(B, { title: 'two', state: 'closed' })], true);
    await ui.renderAsync(panel());
    expect(qa(`[aria-label="${t('chat.closeNamed', { title: 'two' })}"]`)).toHaveLength(0);
    // The closed status label is in the row's content; its actions are beside it.
    const closedRow = rowOf('two');
    expect(closedRow.querySelector('[data-chat] .ui-badge')?.textContent).toBe(t('chat.state.closed'));
    expect(closedRow.querySelector('[data-chat] .chat-row-actions')).toBeNull();
    expect(closedRow.querySelector('.chat-row-actions')).not.toBeNull();
    await act(async () => q<HTMLButtonElement>(`[aria-label="${t('chat.closeNamed', { title: 'one' })}"]`)!.click());
    await tick();
    expect(urls('POST')).toEqual([`/api/m/m/p/chat/close?chat=${A}`]);
    const archiveBtn = q<HTMLButtonElement>(`[aria-label="${t('chat.archiveNamed', { title: 'two' })}"]`)!;
    await act(async () => archiveBtn.click());
    await tick();
    expect(useDialog.getState().current).toBeUndefined();
    // Archived, not deleted: the chat is kept, listed apart and folded.
    expect(calls.filter((c) => c.method === 'DELETE')).toEqual([]);
    expect(urls('POST')).toContain(`/api/m/m/p/chat/archive?chat=${B}`);
    expect(rows()).toEqual(['one']);
    expect(useStore.getState().toasts.at(-1)).toMatchObject({
      msg: t('chat.archived', { title: 'two' }),
      action: { label: t('chat.restore'), ttl: 4000 },
      kind: 'undo',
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
    expect(urls('POST')).toContain(`/api/m/m/p/chat/unarchive?chat=${B}`);
    expect(q('.chat-archived')).toBeNull();
    expect(rows()).toEqual(['one', 'two']);
    // The header's "⋯" opens the chats' page in the shown machine's scope,
    // where its chat host and trusted folders are.
    await act(async () => q<HTMLButtonElement>('[data-panel-header] [data-action-more]')!.click());
    await act(async () => items().find((e) => e.label === t('chat.manage.open'))!.run!());
    expect(useStore.getState().settingsTab).toEqual({ view: { page: 'chat', machine: 'm' }, active: true });
    useStore.getState().openSettings(false);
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
    await panelWithMenu();
    const picked = () => qa('[role="row"][aria-selected="true"] [data-chat] .ui-row-title .ellipsis').map((e) => e.textContent);
    const tabsBefore = hub.layout('m')!.workspaces[0].tabs.length;
    // jsdom is no Mac: Ctrl toggles a row; Shift takes the rows from the last one clicked.
    await selectRows('one');
    await click(rowOf('three'), { shiftKey: true });
    expect(picked()).toEqual(['one', 'two', 'three']);
    await tick();
    expect(hub.layout('m')!.workspaces[0].tabs).toHaveLength(tabsBefore);
    expect(q('[role="grid"]')!.getAttribute('aria-multiselectable')).toBe('true');
    // The bar counts them; Close counts only the chats whose agent runs.
    const bar = q('.ui-selection-bar')!;
    expect(bar.textContent).toContain(t('ui.selection.count', { n: 3 }));
    expect(barButton(t('chat.closeN', { n: 2 }))).toBeDefined();
    // The rows' own buttons are the bar's while they are selected.
    expect(rowOf('one').querySelector('.chat-row-actions')).toBeNull();
    expect(rowOf('four').querySelector('.chat-row-actions')).not.toBeNull();
    // A right click on one of them: the menu of all three.
    await contextMenu(rowOf('two'));
    expect(labels()).toEqual([
      t('chat.openN', { n: 3 }),
      t('chat.exportN', { n: 3 }),
      t('chat.closeN', { n: 2 }),
      t('chat.archiveN', { n: 3 }),
      t('chat.deleteN', { n: 3 }),
      t('ui.selection.select'),
    ]);
    // None works: nothing to hold.
    expect(items().some((e) => e.hold)).toBe(false);
    await act(async () => closeMenu(false));
    // A right click outside the selection: that chat's menu, and the selection ends.
    await contextMenu(rowOf('four'));
    expect(labels()).toEqual([
      t('chat.open'),
      t('chat.rename'),
      t('chat.export'),
      t('chat.close'),
      t('chat.archive'),
      t('chat.delete'),
      t('ui.selection.select'),
    ]);
    await act(async () => closeMenu(false));
    expect(picked()).toEqual([]);
    // Archiving several: no question, one toast that restores them all.
    await selectRows('three', 'four');
    calls.length = 0;
    await act(async () => barButton(t('chat.archiveN', { n: 2 })).click());
    await tick();
    expect(useDialog.getState().current).toBeUndefined();
    expect(calls.map((c) => c.url).sort()).toEqual([`/api/m/m/p/chat/archive?chat=${C}`, `/api/m/m/p/chat/archive?chat=${D}`]);
    expect(rows()).toEqual(['one', 'two']);
    const toast = useStore.getState().toasts.at(-1)!;
    expect(toast).toMatchObject({ msg: t('chat.archivedN', { n: 2 }), action: { label: t('chat.restoreAll') }, kind: 'undo' });
    calls.length = 0;
    await act(async () => toast.action!.run());
    await tick();
    expect(calls.map((c) => c.url).sort()).toEqual([`/api/m/m/p/chat/unarchive?chat=${C}`, `/api/m/m/p/chat/unarchive?chat=${D}`]);
    expect(rows()).toEqual(['one', 'two', 'three', 'four']);
    // Deleting several asks once, naming how many and what goes.
    await selectRows('one', 'two');
    calls.length = 0;
    await act(async () => barButton(t('chat.deleteN', { n: 2 })).click());
    expect(calls).toEqual([]);
    const asked = await act(() => answerConfirm());
    expect(asked).toMatchObject({
      kind: 'confirm',
      title: t('chat.deleteN.title', { n: 2 }),
      confirm: t('chat.deleteN.confirm', { n: 2 }),
      danger: true,
    });
    expect(asked.message).toContain('“one”');
    await tick();
    expect(urls('DELETE').sort()).toEqual([`/api/m/m/p/chat/chat?chat=${A}`, `/api/m/m/p/chat/chat?chat=${B}`]);
    expect(rows()).toEqual(['three', 'four']);
    // Escape clears.
    await selectRows('three', 'four');
    key('Escape', {}, q('[role="grid"]')!);
    expect(picked()).toEqual([]);
  });

  it('selects in the selection mode without showing chats, and holds what ends agents at work', async () => {
    applyStates(
      'm',
      [
        st(A, { title: 'one', updated: '2026-11-22T10:04:00Z', status: 'working', state: 'working' }),
        st(B, { title: 'two', updated: '2026-11-22T10:03:00Z' }),
      ],
      true,
    );
    await panelWithMenu();
    const tabsBefore = hub.layout('m')!.workspaces[0].tabs.length;
    const toggle = q<HTMLButtonElement>('[data-panel-header] [data-select-toggle]')!;
    await act(async () => toggle.click());
    expect(qa('[data-check]')).toHaveLength(2);
    await act(async () => rowOf('one').click());
    await act(async () => rowOf('two').click());
    await tick();
    expect(hub.layout('m')!.workspaces[0].tabs).toHaveLength(tabsBefore);
    const bar = q('.ui-selection-bar')!;
    expect(bar.textContent).toContain(t('ui.selection.count', { n: 2 }));
    // An agent works: Stop and Archive are held; a click only says so.
    const hold = (what: string) => q<HTMLButtonElement>(`.ui-selection-bar [data-batch="${what}"]`)!;
    expect(hold('archive').classList.contains('ui-hold')).toBe(true);
    expect(hold('close').classList.contains('ui-hold')).toBe(true);
    expect(hold('delete').classList.contains('ui-hold')).toBe(false);
    // A click that cannot be held (assistive technology) asks instead.
    calls.length = 0;
    await act(async () => hold('archive').click());
    expect(await act(() => answerConfirm(false))).toMatchObject({ kind: 'confirm', danger: true });
    await tick();
    expect(calls.filter((c) => c.method === 'POST')).toEqual([]);
    // The menu holds them too, saying what ends.
    await contextMenu(rowOf('two'));
    expect(items().find((e) => e.label === t('chat.archiveN', { n: 2 }))?.hold).toBe(t('chat.stopHold', { agent: 'Claude Code' }));
    await act(async () => closeMenu(false));
    await act(async () => q<HTMLButtonElement>('[data-selection-done]')!.click());
    expect(qa('[data-check]')).toHaveLength(0);
    expect(qa('[role="row"][aria-selected="true"]')).toHaveLength(0);
  });

  it('filters the chats by title, agent or folder', async () => {
    applyStates(
      'm',
      [
        st(A, { title: 'fix login', cwd: '/home/u/web' }),
        st(B, { title: 'refactor', cwd: '/home/u/api', kind: 'codex' }),
        st(C, { title: 'old', archived: true, cwd: '/home/u/web' }),
      ],
      true,
    );
    await ui.renderAsync(panel());
    expect(rows()).toEqual(['fix login', 'refactor']);
    await typeFilter('LOGIN');
    expect(rows()).toEqual(['fix login']);
    await typeFilter('codex');
    expect(rows()).toEqual(['refactor']);
    // The archived ones too.
    await typeFilter('/web');
    expect(rows()).toEqual(['fix login']);
    expect(q('.chat-archived-toggle')!.textContent).toBe(t('chat.panel.archived', { n: 1 }));
    await typeFilter('zzz');
    expect(ui.host.textContent).toContain(t('chat.panel.noMatch'));
    await typeFilter('');
    expect(rows()).toEqual(['fix login', 'refactor']);
  });

  it('offers New Chat, Show Archived and the chat hosts’ settings in the empty space’s menu, and New under the "+"', async () => {
    applyStates('m', [st(A, { title: 'one' }), st(B, { title: 'gone', archived: true })], true);
    await panelWithMenu();
    await contextMenu(q('.chat-panel')!);
    expect(labels()).toEqual([t('chat.new'), t('chat.panel.showArchived'), t('chat.manage.open')]);
    await act(async () => items().find((e) => e.label === t('chat.panel.showArchived'))!.run!());
    expect(rows()).toEqual(['one', 'gone']);
    await act(async () => closeMenu(false));
    // The list's own empty space has the same menu.
    await contextMenu(q('[role="grid"]')!);
    expect(labels()).toEqual([t('chat.new'), t('chat.panel.hideArchived'), t('chat.manage.open')]);
    await act(async () => closeMenu(false));
    // "+" opens the agents the machine offers under it.
    const plus = q<HTMLButtonElement>(`[data-panel-header] [aria-label="${t('chat.new')}"]`)!;
    await act(async () => plus.click());
    expect(useMenu.getState().menu?.trigger).toBe(plus);
    expect(labels().length).toBeGreaterThan(0);
  });

  it('exports the selected chats as one zip, saying those it could not', async () => {
    useStore.setState({ toasts: [] });
    applyStates(
      'm',
      [
        st(A, { title: 'one', updated: '2026-11-22T10:04:00Z' }),
        st(B, { title: 'two', updated: '2026-11-22T10:03:00Z' }),
        st(C, { title: 'three', updated: '2026-11-22T10:02:00Z' }),
      ],
      true,
    );
    recordRequests((url) => {
      const chat = new URL(url, 'http://x').searchParams.get('chat');
      return chat === C ? Response.json({ error: 'gone' }, { status: 404 }) : Response.json({ markdown: `# chat ${chat}` });
    });
    const saved = captureDownloads();
    await panelWithMenu();
    await selectRows('one', 'two', 'three');
    const exp = barButton(t('chat.exportN', { n: 3 }));
    expect(exp).toBeDefined();
    await click(exp, { clientX: 5, clientY: 5 });
    await act(async () => items().find((e) => e.label === t('chat.export.markdown'))!.run!());
    await tick();
    await tick();
    expect(saved.map((x) => x.name)).toEqual([expect.stringMatching(/^chats-\d{4}-\d{2}-\d{2}-md\.zip$/)]);
    const text = await saved[0].blob.text();
    expect(text).toContain(`one-${A.slice(0, 8)}.md`);
    expect(text).toContain(`# chat ${B}`);
    expect(text).not.toContain(`three-${C.slice(0, 8)}`);
    expect(useStore.getState().toasts.at(-1)!.msg).toContain(t('ui.batch.failed', { failed: 1, n: 3, error: '' }).slice(0, 8));
  });

  it('renames a chat in its row: a double click on the title, F2 or the menu; Escape and an emptied field cancel', async () => {
    const renamed: string[] = [];
    const source = await import('../source');
    vi.spyOn(source, 'withSource').mockImplementation(async (_m, _chat, run) => {
      await run({ rename: async (title: string) => void renamed.push(title) } as never);
      return undefined as never;
    });
    applyStates('m', [st(A, { title: 'one' }), st(B, { title: 'two' })], true);
    await ui.renderAsync(panel());
    const title = (text: string) => qa('[data-chat] .ui-row-title .ellipsis').find((e) => e.textContent === text)!;
    const field = () => q<HTMLInputElement>('[data-chat] input.inline-edit');
    const type = (v: string) => fillInput(field()!, v);
    // With Shift it is two selection clicks, not a rename.
    await act(async () => void title('one').dispatchEvent(new MouseEvent('dblclick', { bubbles: true, shiftKey: true })));
    expect(field()).toBeNull();
    await act(async () => void title('one').dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    expect(field()!.value).toBe('one');
    expect(document.activeElement).toBe(field());
    // An input method's Enter is its own.
    await type('uno');
    key('Enter', { isComposing: true }, field()!);
    expect(field()).not.toBeNull();
    key('Enter', {}, field()!);
    await tick();
    expect(field()).toBeNull();
    expect(renamed).toEqual(['uno']);
    // F2 on a row; Escape cancels; an emptied field keeps the title.
    key('F2', {}, rowOf('two'));
    expect(field()!.value).toBe('two');
    await type('x');
    key('Escape', {}, field()!);
    expect(field()).toBeNull();
    key('F2', {}, rowOf('two'));
    await type('   ');
    await act(async () => field()!.blur());
    await tick();
    expect(renamed).toEqual(['uno']);
  });

  it('keeps host versions out of the chat panel and supports an explicit restart', async () => {
    useStore.setState({ toasts: [] });

    recordRequests((url) =>
      url === '/api/m/m/p/chat/host/restart' ? Response.json({ version: 'v1.1.0', modes: ['default'] }) : undefined,
    );
    const version = 'v0.5.0-3-gabc-dirty.1700000001';
    applyStates('m', [st(A, { title: 'one', status: 'working', state: 'working' })], true);
    useChats.setState({ hosts: { m: { version, outdated: true } } });

    await ui.renderAsync(panel());
    expect(q('[data-chat-host-outdated]')).toBeNull();
    await act(async () => applyStates('m', [st(A, { title: 'one', status: 'done', state: 'idle' })], false));
    expect(useStore.getState().toasts).toHaveLength(0);
    const before = calls.length;
    await act(async () => {
      await restartHost('m');
    });
    expect(calls.slice(before)).toEqual([{ method: 'POST', url: '/api/m/m/p/chat/host/restart' }]);
    expect(useChats.getState().hosts?.m).toMatchObject({ version, outdated: true });
    expect(useStore.getState().toasts.at(-1)?.msg).toBe(t('chat.host.restarted', { machine: machineLabel('m') }));
  });

  it('keeps host information when restart could not be confirmed', async () => {
    useStore.setState({ toasts: [] });
    const host = { version: 'v1.0.0', outdated: true, modes: ['default'] };
    useChats.setState({ hosts: { m: host } });
    for (const result of [Response.json({}), Response.json({ error: 'start_failed' }, { status: 503 })]) {
      vi.stubGlobal('fetch', async () => result);
      await act(async () => {
        expect(await restartHost('m')).toBe(false);
      });
      expect(useChats.getState().hosts?.m).toEqual(host);
      expect(useStore.getState().toasts.at(-1)?.msg).toBe(t('chat.host.restartFailed'));
    }
  });

  it('acts on its scope’s machine: its pane’s in a pane, the one it is pinned to in the sidebar', async () => {
    // Machine g has a pane that shows the panel; m stays the machine shown.
    hub.machine('g', [], {
      version: 2,
      workspaces: [
        {
          id: 'g1g1g1g1',
          name: 'gpu',
          cwd: '/',
          tabs: [{ root: { view: { id: 'cp1', plugin: 'chat', kind: 'panel' } }, focused: 'view:cp1' }],
          selected: 0,
        },
      ],
      selected: 0,
    });
    useStore.getState().setMachines([box, readyMachine('g', { label: 'gpu' })]);
    hub.model.subscribe('g');
    await settle();
    applyStates('m', [st(A, { title: 'on box' })], true);
    applyStates('g', [st(B, { title: 'on gpu' })], true);

    await ui.renderAsync(<PanelInstance.Provider value="view:cp1">{panel()}</PanelInstance.Provider>);
    expect(rows()).toEqual(['on gpu']);
    // The header's third row says which machine, following the pane.
    const scope = q<HTMLElement>(`[data-panel-header] [aria-label^="${t('ui.scope.machine')}"]`);
    expect(scope?.textContent).toContain('gpu');

    // The sidebar's follows the machine shown, until pinned to another.
    await ui.renderAsync(panel());
    expect(rows()).toEqual(['on box']);
    await act(async () => useStore.getState().setPanelScope(panelScopeKey('chat', 'sidebar'), { m: 'g' }));
    expect(rows()).toEqual(['on gpu']);
    await act(async () => useStore.getState().setPanelScope(panelScopeKey('chat', 'sidebar'), undefined));
    expect(rows()).toEqual(['on box']);
  });

  it('says when the machine is not connected or has no chats', async () => {
    useChats.setState({ full: { m: true }, states: { m: {} } });
    await ui.renderAsync(panel());
    expect(ui.host.textContent).toContain(t('chat.panel.none'));
    // The next step, New Chat, is its button.
    expect(q('.empty-note button[data-action="new-chat"]')!.textContent).toBe(t('chat.new'));
    await act(async () => useStore.getState().setMachines([{ ...box, status: 'connecting' }]));
    expect(ui.host.textContent).toContain(t('chat.panel.offline'));
  });
  it('detaches window pointer listeners and git branch watchers while hidden and re-attaches when shown', async () => {
    let repoWatchers = 0;
    let branchWatchers = 0;
    const reg = serviceRegistry.provide(GitRepoService, {
      getReposOf: () => ({ roots: ['/home/u/proj'] }),
      watchReposOf: () => {
        repoWatchers++;
        return () => {
          repoWatchers--;
        };
      },
      getRepoBranch: () => 'main',
      watchRepoBranch: () => {
        branchWatchers++;
        return () => {
          branchWatchers--;
        };
      },
      openDiff: () => {},
      readDiff: async () => ({
        left: { exists: false, text: '', size: 0 },
        right: { exists: false, text: '', size: 0 },
      }),
    });
    onTestFinished(() => reg.dispose());
    const origAdd = window.addEventListener.bind(window);
    const origRemove = window.removeEventListener.bind(window);
    const activePointerTypes = new Map<string, number>();
    const bump = (type: string, delta: number) => activePointerTypes.set(type, (activePointerTypes.get(type) ?? 0) + delta);
    vi.spyOn(window, 'addEventListener').mockImplementation((type, listener, opts) => {
      if (type === 'pointerup' || type === 'pointercancel' || type === 'mouseup') bump(type, 1);
      return origAdd(type, listener, opts);
    });
    vi.spyOn(window, 'removeEventListener').mockImplementation((type, listener, opts) => {
      if (type === 'pointerup' || type === 'pointercancel' || type === 'mouseup') bump(type, -1);
      return origRemove(type, listener, opts);
    });

    chats.chat(A, {
      kind: 'claude',
      title: 'Hidden',
      cwd: '/home/u/proj',
      state: 'idle',
    });
    const v = view(A);
    const key = L.viewKey(v.id);
    const drawPane = async (shown: boolean) => {
      await ui.renderAsync(
        <div className="pane focused">
          <PluginPane m="m" pane={key} view={v} focused shown={shown} />
        </div>,
      );
      await tick();
    };

    await drawPane(true);
    expect(activePointerTypes.get('pointerup')).toBeGreaterThanOrEqual(1);
    expect(activePointerTypes.get('pointercancel')).toBeGreaterThanOrEqual(1);
    expect(activePointerTypes.get('mouseup')).toBeGreaterThanOrEqual(1);
    expect(repoWatchers).toBe(1);
    expect(branchWatchers).toBe(1);

    // Hide pane: ChatPane's 3 window listeners, useVirtualSelection's listeners, and git watchers all detach!
    await drawPane(false);
    expect(activePointerTypes.get('pointerup') ?? 0).toBe(0);
    expect(activePointerTypes.get('pointercancel') ?? 0).toBe(0);
    expect(activePointerTypes.get('mouseup') ?? 0).toBe(0);
    expect(repoWatchers).toBe(0);
    expect(branchWatchers).toBe(0);

    // Show again: listeners and git branch watchers cleanly re-attach.
    await drawPane(true);
    expect(activePointerTypes.get('pointerup')).toBeGreaterThanOrEqual(1);
    expect(activePointerTypes.get('pointercancel')).toBeGreaterThanOrEqual(1);
    expect(activePointerTypes.get('mouseup')).toBeGreaterThanOrEqual(1);
    expect(repoWatchers).toBe(1);
    expect(branchWatchers).toBe(1);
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
    await ui.renderAsync(<ChatUsageItem />);
    expect(ui.host.textContent).toBe('');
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
    // Pricing plugin disabled: hides dollar cost in pill while keeping context and showing Unknown in hover card.
    await act(async () =>
      useSettings.setState({
        values: { ...useSettings.getState().values, 'plugins.pricing.enabled': { value: false, source: 'global' } },
      }),
    );
    expect(Array.from(q('.chat-usage-item')!.querySelectorAll('[data-usage-part]')).map((e) => e.textContent)).toEqual([
      t('chat.usage.context', { pct: 37 }),
    ]);
    await act(async () => q<HTMLButtonElement>('.chat-usage-item')!.click());
    expect(document.querySelector('[data-chat-usage-card]')?.textContent).toContain(t('chat.usage.costUnknown'));
    expect(document.querySelector('[data-chat-usage-card]')?.textContent).not.toContain('$0.50');
    await act(async () => q<HTMLButtonElement>('.chat-usage-item')!.click());
    await act(async () =>
      useSettings.setState({
        values: { ...useSettings.getState().values, 'plugins.pricing.enabled': { value: true, source: 'global' } },
      }),
    );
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
