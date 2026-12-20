// The coding agent's preview on a terminal's page (terminal/preview.ts,
// ui/TerminalPreview.tsx: the web UI's curtain over the phone's terminal),
// in the app on a link the test answers by hand, with the real emulator
// (vtStage.ts):
//
//   - an agent whose transcript the preview reads, its session told by the
//     hub, opens as its preview (the transcript, the agent's own queue, the
//     Send to Terminal bar, no key bar); any other terminal is the terminal
//     alone;
//   - the bar's switch folds and opens it, remembered per terminal, with no
//     split while the phone is upright and no pill over the folded terminal;
//     a session the hub finds while the user types in the terminal is held
//     folded, the switch marked, until the user opens it;
//   - an agent waiting in the terminal folds it (also when the page is
//     entered with it waiting), and it goes back once the agent goes on;
//   - Send to Terminal types a bracketed paste, then Enter 250 ms later, and
//     refuses a screen that ends in a list or a terminal not attached;
//   - an ambiguous session offers its candidates; a choice of unknown
//     outcome is kept in doubt and never sent again by itself;
//   - the transcript's pages go in their own queue, end when the page is
//     left, and go on from where they were after the session came back.
import { fillInput } from '@workspace/ui/testing/input';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@workspace/terminal/vt/module', async (a) => (await import('./vtStage.ts')).moduleMock(a));
vi.mock('@workspace/terminal/vt/atlas', async (a) => (await import('./vtStage.ts')).atlasMock(a));
vi.mock('@workspace/terminal/vt/renderer', async (a) => (await import('./vtStage.ts')).rendererMock(a));

import { CurtainMode, previewKey, useTerminalPreviewState } from '@workspace/session-views/terminalPreview/state';
import { clientScope } from '@workspace/client-core/clientScope';
import { tooltipText } from '@workspace/ui/testing';
import { App } from '../App.tsx';
// The page's chunks, loaded before the clock is the test's.
import '../ui/TerminalPreview.tsx';
import '../ui/TerminalScreen.tsx';
import { navigateBack } from '../app/navigation.ts';
import { t } from '../i18n/index.ts';
import type { MobileOpsClient } from '../ops/index.ts';
import { useMobileStore } from '../state/mobileStore.ts';
import { MemoryIndexedDbDriver, MobileNamespaceStore } from '../storage/index.ts';
import { createFakeLink, type FakeLink, type SentOp } from './fakeLink.ts';
import { at, startAt } from './screens.ts';
import { PAIRING } from './homeFixture.ts';
import { stage, view } from './vtStage.ts';
import { teardown } from './teardown.ts';

const M = 'local';
const T = 't1';
const S = '0193a4f2-7c1e-7d40-9b2a-5e8f6a1c3d70';
const S2 = '0193a4f2-9a07-7f15-8c3e-2d4b6f8a0e91';
const enc = (s: string) => new TextEncoder().encode(s);

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let unstage: () => void = () => {};
let fake: FakeLink;
let ops: MobileOpsClient;
let store: MobileNamespaceStore;

const record = (extra: Record<string, unknown> = {}) => ({
  address: T,
  state: 'live',
  title: 'claude',
  cwd: '/home/dev/proj',
  pid: 42,
  cols: 100,
  rows: 30,
  agent: 'claude',
  agent_status: 'idle',
  agent_session: S,
  agent_session_source: 'pid',
  ...extra,
});

const flush = async (ms = 0) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};
const sent = (op: string): SentOp[] => fake.sent.filter((s) => s.op === op);
async function untilSent(op: string, n = 1): Promise<SentOp> {
  for (let i = 0; i < 200 && sent(op).length < n; i++) await flush(10);
  const all = sent(op);
  if (all.length < n) throw new Error(`no ${op} #${n}`);
  return all[n - 1]!;
}
const $ = <E extends Element = HTMLElement>(sel: string) => container!.querySelector<E>(sel);
const shownForm = () => $('.tp-curtain')?.getAttribute('data-curtain-mode') ?? (container!.querySelector('.tp-layer') ? 'cli' : null);

/** The transcript's first page: a prompt and the agent's answer. */
function firstPage(next = 2) {
  return {
    tails: [
      {
        kind: 'claude',
        session: S,
        file: 'f1',
        first: 0,
        next,
        events: [
          { seq: 0, t: 'user', content: [{ type: 'text', text: 'Fix the flaky reconnect test' }] },
          {
            seq: 1,
            t: 'update',
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'The **backoff timer** outlived the session.' },
            },
          },
        ],
      },
    ],
  };
}

/** The app on the terminal's page, its record as given, the link the test's. */
async function open(rec: Record<string, unknown> | null = record()): Promise<void> {
  startAt(at({ page: 'terminal', machineId: M, terminal: T }));
  useMobileStore.setState({
    locale: 'en',
    connectionStatus: 'disconnected',
    uncertainActions: [],
    machines: [{ id: M, label: 'workstation', kind: 'local', status: 'ready', info: { home: '/home/dev' } }],
    terminalRecords: rec ? { [M]: { [T]: rec as never } } : {},
  });
  let client: MobileOpsClient | null = null;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<App cloud={null} store={store} autoConnect={false} onOpsClientReady={(c) => (client = c)} />);
  });
  ops = client!;
  fake = createFakeLink();
  act(() => {
    ops.attachLink(fake.link);
    useMobileStore.getState().setConnection({ status: 'connected' });
  });
  await flush(50);
}

/** The terminal attached (its pane takes what is sent), with output. */
async function attachTerminal(output = '> '): Promise<void> {
  const sub = await untilSent('terminal.subscribe');
  await act(async () => {
    fake.emit({ v: 1, event: 'terminal.attached', data: { machineId: M, terminal: T, s: 7, cols: 100, rows: 30 } });
    sub.resolve({ stream: 7, cols: 100, rows: 30 });
  });
  await act(async () => {
    fake.emit({ v: 1, event: 'terminal.output', data: { machineId: M, terminal: T, s: 7, data: enc(output) } });
  });
  await flush(700);
  for (const s of fake.sent) if (s.op === 'terminal.ack' || s.op === 'terminal.answer') s.resolve({});
}

/** The hub tells the terminal's agent anew (the machine followed). */
async function agentEvent(data: Record<string, unknown>): Promise<void> {
  await act(async () => {
    fake.emit({
      v: 1,
      event: 'terminal.update',
      data: {
        machineId: M,
        msg: {
          t: 'event',
          m: M,
          type: 'agent',
          terminal: T,
          data: {
            agent: 'claude',
            agent_status: 'idle',
            agent_session: S,
            agent_session_source: 'pid',
            agent_session_status: null,
            ...data,
          },
        },
      },
    });
  });
  await flush(20);
}

async function typeInSendBar(text: string): Promise<void> {
  const input = $<HTMLTextAreaElement>('[data-send-bar="true"] textarea.conv-input')!;
  await fillInput(input, text);
  await act(async () => $<HTMLButtonElement>('[data-send-bar="true"] .conv-send')!.click());
}

function landscape(on: boolean): void {
  vi.stubGlobal('matchMedia', (q: string) => ({
    matches: q === '(orientation: landscape)' ? on : q === '(prefers-reduced-motion: reduce)',
    media: q,
    addEventListener() {},
    removeEventListener() {},
  }));
  // React Aria (the kit's) gives jsdom a screen orientation under test, a
  // landscape one, which the phone reads before the media query: the side
  // the phone is on is the test's.
  Reflect.defineProperty(window.screen, 'orientation', {
    value: Object.assign(new EventTarget(), { type: on ? 'landscape-primary' : 'portrait-primary' }),
    configurable: true,
    writable: true,
  });
}

beforeEach(async () => {
  store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
  const pairing = await store.savePairing({ ...PAIRING, hubId: 'hub_preview' });
  useMobileStore.setState({ account: null, pairings: [pairing], activeHubId: pairing.hubId, activePairingKey: pairing.nsKey });
  vi.useFakeTimers();
  unstage = stage();
  view.w = 390;
  view.h = 600;
  landscape(false);
  useTerminalPreviewState.getState().resetAll();
});

afterEach(() =>
  teardown(
    async () => {
      const r = root;
      root = null;
      if (r) await act(async () => r.unmount());
    },
    () => {
      container?.remove();
      container = null;
    },
    () => unstage(),
    () => vi.useRealTimers(),
  ),
);

describe('an agent’s terminal', () => {
  it('opens as its preview: the transcript and the Send to Terminal bar, no key bar', async () => {
    // Markdown's renderer loads with the preview's chunk: its text is never
    // shown as it is (the renderer's loading form) first.
    let plain = false;
    const seen = new MutationObserver(() => (plain ||= !!document.querySelector('.markdown-plain')));
    seen.observe(document.body, { childList: true, subtree: true });
    await open();
    const first = await untilSent('agents.tail');
    expect(first.params).toEqual({ machineId: M, s: `claude~${S}~0~b` });
    expect(shownForm()).toBe(CurtainMode.Fullscreen);
    expect($('[data-send-bar="true"]')).not.toBeNull();
    expect($('.m-keybar')).toBeNull();
    // The bar's switch leads to the terminal.
    expect($('[data-preview-switch]')?.getAttribute('data-preview-switch')).toBe('terminal');
    first.resolve(firstPage());
    await flush(20);
    expect($('.tp-curtain')!.textContent).toContain('Fix the flaky reconnect test');
    expect($('.tp-curtain .conv-agent strong')?.textContent).toBe('backoff timer');
    seen.disconnect();
    expect(plain).toBe(false);
    // A message the user typed while the agent works: held in the agent's
    // own queue, as its transcript tells (the long poll's next page).
    const live = await untilSent('agents.tail', 2);
    live.resolve({
      tails: [
        {
          kind: 'claude',
          session: S,
          file: 'f1',
          first: 2,
          next: 3,
          events: [{ seq: 2, t: 'queue', state: 'enqueue', key: 'k1', content: [{ type: 'text', text: 'Also update the docs.' }] }],
        },
      ],
    });
    await flush(50);
    expect($('.tp-curtain .conv-agent-queue')?.textContent).toContain('Also update the docs.');
    expect($('.tp-curtain .conv-agent-queue')?.textContent).toContain('Queued in Claude Code');
    // Each next page is a long poll from where the last ended.
    expect(live.params).toEqual({ machineId: M, s: `claude~${S}~2`, wait: 10_000 });
    expect((await untilSent('agents.tail', 3)).params).toEqual({ machineId: M, s: `claude~${S}~3`, wait: 10_000 });
    // Nothing was stored: the form is the phone's default until the user picks one.
    expect(useTerminalPreviewState.getState().panes[previewKey(M, T)]).toBeUndefined();
  });

  it('is the terminal alone without a transcript, without a told session, or with no agent', async () => {
    for (const rec of [
      record({ agent: 'gemini', agent_session: undefined, agent_session_source: undefined }),
      record({ agent_session: undefined, agent_session_source: undefined }),
      { address: T, state: 'live', title: 'zsh', cols: 100, rows: 30 },
    ]) {
      await open(rec);
      expect($('.tp-layer')).toBeNull();
      expect($('[data-preview-switch]')).toBeNull();
      expect($('.m-keybar')).not.toBeNull();
      expect(sent('agents.tail')).toEqual([]);
      await act(async () => root!.unmount());
      root = null;
      container!.remove();
    }
  });

  it('switches between preview and terminal in the bar, remembered, with no split upright and no pill over the terminal', async () => {
    await open();
    (await untilSent('agents.tail')).resolve(firstPage());
    await flush(20);
    await act(async () => $<HTMLButtonElement>('[data-preview-switch]')!.click());
    expect(shownForm()).toBe(CurtainMode.Cli);
    expect($('.m-keybar')).not.toBeNull();
    // The bar switches the forms: no pill covers the terminal's first row.
    expect($('.tp-pull-pill')?.getAttribute('data-shown')).toBe('false');
    expect(useTerminalPreviewState.getState().panes[previewKey(M, T)]?.mode).toBe(CurtainMode.Cli);
    // A press on the hidden pill does nothing.
    await act(async () => {
      $('.tp-pull-pill')!.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerId: 1, clientY: 10 }),
      );
      window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1, clientY: 10 }));
    });
    await flush(20);
    expect(shownForm()).toBe(CurtainMode.Cli);
    // The switch opens the preview full (no split upright); its hint says what is there.
    expect($('[data-preview-switch]')?.getAttribute('data-preview-switch')).toBe('preview');
    expect($('[data-preview-switch]')?.getAttribute('aria-label')).toBe(t('preview.preview'));
    expect(tooltipText($<HTMLButtonElement>('[data-preview-switch]')!)).toBe(t('preview.previewHint'));
    await act(async () => $<HTMLButtonElement>('[data-preview-switch]')!.click());
    await flush(20);
    expect(shownForm()).toBe(CurtainMode.Fullscreen);
    expect(useTerminalPreviewState.getState().panes[previewKey(M, T)]?.mode).toBe(CurtainMode.Fullscreen);
    // The forms are switched in the page's bar, not the curtain's header.
    expect($('.tp-bar .segmented')).toBeNull();
  });

  it('offers the split on its side', async () => {
    landscape(true);
    view.w = 844;
    view.h = 250;
    useTerminalPreviewState.getState().setMode(M, T, CurtainMode.Cli);
    await open();
    await act(async () => $<HTMLButtonElement>('[data-preview-switch]')!.click());
    await flush(20);
    expect(shownForm()).toBe(CurtainMode.Split);
    // The key bar stays under a split.
    expect($('.m-keybar')).not.toBeNull();
  });

  it('holds a session found while the user types in the terminal folded, the switch marked, until opened', async () => {
    const unknown = record({ agent_session: undefined, agent_session_source: undefined });
    await open(unknown);
    await attachTerminal('$ ');
    expect($('.tp-layer')).toBeNull();
    // The user types into the terminal; then the hub finds the session.
    await act(async () => {
      $('.term-input')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', bubbles: true, cancelable: true }));
    });
    await agentEvent({});
    expect(shownForm()).toBe(CurtainMode.Cli);
    expect($('.m-keybar')).not.toBeNull();
    expect($('.tp-pull-pill')?.getAttribute('data-shown')).toBe('false');
    const sw = $<HTMLButtonElement>('[data-preview-switch]')!;
    expect(sw.getAttribute('data-held')).toBe('true');
    expect(sw.getAttribute('aria-label')).toBe('The agent’s preview is ready: show it');
    expect(tooltipText(sw)).toBe('The agent’s preview is ready: show it');
    expect($('[data-preview-switch] .m-bar-badge')).not.toBeNull();
    // Nothing was picked: the hold is the page's.
    expect(useTerminalPreviewState.getState().panes[previewKey(M, T)]).toBeUndefined();
    await act(async () => sw.click());
    await flush(20);
    expect(shownForm()).toBe(CurtainMode.Fullscreen);
    expect($('[data-preview-switch]')?.getAttribute('data-held')).toBeNull();
    expect($('.m-keybar')).toBeNull();
  });

  it('opens a session the phone learns of only after the page opened, the terminal focused', async () => {
    await open(null);
    $<HTMLTextAreaElement>('.term-input')?.focus();
    act(() => useMobileStore.getState().setMachineTerminals(M, [record() as never]));
    await flush(20);
    expect(shownForm()).toBe(CurtainMode.Fullscreen);
    expect($('[data-preview-switch]')?.getAttribute('data-held')).toBeNull();
  });

  it('opens a session found while the user does not type, and holds none on the page entered again', async () => {
    await open(record({ agent_session: undefined, agent_session_source: undefined }));
    await attachTerminal('$ ');
    await agentEvent({});
    expect(shownForm()).toBe(CurtainMode.Fullscreen);
    expect($('[data-preview-switch]')?.getAttribute('data-held')).toBeNull();
    // A hold lasts while its page shows.
    act(() => useTerminalPreviewState.getState().hold(M, T, true));
    await act(async () => root!.unmount());
    root = null;
    container!.remove();
    expect(useTerminalPreviewState.getState().held).toEqual({});
  });
});

describe('Fit to phone in the bar', () => {
  it('shows while the terminal is larger than the screen, sizes it with one tap and gives it back with another', async () => {
    await open({ address: T, state: 'live', title: 'zsh', pid: 42, cols: 100, rows: 30 });
    await attachTerminal('$ ');
    expect(clientScope()).not.toBe('');
    const fit = $<HTMLButtonElement>('[data-fit]')!;
    expect(fit).not.toBeNull();
    expect(fit.getAttribute('aria-pressed')).toBe('false');
    await act(async () => fit.click());
    await flush(50);
    const resize = await untilSent('terminal.resize');
    expect(resize.params).toMatchObject({ machineId: M, terminal: T });
    expect($('[data-fit]')!.getAttribute('aria-pressed')).toBe('true');
    resize.resolve({});
    await act(async () => $<HTMLButtonElement>('[data-fit]')!.click());
    await flush(50);
    expect((await untilSent('terminal.resize', 2)).params).toMatchObject({ cols: 100, rows: 30 });
  });

  it('is not in the bar over the preview', async () => {
    await open();
    await attachTerminal('$ ');
    expect(shownForm()).toBe(CurtainMode.Fullscreen);
    expect($('[data-fit]')).toBeNull();
  });
});

describe('an agent waiting in the terminal', () => {
  it('folds the preview onto the terminal and its keys, says so, and goes back once it goes on', async () => {
    await open();
    (await untilSent('agents.tail')).resolve(firstPage());
    await flush(20);
    expect(shownForm()).toBe(CurtainMode.Fullscreen);
    await agentEvent({ agent_status: 'blocked' });
    expect(shownForm()).toBe(CurtainMode.Cli);
    expect($('.m-keybar')).not.toBeNull();
    expect($('[data-preview-blocked]')?.textContent).toContain('Claude Code needs your answer in the terminal');
    // The form the user picked is still the preview.
    expect(useTerminalPreviewState.getState().panes[previewKey(M, T)]).toBeUndefined();
    await agentEvent({ agent_status: 'working' });
    expect(shownForm()).toBe(CurtainMode.Fullscreen);
    expect($('[data-preview-blocked]')).toBeNull();
    expect($('.m-keybar')).toBeNull();
  });

  it('shows the terminal from the start when the page is entered with the agent waiting', async () => {
    await open(record({ agent_status: 'blocked' }));
    expect(shownForm()).toBe(CurtainMode.Cli);
    expect($('[data-preview-blocked]')).not.toBeNull();
    expect($('.m-keybar')).not.toBeNull();
    // Opened while it waits: that holds until the user changes it.
    await act(async () => $<HTMLButtonElement>('[data-preview-switch]')!.click());
    expect(shownForm()).toBe(CurtainMode.Fullscreen);
    await agentEvent({ agent_status: 'working' });
    expect(shownForm()).toBe(CurtainMode.Fullscreen);
  });
});

describe('Send to Terminal', () => {
  it('types a bracketed paste, then Enter 250 ms later', async () => {
    await open();
    await attachTerminal();
    (await untilSent('agents.tail')).resolve(firstPage());
    await flush(20);
    await typeInSendBar('ship it');
    await flush(10);
    expect(sent('terminal.input').map((s) => s.params.data)).toEqual(['\x1b[200~ship it\x1b[201~']);
    await flush(260);
    expect(sent('terminal.input').map((s) => s.params.data)).toEqual(['\x1b[200~ship it\x1b[201~', '\r']);
  });

  it('refuses a terminal not attached, and a screen that ends in a list, offering the terminal', async () => {
    await open();
    (await untilSent('agents.tail')).resolve(firstPage());
    await flush(20);
    await typeInSendBar('ship it');
    await flush(10);
    expect(sent('terminal.input')).toEqual([]);
    expect($('[data-send-bar="true"] .conv-banner.error')?.textContent).toContain('Could not send input to the terminal');
    await attachTerminal('  1. Switch to a smaller model\r\n  2. Keep current model\r\n\r\n  Press enter to confirm or esc to go back');
    await typeInSendBar('ship it');
    await flush(300);
    expect(sent('terminal.input')).toEqual([]);
    const show = $<HTMLButtonElement>('[data-send-bar="true"] [data-failure-action]')!;
    expect(show.textContent).toBe('Show Terminal');
    await act(async () => show.click());
    await flush(20);
    expect(shownForm()).toBe(CurtainMode.Cli);
    expect($('.m-keybar')).not.toBeNull();
  });
});

describe('choosing the session', () => {
  it('offers the candidates of an ambiguous session, chooses one, and never sends a choice of unknown outcome again', async () => {
    await open(record({ agent_session: undefined, agent_session_source: undefined, agent_session_status: 'ambiguous' }));
    expect(shownForm()).toBe(CurtainMode.Fullscreen);
    const asked = await untilSent('agents.candidates');
    expect(asked.params).toEqual({ machineId: M, terminal: T });
    asked.resolve({
      generation: 'g',
      kind: 'claude',
      candidates: [
        { id: S, reason: 'open', cwd: '~/proj', title: 'Fix the flaky reconnect test' },
        { id: S2, reason: 'start', cwd: '~/proj' },
      ],
    });
    await flush(20);
    expect(sent('agents.tail')).toEqual([]);
    const rows = [...container!.querySelectorAll<HTMLButtonElement>('.tp-picker-row')];
    expect(rows.map((r) => r.dataset.session)).toEqual([S, S2]);
    await act(async () => rows[1]!.click());
    const choice = await untilSent('agents.choose');
    expect(choice.params).toEqual({ machineId: M, terminal: T, session: S2, generation: 'g' });
    // The session ends before the hub answers.
    await act(async () => fake.disconnect('wifi_drop'));
    await flush(20);
    expect(ops.getUncertainActions().map((u) => [u.kind, u.payload.session])).toEqual([['session', S2]]);
    expect($('.tp-picker-failure')?.textContent).toContain('not sent again by itself');
    const next = createFakeLink();
    fake = next;
    await act(async () => ops.attachLink(next.link));
    const refreshed = await untilSent('agents.candidates');
    expect($('.tp-picker-row')).toBeNull();
    refreshed.resolve({ kind: 'claude', candidates: [{ id: S, reason: 'open' }] });
    await flush(20);
    expect([...container!.querySelectorAll<HTMLButtonElement>('.tp-picker-row')].map((r) => r.dataset.session)).toEqual([S]);
    expect(sent('agents.choose')).toEqual([]);
  });
});

describe('the transcript’s pages', () => {
  it('end when the page is left', async () => {
    await open();
    (await untilSent('agents.tail')).resolve(firstPage());
    const poll = await untilSent('agents.tail', 2);
    // The long poll is the poll queue's, not a command's.
    expect(ops.inFlightOf('poll')).toBe(1);
    await act(async () => navigateBack());
    await flush(50);
    expect(poll.signal?.aborted).toBe(true);
    expect(ops.inFlightOf('poll')).toBe(0);
  });

  it('go on from where they were after the session came back', async () => {
    await open();
    (await untilSent('agents.tail')).resolve(firstPage(5));
    const poll = await untilSent('agents.tail', 2);
    expect(poll.params.s).toBe(`claude~${S}~5`);
    await act(async () => fake.disconnect('wifi_drop'));
    expect(ops.getUncertainActions()).toEqual([]);
    const next = createFakeLink();
    fake = next;
    await act(async () => ops.attachLink(next.link));
    const again = await untilSent('agents.tail');
    expect(again.params).toEqual({ machineId: M, s: `claude~${S}~5`, wait: 10_000 });
    expect($('.tp-curtain')!.textContent).toContain('Fix the flaky reconnect test');
  });
});
