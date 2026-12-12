import { afterEach, beforeEach, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

export const TEST_NOW = 1_760_000_000_000;

/** The window a test draws the portal in: its width chooses the layout
 * (lib/layout.tsx), its pointer the sizes; jsdom has no media queries, so
 * window.matchMedia answers from this. Each test starts wide, with a
 * mouse. */
export interface TestViewport {
  width: number;
  coarse: boolean;
}
const WIDE: TestViewport = { width: 1280, coarse: false };
export const viewport: TestViewport = { ...WIDE };

/** The lists listening to a media query's changes. */
const mediaListeners = new Set<() => void>();

/** Draws the portal in another window: the next mounts, and the ones
 * mounted, whose media queries change (a window resized, a phone turned).
 * A phone's is 390 px wide and touched. */
export function setViewport(next: Partial<TestViewport>): void {
  Object.assign(viewport, next);
  for (const fn of [...mediaListeners]) fn();
}

function matches(query: string): boolean {
  const min = /\(min-width:\s*(\d+)px\)/.exec(query);
  if (min) return viewport.width >= Number(min[1]);
  const max = /\(max-width:\s*(\d+)px\)/.exec(query);
  if (max) return viewport.width <= Number(max[1]);
  if (/\(pointer:\s*coarse\)|\(hover:\s*none\)/.test(query)) return viewport.coarse;
  if (/\(pointer:\s*fine\)|\(hover:\s*hover\)/.test(query)) return !viewport.coarse;
  return false;
}

window.matchMedia = (query: string) => {
  const list = {
    get matches() {
      return matches(query);
    },
    media: query,
    onchange: null,
    addEventListener: (_type: string, fn: () => void) => void mediaListeners.add(fn),
    removeEventListener: (_type: string, fn: () => void) => void mediaListeners.delete(fn),
    addListener: (fn: () => void) => void mediaListeners.add(fn),
    removeListener: (fn: () => void) => void mediaListeners.delete(fn),
    dispatchEvent: () => false,
  };
  return list as unknown as MediaQueryList;
};

// The kit's toolbars and notices measure their room with a ResizeObserver,
// which jsdom lacks; nothing is laid out here to measure.
class SilentResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
if (typeof globalThis.ResizeObserver === 'undefined') {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = SilentResizeObserver;
}

export type ConsoleMethod = 'log' | 'info' | 'warn' | 'error' | 'debug';

const CONSOLE_METHODS: readonly ConsoleMethod[] = ['log', 'info', 'warn', 'error', 'debug'];

interface CapturedCall {
  method: ConsoleMethod;
  text: string;
}

interface ActiveExpectation {
  allowAny: boolean;
  patterns: Partial<Record<ConsoleMethod, RegExp[]>>;
  matched: CapturedCall[];
}

const originals: Partial<Record<ConsoleMethod, (...args: unknown[]) => void>> = {};
let unexpected: CapturedCall[] = [];
const expectationStack: ActiveExpectation[] = [];

function formatArgs(args: unknown[]): string {
  return args
    .map((a) => {
      if (typeof a === 'string') return a;
      if (a instanceof Error) return a.stack ?? a.message;
      try {
        return JSON.stringify(a);
      } catch {
        return String(a);
      }
    })
    .join(' ');
}

function isExpectedBy(exp: ActiveExpectation, method: ConsoleMethod, text: string): boolean {
  if (exp.allowAny) return true;
  const pats = exp.patterns[method];
  if (!pats) return false;
  return pats.some((p) => p.test(text));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(TEST_NOW);
  unexpected = [];
  expectationStack.length = 0;
  for (const method of CONSOLE_METHODS) {
    originals[method] = console[method];
    console[method] = (...args: unknown[]) => {
      const text = formatArgs(args);
      for (let i = expectationStack.length - 1; i >= 0; i--) {
        const exp = expectationStack[i]!;
        if (isExpectedBy(exp, method, text)) {
          exp.matched.push({ method, text });
          return;
        }
      }
      unexpected.push({ method, text });
    };
  }
});

afterEach(() => {
  expectationStack.length = 0;
  vi.clearAllTimers();
  vi.useRealTimers();
  localStorage.clear();
  Object.assign(viewport, WIDE);
  for (const name of ['layout', 'theme', 'contrast', 'motion']) delete document.documentElement.dataset[name];
  for (const method of CONSOLE_METHODS) {
    if (originals[method]) {
      console[method] = originals[method]!;
    }
  }
  if (unexpected.length > 0) {
    const details = unexpected.map((c) => `  console.${c.method}: ${c.text}`).join('\n');
    throw new Error(`Unexpected console output during test:\n${details}`);
  }
});

/**
 * Opt-in helper for tests that intentionally trigger console output.
 * Swallows matching calls and asserts every listed pattern was observed.
 */
export async function withExpectedConsole<T>(
  patterns: Partial<Record<ConsoleMethod, RegExp[]>>,
  fn: () => T | Promise<T>,
): Promise<{ result: T; calls: CapturedCall[] }> {
  const entry: ActiveExpectation = { allowAny: false, patterns, matched: [] };
  expectationStack.push(entry);
  try {
    const result = await fn();
    for (const method of CONSOLE_METHODS) {
      const expected = patterns[method];
      if (!expected) continue;
      for (const re of expected) {
        if (!entry.matched.some((c) => c.method === method && re.test(c.text))) {
          throw new Error(`Expected console.${method} matching ${String(re)}, but it was not logged`);
        }
      }
    }
    return { result, calls: entry.matched };
  } finally {
    const idx = expectationStack.indexOf(entry);
    if (idx >= 0) expectationStack.splice(idx, 1);
  }
}

/** Opt-in helper for tests that intentionally silence all console output within a callback. */
export async function silenceConsole<T>(fn: () => T | Promise<T>): Promise<T> {
  const entry: ActiveExpectation = { allowAny: true, patterns: {}, matched: [] };
  expectationStack.push(entry);
  try {
    return await fn();
  } finally {
    const idx = expectationStack.indexOf(entry);
    if (idx >= 0) expectationStack.splice(idx, 1);
  }
}
