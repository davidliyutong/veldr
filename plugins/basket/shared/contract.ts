export const MAX_ITEMS = 100;
export const MAX_TEXT = 256 * 1024;
export const MAX_PART = 64 * 1024;
export const MAX_CONTEXT = 512 * 1024;

/** Keep the newest selection that fits, in the original order. */
export function bounded<T>(items: readonly T[], weight: (item: T) => number) {
  const out = items.slice(-MAX_ITEMS);
  let chars = out.reduce((n, item) => n + weight(item), 0);
  while (out.length && chars > MAX_TEXT) chars -= weight(out.shift()!);
  return out;
}

export interface BasketRow {
  key: string;
  at: number;
  chars: number;
}
export interface Mirror {
  revision: number;
  rows: BasketRow[];
}
export type Edit = { kind: 'add' | 'restore'; rows: BasketRow[] } | { kind: 'remove'; keys: string[] } | { kind: 'clear' };
export interface Delta {
  removed: number[];
  inserted: { index: number; at: number }[];
  added: number;
  already: number;
  dropped: number;
}
type Part = { text?: string; file?: { path: string; isDir?: boolean } };
export interface Assembled {
  context: { text: string; files: { path: string; isDir?: boolean }[] };
  included: number[];
  failed: { index: number; why: string }[];
  left: number;
}
export type ExtHostBasket = {
  edit: { input: { revision: number; edit: Edit }; output: Delta };
  assemble: { input: { job: number; count: number; cut: string; stale: string; gone: string }; output: Assembled };
};
export type MainThreadBasket = {
  read: { input: { job: number; index: number }; output: Part | { why: string } | null };
  invalid: { input: { job: number }; output: number[] };
};
