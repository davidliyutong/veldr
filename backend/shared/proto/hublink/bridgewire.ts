// The stream bridge's wire: how an HTTP request and a WebSocket channel ride
// a port, whether a MessagePort or a hublink L1 stream (streamport.ts; served
// by backend/shared/proto/hublink/bridge and consumed by the desktop shell, hub-to-hub
// links, Mobile PWA, and E2E harness).
//
// On a hublink stream the OPEN payload is `{t: 'request', head}` or
// `{t: 'channel', head}` (UTF-8 JSON), and each DATA frame tags its kind in
// `aux` (AUX_*). Without imports: each side takes it as it is.

/** One end of a port: a MessagePort or a hublink stream (streamport.ts). */
export interface BrowserRequest {
  headers(): Promise<string>;
  finished(): Promise<void>;
  write(bytes: Uint8Array): Promise<void>;
  finish(): Promise<void>;
  cancel(): void;
}
export interface ClientEndpoint {
  rendererEvent(event: { data: unknown }): void;
  rendererChannel(post: (message: unknown) => void): Promise<string | null>;
  browserRequest(write: (bytes: Uint8Array) => Promise<void>): Promise<BrowserRequest>;
  cancel(code?: number, reason?: string): void;
}

export interface Port {
  readonly takeClientEndpoint?: () => Promise<ClientEndpoint>;
  readonly rendererEndpoint?: import('./bridge/wire').ElectronPort;
  post(msg: unknown): void;
  /** Starts delivering: each message's data to message, then closed once
   * the port is closed (by either side, or the other side's process
   * ending). */
  listen(message: (data: unknown) => void, closed: () => void): void;
  close(): void;
  /** Optional immediate cancellation (e.g. L1 CANCEL on abort). */
  cancel?(reason?: string): void;
  /** Optional receive-side backpressure pause (pauses underlying stream credit). */
  pause?(): void;
  /** Optional receive-side backpressure resume (resumes underlying stream credit). */
  resume?(): void;
  /** Optional raw-frame listener (avoids UTF-8/JSON decoding on pass-through pipes). */
  listenRaw?(onFrame: (aux: number, data: Uint8Array) => void, closed: () => void): void;
  /** Optional raw-frame writer (accepts pre-encoded L1 aux + bytes). */
  postRaw?(aux: number, data: Uint8Array): void;
  /** Optional underlying hublink stream kind (selects bulk windowing when upload/download). */
  readonly streamKind?: string;
  /** Optional peer cancel/close reason for error diagnostics. */
  readonly closeReason?: string;
}

/** A port that supports raw hublink L1 `(aux, bytes)` framing without UTF-8/JSON transcoding. */
export interface RawPort extends Port {
  listenRaw(onFrame: (aux: number, data: Uint8Array) => void, closed: () => void): void;
  postRaw(aux: number, data: Uint8Array): void;
}

/** A DATA frame's kind on a bridged hublink stream: a JSON control object
 * (BridgeFrame, ChannelControl). */
export const AUX_JSON = 0;
/** A channel's text message. */
export const AUX_TEXT = 1;
/** A channel's binary message. */
export const AUX_BYTES = 2;
/** A chunk of an HTTP body. */
export const AUX_CHUNK = 3;

// ---- requests

/** Chunks a side may send on a control request that the other has not taken yet. */
export const WINDOW = 8;
/** Chunks a side may send on a bulk request (upload/download) in flight (~4 MiB at 64 KiB chunks). */
export const BULK_WINDOW = 64;

export interface RequestHead {
  method: string;
  url: string;
  headers: [string, string][];
  /** A body follows. */
  body: boolean;
}

export interface ResponseHead {
  status: number;
  statusText: string;
  headers: [string, string][];
}

/** Frames of a request (both ways): its body or the response's, credit for
 * chunks taken, the request's end. */
export type BridgeFrame =
  | { t: 'head'; head: ResponseHead }
  | { t: 'chunk'; data: Uint8Array }
  | { t: 'end' }
  | { t: 'error'; message: string }
  | { t: 'credit'; n: number }
  | { t: 'abort' };

// ---- channels

export interface ChannelHead {
  url: string;
  headers: [string, string][];
}

/** The control frames of a channel; anything else is a message: a string,
 * or bytes. open is the hub's word that the channel is up (protocol: the
 * subprotocol chosen); close ends it (from either side; the other side
 * answers with its own close, then the client closes the port); ack counts
 * what the client took in (strings by their length, bytes by theirs);
 * oversize says a message was too big to send. */
export type ChannelControl =
  { t: 'open'; protocol: string } | { t: 'close'; code: number; reason: string } | { t: 'ack'; n: number } | { t: 'oversize' };

/** The client acks once it took in this much, and what it took in less
 * than that at its next turn. */
export const ACK_BYTES = 64 << 10;

/** How long a side that closed waits for the other's close before it
 * closes the port itself. */
export const CLOSE_WAIT_MS = 5000;

/** A close code for a channel the hub refused or lost, as a browser
 * reports a failed WebSocket. */
export const ABNORMAL = 1006;
/** The close code of a channel whose handlers failed in the hub. */
export const INTERNAL = 1011;
/** WebSocket's close code for a message too big to take. */
export const TOO_BIG = 1009;
/** The largest message a channel takes from a client, as the command line
 * takes over a WebSocket (Bun.serve's maxPayloadLength, hosts/bun/serve.ts),
 * and the most a client may send before the hub takes the channel. */
export const MAX_MESSAGE = 64 << 20;

/** Data that came through a port as bytes: a Uint8Array (Node and
 * Electron keep the view), an ArrayBuffer, or another view. */
export function asBytes(data: unknown): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return new Uint8Array(0);
}
