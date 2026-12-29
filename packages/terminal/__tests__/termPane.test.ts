// @vitest-environment jsdom
//
// A terminal's pane (vt/pane.ts) with the real emulator, over a link that
// records what reaches the hub: a pane kept while its tab is not shown
// neither attaches nor draws (no renderer, so no WebGL context). A terminal's
// prelude (@workspace/terminal/preludes) is replayed into each new emulator before
// the stream's first paint, which leaves it in the scrollback; first
// paints here are built as herdr-core 0.1.22 sends them (their pieces
// copied from captured paints). Renderers and the cell's measure are
// stand-ins (jsdom has neither WebGL nor fonts); the emulator module is
// the real one, loaded when a test lets it.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { gate, renderers } = vi.hoisted(() => {
  const gate: { vt?: Promise<unknown>; open?: () => void } = {};
  const renderers: Array<{ kind: 'webgl'; disposed: boolean; translucent: boolean; size?: [number, number] }> = [];
  return { gate, renderers };
});

// The emulator module loads when the test opens the gate.
vi.mock('@workspace/terminal/vt/module', async (actual) => {
  const real = await actual<typeof import('@workspace/terminal/vt/module')>();
  return { ...real, loadVt: () => gate.vt };
});
// Each renderer made, and whether it was given up.
vi.mock('@workspace/terminal/vt/renderer', async (actual) => {
  const real = await actual<typeof import('@workspace/terminal/vt/renderer')>();
  return {
    ...real,
    createRenderer: (_canvas: unknown, _prefer: unknown, translucent = false) => {
      const r = { kind: 'webgl' as const, disposed: false, translucent, size: undefined as [number, number] | undefined };
      renderers.push(r);
      return {
        kind: r.kind,
        translucent,
        setMetrics() {},
        invalidate() {},
        render() {},
        resize: (w: number, h: number) => void (r.size = [w, h]),
        dispose: () => void (r.disposed = true),
      };
    },
  };
});
// A cell of 8 by 16 device pixels.
vi.mock('@workspace/terminal/vt/atlas', async (actual) => {
  const real = await actual<typeof import('@workspace/terminal/vt/atlas')>();
  return {
    ...real,
    measureCell: (_ctx: unknown, o: { fontWeight: 400 | 500 }, dpr: number) => ({
      cw: 8,
      ch: 16,
      fontPx: 13,
      family: 'monospace',
      weight: o.fontWeight,
      baseline: 12,
      dpr,
    }),
  };
});

import type { Vt } from '@workspace/terminal/vt/module';
import { TermPane, type PaneOptions } from '@workspace/terminal/vt/pane';
import { FrameKind, deltaPayload, snapshotPayload } from '@workspace/hub-contract/terminal';
import { Terminal, newFrame } from '@workspace/terminal/vt/terminal';
import { noteScroll, resetScrollMemory } from '@workspace/terminal/vt/scrollMemory';
import { cssColor, hexColor } from '@workspace/terminal/vt/renderer';
import { setPrelude } from '@workspace/terminal/preludes';
import { setClientScope } from '@workspace/client-core/clientScope';
import { DEFAULT_APPEARANCE, PaneLink, vt, capture } from './paneLink';

/** The pane's ResizeObservers, to tell them the pane's size changed. */
const observers: Array<(entries?: ResizeObserverEntry[]) => void> = [];
class FakeResizeObserver {
  constructor(private readonly cb: ResizeObserverCallback) {
    observers.push((entries) => this.cb(entries ?? [], this as unknown as ResizeObserver));
  }
  observe() {}
  disconnect() {}
}

/** Lets the emulator module load, and what waits for it run. */
async function loadEmulator() {
  gate.open?.();
  await settle();
}
const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
/** Longer than the pane waits to try a refused attach again. */
const ATTACH_WAIT = 1600;

const enc = (s: string) => new TextEncoder().encode(s);

// What starts every first paint of the terminal core: CAN, a soft reset,
// the modes reset, the main screen, the screen cleared (not its history).
const PAINT_HEAD =
  '\x18\x1b[!p\x1b[?2026l\x1b[?9l\x1b[?1000l\x1b[?1001l\x1b[?1002l\x1b[?1003l\x1b[?1004l\x1b[?1005l\x1b[?1006l\x1b[?1015l' +
  '\x1b[?1016l\x1b[?2004l\x1b[?1l\x1b[?66l\x1b[?2031l\x1b[?2048l\x1b[=0;1u\x1b[?1049l\x1b[?1047l\x1b[?47l\x1b[H\x1b[2J';
// The screen's part: cleared again, the tab stops, home.
const SCREEN_HEAD =
  '\x1b[H\x1b[2J\x1b[3g\x1b[9G\x1bH\x1b[17G\x1bH\x1b[25G\x1bH\x1b[33G\x1bH\x1b[41G\x1bH\x1b[49G\x1bH\x1b[57G\x1bH\x1b[65G\x1bH\x1b[73G\x1bH\x1b[H';
/** A line with styles, as a captured history has it: bold red, a 256
 * color, a true color on a true color, italic underlined. */
const styled = (n: number) =>
  `\x1b[0m\x1b[1m\x1b[38;5;1mred-${n}\x1b[0m \x1b[0m\x1b[38;5;45mc256\x1b[0m \x1b[0m\x1b[38;2;200;100;50m\x1b[48;2;10;20;30mtrue\x1b[0m ` +
  `\x1b[0m\x1b[3m\x1b[4munder-italic\x1b[0m`;
const styledText = (n: number) => `red-${n} c256 true under-italic`;

/** A first paint of a terminal of `rows` rows: its history lines, pushed
 * up by as many newlines as the screen has rows, then the screen, with the
 * cursor at its last row's end unless placed elsewhere ([row, col], from
 * 1), and the paint's end (a snapshot stops before it). */
function paint(history: string[], screen: string[], rows: number, o: { cursor?: [number, number]; end?: boolean } = {}): string {
  const hist = history.length ? history.join('\r\n') + '\x1b[0m\r\n' + '\n'.repeat(rows) : '';
  const [row, col] = o.cursor ?? [screen.length, screen[screen.length - 1].length + 1];
  return PAINT_HEAD + hist + SCREEN_HEAD + screen.join('\r\n') + `\x1b[${row};${col}H\x1b[0m` + (o.end === false ? '' : '\x1b[?9001l');
}

/** The first paint of a new shell after the terminal core started again, captured. */
const NEW_SHELL = PAINT_HEAD + SCREEN_HEAD + '$ \x1b[1;3H\x1b[0m\x1b[?9001l';

/** Every line of an emulator, its scrollback first, as text. */
function lines(term: Terminal): string[] {
  term.selectAll();
  const text = term.selectionText() ?? '';
  term.clearSelection();
  return text.split('\n').map((l) => l.trimEnd());
}

/** Records what is written into emulators, in order. */
function recordWrites(): Uint8Array[] {
  const writes: Uint8Array[] = [];
  const write = Terminal.prototype.write;
  vi.spyOn(Terminal.prototype, 'write').mockImplementation(function (this: Terminal, data: Uint8Array) {
    writes.push(data.slice());
    write.call(this, data);
  });
  return writes;
}

describe('a terminal’s pane', () => {
  let made: TermPane[];
  let link: PaneLink;

  beforeEach(() => {
    vi.useFakeTimers();
    made = [];
    renderers.length = 0;
    observers.length = 0;
    gate.vt = new Promise<Vt>((resolve) => (gate.open = () => resolve(vt)));
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 0));
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
    // jsdom draws nothing: the pane's measuring context is not used (measureCell above).
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    link = new PaneLink();
  });
  afterEach(() => {
    for (const p of made) p.dispose();
    resetScrollMemory();
    setPrelude('a', 't1', undefined);
    document.body.replaceChildren();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** A pane laid out at w by h CSS pixels, as TerminalView makes it. */
  function pane(w = 800, h = 400, o: Partial<PaneOptions> = {}) {
    const host = document.createElement('div');
    const size = { w, h };
    Object.defineProperty(host, 'clientWidth', { get: () => size.w });
    Object.defineProperty(host, 'clientHeight', { get: () => size.h });
    const canvas = document.createElement('canvas');
    const textarea = document.createElement('textarea');
    host.append(canvas, textarea);
    document.body.append(host);
    const attached = vi.fn();
    const p = new TermPane(host, canvas, textarea, { ...link.options(), onAttached: attached, ...o }, DEFAULT_APPEARANCE);
    made.push(p);
    return { p, attached, size };
  }

  it('restores a TUI before old history, then completes its pending CSI and sends wheel events in the requested mode', async () => {
    link.held = true;
    const { p, attached } = pane();
    await loadEmulator();
    const image = capture('first\r\n' + 'older\r\n'.repeat(400) + 'shell\x1b[?1049h\x1b[H\x1b[?1002;1006;2004h\x1b[31mHeader\x1b[2;');
    const seq = 9007199254740993n;
    const handler = link.handler!;
    handler.synchronized!('one');
    link.release!();
    await settle(800);
    expect(p.canSend()).toBe(false);
    expect(attached).not.toHaveBeenCalled();
    handler.output(snapshotPayload(seq, image, 0, image.ready), FrameKind.Snapshot);
    await settle(0);
    expect(attached).toHaveBeenCalledOnce();
    expect(p.bracketedPaste).toBe(true);
    p.wheel(-1, 1, 1);
    expect(link.written).toEqual(['\x1b[<64;1;1M']);
    handler.output(snapshotPayload(seq, image, image.ready, image.bytes.length - image.ready), FrameKind.Snapshot);
    const live = enc('3H好\x1b[6n');
    handler.output(deltaPayload(seq + BigInt(live.length), live), FrameKind.Output);
    await settle(10);
    expect(p.screenText().split('\n').slice(0, 2)).toEqual(['Header', '  好']);
    // Only the holder answers DSR. Restoring does not invoke client effects.
    expect(link.written).toHaveLength(1);
    const end = enc('\x1b[?1002;1006l\x1b[?1049l');
    handler.output(deltaPayload(seq + BigInt(live.length + end.length), end), FrameKind.Output);
    expect(p.term!.mouseTracking).toBe(false);
    expect(lines(p.term!)).toContain('first');
    expect(lines(p.term!)).toContain('shell');
  });

  it('retains an emulator across a short disconnect, rejects a hole, and starts over with a checkpoint', async () => {
    link.held = true;
    const { p, size } = pane();
    await loadEmulator();
    const image = capture('shell\x1b[?1049h\x1b[?1007h\x1b[Hhello');
    const handler = link.handler!;
    handler.synchronized!('a');
    handler.output(snapshotPayload(41n, image, 0, image.bytes.length), FrameKind.Snapshot);
    link.release!();
    await settle(10);
    p.wheel(-1, 1, 1);
    expect(link.written).toEqual(['\x1b[A']);
    handler.closed('disconnected');
    link.connection!(true);
    expect(link.attaches.at(-1)?.sync).toEqual({ epoch: 'a', seq: '41' });
    const next = link.handler!;
    next.synchronized!('a');
    link.release!();
    await settle(10);
    expect(p.canSend()).toBe(false);
    size.w = 640;
    observers.forEach((f) => f());
    expect(p.term!.cols).toBe(100);
    next.output(deltaPayload(42n, { cols: 80, rows: 25 }), FrameKind.Grid);
    next.output(deltaPayload(43n, enc('!')), FrameKind.Output);
    next.output(deltaPayload(43n), FrameKind.Synced);
    expect(p.term!.cols).toBe(80);
    expect(lines(p.term!)).toContain('hello!');
    expect(p.canSend()).toBe(true);
    next.output(deltaPayload(45n, enc('x')), FrameKind.Output);
    expect(p.canSend()).toBe(false);
    expect(link.detached).toEqual([1]);
    await settle(ATTACH_WAIT);
    expect(link.attaches.at(-1)?.sync).toBe(true);
    link.handler!.synchronized!('a');
    link.handler!.output(snapshotPayload(45n, image, 0, image.bytes.length), FrameKind.Snapshot);
    link.release!();
    await settle(10);
    expect(p.canSend()).toBe(true);
    expect(lines(p.term!)).toContain('hello');
  });

  const transcript = Array.from({ length: 300 }, (_, i) => 'line-' + i + '\r\n');
  const erase = '\x1b[2J\x1b[3J\x1b[H';

  async function transcriptPane(reading = false) {
    link.held = true;
    const { p, size } = pane();
    await loadEmulator();
    const image = capture(transcript.join('') + 'prompt');
    const handler = link.handler!;
    handler.synchronized!('epoch');
    handler.output(snapshotPayload(1n, image, 0, image.bytes.length), FrameKind.Snapshot);
    link.release!();
    await settle(20);
    if (reading) p.scrollTo(175);
    await settle(20);

    let seq = 2n;
    const resize = () => {
      size.w = 640;
      observers.forEach((f) => f());
      handler.output(deltaPayload(seq, { cols: 80, rows: 25 }), FrameKind.Grid);
    };
    const send = (s: string) => {
      const bytes = enc(s);
      seq += BigInt(bytes.length);
      handler.output(deltaPayload(seq, bytes), FrameKind.Output);
    };
    return { p, handler, resize, send };
  }

  it.each([true, false])('keeps a slow history redraw after a resize off screen (reading history: %s)', async (reading) => {
    const { p, resize, send } = await transcriptPane(reading);
    resize();
    await settle(20);
    const before = p.screenText();
    expect(before).toContain(reading ? 'line-175' : 'prompt');
    const acked = link.acked;
    // The program erases its history on SIGWINCH and emits its transcript in several network reads.
    send('\x1b[2J\x1b[3');
    send('J\x1b[H');
    await settle(50);
    expect(p.screenText()).toBe(before);
    for (let i = 0; i < transcript.length; i += 30) {
      send(transcript.slice(i, i + 30).join(''));
      await settle(95);
      expect(p.screenText()).toBe(before);
    }
    expect(link.acked).toBeGreaterThan(acked + transcript.join('').length);
    send('new prompt');
    await settle(350);
    expect(p.term!.atBottom).toBe(!reading);
    expect(p.screenText().split('\n')[0]).toBe(reading ? 'line-175' : 'line-276');
    if (!reading) expect(p.screenText()).toContain('new prompt');
    expect(link.attaches).toHaveLength(1);
  });

  it('keeps the reading position while a resize checkpoint arrives screen first, then respects a new scroll during redraw', async () => {
    const { p, handler, send } = await transcriptPane(true);
    const larger = capture(transcript.join('') + 'live', 120, 30);
    handler.output(snapshotPayload(2n, larger, 0, larger.ready), FrameKind.Snapshot);
    await settle(50);
    expect(p.screenText().split('\n')[0]).toBe('line-175');
    handler.output(snapshotPayload(2n, larger, larger.ready, larger.bytes.length - larger.ready), FrameKind.Snapshot);
    await settle(20);
    expect(p.screenText().split('\n')[0]).toBe('line-175');
    send(erase + transcript.slice(0, 110).join(''));
    await settle(40);
    expect(p.screenText().split('\n')[0]).toBe('line-175');
    p.scrollTo(10);
    await settle(10);
    expect(p.screenText().split('\n')[0]).toBe('line-10');
    await settle(800);
    expect(p.screenText().split('\n')[0]).toBe('line-10');
  });

  it('restores a reader even when one write replaces the whole history', async () => {
    const { p, resize, send } = await transcriptPane(true);
    resize();
    send(erase + transcript.join('') + 'more\r\nnew prompt');
    await settle(400);
    expect(p.screenText().split('\n')[0]).toBe('line-175');
    expect(p.term!.atBottom).toBe(false);
  });

  it('paints ordinary output immediately after a resize and lets input interrupt a redraw', async () => {
    const { p, resize, send } = await transcriptPane();
    resize();
    send(' echo');
    await settle(20);
    expect(p.screenText()).toContain('prompt echo');
    send(erase + 'new');
    await settle(20);
    expect(p.screenText()).toContain('prompt echo');
    p.type('x');
    await settle(10);
    expect(p.screenText().trim()).toBe('new');
    expect(link.written).toEqual(['x']);
  });

  it('resumes live drawing even if a program keeps printing after clearing its history', async () => {
    const { p, resize, send } = await transcriptPane();
    resize();
    send(erase);
    for (let i = 0; i < 24; i++) {
      send('page ' + i + '\r\n'.repeat(30));
      await settle(100);
    }
    send('still running');
    await settle(20);
    expect(p.screenText()).toContain('still running');
  });

  it('rejects a corrupt history tail and never resumes, acknowledges or types into the damaged image', async () => {
    link.held = true;
    const { p } = pane();
    await loadEmulator();
    const image = capture('old\r\n'.repeat(120) + 'ready');
    const handler = link.handler!;
    handler.synchronized!('epoch');
    link.release!();
    await settle();
    handler.output(snapshotPayload(60n, image, 0, image.ready), FrameKind.Snapshot);
    await settle();
    expect(p.canSend()).toBe(true);
    const before = link.acked;
    const tail = snapshotPayload(60n, image, image.ready, image.bytes.length - image.ready);
    tail[tail.length - 1] ^= 1;
    handler.output(tail, FrameKind.Snapshot);
    handler.output(deltaPayload(61n, enc('x')), FrameKind.Output);
    p.type('dropped');
    expect(p.canSend()).toBe(false);
    expect(link.written).toEqual([]);
    expect(link.acked).toBe(before);
    await settle(ATTACH_WAIT);
    expect(link.attaches.at(-1)?.sync).toBe(true);
    expect(link.detached).toEqual([1]);
  });

  it('preserves a pending control sequence across clearing private scrollback and restoring an idle page', async () => {
    link.held = true;
    const { p } = pane();
    await loadEmulator();
    const image = capture('old\r\n'.repeat(60) + '\x1b[Hone\x1b[2;');
    const handler = link.handler!;
    handler.synchronized!('epoch');
    handler.output(snapshotPayload(6n, image, 0, image.bytes.length), FrameKind.Snapshot);
    link.release!();
    await settle();
    expect(p.clearHistory()).toBe(true);
    expect(p.scrollbar()?.total).toBe(p.term!.rows);
    handler.output(deltaPayload(9n, enc('3H!')), FrameKind.Output);
    await settle();
    const screen = p.screenText();
    expect(screen.split('\n')[1]).toBe('ol!');
    window.dispatchEvent(new Event('pageshow'));
    await settle();
    expect(p.screenText()).toBe(screen);
    expect(link.written).toEqual([]);
    expect(link.attaches).toHaveLength(1);
  });

  it('prepends only saved scrollback to a checkpoint, without leaking the previous program’s modes', async () => {
    setPrelude('a', 't1', enc('before\x1b[?1003h\x1b[?1006h'), 'saved');
    link.held = true;
    const { p } = pane();
    await loadEmulator();
    const image = capture('after');
    link.handler!.synchronized!('new');
    link.handler!.output(snapshotPayload(7n, image, 0, image.bytes.length), FrameKind.Snapshot);
    link.release!();
    await settle();
    expect(lines(p.term!).slice(0, 3)).toEqual(['before', 'saved', 'after']);
    expect(p.term!.mouseTracking).toBe(false);
  });

  it('kept before it attached, neither attaches nor draws until it is shown', async () => {
    const { p } = pane();
    p.setShown(false);
    await loadEmulator();
    expect(link.attaches).toEqual([]);
    expect(renderers).toEqual([]);
    expect(p.usage).toEqual({ hidden: true, attached: false, renderer: undefined });
    // Its tab shown again: attached and drawn.
    p.setShown(true);
    expect(link.attaches).toHaveLength(1);
    expect(renderers).toHaveLength(1);
    expect(p.usage.renderer).toBe('webgl');
  });

  it('retires the visit on a hub switch, even if the same hub returns before attach resolves', async () => {
    link.held = true;
    const { p, attached } = pane();
    await loadEmulator();
    try {
      setClientScope('other');
    } finally {
      setClientScope('');
    }
    link.release!();
    await settle();
    p.type('stale');
    expect(link.detached).toEqual([1]);
    expect(link.written).toEqual([]);
    expect(attached).not.toHaveBeenCalled();
  });

  it('gives its renderer up while kept and makes another when shown again, attached once', async () => {
    const { p } = pane();
    await loadEmulator();
    expect(renderers).toHaveLength(1);
    p.setShown(false);
    expect(renderers[0].disposed).toBe(true);
    expect(p.usage.renderer).toBeUndefined();
    p.setShown(true);
    expect(renderers).toHaveLength(2);
    expect(link.attaches).toHaveLength(1);
  });

  // A see-through background needs a canvas with an alpha channel: the pane
  // makes another renderer, on another canvas, when it starts or stops being
  // see-through, and keeps it while only the opacity changes.
  // An agent's preview curtain lies over the terminal inside its host: its
  // wheel scrolls the curtain, a press in it starts no selection.
  it('leaves the wheel and presses of a view laid over it to that view', async () => {
    pane();
    await loadEmulator();
    link.handler!.output(enc(NEW_SHELL));
    await settle(120);
    const host = document.body.lastElementChild as HTMLElement;
    const overlay = document.createElement('section');
    overlay.dataset.termOverlay = '';
    const inside = document.createElement('p');
    overlay.append(inside);
    host.append(overlay);
    const fire = (target: Element, ev: Event) => (target.dispatchEvent(ev), ev.defaultPrevented);
    const wheel = () => new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -120 });
    const press = () => new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 });
    expect(fire(host, wheel())).toBe(true);
    expect(fire(host, press())).toBe(true);
    expect(fire(inside, wheel())).toBe(false);
    expect(fire(inside, press())).toBe(false);
    expect(fire(inside, new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }))).toBe(false);
  });

  it('draws on a translucent canvas while its background is see-through', async () => {
    const { p } = pane();
    await loadEmulator();
    expect(renderers.map((r) => r.translucent)).toEqual([false]);
    const opaque = DEFAULT_APPEARANCE;
    p.setAppearance({ ...opaque, backgroundAlpha: 0.8 });
    expect(renderers.map((r) => [r.translucent, r.disposed])).toEqual([
      [false, true],
      [true, false],
    ]);
    p.setAppearance({ ...opaque, backgroundAlpha: 0.6 });
    expect(renderers).toHaveLength(2);
    p.setAppearance(opaque);
    expect(renderers.map((r) => [r.translucent, r.disposed])).toEqual([
      [false, true],
      [true, true],
      [false, false],
    ]);
  });

  // A canvas is sized in whole CSS pixels, the host's box painted to the
  // nearest device pixels: the strip between them is the terminal's color,
  // not a hairline of the page's.
  it('gives its host the background it draws, also one a program sets', async () => {
    pane();
    await loadEmulator();
    link.handler!.output(enc(NEW_SHELL));
    await settle(120);
    const host = document.body.lastElementChild as HTMLElement;
    expect(host.style.getPropertyValue('--term-bg')).toBe(cssColor(hexColor(DEFAULT_APPEARANCE.colors.background)));
    link.handler!.output(enc('\x1b]11;rgb:12/34/56\x1b\\'));
    await settle(120);
    expect(host.style.getPropertyValue('--term-bg')).toBe('#123456');
  });

  describe('with a prelude', () => {
    // A saved snapshot of a terminal of 80 by 24 that ran a shell: plain
    // and styled history lines, then its screen (stopping before the
    // paint's end, as the machine keeps it).
    const savedHistory = Array.from({ length: 40 }, (_, i) => String(i + 1));
    const savedScreen = [...Array.from({ length: 22 }, (_, i) => String(7009 + i)), 'K2-42', '$ '];
    const saved = paint([...savedHistory, styled(1), styled(2)], savedScreen, 24, { end: false });
    const savedLines = [...savedHistory, styledText(1), styledText(2), ...savedScreen.map((l) => l.trimEnd())];

    it('is written before the stream’s first byte and stays in the scrollback above the first paint', async () => {
      const writes = recordWrites();
      setPrelude('a', 't1', enc(saved), 'saved output of before');
      const { p } = pane();
      await loadEmulator();
      expect(link.attaches).toHaveLength(1);
      // The snapshot's bytes as they are, first; then what the pane adds.
      expect(writes[0]).toEqual(enc(saved));
      const before = writes.length;
      const live = enc(paint(['new-1', 'new-2'], ['$ '], 25));
      link.handler!.output(live);
      expect(writes.slice(before)).toEqual([live]);
      await settle(120);
      const all = lines(p.term!);
      // The snapshot, its note below its last row, the live history, the
      // live screen (a paint pushing its history up by a screen of its own
      // height leaves a blank row before the screen).
      expect(all.slice(0, savedLines.length + 5)).toEqual([...savedLines, 'saved output of before', 'new-1', 'new-2', '', '$']);
      // Its styles are kept: the first styled line (the 41st), shown at the top.
      p.term!.scroll('top');
      p.term!.scroll(savedHistory.length);
      const f = newFrame(p.term!.cols, p.term!.rows);
      p.term!.update(f);
      p.term!.scroll('bottom');
      const row = f.lines.find((r) => String.fromCodePoint(...r.codes.slice(0, 5)) === 'red-1');
      expect(row).toBeDefined();
      expect(row!.fg[0]).not.toBe(-1);
      expect(row!.bg[11]).not.toBe(-1);
      // Nothing of it reached the program.
      expect(link.written).toEqual([]);
    });

    it('of a snapshot taken on the alternate screen, keeps the main screen and puts its note below it', async () => {
      const alt = saved + '\x1b[?1049h\x1b[!p\x1b[?1000h\x1b[H\x1b[1mALT-APP\x1b[0m\r\nALT-LINE-2';
      setPrelude('a', 't1', enc(alt), 'saved');
      const { p } = pane();
      await loadEmulator();
      link.handler!.output(enc(NEW_SHELL));
      await settle(120);
      const all = lines(p.term!);
      expect(all.slice(0, savedLines.length + 2)).toEqual([...savedLines, 'saved', '$']);
      expect(all.join('\n')).not.toContain('ALT-');
      expect(p.term!.altScreen).toBe(false);
      // The program's mouse mode of the snapshot is not the live one's.
      expect(p.term!.mouseTracking).toBe(false);
    });

    it('keeps the rows below a cursor left above them, its note after the last of them', async () => {
      // An agent's screen: the cursor in its input box, a footer below.
      const tui = paint(['older'], ['answer', '╭────╮', '│ >  │', '╰────╯', '? for shortcuts'], 24, { cursor: [3, 5], end: false });
      setPrelude('a', 't1', enc(tui), 'saved');
      const { p } = pane();
      await loadEmulator();
      link.handler!.output(enc(NEW_SHELL));
      await settle(120);
      expect(lines(p.term!).slice(0, 8)).toEqual(['older', 'answer', '╭────╮', '│ >  │', '╰────╯', '? for shortcuts', 'saved', '$']);
    });

    it('without a note, leaves the snapshot’s rows above the first paint and nothing between', async () => {
      setPrelude('a', 't1', enc(saved));
      const { p } = pane();
      await loadEmulator();
      link.handler!.output(enc(NEW_SHELL));
      await settle(120);
      expect(lines(p.term!).slice(0, savedLines.length + 1)).toEqual([...savedLines, '$']);
    });

    it('drops what the emulator would answer, report or ring while it is written', async () => {
      const title = vi.fn();
      const bell = vi.fn();
      // Queries (device attributes, cursor position), a title, a bell and a clipboard write.
      const noisy = saved + '\x1b[c\x1b[6n\x1b]2;old title\x07\x07\x1b]52;c;aGVsbG8=\x07';
      const { p } = pane(800, 400, { onTitle: title, onBell: bell });
      await loadEmulator();
      link.handler!.output(enc(NEW_SHELL));
      await settle(120);
      // Attached again for the prelude that came: the stream is there.
      setPrelude('a', 't1', enc(noisy), 'saved');
      await settle(120);
      expect(link.attaches).toHaveLength(2);
      link.handler!.output(enc(NEW_SHELL));
      await settle(120);
      expect(link.written).toEqual([]);
      expect(title).not.toHaveBeenCalledWith('old title');
      expect(bell).not.toHaveBeenCalled();
      expect(lines(p.term!)).toContain('saved');
    });

    it('without one, writes the stream into the emulator as it comes and nothing else', async () => {
      const writes = recordWrites();
      const { p } = pane();
      await loadEmulator();
      const chunks = [enc(paint(['h1', 'h2'], ['$ '], 25)), enc('ls\r\n'), enc('a  b\r\n$ ')];
      for (const c of chunks) link.handler!.output(c);
      await settle(120);
      expect(writes).toEqual(chunks);
      expect(link.attaches).toHaveLength(1);
      expect(link.written).toEqual([]);
      expect(lines(p.term!).slice(0, 6)).toEqual(['h1', 'h2', '', '$ ls', 'a  b', '$']);
    });

    it('that comes while attached, attaches again once for a burst, with the same grid', async () => {
      const { p } = pane();
      await loadEmulator();
      link.handler!.output(enc(NEW_SHELL));
      await settle(120);
      setPrelude('a', 't1', enc('one'), 'saved');
      setPrelude('a', 't1', enc('two'), 'saved');
      setPrelude('a', 't1', enc('three'), 'saved');
      await settle(120);
      expect(link.detached).toEqual([1]);
      expect(link.attaches).toHaveLength(2);
      expect(link.attaches[1]).toMatchObject({ cols: 100, rows: 25 });
      expect(link.resized).toEqual([]);
      expect(p.attached).toBe(true);
      link.handler!.output(enc(NEW_SHELL));
      expect(lines(p.term!).slice(0, 3)).toEqual(['three', 'saved', '$']);
      // The same again changes nothing; one gone is shown gone.
      setPrelude('a', 't1', enc('three'), 'saved');
      await settle(120);
      expect(link.attaches).toHaveLength(2);
      setPrelude('a', 't1', undefined);
      await settle(120);
      expect(link.attaches).toHaveLength(3);
      link.handler!.output(enc(NEW_SHELL));
      expect(lines(p.term!)[0]).toBe('$');
    });

    it('that comes while attaching, attaches again once attached', async () => {
      link.held = true;
      const { p } = pane();
      await loadEmulator();
      expect(link.attaches).toHaveLength(1);
      setPrelude('a', 't1', enc('late'), 'saved');
      await settle(120);
      expect(link.attaches).toHaveLength(1);
      link.held = false;
      link.release!();
      await settle(120);
      expect(link.detached).toEqual([1]);
      expect(link.attaches).toHaveLength(2);
      link.handler!.output(enc(NEW_SHELL));
      expect(lines(p.term!).slice(0, 2)).toEqual(['late', 'saved']);
    });

    it('does not attach a pane kept before it attached', async () => {
      const { p } = pane();
      p.setShown(false);
      await loadEmulator();
      setPrelude('a', 't1', enc('kept'), 'saved');
      await settle(120);
      expect(link.attaches).toEqual([]);
    });

    // Saved at one grid, shown in a pane of another: [saved cols, rows], [pane width, height] (cells of 8 by 16).
    it.each([
      ['24 rows into 50', [80, 24], [800, 800]],
      ['50 rows into 24', [80, 50], [640, 384]],
      ['120 columns into 80', [120, 24], [640, 384]],
      ['40 by 24 into 100 by 50', [40, 24], [800, 800]],
    ])(
      'painted at another grid (%s), keeps every saved line in the scrollback above the live terminal’s',
      async (_, [cols, rows], [w, h]) => {
        const history = Array.from({ length: 80 }, (_, i) => `h${i + 1}-${'y'.repeat(i % 3 === 0 ? cols - 10 : 5)}`);
        const screen = [...Array.from({ length: rows - 1 }, (_, i) => `s${i + 1}`), '$ '];
        setPrelude('a', 't1', enc(paint(history, screen, rows, { end: false })), 'NOTE', { cols, rows });
        const { p } = pane(w, h);
        await loadEmulator();
        const live = { cols: w / 8, rows: h / 16 };
        expect(link.attaches[0]).toMatchObject(live);
        // The emulator went back to the pane's grid before the stream's first byte.
        expect([p.term!.cols, p.term!.rows]).toEqual([live.cols, live.rows]);
        link.handler!.output(enc(paint(['new-1'], ['$ '], live.rows)));
        await settle(120);
        // As the paint left them at its own grid: its history, the blank row
        // it pushed up with it, its screen; then the note and the live history.
        const saved = [...history, '', ...screen.map((l) => l.trimEnd())];
        expect(lines(p.term!).slice(0, saved.length + 2)).toEqual([...saved, 'NOTE', 'new-1']);
      },
    );

    // A snapshot's bytes are a program's output: what they leave set must
    // not reach the live terminal. A link left open, black text colors,
    // reverse video, the mouse, pastes, focus and the size reported, kitty
    // keyboard flags on both screens.
    const hostile =
      saved +
      '\x1b[?1049h\x1b[>31u\x1b[>31u\x1b[?1049l' +
      '\x1b]8;;https://evil.example/\x1b\\\x1b]10;#000000\x07\x1b]11;#000000\x07\x1b[?5h\x1b[?1003h\x1b[?1006h\x1b[?2004h\x1b[?1004h' +
      '\x1b[>31u\x1b[?2048h\x1b[?1h\x1b[?67h\x1b[20h\x1b[?1007l\x1b[6 q linked';
    const ctrlA = (t: Terminal) => new TextDecoder().decode(t.encodeKey({ action: 'press', code: 'KeyA', mods: 2, text: 'a' }));

    it('of hostile output, leaves none of its state to the live terminal after its first paint', async () => {
      setPrelude('a', 't1', enc(hostile), 'saved');
      const { p } = pane();
      await loadEmulator();
      link.handler!.output(enc(paint(['new-1'], ['$ '], 25)));
      link.handler!.output(enc('echo hi'));
      await settle(120);
      const term = p.term!;
      expect(lines(term)).toContain('saved');
      // The live text links nowhere, and is drawn in the theme's colors.
      expect(p.screenText().split('\n')[0]).toBe('$ echo hi');
      for (let x = 0; x < 9; x++) expect(term.hyperlinkAt(x, 0)).toBeUndefined();
      const f = newFrame(term.cols, term.rows);
      term.update(f);
      const colors = DEFAULT_APPEARANCE.colors;
      expect(f.colors.fg).toBe(hexColor(colors.foreground));
      expect(f.colors.bg).toBe(hexColor(colors.background));
      expect(term.mode(5)).toBe(false);
      expect(term.mouseTracking).toBe(false);
      expect(ctrlA(term)).toBe('\x01');
      // A program on the alternate screen: no flags of the snapshot's there either.
      link.handler!.output(enc('\x1b[?1049h'));
      expect(ctrlA(term)).toBe('\x01');
    });

    it('brings every mode the emulator has, flipped on both screens, back to a new emulator’s', async () => {
      // libghostty-vt's modes (DEC private, then ANSI); the ones that switch
      // screens or save the cursor are actions, and 3 (132 columns) takes
      // no effect without 40, which is reset.
      const dec = [1, 4, 5, 6, 7, 8, 9, 12, 25, 40, 45, 66, 67, 69, 1000, 1002, 1003, 1004, 1005, 1006, 1007, 1015, 1016];
      const more = [1035, 1036, 1039, 1045, 2004, 2026, 2027, 2031, 2048];
      const ansi = [2, 4, 12, 20];
      // A new emulator as the pane makes it: the cursor of the settings.
      const a = DEFAULT_APPEARANCE;
      const fresh = new Terminal(vt, 100, 25);
      fresh.setCursorDefaults(a.cursorStyle, a.cursorBlink);
      fresh.write(enc('\x1b[0 q'));
      const flip =
        [...dec, ...more].map((n) => `\x1b[?${n}${fresh.mode(n) ? 'l' : 'h'}`).join('') +
        ansi.map((n) => `\x1b[${n}${fresh.mode(n, true) ? 'l' : 'h'}`).join('') +
        '\x1b[>31u\x1b[>4;2m\x1b(0\x0e\x1b[5;10r\x1b[1;7;38;5;9m\x1b]8;;https://evil.example/\x1b\\\x1b]4;1;#000000\x07\x1b]12;#000000\x07\x1b[6 q';
      setPrelude('a', 't1', enc(`${saved}${flip}\x1b[?1049h${flip}x`), 'saved');
      const { p } = pane();
      await loadEmulator();
      link.handler!.output(enc('$ '));
      await settle(700);
      const term = p.term!;
      const keys = (t: Terminal) =>
        [
          { code: 'KeyA', mods: 2, text: 'a' },
          { code: 'KeyB', mods: 4, text: 'b' },
          { code: 'Enter', mods: 0 },
          { code: 'Enter', mods: 2 },
          { code: 'Backspace', mods: 0 },
          { code: 'ArrowUp', mods: 0 },
          { code: 'Numpad1', mods: 0, text: '1' },
          { code: 'Escape', mods: 0 },
          { code: 'Tab', mods: 1 },
        ].map((k) => new TextDecoder().decode(t.encodeKey({ action: 'press', ...k })));
      const state = (t: Terminal) => ({
        dec: [...dec, ...more].map((n) => [n, t.mode(n)]),
        ansi: ansi.map((n) => [n, t.mode(n, true)]),
        keys: keys(t),
        paste: new TextDecoder().decode(t.encodePaste('a\nb')),
        focus: new TextDecoder().decode(t.encodeFocus(true)),
        mouse: t.mouseTracking,
        cursor: (() => {
          const f = newFrame(t.cols, t.rows);
          t.update(f);
          return [f.cursor.style, f.cursor.blinking, f.cursor.visible];
        })(),
      });
      const want = state(fresh);
      expect(state(term)).toEqual(want);
      // And on the alternate screen a live program enters.
      term.write(enc('\x1b[?1049h'));
      fresh.write(enc('\x1b[?1049h'));
      expect(state(term)).toEqual(state(fresh));
      fresh.dispose();
      // What it writes is plain text, in the theme's styles, linked nowhere.
      term.write(enc('\x1b[Hqx'));
      const f = newFrame(term.cols, term.rows);
      term.update(f);
      expect(String.fromCodePoint(...f.lines[0].codes.slice(0, 2))).toBe('qx');
      expect([f.lines[0].fg[0], f.lines[0].bg[0], f.lines[0].flags[0]]).toEqual([-1, -1, 0]);
      expect(term.hyperlinkAt(0, 0)).toBeUndefined();
    });

    it('of hostile output, leaves none of its state to live output that comes without a first paint', async () => {
      setPrelude('a', 't1', enc(hostile), 'saved');
      const { p, size } = pane();
      await loadEmulator();
      // The terminal core dropped the paint (above 4 MiB): only the program's output comes.
      link.handler!.output(enc('$ echo hi\r\nhi\r\n$ '));
      await settle(700);
      const term = p.term!;
      // No bytes its modes would have the pane send.
      const fresh = new Terminal(vt, term.cols, term.rows);
      for (const mode of [1, 5, 67, 1003, 1004, 1006, 1007, 2004, 2048]) expect(term.mode(mode), `?${mode}`).toBe(fresh.mode(mode));
      expect(term.mode(20, true)).toBe(false);
      fresh.dispose();
      expect(term.mouseTracking).toBe(false);
      expect(ctrlA(term)).toBe('\x01');
      expect(term.hyperlinkAt(2, 0)).toBeUndefined();
      p.paste('ls\nrm x');
      expect(link.written).toEqual(['ls\rrm x']);
      p.focus();
      (document.activeElement as HTMLElement).blur();
      size.w = 640;
      observers.forEach((f) => f());
      expect(link.resized).toEqual([[80, 25]]);
      expect(link.written).toEqual(['ls\rrm x']);
    });

    it('keeps what is typed while it attaches again for one, and sends it on the new stream', async () => {
      const { p, attached } = pane();
      await loadEmulator();
      link.handler!.output(enc(NEW_SHELL));
      await settle(120);
      link.held = true;
      setPrelude('a', 't1', enc('late'), 'saved');
      await settle(120);
      expect(link.attaches).toHaveLength(2);
      expect(p.attached).toBe(false);
      p.type('claude --resume X\r');
      p.paste('more');
      expect(link.written).toEqual([]);
      // The link can deliver the first bytes in the same batch as the attach reply.
      const before = link.acked;
      link.release!();
      link.handler!.output(enc('early'));
      expect(link.acked).toBe(before);
      await settle();
      expect(link.acked).toBe(before + 5);
      expect(link.written).toEqual(['claude --resume X\r', 'more']);
      expect(attached).toHaveBeenCalledTimes(2);
      // Attached, it sends at once.
      p.type('x');
      expect(link.written).toEqual(['claude --resume X\r', 'more', 'x']);
    });

    it('keeps at most 64 KiB of it, and drops it when that attach fails or the pane goes', async () => {
      const { p } = pane();
      await loadEmulator();
      link.handler!.output(enc(NEW_SHELL));
      await settle(120);
      link.held = true;
      setPrelude('a', 't1', enc('one'), 'saved');
      await settle(120);
      p.type('a'.repeat(40 * 1024));
      p.type('b'.repeat(30 * 1024));
      p.type('c');
      link.release!();
      await settle();
      expect(link.written.map((s) => s[0] + s.length)).toEqual([`a${40 * 1024}`, 'c1']);
      // Refused: nothing of it is sent by a later attach.
      link.written = [];
      setPrelude('a', 't1', enc('two'), 'saved');
      await settle(120);
      p.type('lost');
      link.refuse!();
      await settle();
      expect(link.attaches).toHaveLength(3);
      await settle(ATTACH_WAIT);
      expect(link.attaches).toHaveLength(4);
      link.release!();
      await settle();
      expect(p.attached).toBe(true);
      expect(link.written).toEqual([]);
      // Gone while it attaches again: nothing is sent.
      setPrelude('a', 't1', enc('three'), 'saved');
      await settle(120);
      p.type('gone');
      const before = link.detached.length;
      p.dispose();
      link.release!();
      await settle();
      expect(link.detached).toHaveLength(before + 1);
      expect(link.written).toEqual([]);
    });
  });

  describe('pasting', () => {
    /** A paste of the clipboard's types into the pane's field. */
    function pasteInto(ta: HTMLTextAreaElement, data: Record<string, string>) {
      const ev = new Event('paste', { bubbles: true, cancelable: true });
      const clipboardData = { types: Object.keys(data), files: [], getData: (type: string) => data[type] ?? '' };
      Object.defineProperty(ev, 'clipboardData', { value: clipboardData });
      ta.dispatchEvent(ev);
      return ev;
    }
    async function attachedPane(o: Partial<PaneOptions> = {}) {
      const made = pane(800, 400, o);
      await loadEmulator();
      link.handler!.output(enc(NEW_SHELL));
      await settle(120);
      const ta = document.body.lastElementChild!.querySelector('textarea')!;
      return { ...made, ta };
    }

    it('pastes what the page makes of the clipboard (objects cut: their paths) instead of its text', async () => {
      const own = vi.fn((dt: DataTransfer) => (dt.types.includes('objects') ? Promise.resolve("'/w/my file' ") : undefined));
      const { ta } = await attachedPane({ onPasteData: own });
      expect(pasteInto(ta, { objects: '…', 'text/plain': '/w/my file' }).defaultPrevented).toBe(true);
      await settle();
      expect(link.written).toEqual(["'/w/my file' "]);
      // Anything else is the clipboard's text, as always.
      pasteInto(ta, { 'text/plain': 'echo hi' });
      await settle();
      expect(link.written).toEqual(["'/w/my file' ", 'echo hi']);
      expect(own).toHaveBeenCalledTimes(2);
    });

    it('pastes nothing for objects that came to nothing', async () => {
      const { ta } = await attachedPane({ onPasteData: () => Promise.resolve(undefined) });
      pasteInto(ta, { objects: '…', 'text/plain': '/w/a' });
      await settle();
      expect(link.written).toEqual([]);
    });
  });

  describe('whose program ended', () => {
    async function ended(o: Partial<PaneOptions> = {}, known = true, started?: number) {
      const closed = vi.fn();
      const reopened = vi.fn();
      const made = pane(800, 400, { onClosed: closed, onReopen: reopened, ...o });
      if (known) made.p.setProgram(200, started);
      await loadEmulator();
      link.handler!.output(enc(NEW_SHELL));
      await settle(120);
      if (!known) made.p.setProgram(200);
      // The terminal core stopped: the program ended with it.
      link.handler!.closed('exited', 1);
      expect(closed).toHaveBeenCalledWith('exited', 1);
      return { ...made, closed, reopened };
    }

    it('distinguishes a reused pid from the previous program only with two known creation times', async () => {
      const { p, reopened } = await ended({}, true, 1000);
      p.setProgram(200);
      p.setProgram(200, 1000);
      expect(reopened).not.toHaveBeenCalled();
      p.setProgram(200, 2000);
      await settle();
      expect(reopened).toHaveBeenCalledOnce();
      expect(link.attaches).toHaveLength(2);
    });

    it('attaches again once, when the terminal has another program', async () => {
      const { p, attached, reopened } = await ended();
      expect(p.attached).toBe(false);
      expect(attached).toHaveBeenCalledTimes(1);
      // The record says finished, then the terminal core is away: no program.
      p.setProgram(undefined);
      p.setProgram(undefined);
      await settle();
      expect(link.attaches).toHaveLength(1);
      // The terminal core started again and gave the kept terminal a new shell at its address.
      p.setProgram(201);
      expect(reopened).toHaveBeenCalledTimes(1);
      await settle();
      expect(link.attaches).toHaveLength(2);
      expect(attached).toHaveBeenCalledTimes(2);
      expect(p.attached).toBe(true);
      p.setProgram(201);
      await settle();
      expect(link.attaches).toHaveLength(2);
      // Input reaches the new program.
      p.type('ls\r');
      expect(link.written).toEqual(['ls\r']);
    });

    it('stays closed while the terminal is finished or runs the program that ended', async () => {
      const { p, attached, reopened } = await ended();
      p.setProgram(undefined);
      p.setProgram(200);
      await settle(50);
      expect(link.attaches).toHaveLength(1);
      expect(attached).toHaveBeenCalledTimes(1);
      expect(reopened).not.toHaveBeenCalled();
      p.type('x');
      expect(link.written).toEqual([]);
    });

    it('takes the program the record names once attached as the stream’s', async () => {
      const { p, reopened } = await ended({}, false);
      p.setProgram(200);
      await settle();
      expect(link.attaches).toHaveLength(1);
      p.setProgram(300);
      await settle();
      expect(reopened).toHaveBeenCalledTimes(1);
      expect(link.attaches).toHaveLength(2);
    });

    it('is not closed for good by the connection going: a program does not attach it, the connection coming back does', async () => {
      const { p, attached } = pane();
      p.setProgram(200);
      await loadEmulator();
      link.handler!.closed('disconnected');
      p.setProgram(201);
      await settle();
      expect(link.attaches).toHaveLength(1);
      expect(attached).toHaveBeenCalledTimes(1);
      link.connection!(true);
      await settle();
      expect(link.attaches).toHaveLength(2);
      expect(attached).toHaveBeenCalledTimes(2);
    });

    it('a stream closed before attach resolves cannot detach its replacement or transfer its credit', async () => {
      link.held = true;
      const { p, attached } = pane();
      await loadEmulator();
      const stale = link.handler!;
      stale.output(enc('unacknowledged'));
      stale.closed('disconnected');
      link.held = false;
      link.connection!(true);
      await settle();
      // Both visits used stream 1. Only the replacement still owns it.
      link.release!();
      await settle();
      stale.output(enc('ignored'));
      stale.closed('exited');
      expect(p.attached).toBe(true);
      expect(attached).toHaveBeenCalledTimes(1);
      expect(link.detached).toEqual([]);
      expect(link.acked).toBe(0);
    });

    it('lets appKey intercept Ctrl+B before Ghostty encodes it, and sends Ctrl+B when unbound', async () => {
      let intercept = true;
      const appKey = vi.fn(() => intercept);
      const { p } = pane(800, 400, { appKey });
      p.setProgram(100);
      await loadEmulator();
      const ta = document.querySelector('textarea')!;
      const ev1 = new KeyboardEvent('keydown', { key: 'b', code: 'KeyB', ctrlKey: true, cancelable: true });
      ta.dispatchEvent(ev1);
      expect(appKey).toHaveBeenCalledTimes(1);
      expect(ev1.defaultPrevented).toBe(true);
      expect(link.written).toEqual([]);

      intercept = false;
      const ev2 = new KeyboardEvent('keydown', { key: 'b', code: 'KeyB', ctrlKey: true, cancelable: true });
      ta.dispatchEvent(ev2);
      expect(ev2.defaultPrevented).toBe(true);
      expect(link.written).toEqual(['\x02']);
    });

    it('replays a prelude from another grid with styled ANSI output intact and without mutating the pane frame', async () => {
      // Saved at 60x15 while the live pane is 100x25 (800x400 with 8x16 cells).
      const ansi = '\x1b[32mBUILD OK\x1b[0m\r\n\x1b[31mWARN line\x1b[0m';
      setPrelude('a', 't1', enc(ansi), '-- output saved earlier --', { cols: 60, rows: 15 });
      const { p } = pane(800, 400);
      await loadEmulator();
      link.handler!.output(enc('\x1b[H\x1b[2J$ new-shell'));
      await settle(700);
      const term = p.term!;
      expect([term.cols, term.rows]).toEqual([100, 25]);
      // Live viewport shows the new shell cleanly on the live grid.
      expect(p.screenText()).toContain('$ new-shell');
      // Scrollback above the new shell preserves both the styled ANSI lines and the dim note.
      const bar = term.scrollbar();
      expect(bar.total).toBeGreaterThan(bar.len);
      term.scroll(-bar.offset);
      const top = newFrame(term.cols, term.rows);
      term.update(top);
      const text = top.lines.map((r) => String.fromCodePoint(...r.codes.filter((c) => c !== 0)).trimEnd()).join('\n');
      expect(text).toContain('BUILD OK');
      expect(text).toContain('WARN line');
      expect(text).toContain('-- output saved earlier --');
      // Foreground color of 'BUILD OK' (SGR 32 -> palette index 2) survived replay.
      const buildRow = top.lines.find((r) => String.fromCodePoint(...r.codes.filter((c) => c !== 0)).includes('BUILD OK'))!;
      expect(buildRow.fg[0]).toBe(hexColor(DEFAULT_APPEARANCE.colors.palette[2]));
    });

    it('delays the first-paint timeout until a slow remote attach resolves so scroll restoration is not lost', async () => {
      link.held = true;
      noteScroll('a', 't1', { total: 40, offset: 5, len: 25, rows: ['line-005'] });
      const { p } = pane(800, 400);
      await loadEmulator();
      // Attach RPC takes 900ms (> PAINT_MAX_MS = 600ms) over a slow remote link.
      await settle(900);
      expect(p.attached).toBe(false);
      // Attach resolves and first paint streams scrollback containing line-005.
      link.release!();
      await settle(10);
      let burst = '';
      for (let i = 0; i < 40; i++) burst += `line-${String(i).padStart(3, '0')}\r\n`;
      link.handler!.output(enc(burst));
      await settle(700);
      expect(p.attached).toBe(true);
      // Scroll position was restored to line-005 rather than consumed while attaching.
      expect(p.screenText()).toContain('line-005');
      expect(p.term!.atBottom).toBe(false);
    });

    it('reattaches after exhausted attach retries on restarted program or tab reveal, and reopens core-ended pane on same-pid reboot', async () => {
      const reopened = vi.fn();
      // Exhaust all 6 attach attempts (1 initial + 5 retries) while a kept terminal restarts.
      link.held = true;
      const { p, attached } = pane(800, 400, { onReopen: reopened });
      await loadEmulator();
      for (let i = 0; i < 6; i++) {
        link.refuse!();
        await settle(10_000);
      }
      expect(link.attaches).toHaveLength(6);
      expect(p.attached).toBe(false);

      // No further retry fires on its own, but setProgram(newPid) recovers immediately.
      link.held = false;
      p.setProgram(200);
      await settle(50);
      expect(link.attaches).toHaveLength(7);
      expect(p.attached).toBe(true);
      expect(attached).toHaveBeenCalledTimes(1);

      // Core ends due to host reboot: stream closes with host_shutdown while pid was 200.
      link.handler!.closed('host_shutdown');
      expect(p.attached).toBe(false);
      // After reboot, the restarted kept shell reuses the exact same pid (200).
      link.connection!(true);
      await settle(50);
      expect(reopened).toHaveBeenCalledTimes(1);
      expect(link.attaches).toHaveLength(8);
      expect(p.attached).toBe(true);

      // Hidden kept tab whose retries exhausted recovers when shown again.
      p.setShown(false);
      link.handler!.closed('disconnected');
      link.held = true;
      link.connection!(true);
      await settle(10);
      for (let i = 0; i < 6; i++) {
        link.refuse!();
        await settle(10_000);
      }
      expect(p.attached).toBe(false);
      link.held = false;
      p.setShown(true);
      await settle(50);
      expect(p.attached).toBe(true);
    });

    it('sends the restored grid when resized during a slow remote attach, after zero-width collapse, or when remote size lags', async () => {
      // 1. Slow remote attach started while narrow, then widened before attach resolves.
      link.held = true;
      let remote: { cols: number; rows: number } | undefined = { cols: 15, rows: 25 };
      const { size, p } = pane(120, 400, { remoteSize: () => remote });
      const setWidth = (w: number) => {
        size.w = w;
        for (const cb of observers) cb();
      };
      await loadEmulator();
      expect(link.attaches).toHaveLength(1);
      expect([link.attaches[0].cols, link.attaches[0].rows]).toEqual([15, 25]);
      // The window widens before the attach resolves. The first grid
      // presented and sent to the remote process must reflect the change.
      setWidth(800); // 100 cols
      expect(link.resized).toEqual([]);
      link.release!();
      await settle(20);
      expect(p.term!.cols).toBe(100);
      expect(link.resized).toContainEqual([100, 25]);

      // 2. Collapsing to zero width and restoring to the exact same width forces a resize & redraw.
      remote = { cols: 100, rows: 25 };
      await settle(150);
      link.resized.length = 0;
      setWidth(0);
      expect(link.resized).toEqual([]);
      setWidth(800);
      expect(link.resized).toContainEqual([100, 25]);

      // 3. If remote core still reports a narrow size after resize settles, verify timer re-sends the current grid.
      await settle(150);
      link.resized.length = 0;
      remote = { cols: 12, rows: 25 };
      setWidth(960); // 120 cols
      expect(link.resized).toEqual([[120, 25]]);
      // Simulate remote still lagging at 12 cols when settle check fires.
      await settle(150);
      expect(link.resized).toEqual([
        [120, 25],
        [120, 25],
      ]);
    });

    it('extends wrapped OSC 8 hyperlinks across trailing WIDE_HEAD spacer cells left by wrapped CJK characters', async () => {
      // 80px / 8px = 10 columns, 160px / 16px = 10 rows.
      const { p } = pane(80, 160);
      await loadEmulator();
      // 9 ASCII chars + 2-col CJK '中' wraps leaving a WIDE_HEAD spacer at row 0 col 9.
      link.handler!.output(enc('\x1b]8;;https://example.com/\x1b\\123456789中ab\x1b]8;;\x1b\\'));
      await settle(700);
      const internal = p as unknown as {
        frame: { lines: Array<{ wide: Uint8Array; link: Uint8Array }> };
        linkAt(col: number, row: number): { cells: Array<{ y: number; from: number; to: number }>; link: { text: string } } | undefined;
      };
      expect(internal.frame.lines[0].wide[9]).toBe(3);
      // Simulate the WIDE_HEAD spacer cell without the hyperlink flag set.
      internal.frame.lines[0].link[9] = 0;
      const fromTop = internal.linkAt(2, 0);
      const fromBottom = internal.linkAt(0, 1);
      expect(fromTop?.link.text).toBe('https://example.com/');
      expect(fromTop?.cells).toEqual([
        { y: 0, from: 0, to: 9 },
        { y: 1, from: 0, to: 4 },
      ]);
      expect(fromBottom?.link.text).toBe('https://example.com/');
      expect(fromBottom?.cells).toEqual([
        { y: 0, from: 0, to: 9 },
        { y: 1, from: 0, to: 4 },
      ]);
    });
  });

  describe('focus-to-seen and Canvas 2D physical backing store', () => {
    it('tracks document.hasFocus() and window focus/blur so done turns are never stranded in Inbox', async () => {
      let winFocused = false;
      vi.spyOn(document, 'hasFocus').mockImplementation(() => winFocused);

      const { p } = pane();
      await loadEmulator();
      expect(link.focused).toEqual([]);

      // Focusing textarea while window is unfocused does NOT claim focus on the stream.
      p.focus();
      expect(link.focused).toEqual([]);

      // Window regains focus while textarea is activeElement -> reports focus(stream, true).
      winFocused = true;
      window.dispatchEvent(new Event('focus'));
      expect(link.focused).toEqual([[1, true]]);

      // Window blurs while textarea remains document.activeElement -> reports focus(stream, false).
      winFocused = false;
      window.dispatchEvent(new Event('blur'));
      expect(link.focused).toEqual([
        [1, true],
        [1, false],
      ]);

      // Window regains focus -> reports focus(stream, true) again so finished turns clear.
      winFocused = true;
      window.dispatchEvent(new Event('focus'));
      expect(link.focused).toEqual([
        [1, true],
        [1, false],
        [1, true],
      ]);

      // Explicitly calling focus() while already focused flushes focus(stream, true) to the hub.
      p.focus();
      expect(link.focused).toEqual([
        [1, true],
        [1, false],
        [1, true],
        [1, true],
      ]);
    });

    it('flushes focus(stream, true) when a stream attaches or reconnects while already focused', async () => {
      vi.spyOn(document, 'hasFocus').mockReturnValue(true);

      link.held = true;
      const { p } = pane();
      // Focus before stream attaches.
      p.focus();
      await loadEmulator();
      expect(link.focused).toEqual([]);

      // Stream attaches -> flushes focus(1, true).
      link.held = false;
      link.release!();
      await settle();
      expect(link.focused).toEqual([[1, true]]);

      // Stream drops and reconnects while still focused -> flushes focus(1, true) again.
      link.handler!.closed('disconnected');
      link.connection!(true);
      await settle();
      expect(link.focused).toEqual([
        [1, true],
        [1, true],
      ]);
    });

    it('sizes Canvas 2D fallback backing store from devicePixelContentBoxSize and fills host at 100% CSS', async () => {
      Object.defineProperty(window, 'devicePixelRatio', { value: 1.25, configurable: true });
      const { size } = pane(500, 300, { standalone: true });
      const host = document.body.lastElementChild as HTMLElement;
      const canvas = host.querySelector('canvas')!;
      vi.spyOn(host, 'getBoundingClientRect').mockReturnValue({
        left: 0,
        top: 0,
        right: 500.4,
        bottom: 300.4,
        width: 500.4,
        height: 300.4,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });
      await loadEmulator();

      // Without devicePixelContentBoxSize: uses Math.round(rect * dpr) = 626x376 (not truncated clientWidth * dpr = 625x375),
      // and styles canvas at 100% rather than fractional px.
      expect(renderers.at(-1)?.size).toEqual([626, 376]);
      expect(canvas.style.width).toBe('100%');
      expect(canvas.style.height).toBe('100%');

      // With devicePixelContentBoxSize delivered by ResizeObserver: uses exact physical device pixels.
      observers.forEach((f) => f([{ devicePixelContentBoxSize: [{ inlineSize: 627, blockSize: 377 }] } as unknown as ResizeObserverEntry]));
      expect(renderers.at(-1)?.size).toEqual([627, 377]);
      expect(canvas.style.width).toBe('100%');
      expect(canvas.style.height).toBe('100%');
      void size;
    });
  });
});
