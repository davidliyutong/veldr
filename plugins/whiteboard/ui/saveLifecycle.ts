// Unified save lifecycle for BoardEditor:
// loading | saved | dirty | saving | conflict | unconfirmed | too_large | error,
// with all in-flight follow-up signals (local edits / save requests, reconnects,
// newer remote versions) carried on the `saving` phase and resolved in one
// `settleSave` transition when the save completes.

import type { WhiteboardPendingState } from './draft';

export interface RemoteVersion {
  readonly version: number;
  readonly updatedAt?: number;
}

export interface SaveLoading {
  readonly kind: 'loading';
}

export interface SaveSaved {
  readonly kind: 'saved';
}

export interface SaveDirty {
  readonly kind: 'dirty';
}

export interface SaveInFlight<THandle = Promise<boolean>> {
  readonly kind: 'saving';
  readonly inFlight: THandle;
  readonly baseVersion: number;
  readonly submittedFingerprint: string;
  /** Whether a /ws reconnect arrived while saving. */
  readonly reconnected: boolean;
  /** Highest remote version observed while this save was in flight. */
  readonly remoteVersion?: RemoteVersion;
}

export interface SaveConflict {
  readonly kind: 'conflict';
  readonly serverVersion: number;
  readonly updatedAt?: number;
}

export interface SaveUnconfirmed {
  readonly kind: 'unconfirmed';
}

export interface SaveTooLarge {
  readonly kind: 'too_large';
}

export interface SaveError {
  readonly kind: 'error';
  readonly message: string;
}

export type BoardSaveState<THandle = Promise<boolean>> =
  SaveLoading | SaveSaved | SaveDirty | SaveInFlight<THandle> | SaveConflict | SaveUnconfirmed | SaveTooLarge | SaveError;

export interface SaveLifecycle<THandle = Promise<boolean>> {
  readonly state: BoardSaveState<THandle>;
  /** Highest remote version observed during the current board load. */
  readonly latestRemoteVersion: number;
}

export type SavePostEffect = 'none' | 'schedule_save' | 'reload_latest';
export type LocalEditEffect = 'none' | 'schedule_save' | 'cancel_timer' | 'clear_clean';
export type ExternalDraftEffect = 'none' | 'adopt_saved' | 'cancel_timer';

export interface LifecycleResult<THandle, TEffect extends string> {
  readonly lifecycle: SaveLifecycle<THandle>;
  readonly effect: TEffect;
}

export type SaveOutcome =
  | {
      readonly kind: 'saved';
      readonly version: number;
      readonly latestFingerprint: string;
      readonly tooLarge: boolean;
    }
  | { readonly kind: 'unconfirmed' }
  | {
      readonly kind: 'conflict';
      readonly serverVersion: number;
      readonly updatedAt?: number;
    }
  | { readonly kind: 'too_large' }
  | { readonly kind: 'error'; readonly message: string };

export interface HydrateLoadedSaveInput {
  readonly loadedVersion: number;
  readonly loadedUpdatedAt?: number;
  readonly pending?: WhiteboardPendingState;
  readonly tooLarge?: boolean;
}

export type HydrateLoadedResult<THandle = Promise<boolean>> =
  | {
      readonly source: 'draft';
      readonly pending: WhiteboardPendingState;
      readonly lifecycle: SaveLifecycle<THandle>;
      readonly effect: 'none' | 'schedule_save';
    }
  | {
      readonly source: 'record';
      readonly lifecycle: SaveLifecycle<THandle>;
      readonly effect: 'none';
    };

export interface LocalEditInput {
  readonly matchesSaved: boolean;
  readonly unconfirmed: boolean;
  readonly tooLarge: boolean;
}

export interface BeginSaveInput<THandle> {
  readonly inFlight: THandle;
  readonly baseVersion: number;
  readonly submittedFingerprint: string;
}

export interface RemoteVersionInput {
  readonly remoteVersion: number;
  readonly updatedAt?: number;
  readonly currentVersion: number;
  readonly hasUncommittedEdits: boolean;
}

export interface ReconciledDraftInput {
  readonly dirty: boolean;
  readonly conflict?: {
    readonly serverVersion: number;
    readonly updatedAt?: number;
  };
  readonly resumeAutosave?: boolean;
  readonly tooLarge?: boolean;
}

export interface ExternalDraftInput {
  readonly dirty: boolean;
  readonly unconfirmed: boolean;
  readonly matchesLatest: boolean;
  readonly conflict?: {
    readonly serverVersion: number;
    readonly updatedAt?: number;
  };
}

// Singletons for data-less phases: setting the phase the editor is already in
// stays referentially equal so React skips re-rendering on high-frequency editor updates.
export const SAVE_LOADING: SaveLoading = Object.freeze({ kind: 'loading' });
export const SAVE_SAVED: SaveSaved = Object.freeze({ kind: 'saved' });
export const SAVE_DIRTY: SaveDirty = Object.freeze({ kind: 'dirty' });
export const SAVE_UNCONFIRMED: SaveUnconfirmed = Object.freeze({
  kind: 'unconfirmed',
});
export const SAVE_TOO_LARGE: SaveTooLarge = Object.freeze({
  kind: 'too_large',
});

export function createSaveLifecycle<THandle = Promise<boolean>>(initial: 'loading' | 'saved' = 'loading'): SaveLifecycle<THandle> {
  return {
    state: initial === 'loading' ? SAVE_LOADING : SAVE_SAVED,
    latestRemoteVersion: 0,
  };
}

export function isSaving<THandle>(lifecycle: SaveLifecycle<THandle>): boolean {
  return lifecycle.state.kind === 'saving';
}

export function isConflict<THandle>(lifecycle: SaveLifecycle<THandle>): boolean {
  return lifecycle.state.kind === 'conflict';
}

export function inFlightSave<THandle>(lifecycle: SaveLifecycle<THandle>): THandle | null {
  return lifecycle.state.kind === 'saving' ? lifecycle.state.inFlight : null;
}

export function overwriteConflictVersion<THandle>(lifecycle: SaveLifecycle<THandle>): number | undefined {
  return lifecycle.state.kind === 'conflict' ? lifecycle.state.serverVersion : undefined;
}

export function canAcceptRestoredBaseline<THandle>(lifecycle: SaveLifecycle<THandle>): boolean {
  return lifecycle.state.kind !== 'saving' && lifecycle.state.kind !== 'conflict';
}

export function canFlushOnUnmount<THandle>(lifecycle: SaveLifecycle<THandle>): boolean {
  const { kind } = lifecycle.state;
  return kind !== 'conflict' && kind !== 'too_large' && kind !== 'unconfirmed';
}

export function canScheduleAutosave<THandle>(lifecycle: SaveLifecycle<THandle>): boolean {
  const { kind } = lifecycle.state;
  return kind !== 'saving' && kind !== 'conflict' && kind !== 'unconfirmed';
}

/** Whether two states render identically in the pane header and notice bars. */
export function sameDisplayedSaveState<THandle>(a: BoardSaveState<THandle>, b: BoardSaveState<THandle>): boolean {
  if (a === b) return true;
  if (a.kind !== b.kind) return false;
  if (a.kind === 'conflict' && b.kind === 'conflict') {
    return a.serverVersion === b.serverVersion && a.updatedAt === b.updatedAt;
  }
  if (a.kind === 'error' && b.kind === 'error') {
    return a.message === b.message;
  }
  return true;
}

/** Resolves whether to adopt a retained working-copy draft and the initial save phase after loading a board record. */
export function hydrateLoadedSave<THandle = Promise<boolean>>(input: HydrateLoadedSaveInput): HydrateLoadedResult<THandle> {
  const { loadedVersion, loadedUpdatedAt, pending, tooLarge = false } = input;
  if (pending && (pending.unconfirmed || pending.conflict || pending.fingerprint !== pending.savedFingerprint)) {
    if (pending.unconfirmed) {
      return {
        source: 'draft',
        pending,
        lifecycle: { state: SAVE_UNCONFIRMED, latestRemoteVersion: 0 },
        effect: 'none',
      };
    }
    if (pending.conflict || loadedVersion > pending.version) {
      const conflict: SaveConflict =
        pending.conflict && pending.conflict.serverVersion >= loadedVersion
          ? {
              kind: 'conflict',
              serverVersion: pending.conflict.serverVersion,
              updatedAt: pending.conflict.updatedAt,
            }
          : {
              kind: 'conflict',
              serverVersion: loadedVersion,
              updatedAt: loadedUpdatedAt,
            };
      return {
        source: 'draft',
        pending,
        lifecycle: {
          state: conflict,
          latestRemoteVersion: conflict.serverVersion,
        },
        effect: 'none',
      };
    }
    if (pending.resumeAutosave && loadedVersion === pending.version) {
      if (tooLarge) {
        return {
          source: 'draft',
          pending,
          lifecycle: { state: SAVE_TOO_LARGE, latestRemoteVersion: 0 },
          effect: 'none',
        };
      }
      return {
        source: 'draft',
        pending,
        lifecycle: { state: SAVE_DIRTY, latestRemoteVersion: 0 },
        effect: 'schedule_save',
      };
    }
    return {
      source: 'draft',
      pending,
      lifecycle: { state: SAVE_DIRTY, latestRemoteVersion: 0 },
      effect: 'none',
    };
  }
  return {
    source: 'record',
    lifecycle: { state: SAVE_SAVED, latestRemoteVersion: 0 },
    effect: 'none',
  };
}

/** Transitions on a local scene change from the canvas. Preserves uncommitted edits in every phase. */
export function noteLocalEdit<THandle>(
  lifecycle: SaveLifecycle<THandle>,
  input: LocalEditInput,
): LifecycleResult<THandle, LocalEditEffect> {
  const { state } = lifecycle;
  if (state.kind === 'saving') {
    return { lifecycle, effect: 'none' };
  }
  if (state.kind === 'unconfirmed' || input.unconfirmed) {
    return {
      lifecycle: state.kind === 'unconfirmed' ? lifecycle : { ...lifecycle, state: SAVE_UNCONFIRMED },
      effect: 'none',
    };
  }
  if (state.kind === 'conflict') {
    return { lifecycle, effect: 'none' };
  }
  if (input.matchesSaved) {
    return {
      lifecycle: state.kind === 'saved' ? lifecycle : { ...lifecycle, state: SAVE_SAVED },
      effect: 'clear_clean',
    };
  }
  if (input.tooLarge) {
    return {
      lifecycle: state.kind === 'too_large' ? lifecycle : { ...lifecycle, state: SAVE_TOO_LARGE },
      effect: 'cancel_timer',
    };
  }
  return {
    lifecycle: state.kind === 'dirty' ? lifecycle : { ...lifecycle, state: SAVE_DIRTY },
    effect: 'schedule_save',
  };
}

/** Starts an in-flight save, capturing its handle and submitted baseline. */
export function beginSave<THandle>(lifecycle: SaveLifecycle<THandle>, input: BeginSaveInput<THandle>): SaveLifecycle<THandle> {
  return {
    state: {
      kind: 'saving',
      inFlight: input.inFlight,
      baseVersion: input.baseVersion,
      submittedFingerprint: input.submittedFingerprint,
      reconnected: false,
      remoteVersion: undefined,
    },
    latestRemoteVersion: lifecycle.latestRemoteVersion,
  };
}

/** Observes a newer remote scene version from /ws broadcasts or summary refreshes. */
export function noteRemoteVersion<THandle>(
  lifecycle: SaveLifecycle<THandle>,
  input: RemoteVersionInput,
): LifecycleResult<THandle, 'none' | 'reload_latest'> {
  if (input.remoteVersion <= input.currentVersion) return { lifecycle, effect: 'none' };
  const latestRemoteVersion = Math.max(lifecycle.latestRemoteVersion, input.remoteVersion);
  const { state } = lifecycle;

  if (state.kind === 'saving') {
    const prev = state.remoteVersion;
    const nextRemote: RemoteVersion =
      !prev || input.remoteVersion > prev.version
        ? { version: input.remoteVersion, updatedAt: input.updatedAt }
        : input.remoteVersion === prev.version && input.updatedAt !== undefined && prev.updatedAt === undefined
          ? { version: prev.version, updatedAt: input.updatedAt }
          : prev;
    if (latestRemoteVersion === lifecycle.latestRemoteVersion && nextRemote === prev) {
      return { lifecycle, effect: 'none' };
    }
    return {
      lifecycle: {
        state: { ...state, remoteVersion: nextRemote },
        latestRemoteVersion,
      },
      effect: 'none',
    };
  }

  if (state.kind === 'unconfirmed') {
    return {
      lifecycle: latestRemoteVersion === lifecycle.latestRemoteVersion ? lifecycle : { ...lifecycle, latestRemoteVersion },
      effect: 'reload_latest',
    };
  }

  if (state.kind === 'conflict' || input.hasUncommittedEdits) {
    return {
      lifecycle: markConflict(lifecycle, input.remoteVersion, input.updatedAt),
      effect: 'none',
    };
  }

  return {
    lifecycle: latestRemoteVersion === lifecycle.latestRemoteVersion ? lifecycle : { ...lifecycle, latestRemoteVersion },
    effect: 'reload_latest',
  };
}

/** Observes a /ws reconnect on a ready board: buffers during flight, otherwise triggers reload. */
export function noteReconnect<THandle>(lifecycle: SaveLifecycle<THandle>): LifecycleResult<THandle, 'none' | 'reload_latest'> {
  if (lifecycle.state.kind === 'saving') {
    return {
      lifecycle: lifecycle.state.reconnected ? lifecycle : { ...lifecycle, state: { ...lifecycle.state, reconnected: true } },
      effect: 'none',
    };
  }
  return { lifecycle, effect: 'reload_latest' };
}

/**
 * Single unified settlement transition when an in-flight save finishes (success or failure).
 * Decides follow-up save, conflict preserving uncommitted edits, reload-latest, unconfirmed
 * reconciliation, payload-too-large, or error in one place.
 */
export function settleSave<THandle>(lifecycle: SaveLifecycle<THandle>, outcome: SaveOutcome): LifecycleResult<THandle, SavePostEffect> {
  if (lifecycle.state.kind !== 'saving') return { lifecycle, effect: 'none' };
  const saving = lifecycle.state;
  const latestRemote = Math.max(lifecycle.latestRemoteVersion, saving.remoteVersion?.version ?? 0);

  switch (outcome.kind) {
    case 'saved': {
      const hasUncommittedEdits = outcome.latestFingerprint !== saving.submittedFingerprint;
      const remoteUpdatedAt =
        saving.remoteVersion && saving.remoteVersion.version === latestRemote ? saving.remoteVersion.updatedAt : undefined;
      if (latestRemote > outcome.version) {
        if (hasUncommittedEdits) {
          return {
            lifecycle: {
              state: {
                kind: 'conflict',
                serverVersion: latestRemote,
                updatedAt: remoteUpdatedAt,
              },
              latestRemoteVersion: latestRemote,
            },
            effect: 'none',
          };
        }
        return {
          lifecycle: { state: SAVE_SAVED, latestRemoteVersion: latestRemote },
          effect: 'reload_latest',
        };
      }
      if (hasUncommittedEdits) {
        if (outcome.tooLarge) {
          return {
            lifecycle: {
              state: SAVE_TOO_LARGE,
              latestRemoteVersion: latestRemote,
            },
            effect: 'none',
          };
        }
        return {
          lifecycle: { state: SAVE_DIRTY, latestRemoteVersion: latestRemote },
          effect: 'schedule_save',
        };
      }
      if (saving.reconnected) {
        return {
          lifecycle: { state: SAVE_SAVED, latestRemoteVersion: latestRemote },
          effect: 'reload_latest',
        };
      }
      return {
        lifecycle: { state: SAVE_SAVED, latestRemoteVersion: latestRemote },
        effect: 'none',
      };
    }

    case 'unconfirmed': {
      const shouldReload = saving.reconnected || (saving.remoteVersion !== undefined && saving.remoteVersion.version > saving.baseVersion);
      return {
        lifecycle: {
          state: SAVE_UNCONFIRMED,
          latestRemoteVersion: latestRemote,
        },
        effect: shouldReload ? 'reload_latest' : 'none',
      };
    }

    case 'conflict': {
      const serverVersion = Math.max(latestRemote, outcome.serverVersion);
      const updatedAt =
        outcome.serverVersion === serverVersion && outcome.updatedAt !== undefined
          ? outcome.updatedAt
          : saving.remoteVersion?.version === serverVersion
            ? saving.remoteVersion.updatedAt
            : undefined;
      return {
        lifecycle: {
          state: { kind: 'conflict', serverVersion, updatedAt },
          latestRemoteVersion: serverVersion,
        },
        effect: 'none',
      };
    }

    case 'too_large':
      return {
        lifecycle: { state: SAVE_TOO_LARGE, latestRemoteVersion: latestRemote },
        effect: 'none',
      };

    case 'error':
      return {
        lifecycle: {
          state: { kind: 'error', message: outcome.message },
          latestRemoteVersion: latestRemote,
        },
        effect: 'none',
      };
  }
}

/** Transitions to conflict while preserving the monotonic latestRemoteVersion watermark. */
export function markConflict<THandle>(
  lifecycle: SaveLifecycle<THandle>,
  serverVersion: number,
  updatedAt?: number,
): SaveLifecycle<THandle> {
  const latestRemoteVersion = Math.max(lifecycle.latestRemoteVersion, serverVersion);
  const prev = lifecycle.state.kind === 'conflict' ? lifecycle.state : undefined;
  const nextUpdatedAt =
    serverVersion === latestRemoteVersion
      ? (updatedAt ?? (prev && prev.serverVersion === latestRemoteVersion ? prev.updatedAt : undefined))
      : prev && prev.serverVersion === latestRemoteVersion
        ? prev.updatedAt
        : undefined;
  if (
    prev &&
    prev.serverVersion === latestRemoteVersion &&
    prev.updatedAt === nextUpdatedAt &&
    lifecycle.latestRemoteVersion === latestRemoteVersion
  ) {
    return lifecycle;
  }
  return {
    state: {
      kind: 'conflict',
      serverVersion: latestRemoteVersion,
      updatedAt: nextUpdatedAt,
    },
    latestRemoteVersion,
  };
}

export function markSaved<THandle>(lifecycle: SaveLifecycle<THandle>): SaveLifecycle<THandle> {
  return lifecycle.state.kind === 'saved' ? lifecycle : { ...lifecycle, state: SAVE_SAVED };
}

export function markTooLarge<THandle>(lifecycle: SaveLifecycle<THandle>): SaveLifecycle<THandle> {
  return lifecycle.state.kind === 'too_large' ? lifecycle : { ...lifecycle, state: SAVE_TOO_LARGE };
}

export function markError<THandle>(lifecycle: SaveLifecycle<THandle>, message: string): SaveLifecycle<THandle> {
  if (lifecycle.state.kind === 'error' && lifecycle.state.message === message) return lifecycle;
  return { ...lifecycle, state: { kind: 'error', message } };
}

/** Applies a clean reload of the latest server scene. */
export function applyReloaded<THandle>(lifecycle: SaveLifecycle<THandle>, reloadedVersion: number): SaveLifecycle<THandle> {
  return {
    state: SAVE_SAVED,
    latestRemoteVersion: Math.max(lifecycle.latestRemoteVersion, reloadedVersion),
  };
}

/** Applies the outcome of reconciling an unconfirmed working-copy draft against the hub. */
export function applyReconciled<THandle>(
  lifecycle: SaveLifecycle<THandle>,
  input: ReconciledDraftInput,
): LifecycleResult<THandle, 'none' | 'schedule_save'> {
  if (input.conflict) {
    return {
      lifecycle: markConflict(lifecycle, input.conflict.serverVersion, input.conflict.updatedAt),
      effect: 'none',
    };
  }
  if (input.dirty) {
    if (input.resumeAutosave) {
      if (input.tooLarge) {
        return { lifecycle: markTooLarge(lifecycle), effect: 'none' };
      }
      return {
        lifecycle: lifecycle.state.kind === 'dirty' ? lifecycle : { ...lifecycle, state: SAVE_DIRTY },
        effect: 'schedule_save',
      };
    }
    return {
      lifecycle: lifecycle.state.kind === 'dirty' ? lifecycle : { ...lifecycle, state: SAVE_DIRTY },
      effect: 'none',
    };
  }
  return { lifecycle: markSaved(lifecycle), effect: 'none' };
}

/** Syncs external working-copy draft updates (e.g. from another holder or detached saver). */
export function syncExternalDraft<THandle>(
  lifecycle: SaveLifecycle<THandle>,
  input: ExternalDraftInput,
): LifecycleResult<THandle, ExternalDraftEffect> {
  // This editor owns the in-flight save and transitions via settleSave once it completes.
  if (lifecycle.state.kind === 'saving') {
    return { lifecycle, effect: 'none' };
  }
  if (input.unconfirmed) {
    return {
      lifecycle: lifecycle.state.kind === 'unconfirmed' ? lifecycle : { ...lifecycle, state: SAVE_UNCONFIRMED },
      effect: 'cancel_timer',
    };
  }
  if (!input.dirty && input.matchesLatest) {
    return {
      lifecycle: markSaved(lifecycle),
      effect: 'adopt_saved',
    };
  }
  if (input.dirty && input.conflict && lifecycle.state.kind !== 'conflict') {
    return {
      lifecycle: markConflict(lifecycle, input.conflict.serverVersion, input.conflict.updatedAt),
      effect: 'none',
    };
  }
  return { lifecycle, effect: 'none' };
}
