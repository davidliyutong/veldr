import { captureBoardWrite } from './access';
import { boardSummaryWriter } from './state';
import { savePayloadBytes, WHITEBOARD_MAX_PAYLOAD_BYTES } from './scene';
import { boardDraft, setBoardDraft, type WhiteboardPendingState } from './draft';
import type { WorkingCopy } from '@host/documents';
import { validSummary, whiteboardApi, WhiteboardError, WhiteboardCode, type WhiteboardSummary, type WhiteboardRecord } from './api';
import { isUnconfirmedWrite } from '@host/http';

type Submission = NonNullable<WhiteboardPendingState['unconfirmed']>;

export class UnconfirmedSave extends Error {}

// A scene write increments the version exactly once. Matching bytes prove
// the desired result, not who sent it. A later version requires review.
function matches(board: WhiteboardRecord, submitted: Submission) {
  return board.version === submitted.base + 1 && JSON.stringify(board.data) === submitted.fingerprint;
}

function confirmed(state: WhiteboardPendingState, version: number, fingerprint: string): WhiteboardPendingState {
  return {
    ...state,
    version,
    savedFingerprint: fingerprint,
    resumeAutosave: state.fingerprint !== fingerprint,
    conflict: undefined,
    unconfirmed: undefined,
  };
}

export function reconcileScene(copy: WorkingCopy, boardId: string, board: WhiteboardRecord) {
  const state = boardDraft(copy);
  const submitted = state?.unconfirmed;
  if (!state || !submitted || copy.disposed || !validSummary(boardId, board) || !board.data || board.version < submitted.base) return;
  if (matches(board, submitted)) {
    setBoardDraft(copy, confirmed(state, board.version, submitted.fingerprint), state.fingerprint !== submitted.fingerprint);
    return;
  }
  const next = { ...state, unconfirmed: undefined, resumeAutosave: undefined };
  if (board.version > state.version) {
    next.conflict = { serverVersion: board.version, updatedAt: board.updatedAt };
  }
  setBoardDraft(copy, next, !!next.conflict || next.fingerprint !== next.savedFingerprint);
}

async function submitScene(
  copy: WorkingCopy,
  boardId: string,
  base: number,
  fingerprint: string,
  current: () => boolean,
): Promise<WhiteboardSummary> {
  const submitted = { base, fingerprint };
  const draft = boardDraft(copy);
  if (draft?.resumeAutosave) setBoardDraft(copy, { ...draft, resumeAutosave: undefined }, true);
  if (copy.disposed || !current()) throw new DOMException('Whiteboard unavailable', 'AbortError');
  // Excalidraw can mutate element objects in place after onChange. Send
  // the same immutable serialization that identifies the submitted edit.
  try {
    const saved = await whiteboardApi.save(boardId, base, fingerprint, AbortSignal.timeout(30000));
    if (validSummary(boardId, saved) && saved.version === base + 1) return saved;
  } catch (error) {
    if (error instanceof WhiteboardError && !isUnconfirmedWrite(error) && error.status < 500) throw error;
  }
  if (boardDraft(copy) && current()) {
    const board = await whiteboardApi.get(boardId, AbortSignal.timeout(30000)).catch(() => undefined);
    if (board && validSummary(boardId, board) && current() && boardDraft(copy)) {
      if (matches(board, submitted)) {
        const { data: _data, ...summary } = board;
        return summary;
      }
      if (board.version > base) throw new WhiteboardError(WhiteboardCode.VersionConflict, '', 409, board.version, board.updatedAt);
    }
  }
  const state = boardDraft(copy);
  if (state && state.version <= base) {
    setBoardDraft(copy, { ...state, unconfirmed: submitted, conflict: undefined }, true);
  }
  throw new UnconfirmedSave();
}

// A tab can be evicted and restored while the first save is awaiting
// its reply. The write belongs to the working copy, not a React mount.
type Flight = Submission & { done: Promise<WhiteboardSummary> };
// Leave only the generation object after settlement. A GET can straddle
// an entire PUT. Ordinary drawing during a read must not repeat the GET.
const writes = new WeakMap<WorkingCopy, { active?: Flight }>();

export async function loadScene(copy: WorkingCopy | undefined, boardId: string, signal: AbortSignal) {
  // A replacement editor can race the detached saver. Only use a read
  // that did not overlap any write, including one completed during the GET.
  for (;;) {
    signal.throwIfAborted();
    const generation = copy && writes.get(copy);
    if (generation?.active) {
      await generation.active.done.catch(() => undefined);
      continue;
    }
    const record = await whiteboardApi.get(boardId, signal);
    if (!copy || writes.get(copy) === generation) return record;
  }
}

export function saveScene(
  copy: WorkingCopy,
  boardId: string,
  base: number,
  fingerprint: string,
  current: () => boolean,
): Promise<WhiteboardSummary> {
  if (copy.disposed) return Promise.reject(new DOMException('Whiteboard closed', 'AbortError'));
  const active = writes.get(copy)?.active;
  if (active) {
    if (active.base === base && active.fingerprint === fingerprint) return active.done;
    // A different submission cannot take credit for the earlier write.
    return active.done.then((saved) => {
      throw new WhiteboardError(WhiteboardCode.VersionConflict, '', 409, saved.version, saved.updatedAt);
    });
  }
  // Publish the flight before invoking transport or notifying listeners.
  // Detaching a tab must still dispatch the write synchronously.
  const generation: { active?: Flight } = {};
  let dispatch!: () => void;
  const done = new Promise<WhiteboardSummary>((resolve) => {
    dispatch = () => resolve(submitScene(copy, boardId, base, fingerprint, current));
  })
    .then(
      (saved) => {
        const state = boardDraft(copy);
        if (state && state.version <= base) {
          setBoardDraft(copy, confirmed(state, saved.version, fingerprint), state.fingerprint !== fingerprint);
        }
        return saved;
      },
      (error) => {
        const state = boardDraft(copy);
        if (state && state.version <= base && error instanceof WhiteboardError && error.code === WhiteboardCode.VersionConflict) {
          setBoardDraft(
            copy,
            { ...state, conflict: { serverVersion: error.currentVersion ?? base + 1, updatedAt: error.updatedAt } },
            true,
          );
        }
        throw error;
      },
    )
    .finally(() => {
      generation.active = undefined;
    });
  generation.active = { base, fingerprint, done };
  writes.set(copy, generation);
  dispatch();
  return done;
}

/** Persists a detached whiteboard WorkingCopy without the mounted pane
 * (triggered immediately on unmount flush or from an unsaved close/quit dialog). */
export function makeDetachedWhiteboardSaver(copy: WorkingCopy, boardId: string, user: string | null): () => Promise<boolean> {
  let inflight: Promise<boolean> | null = null;
  return async () => {
    if (inflight) return inflight;
    const run = (async (): Promise<boolean> => {
      const current = captureBoardWrite(user);
      while (!copy.disposed && copy.dirty) {
        if (!current()) return false;
        // The pane can disappear between two edits. Join its write before
        // choosing the next version, even when its scene differs from ours.
        const active = writes.get(copy)?.active;
        if (active) {
          try {
            await active.done;
          } catch {
            return false;
          }
          if (copy.holderCount) return !copy.dirty;
          continue;
        }
        const st = boardDraft(copy);
        if (!st) {
          setBoardDraft(copy, undefined, false);
          return true;
        }
        if (st.unconfirmed) {
          const board = await whiteboardApi.get(boardId, AbortSignal.timeout(30000)).catch(() => undefined);
          if (board && current() && boardDraft(copy)?.unconfirmed === st.unconfirmed) reconcileScene(copy, boardId, board);
          return !copy.dirty;
        }
        if (st.conflict) return false;
        if (st.fingerprint === st.savedFingerprint) {
          setBoardDraft(copy, undefined, false);
          return true;
        }
        if (savePayloadBytes(st.version, st.fingerprint) > WHITEBOARD_MAX_PAYLOAD_BYTES) return false;
        try {
          const publish = boardSummaryWriter();
          const saved = await saveScene(copy, boardId, st.version, st.fingerprint, current);
          publish(saved);
          // A remounted editor owns any subsequent edit.
          if (copy.disposed || !copy.dirty) return true;
          if (copy.holderCount) return false;
        } catch {
          return false;
        }
      }
      return true;
    })();
    inflight = run;
    try {
      return await run;
    } finally {
      inflight = null;
    }
  };
}
