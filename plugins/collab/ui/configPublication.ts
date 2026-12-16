// @state collaboration-config | Window and Hub repository | file edits or Hub requests | coalesce changes during publication | discard review on replacement or deactivation | Hub configuration repository
// @state-input collaboration-snapshot | The Hub and repository determine which publications are current
import type { ConfigRepository, PendingExecMcpConfirmation } from '../shared/contract.ts';

export type ConfigSave =
  { kind: 'automatic' } | { kind: 'manual'; summary?: string } | { kind: 'confirm'; review: PendingExecMcpConfirmation };

export type Publication =
  | { kind: 'idle' }
  | { kind: 'queued' }
  | { kind: 'review'; review: PendingExecMcpConfirmation }
  | { kind: 'saving' | 'resave'; request: ConfigSave };

export function repositoryKey(hubId: string, repo: ConfigRepository | null) {
  return JSON.stringify([hubId, repo?.node, repo?.path]);
}

export function refreshPublication(state: Publication, sameRepository: boolean): Publication {
  if (!sameRepository) return { kind: 'idle' };
  // Snapshots don't carry a digest. Ask the Hub again before showing a review.
  return state.kind === 'review' ? { kind: 'queued' } : state;
}

export function queueSave(state: Publication, reason: 'opened' | 'changed'): Publication {
  if (reason === 'opened' && state.kind !== 'idle') return state;
  if (state.kind === 'saving') return { kind: 'resave', request: state.request };
  if (state.kind === 'resave' || state.kind === 'queued') return state;
  return { kind: 'queued' };
}

/** Only a click on this exact review may send its token. Each attempt has
 * its own identity so an old reply cannot finish a later request. */
export function beginSave(state: Publication, input: ConfigSave) {
  switch (input.kind) {
    case 'automatic':
      if (state.kind !== 'queued') return;
      break;
    case 'manual':
      if (state.kind !== 'idle' && state.kind !== 'queued') return;
      break;
    case 'confirm':
      if (state.kind !== 'review' || state.review !== input.review) return;
      break;
  }
  return { kind: 'saving', request: { ...input } } as const;
}

export function finishSave(state: Publication, request: ConfigSave, review?: PendingExecMcpConfirmation): Publication {
  if (!ownsSave(state, request)) return state;
  // Any trailing request starts without the previous authorization.
  if (state.kind === 'resave') return { kind: 'queued' };
  return review ? { kind: 'review', review } : { kind: 'idle' };
}

export function ownsSave(state: Publication, request: ConfigSave) {
  return (state.kind === 'saving' || state.kind === 'resave') && state.request === request;
}

export function clearReview(state: Publication): Publication {
  return state.kind === 'review' ? { kind: 'idle' } : state;
}

export function visibleReview(state: Publication) {
  if (state.kind === 'review') return state.review;
  if (state.kind === 'saving' && state.request.kind === 'confirm') return state.request.review;
}
