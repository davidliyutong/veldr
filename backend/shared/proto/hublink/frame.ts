// L1 wire frame encoding, decoding, stream-kind lane mapping, and message
// fragmentation for hublink (proto v1, PLAN.md §6.2).
//
// Depends ONLY on L0 Transport types (`./transport`) and the platform's
// TextEncoder/TextDecoder: the mobile PWA runs this module (and `./mux`) in
// the browser, so it uses no Node API.
//
// Fixed 10-byte big-endian header:
//   [0]     u8    type      (FrameType: 1..7)
//   [1]     u8    flags     (MORE=0x01, FIN=0x02, PONG=0x04; reserved bits = 0)
//   [2..5]  u32be streamId  (0 for PING/GOAWAY/SESSION_MSG; >= 1 for stream frames)
//   [6..9]  u32be aux       (frame-type-specific 32-bit metadata)
//   [10..]  bytes payload
import { LANE_ID, laneFromId, type LaneClass } from './transport';

export const FRAME_HEADER_LEN = 10;

/** Maximum wire frame size including 1-byte lane tag and 16-byte AEAD tag (PLAN.md §6.2). */
export const MAX_WIRE_FRAME = 65535;

/** Overhead added per encrypted frame by L2: 1-byte lane tag + 16-byte ChaChaPoly tag. */
export const ENCRYPTED_OVERHEAD = 17;

/** Maximum plaintext L1 frame size so encrypted wire frame never exceeds 65535 bytes. */
export const MAX_PLAINTEXT_FRAME = MAX_WIRE_FRAME - ENCRYPTED_OVERHEAD; // 65518

/** Maximum payload bytes per L1 frame at MAX_PLAINTEXT_FRAME. */
export const MAX_FRAME_PAYLOAD = MAX_PLAINTEXT_FRAME - FRAME_HEADER_LEN; // 65508

/** Maximum reassembled single message size: 64 MiB (PLAN.md §6.2). */
export const MAX_MESSAGE_BYTES = 64 * 1024 * 1024;

export const FrameType = {
  OPEN: 1,
  DATA: 2,
  CANCEL: 3,
  CREDIT: 4,
  PING: 5,
  GOAWAY: 6,
  SESSION_MSG: 7,
} as const;

export type FrameTypeCode = (typeof FrameType)[keyof typeof FrameType];

export const FrameFlag = {
  MORE: 0x01,
  FIN: 0x02,
  PONG: 0x04,
} as const;

const VALID_FLAGS_MASK = FrameFlag.MORE | FrameFlag.FIN | FrameFlag.PONG;

export const CancelCode = {
  CANCELLED: 0,
  OVERFLOW: 1,
  PROTOCOL_ERROR: 2,
  REFUSED: 3,
  MESSAGE_TOO_LARGE: 4,
} as const;

export type CancelCodeValue = (typeof CancelCode)[keyof typeof CancelCode];

export type StreamKind = 'request' | 'upload' | 'download' | 'channel' | 'forward';

export const STREAM_KIND_ID: Readonly<Record<StreamKind, number>> = {
  request: 0,
  upload: 1,
  download: 2,
  channel: 3,
  forward: 4,
};

export function streamKindFromId(id: number): StreamKind | undefined {
  switch (id) {
    case 0:
      return 'request';
    case 1:
      return 'upload';
    case 2:
      return 'download';
    case 3:
      return 'channel';
    case 4:
      return 'forward';
    default:
      return undefined;
  }
}

export interface StreamLanes {
  /** Lane used for initiator -> responder OPEN, DATA, and FIN frames. */
  readonly init: LaneClass;
  /** Lane used for responder -> initiator DATA and FIN frames. */
  readonly resp: LaneClass;
}

/** Fixed direction-to-lane mapping by stream kind (PLAN.md §6.2):
 *   - request:  control <-> control
 *   - upload:   bulk -> control
 *   - download: control -> bulk
 *   - channel:  control -> events
 *   - forward:  bulk <-> bulk
 */
export function lanesForKind(kind: StreamKind): StreamLanes {
  switch (kind) {
    case 'request':
      return { init: 'control', resp: 'control' };
    case 'upload':
      return { init: 'bulk', resp: 'control' };
    case 'download':
      return { init: 'control', resp: 'bulk' };
    case 'channel':
      return { init: 'control', resp: 'events' };
    case 'forward':
      return { init: 'bulk', resp: 'bulk' };
  }
}

/** Encodes StreamKind and both direction lanes into OPEN's 32-bit aux field. */
export function encodeOpenAux(kind: StreamKind, lanes: StreamLanes = lanesForKind(kind)): number {
  return ((STREAM_KIND_ID[kind] & 0x0f) << 4) | ((LANE_ID[lanes.resp] & 0x03) << 2) | (LANE_ID[lanes.init] & 0x03);
}

/** Decodes OPEN's 32-bit aux field, returning null if reserved bits or IDs are invalid. */
export function decodeOpenAux(aux: number): { readonly kind: StreamKind; readonly lanes: StreamLanes } | null {
  if (aux >>> 8 !== 0) return null;
  const init = laneFromId(aux & 0x03);
  const resp = laneFromId((aux >>> 2) & 0x03);
  const kind = streamKindFromId((aux >>> 4) & 0x0f);
  if (!init || !resp || !kind) return null;
  return { kind, lanes: { init, resp } };
}

export interface DecodedFrame {
  readonly type: FrameTypeCode;
  readonly flags: number;
  readonly streamId: number;
  readonly aux: number;
  readonly payload: Uint8Array;
}

export class FrameCodecError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'FrameCodecError';
    this.code = code;
  }
}

/** Encodes a single L1 frame into a fresh Uint8Array. */
export function encodeFrame(type: FrameTypeCode, flags: number, streamId: number, aux: number, payload: Uint8Array = EMPTY): Uint8Array {
  if ((flags & ~VALID_FLAGS_MASK) !== 0) {
    throw new FrameCodecError('invalid_flags', `invalid frame flags 0x${flags.toString(16)}`);
  }
  const out = new Uint8Array(FRAME_HEADER_LEN + payload.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, FRAME_HEADER_LEN);
  out[0] = type;
  out[1] = flags;
  view.setUint32(2, streamId >>> 0, false);
  view.setUint32(6, aux >>> 0, false);
  if (payload.byteLength > 0) out.set(payload, FRAME_HEADER_LEN);
  return out;
}

/** Decodes and structurally validates an L1 frame. */
export function decodeFrame(raw: Uint8Array): DecodedFrame {
  if (raw.byteLength < FRAME_HEADER_LEN) {
    throw new FrameCodecError('truncated_frame', `frame length ${raw.byteLength} shorter than header ${FRAME_HEADER_LEN}`);
  }
  const type = raw[0]!;
  if (type < FrameType.OPEN || type > FrameType.SESSION_MSG) {
    throw new FrameCodecError('unknown_frame_type', `unknown frame type ${type}`);
  }
  const flags = raw[1]!;
  if ((flags & ~VALID_FLAGS_MASK) !== 0) {
    throw new FrameCodecError('invalid_flags', `reserved frame flags set: 0x${flags.toString(16)}`);
  }
  const view = new DataView(raw.buffer, raw.byteOffset, FRAME_HEADER_LEN);
  const streamId = view.getUint32(2, false);
  const aux = view.getUint32(6, false);

  const isSessionFrame = type === FrameType.PING || type === FrameType.GOAWAY || type === FrameType.SESSION_MSG;
  if (isSessionFrame && streamId !== 0) {
    throw new FrameCodecError('invalid_stream_id', `session frame type ${type} must have streamId=0, got ${streamId}`);
  }
  if (!isSessionFrame && streamId === 0) {
    throw new FrameCodecError('invalid_stream_id', `stream frame type ${type} must have streamId>0`);
  }
  if (type !== FrameType.PING && (flags & FrameFlag.PONG) !== 0) {
    throw new FrameCodecError('invalid_flags', `PONG flag only allowed on PING frames`);
  }

  return {
    type: type as FrameTypeCode,
    flags,
    streamId,
    aux,
    payload: raw.subarray(FRAME_HEADER_LEN),
  };
}

const EMPTY = new Uint8Array(0);
const UTF8_ENCODER = new TextEncoder();
// ignoreBOM keeps a leading U+FEFF in the decoded text, as Node's decoder does.
const UTF8_DECODER = new TextDecoder('utf-8', { ignoreBOM: true });

/** Encodes a cumulative 64-bit flow credit offset for a CREDIT frame payload. */
export function encodeCreditPayload(cumulativeBytes: number | bigint): Uint8Array {
  const v = typeof cumulativeBytes === 'bigint' ? cumulativeBytes : BigInt(cumulativeBytes);
  if (v < 0n || v > 0xffffffffffffffffn) {
    throw new RangeError(`credit out of u64 range: ${v}`);
  }
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, v, false);
  return out;
}

/** Decodes a CREDIT frame payload (8-byte u64be), returning null if invalid. */
export function decodeCreditPayload(payload: Uint8Array): bigint | null {
  if (payload.byteLength !== 8) return null;
  return new DataView(payload.buffer, payload.byteOffset, 8).getBigUint64(0, false);
}

/** Encodes a GOAWAY payload: [u16be code][optional UTF-8 reason]. */
export function encodeGoawayPayload(code: number, reason = ''): Uint8Array {
  const text = UTF8_ENCODER.encode(reason.slice(0, 256));
  const out = new Uint8Array(2 + text.byteLength);
  new DataView(out.buffer).setUint16(0, code & 0xffff, false);
  if (text.byteLength > 0) out.set(text, 2);
  return out;
}

/** Decodes a GOAWAY payload, returning null if truncated. */
export function decodeGoawayPayload(payload: Uint8Array): { readonly code: number; readonly reason: string } | null {
  if (payload.byteLength < 2) return null;
  const code = new DataView(payload.buffer, payload.byteOffset, 2).getUint16(0, false);
  const reason = UTF8_DECODER.decode(payload.subarray(2));
  return { code, reason };
}

/** Encodes a CANCEL reason payload (bounded UTF-8, max 256 bytes). */
export function encodeCancelReason(reason = ''): Uint8Array {
  if (!reason) return EMPTY;
  const buf = UTF8_ENCODER.encode(reason);
  return buf.byteLength <= 256 ? buf : buf.slice(0, 256);
}

export function decodeCancelReason(payload: Uint8Array): string {
  if (payload.byteLength === 0) return '';
  return UTF8_DECODER.decode(payload.subarray(0, Math.min(payload.byteLength, 256)));
}

/** Splits a message into one or more encoded L1 frames using the MORE flag.
 * Every produced frame has total byteLength <= FRAME_HEADER_LEN + maxPayload. */
export function fragmentMessage(
  type: typeof FrameType.OPEN | typeof FrameType.DATA | typeof FrameType.SESSION_MSG,
  streamId: number,
  aux: number,
  message: Uint8Array,
  maxPayload: number = MAX_FRAME_PAYLOAD,
  fin = false,
  maxMessageBytes: number = MAX_MESSAGE_BYTES,
): Uint8Array[] {
  if (!Number.isInteger(maxPayload) || maxPayload < 1) {
    throw new RangeError(`maxPayload must be an integer >= 1, got ${maxPayload}`);
  }
  if (message.byteLength > maxMessageBytes) {
    throw new FrameCodecError('message_too_large', `message length ${message.byteLength} exceeds limit ${maxMessageBytes}`);
  }
  const finFlag = fin ? FrameFlag.FIN : 0;
  if (message.byteLength <= maxPayload) {
    return [encodeFrame(type, finFlag, streamId, aux, message)];
  }
  const frames: Uint8Array[] = [];
  for (let off = 0; off < message.byteLength; off += maxPayload) {
    const end = Math.min(off + maxPayload, message.byteLength);
    const isLast = end === message.byteLength;
    const flags = isLast ? finFlag : FrameFlag.MORE;
    frames.push(encodeFrame(type, flags, streamId, aux, message.subarray(off, end)));
  }
  return frames;
}

/** Reassembles a sequence of fragment payloads into a single Uint8Array. */
export function concatChunks(chunks: readonly Uint8Array[], totalBytes: number): Uint8Array {
  if (chunks.length === 0) return EMPTY;
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(totalBytes);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}
