// @vitest-environment jsdom
// Tests for Section 11.1 Terminal Advanced Preview Roll-Down Curtain:
// - 3 states (cli / split / fullscreen) preserving underlying terminal dimensions
// - Local UI state persistence (localStorage only, never layout)
// - Spring physics + magnetic edge snap + immediate snap when motion is reduced
// - Split mode preserves keyboard focus in underlying terminal
// - Fullscreen "Send to terminal" (bracketed paste, 250ms Enter delay, pre-paste
//   AND pre-Enter terminal state rechecks): the chat composer with a source
//   that types into the terminal (terminalComposer.ts), text only, its draft
//   kept per terminal, a dictation target, sending going to the transcript's end
// - Auto-slide-up to cli when detected agent enters `blocked`
// - Strict ambiguity rule (never fetches/renders transcript on ambiguous/guess)
// - Rich Conversation rendering with clean image placeholder blocks (no <img>)
// - The pull pill and the bottom handle riding the curtain's edge, one of them
//   always there; Switch Agent Preview Layout (agents.preview.cycle)
// - The curtain and its pill stacked in the terminal host, under the app's
//   overlays and other panes' menus
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../desktopHosts';
import { actions } from '../actions';
import { APP_SLUG, storage } from '../brand';
import { FRACTION_VAR, TerminalPreviewCurtain } from '../components/terminalPreview/TerminalPreviewCurtain';
import { DragClass } from '../drag';
import { cyclePreview, PREVIEW_CYCLE_COMMAND } from '../components/terminalPreview/cycle';
import { agentsPlugin } from '../plugins/agents';
import { collectBrowserShortcuts } from '../plugins/browser/BrowserLayer';
import { definePlugins } from '../plugins/registry';
import { useKeys } from '../keybindings';
import { commandEnabled, runCommand } from '../keymap';
import {
  BRACKETED_PASTE_END,
  BRACKETED_PASTE_START,
  ENTER_DELAY_MS,
  sanitizeForBracketedPaste,
  sendToTerminal,
} from '../components/terminalPreview/sendToTerminal';
import { animateSpring, prefersReducedMotion, resolveSnapTarget } from '../components/terminalPreview/spring';
import {
  CurtainMode,
  TERMINAL_PREVIEW_STORAGE_KEY,
  nextMode,
  previewKey,
  reloadTerminalPreviewState,
  useTerminalPreviewState,
} from '../components/terminalPreview/state';
import { createTranscriptSource } from '../components/terminalPreview/transcript';
import { clearDrafts } from '../conversation/Composer';
import { useConversationAiHooks } from '../conversation/aiHooks';
import type { MachineState } from '../lib/machine';
import { clearInputHistory, inputHistory, recordInput } from '../conversation/inputHistory';
import { forgetClientScope, setClientScope } from '../lib/clientScope';
import { terminalComposerId } from '../components/terminalPreview/terminalComposer';
import { t } from '../i18n';
import { useSettings } from '../settings';
import { registerPane, type PaneHandle } from '../state/panes';
import { useStore } from '../state/store';
import { terms } from '../state/terms';
import { extended } from './extended';
import { FakeHub, settle } from './fakeTerms';
import { withPlugins } from './fixtures';
import { tooltipText } from './tooltipText';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const S1 = '11111111-1111-4111-8111-111111111111';
const dec = new TextDecoder();

/** The Send to Terminal bar's parts: the composer's field, its send button,
 * the banner of a refusal and that banner's action. */
const sendBar = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-send-bar="true"]');
const sendInput = (host: HTMLElement) => host.querySelector<HTMLTextAreaElement>('[data-send-bar="true"] textarea.conv-input')!;
const sendButton = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('[data-send-bar="true"] .conv-send')!;
const sendError = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-send-bar="true"] .conv-banner.error');
const sendErrorAction = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('[data-send-bar="true"] [data-failure-action]')!;

/** Reduced motion as the motion setting gives it (the root's data-motion),
 * and the system's query to match. */
function mockReducedMotion(reduced: boolean) {
  if (reduced) document.documentElement.dataset.motion = 'reduced';
  else delete document.documentElement.dataset.motion;
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn().mockImplementation((q: string) => ({
      matches: reduced && q === '(prefers-reduced-motion: reduce)',
      media: q,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

/** Codex 0.172's question near a rate limit, in place of its composer:
 * Enter picks "Switch to …", selected. */
const CODEX_RATE_LIMIT = [
  '› Fix the failing test',
  '',
  '• Done: the tests pass.',
  '',
  '  Approaching rate limits',
  '  Switch to gpt-5.1-codex-mini for lower credit usage?',
  '',
  '› 1. Switch to gpt-5.1-codex-mini  Uses fewer credits for upcoming turns',
  '  2. Keep current model',
  '  3. Keep current model (never show again)  Hide future rate limit reminders about switching models',
  '',
  '  Press enter to confirm or esc to go back',
].join('\n');

afterEach(() => {
  delete document.documentElement.dataset.motion;
});

describe('Terminal Preview Curtain — state, spring, and sendToTerminal primitives', () => {
  let hub: FakeHub;
  let unreg: (() => void) | undefined;
  let sentChunks: string[];
  let focusMock: ReturnType<typeof vi.fn<() => void>>;
  let screen: string;

  beforeEach(async () => {
    useTerminalPreviewState.getState().resetAll();
    useStore.setState({ viewOnly: false });
    useSettings.setState({ values: {} });
    mockReducedMotion(true);
    sentChunks = [];
    screen = '';
    focusMock = vi.fn<() => void>();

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

    const handle: PaneHandle = {
      focus: () => focusMock(),
      type: (text) => sentChunks.push(text),
      paste: (text) => sentChunks.push(text),
      send: (bytes) => sentChunks.push(dec.decode(bytes)),
      openFind: () => {},
      screenText: () => screen,
    };
    unreg = registerPane('m', 't1', handle);
  });

  afterEach(() => {
    unreg?.();
    vi.useRealTimers();
    useTerminalPreviewState.getState().resetAll();
  });

  it('persists curtain mode & split ratio in localStorage only (never mutates layout)', () => {
    const beforeLayout = JSON.stringify(terms.layout('m'));
    useTerminalPreviewState.getState().setMode('m', 't1', CurtainMode.Split);
    useTerminalPreviewState.getState().setSplitRatio('m', 't1', 0.62);

    const raw = storage.get(TERMINAL_PREVIEW_STORAGE_KEY);
    expect(raw).toBeTruthy();
    const parsed = JSON.parse(raw!);
    // The stored values are the modes' (CurtainMode), which a release keeps.
    expect(parsed[previewKey('m', 't1')]).toMatchObject({ mode: 'split', splitRatio: 0.62 });

    // Layout document on hub is completely untouched.
    expect(JSON.stringify(terms.layout('m'))).toBe(beforeLayout);

    // Reloading state from localStorage restores mode and ratio.
    useTerminalPreviewState.setState({ panes: {} });
    reloadTerminalPreviewState();
    expect(useTerminalPreviewState.getState().panes[previewKey('m', 't1')]).toMatchObject({
      mode: CurtainMode.Split,
      splitRatio: 0.62,
    });
  });

  it('keys a terminal by its machine and address, in the client’s scope where it sets one, and forgets a scope', () => {
    // The desktop app sets no scope: the keys are as they were.
    expect(previewKey('m', 't1')).toBe('m\0t1');
    expect(terminalComposerId('m', 't1')).toBe('terminal:m\nt1');
    try {
      setClientScope('acc/hub_a');
      useTerminalPreviewState.getState().setMode('m', 't1', CurtainMode.Split);
      recordInput(terminalComposerId('m', 't1'), 'typed on hub a');
      const a = previewKey('m', 't1');
      setClientScope('acc/hub_b');
      expect(previewKey('m', 't1')).not.toBe(a);
      expect(useTerminalPreviewState.getState().panes[previewKey('m', 't1')]).toBeUndefined();
      expect(inputHistory(terminalComposerId('m', 't1'))).toEqual([]);
      useTerminalPreviewState.getState().setMode('m', 't1', CurtainMode.Fullscreen);
      forgetClientScope('acc/hub_a');
      expect(Object.keys(JSON.parse(storage.get(TERMINAL_PREVIEW_STORAGE_KEY)!))).toEqual([previewKey('m', 't1')]);
      setClientScope('acc/hub_a');
      expect(useTerminalPreviewState.getState().panes[previewKey('m', 't1')]).toBeUndefined();
      expect(inputHistory(terminalComposerId('m', 't1'))).toEqual([]);
    } finally {
      setClientScope('');
      clearInputHistory();
    }
  });

  it('snaps magnetically at top/bottom edges and immediately when motion is reduced', () => {
    expect(resolveSnapTarget(0.08, 0)).toEqual({ mode: CurtainMode.Cli, targetFraction: 0 });
    expect(resolveSnapTarget(0.9, 0)).toEqual({ mode: CurtainMode.Fullscreen, targetFraction: 1 });
    expect(resolveSnapTarget(0.45, 0)).toEqual({ mode: CurtainMode.Split, targetFraction: 0.45, splitRatio: 0.45 });
    // Fast downward flick expands; fast upward flick collapses.
    expect(resolveSnapTarget(0.3, 2.0).mode).toBe(CurtainMode.Split);
    expect(resolveSnapTarget(0.7, 2.0).mode).toBe(CurtainMode.Fullscreen);
    expect(resolveSnapTarget(0.4, -2.0).mode).toBe(CurtainMode.Cli);

    // With motion reduced, animateSpring jumps directly without rAF.
    mockReducedMotion(true);
    expect(prefersReducedMotion()).toBe(true);
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame');
    const updates: number[] = [];
    let completed = false;
    animateSpring({
      from: 0,
      to: 0.5,
      onUpdate: (v) => updates.push(v),
      onComplete: () => {
        completed = true;
      },
    });
    expect(updates).toEqual([0.5]);
    expect(completed).toBe(true);
    expect(rafSpy).not.toHaveBeenCalled();
    rafSpy.mockRestore();
  });

  it('springs from the first frame without a bounce, and hands its speed on when interrupted', () => {
    mockReducedMotion(false);
    const frames = new Map<number, FrameRequestCallback>();
    let ids = 0;
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      frames.set(++ids, cb);
      return ids;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
    let at = 5000;
    /** n frames, 16 ms apart. */
    const run = (n: number) => {
      for (let i = 0; i < n && frames.size; i++) {
        const [id, cb] = frames.entries().next().value!;
        frames.delete(id);
        cb((at += 16));
      }
    };
    try {
      const values: Array<[number, number]> = [];
      let done = false;
      animateSpring({ from: 0, to: 0.5, onUpdate: (v, vel) => values.push([v, vel]), onComplete: () => (done = true) });
      // The first frame moves it already.
      run(1);
      expect(values[0][0]).toBeGreaterThan(0);
      run(100);
      expect(done).toBe(true);
      // Critically damped: never back, never past the target, ending on it, still.
      const vs = values.map(([v]) => v);
      for (let i = 1; i < vs.length; i++) expect(vs[i]).toBeGreaterThanOrEqual(vs[i - 1]);
      expect(Math.max(...vs)).toBeLessThanOrEqual(0.5);
      expect(values[values.length - 1]).toEqual([0.5, 0]);
      expect(values.length * 16).toBeLessThan(600);

      // Interrupted on its way down: the next spring, up, goes on down a little
      // before it turns, with no kink.
      values.length = 0;
      const cancel = animateSpring({ from: 0, to: 1, onUpdate: (v, vel) => values.push([v, vel]) });
      run(5);
      cancel();
      const [pos, vel] = values[values.length - 1];
      expect(vel).toBeGreaterThan(0);
      const next: number[] = [];
      animateSpring({ from: pos, to: 0, velocity: vel, onUpdate: (v) => next.push(v) });
      run(1);
      expect(next[0]).toBeGreaterThan(pos);
      run(100);
      expect(next[next.length - 1]).toBe(0);
    } finally {
      vi.unstubAllGlobals();
      mockReducedMotion(true);
    }
  });

  it('sendToTerminal wraps text in bracketed paste, strips embedded markers, waits 250ms, and sends Enter', async () => {
    vi.useFakeTimers();
    expect(sanitizeForBracketedPaste(`hi${BRACKETED_PASTE_END}inject${BRACKETED_PASTE_START}\r\nnext`)).toBe('hiinject\nnext');

    const p = sendToTerminal('m', 't1', `hello${BRACKETED_PASTE_END} world`);
    // Immediately after call: bracketed paste sent, Enter NOT sent yet.
    expect(sentChunks).toEqual([`${BRACKETED_PASTE_START}hello world${BRACKETED_PASTE_END}`]);

    await vi.advanceTimersByTimeAsync(ENTER_DELAY_MS - 10);
    expect(sentChunks).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(20);
    const res = await p;
    expect(res).toEqual({ ok: true });
    expect(sentChunks).toEqual([`${BRACKETED_PASTE_START}hello world${BRACKETED_PASTE_END}`, '\r']);
  });

  it('sendToTerminal rechecks terminal state right before paste AND right before delayed Enter', async () => {
    vi.useFakeTimers();
    // 1. Blocked before paste -> sends NOTHING.
    hub.event('m', 'agent', 't1', { agent: 'claude', agent_status: 'blocked', agent_session: S1, agent_session_source: 'pid' });
    await vi.advanceTimersByTimeAsync(1);
    expect(await sendToTerminal('m', 't1', 'nope')).toEqual({ ok: false, reason: 'blocked' });
    expect(sentChunks).toEqual([]);

    // 2. Idle before paste, transitions to `blocked` during the 250ms wait -> sends paste, ABORTS Enter!
    hub.event('m', 'agent', 't1', { agent: 'claude', agent_status: 'idle', agent_session: S1, agent_session_source: 'pid' });
    await vi.advanceTimersByTimeAsync(1);
    const p = sendToTerminal('m', 't1', 'run check');
    expect(sentChunks).toEqual([`${BRACKETED_PASTE_START}run check${BRACKETED_PASTE_END}`]);

    // Agent becomes blocked before 250ms elapses!
    await vi.advanceTimersByTimeAsync(100);
    hub.event('m', 'agent', 't1', { agent: 'claude', agent_status: 'blocked', agent_session: S1, agent_session_source: 'pid' });
    await vi.advanceTimersByTimeAsync(200);
    expect(await p).toEqual({ ok: false, reason: 'blocked' });
    expect(sentChunks).toHaveLength(1); // NO '\r' sent!
  });

  // A list in place of the agent's prompt (Codex's question near a rate
  // limit, which the machine may not report blocked yet): the paste would
  // be lost and Enter would pick its selected option, the model switch.
  it('sendToTerminal sends nothing into a selection list on screen, before the paste or before Enter', async () => {
    vi.useFakeTimers();
    screen = CODEX_RATE_LIMIT;
    expect(await sendToTerminal('m', 't1', 'next step')).toEqual({ ok: false, reason: 'menu' });
    expect(sentChunks).toEqual([]);

    screen = '› ';
    const p = sendToTerminal('m', 't1', 'next step');
    expect(sentChunks).toEqual([`${BRACKETED_PASTE_START}next step${BRACKETED_PASTE_END}`]);
    screen = CODEX_RATE_LIMIT;
    await vi.advanceTimersByTimeAsync(ENTER_DELAY_MS + 10);
    expect(await p).toEqual({ ok: false, reason: 'menu' });
    expect(sentChunks).toHaveLength(1);
  });
});

describe('TerminalPreviewCurtain component behavior', () => {
  withPlugins([agentsPlugin]);
  let host: HTMLDivElement;
  let root: Root;
  let hub: FakeHub;
  let unreg: (() => void) | undefined;
  let focusMock: ReturnType<typeof vi.fn<() => void>>;
  let sentChunks: string[];
  let screen: string;

  beforeEach(async () => {
    useTerminalPreviewState.getState().resetAll();
    useStore.setState({ viewOnly: false });
    useSettings.setState({ values: {} });
    mockReducedMotion(true);
    clearInputHistory();
    clearDrafts();
    focusMock = vi.fn<() => void>();
    sentChunks = [];
    screen = '';

    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);

    hub = new FakeHub();
    hub.machine(
      'm',
      [
        FakeHub.term('t1', {
          pid: 100,
          cwd: '/work/proj',
          agent: 'opencode',
          agent_status: 'idle',
          agent_session: 'ses_live1234',
          agent_session_source: 'start',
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

    unreg = registerPane('m', 't1', {
      focus: () => focusMock(),
      type: (t) => sentChunks.push(t),
      paste: (t) => sentChunks.push(t),
      send: (b) => sentChunks.push(dec.decode(b)),
      openFind: () => {},
      screenText: () => screen,
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    unreg?.();
    useTerminalPreviewState.getState().resetAll();
  });

  it('cycles cli -> split (keeps focus in terminal) -> fullscreen (shows Send to terminal bar), renders rich transcript & image placeholders', async () => {
    const fetchTail = vi.fn(async (url: string) => {
      if (url.includes('~0~b')) {
        return {
          tails: [
            {
              kind: 'opencode',
              session: 'ses_live1234',
              file: 'f1',
              first: 0,
              next: 2,
              events: [
                {
                  seq: 0,
                  t: 'user',
                  content: [
                    { type: 'text', text: 'Inspect screenshot' },
                    { type: 'text', text: '', _meta: { [APP_SLUG]: { image: true } } },
                  ],
                },
                {
                  seq: 256,
                  t: 'update',
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: 'Looks sharp!' },
                  },
                },
              ],
            },
          ],
        };
      }
      // Keep long-poll pending until aborted.
      return new Promise<never>(() => {});
    });

    await act(async () => {
      root.render(
        createElement(TerminalPreviewCurtain, {
          m: 'm',
          terminal: 't1',
          focused: true,
          shown: true,
          sourceOptions: { fetchTail, waitMs: 5000 },
          enterDelayMs: 10,
        }),
      );
    });

    // Starts in cli mode with top pull-down pill and ZERO tail fetches.
    expect(host.querySelector('.tp-layer')?.getAttribute('data-curtain-mode')).toBe(CurtainMode.Cli);
    expect(host.querySelector('.tp-pull-pill')).not.toBeNull();
    expect(fetchTail).not.toHaveBeenCalled();

    // Switch to split mode -> fetches transcript and preserves focus in underlying terminal!
    focusMock.mockClear();
    await act(async () => {
      useTerminalPreviewState.getState().setMode('m', 't1', CurtainMode.Split);
    });
    for (let i = 0; i < 4; i++) await act(settle);

    expect(host.querySelector('.tp-curtain')?.getAttribute('data-curtain-mode')).toBe(CurtainMode.Split);
    expect(focusMock).toHaveBeenCalled();
    expect(fetchTail).toHaveBeenCalledTimes(1); // initial ~0~b only; suspends live long-poll while agent is idle
    expect(host.textContent).toContain('Inspect screenshot');
    expect(host.textContent).toContain('Looks sharp!');
    // Image renders as clean placeholder block, NEVER as <img>!
    expect(host.querySelector('[data-image-placeholder="true"]')).not.toBeNull();
    expect(host.querySelector('img')).toBeNull();
    // Split mode does NOT render fullscreen send bar.
    expect(host.querySelector('[data-send-bar="true"]')).toBeNull();

    // Switch to fullscreen -> shows bottom "Send to terminal" bar!
    await act(async () => {
      useTerminalPreviewState.getState().setMode('m', 't1', CurtainMode.Fullscreen);
    });
    expect(host.querySelector('[data-send-bar="true"]')).not.toBeNull();

    const input = sendInput(host);
    const sendBtn = sendButton(host);
    // The chat's composer, text only: no `+` menu of files, images or
    // preview, so its field and Send share one row.
    expect(sendBar(host)?.querySelector('.conv-composer')).not.toBeNull();
    expect(sendBar(host)?.querySelector('.conv-plus-btn')).toBeNull();
    expect(sendBar(host)?.querySelector<HTMLElement>('.conv-input-row')?.dataset.layout).toBe('inline');
    expect(input.getAttribute('aria-label')).toBe('Send to terminal');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(input, 'ship it');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    vi.useFakeTimers();
    try {
      await act(async () => {
        sendBtn.click();
        await vi.advanceTimersByTimeAsync(30);
      });
    } finally {
      vi.useRealTimers();
    }
    expect(sentChunks).toEqual([`${BRACKETED_PASTE_START}ship it${BRACKETED_PASTE_END}`, '\r']);
  });

  it('hides the curtain when the agents plugin is not registered (explicit usePluginOn)', async () => {
    await act(async () => definePlugins([]));
    await act(async () => {
      root.render(createElement(TerminalPreviewCurtain, { m: 'm', terminal: 't1', focused: true, shown: true }));
    });
    expect(host.querySelector('.tp-layer')).toBeNull();
  });

  // The transcript's files open as the chat pane's do, from the terminal's
  // pane: in split and full screen alike, a path under the home directory
  // (~/) and one relative to the terminal's directory.
  it('opens the files the transcript names, in split and full screen, from the terminal pane', async () => {
    const openSpy = vi.spyOn(actions, 'openPath').mockResolvedValue(undefined);
    const s = useStore.getState();
    const before = s.machines;
    s.setMachines([{ id: 'm', label: 'box', kind: 'ssh', status: 'ready', info: { home: '/home/u' } } as unknown as MachineState]);
    const fetchTail = vi.fn(async (url: string) => {
      if (url.includes('~0~b')) {
        return {
          tails: [
            {
              kind: 'opencode',
              session: 'ses_live1234',
              file: 'f1',
              first: 0,
              next: 1,
              events: [
                {
                  seq: 0,
                  t: 'update',
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: 'Check `~/notes.md:12:4` and src/app.ts:42:8' },
                  },
                },
              ],
            },
          ],
        };
      }
      return new Promise<never>(() => {});
    });
    try {
      await act(async () => {
        root.render(
          createElement(TerminalPreviewCurtain, {
            m: 'm',
            terminal: 't1',
            focused: true,
            shown: true,
            sourceOptions: { fetchTail, waitMs: 5000 },
          }),
        );
      });
      for (const mode of [CurtainMode.Split, CurtainMode.Fullscreen]) {
        openSpy.mockClear();
        await act(async () => {
          useTerminalPreviewState.getState().setMode('m', 't1', mode);
        });
        for (let i = 0; i < 60 && host.querySelectorAll('.conv-agent a[data-file-path]').length !== 2; i++) {
          await act(settle);
        }
        expect(host.querySelectorAll('.conv-agent a[data-file-path]')).toHaveLength(2);
        const [homeLink, relLink] = [...host.querySelectorAll<HTMLElement>('.conv-agent a[data-file-path]')];
        await act(async () => void homeLink.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
        expect(openSpy).toHaveBeenLastCalledWith('m', '/home/u/notes.md', { line: 12, col: 4, from: 't1' });
        await act(async () => void relLink.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
        expect(openSpy).toHaveBeenLastCalledWith('m', '/work/proj/src/app.ts', { line: 42, col: 8, from: 't1' });
      }
    } finally {
      openSpy.mockRestore();
      await act(async () => useStore.setState({ machines: before }));
    }
  });

  // The Send to Terminal bar: a list on the terminal's screen refuses the
  // message, says why and offers to show the terminal; ArrowUp recalls the
  // transcript's prompts and what was sent from here, ArrowDown the draft.
  it('refuses a message into a list on screen and recalls earlier prompts with ArrowUp', async () => {
    const fetchTail = vi.fn(async (url: string) => {
      if (url.includes('~0~b'))
        return {
          tails: [
            {
              kind: 'opencode',
              session: 'ses_live1234',
              file: 'f1',
              first: 0,
              next: 1,
              events: [{ seq: 0, t: 'user', content: [{ type: 'text', text: 'Inspect screenshot' }] }],
            },
          ],
        };
      return new Promise<never>(() => {});
    });
    useTerminalPreviewState.getState().setMode('m', 't1', CurtainMode.Fullscreen);
    await act(async () => {
      root.render(
        createElement(TerminalPreviewCurtain, {
          m: 'm',
          terminal: 't1',
          focused: true,
          shown: true,
          sourceOptions: { fetchTail, waitMs: 5000 },
          enterDelayMs: 10,
        }),
      );
    });
    for (let i = 0; i < 4; i++) await act(settle);
    expect(host.textContent).toContain('Inspect screenshot');

    const input = () => sendInput(host);
    const setValue = (v: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input(), v);
        input().dispatchEvent(new Event('input', { bubbles: true }));
      });
    const send = async () => {
      vi.useFakeTimers();
      try {
        await act(async () => {
          sendButton(host).click();
          await vi.advanceTimersByTimeAsync(30);
        });
      } finally {
        vi.useRealTimers();
      }
    };
    const press = async (key: string) => {
      const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      await act(async () => void input().dispatchEvent(ev));
      return ev.defaultPrevented;
    };

    screen = CODEX_RATE_LIMIT;
    await setValue('ship it');
    await send();
    expect(sentChunks).toEqual([]);
    expect(sendError(host)?.textContent).toContain('OpenCode shows a list or dialog in the terminal');
    expect(input().value).toBe('ship it');
    await act(async () => sendErrorAction(host).click());
    expect(useTerminalPreviewState.getState().panes[previewKey('m', 't1')]?.mode).toBe(CurtainMode.Cli);

    // The draft is the terminal's: folded and opened again, it is there.
    screen = '';
    await act(async () => useTerminalPreviewState.getState().setMode('m', 't1', CurtainMode.Fullscreen));
    for (let i = 0; i < 2; i++) await act(settle);
    expect(input().value).toBe('ship it');
    expect(sendError(host)).toBeNull();
    await send();
    expect(sentChunks).toEqual([`${BRACKETED_PASTE_START}ship it${BRACKETED_PASTE_END}`, '\r']);
    expect(input().value).toBe('');

    // What was sent comes first (the transcript does not have it yet), then the transcript's.
    expect(await press('ArrowUp')).toBe(true);
    expect(input().value).toBe('ship it');
    expect(await press('ArrowUp')).toBe(true);
    expect(input().value).toBe('Inspect screenshot');
    expect(await press('ArrowUp')).toBe(false);
    expect(await press('ArrowDown')).toBe(true);
    expect(input().value).toBe('ship it');
    expect(await press('ArrowDown')).toBe(true);
    expect(input().value).toBe('');
  });

  // The bar is the chat composer: an IME's Enter sends nothing, the field
  // keeps the keyboard while it sends, dictation may write into it, and
  // sending takes the transcript to its end, where it follows what comes.
  it('sends from the chat composer: an IME composition is safe, dictation reaches it and the transcript goes to its end', async () => {
    const fetchTail = vi.fn(async (url: string) => {
      if (url.includes('~0~b'))
        return {
          tails: [
            {
              kind: 'opencode',
              session: 'ses_live1234',
              file: 'f1',
              first: 0,
              next: 2,
              events: [
                { seq: 0, t: 'user', content: [{ type: 'text', text: 'Inspect screenshot' }] },
                {
                  seq: 256,
                  t: 'update',
                  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Looks sharp!' } },
                },
              ],
            },
          ],
        };
      return new Promise<never>(() => {});
    });
    useTerminalPreviewState.getState().setMode('m', 't1', CurtainMode.Fullscreen);
    await act(async () => {
      root.render(
        createElement(TerminalPreviewCurtain, {
          m: 'm',
          terminal: 't1',
          focused: true,
          shown: true,
          sourceOptions: { fetchTail, waitMs: 5000 },
          enterDelayMs: 10,
        }),
      );
    });
    for (let i = 0; i < 4; i++) await act(settle);
    expect(host.textContent).toContain('Looks sharp!');

    // A dictation target, by the terminal.
    const target = useConversationAiHooks.getState().composers[terminalComposerId('m', 't1')];
    expect(target?.el).toBe(sendInput(host));
    await act(async () => void target!.insertText('ship it'));
    expect(sendInput(host).value).toBe('ship it');

    // An Enter that ends an IME composition sends nothing.
    vi.useFakeTimers();
    try {
      const ime = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
      Object.defineProperty(ime, 'keyCode', { value: 229 });
      await act(async () => void sendInput(host).dispatchEvent(ime));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30);
      });
      expect(sentChunks).toEqual([]);

      // Away from the transcript's end, a message sent takes it back there.
      const log = host.querySelector<HTMLElement>('[role="log"]')!;
      let top = 0;
      Object.defineProperty(log, 'scrollHeight', { configurable: true, get: () => 2000 });
      Object.defineProperty(log, 'clientHeight', { configurable: true, get: () => 500 });
      Object.defineProperty(log, 'scrollTop', { configurable: true, get: () => top, set: (v: number) => (top = v) });
      await act(async () => void log.dispatchEvent(new Event('scroll')));
      expect(host.querySelector('.conv-jump')).not.toBeNull();
      const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
      await act(async () => void sendInput(host).dispatchEvent(enter));
      expect(enter.defaultPrevented).toBe(true);
      expect(top).toBe(2000);
      expect(host.querySelector('.conv-jump')).toBeNull();
      // The field keeps the keyboard while the message goes (read-only, not disabled).
      expect(sendInput(host).disabled).toBe(false);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30);
      });
      expect(sentChunks).toEqual([`${BRACKETED_PASTE_START}ship it${BRACKETED_PASTE_END}`, '\r']);
      expect(sendInput(host).value).toBe('');
    } finally {
      vi.useRealTimers();
    }
  });

  // What the agent holds in its own queue (a message sent while it works,
  // Claude Code's queue-operation lines) shows under the transcript, read
  // only, until the agent takes it; its program's own entries do not show.
  const queueTail = (first: number, next: number, events: unknown[]) => ({
    tails: [{ kind: 'opencode', session: 'ses_live1234', file: 'f1', first, next, events }],
  });
  const heldTexts = () =>
    Array.from(host.querySelectorAll<HTMLElement>('[data-agent-queued]')).map((e) => e.querySelector('.conv-queued-text')?.textContent);
  async function showQueue(fetchTail: (url: string) => Promise<unknown>) {
    useTerminalPreviewState.getState().setMode('m', 't1', CurtainMode.Fullscreen);
    await act(async () => {
      root.render(
        createElement(TerminalPreviewCurtain, {
          m: 'm',
          terminal: 't1',
          focused: true,
          shown: true,
          sourceOptions: { fetchTail: fetchTail as never, waitMs: 5000 },
          enterDelayMs: 10,
        }),
      );
    });
    for (let i = 0; i < 4; i++) await act(settle);
  }
  const held = [
    { seq: 0, t: 'user', content: [{ type: 'text', text: 'Inspect screenshot' }] },
    { seq: 1, t: 'queue', state: 'enqueue', key: 'aaaaaaaaaaaaaaaa' },
    { seq: 2, t: 'queue', state: 'enqueue', key: 'bbbbbbbbbbbbbbbb', content: [{ type: 'text', text: 'and the docs' }] },
    { seq: 3, t: 'queue', state: 'enqueue', key: 'cccccccccccccccc', content: [{ type: 'text', text: 'and the tests' }] },
  ];

  it('shows the messages the agent holds in its own queue until it takes them', async () => {
    const taken = { seq: 4, t: 'queue', state: 'remove', key: 'bbbbbbbbbbbbbbbb' };
    await showQueue(async (url) => (url.includes('~0~b') ? queueTail(0, 5, [...held, taken]) : new Promise<never>(() => {})));
    expect(heldTexts()).toEqual(['and the tests']);
    const item = host.querySelector<HTMLElement>('[data-agent-queued]')!;
    expect(item.querySelector('.conv-queued-tag')?.textContent).toBe(t('conversation.agentQueue.tag', { agent: 'OpenCode' }));
    // Read-only, and not the send bar's: no edit, withdraw or steer.
    expect(item.querySelector('button')).toBeNull();
    expect(sendBar(host)!.querySelector('[data-agent-queued], .conv-queued')).toBeNull();
  });

  // As the transcript grows: live events wait for the view's next frame.
  extended('drops a message the agent takes while the preview follows the transcript', async () => {
    let live: ((v: unknown) => void) | undefined;
    await showQueue(async (url) => {
      if (url.includes('~0~b')) return queueTail(0, 4, held);
      if (!live) return new Promise<never>((r) => (live = r as (v: unknown) => void));
      return new Promise<never>(() => {});
    });
    expect(heldTexts()).toEqual(['and the docs', 'and the tests']);
    await vi.waitFor(() => expect(live).toBeDefined());
    // One taken into the running turn; then the first of the queue (the
    // program's own entry) and the next, each as a turn's prompt.
    await act(async () =>
      live!(
        queueTail(4, 8, [
          { seq: 4, t: 'queue', state: 'remove', key: 'bbbbbbbbbbbbbbbb' },
          { seq: 5, t: 'user', content: [{ type: 'text', text: 'and the docs' }] },
          { seq: 6, t: 'queue', state: 'dequeue' },
          { seq: 7, t: 'queue', state: 'dequeue' },
        ]),
      ),
    );
    // The view takes live events at its next frame (FRAME_WAIT_MS at the latest).
    await act(async () => void (await new Promise((r) => setTimeout(r, 1000))));
    expect(heldTexts()).toEqual([]);
  });

  // The bar shares the chat composer's interaction, not a chat's semantics:
  // while the agent works a message goes to the terminal at once (the agent
  // takes it as typed input), with no queue, steering or Stop and nothing
  // sent again later; a write that does not reach the terminal keeps the
  // draft and says so.
  it('sends to the terminal at once while the agent works, and keeps the draft when the write fails', async () => {
    const fetchTail = vi.fn(async (url: string) => {
      if (url.includes('~0~b'))
        return {
          tails: [
            {
              kind: 'opencode',
              session: 'ses_live1234',
              file: 'f1',
              first: 0,
              next: 1,
              events: [{ seq: 0, t: 'user', content: [{ type: 'text', text: 'Inspect screenshot' }] }],
            },
          ],
        };
      return new Promise<never>(() => {});
    });
    hub.event('m', 'agent', 't1', {
      agent: 'opencode',
      agent_status: 'working',
      agent_session: 'ses_live1234',
      agent_session_source: 'start',
    });
    useTerminalPreviewState.getState().setMode('m', 't1', CurtainMode.Fullscreen);
    await act(async () => {
      root.render(
        createElement(TerminalPreviewCurtain, {
          m: 'm',
          terminal: 't1',
          focused: true,
          shown: true,
          sourceOptions: { fetchTail, waitMs: 5000 },
          enterDelayMs: 10,
        }),
      );
    });
    for (let i = 0; i < 4; i++) await act(settle);
    const bar = sendBar(host)!;
    const setValue = (v: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(sendInput(host), v);
        sendInput(host).dispatchEvent(new Event('input', { bubbles: true }));
      });
    vi.useFakeTimers();
    try {
      const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

      // Nothing of a chat's turn: the field sends, as when the agent is idle.
      await setValue('and the docs');
      expect(bar.querySelector('.conv-stop')).toBeNull();
      expect(bar.querySelector('.conv-steer')).toBeNull();
      expect(bar.querySelector('.conv-queued')).toBeNull();
      expect(sendButton(host).getAttribute('aria-label')).toBe(t('conversation.send'));
      expect(sendButton(host).hasAttribute('aria-disabled')).toBe(false);
      await act(async () => void sendButton(host).click());
      // The paste is in the terminal at once; Enter follows its delay.
      expect(sentChunks).toEqual([`${BRACKETED_PASTE_START}and the docs${BRACKETED_PASTE_END}`]);
      await wait(30);
      expect(sentChunks).toEqual([`${BRACKETED_PASTE_START}and the docs${BRACKETED_PASTE_END}`, '\r']);
      expect(sendInput(host).value).toBe('');
      expect(bar.querySelector('.conv-queued')).toBeNull();
      // The agent going idle sends nothing again.
      await act(async () => {
        hub.event('m', 'agent', 't1', {
          agent: 'opencode',
          agent_status: 'idle',
          agent_session: 'ses_live1234',
          agent_session_source: 'start',
        });
      });
      await wait(30);
      expect(sentChunks).toHaveLength(2);

      // A pane that would drop the bytes (not attached) refuses them: the
      // draft stays, said in the preview's words.
      unreg?.();
      unreg = registerPane('m', 't1', {
        focus: () => {},
        type: (t) => sentChunks.push(t),
        paste: (t) => sentChunks.push(t),
        send: (b) => sentChunks.push(dec.decode(b)),
        canSend: () => false,
        openFind: () => {},
        screenText: () => '',
      });
      await setValue('one more');
      await act(async () => void sendButton(host).click());
      await wait(30);
      expect(sentChunks).toHaveLength(2);
      expect(sendError(host)?.textContent).toContain(t('agents.preview.sendFailed'));
      expect(sendInput(host).value).toBe('one more');

      // A write that throws is said the same way, the draft kept.
      unreg();
      unreg = registerPane('m', 't1', {
        focus: () => {},
        type: () => {},
        paste: () => {},
        send: () => {
          throw new Error('closed');
        },
        openFind: () => {},
        screenText: () => '',
      });
      await act(async () => void sendButton(host).click());
      await wait(30);
      expect(sendError(host)?.textContent).toContain(t('agents.preview.sendFailed'));
      expect(sendInput(host).value).toBe('one more');
    } finally {
      vi.useRealTimers();
    }
  });

  // The pull pill and the curtain's bottom handle ride the curtain's edge:
  // what was pressed stays under the pointer (the rest of the press is
  // followed on the window), and one of them is always there to take hold
  // of, whatever the form and while it changes.
  describe('pull pill and handle', () => {
    const LAYER_H = 400;
    const pointer = (type: string, clientY: number) =>
      new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, pointerId: 7, clientY });
    const mode = () => useTerminalPreviewState.getState().panes[previewKey('m', 't1')]?.mode ?? CurtainMode.Cli;
    const pill = () => host.querySelector<HTMLElement>('.tp-pull-pill');
    const pillShown = () => pill()?.getAttribute('data-shown') === 'true';
    const handle = () => host.querySelector<HTMLElement>('.tp-curtain .tp-handle');
    /** The fraction of the pane the curtain covers (FRACTION_VAR), on the layer. */
    const fraction = () => Number(host.querySelector<HTMLElement>('.tp-layer')!.style.getPropertyValue(FRACTION_VAR));
    /** Something to take hold of: the pill shown, or the open curtain's handle. */
    const holdable = () => pillShown() || !!handle();

    async function render() {
      const fetchTail = vi.fn(() => new Promise<never>(() => {}));
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        const h = this.classList.contains('tp-layer') ? LAYER_H : 0;
        return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: h, width: 0, height: h, toJSON: () => ({}) } as DOMRect;
      });
      await act(async () => {
        root.render(
          createElement(TerminalPreviewCurtain, { m: 'm', terminal: 't1', focused: true, shown: true, sourceOptions: { fetchTail } }),
        );
      });
    }

    async function renderPressed(y = 10) {
      await render();
      expect(pillShown()).toBe(true);
      await act(async () => {
        pill()!.dispatchEvent(pointer('pointerdown', y));
      });
      // Pressed: the pill stays where it was, under the pointer; the curtain
      // comes with the first move.
      expect(pillShown()).toBe(true);
      expect(pill()!.getAttribute('aria-hidden')).toBeNull();
      expect(host.querySelector('.tp-curtain')).toBeNull();
    }

    afterEach(() => vi.restoreAllMocks());

    it('opens the split curtain on a click, the handle taking over from the pill', async () => {
      await renderPressed();
      await act(async () => {
        window.dispatchEvent(pointer('pointerup', 11));
      });
      expect(mode()).toBe(CurtainMode.Split);
      const curtain = host.querySelector('.tp-curtain');
      expect(curtain?.getAttribute('data-curtain-mode')).toBe(CurtainMode.Split);
      // Its wheel and clicks are its own, not the terminal's (vt/pane.ts).
      expect(curtain?.hasAttribute('data-term-overlay')).toBe(true);
      expect(fraction()).toBe(0.5);
      // The pill slipped under the edge, into the curtain's handle.
      expect(handle()).not.toBeNull();
      expect(pillShown()).toBe(false);
      expect(pill()!.getAttribute('aria-hidden')).toBe('true');
    });

    it('follows a drag and snaps where it is let go', async () => {
      // A frame between events.
      let now = 1000;
      vi.spyOn(performance, 'now').mockImplementation(() => (now += 16));
      await renderPressed(10);
      await act(async () => {
        window.dispatchEvent(pointer('pointermove', 10 + 0.5 * LAYER_H));
      });
      expect(fraction()).toBe(0.5);
      expect(document.body.classList.contains(DragClass.ResizingRow)).toBe(true);
      // Far enough to open on a release: the handle at the edge, under the pointer.
      expect(handle()?.getAttribute('data-dragging')).toBe('true');
      expect(pillShown()).toBe(false);
      // Back near the top, where a release folds it: the pill again.
      await act(async () => {
        window.dispatchEvent(pointer('pointermove', 10 + 0.05 * LAYER_H));
      });
      expect(pillShown()).toBe(true);
      expect(holdable()).toBe(true);
      await act(async () => {
        window.dispatchEvent(pointer('pointermove', 10 + 0.95 * LAYER_H));
        window.dispatchEvent(pointer('pointerup', 10 + 0.95 * LAYER_H));
      });
      expect(mode()).toBe(CurtainMode.Fullscreen);
      expect(fraction()).toBe(1);
      expect(document.body.classList.contains(DragClass.ResizingRow)).toBe(false);
    });

    it('comes back when the press is cancelled', async () => {
      await renderPressed();
      await act(async () => {
        window.dispatchEvent(pointer('pointercancel', 10));
      });
      expect(mode()).toBe(CurtainMode.Cli);
      expect(pillShown()).toBe(true);
      expect(host.querySelector('.tp-curtain')).toBeNull();
      // Its listeners are gone with the press: a later release changes nothing.
      await act(async () => {
        window.dispatchEvent(pointer('pointerup', 10));
      });
      expect(mode()).toBe(CurtainMode.Cli);
    });

    it('leaves something to take hold of in every form, and folds from the handle', async () => {
      await render();
      for (const m of [CurtainMode.Split, CurtainMode.Fullscreen, CurtainMode.Cli, CurtainMode.Fullscreen, CurtainMode.Split] as const) {
        await act(async () => useTerminalPreviewState.getState().setMode('m', 't1', m));
        expect(holdable(), m).toBe(true);
        // Exactly one: the pill while folded, the handle while open.
        expect(pillShown(), m).toBe(m === CurtainMode.Cli);
        expect(!!handle(), m).toBe(m !== CurtainMode.Cli);
      }
      // Split at half the pane: the handle dragged up to the top folds it.
      await act(async () => {
        handle()!.dispatchEvent(pointer('pointerdown', 0.5 * LAYER_H - 6));
      });
      await act(async () => {
        window.dispatchEvent(pointer('pointermove', 0.02 * LAYER_H));
      });
      expect(pillShown()).toBe(true);
      expect(holdable()).toBe(true);
      await act(async () => {
        window.dispatchEvent(pointer('pointerup', 0.02 * LAYER_H));
      });
      expect(mode()).toBe(CurtainMode.Cli);
      expect(pillShown()).toBe(true);
      expect(host.querySelector('.tp-curtain')).toBeNull();
    });

    it('takes no flick from a pointer held still before its release', async () => {
      let now = 1000;
      vi.spyOn(performance, 'now').mockImplementation(() => now);
      await renderPressed(0);
      // Fast enough for a flick (several panes a second)...
      for (const f of [0.3, 0.45, 0.6]) {
        now += 16;
        await act(async () => window.dispatchEvent(pointer('pointermove', f * LAYER_H)));
      }
      // ...but held still a moment: split where it was, not full.
      now += 200;
      await act(async () => window.dispatchEvent(pointer('pointerup', 0.6 * LAYER_H)));
      expect(mode()).toBe(CurtainMode.Split);
      expect(useTerminalPreviewState.getState().panes[previewKey('m', 't1')]?.splitRatio).toBe(0.6);
    });
  });

  it('auto-slides up to cli and focuses terminal when agent enters blocked state', async () => {
    const fetchTail = vi.fn(() => new Promise<never>(() => {}));
    useTerminalPreviewState.getState().setMode('m', 't1', CurtainMode.Fullscreen);

    await act(async () => {
      root.render(
        createElement(TerminalPreviewCurtain, {
          m: 'm',
          terminal: 't1',
          focused: true,
          shown: true,
          sourceOptions: { fetchTail },
        }),
      );
    });
    expect(host.querySelector('.tp-curtain')?.getAttribute('data-curtain-mode')).toBe(CurtainMode.Fullscreen);
    focusMock.mockClear();

    // Agent enters blocked state (waiting on CLI confirmation prompt).
    await act(async () => {
      hub.event('m', 'agent', 't1', {
        agent: 'opencode',
        agent_status: 'blocked',
        agent_session: 'ses_live1234',
        agent_session_source: 'start',
      });
      await settle();
    });

    expect(useTerminalPreviewState.getState().panes[previewKey('m', 't1')]?.mode).toBe(CurtainMode.Cli);
    expect(host.querySelector('.tp-curtain')).toBeNull();
    expect(host.querySelector('[data-blocked-notice="true"]')).not.toBeNull();
    expect(focusMock).toHaveBeenCalled();

    // Clicking the × dismiss button inside .tp-blocked-toast clears the notice locally even while still blocked.
    const dismissBtn = host.querySelector<HTMLButtonElement>('.tp-blocked-toast [data-dismiss]')!;
    expect(dismissBtn).not.toBeNull();
    await act(async () => dismissBtn.click());
    expect(host.querySelector('[data-blocked-notice="true"]')).toBeNull();
    expect(useTerminalPreviewState.getState().panes[previewKey('m', 't1')]?.mode).toBe(CurtainMode.Cli);
  });

  it('enforces strict ambiguity rule: shows explicit hint and NEVER fetches transcript on ambiguous or guessed sessions', async () => {
    const fetchTail = vi.fn(() => new Promise<never>(() => {}));
    hub.event('m', 'agent', 't1', {
      agent: 'codex',
      agent_status: 'idle',
      agent_session: null,
      agent_session_source: null,
      agent_session_status: 'ambiguous',
    });
    await settle();
    useTerminalPreviewState.getState().setMode('m', 't1', CurtainMode.Split);

    await act(async () => {
      root.render(
        createElement(TerminalPreviewCurtain, {
          m: 'm',
          terminal: 't1',
          focused: true,
          shown: true,
          sourceOptions: { fetchTail },
        }),
      );
    });
    await act(settle);

    expect(host.querySelector('[data-preview-state="ambiguous"]')).not.toBeNull();
    expect(fetchTail).not.toHaveBeenCalled();

    // Also refuses legacy `guess` source!
    await act(async () => {
      hub.event('m', 'agent', 't1', {
        agent: 'codex',
        agent_status: 'idle',
        agent_session: S1,
        agent_session_source: 'guess',
        agent_session_status: null,
      });
      await settle();
    });
    expect(host.querySelector('[data-preview-state="ambiguous"]')).not.toBeNull();
    expect(fetchTail).not.toHaveBeenCalled();
  });

  // Choosing the session (SessionPicker.tsx): the machine's candidates in
  // the curtain when it cannot tell the session, a correction of a matched
  // or chosen one from the header, None of These, and a declined choice's
  // notice; nothing of it is a dialog, and the terminal keeps its keys.
  describe('choosing the session', () => {
    const S2 = '01a2378b-9432-75c2-88a8-d2fa1d9a90e0';
    const S3 = '01a2378b-d33e-7bc0-8a16-12a18d5e6e05';
    let calls: Array<{ url: string; method: string; body?: unknown }>;
    let chooseAnswer: unknown;

    beforeEach(() => {
      calls = [];
      chooseAnswer = { ok: true };
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        if (url.includes('/p/agents/candidates')) {
          return new Response(
            JSON.stringify({
              kind: 'codex',
              candidates: [
                { id: S2, reason: 'start', cwd: '~/proj', modified: Date.now() - 60_000, title: 'Fix the login bug' },
                { id: S3, reason: 'active', cwd: '~/proj', modified: Date.now() - 5_000 },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/p/agents/choose')) return new Response(JSON.stringify(chooseAnswer), { status: 200 });
        return new Response('{}', { status: 404 });
      });
    });
    afterEach(() => vi.restoreAllMocks());

    const agentEvent = async (data: Record<string, unknown>) => {
      await act(async () => {
        hub.event('m', 'agent', 't1', {
          agent: 'codex',
          agent_status: 'idle',
          agent_session: null,
          agent_session_source: null,
          agent_session_status: null,
          ...data,
        });
        await settle();
      });
    };
    const render = async (fetchTail = vi.fn(() => new Promise<never>(() => {}))) => {
      useTerminalPreviewState.getState().setMode('m', 't1', CurtainMode.Split);
      await act(async () => {
        root.render(
          createElement(TerminalPreviewCurtain, { m: 'm', terminal: 't1', focused: true, shown: true, sourceOptions: { fetchTail } }),
        );
      });
      await act(settle);
      return fetchTail;
    };
    const rows = () => [...host.querySelectorAll<HTMLButtonElement>('.tp-picker-row')];
    const click = async (el: Element | null) => {
      expect(el).not.toBeNull();
      await act(async () => {
        (el as HTMLElement).click();
        await settle();
      });
    };

    it('offers the candidates of an ambiguous session and chooses one', async () => {
      await agentEvent({ agent_session_status: 'ambiguous' });
      const fetchTail = await render();
      expect(host.querySelector('[data-preview-state="ambiguous"]')).not.toBeNull();
      expect(calls[0]).toMatchObject({ url: '/api/m/m/p/agents/candidates?terminal=t1', method: 'GET' });
      expect(rows().map((r) => r.dataset.session)).toEqual([S2, S3]);
      expect(rows()[0].textContent).toContain('Fix the login bug');
      expect(rows()[0].textContent).toContain('Started with this process');
      expect(rows()[0].textContent).toContain('~/proj');
      // Untitled: its short id, which tells sessions of the same minute apart.
      expect(rows()[1].textContent).toContain('Session 01a2378b…6e05');
      expect(host.querySelector('[role="dialog"]')).toBeNull();
      await click(rows()[1]);
      expect(calls.at(-1)).toEqual({ url: '/api/m/m/p/agents/choose', method: 'POST', body: { terminal: 't1', session: S3 } });
      expect(fetchTail).not.toHaveBeenCalled();
      // The machine reports the choice: the transcript is read.
      await agentEvent({ agent_session: S3, agent_session_source: 'user' });
      expect(host.querySelector('.tp-picker')).toBeNull();
      expect(fetchTail).toHaveBeenCalled();
      expect(host.querySelector('.tp-session-chip')?.textContent).toContain('Chosen by you');
    });

    it('corrects a matched session from the header, and None of These', async () => {
      await agentEvent({ agent_session: S2, agent_session_source: 'start' });
      await render();
      expect(host.querySelector('.tp-picker')).toBeNull();
      const chip = host.querySelector<HTMLButtonElement>('.tp-session-chip')!;
      expect(chip.dataset.sessionSource).toBe('start');
      expect(chip.textContent).toContain('Matched by time');
      await click(chip);
      expect(host.querySelector('[data-preview-state="choosing"]')).not.toBeNull();
      expect(rows()[0].getAttribute('aria-current')).toBe('true');
      // Cancel goes back to the transcript.
      await click([...host.querySelectorAll('.tp-picker-actions button')].find((b) => b.textContent === 'Cancel')!);
      expect(host.querySelector('.tp-picker')).toBeNull();
      await click(host.querySelector('.tp-session-chip'));
      await click(host.querySelector('[data-choice="none"]'));
      expect(calls.at(-1)).toEqual({ url: '/api/m/m/p/agents/choose', method: 'POST', body: { terminal: 't1', session: '' } });
      // The machine reports it declined: a notice that offers the choice again.
      await agentEvent({ agent_session_status: 'declined' });
      expect(host.querySelector('[data-preview-state="declined"]')).not.toBeNull();
      await click(host.querySelector('[data-preview-state="declined"] button'));
      expect(host.querySelector('[data-preview-state="choosing"]')).not.toBeNull();
    });

    it('says why a choice failed, and offers none on a read-only page', async () => {
      chooseAnswer = { ok: false, code: 'gone' };
      await agentEvent({ agent_session_status: 'ambiguous' });
      await render();
      await click(rows()[0]);
      expect(host.querySelector('.tp-picker-failure')?.textContent).toBe('The agent in this terminal has exited.');
      await act(async () => useStore.setState({ viewOnly: true }));
      // They stay out of the Tab order (typing goes on to the terminal) and
      // say why they cannot act: aria-disabled, a press choosing nothing.
      expect(rows().every((r) => r.getAttribute('aria-disabled') === 'true' && r.tabIndex === -1)).toBe(true);
      expect(host.querySelector('[data-choice="none"]')!.getAttribute('aria-disabled')).toBe('true');
      const sent = calls.length;
      await click(rows()[0]);
      expect(calls).toHaveLength(sent);
    });

    it('marks the pane header button while the session is to be chosen', async () => {
      await agentEvent({ agent_session_status: 'ambiguous' });
      const header = document.createElement('div');
      document.body.append(header);
      const headerRoot = createRoot(header);
      const headerAction = agentsPlugin.headerActions![0];
      const PreviewToggle = typeof headerAction === 'function' ? headerAction : headerAction.component;
      await act(async () => headerRoot.render(createElement(PreviewToggle, { m: 'm', terminal: 't1' } as never)));
      const btn = header.querySelector<HTMLButtonElement>('[data-agents-preview]')!;
      expect(btn.dataset.needsChoice).toBe('true');
      expect(tooltipText(btn)).toBe('Choose which Codex session this terminal runs');
      await agentEvent({ agent_session: S2, agent_session_source: 'fd' });
      expect(btn.dataset.needsChoice).toBeUndefined();
      await act(async () => headerRoot.unmount());
      header.remove();
    });
  });

  it('auto-folds on blocked without stealing focus when tab is hidden (shown=false)', async () => {
    const fetchTail = vi.fn(() => new Promise<never>(() => {}));
    useTerminalPreviewState.getState().setMode('m', 't1', CurtainMode.Split);

    await act(async () => {
      root.render(
        createElement(TerminalPreviewCurtain, {
          m: 'm',
          terminal: 't1',
          focused: false,
          shown: false,
          sourceOptions: { fetchTail },
        }),
      );
    });
    focusMock.mockClear();

    await act(async () => {
      hub.event('m', 'agent', 't1', {
        agent: 'opencode',
        agent_status: 'blocked',
        agent_session: 'ses_live1234',
        agent_session_source: 'start',
      });
      await settle();
    });

    expect(useTerminalPreviewState.getState().panes[previewKey('m', 't1')]?.mode).toBe(CurtainMode.Cli);
    expect(focusMock).not.toHaveBeenCalled();
  });

  it('wakes suspended curtain tailing immediately when terminal agent_status transitions to working and suspends again when done', async () => {
    const urls: string[] = [];
    const fetchTail = vi.fn((url: string, signal: AbortSignal) => {
      urls.push(url);
      if (url.includes('~0~b')) {
        return Promise.resolve({
          tails: [
            {
              kind: 'opencode',
              session: 'ses_live1234',
              file: 'f1',
              first: 0,
              next: 5,
              events: [{ seq: 0, t: 'user', content: [{ type: 'text', text: 'Quiet start' }] }],
            },
          ],
        });
      }
      if (!url.includes('wait=')) {
        return Promise.resolve({
          tails: [
            {
              kind: 'opencode',
              session: 'ses_live1234',
              file: 'f1',
              first: 5,
              next: 6,
              events: [
                {
                  seq: 1,
                  t: 'update',
                  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Final answer' } },
                },
              ],
            },
          ],
        });
      }
      return new Promise<never>((_res, rej) => {
        signal.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')), { once: true });
      });
    });

    useTerminalPreviewState.getState().setMode('m', 't1', CurtainMode.Split);
    await act(async () => {
      root.render(
        createElement(TerminalPreviewCurtain, {
          m: 'm',
          terminal: 't1',
          focused: true,
          shown: true,
          sourceOptions: { fetchTail, waitMs: 5000 },
        }),
      );
    });
    for (let i = 0; i < 4; i++) await act(settle);

    // Initially idle: only ~0~b ran, no long-poll started.
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain('~0~b');

    // Transition to working -> immediately starts wait=5000 live long-poll.
    await act(async () => {
      hub.event('m', 'agent', 't1', {
        agent: 'opencode',
        agent_status: 'working',
        agent_session: 'ses_live1234',
        agent_session_source: 'start',
      });
      await settle();
    });
    expect(urls).toHaveLength(2);
    expect(urls[1]).toContain('~5&wait=5000');

    // Transition to done -> aborts wait=5000 long-poll, runs one wait=0 catch-up, renders final text, and suspends!
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'] });
    try {
      await act(async () => {
        hub.event('m', 'agent', 't1', {
          agent: 'opencode',
          agent_status: 'done',
          agent_session: 'ses_live1234',
          agent_session_source: 'start',
        });
        await vi.advanceTimersByTimeAsync(0);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
      expect(urls).toHaveLength(3);
      expect(urls[2]).not.toContain('wait=');
      expect(host.textContent).toContain('Final answer');
    } finally {
      vi.useRealTimers();
    }
  });

  // Switch Agent Preview Layout (agents.preview.cycle; Cmd+Shift+V in the
  // desktop app on macOS): CLI, Split, Full and back, the keyboard going
  // with it, its key working from the Send to Terminal bar too.
  describe('Switch Agent Preview Layout', () => {
    const shownMode = () => host.querySelector('.tp-layer')?.getAttribute('data-curtain-mode');
    const savedKeys = useKeys.getState();
    afterEach(() => {
      useKeys.setState(savedKeys);
    });

    it('steps through the forms, the keyboard going with them', async () => {
      expect(([CurtainMode.Cli, CurtainMode.Split, CurtainMode.Fullscreen] as const).map(nextMode)).toEqual([
        CurtainMode.Split,
        CurtainMode.Fullscreen,
        CurtainMode.Cli,
      ]);
      const fetchTail = vi.fn(() => new Promise<never>(() => {}));
      await act(async () =>
        root.render(
          createElement(TerminalPreviewCurtain, { m: 'm', terminal: 't1', focused: true, shown: true, sourceOptions: { fetchTail } }),
        ),
      );
      focusMock.mockClear();
      await act(async () => void cyclePreview('m', 't1'));
      expect(shownMode()).toBe(CurtainMode.Split);
      expect(focusMock).toHaveBeenCalled();
      // Full: the terminal is out of sight, its Send to Terminal bar has the keyboard.
      await act(async () => void cyclePreview('m', 't1'));
      expect(shownMode()).toBe(CurtainMode.Fullscreen);
      const input = sendInput(host);
      expect(document.activeElement).toBe(input);
      // Its key there too (a field's keys are not the page's): back to the terminal.
      useKeys.setState({ effective: [{ key: 'cmd+shift+v', command: PREVIEW_CYCLE_COMMAND, when: 'terminal' }] });
      focusMock.mockClear();
      const ev = new KeyboardEvent('keydown', { key: 'V', code: 'KeyV', metaKey: true, shiftKey: true, bubbles: true, cancelable: true });
      await act(async () => void input.dispatchEvent(ev));
      expect(ev.defaultPrevented).toBe(true);
      expect(shownMode()).toBe(CurtainMode.Cli);
      expect(focusMock).toHaveBeenCalled();
    });

    it('is a command of the focused terminal with a curtain, and of none other', async () => {
      definePlugins([agentsPlugin]);
      const s = useStore.getState();
      s.setMachines([{ id: 'm', label: 'box', kind: 'ssh', status: 'ready', info: { home: '/home/u' } } as never]);
      s.selectMachine('m');
      expect(commandEnabled(PREVIEW_CYCLE_COMMAND)).toBe(true);
      runCommand(PREVIEW_CYCLE_COMMAND);
      expect(useTerminalPreviewState.getState().panes[previewKey('m', 't1')]?.mode).toBe(CurtainMode.Split);
      // Its agent gone: no curtain, nothing to switch.
      await act(async () => {
        hub.event('m', 'agent', 't1', { agent: null, agent_status: null, agent_session: null, agent_session_source: null });
        await settle();
      });
      expect(commandEnabled(PREVIEW_CYCLE_COMMAND)).toBe(false);
      runCommand(PREVIEW_CYCLE_COMMAND);
      expect(useTerminalPreviewState.getState().panes[previewKey('m', 't1')]?.mode).toBe(CurtainMode.Split);
      // Never taken from a browser pane's page (Cmd+Shift+V pastes without formatting there).
      expect(collectBrowserShortcuts([{ key: 'cmd+shift+v', command: PREVIEW_CYCLE_COMMAND, when: 'terminal' }])).toEqual([]);
    });
  });
});

describe('createTranscriptSource polling, backoff, terminal error stop, and dispose safety', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('stops polling immediately on terminal error codes (compressed, bad_request) without looping', async () => {
    vi.useFakeTimers();
    for (const code of ['compressed', 'bad_request']) {
      const fetchTail = vi.fn(async () => ({
        tails: [{ kind: 'claude', session: S1, first: 0, next: 0, code, events: [] }],
      }));
      const src = createTranscriptSource('m', 'claude', S1, { fetchTail });
      const errors: Array<string | undefined> = [];
      src.subscribeError((e) => errors.push(e));
      const unsub = src.subscribe(() => {});

      await vi.advanceTimersByTimeAsync(15_000);
      expect(fetchTail).toHaveBeenCalledTimes(1);
      expect(errors.at(-1)).toBe(code);
      unsub();
      src.dispose();
    }
  });

  it('backs off exponentially on not_found (1s -> 2s -> 4s) and aborts loadEarlier on dispose', async () => {
    vi.useFakeTimers();
    const fetchTail = vi.fn(async () => ({
      tails: [{ kind: 'claude', session: S1, first: 0, next: 0, code: 'not_found', events: [] }],
    }));
    const src = createTranscriptSource('m', 'claude', S1, { fetchTail });
    const unsub = src.subscribe(() => {});

    // Initial attempt fires immediately.
    await vi.advanceTimersByTimeAsync(10);
    expect(fetchTail).toHaveBeenCalledTimes(1);

    // 1st retry after 1000ms (not yet at 900ms).
    await vi.advanceTimersByTimeAsync(900);
    expect(fetchTail).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(150);
    expect(fetchTail).toHaveBeenCalledTimes(2);

    // 2nd retry after 2000ms (not yet at 1500ms).
    await vi.advanceTimersByTimeAsync(1500);
    expect(fetchTail).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(600);
    expect(fetchTail).toHaveBeenCalledTimes(3);

    unsub();
    src.dispose();

    // Verify loadEarlier aborts cleanly if dispose() runs in flight.
    let earlierSignal: AbortSignal | undefined;
    let resolveEarlier!: (v: { tails: Array<{ kind: string; session: string; first: number; next: number; events: never[] }> }) => void;
    const fetchEarlier = vi.fn((url: string, signal: AbortSignal) => {
      if (url.includes('~0~b')) {
        return Promise.resolve({
          tails: [{ kind: 'claude', session: S1, file: 'f1', first: 100, next: 200, more: true, events: [] }],
        });
      }
      if (url.includes('~100~b')) {
        earlierSignal = signal;
        return new Promise<{ tails: Array<{ kind: string; session: string; first: number; next: number; events: never[] }> }>((r) => {
          resolveEarlier = r;
        });
      }
      return new Promise<never>(() => {});
    });
    const src2 = createTranscriptSource('m', 'claude', S1, { fetchTail: fetchEarlier });
    const unsub2 = src2.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(10);
    const pending = src2.loadEarlier!();
    expect(earlierSignal?.aborted).toBe(false);
    unsub2();
    src2.dispose();
    expect(earlierSignal?.aborted).toBe(true);
    resolveEarlier({ tails: [{ kind: 'claude', session: S1, first: 0, next: 100, events: [] }] });
    expect(await pending).toBe(false);
  });

  it('aborts and pauses /p/agents/tail long-poll when document is hidden and resumes cleanly from nextCursor when visible', async () => {
    vi.useFakeTimers();
    const setVis = (hidden: boolean) => {
      Object.defineProperty(document, 'hidden', { value: hidden, configurable: true });
      Object.defineProperty(document, 'visibilityState', { value: hidden ? 'hidden' : 'visible', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    };
    const calls: Array<{ url: string; signal: AbortSignal }> = [];
    const fetchTail = vi.fn((url: string, signal: AbortSignal) => {
      calls.push({ url, signal });
      if (url.includes('~0~b')) {
        return Promise.resolve({
          tails: [{ kind: 'claude', session: S1, file: 'f1', first: 0, next: 42, more: false, events: [] }],
        });
      }
      // Long-poll stays pending until aborted.
      return new Promise<never>((_res, rej) => {
        signal.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')), { once: true });
      });
    });

    const src = createTranscriptSource('m', 'claude', S1, { fetchTail, waitMs: 10_000 });
    const unsub = src.subscribe(() => {});
    try {
      await vi.advanceTimersByTimeAsync(0);
      // Initial backfill + active live long-poll at cursor 42.
      expect(calls).toHaveLength(2);
      expect(calls[1].url).toContain('~42&wait=10000');
      expect(calls[1].signal.aborted).toBe(false);

      // Hide page: active long-poll aborts immediately, zero new polls while hidden.
      setVis(true);
      expect(calls[1].signal.aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls).toHaveLength(2);

      // Return to visible: resumes cleanly from cursor 42 (no backfill repeat).
      setVis(false);
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toHaveLength(3);
      expect(calls[2].url).toContain('~42&wait=10000');
      expect(calls[2].signal.aborted).toBe(false);
    } finally {
      setVis(false);
      unsub();
      src.dispose();
    }
  });

  it('suspends continuous 10s long-polling while quiet (idle/done/absent) and wakes immediately when agent activity changes', async () => {
    vi.useFakeTimers();
    const calls: Array<{ url: string; signal: AbortSignal }> = [];
    let nextSeq = 1;
    const fetchTail = vi.fn((url: string, signal: AbortSignal) => {
      calls.push({ url, signal });
      if (url.includes('~0~b')) {
        return Promise.resolve({
          tails: [
            {
              kind: 'claude',
              session: S1,
              file: 'f1',
              first: 0,
              next: 10,
              more: false,
              events: [{ seq: 0, t: 'user', content: [{ type: 'text', text: 'Initial prompt' }] }],
            },
          ],
        });
      }
      if (!url.includes('wait=')) {
        // Immediate incremental catch-up (`wait=0`) returns final items at EOF.
        const s = nextSeq++;
        return Promise.resolve({
          tails: [
            {
              kind: 'claude',
              session: S1,
              file: 'f1',
              first: 10,
              next: 10 + s,
              more: false,
              events: [
                {
                  seq: s,
                  t: 'update',
                  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Catchup ${s}` } },
                },
              ],
            },
          ],
        });
      }
      // Long-poll (`wait=10000`) stays pending until aborted.
      return new Promise<never>((_res, rej) => {
        signal.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')), { once: true });
      });
    });

    const received: unknown[] = [];
    const src = createTranscriptSource('m', 'claude', S1, { fetchTail, waitMs: 10_000, active: false });
    const unsub = src.subscribe((ev) => received.push(ev));
    try {
      await vi.advanceTimersByTimeAsync(0);
      // Quiet at startup: ONLY initial ~0~b runs; NO continuous wait=10000 long-poll!
      expect(calls).toHaveLength(1);
      expect(calls[0].url).toContain('~0~b');
      expect(calls[0].url).not.toContain('wait=');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls).toHaveLength(1);

      // Agent becomes active (working): wakes immediately and starts wait=10000 long-poll from cursor 10.
      src.setActive(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toHaveLength(2);
      expect(calls[1].url).toContain('~10&wait=10000');
      expect(calls[1].signal.aborted).toBe(false);

      // Agent finishes turn and goes quiet (done/idle): aborts wait=10000 long-poll, performs wait=0 catch-up to EOF, then suspends!
      src.setActive(false);
      expect(calls[1].signal.aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toHaveLength(3);
      expect(calls[2].url).toContain('~10');
      expect(calls[2].url).not.toContain('wait=');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls).toHaveLength(3);

      // Fast activity change while quiet (`wake()`): performs one wait=0 incremental catch-up and suspends again.
      src.wake();
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toHaveLength(4);
      expect(calls[3].url).toContain('~11');
      expect(calls[3].url).not.toContain('wait=');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls).toHaveLength(4);
      expect(received).toHaveLength(3); // initial + 2 catch-ups
    } finally {
      unsub();
      src.dispose();
    }
  });

  it('re-initializes from ~0~b when a live poll observes a new transcript file id', async () => {
    vi.useFakeTimers();
    const urls: string[] = [];
    let switched = false;
    const fetchTail = vi.fn((url: string, signal: AbortSignal) => {
      urls.push(url);
      if (url.includes('~0~b')) {
        if (!switched) {
          return Promise.resolve({
            tails: [
              {
                kind: 'agy',
                session: S1,
                file: 'compact-id',
                first: 0,
                next: 50,
                more: false,
                events: [
                  {
                    seq: 0,
                    t: 'update',
                    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Compact reply' } },
                  },
                ],
              },
            ],
          });
        }
        return Promise.resolve({
          tails: [
            {
              kind: 'agy',
              session: S1,
              file: 'full-id',
              first: 0,
              next: 120,
              more: false,
              events: [
                {
                  seq: 0,
                  t: 'update',
                  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Full reply from start' } },
                },
              ],
            },
          ],
        });
      }
      if (!switched) {
        switched = true;
        // File identity changed (compact -> full): backend returns mid-file slice at old cursor 50.
        return Promise.resolve({
          tails: [
            {
              kind: 'agy',
              session: S1,
              file: 'full-id',
              first: 60,
              next: 120,
              more: false,
              events: [
                {
                  seq: 60,
                  t: 'update',
                  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Mid-file slice' } },
                },
              ],
            },
          ],
        });
      }
      return new Promise<never>((_res, rej) => {
        signal.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')), { once: true });
      });
    });

    const received: Array<{ t: string; update?: { content?: { text?: string } } }> = [];
    const src = createTranscriptSource('m', 'agy', S1, { fetchTail, waitMs: 10_000, active: false });
    const unsub = src.subscribe((ev) => received.push(ev as { t: string; update?: { content?: { text?: string } } }));
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(urls).toHaveLength(1);
      src.wake();
      await vi.advanceTimersByTimeAsync(0);
      // Wake hits old cursor 50 -> sees full-id -> resets & immediately re-fetches ~0~b for full-id!
      expect(urls.map((u) => u.split('?s=')[1])).toEqual([`agy~${S1}~0~b`, `agy~${S1}~50`, `agy~${S1}~0~b`]);
      const texts = received.map((e) => (e.t === 'reset' ? 'RESET' : e.update?.content?.text));
      expect(texts).toEqual(['Compact reply', 'RESET', 'Full reply from start']);
    } finally {
      unsub();
      src.dispose();
      vi.useRealTimers();
    }
  });
});

// Node's file system, without its types in the browser project; the tests
// run in the web UI's directory.
const fsModule = 'node:fs';
const { readFileSync } = (await import(/* @vite-ignore */ fsModule)) as { readFileSync(p: string, enc: 'utf8'): string };

/** The declarations of a stylesheet's top-level rule for a selector. */
function ruleBody(file: string, selector: string): string | undefined {
  const text = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|\\})\\s*${esc}\\s*\\{([^{}]*)\\}`).exec(text)?.[1];
}

describe("the curtain and its pull pill in the page's stacking order", () => {
  it("stay in the terminal host's stacking context, under the app's overlays and other panes' menus", () => {
    // The layer goes over the terminal's own layers by a z-index…
    expect(ruleBody('src/components/terminalPreview/terminalPreview.css', '.tp-layer')).toMatch(/z-index:\s*\d+/);
    // …which a pane does not keep its own: it has style containment only,
    // no stacking context (Monaco's fixed widgets go by the window)…
    expect(ruleBody('src/styles/workspace.css', '.pane')).toMatch(/contain:\s*style;/);
    // …so the terminal's host is the stacking context that does. Without it
    // the pill was drawn over the page's overlays below its z-index: a GUI
    // pane's menu, a browser pane's popover, the split handles, the
    // sidebar's switcher and resizer.
    expect(ruleBody('src/styles/workspace.css', '.term-host')).toMatch(/isolation:\s*isolate;/);
  });
});
