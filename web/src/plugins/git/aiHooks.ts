// Cycle-free leaf registry allowing the AI plugin to contribute commit-box
// generation and diff/batch review controls into GitPanel, DiffPane and
// GraphDetail without runtime import cycles.
import type { ComponentType } from 'react';
import { create } from 'zustand';
import type * as MonacoNs from 'monaco-editor';

export interface GitCommitActionProps {
  machine: string;
  repo: string;
  stagedCount: number;
  /** Deterministic fingerprint of staged file paths/statuses/repo version. */
  stagedFingerprint: string;
  draft: string;
  amend: boolean;
  busy: boolean;
  onApplyDraft: (text: string) => void;
}

export interface GitDiffReviewContext {
  machine: string;
  pane?: string;
  repo: string;
  path: string;
  mode: 'worktree' | 'staged' | 'commit' | 'compare';
  rev?: string;
  rev2?: string;
  orig?: string;
  parent?: number;
  binary: boolean;
  tooLarge: boolean;
  ready: boolean;
  inline: boolean;
  fold: boolean;
  leftText: string;
  rightText: string;
  monaco?: typeof MonacoNs;
  editor?: MonacoNs.editor.IStandaloneDiffEditor;
  diffVersion: number;
}

export interface GitBatchReviewProps {
  machine: string;
  repo: string;
  mode: 'staged' | 'worktree' | 'commit' | 'compare';
  rev?: string;
  rev2?: string;
  parent?: number;
  files: ReadonlyArray<{ path: string; orig?: string; binary?: boolean; untracked?: boolean; submodule?: boolean }>;
}

export interface DiffJumpTarget {
  machine: string;
  repo: string;
  path: string;
  mode: 'worktree' | 'staged' | 'commit' | 'compare';
  rev?: string;
  rev2?: string;
  startLine: number;
  hunkId?: string;
  contentHash?: string;
  nonce: number;
}

interface GitAiHooksState {
  commitAction?: ComponentType<GitCommitActionProps>;
  diffToolbarAction?: ComponentType<{ ctx: GitDiffReviewContext }>;
  diffOverlay?: ComponentType<{ ctx: GitDiffReviewContext }>;
  batchReviewAction?: ComponentType<GitBatchReviewProps>;
  pendingJump?: DiffJumpTarget;
}

export const useGitAiHooks = create<GitAiHooksState>(() => ({}));

let jumpNonce = 0;

export function requestDiffJump(target: Omit<DiffJumpTarget, 'nonce'>): void {
  useGitAiHooks.setState({ pendingJump: { ...target, nonce: ++jumpNonce } });
}

export function consumeDiffJump(match: {
  machine: string;
  repo: string;
  path: string;
  mode: string;
  rev?: string;
  rev2?: string;
}): DiffJumpTarget | undefined {
  const j = useGitAiHooks.getState().pendingJump;
  if (
    !j ||
    j.machine !== match.machine ||
    j.repo !== match.repo ||
    j.path !== match.path ||
    j.mode !== match.mode ||
    (j.rev ?? '') !== (match.rev ?? '') ||
    (j.rev2 ?? '') !== (match.rev2 ?? '')
  ) {
    return undefined;
  }
  useGitAiHooks.setState({ pendingJump: undefined });
  return j;
}

export function registerGitAiHooks(next: Omit<GitAiHooksState, 'pendingJump'>): () => void {
  useGitAiHooks.setState(next);
  return () => {
    const cur = useGitAiHooks.getState();
    const cleared: Partial<GitAiHooksState> = { pendingJump: undefined };
    if (cur.commitAction === next.commitAction) cleared.commitAction = undefined;
    if (cur.diffToolbarAction === next.diffToolbarAction) cleared.diffToolbarAction = undefined;
    if (cur.diffOverlay === next.diffOverlay) cleared.diffOverlay = undefined;
    if (cur.batchReviewAction === next.batchReviewAction) cleared.batchReviewAction = undefined;
    useGitAiHooks.setState(cleared);
  };
}
