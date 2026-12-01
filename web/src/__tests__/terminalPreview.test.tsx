// @vitest-environment jsdom
// Tests for Section 11.1 Terminal Advanced Preview Roll-Down Curtain:
// - 3 states (cli / split / fullscreen) preserving underlying terminal dimensions
// - Local UI state persistence (localStorage only, never layout)
// - Spring physics + magnetic edge snap + prefers-reduced-motion immediate snap
// - Split mode preserves keyboard focus in underlying terminal
// - Fullscreen "Send to terminal" (bracketed paste, 250ms Enter delay, pre-paste
//   AND pre-Enter terminal state rechecks)
// - Auto-slide-up to cli when detected agent enters `blocked`
// - Strict ambiguity rule (never fetches/renders transcript on ambiguous/guess)
// - Rich Conversation rendering with clean image placeholder blocks (no <img>)
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_SLUG, storage } from '../brand';
import { TerminalPreviewCurtain } from '../components/terminalPreview/TerminalPreviewCurtain';
import {
  BRACKETED_PASTE_END,
  BRACKETED_PASTE_START,
  ENTER_DELAY_MS,
  sanitizeForBracketedPaste,
  sendToTerminal,
} from '../components/terminalPreview/sendToTerminal';
import { animateSpring, prefersReducedMotion, resolveSnapTarget } from '../components/terminalPreview/spring';
import {
  TERMINAL_PREVIEW_STORAGE_KEY,
  previewKey,
  reloadTerminalPreviewState,
  useTerminalPreviewState,
} from '../components/terminalPreview/state';
import { createTranscriptSource } from '../components/terminalPreview/transcript';
import { clearInputHistory } from '../conversation/inputHistory';
import { useSettings } from '../settings';
import { registerPane, type PaneHandle } from '../state/panes';
import { useStore } from '../state/store';
import { terms } from '../state/terms';
import { FakeHub, settle } from './fakeTerms';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const S1 = '11111111-1111-4111-8111-111111111111';
const dec = new TextDecoder();

function mockReducedMotion(reduced: boolean) {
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
    useTerminalPreviewState.getState().setMode('m', 't1', 'split');
    useTerminalPreviewState.getState().setSplitRatio('m', 't1', 0.62);

    const raw = storage.get(TERMINAL_PREVIEW_STORAGE_KEY);
    expect(raw).toBeTruthy();
    const parsed = JSON.parse(raw!);
    expect(parsed[previewKey('m', 't1')]).toMatchObject({ mode: 'split', splitRatio: 0.62 });

    // Layout document on hub is completely untouched.
    expect(JSON.stringify(terms.layout('m'))).toBe(beforeLayout);

    // Reloading state from localStorage restores mode and ratio.
    useTerminalPreviewState.setState({ panes: {} });
    reloadTerminalPreviewState();
    expect(useTerminalPreviewState.getState().panes[previewKey('m', 't1')]).toMatchObject({
      mode: 'split',
      splitRatio: 0.62,
    });
  });

  it('snaps magnetically at top/bottom edges and immediately when prefers-reduced-motion is set', () => {
    expect(resolveSnapTarget(0.08, 0)).toEqual({ mode: 'cli', targetFraction: 0 });
    expect(resolveSnapTarget(0.9, 0)).toEqual({ mode: 'fullscreen', targetFraction: 1 });
    expect(resolveSnapTarget(0.45, 0)).toEqual({ mode: 'split', targetFraction: 0.45, splitRatio: 0.45 });
    // Fast downward flick expands; fast upward flick collapses.
    expect(resolveSnapTarget(0.3, 2.0).mode).toBe('split');
    expect(resolveSnapTarget(0.7, 2.0).mode).toBe('fullscreen');
    expect(resolveSnapTarget(0.4, -2.0).mode).toBe('cli');

    // With prefers-reduced-motion: reduce, animateSpring jumps directly without rAF.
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
    expect(host.querySelector('.tp-layer')?.getAttribute('data-curtain-mode')).toBe('cli');
    expect(host.querySelector('.tp-pull-pill')).not.toBeNull();
    expect(fetchTail).not.toHaveBeenCalled();

    // Switch to split mode -> fetches transcript and preserves focus in underlying terminal!
    focusMock.mockClear();
    await act(async () => {
      useTerminalPreviewState.getState().setMode('m', 't1', 'split');
    });
    for (let i = 0; i < 4; i++) await act(settle);

    expect(host.querySelector('.tp-curtain')?.getAttribute('data-curtain-mode')).toBe('split');
    expect(focusMock).toHaveBeenCalled();
    expect(fetchTail).toHaveBeenCalledTimes(2); // initial ~0~b + live poll
    expect(host.textContent).toContain('Inspect screenshot');
    expect(host.textContent).toContain('Looks sharp!');
    // Image renders as clean placeholder block, NEVER as <img>!
    expect(host.querySelector('[data-image-placeholder="true"]')).not.toBeNull();
    expect(host.querySelector('img')).toBeNull();
    // Split mode does NOT render fullscreen send bar.
    expect(host.querySelector('[data-send-bar="true"]')).toBeNull();

    // Switch to fullscreen -> shows bottom "Send to terminal" bar!
    await act(async () => {
      useTerminalPreviewState.getState().setMode('m', 't1', 'fullscreen');
    });
    expect(host.querySelector('[data-send-bar="true"]')).not.toBeNull();

    const input = host.querySelector<HTMLTextAreaElement>('.tp-send-input')!;
    const sendBtn = host.querySelector<HTMLButtonElement>('.tp-send-btn')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(input, 'ship it');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      sendBtn.click();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(sentChunks).toEqual([`${BRACKETED_PASTE_START}ship it${BRACKETED_PASTE_END}`, '\r']);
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
    useTerminalPreviewState.getState().setMode('m', 't1', 'fullscreen');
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

    const input = () => host.querySelector<HTMLTextAreaElement>('.tp-send-input')!;
    const setValue = (v: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input(), v);
        input().dispatchEvent(new Event('input', { bubbles: true }));
      });
    const send = () =>
      act(async () => {
        host.querySelector<HTMLButtonElement>('.tp-send-btn')!.click();
        await new Promise((r) => setTimeout(r, 30));
      });
    const press = async (key: string) => {
      const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      await act(async () => void input().dispatchEvent(ev));
      return ev.defaultPrevented;
    };

    screen = CODEX_RATE_LIMIT;
    await setValue('ship it');
    await send();
    expect(sentChunks).toEqual([]);
    expect(host.querySelector('.tp-send-error')?.textContent).toContain('OpenCode shows a list or dialog in the terminal');
    expect(input().value).toBe('ship it');
    await act(async () => host.querySelector<HTMLButtonElement>('.tp-send-error-action')!.click());
    expect(useTerminalPreviewState.getState().panes[previewKey('m', 't1')]?.mode).toBe('cli');

    screen = '';
    await act(async () => useTerminalPreviewState.getState().setMode('m', 't1', 'fullscreen'));
    for (let i = 0; i < 2; i++) await act(settle);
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

  // The pill gives way to the curtain as soon as it is pressed: the rest of
  // the press is followed on the window, never on the pill.
  describe('pull pill', () => {
    const LAYER_H = 400;
    const pointer = (type: string, clientY: number) =>
      new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, pointerId: 7, clientY });
    const mode = () => useTerminalPreviewState.getState().panes[previewKey('m', 't1')]?.mode ?? 'cli';

    async function renderPressed(y = 10) {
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
      const pill = host.querySelector('.tp-pull-pill')!;
      expect(pill).not.toBeNull();
      await act(async () => {
        pill.dispatchEvent(pointer('pointerdown', y));
      });
      // Pressed: the pill is gone, the curtain follows the pointer.
      expect(host.querySelector('.tp-pull-pill')).toBeNull();
      expect(host.querySelector('.tp-curtain')).not.toBeNull();
    }

    afterEach(() => vi.restoreAllMocks());

    it('opens the split curtain on a click', async () => {
      await renderPressed();
      await act(async () => {
        window.dispatchEvent(pointer('pointerup', 11));
      });
      expect(mode()).toBe('split');
      const curtain = host.querySelector('.tp-curtain');
      expect(curtain?.getAttribute('data-curtain-mode')).toBe('split');
      // Its wheel and clicks are its own, not the terminal's (vt/pane.ts).
      expect(curtain?.hasAttribute('data-term-overlay')).toBe(true);
    });

    it('follows a drag and snaps where it is let go', async () => {
      await renderPressed(10);
      await act(async () => {
        window.dispatchEvent(pointer('pointermove', 10 + 0.5 * LAYER_H));
      });
      expect(host.querySelector<HTMLElement>('.tp-curtain')!.style.height).toBe('50%');
      await act(async () => {
        window.dispatchEvent(pointer('pointermove', 10 + 0.95 * LAYER_H));
        window.dispatchEvent(pointer('pointerup', 10 + 0.95 * LAYER_H));
      });
      expect(mode()).toBe('fullscreen');
    });

    it('comes back when the press is cancelled', async () => {
      await renderPressed();
      await act(async () => {
        window.dispatchEvent(pointer('pointercancel', 10));
      });
      expect(mode()).toBe('cli');
      expect(host.querySelector('.tp-pull-pill')).not.toBeNull();
      expect(host.querySelector('.tp-curtain')).toBeNull();
      // Its listeners are gone with the press: a later release changes nothing.
      await act(async () => {
        window.dispatchEvent(pointer('pointerup', 10));
      });
      expect(mode()).toBe('cli');
    });
  });

  it('auto-slides up to cli and focuses terminal when agent enters blocked state', async () => {
    const fetchTail = vi.fn(() => new Promise<never>(() => {}));
    useTerminalPreviewState.getState().setMode('m', 't1', 'fullscreen');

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
    expect(host.querySelector('.tp-curtain')?.getAttribute('data-curtain-mode')).toBe('fullscreen');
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

    expect(useTerminalPreviewState.getState().panes[previewKey('m', 't1')]?.mode).toBe('cli');
    expect(host.querySelector('.tp-curtain')).toBeNull();
    expect(host.querySelector('[data-blocked-notice="true"]')).not.toBeNull();
    expect(focusMock).toHaveBeenCalled();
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
    useTerminalPreviewState.getState().setMode('m', 't1', 'split');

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

  it('auto-folds on blocked without stealing focus when tab is hidden (shown=false)', async () => {
    const fetchTail = vi.fn(() => new Promise<never>(() => {}));
    useTerminalPreviewState.getState().setMode('m', 't1', 'split');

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

    expect(useTerminalPreviewState.getState().panes[previewKey('m', 't1')]?.mode).toBe('cli');
    expect(focusMock).not.toHaveBeenCalled();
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
});
