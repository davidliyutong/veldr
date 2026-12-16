import type { CloseAnswer, CloseReason } from '@workspace/desktop-contract';

/** Host-coordinated window close / app quit confirmation for unsaved changes. */
export interface CloseConfirmPort {
  /** Whether the host coordinates close confirmation before closing the window. */
  readonly available: boolean;
  /** Reports how many panes in this window currently have unsaved changes. */
  setUnsaved(count: number): void;
  /** Subscribes to close/quit requests from the host window. */
  onCloseRequest(fn: (reason?: CloseReason) => void): () => void;
  /** Answers an active close request ('asking', 'close', or 'stay'). */
  answerClose(answer: CloseAnswer): void;
}
