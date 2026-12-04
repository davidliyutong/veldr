// @vitest-environment jsdom
//
// Client-side attention dismissal tombstone ledger (dismissedAttention.ts):
// fingerprinting across terminal / view / unopened items, automatic expiration
// on new turns or status transitions, bounded LRU eviction, sessionStorage
// persistence & corruption resilience, machine cleanup, and ToastList close
// escape hatches.

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {}, retry: () => {} } }));

import {
  attentionFingerprint,
  attentionKey,
  clearDismissedForMachine,
  dismissAllAttention,
  dismissAttentionItem,
  isAttentionDismissed,
  MAX_DISMISSED,
  reloadDismissed,
  resetDismissed,
  subscribeDismissed,
  type DismissableAttentionItem,
} from '../dismissedAttention';
import { APP_SLUG } from '../brand';
import { ToastList } from '../App';
import { useStore } from '../state/store';
import type { TerminalRecord } from '../term/protocol';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const STORAGE_KEY = `${APP_SLUG}.dismissedAttention`;

const termItem = (
  m: string,
  terminal: string,
  status: 'blocked' | 'done' | 'working' | 'idle',
  extra: Record<string, unknown> = {},
): DismissableAttentionItem => ({
  m,
  terminal,
  status,
  record: { address: terminal, state: 'live', agent: 'claude', agent_status: status, ...extra } as TerminalRecord,
});

beforeEach(() => {
  resetDismissed();
});

afterEach(() => {
  resetDismissed();
  useStore.setState({ toasts: [] });
  vi.restoreAllMocks();
});

describe('dismissedAttention tombstone ledger', () => {
  it('suppresses dismissed items and automatically expires tombstones when fingerprint changes', () => {
    const notified = vi.fn();
    const off = subscribeDismissed(notified);
    try {
      const done1 = termItem('m1', 't1', 'done', { turn: 3, title: 'build' });
      expect(attentionKey('m1', 't1')).toBe('m1\nt1');
      expect(isAttentionDismissed(done1)).toBe(false);

      dismissAttentionItem(done1);
      expect(notified).toHaveBeenCalledTimes(1);
      expect(isAttentionDismissed(done1)).toBe(true);

      // Re-dismissing the exact same fingerprint is a no-op (no redundant notifications).
      dismissAttentionItem(done1);
      expect(notified).toHaveBeenCalledTimes(1);

      // A new turn finishes -> fingerprint changes -> tombstone expires automatically!
      const done2 = termItem('m1', 't1', 'done', { turn: 4, title: 'build' });
      expect(attentionFingerprint(done2)).not.toBe(attentionFingerprint(done1));
      expect(isAttentionDismissed(done2)).toBe(false);
      // Old fingerprint is no longer suppressed either (tombstone was expired).
      expect(isAttentionDismissed(done1)).toBe(false);

      // A terminal without a turn counter expires its tombstone when transitioning done -> working -> done.
      const plainDone = termItem('m1', 't2', 'done', { title: 'prompt' });
      const plainWorking = termItem('m1', 't2', 'working', { title: 'prompt' });
      dismissAttentionItem(plainDone);
      expect(isAttentionDismissed(plainDone)).toBe(true);
      expect(isAttentionDismissed(plainWorking)).toBe(false);
      expect(isAttentionDismissed(plainDone)).toBe(false);

      // Terminal updatedAt / title / OSC status changes also expire the tombstone.
      const oscDone = termItem('m1', 't3', 'done', { updatedAt: 100, status: { state: 'done', message: 'step 1' } });
      dismissAttentionItem(oscDone);
      expect(isAttentionDismissed(oscDone)).toBe(true);
      expect(isAttentionDismissed(termItem('m1', 't3', 'done', { updatedAt: 200, status: { state: 'done', message: 'step 1' } }))).toBe(
        false,
      );
    } finally {
      off();
    }
  });

  it('tracks chat view fingerprints and unopened chat seqs cleanly', () => {
    const viewDone10: DismissableAttentionItem = {
      m: 'm1',
      terminal: 'view:v1',
      view: { id: 'v1', plugin: 'chat', kind: 'chat' },
      status: 'done',
      fingerprint: 'done:10',
    };
    dismissAttentionItem(viewDone10);
    expect(isAttentionDismissed(viewDone10)).toBe(true);
    // New chat turn increments seq -> surfaces cleanly!
    expect(isAttentionDismissed({ ...viewDone10, fingerprint: 'done:11' })).toBe(false);

    const unopened10: DismissableAttentionItem = {
      m: 'm1',
      terminal: 'chat:c1',
      unopened: { title: 'Fix tests', seq: 10 },
      status: 'done',
    };
    dismissAttentionItem(unopened10);
    expect(isAttentionDismissed(unopened10)).toBe(true);
    // Title-only rename at same seq still stays dismissed; new seq or new block resurfaces!
    expect(isAttentionDismissed({ ...unopened10, unopened: { title: 'Renamed', seq: 10 } })).toBe(true);
    expect(isAttentionDismissed({ ...unopened10, unopened: { title: 'Renamed', seq: 11 } })).toBe(false);
  });

  it('batches dismissAllAttention into one notification and clears per machine', () => {
    const notified = vi.fn();
    const off = subscribeDismissed(notified);
    try {
      const a = termItem('m1', 't1', 'blocked');
      const b = termItem('m1', 't2', 'done');
      const c = termItem('m2', 't1', 'done');
      dismissAllAttention([a, b, c]);
      expect(notified).toHaveBeenCalledTimes(1);
      expect(isAttentionDismissed(a)).toBe(true);
      expect(isAttentionDismissed(b)).toBe(true);
      expect(isAttentionDismissed(c)).toBe(true);

      clearDismissedForMachine('m1');
      expect(notified).toHaveBeenCalledTimes(2);
      expect(isAttentionDismissed(a)).toBe(false);
      expect(isAttentionDismissed(b)).toBe(false);
      expect(isAttentionDismissed(c)).toBe(true);

      // Clearing a machine with no entries is a no-op.
      clearDismissedForMachine('m1');
      expect(notified).toHaveBeenCalledTimes(2);
    } finally {
      off();
    }
  });

  it('persists in sessionStorage, survives corrupted storage, and enforces bounded LRU eviction', () => {
    const item = termItem('m1', 't1', 'blocked', { turn: 7 });
    dismissAttentionItem(item);
    expect(sessionStorage.getItem(STORAGE_KEY)).toBeTruthy();

    reloadDismissed();
    expect(isAttentionDismissed(item)).toBe(true);

    // Corrupted JSON falls back cleanly without throwing.
    sessionStorage.setItem(STORAGE_KEY, '{not-valid-json');
    expect(() => reloadDismissed()).not.toThrow();
    expect(isAttentionDismissed(item)).toBe(false);

    // Bounded LRU at MAX_DISMISSED (512): touching item 0 keeps it ahead of untouched item 1.
    const batch: DismissableAttentionItem[] = [];
    for (let i = 0; i < MAX_DISMISSED; i++) batch.push(termItem('m', `t${i}`, 'done', { turn: i }));
    dismissAllAttention(batch);
    // Touch t0 via read (zero storage I/O on hit).
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
    expect(isAttentionDismissed(batch[0])).toBe(true);
    expect(setItemSpy).not.toHaveBeenCalled();

    // Adding one more item evicts t1 (oldest untouched), keeping t0 and the newest item.
    const extra = termItem('m', 'tExtra', 'done', { turn: 999 });
    dismissAttentionItem(extra);
    expect(isAttentionDismissed(batch[0])).toBe(true);
    expect(isAttentionDismissed(batch[1])).toBe(false);
    expect(isAttentionDismissed(extra)).toBe(true);
  });
});

describe('ToastList explicit close button', () => {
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

  it('renders a working close button on every toast including sticky and bottom-left toasts', async () => {
    const run = vi.fn();
    useStore.getState().toast('Update ready', { label: 'Reload', run, sticky: true }, undefined, 'info');
    useStore.getState().toast('Archived', undefined, undefined, 'info', 'bottom-left');

    const render = () =>
      act(async () => {
        root.render(createElement(ToastList, { toasts: useStore.getState().toasts }));
      });

    await render();
    expect(host.querySelectorAll('.toasts .toast')).toHaveLength(2);
    const closes = [...host.querySelectorAll<HTMLButtonElement>('.toast-close')];
    expect(closes).toHaveLength(2);

    // Dismiss sticky toast directly via its × close button without invoking its action.
    await act(async () => closes[0].click());
    await render();
    expect(run).not.toHaveBeenCalled();
    expect(useStore.getState().toasts).toHaveLength(1);
    expect(useStore.getState().toasts[0].msg).toBe('Archived');

    // Dismiss bottom-left toast via its × close button.
    const leftClose = host.querySelector<HTMLButtonElement>('.toasts-left .toast-close')!;
    expect(leftClose).not.toBeNull();
    await act(async () => leftClose.click());
    await render();
    expect(useStore.getState().toasts).toHaveLength(0);
  });
});
