// A terminal on the phone (ui/TerminalScreen.tsx) with the real emulator
// (packages/terminal/src/vt, vtStage.ts) over the phone's operations (terminal/link.ts,
// ops/client.ts) and a link the test answers by hand:
//
//   - it attaches without a size (0 × 0) and never resizes a terminal another
//     client sizes, showing it at the size the core reports, in text no
//     smaller than a readable size: wider than the screen, the view follows
//     the cursor (not a hidden one) until a finger moves it, and again once
//     the user types; "Fit to phone" sizes it to the phone's space and gives
//     it back the size it had when restored or left;
//   - output reaches the emulator as bytes and is acknowledged as drawn;
//   - the phone's keyboard: a desktop keyboard's keys (a keydown that sent
//     bytes is cancelled), a soft keyboard's (no physical key), text
//     inserted without keys (beforeinput), an input method's composition
//     typed once, pastes bracketed when the program asks;
//   - the key bar's keys go through the encoder in the program's modes, a
//     modifier held on the bar applies to the keyboard's next character, a
//     held arrow repeats;
//   - typing whose outcome the session's end leaves unknown is kept, never
//     sent again by itself.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@workspace/terminal/vt/module', async (a) => (await import('./vtStage.ts')).moduleMock(a));
vi.mock('@workspace/terminal/vt/atlas', async (a) => (await import('./vtStage.ts')).atlasMock(a));
vi.mock('@workspace/terminal/vt/renderer', async (a) => (await import('./vtStage.ts')).rendererMock(a));

import { forgetClientScope, setClientScope } from '@workspace/client-core/clientScope';
import { capture } from '@workspace/terminal/testing/paneLink';
import { FrameKind, deltaPayload, snapshotPayload } from '@workspace/terminal/protocol';
import { paneHandle } from '@workspace/terminal/panes';
import { tooltipText } from '@workspace/ui/testing';
import { t } from '../i18n/index.ts';
import { MobileOpsClient } from '../ops/index.ts';
import { useMobileStore } from '../state/mobileStore.ts';
import { attachHistoryLines, READABLE_FONT_PX } from '../terminal/fit.ts';
import { REPEAT_DELAY_MS } from '../terminal/keys.ts';
import { PhoneTermLink } from '../terminal/link.ts';
import {
  clearRememberedTerminalFonts,
  getRememberedTerminalFont,
  MAX_ZOOM_ENTRIES,
  setFitted,
  terminalViewKey,
  setRememberedTerminalFont,
} from '../terminal/view.ts';
import { KEYBAR_PAGE_KEY } from '../ui/KeyBar.tsx';
import { TerminalScreen } from '../ui/TerminalScreen.tsx';
import { createFakeLink, type FakeLink, type SentOp } from './fakeLink.ts';
import { resized, stage, view } from './vtStage.ts';
import { teardown } from './teardown.ts';
import { HINTS_KEY, resetHints } from '../ui/GestureHint.tsx';

const M = 'local';
const T = 't1';
const enc = (s: string) => new TextEncoder().encode(s);

let unstage: () => void = () => {};
let root: Root | undefined;
let container: HTMLDivElement | undefined;
let fake: FakeLink;
let ops: MobileOpsClient;

/** What the view typed, in order: each input's text (or its bytes, as text). */
function typed(): string[] {
  return fake.sent
    .filter((s) => s.op === 'terminal.input')
    .map((s) => (typeof s.params.data === 'string' ? s.params.data : atob(String(s.params.bytes))));
}

/** Answers what the view sends that waits for no one (acks, answers, sizes). */
function settle(): void {
  for (const s of fake.sent)
    if (['terminal.ack', 'terminal.answer', 'terminal.resize', 'terminal.facts', 'terminal.input', 'terminal.unsubscribe'].includes(s.op))
      s.resolve({});
}

const flush = async (ms = 0) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
  settle();
};

let overflow: boolean | undefined;
let lastError: string | null = null;

async function mount(): Promise<HTMLTextAreaElement> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  overflow = undefined;
  lastError = null;
  await act(async () => {
    root!.render(
      <TerminalScreen
        ops={ops}
        machineId={M}
        terminal={T}
        title="shell"
        connected
        onError={(msg) => (lastError = msg)}
        onOverflow={(o) => (overflow = o)}
      />,
    );
  });
  await flush();
  return container.querySelector('textarea')!;
}

/** The attach answered as stream s, then output. */
async function attach(s = 7, output = '$ '): Promise<SentOp> {
  const sub = fake.sent.find((x) => x.op === 'terminal.subscribe' && !(x as { done?: boolean }).done)!;
  (sub as { done?: boolean }).done = true;
  await act(async () => {
    fake.emit({ v: 1, event: 'terminal.attached', data: { machineId: M, terminal: T, s, cols: 100, rows: 30 } });
    sub.resolve({ stream: s, cols: 100, rows: 30 });
    await Promise.resolve();
  });
  if (output) await out(s, output);
  // The first paint is waited out.
  await flush(700);
  return sub;
}

async function out(s: number, text: string): Promise<void> {
  await act(async () => {
    fake.emit({ v: 1, event: 'terminal.output', data: { machineId: M, terminal: T, s, data: enc(text) } });
  });
  await flush(50);
}

const key = (ta: HTMLElement, init: KeyboardEventInit) => {
  const ev = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  ta.dispatchEvent(ev);
  return ev;
};
const beforeinput = (ta: HTMLElement, inputType: string, data: string | null) => {
  const ev = new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType, data });
  ta.dispatchEvent(ev);
  return ev;
};

beforeEach(() => {
  vi.useFakeTimers();
  unstage = stage();
  view.w = 390;
  view.h = 600;
  useMobileStore.setState({
    connectionStatus: 'connected',
    terminalRecords: { [M]: { [T]: { address: T, state: 'live', pid: 42, cols: 100, rows: 30 } } },
  });
  fake = createFakeLink();
  ops = new MobileOpsClient();
  ops.attachLink(fake.link);
});

afterEach(() =>
  teardown(
    async () => {
      const r = root;
      root = undefined;
      await act(async () => r?.unmount());
    },
    () => {
      container?.remove();
      container = undefined;
    },
    () => setFitted(terminalViewKey(M, T), false),
    () => clearRememberedTerminalFonts(),
    () => localStorage.removeItem(KEYBAR_PAGE_KEY),
    () => unstage(),
    () => vi.useRealTimers(),
  ),
);

describe('a terminal another client sizes', () => {
  it('restores an idle program and resumes it after a transport change without retrying input', async () => {
    const ta = await mount();
    const image = capture('shell\x1b[?1049h\x1b[HREADY\x1b[?1;2004h\x1b[2;', 100, 30);
    const checkpoint = snapshotPayload(17n, image, 0, image.bytes.length);
    const deliver = (kind: number, data: Uint8Array) =>
      fake.emit({ v: 1, event: 'terminal.output', data: { machineId: M, terminal: T, s: 7, kind, data } });
    const connect = () => {
      const sub = fake.sent.find((s) => s.op === 'terminal.subscribe')!;
      fake.emit({ v: 1, event: 'terminal.attached', data: { machineId: M, terminal: T, s: 7, epoch: 'a' } });
      sub.resolve({ stream: 7 });
      return sub.params.sync;
    };
    await act(async () => {
      expect(connect()).toBe(true);
      deliver(FrameKind.Snapshot, checkpoint);
    });
    await flush(50);
    expect(paneHandle(M, T)?.screenText()).toMatch(/^READY/);
    expect(fake.sent.find((s) => s.op === 'terminal.ack')?.params.n).toBe(checkpoint.length);
    key(ta, { key: 'ArrowUp', code: 'ArrowUp' });
    await flush(20);
    expect(typed()).toEqual(['\x1bOA']);
    await act(async () => fake.disconnect('wifi_drop'));
    fake = createFakeLink();
    await act(async () => ops.attachLink(fake.link));
    await flush(100);
    await act(async () => {
      expect(connect()).toEqual({ epoch: 'a', seq: '17' });
      deliver(FrameKind.Output, deltaPayload(20n, enc('3H!')));
      deliver(FrameKind.Synced, deltaPayload(20n));
    });
    await flush(50);
    expect(paneHandle(M, T)?.screenText()).toMatch(/^READY\n  !/);
    expect(typed()).toEqual([]);
  });

  it('attaches without a size, shows it at the core’s size and never resizes it', async () => {
    await mount();
    const sub = fake.sent.find((s) => s.op === 'terminal.subscribe')!;
    expect(sub.params).toEqual({ machineId: M, terminal: T, cols: 0, rows: 0, history: attachHistoryLines(), sync: true });
    await attach(7, '\x1b[32mready\x1b[0m\r\n$ ');
    expect(paneHandle(M, T)?.screenText()).toContain('ready');
    // Drawn output is acknowledged, all of it.
    const acked = fake.sent.filter((s) => s.op === 'terminal.ack').reduce((n, s) => n + Number(s.params.n), 0);
    expect(acked).toBe(enc('\x1b[32mready\x1b[0m\r\n$ ').length);
    expect(fake.sent.filter((s) => s.op === 'terminal.ack').every((s) => s.params.s === 7)).toBe(true);
    // The phone turns, the keyboard opens: nothing is resized.
    view.w = 844;
    view.h = 300;
    resized(container!.querySelector('.m-term-view')!);
    await flush(300);
    // Another client resizes it: the emulator follows, the phone asks nothing.
    await act(async () => {
      useMobileStore.setState({ terminalRecords: { [M]: { [T]: { address: T, state: 'live', pid: 42, cols: 80, rows: 24 } } } });
    });
    await flush(50);
    expect(fake.sent.some((s) => s.op === 'terminal.resize')).toBe(false);
    expect(fake.sent.some((s) => s.op === 'terminal.facts')).toBe(false);
    // The host is the grid in cells: 80 columns of the size that fits the width.
    const host = container!.querySelector<HTMLElement>('.m-term-host')!;
    expect(Number.parseFloat(host.style.width)).toBeLessThanOrEqual(844);
    expect(Number.parseFloat(host.style.width) / 80).toBeCloseTo(Number.parseFloat(host.style.height) / 24 / (1.25 / 0.6), 0);
  });

  it('is sized to the phone when asked, and given back its size when restored or left', async () => {
    await mount();
    await attach();
    await act(async () => setFitted(terminalViewKey(M, T), true));
    await flush(50);
    // 13 px text: cells of 8 × 16 in 390 × 600.
    const sizes = () => fake.sent.filter((s) => s.op === 'terminal.resize').map((s) => [s.params.cols, s.params.rows]);
    expect(sizes()).toEqual([[48, 37]]);
    expect(fake.sent.find((s) => s.op === 'terminal.facts')?.params).toMatchObject({ s: 7, display: { cell: [8, 16] } });
    await act(async () => setFitted(terminalViewKey(M, T), false));
    await flush(50);
    expect(sizes()).toEqual([
      [48, 37],
      [100, 30],
    ]);
    // Sized again, then the page is left: its size goes back before it detaches.
    await act(async () => setFitted(terminalViewKey(M, T), true));
    await flush(50);
    await act(async () => root!.unmount());
    root = undefined;
    const tail = fake.sent.slice(-2).map((s) => [s.op, s.params.cols ?? null, s.params.rows ?? null]);
    expect(tail).toEqual([
      ['terminal.resize', 100, 30],
      ['terminal.unsubscribe', null, null],
    ]);
  });
});

describe('a terminal wider than the screen', () => {
  const viewEl = () => container!.querySelector<HTMLElement>('.m-term-view')!;
  const hostEl = () => container!.querySelector<HTMLElement>('.m-term-host')!;
  const finger = (type: string, x: number, y: number) =>
    viewEl().dispatchEvent(
      new PointerEvent(type, { bubbles: true, cancelable: true, pointerType: 'touch', pointerId: 5, clientX: x, clientY: y }),
    );

  it('is shown in readable text, says it is larger than the screen, and the view follows the cursor', async () => {
    const ta = await mount();
    await attach(7, '$ ');
    // 100 columns fit 390 px only in 7 px text: readable text instead, wider.
    // (The stage's cell is 0.6 × the text's size.)
    expect(Number.parseFloat(hostEl().style.width)).toBe(100 * Math.round(READABLE_FONT_PX * 0.6));
    expect(overflow).toBe(true);
    expect(viewEl().scrollLeft).toBe(0);
    // The program moves the cursor far right: the view follows it.
    await out(7, '\x1b[20;95H');
    expect(viewEl().scrollLeft).toBeGreaterThan(0);
    expect(Number.parseFloat(ta.style.left)).toBeLessThan(viewEl().scrollLeft + 390);
    // A finger moves the view back: the cursor's moves no longer take it.
    finger('pointerdown', 200, 200);
    finger('pointermove', 260, 200);
    finger('pointermove', 400, 200);
    // Held still before it lifts: no flick.
    await flush(200);
    finger('pointerup', 400, 200);
    await flush(50);
    const moved = viewEl().scrollLeft;
    await out(7, '\x1b[20;99H');
    expect(viewEl().scrollLeft).toBe(moved);
    // Typing follows the cursor again.
    key(ta, { key: 'x', code: 'KeyX' });
    await out(7, 'x');
    expect(viewEl().scrollLeft).toBeGreaterThan(moved);
    // The keyboard opens: the view shortens, the cursor's row stays in it.
    view.h = 200;
    resized(viewEl());
    await flush(50);
    const top = Number.parseFloat(ta.style.top);
    expect(viewEl().scrollTop).toBeGreaterThan(0);
    expect(top).toBeGreaterThanOrEqual(viewEl().scrollTop);
    expect(top).toBeLessThan(viewEl().scrollTop + 200);
  });

  it('leaves the view where it is for a cursor the program hid, and says nothing once it fits', async () => {
    await mount();
    await attach(7, '\x1b[?25l\x1b[20;95H');
    expect(viewEl().scrollLeft).toBe(0);
    // Another client makes it narrow: it fits the width, no longer larger.
    await act(async () => {
      useMobileStore.setState({ terminalRecords: { [M]: { [T]: { address: T, state: 'live', pid: 42, cols: 40, rows: 20 } } } });
    });
    await flush(50);
    expect(overflow).toBe(false);
  });
});

describe('the phone’s keyboard', () => {
  it('types a desktop keyboard’s keys and cancels them, and a soft keyboard’s without a physical key', async () => {
    const ta = await mount();
    await attach();
    expect(key(ta, { key: 'a', code: 'KeyA' }).defaultPrevented).toBe(true);
    expect(key(ta, { key: 'b', code: '' }).defaultPrevented).toBe(true);
    expect(key(ta, { key: 'Backspace', code: '' }).defaultPrevented).toBe(true);
    expect(key(ta, { key: 'Enter', code: '' }).defaultPrevented).toBe(true);
    expect(key(ta, { key: 'é', code: '' }).defaultPrevented).toBe(true);
    // A key of an input method is the input method's.
    expect(key(ta, { key: 'Process', code: 'KeyN', keyCode: 229 }).defaultPrevented).toBe(false);
    await flush();
    expect(typed()).toEqual(['a', 'b', '\x7f', '\r', 'é']);
  });

  it('types what is inserted without keys, and keeps nothing in its field', async () => {
    const ta = await mount();
    await attach();
    expect(beforeinput(ta, 'insertText', 'c').defaultPrevented).toBe(true);
    expect(beforeinput(ta, 'insertText', 'hello ').defaultPrevented).toBe(true);
    expect(beforeinput(ta, 'deleteContentBackward', null).defaultPrevented).toBe(true);
    expect(beforeinput(ta, 'insertLineBreak', null).defaultPrevented).toBe(true);
    expect(beforeinput(ta, 'deleteWordBackward', null).defaultPrevented).toBe(true);
    expect(beforeinput(ta, 'historyUndo', null).defaultPrevented).toBe(true);
    await flush();
    expect(typed()).toEqual(['c', 'hello ', '\x7f', '\r', '\x1b\x7f']);
    expect(ta.value).toBe('');
  });

  it('types an input method’s composition once, when committed', async () => {
    const ta = await mount();
    await attach();
    ta.dispatchEvent(new CompositionEvent('compositionstart', { data: '' }));
    ta.dispatchEvent(new CompositionEvent('compositionupdate', { data: 'ni' }));
    expect(beforeinput(ta, 'insertCompositionText', 'ni').defaultPrevented).toBe(false);
    ta.dispatchEvent(new CompositionEvent('compositionupdate', { data: '你好' }));
    await flush();
    expect(typed()).toEqual([]);
    ta.dispatchEvent(new CompositionEvent('compositionend', { data: '你好' }));
    // A keyboard that inserts the commit again right after.
    expect(beforeinput(ta, 'insertText', '你好').defaultPrevented).toBe(true);
    await flush();
    expect(typed()).toEqual(['你好']);
    // Later, the same text typed again is typed.
    await flush(200);
    beforeinput(ta, 'insertText', '你好');
    await flush();
    expect(typed()).toEqual(['你好', '你好']);
  });

  it('pastes as the program asks: bracketed once it turned that on', async () => {
    const ta = await mount();
    await attach();
    const paste = (text: string) => {
      const ev = new Event('paste', { bubbles: true, cancelable: true }) as Event & { clipboardData: unknown };
      ev.clipboardData = { files: [], getData: () => text };
      ta.dispatchEvent(ev);
    };
    paste('ls\n');
    await out(7, '\x1b[?2004h');
    paste('ls\n');
    await flush();
    // Plain, a newline is Enter; bracketed, it stays the paste's.
    expect(typed()).toEqual(['ls\r', '\x1b[200~ls\n\x1b[201~']);
  });
});

describe('the key bar', () => {
  const press = async (id: string) => {
    await act(async () => container!.querySelector<HTMLButtonElement>(`.m-key[data-key="${id}"]`)!.click());
    await flush();
  };

  it('sends its keys in the program’s modes, and a held modifier with the keyboard’s next character', async () => {
    const ta = await mount();
    await attach();
    await press('esc');
    await press('ctrl-c');
    await press('pipe');
    await press('esc-esc');
    await out(7, '\x1b[?1h'); // application cursor keys
    await press('home');
    await press('ctrl');
    expect(container!.querySelector('.m-key[data-key="ctrl"]')!.getAttribute('aria-pressed')).toBe('true');
    act(() => {
      key(ta, { key: 'c', code: '' });
    });
    await flush();
    // Held once: the next character goes plain.
    act(() => {
      key(ta, { key: 'c', code: '' });
    });
    await press('shift');
    await press('tab');
    await flush();
    expect(typed()).toEqual(['\x1b', '\x03', '|', '\x1b', '\x1b', '\x1bOH', '\x03', 'c', '\x1b[Z']);
    expect(container!.querySelector('.m-key[data-key="ctrl"]')!.getAttribute('aria-pressed')).toBe('false');
  });

  it('repeats a held arrow, in the cursor keys’ mode, until let go', async () => {
    await mount();
    await attach();
    await out(7, '\x1b[?1h');
    const up = container!.querySelector<HTMLButtonElement>('.m-key[data-key="up"]')!;
    const pointer = (type: string, pointerId = 1) =>
      act(async () => void up.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId })));
    await pointer('pointerdown');
    await pointer('pointerup', 2);
    await flush(REPEAT_DELAY_MS + 200);
    await pointer('pointerup');
    const n = typed().length;
    await flush(1000);
    expect(n).toBeGreaterThanOrEqual(3);
    expect(typed()).toHaveLength(n);
    expect(new Set(typed())).toEqual(new Set(['\x1bOA']));

    // No pointerup arrives when the link is replaced mid-press.
    await pointer('pointerdown');
    await flush();
    fake = createFakeLink();
    await act(async () => ops.attachLink(fake.link));
    await flush(100);
    await attach(8);
    expect(typed()).toEqual([]);
  });

  it('names a key drawn as an icon that a hold does not repeat in the kit’s hint, never a native title', async () => {
    await mount();
    await attach();
    const hide = container!.querySelector<HTMLButtonElement>('.m-key[data-key="hideKeyboard"]')!;
    expect(hide.getAttribute('aria-label')).toBe(t('terminal.key.hideKeyboard'));
    expect(tooltipText(hide)).toBe(t('terminal.key.hideKeyboard'));
    // A held arrow repeats: no hint to show over it.
    expect(tooltipText(container!.querySelector<HTMLButtonElement>('.m-key[data-key="up"]')!)).toBeNull();
    expect(container!.querySelectorAll('.m-keybar [title]')).toHaveLength(0);
  });
});

describe('the session’s end', () => {
  it('ends the stream, keeps typing of unknown outcome, and sends none of it again', async () => {
    const ta = await mount();
    await attach();
    key(ta, { key: 'x', code: 'KeyX' });
    // Its answer does not come: the session drops.
    await act(async () => fake.disconnect('wifi_drop'));
    expect(ops.getUncertainActions().map((u) => [u.kind, u.payload.data])).toEqual([['terminal', 'x']]);
    const next = createFakeLink();
    fake = next;
    await act(async () => ops.attachLink(next.link));
    await flush(100);
    // Attached again, with a new first paint; nothing typed is sent again.
    expect(next.sent.some((s) => s.op === 'terminal.subscribe')).toBe(true);
    expect(next.sent.some((s) => s.op === 'terminal.input')).toBe(false);
  });

  it('does not adopt a delayed subscription reply after a link replacement', async () => {
    const link = new PhoneTermLink(ops);
    try {
      const pending = link.attach({ machine: M, terminal: T, cols: 0, rows: 0, history: 0 }, { output: () => {}, closed: () => {} });
      const sub = fake.sent.find((s) => s.op === 'terminal.subscribe')!;
      sub.resolve({ stream: 11 });
      ops.detachLink('switch');
      const next = createFakeLink();
      ops.attachLink(next.link);
      await expect(pending).rejects.toThrow();
      link.write(11, enc('stale'));
      expect(next.sent.some((s) => s.op === 'terminal.input')).toBe(false);
    } finally {
      link.dispose();
    }
  });

  it('does not queue offline soft-keyboard input into terminalQueue or quarantine it as uncertain', async () => {
    const localOps = new MobileOpsClient();
    const link = new PhoneTermLink(localOps);
    const errors: unknown[] = [];
    link.onInputError = (e) => errors.push(e);
    const fake1 = createFakeLink();
    localOps.attachLink(fake1.link);
    const attachPromise = link.attach({ machine: M, terminal: T, cols: 0, rows: 0, history: 0 }, { output: () => {}, closed: () => {} });
    const sub = fake1.sent.find((s) => s.op === 'terminal.subscribe')!;
    fake1.emit({ v: 1, event: 'terminal.attached', data: { machineId: M, terminal: T, s: 11, cols: 80, rows: 24 } });
    sub.resolve({ stream: 11, cols: 80, rows: 24 });
    await attachPromise;

    // Detach the link without closing the stream map first (simulating a race
    // where write runs while disconnected): write must return early.
    const origConnected = Object.getOwnPropertyDescriptor(MobileOpsClient.prototype, 'connected')!;
    Object.defineProperty(localOps, 'connected', { configurable: true, get: () => false });
    try {
      link.write(11, enc('offline text'));
    } finally {
      Object.defineProperty(localOps, 'connected', origConnected);
    }
    expect(localOps.terminalQueueStats.size).toBe(0);
    expect(fake1.sent.filter((s) => s.op === 'terminal.input')).toEqual([]);
    expect(errors).toEqual(['not_connected']);
    localOps.detachLink('disconnected');
    expect(localOps.getUncertainActions()).toEqual([]);
    link.dispose();
  });

  it('does not queue giveBack resize when unmounting after the Hub link was detached, and reports interactive restore errors', async () => {
    await mount();
    await attach();
    await act(async () => setFitted(terminalViewKey(M, T), true));
    await flush(50);

    // Interactive restore failure reports an error.
    await act(async () => setFitted(terminalViewKey(M, T), false));
    const restoreOp = fake.sent.filter((s) => s.op === 'terminal.resize').at(-1)!;
    await act(async () => {
      restoreOp.refuse('forbidden');
      await Promise.resolve();
    });
    expect(lastError).toBe(t('error.forbidden'));

    // Fit again, then detach Hub A's link before unmount: unmount must not queue resize for Hub B.
    await act(async () => setFitted(terminalViewKey(M, T), true));
    await flush(50);
    await act(async () => ops.detachLink('switch'));
    await act(async () => root!.unmount());
    root = undefined;
    expect(ops.controlQueueStats.size).toBe(0);
    const hubB = createFakeLink();
    await act(async () => ops.attachLink(hubB.link));
    expect(hubB.sent.filter((s) => s.op === 'terminal.resize')).toEqual([]);
  });

  it('remembers pinch-zoom text size per terminal within a bounded LRU and forgets it on Hub removal', async () => {
    setClientScope('local/hub_zoom');
    setRememberedTerminalFont(M, T, 16);
    await mount();
    await attach();
    const host = container!.querySelector<HTMLElement>('.m-term-host')!;
    // 100 cols at 16 px -> cell width 10 px -> host width 1000 px (larger than default 10 px font's 600 px).
    expect(Number.parseFloat(host.style.width)).toBe(100 * Math.round(16 * 0.6));

    // Bounded to MAX_ZOOM_ENTRIES (32) within the Hub's client scope.
    for (let i = 0; i < MAX_ZOOM_ENTRIES + 5; i++) setRememberedTerminalFont(M, `extra_${i}`, 14);
    expect(getRememberedTerminalFont(M, T)).toBeNull();
    expect(getRememberedTerminalFont(M, `extra_${MAX_ZOOM_ENTRIES + 4}`)).toBe(14);

    // Forgetting the Hub's client scope clears its remembered sizes.
    await act(async () => forgetClientScope('local/hub_zoom'));
    expect(getRememberedTerminalFont(M, `extra_${MAX_ZOOM_ENTRIES + 4}`)).toBeNull();
    setClientScope('');
  });

  it('hints at its gestures until dismissed, then not again', async () => {
    localStorage.removeItem(HINTS_KEY);
    resetHints();
    await mount();
    await attach();
    const hint = () => container!.querySelector<HTMLElement>('[data-hint="terminal"]');
    expect(hint()?.textContent).toBe(t('hint.terminal'));
    await act(async () => hint()!.querySelector('button')!.click());
    expect(hint()).toBeNull();
    resetHints();
    expect(JSON.parse(localStorage.getItem(HINTS_KEY)!)).toEqual({ terminal: true });
  });

  it.each([
    ['2', 2],
    ['2junk', 0],
  ] as const)('restores the KeyBar page from %s only when valid', async (saved, expected) => {
    localStorage.setItem(KEYBAR_PAGE_KEY, saved);
    await mount();
    const dots = [...container!.querySelectorAll('.m-keybar-dots > span')];
    expect(dots.findIndex((dot) => dot.classList.contains('on'))).toBe(expected);
  });
});
