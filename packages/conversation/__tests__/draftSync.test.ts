// @vitest-environment jsdom
//
// Cross-window draft sync, conflict resolution, persistence failure recovery,
// stale-hydration reconciliation, and delivery-receipt consistency tests for
// packages/conversation/src/drafts.ts.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_SLUG } from '@workspace/client-core/brand';
import { forgetClientScope, setClientScope } from '@workspace/client-core/clientScope';
import {
  acknowledgeDraft,
  addToDraft,
  captureImageRead,
  clearDrafts,
  deliveryOf,
  draftOf,
  draftSyncStateOf,
  emptyDraft,
  flushKeptDrafts,
  isEmptyDraft,
  keepDraft,
  MAX_KEPT_CHARS,
  MAX_KEPT_DRAFT_CHARS,
  MAX_KEPT_DRAFTS,
  resolveDraftConflict,
  retryDraftSave,
  subscribeDraft,
  subscribeDraftSync,
} from '@workspace/conversation/drafts';

const legacyKeptKey = `${APP_SLUG}.composerDrafts`;
const draftKeyPrefix = `${APP_SLUG}.composerDraft.`;
const draftKey = (id: string) => `${draftKeyPrefix}${id}`;
const setStoredDraft = (id: string, row: Record<string, unknown>) => localStorage.setItem(draftKey(id), JSON.stringify(row));
const getStoredDraft = (id: string) => {
  const raw = localStorage.getItem(draftKey(id));
  return raw === null ? null : (JSON.parse(raw) as Record<string, unknown>);
};
const keptRows = () => {
  const rows: [string, Record<string, unknown>][] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key?.startsWith(draftKeyPrefix)) continue;
    const raw = localStorage.getItem(key);
    if (raw === null) continue;
    rows.push([key.slice(draftKeyPrefix.length), JSON.parse(raw) as Record<string, unknown>]);
  }
  return rows;
};

function stubBroadcastChannel() {
  const channels = new Set<{ name: string; onmessage: ((ev: MessageEvent) => void) | null }>();
  const posted: unknown[] = [];
  const postedByChannel: Array<{ name: string; data: unknown }> = [];
  class FakeBroadcastChannel {
    onmessage: ((ev: MessageEvent) => void) | null = null;
    constructor(readonly name: string) {
      channels.add(this);
    }
    postMessage(data: unknown) {
      posted.push(data);
      postedByChannel.push({ name: this.name, data });
      for (const ch of channels) {
        if (ch !== this && ch.name === this.name) ch.onmessage?.({ data } as MessageEvent);
      }
    }
    close() {
      channels.delete(this);
    }
  }
  vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);
  return { posted, postedByChannel, FakeBroadcastChannel };
}

beforeEach(() => clearDrafts());
afterEach(() => {
  setClientScope('');
  clearDrafts();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('cross-window draft conflict & persistence state machine', () => {
  it('detects storage CAS conflicts without overwriting peer drafts or dropping dirty edits', () => {
    const src = { id: 'chat-cas' };
    const syncChanges = vi.fn();
    const off = subscribeDraftSync(src.id, syncChanges);
    try {
      // Window A edits locally before flushing.
      keepDraft(src, { ...emptyDraft(), text: 'window A draft' }, false);
      expect(draftSyncStateOf(src)).toEqual({ kind: 'saving' });

      // Window B writes a different revision to localStorage first.
      setStoredDraft('chat-cas', { text: 'window B draft', files: [], mentions: [], at: Date.now(), revision: 'rev-b' });

      // Flushing Window A must NOT clobber Window B in storage and MUST enter conflict state.
      flushKeptDrafts();
      expect(keptRows()).toMatchObject([['chat-cas', { text: 'window B draft', revision: 'rev-b' }]]);
      expect(draftSyncStateOf(src)).toMatchObject({
        kind: 'conflict',
        remote: { revision: 'rev-b', source: 'storage', draft: { text: 'window B draft' } },
      });
      expect(syncChanges).toHaveBeenCalled();

      // Continued typing in Window A stays in conflict and still never silently overwrites storage.
      keepDraft(src, { ...emptyDraft(), text: 'window A draft v2' }, false);
      flushKeptDrafts();
      expect(keptRows()).toMatchObject([['chat-cas', { text: 'window B draft', revision: 'rev-b' }]]);
      expect(draftSyncStateOf(src).kind).toBe('conflict');

      // If a third unseen revision lands in storage before "Keep mine", refuse to clobber it.
      setStoredDraft('chat-cas', { text: 'window C draft', files: [], mentions: [], at: Date.now(), revision: 'rev-c' });
      const staleResolve = resolveDraftConflict(src, 'mine');
      expect(staleResolve.sync).toMatchObject({
        kind: 'conflict',
        remote: { revision: 'rev-c', draft: { text: 'window C draft' } },
      });
      expect(keptRows()).toMatchObject([['chat-cas', { text: 'window C draft', revision: 'rev-c' }]]);

      // Confirming "Keep mine" against rev-c commits Window A's latest edits cleanly.
      const resolved = resolveDraftConflict(src, 'mine');
      expect(resolved.sync).toEqual({ kind: 'saved' });
      expect(draftSyncStateOf(src)).toEqual({ kind: 'saved' });
      expect(keptRows()).toMatchObject([['chat-cas', { text: 'window A draft v2' }]]);
    } finally {
      off();
    }
  });

  it('keeps both windows intact on concurrent BroadcastChannel edits and resolves without overwriting peer', async () => {
    vi.useFakeTimers();
    stubBroadcastChannel();
    const src = { id: 'chat-bc-conflict' };
    const image = { id: 'img-b', name: 'b.png', mimeType: 'image/png', size: 4, data: 'AAAA' };

    // Shared baseline in storage.
    keepDraft(src, { ...emptyDraft(), text: 'shared base' });
    flushKeptDrafts();
    await vi.advanceTimersByTimeAsync(300);

    // Load Window B as an independent module instance sharing BroadcastChannel + localStorage.
    vi.resetModules();
    const peer = await import('@workspace/conversation/drafts');
    const peerHeard = vi.fn();
    const offPeer = peer.subscribeDraft(src.id, peerHeard);
    const localHeard = vi.fn();
    const offLocal = subscribeDraft(src.id, localHeard);
    try {
      expect(peer.draftOf(src).text).toBe('shared base');

      // Both windows edit concurrently before either broadcast fires.
      keepDraft(src, { ...emptyDraft(), text: 'edit from A' });
      peer.keepDraft(src, { ...peer.draftOf(src), text: 'edit from B', attachments: [image] });

      // Broadcasts fire and cross in flight.
      await vi.advanceTimersByTimeAsync(300);

      // Neither window silently overwrites the other; both enter explicit conflict.
      expect(draftOf(src).text).toBe('edit from A');
      expect(peer.draftOf(src).text).toBe('edit from B');
      expect(draftSyncStateOf(src)).toMatchObject({
        kind: 'conflict',
        remote: { source: 'window', draft: { text: 'edit from B' } },
      });
      expect(peer.draftSyncStateOf(src)).toMatchObject({
        kind: 'conflict',
        remote: { source: 'window', draft: { text: 'edit from A' } },
      });

      // Flush Window B first so storage holds B, then resolve Window A as "mine".
      peer.flushKeptDrafts();
      const mineRes = resolveDraftConflict(src, 'mine');
      expect(mineRes.sync).toEqual({ kind: 'saved' });
      expect(keptRows()).toMatchObject([['chat-bc-conflict', { text: 'edit from A' }]]);

      // Window B MUST still keep its active draft (not overwritten by Window A's "Keep mine").
      expect(peer.draftOf(src)).toMatchObject({ text: 'edit from B', attachments: [image] });
      expect(peer.draftSyncStateOf(src)).toMatchObject({
        kind: 'conflict',
        remote: { draft: { text: 'edit from A' } },
      });

      // When Window B explicitly chooses "theirs", it adopts A's text while preserving B's local image.
      const theirsRes = peer.resolveDraftConflict(src, 'theirs');
      expect(theirsRes.sync).toEqual({ kind: 'saved' });
      expect(peer.draftOf(src)).toMatchObject({ text: 'edit from A', attachments: [image] });
      expect(peerHeard).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'edit',
          draft: expect.objectContaining({ text: 'edit from A', attachments: [image] }),
        }),
      );
    } finally {
      offLocal();
      offPeer();
      peer.clearDrafts();
    }
  });

  it('reconciles cross-window storage events without overwriting active drafts, while syncing empty windows', () => {
    const src = { id: 'chat-storage-ev' };
    const heard = vi.fn();
    const off = subscribeDraft(src.id, heard);
    try {
      // Empty window adopts a peer's stored draft via storage event.
      setStoredDraft('chat-storage-ev', { text: 'from peer', files: [], mentions: [], at: Date.now(), revision: 'rev-1' });
      window.dispatchEvent(new StorageEvent('storage', { key: draftKey('chat-storage-ev') }));
      expect(draftOf(src).text).toBe('from peer');
      expect(draftSyncStateOf(src)).toEqual({ kind: 'saved' });
      expect(heard).toHaveBeenCalledWith(expect.objectContaining({ kind: 'edit', draft: expect.objectContaining({ text: 'from peer' }) }));

      // Active non-empty draft is NOT overwritten by a later storage event; it enters conflict instead.
      heard.mockClear();
      setStoredDraft('chat-storage-ev', { text: 'peer overwrite', files: [], mentions: [], at: Date.now(), revision: 'rev-2' });
      window.dispatchEvent(new StorageEvent('storage', { key: draftKey('chat-storage-ev') }));
      expect(draftOf(src).text).toBe('from peer');
      expect(heard).not.toHaveBeenCalled();
      expect(draftSyncStateOf(src)).toMatchObject({
        kind: 'conflict',
        remote: { source: 'storage', revision: 'rev-2', draft: { text: 'peer overwrite' } },
      });
    } finally {
      off();
    }
  });

  it('surfaces quotaExceeded, corruptedStorage, storageUnavailable, and tooLarge unsaved states and recovers on retry', () => {
    const src = { id: 'chat-persist-fail' };

    // 1. QuotaExceededError -> unsaved(quotaExceeded) -> recovers on retryDraftSave.
    keepDraft(src, { ...emptyDraft(), text: 'important text' }, false);
    const quotaSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError');
    });
    flushKeptDrafts();
    quotaSpy.mockRestore();
    expect(draftSyncStateOf(src)).toEqual({ kind: 'unsaved', reason: 'quotaExceeded' });
    // Typing another edit while failing does not hide the unsaved state.
    keepDraft(src, { ...emptyDraft(), text: 'important text!' }, false);
    expect(draftSyncStateOf(src)).toEqual({ kind: 'unsaved', reason: 'quotaExceeded' });
    expect(retryDraftSave(src)).toEqual({ kind: 'saved' });
    expect(keptRows()).toMatchObject([['chat-persist-fail', { text: 'important text!' }]]);

    // 2. Corrupted storage -> unsaved(corruptedStorage) without overwriting storage -> recovers once readable.
    localStorage.setItem(draftKey(src.id), '{broken');
    keepDraft(src, { ...emptyDraft(), text: 'after corruption' }, false);
    flushKeptDrafts();
    expect(draftSyncStateOf(src)).toEqual({ kind: 'unsaved', reason: 'corruptedStorage' });
    expect(localStorage.getItem(draftKey(src.id))).toBe('{broken');
    localStorage.removeItem(draftKey(src.id));
    expect(retryDraftSave(src)).toEqual({ kind: 'saved' });
    expect(keptRows()).toMatchObject([['chat-persist-fail', { text: 'after corruption' }]]);

    // 3. Storage unavailable (SecurityError on getItem) -> unsaved(storageUnavailable) -> recovers on retry.
    const unavailSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementationOnce(() => {
      throw new DOMException('Access denied', 'SecurityError');
    });
    keepDraft(src, { ...emptyDraft(), text: 'private mode edit' }, false);
    flushKeptDrafts();
    unavailSpy.mockRestore();
    expect(draftSyncStateOf(src)).toEqual({ kind: 'unsaved', reason: 'storageUnavailable' });
    expect(retryDraftSave(src)).toEqual({ kind: 'saved' });
    expect(keptRows()).toMatchObject([['chat-persist-fail', { text: 'private mode edit' }]]);

    // 4. Oversized draft -> unsaved(tooLarge), preserving last saveable row -> recovers when shortened.
    keepDraft(src, { ...emptyDraft(), text: 'x'.repeat(MAX_KEPT_DRAFT_CHARS + 10) }, false);
    flushKeptDrafts();
    expect(draftSyncStateOf(src)).toEqual({ kind: 'unsaved', reason: 'tooLarge' });
    expect(keptRows()).toMatchObject([['chat-persist-fail', { text: 'private mode edit' }]]);
    keepDraft(src, { ...emptyDraft(), text: 'short again' }, false);
    flushKeptDrafts();
    expect(draftSyncStateOf(src)).toEqual({ kind: 'saved' });
    expect(keptRows()).toMatchObject([['chat-persist-fail', { text: 'short again' }]]);
  });

  it('loads drafts persisted by another window even after initial hydration already ran', () => {
    // Trigger initial hydration when storage is empty.
    expect(draftOf({ id: 'chat-initial' }).text).toBe('');

    // Another window writes a draft for a chat not yet opened in this window and closes.
    setStoredDraft('chat-from-peer', {
      text: 'saved in other window',
      files: [{ path: '/a.ts', label: 'a.ts' }],
      mentions: [],
      at: Date.now(),
      revision: 'rev-p',
    });

    // Opening that chat or handing work to it reads the persisted draft instead of starting empty.
    expect(draftOf({ id: 'chat-from-peer' })).toMatchObject({
      text: 'saved in other window',
      attachedFiles: [{ path: '/a.ts', label: 'a.ts' }],
    });

    setStoredDraft('chat-hand-peer', { text: 'peer base', files: [], mentions: [], at: Date.now(), revision: 'rev-h' });
    addToDraft('chat-hand-peer', { text: 'handed note' });
    flushKeptDrafts();
    expect(draftOf({ id: 'chat-hand-peer' }).text).toBe('peer base\n\nhanded note');
    expect(draftSyncStateOf({ id: 'chat-hand-peer' })).toEqual({ kind: 'saved' });
    expect(getStoredDraft('chat-hand-peer')).toMatchObject({ text: 'peer base\n\nhanded note' });
  });

  it('prunes unreferenced inline mentions and isolates delivery receipts after unsure or scope removal', () => {
    const src = { id: 'hubA\u001fchat-mentions' };
    const mention = { path: '/w/src/app.ts', label: 'src/app.ts' };
    keepDraft(src, { text: 'check @src/app.ts', attachments: [], attachedFiles: [], mentions: [mention, mention] }, false);
    expect(draftOf(src).mentions).toEqual([mention]);

    // Deleting the @mention text leaves the draft truly empty (no ghost mention in memory or storage).
    keepDraft(src, { ...draftOf(src), text: '' }, false);
    expect(isEmptyDraft(draftOf(src))).toBe(true);
    expect(keptRows()).toEqual([]);

    // Extending an unsure draft via addToDraft starts a new delivery (not bound to the earlier unsure receipt).
    keepDraft(src, { ...emptyDraft(), text: 'first' }, false);
    const sent = draftOf(src);
    const attempt = deliveryOf(sent).begin('m')!;
    deliveryOf(sent).reject(attempt, true);
    addToDraft(src.id, { text: 'second' });
    const combined = draftOf(src);
    expect(combined.text).toBe('first\n\nsecond');
    expect(deliveryOf(combined).follows(deliveryOf(sent))).toBe(false);
    expect(acknowledgeDraft({ id: src.id } as never, combined, sent)).toBeUndefined();

    // Acknowledging a draft whose scope was already forgotten does not re-dirty storage.
    keepDraft(src, { ...emptyDraft(), text: 'before forget' }, false);
    flushKeptDrafts();
    const sentBeforeForget = draftOf(src);
    forgetClientScope('hubA');
    expect(keptRows()).toEqual([]);
    expect(acknowledgeDraft({ id: src.id } as never, sentBeforeForget, sentBeforeForget)).toEqual(emptyDraft());
    expect(keptRows()).toEqual([]);
  });

  it('stores each draft under its own key so flushing chat X with a stale localStorage cache never clobbers chat Y', () => {
    vi.useFakeTimers();
    const chatX = { id: 'chat-x' };

    // Hydrate before peer writes chat Y, then edit chat X locally.
    keepDraft(chatX, { ...emptyDraft(), text: 'draft X' }, false);

    // Peer window persists chat Y directly into storage.
    setStoredDraft('chat-y', { text: 'draft Y', files: [], mentions: [], at: Date.now(), revision: 'rev-y' });

    // Simulate Chromium's per-process localStorage cache not yet having received chat Y's write.
    const realGetItem = Storage.prototype.getItem;
    const staleSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key: string) {
      if (key === draftKey('chat-y') || key === legacyKeptKey) return null;
      return realGetItem.call(this, key);
    });
    try {
      vi.advanceTimersByTime(500);
    } finally {
      staleSpy.mockRestore();
    }

    // Chat Y MUST still exist untouched, and chat X MUST be saved cleanly.
    expect(draftSyncStateOf(chatX)).toEqual({ kind: 'saved' });
    expect(getStoredDraft('chat-x')).toMatchObject({ text: 'draft X' });
    expect(getStoredDraft('chat-y')).toMatchObject({ text: 'draft Y', revision: 'rev-y' });
  });

  it('migrates legacy composerDrafts once without clobbering per-id keys, skips keptDirty on eviction, and handles full storage clear', () => {
    const now = Date.now();
    // Pre-existing per-id key must NOT be overwritten by legacy migration.
    setStoredDraft('chat-existing', { text: 'newer per-id', files: [], mentions: [], at: now, revision: 'rev-new' });
    localStorage.setItem(
      legacyKeptKey,
      JSON.stringify([
        ['chat-legacy', { text: 'migrated draft', files: [], mentions: [], at: now - 1000, revision: 'rev-leg' }],
        ['chat-existing', { text: 'stale legacy', files: [], mentions: [], at: now - 2000, revision: 'rev-old' }],
      ]),
    );

    expect(draftOf({ id: 'chat-legacy' }).text).toBe('migrated draft');
    expect(draftOf({ id: 'chat-existing' }).text).toBe('newer per-id');
    expect(getStoredDraft('chat-legacy')).toMatchObject({ text: 'migrated draft', revision: 'rev-leg' });
    expect(getStoredDraft('chat-existing')).toMatchObject({ text: 'newer per-id', revision: 'rev-new' });
    expect(localStorage.getItem(legacyKeptKey)).toBeNull();

    // Eviction by oldest updatedAt must skip ids currently in this window's keptDirty set.
    clearDrafts();
    const baseAt = Date.now() - 10_000;
    const dirtyOld = { id: 'chat-dirty-old' };
    keepDraft(dirtyOld, { ...emptyDraft(), text: 'saved base' }, false);
    flushKeptDrafts();
    // Make dirtyOld the oldest entry in storage, then leave it dirty via an oversized edit.
    const savedDirty = getStoredDraft(dirtyOld.id)!;
    setStoredDraft(dirtyOld.id, { ...savedDirty, at: baseAt });
    keepDraft(dirtyOld, { ...emptyDraft(), text: 'x'.repeat(MAX_KEPT_DRAFT_CHARS + 5) }, false);
    flushKeptDrafts();
    expect(draftSyncStateOf(dirtyOld)).toEqual({ kind: 'unsaved', reason: 'tooLarge' });

    for (let i = 0; i < MAX_KEPT_DRAFTS; i++) {
      setStoredDraft(`chat-fill-${i}`, { text: `fill ${i}`, files: [], mentions: [], at: baseAt + 100 + i, revision: `rf-${i}` });
    }
    keepDraft({ id: 'chat-newest' }, { ...emptyDraft(), text: 'newest' }, false);
    flushKeptDrafts();

    // Oldest non-dirty entries were evicted, while dirtyOld was preserved because it is in keptDirty.
    expect(getStoredDraft(dirtyOld.id)).not.toBeNull();
    expect(getStoredDraft('chat-fill-0')).toBeNull();
    expect(getStoredDraft('chat-newest')).toMatchObject({ text: 'newest' });

    // StorageEvent with key === null is treated as a full clear (does not throw; clears conflict on empty draft).
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
    expect(draftOf({ id: 'chat-newest' }).text).toBe('newest');
  });

  it('never marks unpersisted BroadcastChannel drafts as saved until storage holds them or local flush succeeds', () => {
    vi.useFakeTimers();
    const { FakeBroadcastChannel } = stubBroadcastChannel();
    const peer = new FakeBroadcastChannel(`${APP_SLUG}:composer-drafts`);
    const src = { id: 'chat-bc-unpersisted' };
    const off = subscribeDraft(src.id, vi.fn());
    try {
      // 1. New draft (!existing) received via broadcast while sender never wrote storage.
      peer.postMessage({
        type: 'draft',
        id: src.id,
        draft: { text: 'from sender', attachments: [], attachedFiles: [], mentions: [] },
        revision: 'rev-s1',
        base: null,
        omitAttachments: true,
      });
      expect(draftOf(src).text).toBe('from sender');
      expect(draftSyncStateOf(src)).toEqual({ kind: 'saving' });
      expect(getStoredDraft(src.id)).toBeNull();

      // After flush timer fires, this window writes it to storage and transitions to saved.
      vi.advanceTimersByTime(500);
      expect(getStoredDraft(src.id)).toMatchObject({ text: 'from sender', revision: 'rev-s1' });
      expect(draftSyncStateOf(src)).toEqual({ kind: 'saved' });

      // 2. Same path when localStorage.setItem throws QuotaExceededError -> MUST be unsaved.
      const srcQuota = { id: 'chat-bc-quota' };
      const offQuota = subscribeDraft(srcQuota.id, vi.fn());
      try {
        const quotaSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
          throw new DOMException('Quota exceeded', 'QuotaExceededError');
        });
        try {
          peer.postMessage({
            type: 'draft',
            id: srcQuota.id,
            draft: { text: 'unsaved peer draft', attachments: [], attachedFiles: [], mentions: [] },
            revision: 'rev-q1',
            base: null,
            omitAttachments: true,
          });
          expect(draftSyncStateOf(srcQuota)).toEqual({ kind: 'saving' });
          vi.advanceTimersByTime(500);
          expect(draftSyncStateOf(srcQuota)).toEqual({ kind: 'unsaved', reason: 'quotaExceeded' });
          expect(getStoredDraft(srcQuota.id)).toBeNull();
        } finally {
          quotaSpy.mockRestore();
        }
      } finally {
        offQuota();
      }

      // 3. Fast-forward adoption without storage persistence also fails visibly on quota error.
      const quotaFf = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      });
      try {
        peer.postMessage({
          type: 'draft',
          id: src.id,
          draft: { text: 'from sender v2', attachments: [], attachedFiles: [], mentions: [] },
          revision: 'rev-s2',
          base: 'rev-s1',
          omitAttachments: true,
        });
        expect(draftOf(src).text).toBe('from sender v2');
        expect(draftSyncStateOf(src)).toEqual({ kind: 'saving' });
        vi.advanceTimersByTime(500);
        expect(draftSyncStateOf(src)).toEqual({ kind: 'unsaved', reason: 'quotaExceeded' });
      } finally {
        quotaFf.mockRestore();
      }
      expect(retryDraftSave(src)).toEqual({ kind: 'saved' });
      expect(getStoredDraft(src.id)).toMatchObject({ text: 'from sender v2', revision: 'rev-s2' });

      // 4. Identical-content broadcast NEVER drops keptDirty when storage has not persisted it.
      const srcSame = { id: 'chat-bc-same' };
      keepDraft(srcSame, { ...emptyDraft(), text: 'same words' }, false);
      const quotaSame = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      });
      try {
        peer.postMessage({
          type: 'draft',
          id: srcSame.id,
          draft: { text: 'same words', attachments: [], attachedFiles: [], mentions: [] },
          revision: 'rev-same',
          base: null,
          omitAttachments: true,
        });
        expect(draftSyncStateOf(srcSame)).toEqual({ kind: 'saving' });
        vi.advanceTimersByTime(500);
        expect(draftSyncStateOf(srcSame)).toEqual({ kind: 'unsaved', reason: 'quotaExceeded' });
        expect(getStoredDraft(srcSame.id)).toBeNull();
      } finally {
        quotaSame.mockRestore();
      }
      expect(retryDraftSave(srcSame)).toEqual({ kind: 'saved' });
      expect(getStoredDraft(srcSame.id)).toMatchObject({ text: 'same words', revision: 'rev-same' });
    } finally {
      off();
      peer.close();
    }
  });

  it('persists adopted draft on resolveDraftConflict("theirs") and reports unsaved when storage write fails', () => {
    vi.useFakeTimers();
    const { FakeBroadcastChannel } = stubBroadcastChannel();
    const peer = new FakeBroadcastChannel(`${APP_SLUG}:composer-drafts`);
    const srcOk = { id: 'chat-theirs-ok' };
    const srcFail = { id: 'chat-theirs-fail' };
    const offOk = subscribeDraft(srcOk.id, vi.fn());
    const offFail = subscribeDraft(srcFail.id, vi.fn());
    try {
      // 1. Save "mine", receive conflicting "other" (never persisted by sender), choose "theirs" -> storage gets "other".
      keepDraft(srcOk, { ...emptyDraft(), text: 'mine' }, false);
      flushKeptDrafts();
      expect(getStoredDraft(srcOk.id)).toMatchObject({ text: 'mine' });

      peer.postMessage({
        type: 'draft',
        id: srcOk.id,
        draft: { text: 'other', attachments: [], attachedFiles: [], mentions: [] },
        revision: 'rev-other-1',
        base: 'stale-base',
        omitAttachments: true,
      });
      expect(draftSyncStateOf(srcOk).kind).toBe('conflict');

      const resolved = resolveDraftConflict(srcOk, 'theirs');
      expect(resolved.draft.text).toBe('other');
      expect(resolved.sync).toEqual({ kind: 'saved' });
      expect(draftSyncStateOf(srcOk)).toEqual({ kind: 'saved' });
      expect(getStoredDraft(srcOk.id)).toMatchObject({ text: 'other', revision: 'rev-other-1' });

      // 2. When setItem fails during resolveDraftConflict("theirs"), state MUST NOT be saved (must be unsaved).
      keepDraft(srcFail, { ...emptyDraft(), text: 'mine' }, false);
      flushKeptDrafts();
      peer.postMessage({
        type: 'draft',
        id: srcFail.id,
        draft: { text: 'other', attachments: [], attachedFiles: [], mentions: [] },
        revision: 'rev-other-2',
        base: 'stale-base',
        omitAttachments: true,
      });
      expect(draftSyncStateOf(srcFail).kind).toBe('conflict');

      const quotaSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      });
      const failed = resolveDraftConflict(srcFail, 'theirs');
      quotaSpy.mockRestore();

      expect(failed.draft.text).toBe('other');
      expect(failed.sync).toEqual({ kind: 'unsaved', reason: 'quotaExceeded' });
      expect(draftSyncStateOf(srcFail)).toEqual({ kind: 'unsaved', reason: 'quotaExceeded' });
      expect(getStoredDraft(srcFail.id)).toMatchObject({ text: 'mine' });

      // Once storage recovers, Retry Save persists "other" and transitions to saved.
      expect(retryDraftSave(srcFail)).toEqual({ kind: 'saved' });
      expect(getStoredDraft(srcFail.id)).toMatchObject({ text: 'other', revision: 'rev-other-2' });
    } finally {
      offOk();
      offFail();
      peer.close();
    }
  });

  it('preserves the stored baseline across chained unpersisted broadcasts and clears over a stored draft', () => {
    vi.useFakeTimers();
    const { FakeBroadcastChannel } = stubBroadcastChannel();
    const peer = new FakeBroadcastChannel(`${APP_SLUG}:composer-drafts`);
    const srcEdit = { id: 'chat-chain-edit' };
    const srcClear = { id: 'chat-chain-clear' };
    const offEdit = subscribeDraft(srcEdit.id, vi.fn());
    const offClear = subscribeDraft(srcClear.id, vi.fn());
    try {
      // 1. Storage holds rev0; peer sends chained unpersisted broadcasts rev1 (base rev0) -> rev2 (base rev1).
      keepDraft(srcEdit, { ...emptyDraft(), text: 'v0' }, false);
      flushKeptDrafts();
      const rev0Edit = getStoredDraft(srcEdit.id)!.revision as string;

      peer.postMessage({
        type: 'draft',
        id: srcEdit.id,
        draft: { text: 'v1', attachments: [], attachedFiles: [], mentions: [] },
        revision: 'rev-1',
        base: rev0Edit,
        omitAttachments: true,
      });
      peer.postMessage({
        type: 'draft',
        id: srcEdit.id,
        draft: { text: 'v2', attachments: [], attachedFiles: [], mentions: [] },
        revision: 'rev-2',
        base: 'rev-1',
        omitAttachments: true,
      });
      expect(draftOf(srcEdit).text).toBe('v2');
      expect(draftSyncStateOf(srcEdit)).toEqual({ kind: 'saving' });

      // Flushing must persist v2 cleanly without a spurious conflict against rev0.
      vi.advanceTimersByTime(500);
      expect(draftSyncStateOf(srcEdit)).toEqual({ kind: 'saved' });
      expect(getStoredDraft(srcEdit.id)).toMatchObject({ text: 'v2', revision: 'rev-2' });

      // 2. Storage holds rev0; peer sends unpersisted rev1 (base rev0) then unpersisted clear (base rev1).
      keepDraft(srcClear, { ...emptyDraft(), text: 'v0' }, false);
      flushKeptDrafts();
      const rev0Clear = getStoredDraft(srcClear.id)!.revision as string;

      peer.postMessage({
        type: 'draft',
        id: srcClear.id,
        draft: { text: 'v1', attachments: [], attachedFiles: [], mentions: [] },
        revision: 'rev-c1',
        base: rev0Clear,
        omitAttachments: true,
      });
      peer.postMessage({
        type: 'draft',
        id: srcClear.id,
        draft: null,
        revision: null,
        base: 'rev-c1',
        omitAttachments: true,
      });
      expect(draftOf(srcClear).text).toBe('');

      // Flushing must delete stale rev0 from storage instead of leaving it behind.
      vi.advanceTimersByTime(500);
      expect(draftSyncStateOf(srcClear)).toEqual({ kind: 'saved' });
      expect(getStoredDraft(srcClear.id)).toBeNull();
    } finally {
      offEdit();
      offClear();
      peer.close();
    }
  });

  it('refuses to overwrite an unseen third storage revision on resolveDraftConflict("theirs")', () => {
    vi.useFakeTimers();
    const { FakeBroadcastChannel } = stubBroadcastChannel();
    const peer = new FakeBroadcastChannel(`${APP_SLUG}:composer-drafts`);
    const src = { id: 'chat-theirs-third-rev' };
    const heard = vi.fn();
    const off = subscribeDraft(src.id, heard);
    try {
      keepDraft(src, { ...emptyDraft(), text: 'mine' }, false);
      flushKeptDrafts();
      expect(getStoredDraft(src.id)).toMatchObject({ text: 'mine' });

      peer.postMessage({
        type: 'draft',
        id: src.id,
        draft: { text: 'B', attachments: [], attachedFiles: [], mentions: [] },
        revision: 'rev-b',
        base: 'stale-base',
        omitAttachments: true,
      });
      expect(draftSyncStateOf(src)).toMatchObject({
        kind: 'conflict',
        remote: { source: 'window', revision: 'rev-b', draft: { text: 'B' } },
      });

      // Third window writes C directly to storage before its StorageEvent arrives here.
      setStoredDraft(src.id, { text: 'C', files: [], mentions: [], at: Date.now(), revision: 'rev-c' });
      heard.mockClear();

      const rejected = resolveDraftConflict(src, 'theirs');
      expect(rejected.draft.text).toBe('mine');
      expect(draftOf(src).text).toBe('mine');
      expect(heard).not.toHaveBeenCalled();
      expect(rejected.sync).toMatchObject({
        kind: 'conflict',
        remote: { source: 'storage', revision: 'rev-c', draft: { text: 'C' } },
      });
      expect(draftSyncStateOf(src)).toMatchObject({
        kind: 'conflict',
        remote: { source: 'storage', revision: 'rev-c', draft: { text: 'C' } },
      });
      expect(getStoredDraft(src.id)).toMatchObject({ text: 'C', revision: 'rev-c' });

      // Confirming "theirs" against C now adopts C cleanly.
      const adopted = resolveDraftConflict(src, 'theirs');
      expect(adopted.draft.text).toBe('C');
      expect(adopted.sync).toEqual({ kind: 'saved' });
      expect(draftOf(src).text).toBe('C');
      expect(getStoredDraft(src.id)).toMatchObject({ text: 'C', revision: 'rev-c' });
    } finally {
      off();
      peer.close();
    }
  });

  it('re-persists a saved draft when its own storage row is unexpectedly deleted by a stale peer', () => {
    vi.useFakeTimers();
    const src = { id: 'chat-stale-delete-repersist' };
    keepDraft(src, { ...emptyDraft(), text: 'draft S' }, false);
    flushKeptDrafts();
    const savedRow = getStoredDraft(src.id)!;
    const revS = savedRow.revision as string;
    expect(draftSyncStateOf(src)).toEqual({ kind: 'saved' });

    // Another window deletes the row based on a stale read and dispatches its StorageEvent.
    const oldValue = localStorage.getItem(draftKey(src.id));
    localStorage.removeItem(draftKey(src.id));
    window.dispatchEvent(new StorageEvent('storage', { key: draftKey(src.id), oldValue, newValue: null }));

    // Local draft stays intact, sync state immediately leaves 'saved', and timer re-persists S.
    expect(draftOf(src).text).toBe('draft S');
    expect(draftSyncStateOf(src)).toEqual({ kind: 'saving' });

    vi.advanceTimersByTime(500);
    expect(getStoredDraft(src.id)).toMatchObject({ text: 'draft S', revision: revS });
    expect(draftSyncStateOf(src)).toEqual({ kind: 'saved' });
  });

  it('does not resurrect a deleted draft when a matching clear broadcast arrives before re-persistence fires', () => {
    vi.useFakeTimers();
    const { FakeBroadcastChannel } = stubBroadcastChannel();
    const peer = new FakeBroadcastChannel(`${APP_SLUG}:composer-drafts`);
    const src = { id: 'chat-delete-then-clear' };
    const off = subscribeDraft(src.id, vi.fn());
    try {
      keepDraft(src, { ...emptyDraft(), text: 'draft S' }, false);
      flushKeptDrafts();
      const revS = getStoredDraft(src.id)!.revision as string;
      expect(draftSyncStateOf(src)).toEqual({ kind: 'saved' });

      const oldValue = localStorage.getItem(draftKey(src.id));
      localStorage.removeItem(draftKey(src.id));
      window.dispatchEvent(new StorageEvent('storage', { key: draftKey(src.id), oldValue, newValue: null }));
      expect(draftSyncStateOf(src)).toEqual({ kind: 'saving' });

      // Before the re-persist timer fires, the peer's matching clear broadcast arrives.
      peer.postMessage({
        type: 'draft',
        id: src.id,
        draft: null,
        revision: null,
        base: revS,
        omitAttachments: true,
      });

      vi.advanceTimersByTime(500);
      expect(getStoredDraft(src.id)).toBeNull();
      expect(isEmptyDraft(draftOf(src))).toBe(true);
      expect(draftSyncStateOf(src)).toEqual({ kind: 'saved' });
    } finally {
      off();
      peer.close();
    }
  });

  it('does not erase an unresolved conflict when a single-key storage deletion event arrives', () => {
    vi.useFakeTimers();
    const { FakeBroadcastChannel } = stubBroadcastChannel();
    const peer = new FakeBroadcastChannel(`${APP_SLUG}:composer-drafts`);
    const src = { id: 'chat-conflict-delete-preserved' };
    const off = subscribeDraft(src.id, vi.fn());
    try {
      keepDraft(src, { ...emptyDraft(), text: 'mine' }, false);
      flushKeptDrafts();

      // Enter unresolved window conflict with keptDirty empty.
      peer.postMessage({
        type: 'draft',
        id: src.id,
        draft: { text: 'theirs', attachments: [], attachedFiles: [], mentions: [] },
        revision: 'rev-theirs',
        base: 'stale-base',
        omitAttachments: true,
      });
      expect(draftSyncStateOf(src)).toMatchObject({
        kind: 'conflict',
        remote: { source: 'window', revision: 'rev-theirs', draft: { text: 'theirs' } },
      });

      // Single-key deletion event must not auto-flush local over storage and erase conflict.
      const oldValue = localStorage.getItem(draftKey(src.id));
      localStorage.removeItem(draftKey(src.id));
      window.dispatchEvent(new StorageEvent('storage', { key: draftKey(src.id), oldValue, newValue: null }));

      vi.advanceTimersByTime(500);
      expect(draftSyncStateOf(src)).toMatchObject({
        kind: 'conflict',
        remote: { source: 'window', revision: 'rev-theirs', draft: { text: 'theirs' } },
      });
      expect(getStoredDraft(src.id)).toBeNull();

      // Explicit conflict resolution still handles the missing storage row cleanly.
      const resolved = resolveDraftConflict(src, 'theirs');
      expect(resolved.draft.text).toBe('theirs');
      expect(resolved.sync).toEqual({ kind: 'saved' });
      expect(getStoredDraft(src.id)).toMatchObject({ text: 'theirs', revision: 'rev-theirs' });
    } finally {
      off();
      peer.close();
    }
  });

  it('consumes only the submitted draft version, preserving post-send attachment/mention edits and re-handed files', () => {
    const src = { id: 'chat-version-receipt' };
    const img1 = { id: 'img-1', name: 'a.png', mimeType: 'image/png', size: 4, data: 'AAAA' };
    const img2 = { id: 'img-2', name: 'b.png', mimeType: 'image/png', size: 4, data: 'BBBB' };
    const fileA = { path: '/w/a.ts', label: 'a.ts' };
    const fileB = { path: '/w/b.ts', label: 'b.ts' };
    const mentionA = { path: '/w/src/app.ts', label: 'src/app.ts' };

    // 1. Editing only attachments or mentions (keeping identical text) creates a new draft version
    //    that a late receipt for the earlier submitted snapshot MUST NOT clear.
    keepDraft(src, { text: 'review @src/app.ts', attachments: [img1], attachedFiles: [fileA], mentions: [mentionA] }, false);
    const v1 = draftOf(src);
    const attempt1 = deliveryOf(v1).begin('m')!;
    expect(attempt1.status).toBe('pending');

    const v2 = { text: 'review @src/app.ts', attachments: [img2], attachedFiles: [fileA, fileB], mentions: [mentionA] };
    keepDraft(src, v2, false);
    flushKeptDrafts();
    const current = draftOf(src);
    expect(acknowledgeDraft(src as never, current, v1)).toBeUndefined();
    expect(draftOf(src)).toMatchObject({
      text: 'review @src/app.ts',
      attachments: [img2],
      attachedFiles: [fileA, fileB],
      mentions: [mentionA],
    });
    expect(getStoredDraft(src.id)).toMatchObject({
      text: 'review @src/app.ts',
      files: [fileA, fileB],
      mentions: [mentionA],
    });

    // 2. Re-handing a file already in a pending send via addToDraft preserves that file after
    //    acknowledgeDraft consumes the pending version, and notifies mounted draft listeners.
    keepDraft(src, { text: 'first @src/app.ts', attachments: [img1], attachedFiles: [fileA], mentions: [mentionA] }, false);
    const sent = draftOf(src);
    deliveryOf(sent).begin('m');
    const heard = vi.fn();
    const off = subscribeDraft(src.id, heard);
    try {
      // File-only re-handoff of fileA (same path as sent) plus follow-up text and fileB.
      addToDraft(src.id, { files: [fileA] });
      addToDraft(src.id, { text: 'follow-up', files: [fileB] });
      heard.mockClear();

      const remaining = acknowledgeDraft(src as never, draftOf(src), sent);
      expect(remaining).toEqual({
        text: 'follow-up',
        attachments: [],
        attachedFiles: [fileA, fileB],
        mentions: [],
      });
      expect(draftOf(src)).toEqual(remaining);
      expect(heard).toHaveBeenCalledWith({
        kind: 'edit',
        preserveImages: false,
        draft: remaining,
      });
    } finally {
      off();
    }
  });

  it('retires pre-send async reads on acknowledgement without cancelling post-send reads started while in flight', () => {
    const src = { id: 'hubA\u001fchat-read-epochs' };
    keepDraft(src, { ...emptyDraft(), text: 'sending now' }, false);
    const sent = draftOf(src);

    const beforeSend = captureImageRead(src as never);
    expect(beforeSend()).toBe(true);

    deliveryOf(sent).begin('m');
    const afterSend = captureImageRead(src as never);
    expect(beforeSend()).toBe(true);
    expect(afterSend()).toBe(true);

    expect(acknowledgeDraft(src as never, sent, sent)).toEqual(emptyDraft());
    // Stale read started before send is retired; new read started after send survives.
    expect(beforeSend()).toBe(false);
    expect(afterSend()).toBe(true);

    // Forgetting the client scope still retires all remaining reads immediately.
    forgetClientScope('hubA');
    expect(afterSend()).toBe(false);
  });

  it('inherits the first attempt readSeq boundary across unsure retries', () => {
    const src = { id: 'hubA\u001fchat-read-epochs-retry' };
    keepDraft(src, { ...emptyDraft(), text: 'sending with retry' }, false);
    const sent = draftOf(src);
    const delivery = deliveryOf(sent);

    const beforeFirstSend = captureImageRead(src as never);
    const a1 = delivery.begin('m')!;
    const afterFirstSend = captureImageRead(src as never);

    delivery.reject(a1, true);
    const a2 = delivery.begin('m')!;
    expect(a2.clientId).toBe(a1.clientId);
    expect(delivery.accept(a2)).toBe(true);

    expect(acknowledgeDraft(src as never, sent, sent)).toEqual(emptyDraft());
    expect(beforeFirstSend()).toBe(false);
    expect(afterFirstSend()).toBe(true);
  });

  it('allows flushing local edits built on an adopted unpersisted broadcast chain without false conflicts', () => {
    vi.useFakeTimers();
    const { FakeBroadcastChannel } = stubBroadcastChannel();
    const peer = new FakeBroadcastChannel(`${APP_SLUG}:composer-drafts`);
    const src = { id: 'chat-rev-chain' };
    const off = subscribeDraft(src.id, vi.fn());
    try {
      // Storage starts at rev0.
      keepDraft(src, { ...emptyDraft(), text: 'v0' }, false);
      flushKeptDrafts();
      const rev0 = getStoredDraft(src.id)!.revision as string;

      // Peer sends unpersisted broadcasts rev1 (base rev0) -> rev2 (base rev1).
      peer.postMessage({
        type: 'draft',
        id: src.id,
        draft: { text: 'v1', attachments: [], attachedFiles: [], mentions: [] },
        revision: 'rev-1',
        base: rev0,
        omitAttachments: true,
      });
      peer.postMessage({
        type: 'draft',
        id: src.id,
        draft: { text: 'v2', attachments: [], attachedFiles: [], mentions: [] },
        revision: 'rev-2',
        base: 'rev-1',
        omitAttachments: true,
      });
      expect(draftOf(src).text).toBe('v2');

      // Local user edits on top of adopted rev2 BEFORE peer flushes rev1/rev2 to storage.
      keepDraft(src, { ...emptyDraft(), text: 'v2 + local' }, false);
      expect(draftSyncStateOf(src)).toEqual({ kind: 'saving' });

      // Peer now flushes rev1 (and then rev2) to storage and fires StorageEvent.
      setStoredDraft(src.id, { text: 'v1', files: [], mentions: [], at: Date.now(), revision: 'rev-1' });
      window.dispatchEvent(new StorageEvent('storage', { key: draftKey(src.id) }));
      expect(draftSyncStateOf(src)).toEqual({ kind: 'saving' });

      setStoredDraft(src.id, { text: 'v2', files: [], mentions: [], at: Date.now(), revision: 'rev-2' });
      window.dispatchEvent(new StorageEvent('storage', { key: draftKey(src.id) }));
      expect(draftSyncStateOf(src)).toEqual({ kind: 'saving' });

      // Flushing local edits MUST succeed cleanly over rev2 without a false conflict.
      flushKeptDrafts();
      expect(draftSyncStateOf(src)).toEqual({ kind: 'saved' });
      expect(getStoredDraft(src.id)).toMatchObject({ text: 'v2 + local' });

      // An unrelated third revision outside the chain MUST still trigger a real conflict.
      const revLocal = getStoredDraft(src.id)!.revision as string;
      peer.postMessage({
        type: 'draft',
        id: src.id,
        draft: { text: 'v3', attachments: [], attachedFiles: [], mentions: [] },
        revision: 'rev-3',
        base: revLocal,
        omitAttachments: true,
      });
      keepDraft(src, { ...emptyDraft(), text: 'v3 + local' }, false);
      setStoredDraft(src.id, { text: 'unrelated C', files: [], mentions: [], at: Date.now(), revision: 'rev-c' });
      flushKeptDrafts();
      expect(draftSyncStateOf(src)).toMatchObject({
        kind: 'conflict',
        remote: { source: 'storage', revision: 'rev-c', draft: { text: 'unrelated C' } },
      });
      expect(getStoredDraft(src.id)).toMatchObject({ text: 'unrelated C', revision: 'rev-c' });
    } finally {
      off();
      peer.close();
    }
  });

  it('forgets legacy composerDrafts entries when forgetClientScope runs before initial hydration', () => {
    const now = Date.now();
    // Module is unhydrated right after beforeEach(clearDrafts).
    localStorage.setItem(
      legacyKeptKey,
      JSON.stringify([
        ['hubA\u001fchat-1', { text: 'hub A secret', files: [], mentions: [], at: now, revision: 'rev-a' }],
        ['hubB\u001fchat-2', { text: 'hub B keep', files: [], mentions: [], at: now, revision: 'rev-b' }],
      ]),
    );

    forgetClientScope('hubA');

    expect(localStorage.getItem(legacyKeptKey)).toBeNull();
    expect(getStoredDraft('hubA\u001fchat-1')).toBeNull();
    expect(draftOf({ id: 'hubA\u001fchat-1' }).text).toBe('');
    expect(draftOf({ id: 'hubB\u001fchat-2' }).text).toBe('hub B keep');
    expect(getStoredDraft('hubB\u001fchat-2')).toMatchObject({ text: 'hub B keep', revision: 'rev-b' });
  });

  it('removes each migrated row from legacy composerDrafts so partial failure never re-imports sent drafts', async () => {
    const now = Date.now();
    localStorage.setItem(
      legacyKeptKey,
      JSON.stringify([
        ['chat-a', { text: 'draft A', files: [], mentions: [], at: now - 3000, revision: 'rev-a' }],
        ['chat-b', { text: 'draft B', files: [], mentions: [], at: now - 2000, revision: 'rev-b' }],
        ['chat-c', { text: 'draft C', files: [], mentions: [], at: now - 1000, revision: 'rev-c' }],
      ]),
    );

    // Fail migration on chat-b while allowing chat-a and legacy array shrink writes.
    const realSetItem = Storage.prototype.setItem;
    const quotaSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === draftKey('chat-b')) throw new DOMException('Quota exceeded', 'QuotaExceededError');
      return realSetItem.call(this, key, value);
    });
    try {
      expect(draftOf({ id: 'chat-a' }).text).toBe('draft A');
    } finally {
      quotaSpy.mockRestore();
    }

    // chat-a is already migrated and MUST already be removed from the legacy array.
    expect(getStoredDraft('chat-a')).toMatchObject({ text: 'draft A', revision: 'rev-a' });
    const remaining = JSON.parse(localStorage.getItem(legacyKeptKey) ?? '[]') as Array<[string, unknown]>;
    expect(remaining.map(([id]) => id)).toEqual(['chat-b', 'chat-c']);

    // User sends/clears chat-a, deleting its per-id key.
    keepDraft({ id: 'chat-a' }, emptyDraft(), false);
    expect(getStoredDraft('chat-a')).toBeNull();

    // Simulate a fresh page reload once storage recovers: chat-a MUST NOT be re-imported.
    vi.resetModules();
    const reloaded = await import('@workspace/conversation/drafts');
    try {
      expect(reloaded.draftOf({ id: 'chat-a' }).text).toBe('');
      expect(getStoredDraft('chat-a')).toBeNull();
      expect(reloaded.draftOf({ id: 'chat-b' }).text).toBe('draft B');
      expect(reloaded.draftOf({ id: 'chat-c' }).text).toBe('draft C');
      expect(localStorage.getItem(legacyKeptKey)).toBeNull();
    } finally {
      reloaded.clearDrafts();
    }
  });

  it('maintains an in-memory index so enforceKeptLimits skips full storage scans when within limits', () => {
    const baseAt = Date.now() - 20_000;
    for (let i = 0; i < 15; i++) {
      setStoredDraft(`chat-idx-${i}`, { text: `draft ${i}`, files: [], mentions: [], at: baseAt + i * 100, revision: `ri-${i}` });
    }
    // Hydrate once to build the in-memory index.
    expect(draftOf({ id: 'chat-idx-0' }).text).toBe('draft 0');

    const keySpy = vi.spyOn(Storage.prototype, 'key');
    const getItemSpy = vi.spyOn(Storage.prototype, 'getItem');
    try {
      // Editing an existing draft and creating a new draft while well under limits must NOT scan storage.
      keepDraft({ id: 'chat-idx-0' }, { ...emptyDraft(), text: 'draft 0 updated' }, false);
      flushKeptDrafts();
      keepDraft({ id: 'chat-idx-new' }, { ...emptyDraft(), text: 'brand new draft' }, false);
      flushKeptDrafts();

      expect(keySpy).not.toHaveBeenCalled();
      const readKeys = getItemSpy.mock.calls.map(([k]) => k);
      expect(readKeys).toEqual([draftKey('chat-idx-0'), draftKey('chat-idx-new')]);
    } finally {
      keySpy.mockRestore();
      getItemSpy.mockRestore();
    }

    // Exceeding MAX_KEPT_CHARS via local writes MUST still scan and evict oldest entries.
    const chunk = 'a'.repeat(95_000);
    const needed = Math.floor(MAX_KEPT_CHARS / chunk.length) + 1;
    for (let i = 0; i < needed; i++) {
      keepDraft({ id: `chat-big-${i}` }, { ...emptyDraft(), text: chunk }, false);
      flushKeptDrafts();
    }
    expect(getStoredDraft('chat-idx-1')).toBeNull();
    expect(getStoredDraft(`chat-big-${needed - 1}`)).not.toBeNull();
  });

  it('broadcasts forgetClientScope across windows so peer tabs do not write removed hub drafts back', async () => {
    vi.useFakeTimers();
    const { postedByChannel } = stubBroadcastChannel();
    const hubASrc = { id: 'hubA\u001fchat-1' };
    const hubBSrc = { id: 'hubB\u001fchat-2' };

    vi.resetModules();
    const scopeA = await import('@workspace/client-core/clientScope');
    const winA = await import('@workspace/conversation/drafts');
    winA.keepDraft(hubASrc, { ...emptyDraft(), text: 'hub A draft' }, false);
    winA.keepDraft(hubBSrc, { ...emptyDraft(), text: 'hub B draft' }, false);
    winA.flushKeptDrafts();

    vi.resetModules();
    const peerScope = await import('@workspace/client-core/clientScope');
    const peer = await import('@workspace/conversation/drafts');
    peerScope.setClientScope('hubA');
    const peerForgot = vi.fn();
    const offPeerScope = peerScope.onForgetClientScope(peerForgot);
    const peerHeard = vi.fn();
    const offPeerDraft = peer.subscribeDraft(hubASrc.id, peerHeard);
    try {
      expect(peer.draftOf(hubASrc).text).toBe('hub A draft');
      expect(peer.draftOf(hubBSrc).text).toBe('hub B draft');

      // Window A forgets hubA; browser also delivers a StorageEvent for the removed key.
      const oldValue = localStorage.getItem(draftKey(hubASrc.id));
      scopeA.forgetClientScope('hubA');
      window.dispatchEvent(new StorageEvent('storage', { key: draftKey(hubASrc.id), oldValue, newValue: null }));

      await vi.advanceTimersByTimeAsync(600);

      // Peer executed forgetClientScope('hubA') once with remote origin, cleared its draft, and did NOT write it back.
      expect(peerForgot).toHaveBeenCalledTimes(1);
      expect(peerForgot).toHaveBeenCalledWith('hubA', 'remote');
      expect(peer.draftOf(hubASrc).text).toBe('');
      expect(getStoredDraft(hubASrc.id)).toBeNull();
      expect(peerHeard).toHaveBeenCalledWith({ kind: 'clear' });
      // No re-broadcast loop: exactly one { scope: 'hubA' } message on client-scope channel.
      expect(postedByChannel.filter((m) => m.name === `${APP_SLUG}:client-scope`).map((m) => m.data)).toEqual([{ scope: 'hubA' }]);
      // Unrelated hubB draft stays intact everywhere.
      expect(peer.draftOf(hubBSrc).text).toBe('hub B draft');
      expect(getStoredDraft(hubBSrc.id)).toMatchObject({ text: 'hub B draft' });
    } finally {
      offPeerDraft();
      offPeerScope();
      peer.clearDrafts();
      winA.clearDrafts();
    }
  });

  it('marks conflict state with storageRemoved when the storage row is deleted during an unresolved conflict', () => {
    vi.useFakeTimers();
    const { FakeBroadcastChannel } = stubBroadcastChannel();
    const peer = new FakeBroadcastChannel(`${APP_SLUG}:composer-drafts`);
    const src = { id: 'chat-conflict-row-deleted' };
    const syncChanges = vi.fn();
    const offDraft = subscribeDraft(src.id, vi.fn());
    const offSync = subscribeDraftSync(src.id, syncChanges);
    try {
      keepDraft(src, { ...emptyDraft(), text: 'mine' }, false);
      flushKeptDrafts();

      peer.postMessage({
        type: 'draft',
        id: src.id,
        draft: { text: 'theirs', attachments: [], attachedFiles: [], mentions: [] },
        revision: 'rev-theirs',
        base: 'stale-base',
        omitAttachments: true,
      });
      expect(draftSyncStateOf(src)).toMatchObject({
        kind: 'conflict',
        remote: { source: 'window', revision: 'rev-theirs', draft: { text: 'theirs' } },
      });
      expect((draftSyncStateOf(src) as { storageRemoved?: boolean }).storageRemoved).toBeFalsy();
      syncChanges.mockClear();

      // Another window deletes the storage row while this window is in conflict.
      const oldValue = localStorage.getItem(draftKey(src.id));
      localStorage.removeItem(draftKey(src.id));
      window.dispatchEvent(new StorageEvent('storage', { key: draftKey(src.id), oldValue, newValue: null }));

      // Conflict stays unresolved (no silent write-back), and now signals storageRemoved: true.
      expect(syncChanges).toHaveBeenCalledTimes(1);
      expect(draftSyncStateOf(src)).toMatchObject({
        kind: 'conflict',
        storageRemoved: true,
        remote: { source: 'window', revision: 'rev-theirs', draft: { text: 'theirs' } },
      });
      vi.advanceTimersByTime(500);
      expect(getStoredDraft(src.id)).toBeNull();

      // Continued local edits keep storageRemoved: true until the user explicitly resolves.
      keepDraft(src, { ...emptyDraft(), text: 'mine updated' }, false);
      expect(draftSyncStateOf(src)).toMatchObject({ kind: 'conflict', storageRemoved: true });

      // Resolving with 'mine' persists the local draft and clears conflict + storageRemoved.
      const resolved = resolveDraftConflict(src, 'mine');
      expect(resolved.sync).toEqual({ kind: 'saved' });
      expect(draftSyncStateOf(src)).toEqual({ kind: 'saved' });
      expect(getStoredDraft(src.id)).toMatchObject({ text: 'mine updated' });
    } finally {
      offSync();
      offDraft();
      peer.close();
    }
  });

  it('ignores late BroadcastChannel drafts for a forgotten scope until the window re-enters that scope', () => {
    const { FakeBroadcastChannel } = stubBroadcastChannel();
    const peer = new FakeBroadcastChannel(`${APP_SLUG}:composer-drafts`);
    const src = { id: 'hubA\u001fchat-late-bc' };
    const off = subscribeDraft(src.id, vi.fn());
    try {
      keepDraft(src, { ...emptyDraft(), text: 'before removal' }, false);
      flushKeptDrafts();
      expect(getStoredDraft(src.id)).toMatchObject({ text: 'before removal' });

      forgetClientScope('hubA');
      expect(getStoredDraft(src.id)).toBeNull();

      // Late peer broadcasts (regular draft and reply) arriving after forgetClientScope MUST be ignored.
      peer.postMessage({
        type: 'draft',
        id: src.id,
        draft: { text: 'late peer draft', attachments: [], attachedFiles: [], mentions: [] },
        revision: 'rev-late-1',
        base: null,
        omitAttachments: true,
      });
      peer.postMessage({
        type: 'draft',
        id: src.id,
        draft: { text: 'late peer reply', attachments: [], attachedFiles: [], mentions: [] },
        revision: 'rev-late-2',
        reply: true,
        omitAttachments: true,
      });
      flushKeptDrafts();
      expect(getStoredDraft(src.id)).toBeNull();
      expect(draftOf(src).text).toBe('');

      // Once this window re-enters hubA (e.g. re-paired), peer broadcasts sync normally again.
      setClientScope('hubA');
      peer.postMessage({
        type: 'draft',
        id: src.id,
        draft: { text: 're-paired peer draft', attachments: [], attachedFiles: [], mentions: [] },
        revision: 'rev-repaired',
        base: null,
        omitAttachments: true,
      });
      expect(draftOf(src).text).toBe('re-paired peer draft');
      flushKeptDrafts();
      expect(getStoredDraft(src.id)).toMatchObject({ text: 're-paired peer draft', revision: 'rev-repaired' });

      // Forgetting again ignores stale local writes (e.g. unmounting composer flush) until the window re-enters hubA.
      forgetClientScope('hubA');
      keepDraft(src, { ...emptyDraft(), text: 'stale local write' }, false);
      flushKeptDrafts();
      expect(getStoredDraft(src.id)).toBeNull();
      expect(draftOf(src).text).toBe('');

      // Re-entering hubA allows normal local writes and persistence again.
      setClientScope('hubA');
      keepDraft(src, { ...emptyDraft(), text: 'local after re-pair' }, false);
      flushKeptDrafts();
      expect(draftOf(src).text).toBe('local after re-pair');
      expect(getStoredDraft(src.id)).toMatchObject({ text: 'local after re-pair' });
    } finally {
      off();
      peer.close();
    }
  });

  it('drops forgotten-scope rows directly from legacy composerDrafts even when migration fails with quota error', async () => {
    const now = Date.now();
    // Module is unhydrated after beforeEach(clearDrafts).
    localStorage.setItem(
      legacyKeptKey,
      JSON.stringify([
        ['hubA\u001fchat-1', { text: 'hub A secret', files: [], mentions: [], at: now - 2000, revision: 'rev-a' }],
        ['hubB\u001fchat-2', { text: 'hub B keep', files: [], mentions: [], at: now - 1000, revision: 'rev-b' }],
      ]),
    );

    // Standalone key writes fail with QuotaExceededError while legacy shrinking still works.
    const realSetItem = Storage.prototype.setItem;
    const quotaSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
      if (key.startsWith(draftKeyPrefix)) throw new DOMException('Quota exceeded', 'QuotaExceededError');
      return realSetItem.call(this, key, value);
    });
    try {
      forgetClientScope('hubA');
    } finally {
      quotaSpy.mockRestore();
    }

    // Legacy array MUST contain only hubB (hubA removed despite migration failure).
    const remaining = JSON.parse(localStorage.getItem(legacyKeptKey) ?? '[]') as Array<[string, unknown]>;
    expect(remaining.map(([id]) => id)).toEqual(['hubB\u001fchat-2']);
    expect(getStoredDraft('hubA\u001fchat-1')).toBeNull();

    // Once storage recovers and a fresh module hydrates, hubA is NOT imported while hubB is.
    vi.resetModules();
    const reloaded = await import('@workspace/conversation/drafts');
    try {
      expect(reloaded.draftOf({ id: 'hubA\u001fchat-1' }).text).toBe('');
      expect(getStoredDraft('hubA\u001fchat-1')).toBeNull();
      expect(reloaded.draftOf({ id: 'hubB\u001fchat-2' }).text).toBe('hub B keep');
      expect(localStorage.getItem(legacyKeptKey)).toBeNull();
    } finally {
      reloaded.clearDrafts();
    }
  });

  it('deduplicates superseded rows from legacy composerDrafts before migrating so an earlier write failure never revives them', async () => {
    const now = Date.now();
    // Standalone key for A is newer; legacy array has [B, A] so B is attempted first.
    setStoredDraft('chat-a', { text: 'current', files: [], mentions: [], at: now, revision: 'rev-cur' });
    localStorage.setItem(
      legacyKeptKey,
      JSON.stringify([
        ['chat-b', { text: 'legacy B', files: [], mentions: [], at: now - 2000, revision: 'rev-b' }],
        ['chat-a', { text: 'stale', files: [], mentions: [], at: now - 3000, revision: 'rev-stale' }],
      ]),
    );

    const realSetItem = Storage.prototype.setItem;
    const quotaSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === draftKey('chat-b')) throw new DOMException('Quota exceeded', 'QuotaExceededError');
      return realSetItem.call(this, key, value);
    });
    try {
      expect(draftOf({ id: 'chat-a' }).text).toBe('current');
    } finally {
      quotaSpy.mockRestore();
    }

    // Superseded row A MUST already be dropped from legacy array even though B failed first.
    const remaining = JSON.parse(localStorage.getItem(legacyKeptKey) ?? '[]') as Array<[string, unknown]>;
    expect(remaining.map(([id]) => id)).toEqual(['chat-b']);

    // User sends/clears A, removing its standalone key.
    keepDraft({ id: 'chat-a' }, emptyDraft(), false);
    expect(getStoredDraft('chat-a')).toBeNull();

    // After storage recovers and module reloads, A MUST stay empty (stale legacy A is never revived).
    vi.resetModules();
    const reloaded = await import('@workspace/conversation/drafts');
    try {
      expect(reloaded.draftOf({ id: 'chat-a' }).text).toBe('');
      expect(getStoredDraft('chat-a')).toBeNull();
      expect(reloaded.draftOf({ id: 'chat-b' }).text).toBe('legacy B');
      expect(localStorage.getItem(legacyKeptKey)).toBeNull();
    } finally {
      reloaded.clearDrafts();
    }
  });
});
