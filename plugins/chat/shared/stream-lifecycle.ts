// Shared outbound-stream lifecycle for ChatPage (hub) and Subscriber (host):
// receiving -> draining -> closed, with immediate abort from receiving or draining.

export type StreamPhase = 'receiving' | 'draining' | 'closed';

export type StreamCloseReason = 'drained' | 'aborted';

export interface StreamReceiving {
  readonly phase: 'receiving';
}

export interface StreamDraining<TClose = undefined> {
  readonly phase: 'draining';
  readonly close: TClose;
}

export interface StreamClosed {
  readonly phase: 'closed';
  readonly reason: StreamCloseReason;
}

export type StreamLifecycle<TClose = undefined> = StreamReceiving | StreamDraining<TClose> | StreamClosed;

export type BeginDrainResult<TClose> =
  | { readonly transitioned: true; readonly state: StreamDraining<TClose> }
  | { readonly transitioned: false; readonly state: StreamDraining<TClose> | StreamClosed };

export type CompleteDrainResult<TClose> =
  | { readonly transitioned: true; readonly state: StreamClosed; readonly close: TClose }
  | { readonly transitioned: false; readonly state: StreamReceiving | StreamClosed };

export type AbortStreamResult =
  { readonly transitioned: true; readonly state: StreamClosed } | { readonly transitioned: false; readonly state: StreamClosed };

const RECEIVING: StreamReceiving = Object.freeze({ phase: 'receiving' });
const CLOSED_DRAINED: StreamClosed = Object.freeze({ phase: 'closed', reason: 'drained' });
const CLOSED_ABORTED: StreamClosed = Object.freeze({ phase: 'closed', reason: 'aborted' });

/** Initial phase: accepting outbound writes and flushing them. */
export function createStreamLifecycle<TClose = undefined>(): StreamLifecycle<TClose> {
  return RECEIVING;
}

/** Whether new outbound messages may be accepted. */
export function canReceive<TClose>(state: StreamLifecycle<TClose>): state is StreamReceiving {
  return state.phase === 'receiving';
}

/** Whether already-queued outbound messages may still be flushed. */
export function canFlush<TClose>(state: StreamLifecycle<TClose>): state is StreamReceiving | StreamDraining<TClose> {
  return state.phase !== 'closed';
}

/** Whether the stream stopped accepting new messages and is draining to close. */
export function isDraining<TClose>(state: StreamLifecycle<TClose>): state is StreamDraining<TClose> {
  return state.phase === 'draining';
}

/** Whether the stream has reached its terminal closed phase. */
export function isClosed<TClose>(state: StreamLifecycle<TClose>): state is StreamClosed {
  return state.phase === 'closed';
}

/** Stops accepting new writes and drains remaining queued messages before closing. */
export function beginDrain(state: StreamLifecycle<undefined>): BeginDrainResult<undefined>;
export function beginDrain<TClose>(state: StreamLifecycle<TClose>, close: TClose): BeginDrainResult<TClose>;
export function beginDrain<TClose>(state: StreamLifecycle<TClose>, close?: TClose): BeginDrainResult<TClose> {
  if (state.phase !== 'receiving') return { transitioned: false, state };
  return { transitioned: true, state: { phase: 'draining', close: close as TClose } };
}

/** Finishes a drain once all queued items have been written, returning its close payload. */
export function completeDrain<TClose>(state: StreamLifecycle<TClose>): CompleteDrainResult<TClose> {
  if (state.phase !== 'draining') return { transitioned: false, state };
  return { transitioned: true, state: CLOSED_DRAINED, close: state.close };
}

/** Immediately ends the stream from receiving or draining; terminal states keep their reason. */
export function abortStream<TClose>(state: StreamLifecycle<TClose>): AbortStreamResult {
  if (state.phase === 'closed') return { transitioned: false, state };
  return { transitioned: true, state: CLOSED_ABORTED };
}
