import { describe, expect, it } from 'vitest';
import {
  applyReconciled,
  beginSave,
  canAcceptRestoredBaseline,
  canFlushOnUnmount,
  canScheduleAutosave,
  createSaveLifecycle,
  hydrateLoadedSave,
  isConflict,
  markConflict,
  noteLocalEdit,
  noteReconnect,
  noteRemoteVersion,
  overwriteConflictVersion,
  sameDisplayedSaveState,
  SAVE_DIRTY,
  SAVE_SAVED,
  SAVE_TOO_LARGE,
  SAVE_UNCONFIRMED,
  settleSave,
  syncExternalDraft,
} from '../saveLifecycle';

describe('whiteboard saveLifecycle', () => {
  it('keeps the saving phase intact on local edits during flight', () => {
    let lc = createSaveLifecycle<string>('saved');
    const dirty = noteLocalEdit(lc, {
      matchesSaved: false,
      unconfirmed: false,
      tooLarge: false,
    });
    expect(dirty).toEqual({
      lifecycle: { state: SAVE_DIRTY, latestRemoteVersion: 0 },
      effect: 'schedule_save',
    });

    lc = beginSave(dirty.lifecycle, {
      inFlight: 'save-1',
      baseVersion: 1,
      submittedFingerprint: 'fp1',
    });
    expect(canScheduleAutosave(lc)).toBe(false);
    expect(canAcceptRestoredBaseline(lc)).toBe(false);
    expect(canFlushOnUnmount(lc)).toBe(true);

    const edited = noteLocalEdit(lc, {
      matchesSaved: false,
      unconfirmed: false,
      tooLarge: false,
    });
    expect(edited).toEqual({ lifecycle: lc, effect: 'none' });
    expect(sameDisplayedSaveState(lc.state, edited.lifecycle.state)).toBe(true);
  });

  it('settleSave decides follow-up save, too_large, conflict, or reload_latest uniformly from submittedFingerprint', () => {
    const dirty = noteLocalEdit(createSaveLifecycle<string>('saved'), {
      matchesSaved: false,
      unconfirmed: false,
      tooLarge: false,
    }).lifecycle;
    const base = beginSave(dirty, {
      inFlight: 'save-1',
      baseVersion: 1,
      submittedFingerprint: 'fp1',
    });

    // Clean success (or edited then undone back to submittedFingerprint) -> saved, no effect.
    expect(
      settleSave(base, {
        kind: 'saved',
        version: 2,
        latestFingerprint: 'fp1',
        tooLarge: false,
      }),
    ).toEqual({
      lifecycle: { state: SAVE_SAVED, latestRemoteVersion: 0 },
      effect: 'none',
    });

    // Local edits made during flight (latestFingerprint !== submittedFingerprint) -> dirty, schedule_save.
    expect(
      settleSave(base, {
        kind: 'saved',
        version: 2,
        latestFingerprint: 'fp2',
        tooLarge: false,
      }),
    ).toEqual({
      lifecycle: { state: SAVE_DIRTY, latestRemoteVersion: 0 },
      effect: 'schedule_save',
    });

    // Local edits made during flight that exceed the payload cap -> too_large, no autosave.
    expect(
      settleSave(base, {
        kind: 'saved',
        version: 2,
        latestFingerprint: 'fp2',
        tooLarge: true,
      }),
    ).toEqual({
      lifecycle: { state: SAVE_TOO_LARGE, latestRemoteVersion: 0 },
      effect: 'none',
    });

    // Newer remote version observed during flight while clean -> saved + reload_latest.
    const withRemote = noteRemoteVersion(base, {
      remoteVersion: 4,
      updatedAt: 4000,
      currentVersion: 1,
      hasUncommittedEdits: false,
    }).lifecycle;
    expect(
      settleSave(withRemote, {
        kind: 'saved',
        version: 2,
        latestFingerprint: 'fp1',
        tooLarge: false,
      }),
    ).toEqual({
      lifecycle: { state: SAVE_SAVED, latestRemoteVersion: 4 },
      effect: 'reload_latest',
    });

    // Newer remote version observed during flight WITH uncommitted edits -> conflict preserving edits (never reload_latest!).
    expect(
      settleSave(withRemote, {
        kind: 'saved',
        version: 2,
        latestFingerprint: 'fp2',
        tooLarge: false,
      }),
    ).toEqual({
      lifecycle: {
        state: { kind: 'conflict', serverVersion: 4, updatedAt: 4000 },
        latestRemoteVersion: 4,
      },
      effect: 'none',
    });

    // Reconnect during flight while clean -> saved + reload_latest to catch missed updates.
    const withReconnect = noteReconnect(base).lifecycle;
    expect(
      settleSave(withReconnect, {
        kind: 'saved',
        version: 2,
        latestFingerprint: 'fp1',
        tooLarge: false,
      }),
    ).toEqual({
      lifecycle: { state: SAVE_SAVED, latestRemoteVersion: 0 },
      effect: 'reload_latest',
    });

    // Reconnect during flight WITH uncommitted edits -> preserve edits and schedule follow-up save.
    expect(
      settleSave(withReconnect, {
        kind: 'saved',
        version: 2,
        latestFingerprint: 'fp2',
        tooLarge: false,
      }),
    ).toEqual({
      lifecycle: { state: SAVE_DIRTY, latestRemoteVersion: 0 },
      effect: 'schedule_save',
    });
  });

  it('settleSave handles unconfirmed, conflict, too_large, and error outcomes', () => {
    const dirty = noteLocalEdit(createSaveLifecycle<string>('saved'), {
      matchesSaved: false,
      unconfirmed: false,
      tooLarge: false,
    }).lifecycle;
    const base = beginSave(dirty, {
      inFlight: 'save-1',
      baseVersion: 2,
      submittedFingerprint: 'fp1',
    });

    // Unconfirmed without reconnect or remote version -> wait for manual check or reconnect.
    expect(settleSave(base, { kind: 'unconfirmed' })).toEqual({
      lifecycle: { state: SAVE_UNCONFIRMED, latestRemoteVersion: 0 },
      effect: 'none',
    });

    // Unconfirmed with reconnect during flight -> reconcile via reload_latest.
    const reconnected = noteReconnect(base).lifecycle;
    expect(settleSave(reconnected, { kind: 'unconfirmed' })).toEqual({
      lifecycle: { state: SAVE_UNCONFIRMED, latestRemoteVersion: 0 },
      effect: 'reload_latest',
    });

    // Unconfirmed with newer remote version during flight -> reconcile via reload_latest.
    const withRemote = noteRemoteVersion(base, {
      remoteVersion: 3,
      updatedAt: 3000,
      currentVersion: 2,
      hasUncommittedEdits: true,
    }).lifecycle;
    expect(settleSave(withRemote, { kind: 'unconfirmed' })).toEqual({
      lifecycle: { state: SAVE_UNCONFIRMED, latestRemoteVersion: 3 },
      effect: 'reload_latest',
    });

    // 409 conflict keeps the highest known remote version (remote v5 during flight beats stale 409 v4).
    const withRemoteV5 = noteRemoteVersion(base, {
      remoteVersion: 5,
      updatedAt: 5000,
      currentVersion: 2,
      hasUncommittedEdits: true,
    }).lifecycle;
    const conflict = settleSave(withRemoteV5, {
      kind: 'conflict',
      serverVersion: 4,
      updatedAt: 4000,
    });
    expect(conflict).toEqual({
      lifecycle: {
        state: { kind: 'conflict', serverVersion: 5, updatedAt: 5000 },
        latestRemoteVersion: 5,
      },
      effect: 'none',
    });
    expect(isConflict(conflict.lifecycle)).toBe(true);
    expect(overwriteConflictVersion(conflict.lifecycle)).toBe(5);
    expect(canFlushOnUnmount(conflict.lifecycle)).toBe(false);

    // 413 PayloadTooLarge and generic error preserve latestRemoteVersion.
    expect(settleSave(withRemoteV5, { kind: 'too_large' })).toEqual({
      lifecycle: { state: SAVE_TOO_LARGE, latestRemoteVersion: 5 },
      effect: 'none',
    });
    expect(canFlushOnUnmount({ state: SAVE_TOO_LARGE, latestRemoteVersion: 5 })).toBe(false);

    expect(settleSave(withRemoteV5, { kind: 'error', message: 'forbidden' })).toEqual({
      lifecycle: {
        state: { kind: 'error', message: 'forbidden' },
        latestRemoteVersion: 5,
      },
      effect: 'none',
    });
  });

  it('handles local edits across clean-undo, too_large, conflict, and unconfirmed phases', () => {
    const dirty = { state: SAVE_DIRTY, latestRemoteVersion: 0 };
    expect(
      noteLocalEdit(dirty, {
        matchesSaved: true,
        unconfirmed: false,
        tooLarge: false,
      }),
    ).toEqual({
      lifecycle: { state: SAVE_SAVED, latestRemoteVersion: 0 },
      effect: 'clear_clean',
    });
    expect(
      noteLocalEdit(dirty, {
        matchesSaved: false,
        unconfirmed: false,
        tooLarge: true,
      }),
    ).toEqual({
      lifecycle: { state: SAVE_TOO_LARGE, latestRemoteVersion: 0 },
      effect: 'cancel_timer',
    });

    // Conflict and unconfirmed never schedule autosave or drop back to saved on edits.
    const conflict = markConflict(dirty, 4, 400);
    expect(
      noteLocalEdit(conflict, {
        matchesSaved: true,
        unconfirmed: false,
        tooLarge: false,
      }),
    ).toEqual({
      lifecycle: conflict,
      effect: 'none',
    });
    const unconfirmed = { state: SAVE_UNCONFIRMED, latestRemoteVersion: 0 };
    expect(
      noteLocalEdit(unconfirmed, {
        matchesSaved: true,
        unconfirmed: true,
        tooLarge: false,
      }),
    ).toEqual({
      lifecycle: unconfirmed,
      effect: 'none',
    });
  });

  it('routes remote versions and reconnects appropriately outside saving', () => {
    const clean = createSaveLifecycle<string>('saved');
    expect(noteReconnect(clean)).toEqual({
      lifecycle: clean,
      effect: 'reload_latest',
    });
    expect(
      noteRemoteVersion(clean, {
        remoteVersion: 1,
        currentVersion: 1,
        hasUncommittedEdits: false,
      }),
    ).toEqual({
      lifecycle: clean,
      effect: 'none',
    });
    expect(
      noteRemoteVersion(clean, {
        remoteVersion: 3,
        updatedAt: 300,
        currentVersion: 1,
        hasUncommittedEdits: false,
      }),
    ).toEqual({
      lifecycle: { state: SAVE_SAVED, latestRemoteVersion: 3 },
      effect: 'reload_latest',
    });
    expect(
      noteRemoteVersion(clean, {
        remoteVersion: 3,
        updatedAt: 300,
        currentVersion: 1,
        hasUncommittedEdits: true,
      }),
    ).toEqual({
      lifecycle: {
        state: { kind: 'conflict', serverVersion: 3, updatedAt: 300 },
        latestRemoteVersion: 3,
      },
      effect: 'none',
    });

    const unconfirmed = { state: SAVE_UNCONFIRMED, latestRemoteVersion: 1 };
    expect(
      noteRemoteVersion(unconfirmed, {
        remoteVersion: 2,
        currentVersion: 1,
        hasUncommittedEdits: true,
      }),
    ).toEqual({
      lifecycle: { state: SAVE_UNCONFIRMED, latestRemoteVersion: 2 },
      effect: 'reload_latest',
    });
  });

  it('ignores external draft notifications while saving so settleSave remains authoritative', () => {
    const dirtyInitial = noteLocalEdit(createSaveLifecycle<string>('saved'), {
      matchesSaved: false,
      unconfirmed: false,
      tooLarge: false,
    }).lifecycle;
    const saving = noteReconnect(
      beginSave(dirtyInitial, {
        inFlight: 'save-1',
        baseVersion: 1,
        submittedFingerprint: 'fp1',
      }),
    ).lifecycle;

    // saveScene writes unconfirmed / saved / conflict to the WorkingCopy synchronously before settleSave runs.
    expect(
      syncExternalDraft(saving, {
        dirty: true,
        unconfirmed: true,
        matchesLatest: false,
      }),
    ).toEqual({
      lifecycle: saving,
      effect: 'none',
    });
    expect(
      syncExternalDraft(saving, {
        dirty: false,
        unconfirmed: false,
        matchesLatest: true,
      }),
    ).toEqual({
      lifecycle: saving,
      effect: 'none',
    });
    expect(
      syncExternalDraft(saving, {
        dirty: true,
        unconfirmed: false,
        matchesLatest: false,
        conflict: { serverVersion: 4 },
      }),
    ).toEqual({
      lifecycle: saving,
      effect: 'none',
    });

    // Outside saving, external updates sync normally.
    const dirty = { state: SAVE_DIRTY, latestRemoteVersion: 0 };
    expect(
      syncExternalDraft(dirty, {
        dirty: true,
        unconfirmed: true,
        matchesLatest: false,
      }),
    ).toEqual({
      lifecycle: { state: SAVE_UNCONFIRMED, latestRemoteVersion: 0 },
      effect: 'cancel_timer',
    });
    expect(
      syncExternalDraft(dirty, {
        dirty: false,
        unconfirmed: false,
        matchesLatest: true,
      }),
    ).toEqual({
      lifecycle: { state: SAVE_SAVED, latestRemoteVersion: 0 },
      effect: 'adopt_saved',
    });
    expect(
      syncExternalDraft(dirty, {
        dirty: true,
        unconfirmed: false,
        matchesLatest: false,
        conflict: { serverVersion: 4 },
      }),
    ).toEqual({
      lifecycle: {
        state: { kind: 'conflict', serverVersion: 4, updatedAt: undefined },
        latestRemoteVersion: 4,
      },
      effect: 'none',
    });
  });

  it('hydrates loaded boards and reconciles unconfirmed drafts', () => {
    expect(hydrateLoadedSave({ loadedVersion: 2 })).toEqual({
      source: 'record',
      lifecycle: { state: SAVE_SAVED, latestRemoteVersion: 0 },
      effect: 'none',
    });
    expect(
      hydrateLoadedSave({
        loadedVersion: 2,
        pending: { version: 2, fingerprint: 'fp1', savedFingerprint: 'fp1' },
      }),
    ).toEqual({
      source: 'record',
      lifecycle: { state: SAVE_SAVED, latestRemoteVersion: 0 },
      effect: 'none',
    });
    const resumePending = {
      version: 2,
      fingerprint: 'fp2',
      savedFingerprint: 'fp1',
      resumeAutosave: true,
    };
    expect(
      hydrateLoadedSave({
        loadedVersion: 2,
        pending: resumePending,
      }),
    ).toEqual({
      source: 'draft',
      pending: resumePending,
      lifecycle: { state: SAVE_DIRTY, latestRemoteVersion: 0 },
      effect: 'schedule_save',
    });
    const stalePending = { version: 2, fingerprint: 'fp2', savedFingerprint: 'fp1' };
    expect(
      hydrateLoadedSave({
        loadedVersion: 3,
        loadedUpdatedAt: 900,
        pending: stalePending,
      }),
    ).toEqual({
      source: 'draft',
      pending: stalePending,
      lifecycle: {
        state: { kind: 'conflict', serverVersion: 3, updatedAt: 900 },
        latestRemoteVersion: 3,
      },
      effect: 'none',
    });

    const unconfirmed = { state: SAVE_UNCONFIRMED, latestRemoteVersion: 1 };
    expect(applyReconciled(unconfirmed, { dirty: true, resumeAutosave: true })).toEqual({
      lifecycle: { state: SAVE_DIRTY, latestRemoteVersion: 1 },
      effect: 'schedule_save',
    });
    expect(
      applyReconciled(unconfirmed, {
        dirty: true,
        conflict: { serverVersion: 4, updatedAt: 400 },
      }),
    ).toEqual({
      lifecycle: {
        state: { kind: 'conflict', serverVersion: 4, updatedAt: 400 },
        latestRemoteVersion: 4,
      },
      effect: 'none',
    });
  });
});
