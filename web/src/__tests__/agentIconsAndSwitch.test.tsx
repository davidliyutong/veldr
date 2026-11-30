// @vitest-environment jsdom
// Tests for Section 11.1 accompanying UI improvements:
// 1. Crisp colored vector SVG icons per agent kind (all 6 core agents)
// 2. Detected agent colored vector icon on terminal tabs (TerminalTabAgentIcon)
// 3. Bidirectional Chat <-> Local CLI switching (active CLI -> Chat & Chat -> CLI header button)
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentIcon } from '../components/AgentIcon';
import { TerminalTabAgentIcon } from '../components/terminalPreview/TerminalTabAgentIcon';
import { activeChatTarget, switchActiveCliToChat } from '../plugins/agents/switchToChat';
import { ChatHeader } from '../plugins/chat/ChatHeader';
import { kindIcon, brandKindIcon } from '../plugins/chat/ops';
import { applyStates } from '../plugins/chat/state';
import { registerPane } from '../state/panes';
import { useStore } from '../state/store';
import type * as L from '../term/layout';
import { FakeHub, settle } from './fakeTerms';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const S1 = '22222222-2222-4222-8222-222222222222';
const CHAT = 'c00000000000000a1';
const VIEW: L.PluginView = { id: 'v1', plugin: 'chat', kind: 'chat', chat: CHAT, agent: 'claude' };

describe('Colored vector SVG agent icons & terminal tab icons', () => {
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

  it('renders crisp colored vector SVGs for all 6 agents via AgentIcon, kindIcon, and brandKindIcon', async () => {
    const cases: Array<[string, string]> = [
      ['claude', 'var(--usage-claude)'],
      ['codex', 'var(--usage-codex)'],
      ['agy', 'var(--usage-antigravity)'],
      ['kimi', 'var(--usage-kimi)'],
      ['grok', 'var(--usage-grok)'],
      ['opencode', 'var(--usage-opencode)'],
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

  it('displays detected agent colored icon on terminal tabs and removes it when agent leaves', async () => {
    const hub = new FakeHub();
    hub.machine('m', [FakeHub.term('t1', { pid: 100, agent: 'kimi', agent_status: 'idle' })], {
      version: 2,
      workspaces: [{ id: 'w1', name: '', cwd: '/work', tabs: [{ root: { terminal: 't1' }, focused: 't1' }], selected: 0 }],
      selected: 0,
    });
    hub.install().subscribe('m');
    await settle();

    const tab: L.Tab = { root: { terminal: 't1' }, focused: 't1' };
    await act(async () => {
      root.render(createElement(TerminalTabAgentIcon, { m: 'm', tab }));
    });
    const icon = host.querySelector<HTMLElement>('.tab-kind.ai-logo')!;
    expect(icon).not.toBeNull();
    expect(icon.style.color).toBe('var(--usage-kimi)');
    expect(icon.querySelector('svg')).not.toBeNull();

    // Agent exits -> tab icon disappears.
    await act(async () => {
      hub.event('m', 'agent', 't1', { agent: null, agent_status: null });
      await settle();
    });
    expect(host.querySelector('.tab-kind.ai-logo')).toBeNull();
  });
});

describe('Bidirectional Chat <-> Local CLI switching', () => {
  let host: HTMLDivElement;
  let root: Root;
  let hub: FakeHub;
  let unreg: (() => void) | undefined;

  beforeEach(async () => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    useStore.setState({ viewOnly: false, toasts: [] });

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
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    unreg?.();
    vi.restoreAllMocks();
  });

  it('active CLI -> Chat gracefully exits active CLI and imports the session into Chat', async () => {
    const sent: string[] = [];
    const dec = new TextDecoder();
    unreg = registerPane('m', 't1', {
      focus: vi.fn(),
      type: (t) => sent.push(t),
      paste: (t) => sent.push(t),
      send: (b) => {
        sent.push(dec.decode(b));
        // Simulate CLI exiting right after receiving exit sequence.
        setTimeout(() => {
          hub.event('m', 'agent', 't1', { agent: null, agent_status: null, agent_session: null, agent_session_source: null });
        }, 15);
      },
      openFind: vi.fn(),
      screenText: () => '',
    });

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

    const rec = FakeHub.term('t1', {
      agent: 'claude',
      agent_status: 'idle',
      agent_session: S1,
      agent_session_source: 'pid',
    });
    expect(activeChatTarget(rec)).toEqual({ kind: 'claude', session: S1 });
    // Ambiguous session cannot switch.
    expect(activeChatTarget({ ...rec, agent_session_status: 'ambiguous' })).toBeUndefined();

    const opened = await switchActiveCliToChat('m', 't1', { kind: 'claude', session: S1 }, { exitTimeoutMs: 1000 });
    expect(opened).toBe('c0000000000000099');
    expect(sent.length).toBeGreaterThan(0);
    expect(posts).toEqual([
      { path: '/api/m/m/p/chat/new', body: { kind: 'claude', cwd: '/work/proj', resume: S1, import: true, workspace: 'w1' } },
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

    await act(async () => {
      root.render(createElement(ChatHeader, { m: 'm', pane: 'view:v1', view: VIEW, home: '/home/u' }));
    });

    const btn = host.querySelector<HTMLButtonElement>('button.chat-action-terminal');
    expect(btn).not.toBeNull();
    expect(btn!.getAttribute('aria-label')).toBe('Continue in Terminal');
  });
});
