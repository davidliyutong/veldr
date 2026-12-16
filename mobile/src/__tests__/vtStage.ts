// The terminal emulator in jsdom, for the tests of the phone's terminal: the
// real libghostty-vt (packages/terminal/src/vt/ghostty-vt.wasm), a cell whose size follows
// the text's (jsdom has no fonts), a renderer that draws nothing (no WebGL),
// layout read from the elements' own pixel sizes (jsdom lays nothing out),
// ResizeObservers the test calls, and frames on timers. A test file mocks
// the web UI's modules with these factories:
//
//   vi.mock('@workspace/terminal/vt/module', async (a) => (await import('./vtStage.ts')).moduleMock(a));
//   vi.mock('@workspace/terminal/vt/atlas', async (a) => (await import('./vtStage.ts')).atlasMock(a));
//   vi.mock('@workspace/terminal/vt/renderer', async (a) => (await import('./vtStage.ts')).rendererMock(a));
//
// then calls stage() in beforeEach and the returned undo in afterEach.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { vi } from 'vitest';
import type * as ModuleTypes from '@workspace/terminal/vt/module';

// The tests run in mobile/ (pnpm -C mobile test); under jsdom a module's URL is no file's.
const WASM = resolve(process.cwd(), '../packages/terminal/src/vt/ghostty-vt.wasm');

let loaded: ModuleTypes.Vt | undefined;

/** The emulator's module, loaded at once from its file. */
export async function moduleMock(actual: () => Promise<unknown>) {
  const real = (await actual()) as typeof ModuleTypes;
  loaded ??= real.vtFromBytes(readFileSync(WASM));
  const vt = loaded;
  return { ...real, loadVt: () => Promise.resolve(vt), loadedVt: () => vt };
}

/** A cell 0.6 × 1.25 the text's size in device pixels. */
export async function atlasMock(actual: () => Promise<unknown>) {
  const real = (await actual()) as Record<string, unknown>;
  return {
    ...real,
    measureCell: (_ctx: unknown, o: { fontSize: number; fontWeight: 400 | 500 }, dpr: number) => ({
      cw: Math.max(1, Math.round(o.fontSize * 0.6 * dpr)),
      ch: Math.max(1, Math.round(o.fontSize * 1.25 * dpr)),
      fontPx: Math.round(o.fontSize * dpr),
      family: 'monospace',
      weight: o.fontWeight,
      baseline: Math.round(o.fontSize * dpr),
      dpr,
    }),
  };
}

/** Renderers that draw nothing. */
export async function rendererMock(actual: () => Promise<unknown>) {
  const real = (await actual()) as Record<string, unknown>;
  return {
    ...real,
    createRenderer: () => ({
      kind: 'webgl' as const,
      translucent: false,
      setMetrics() {},
      invalidate() {},
      render() {},
      resize() {},
      dispose() {},
    }),
  };
}

/** The ResizeObservers made, to tell them their element changed. */
export const observers = new Set<{ cb: ResizeObserverCallback; els: Set<Element> }>();

class StageResizeObserver {
  private readonly entry: { cb: ResizeObserverCallback; els: Set<Element> };
  constructor(cb: ResizeObserverCallback) {
    this.entry = { cb, els: new Set() };
    observers.add(this.entry);
  }
  observe(el: Element): void {
    this.entry.els.add(el);
  }
  unobserve(el: Element): void {
    this.entry.els.delete(el);
  }
  disconnect(): void {
    observers.delete(this.entry);
  }
}

/** Tells every observer of el that it changed. */
export function resized(el: Element): void {
  for (const o of [...observers]) if (o.els.has(el)) o.cb([{ target: el } as unknown as ResizeObserverEntry], o as never);
}

/** The space of the terminal's view (.m-term-view), CSS pixels. */
export const view = { w: 390, h: 600 };

const px = (v: string) => (v.endsWith('px') ? Number.parseFloat(v) : 0);

function sizeOf(el: HTMLElement): { w: number; h: number } {
  // The view, and what lies over it as large (the agent's preview).
  if (el.classList.contains('m-term-view') || el.classList.contains('m-term-stage') || el.classList.contains('tp-layer')) return view;
  return { w: px(el.style.width), h: px(el.style.height) };
}

/** Lays the terminal out in jsdom; returns the undo. */
export function stage(): () => void {
  const proto = HTMLElement.prototype;
  const rect = Object.getOwnPropertyDescriptor(Element.prototype, 'getBoundingClientRect')!;
  const cw = Object.getOwnPropertyDescriptor(Element.prototype, 'clientWidth')!;
  const ch = Object.getOwnPropertyDescriptor(Element.prototype, 'clientHeight')!;
  Object.defineProperty(proto, 'getBoundingClientRect', {
    configurable: true,
    value(this: HTMLElement) {
      const s = sizeOf(this);
      return { x: 0, y: 0, left: 0, top: 0, width: s.w, height: s.h, right: s.w, bottom: s.h, toJSON() {} };
    },
  });
  Object.defineProperty(proto, 'clientWidth', {
    configurable: true,
    get: function (this: HTMLElement) {
      return sizeOf(this).w;
    },
  });
  Object.defineProperty(proto, 'clientHeight', {
    configurable: true,
    get: function (this: HTMLElement) {
      return sizeOf(this).h;
    },
  });
  // An element's offsets are its style's (the textarea the pane keeps at the cursor).
  const offsets = { offsetLeft: 'left', offsetTop: 'top', offsetWidth: 'width', offsetHeight: 'height' } as const;
  const saved = Object.keys(offsets).map((k) => [k, Object.getOwnPropertyDescriptor(HTMLElement.prototype, k)] as const);
  for (const [name, from] of Object.entries(offsets)) {
    Object.defineProperty(proto, name, {
      configurable: true,
      get: function (this: HTMLElement) {
        return px(this.style[from]);
      },
    });
  }
  vi.stubGlobal('ResizeObserver', StageResizeObserver);
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 0) as unknown as number);
  vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
  return () => {
    delete (proto as unknown as Record<string, unknown>).getBoundingClientRect;
    delete (proto as unknown as Record<string, unknown>).clientWidth;
    delete (proto as unknown as Record<string, unknown>).clientHeight;
    Object.defineProperty(Element.prototype, 'getBoundingClientRect', rect);
    Object.defineProperty(Element.prototype, 'clientWidth', cw);
    Object.defineProperty(Element.prototype, 'clientHeight', ch);
    for (const [name, d] of saved) if (d) Object.defineProperty(HTMLElement.prototype, name, d);
    observers.clear();
    vi.unstubAllGlobals();
  };
}
