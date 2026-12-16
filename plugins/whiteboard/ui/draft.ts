import { workingCopyState, type WorkingCopy } from '@host/documents';

export interface WhiteboardPendingState {
  /** Immutable scene JSON. Excalidraw may keep mutating its live objects. */
  fingerprint: string;
  savedFingerprint: string;
  version: number;
  /** A confirmed save advanced the baseline underneath a later local edit. */
  resumeAutosave?: boolean;
  conflict?: { serverVersion: number; updatedAt?: number };
  /** Scene submitted to the hub, kept only until its outcome is reconciled. */
  unconfirmed?: { base: number; fingerprint: string };
}

/** Canonical resource URI for a hub whiteboard document. */
export function whiteboardCopyUri(boardId: string, user?: string | null): string {
  const scope = user ? encodeURIComponent(user) + '/' : '';
  return `whiteboard://${scope}${encodeURIComponent(boardId)}`;
}

const drafts = workingCopyState<WhiteboardPendingState>();
export const boardDraft = drafts.get;

export function setBoardDraft(copy: WorkingCopy | undefined, state: WhiteboardPendingState | undefined, dirty: boolean, name?: string) {
  if (!copy || copy.disposed) return;
  drafts.set(copy, state);
  copy.updateContent({ dirty, hydrated: state !== undefined, name });
}
