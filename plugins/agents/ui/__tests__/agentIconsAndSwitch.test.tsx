// @vitest-environment jsdom
// Tests for Section 11.1 accompanying UI improvements:
// 1. Crisp colored vector SVG icons per agent kind (all 6 core agents)
// 2. Bidirectional Chat <-> Local CLI switching (active CLI -> Chat & Chat -> CLI header button)
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentIcon } from '@workspace/session-views/components/AgentIcon';
import { CurtainMode, previewKey, useTerminalPreviewState } from '@workspace/session-views/terminalPreview/state';
import { confirmDialog } from '@workspace/ui/dialogState';
import { activeChatTarget, EXIT_COMMAND, switchActiveCliToChat } from '../switchToChat';
import { chatImportApi } from '../../../chat/ui/imports';
import { ChatImportService, serviceRegistry } from '../../../../renderer/src/plugin-host/platform';
import { fakeHubPlugins } from '@test/settings';
import { stubHubPlugin, withPlugins } from '@test/plugins';
import { ChatHeaderActions } from '../../../chat/ui/ChatHeader';
import { kindIcon, brandKindIcon } from '../../../chat/ui/ops';
import { applyStates, useChats } from '../../../chat/ui/state';
import { registerPane } from '@workspace/terminal/panes';
import { useStore } from '../../../../renderer/src/state/store';
import { createPaneHeaderStore, PaneHeaderActions, PaneHeaderSlot, usePaneHeaderContent } from '@workspace/ui/PaneHeaderSlot';
import type * as L from '@host/layout';
import { FakeHub, settle } from '@test/hub';

vi.mock('@workspace/ui/dialogState', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@workspace/ui/dialogState')>()),
  confirmDialog: vi.fn(async () => false),
}));

const S1 = '22222222-2222-4222-8222-222222222222';
const CHAT = 'c00000000000000a1';
const VIEW: L.PluginView = { id: 'v1', plugin: 'chat', kind: 'chat', chat: CHAT, agent: 'claude' };

describe('Colored vector SVG agent icons', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it('renders crisp colored vector SVGs for all 7 agents via AgentIcon, kindIcon, and brandKindIcon', async () => {
    const cases: Array<[string, string]> = [
      ['claude', 'var(--usage-claude)'],
      ['codex', 'var(--usage-codex)'],
      ['agy', 'var(--usage-antigravity)'],
      // Kimi's mark is black or white; its charts keep --usage-kimi.
      ['kimi', 'var(--fg)'],
      ['grok', 'var(--usage-grok)'],
      ['opencode', 'var(--usage-opencode)'],
      ['pi', 'var(--usage-pi)'],
    ];

    for (const [kind, expectedColor] of cases) {
      await act(async () => {
        root.render(
          createElement(
            'div',
            null,
            createElement(AgentIcon, { kind, className: 'direct' }),
            createElement(kindIcon(kind), { className: 'panel-icon' }),
            createElement(brandKindIcon(kind), { className: 'brand-icon' }),
          ),
        );
      });
      for (const cls of ['.direct', '.panel-icon', '.brand-icon']) {
        const el = host.querySelector<HTMLElement>(cls)!;
        expect(el, `${kind} ${cls}`).not.toBeNull();
        expect(el.style.color, `${kind} ${cls} color`).toBe(expectedColor);
        expect(el.querySelector('svg'), `${kind} ${cls} svg`).not.toBeNull();
      }
    }
  });
});

describe('Bidirectional Chat <-> Local CLI switching', () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => fakeHubPlugins());
  withPlugins([
    stubHubPlugin('agents'),
    stubHubPlugin('chat', {
      activate(ctx) {
        ctx.services.provide(ChatImportService, chatImportApi);
      },
    }),
  ]);

  let hub: FakeHub;
  let unreg: (() => void) | undefined;

  beforeEach(async () => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    useStore.setState({ toasts: [] });
    const store = useStore.getState();
    store.setConnected(true);
    store.setMachines([{ id: 'm', label: 'box', kind: 'local', status: 'ready', enabled: true, updated_at: 1 }]);
    store.selectMachine('m');
    useChats.setState({ states: {}, full: {}, deleted: {} });

    hub = new FakeHub();
    hub.machine(
      'm',
      [
        FakeHub.term('t1', {
          pid: 100,
          cwd: '/work/proj',
          agent: 'claude',
          agent_status: 'idle',
          agent_session: S1,
          agent_session_source: 'pid',
        }),
      ],
      {
        version: 2,
        workspaces: [{ id: 'w1', name: '', cwd: '/work/proj', tabs: [{ root: { terminal: 't1' }, focused: 't1' }], selected: 0 }],
        selected: 0,
      },
    );
    hub.install().subscribe('m');
    await settle();
    vi.useFakeTimers();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    unreg?.();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** The agent's prompt in terminal t1 as Codex and Claude Code take keys:
   * an Enter in the same write as text is a new line of the prompt (Codex's
   * paste-burst detection, Claude Code's pasted chunk), not a submit;
   * Ctrl+C ends a running turn, else clears the prompt; /exit then an Enter
   * of its own makes it exit, which the machine reports a little later.
   * screen is what the pane draws. */
  function fakeCli(o: { interrupt?: () => void; exits?: boolean; screen?: () => string } = {}) {
    const chunks: string[] = [];
    let prompt = '';
    const dec = new TextDecoder();
    unreg = registerPane('m', 't1', {
      focus: vi.fn(),
      type: (t) => chunks.push(t),
      paste: (t) => chunks.push(t),
      send: (b) => {
        const s = dec.decode(b);
        chunks.push(s);
        if (s === '\x03') {
          prompt = '';
          o.interrupt?.();
        } else if (s === '\r') {
          if (prompt === '/exit' && o.exits !== false)
            setTimeout(
              () => hub.event('m', 'agent', 't1', { agent: null, agent_status: null, agent_session: null, agent_session_source: null }),
              15,
            );
          prompt = '';
        } else prompt += s.replace(/\r/g, '\n');
      },
      openFind: vi.fn(),
      screenText: () => o.screen?.() ?? '› ',
    });
    return chunks;
  }

  /** The hub's chat routes: POST new answers the chat that imports S1. */
  function chatRoutes() {
    const posts: Array<{ path: string; body: unknown }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const u = new URL(String(input), 'http://localhost');
        if (init?.method === 'POST') posts.push({ path: u.pathname, body: JSON.parse(String(init.body)) });
        return new Response(
          JSON.stringify({
            chat: {
              id: 'c0000000000000099',
              kind: 'claude',
              cwd: '/work/proj',
              sessionId: S1,
              state: 'idle',
              status: 'idle',
              updated: '2026-11-30T10:00:00Z',
            },
          }),
          { status: 200 },
        );
      }),
    );
    return posts;
  }
  const IMPORTED = [
    { path: '/api/m/m/p/chat/new', body: { kind: 'claude', cwd: '/work/proj', resume: S1, import: true, workspace: 'w1' } },
  ];
  const FAST = { exitTimeoutMs: 1000, interruptMs: 500, gapMs: 5 };
  const toasts = () => useStore.getState().toasts;

  it('active CLI -> Chat exits the CLI with /exit and an Enter of its own, then imports the session into Chat', async () => {
    const chunks = fakeCli();
    const posts = chatRoutes();
    const rec = FakeHub.term('t1', {
      agent: 'claude',
      agent_status: 'idle',
      agent_session: S1,
      agent_session_source: 'pid',
    });
    expect(activeChatTarget(rec)).toEqual({ kind: 'claude', session: S1 });
    // Ambiguous session cannot switch.
    expect(activeChatTarget({ ...rec, agent_session_status: 'ambiguous' })).toBeUndefined();

    const p = switchActiveCliToChat('m', 't1', { kind: 'claude', session: S1 }, FAST);
    await vi.advanceTimersByTimeAsync(200);
    const opened = await p;
    expect(opened).toBe('c0000000000000099');
    // Ctrl+C clears the prompt; the command and its Enter go apart (one
    // write of both left "/exit" and a new line in Codex's prompt).
    expect(chunks).toEqual(['\x03', EXIT_COMMAND, '\r']);
    expect(posts).toEqual(IMPORTED);
    expect(toasts()).toEqual([]);
  });

  it.each(['pane', 'session', 'service', 'chat activation'])('cancels pending Enter when the %s changes', async (change) => {
    const chunks = fakeCli();
    const posts = chatRoutes();
    const start = () => switchActiveCliToChat('m', 't1', { kind: 'claude', session: S1 }, FAST);
    const pending = start();
    expect(await start()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(FAST.gapMs);
    let replacement: string[] = [];
    if (change === 'pane') replacement = fakeCli();
    if (change === 'chat activation') {
      fakeHubPlugins({ 'plugins.chat.enabled': { value: false, source: 'global' } });
      fakeHubPlugins();
    }
    if (change === 'service') serviceRegistry.provide(ChatImportService, chatImportApi);
    if (change === 'session') {
      hub.event('m', 'agent', 't1', {
        agent: 'claude',
        agent_session: '33333333-3333-4333-8333-333333333333',
        agent_session_source: 'pid',
      });
      await vi.advanceTimersByTimeAsync(0);
      hub.event('m', 'agent', 't1', { agent: 'claude', agent_session: S1, agent_session_source: 'pid' });
    }
    await vi.advanceTimersByTimeAsync(200);
    expect(await pending).toBeUndefined();
    expect(chunks).toEqual(['\x03', EXIT_COMMAND]);
    expect(replacement).toEqual([]);
    expect(posts).toEqual([]);
  });

  it('interrupts a running turn first, and goes on once the machine reports it stopped', async () => {
    vi.mocked(confirmDialog).mockClear();
    vi.mocked(confirmDialog).mockResolvedValueOnce(true);
    hub.event('m', 'agent', 't1', { agent: 'claude', agent_status: 'working', agent_session: S1, agent_session_source: 'pid' });
    await vi.advanceTimersByTimeAsync(0);
    let stopped = false;
    const chunks = fakeCli({
      interrupt: () => {
        if (stopped) return;
        stopped = true;
        setTimeout(() => hub.event('m', 'agent', 't1', { agent_status: 'idle' }), 10);
      },
    });
    const posts = chatRoutes();
    const p = switchActiveCliToChat('m', 't1', { kind: 'claude', session: S1 }, FAST);
    await vi.advanceTimersByTimeAsync(200);
    expect(await p).toBe('c0000000000000099');
    expect(confirmDialog).toHaveBeenCalledTimes(1);
    expect(chunks).toEqual(['\x03', '\x03', EXIT_COMMAND, '\r']);
    expect(posts).toEqual(IMPORTED);
  });

  it('types nothing into a list or dialog on screen, says why and shows the terminal', async () => {
    // Codex's question near a rate limit, which Ctrl+C does not close here.
    const list = [
      '  Approaching rate limits',
      '› 1. Switch to gpt-5.1-codex-mini',
      '  2. Keep current model',
      '',
      '  Press enter to confirm or esc to go back',
    ];
    const chunks = fakeCli({ screen: () => list.join('\n') });
    const posts = chatRoutes();
    const p = switchActiveCliToChat('m', 't1', { kind: 'claude', session: S1 }, FAST);
    await vi.advanceTimersByTimeAsync(200);
    expect(await p).toBeUndefined();
    expect(chunks).toEqual(['\x03']);
    expect(posts).toEqual([]);
    const [toast] = toasts();
    expect(toast.msg).toBe(
      'Claude Code shows a list or dialog in the terminal, and Enter would pick its selected option. Answer or close it there, then try again.',
    );
    expect(toast.action?.label).toBe('Show Terminal');
    useTerminalPreviewState.getState().setMode('m', 't1', CurtainMode.Fullscreen);
    toast.action!.run();
    expect(useTerminalPreviewState.getState().panes[previewKey('m', 't1')]?.mode).toBe(CurtainMode.Cli);
  });

  it('types nothing more once the agent left the foreground, and imports once the machine reports it gone', async () => {
    hub.event('m', 'foreground', 't1', { pid: 200, name: 'claude', argv: ['claude'], cwd: '/work/proj' });
    await vi.advanceTimersByTimeAsync(0);
    const chunks = fakeCli({
      // Ctrl+C on an empty prompt quit it: the shell has the terminal, and
      // the machine reports the agent gone later.
      interrupt: () => {
        hub.event('m', 'foreground', 't1', { pid: 100, name: 'zsh', argv: ['-zsh'], cwd: '/work/proj' });
        setTimeout(
          () => hub.event('m', 'agent', 't1', { agent: null, agent_status: null, agent_session: null, agent_session_source: null }),
          40,
        );
      },
    });
    const posts = chatRoutes();
    const p = switchActiveCliToChat('m', 't1', { kind: 'claude', session: S1 }, FAST);
    await vi.advanceTimersByTimeAsync(200);
    expect(await p).toBe('c0000000000000099');
    expect(chunks).toEqual(['\x03']);
    expect(posts).toEqual(IMPORTED);
  });

  it('says which step failed: an agent that does not exit, or no terminal on the page', async () => {
    const chunks = fakeCli({ exits: false });
    const posts = chatRoutes();
    const p = switchActiveCliToChat('m', 't1', { kind: 'claude', session: S1 }, { ...FAST, exitTimeoutMs: 600 });
    await vi.advanceTimersByTimeAsync(800);
    expect(await p).toBeUndefined();
    expect(chunks).toEqual(['\x03', EXIT_COMMAND, '\r']);
    expect(posts).toEqual([]);
    expect(toasts().map((x) => x.msg)).toEqual([
      'Claude Code was sent /exit but had not exited after 1 s. It may be asking something in the terminal: answer it or quit Claude Code there, then click Continue in Chat.',
    ]);
    unreg?.();
    unreg = undefined;
    useStore.setState({ toasts: [] });
    const p2 = switchActiveCliToChat('m', 't1', { kind: 'claude', session: S1 }, FAST);
    await vi.advanceTimersByTimeAsync(50);
    expect(await p2).toBeUndefined();
    expect(toasts().map((x) => x.msg)).toEqual([
      'Claude Code could not be asked to exit: its terminal is not shown on this page. Show the terminal, then try again.',
    ]);
  });

  it('passes an AbortSignal to confirmDialog that aborts immediately when the terminal retires', async () => {
    vi.mocked(confirmDialog).mockClear();
    let capturedSignal: AbortSignal | undefined;
    let forceResolve: ((ok: boolean) => void) | undefined;
    vi.mocked(confirmDialog).mockImplementationOnce(
      (_opts, signal) =>
        new Promise((resolve) => {
          capturedSignal = signal;
          forceResolve = resolve;
          signal?.addEventListener('abort', () => resolve(false), { once: true });
        }),
    );
    hub.event('m', 'agent', 't1', { agent: 'claude', agent_status: 'working', agent_session: S1, agent_session_source: 'pid' });
    await vi.advanceTimersByTimeAsync(0);
    fakeCli();
    const posts = chatRoutes();

    const p = switchActiveCliToChat('m', 't1', { kind: 'claude', session: S1 }, FAST);
    try {
      await Promise.resolve();
      expect(confirmDialog).toHaveBeenCalledTimes(1);
      expect(capturedSignal).toBeInstanceOf(AbortSignal);
      expect(capturedSignal!.aborted).toBe(false);

      // Switching sessions retires the transfer and aborts confirmDialog immediately.
      hub.event('m', 'agent', 't1', {
        agent: 'claude',
        agent_status: 'working',
        agent_session: '33333333-3333-4333-8333-333333333333',
        agent_session_source: 'pid',
      });
      expect(capturedSignal!.aborted).toBe(true);
      expect(await p).toBeUndefined();
      expect(posts).toEqual([]);
    } finally {
      forceResolve?.(false);
      await p;
    }
  });

  it('wakes exitAgent early without waiting for exitTimeoutMs when retired mid-exit', async () => {
    const chunks = fakeCli({ exits: false });
    const posts = chatRoutes();
    const p = switchActiveCliToChat('m', 't1', { kind: 'claude', session: S1 }, { ...FAST, exitTimeoutMs: 12_000 });
    // Advance past the two small key gaps so exitAgent is blocked in waitGone(12_000).
    await vi.advanceTimersByTimeAsync(FAST.gapMs * 2 + 5);
    expect(chunks).toEqual(['\x03', EXIT_COMMAND, '\r']);

    let settled = false;
    void p.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    // Switching sessions keeps an agent live (gone() is false) while retiring this transfer.
    hub.event('m', 'agent', 't1', {
      agent: 'claude',
      agent_status: 'idle',
      agent_session: '33333333-3333-4333-8333-333333333333',
      agent_session_source: 'pid',
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(true);
    expect(await p).toBeUndefined();
    expect(posts).toEqual([]);
    expect(toasts()).toEqual([]);
  });

  it('completes importSession even when TerminalView unmounts after /exit and Enter during waitGone', async () => {
    const chunks = fakeCli({ exits: false });
    const posts = chatRoutes();
    const p = switchActiveCliToChat('m', 't1', { kind: 'claude', session: S1 }, { ...FAST, exitTimeoutMs: 12_000 });
    // Advance until /exit and \r have been sent and exitAgent is waiting in waitGone.
    await vi.advanceTimersByTimeAsync(FAST.gapMs * 2 + 5);
    expect(chunks).toEqual(['\x03', EXIT_COMMAND, '\r']);

    // Simulate TerminalView LRU eviction / unmount while the CLI is still shutting down.
    unreg?.();
    unreg = undefined;

    // CLI finishes exiting on the machine -> importSession must still open Chat without orphaning it.
    hub.event('m', 'agent', 't1', { agent: null, agent_status: null, agent_session: null, agent_session_source: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(await p).toBe('c0000000000000099');
    expect(posts).toEqual(IMPORTED);
    expect(toasts()).toEqual([]);
  });

  it('still shows the timeout failure toast when TerminalView unmounts after /exit and Enter', async () => {
    const chunks = fakeCli({ exits: false });
    const posts = chatRoutes();
    const p = switchActiveCliToChat('m', 't1', { kind: 'claude', session: S1 }, { ...FAST, exitTimeoutMs: 600 });
    await vi.advanceTimersByTimeAsync(FAST.gapMs * 2 + 5);
    expect(chunks).toEqual(['\x03', EXIT_COMMAND, '\r']);

    // Evict TerminalView before exitTimeoutMs expires.
    unreg?.();
    unreg = undefined;

    await vi.advanceTimersByTimeAsync(700);
    expect(await p).toBeUndefined();
    expect(posts).toEqual([]);
    expect(toasts().map((x) => x.msg)).toEqual([
      'Claude Code was sent /exit but had not exited after 1 s. It may be asking something in the terminal: answer it or quit Claude Code there, then click Continue in Chat.',
    ]);
  });

  it('Chat -> Local CLI renders direct one-click header button when session is resumable', async () => {
    applyStates(
      'm',
      [
        {
          id: CHAT,
          kind: 'claude',
          cwd: '/work/proj',
          sessionId: S1,
          title: 'Fix preview',
          state: 'idle',
          status: 'idle',
          seq: 1,
          updated: '2026-11-30T10:00:00Z',
        },
      ],
      true,
    );

    // The actions the chat says in its pane's header, drawn as the header
    // draws them (PaneHeader.tsx).
    const store = createPaneHeaderStore();
    function Header() {
      const { actions } = usePaneHeaderContent(store);
      return createElement(PaneHeaderActions, { config: { actions }, label: 'Chat' });
    }
    await act(async () => {
      root.render(
        createElement(
          'div',
          null,
          createElement(Header),
          createElement(
            PaneHeaderSlot.Provider,
            { value: store },
            createElement(ChatHeaderActions, { m: 'm', pane: 'view:v1', view: VIEW }),
          ),
        ),
      );
    });

    const btn = host.querySelector<HTMLButtonElement>('button[data-action="chat.terminal"]');
    expect(btn).not.toBeNull();
    expect(btn!.getAttribute('aria-label')).toBe('Continue in Terminal');
  });
});
