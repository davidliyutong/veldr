// Client-side tombstone ledger for dismissed agent attention notifications
// (Sidebar <Inbox /> and attentionList). Guarantees every stuck, blocked,
// offline, or view-only notification can always be dismissed immediately, while
// automatically expiring the tombstone as soon as the item's live fingerprint
// changes (a new turn finishes, a new block occurs, or it resumes working).
// The ledger is kept in localStorage: what was dismissed stays dismissed
// after a restart and in the app's other windows (a tombstone whose
// fingerprint no longer matches expires by itself, and the ledger is bounded).

import { useSyncExternalStore } from 'react';
import { APP_SLUG } from '../brand';
import type { AgentStatus } from '../lib/machine';
import type { PluginView } from '../workbench/layout';
import type { TerminalRecord } from '../term/protocol';

/** Maximum number of dismissed tombstones retained in memory and localStorage (LRU). */
export const MAX_DISMISSED = 512;

const STORAGE_KEY = `${APP_SLUG}.dismissedAttention`;

/** Minimal shape of an attention item needed to compute its key and fingerprint. */
export interface DismissableAttentionItem {
  m: string;
  terminal: string;
  status: AgentStatus;
  record?: TerminalRecord;
  view?: PluginView;
  unopened?: { title: string; directory?: string; seq?: number };
  /** Optional plugin-supplied fingerprint (e.g. chat status + seq). */
  fingerprint?: string;
}

/** Stable ledger key for an attention item (`"${m}\n${terminal}"`). */
export function attentionKey(m: string, terminal: string): string {
  return `${m}\n${terminal}`;
}

function stringOrNum(v: unknown): string {
  return typeof v === 'number' || typeof v === 'string' ? String(v) : '';
}

/** Computes a deterministic fingerprint for the item's current alert state.
 * Any change to status, chat seq, or terminal turn/updatedAt/title/OSC status
 * yields a different fingerprint and automatically expires a prior tombstone. */
export function attentionFingerprint(item: DismissableAttentionItem): string {
  if (item.fingerprint) return `v|${item.status}|${item.fingerprint}`;
  if (item.unopened) {
    if (typeof item.unopened.seq === 'number') return `u|${item.status}|${item.unopened.seq}`;
    return `u|${item.status}|${item.unopened.title}`;
  }
  if (item.record) {
    const r = item.record;
    const agent = typeof r.agent === 'string' ? r.agent : '';
    const turn = stringOrNum(r.turn);
    const osc = r.status && typeof r.status === 'object' ? (r.status as Record<string, unknown>) : undefined;
    const oscState = typeof osc?.state === 'string' ? osc.state : '';
    const oscMsg = typeof osc?.message === 'string' ? osc.message : '';
    const updated =
      stringOrNum(r.updated_ms) ||
      stringOrNum(r.updated_at) ||
      stringOrNum(r.updatedAt) ||
      stringOrNum(osc?.updated_ms) ||
      stringOrNum(osc?.updated_at) ||
      stringOrNum(osc?.updatedAt);
    const title = typeof r.title === 'string' ? r.title : '';
    return `t|${item.status}|${agent}|${turn}|${updated}|${oscState}|${oscMsg}|${title}`;
  }
  return `p|${item.status}|${item.view?.plugin ?? ''}|${item.view?.kind ?? ''}`;
}

/** Ordered map (oldest -> newest) backing the bounded LRU tombstone ledger. */
const entries = new Map<string, string>();
const listeners = new Set<() => void>();
let version = 0;

function notify() {
  version++;
  for (const fn of [...listeners]) fn();
}

function hydrate() {
  entries.clear();
  if (typeof localStorage === 'undefined') return;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return;
    const valid: Array<[string, string]> = [];
    for (const row of parsed) {
      if (Array.isArray(row) && row.length === 2 && typeof row[0] === 'string' && typeof row[1] === 'string') {
        valid.push([row[0], row[1]]);
      }
    }
    for (const [k, v] of valid.slice(-MAX_DISMISSED)) {
      entries.delete(k);
      entries.set(k, v);
    }
  } catch {
    // Storage unavailable or corrupted JSON: start with an empty ledger.
  }
}

function persist() {
  if (typeof localStorage === 'undefined') return;
  try {
    if (entries.size === 0) localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, JSON.stringify([...entries]));
  } catch {
    // Storage refused or quota exceeded: keep in-memory tombstones active.
  }
}

function putEntry(key: string, fp: string): boolean {
  const prev = entries.get(key);
  if (prev === fp) return false;
  entries.delete(key);
  entries.set(key, fp);
  while (entries.size > MAX_DISMISSED) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
  return true;
}

hydrate();

/** Records a client-side tombstone for `item` at its current fingerprint. */
export function dismissAttentionItem(item: DismissableAttentionItem): void {
  if (putEntry(attentionKey(item.m, item.terminal), attentionFingerprint(item))) {
    persist();
    notify();
  }
}

/** Records tombstones for all `items` in one batched storage write and update. */
export function dismissAllAttention(items: readonly DismissableAttentionItem[]): void {
  let changed = false;
  for (const item of items) {
    if (putEntry(attentionKey(item.m, item.terminal), attentionFingerprint(item))) changed = true;
  }
  if (changed) {
    persist();
    notify();
  }
}

/** Takes back the tombstones of `items` (the Undo of a Clear all): those
 * still at the fingerprint they were dismissed at show again. */
export function restoreAttention(items: readonly DismissableAttentionItem[]): void {
  let changed = false;
  for (const item of items) {
    const key = attentionKey(item.m, item.terminal);
    if (entries.get(key) === attentionFingerprint(item)) {
      entries.delete(key);
      changed = true;
    }
  }
  if (changed) {
    persist();
    notify();
  }
}

/** Whether `item` is currently suppressed by a matching tombstone. If a tombstone
 * exists for `item`'s key with a different fingerprint (a new turn/block or
 * transition to working/idle), it expires automatically so new alerts surface. */
export function isAttentionDismissed(item: DismissableAttentionItem): boolean {
  const key = attentionKey(item.m, item.terminal);
  const stored = entries.get(key);
  if (stored === undefined) return false;
  const live = attentionFingerprint(item);
  if (stored === live) {
    // Touch recency in memory for true LRU eviction without extra storage I/O.
    entries.delete(key);
    entries.set(key, stored);
    return true;
  }
  entries.delete(key);
  persist();
  return false;
}

/** Removes all tombstones belonging to machine `m` (e.g. when removed/forgotten). */
export function clearDismissedForMachine(m: string): void {
  const prefix = `${m}\n`;
  let changed = false;
  for (const k of [...entries.keys()]) {
    if (k.startsWith(prefix)) {
      entries.delete(k);
      changed = true;
    }
  }
  if (changed) {
    persist();
    notify();
  }
}

/** Subscribes to ledger mutations (dismiss, dismissAll, clear, reset). */
export function subscribeDismissed(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** Monotonic version counter incremented on each ledger mutation. */
export function dismissedVersion(): number {
  return version;
}

/** React hook that re-renders when dismissed attention tombstones change. */
export function useDismissedVersion(): number {
  return useSyncExternalStore(subscribeDismissed, dismissedVersion);
}

/** Clears all tombstones in memory and localStorage (tests / reset). */
export function resetDismissed(): void {
  entries.clear();
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {
      /* storage unavailable */
    }
  }
  notify();
}

/** Reloads tombstones from localStorage (tests verifying persistence). */
export function reloadDismissed(): void {
  hydrate();
  notify();
}
