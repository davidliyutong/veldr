// Private length-prefixed binary stdio framing protocol shared with the
// Go/Pion WebRTC L0 transport helper (`native/rtc/internal/proto/framing.go`).
//
// Wire layout:
//   [0..3]  length : uint32be  (byte length of header + body; 6 <= length <= 6 + RTC_MAX_FRAME_PAYLOAD)
//   [4]     type   : uint8     (Cmd=1, Event=2, Data=3, Pause=4, Drain=5, Credit=6)
//   [5]     lane   : uint8     (0=control, 1=events, 2=bulk, 3=media)
//   [6..9]  sid    : uint32be  (session id; 0 for process-level control frames)
//   [10..]  body   : Uint8Array (JSON for Cmd/Event, raw bytes for Data, uint64be for Pause/Drain, uint32be for Credit)

export const RTC_PROTOCOL_VERSION = 1;
export const RTC_LENGTH_PREFIX_SIZE = 4;
export const RTC_HEADER_SIZE = 6;
export const RTC_MAX_FRAME_PAYLOAD = 1 << 20; // 1 MiB
export const RTC_CREDIT_BODY_SIZE = 4;

export const RtcFrameType = {
  Cmd: 0x01,
  Event: 0x02,
  Data: 0x03,
  Pause: 0x04,
  Drain: 0x05,
  Credit: 0x06,
} as const;

export type RtcFrameTypeValue = (typeof RtcFrameType)[keyof typeof RtcFrameType];

export const RtcLaneId = {
  Control: 0,
  Events: 1,
  Bulk: 2,
  Media: 3,
} as const;

export type RtcLaneIdValue = (typeof RtcLaneId)[keyof typeof RtcLaneId];

export interface RtcStdioFrame {
  readonly type: RtcFrameTypeValue;
  readonly lane: number;
  readonly sid: number;
  readonly body: Uint8Array;
}

export interface RtcIceServer {
  readonly urls: readonly string[];
  readonly username?: string;
  readonly credential?: string;
}

export interface RtcSessionDescription {
  readonly type: 'offer' | 'answer';
  readonly sdp: string;
  readonly iceRestart?: boolean;
}

export interface RtcIceCandidate {
  readonly candidate: string;
  readonly sdpMid?: string;
  readonly sdpMLineIndex?: number;
  readonly usernameFragment?: string;
}

export type RtcCommand =
  | {
      op: 'init';
      role: 'offerer' | 'answerer';
      iceServers?: readonly RtcIceServer[];
      highWaterMark?: number;
      lowWaterMark?: number;
      inboundCredit?: number;
      maxMessageSize?: number;
      maxMessageCap?: number;
      enableMedia?: boolean;
      includeLoopback?: boolean;
    }
  | { op: 'createOffer'; iceRestart?: boolean }
  | { op: 'createAnswer' }
  | { op: 'setRemoteDescription'; type: 'offer' | 'answer'; sdp: string }
  | { op: 'addIceCandidate'; candidate: string; sdpMid?: string; sdpMLineIndex?: number; usernameFragment?: string }
  | { op: 'iceRestart' }
  | { op: 'close'; reason?: string }
  | { op: 'shutdown' };

export type RtcEvent =
  | { op: 'ready'; protocol: number; version: string; maxFrame: number }
  | { op: 'ack'; opRef?: string }
  | { op: 'sdp'; type: 'offer' | 'answer'; sdp: string; iceRestart?: boolean }
  | { op: 'iceCandidate'; candidate: string; sdpMid?: string; sdpMLineIndex?: number; usernameFragment?: string }
  | { op: 'state'; connectionState: string; iceConnectionState: string; iceGatheringState: string }
  | { op: 'open'; maxMessage: number; lanes: string[]; media?: boolean }
  | { op: 'laneOpen'; lane: string; maxMessage: number }
  | { op: 'iceRestart'; phase: 'started' | 'completed' | 'failed'; generation: number; message?: string }
  | { op: 'closed'; reason: string }
  | { op: 'error'; code: string; message: string; opRef?: string };

export class RtcFramingError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'RtcFramingError';
    this.code = code;
  }
}

export function isValidRtcFrameType(v: number): v is RtcFrameTypeValue {
  return v >= RtcFrameType.Cmd && v <= RtcFrameType.Credit;
}

export function isValidRtcLaneId(v: number): v is RtcLaneIdValue {
  return v >= RtcLaneId.Control && v <= RtcLaneId.Media;
}

/** Encodes a single binary stdio frame with its 4-byte big-endian length prefix. */
export function encodeRtcFrame(frame: RtcStdioFrame): Buffer {
  if (!isValidRtcFrameType(frame.type)) {
    throw new RtcFramingError('unknown_frame_type', `invalid rtc frame type 0x${Number(frame.type).toString(16)}`);
  }
  if (
    (frame.type === RtcFrameType.Data ||
      frame.type === RtcFrameType.Pause ||
      frame.type === RtcFrameType.Drain ||
      frame.type === RtcFrameType.Credit) &&
    !isValidRtcLaneId(frame.lane)
  ) {
    throw new RtcFramingError('invalid_lane', `invalid rtc lane id ${frame.lane}`);
  }
  if (frame.body.byteLength > RTC_MAX_FRAME_PAYLOAD) {
    throw new RtcFramingError('frame_too_large', `rtc stdio payload ${frame.body.byteLength} exceeds max ${RTC_MAX_FRAME_PAYLOAD}`);
  }
  const totalLen = RTC_HEADER_SIZE + frame.body.byteLength;
  const out = Buffer.allocUnsafe(RTC_LENGTH_PREFIX_SIZE + totalLen);
  out.writeUInt32BE(totalLen >>> 0, 0);
  out[4] = frame.type;
  out[5] = frame.lane & 0xff;
  out.writeUInt32BE(frame.sid >>> 0, 6);
  if (frame.body.byteLength > 0) {
    out.set(frame.body, RTC_LENGTH_PREFIX_SIZE + RTC_HEADER_SIZE);
  }
  return out;
}

export function encodeRtcCommand(sid: number, cmd: RtcCommand): Buffer {
  const body = Buffer.from(JSON.stringify(cmd), 'utf8');
  return encodeRtcFrame({ type: RtcFrameType.Cmd, lane: 0, sid, body });
}

export function encodeRtcEvent(sid: number, ev: RtcEvent): Buffer {
  const body = Buffer.from(JSON.stringify(ev), 'utf8');
  return encodeRtcFrame({ type: RtcFrameType.Event, lane: 0, sid, body });
}

export function encodeRtcData(sid: number, lane: RtcLaneIdValue, payload: Uint8Array): Buffer {
  return encodeRtcFrame({ type: RtcFrameType.Data, lane, sid, body: payload });
}

export function encodeCreditAmount(grantBytes: number): Buffer {
  if (!Number.isInteger(grantBytes) || grantBytes <= 0 || grantBytes > 0xffffffff) {
    throw new RtcFramingError('invalid_credit_body', `invalid rtc credit grant ${grantBytes}`);
  }
  const buf = Buffer.allocUnsafe(RTC_CREDIT_BODY_SIZE);
  buf.writeUInt32BE(grantBytes >>> 0, 0);
  return buf;
}

export function decodeCreditAmount(body: Uint8Array): number {
  if (body.byteLength !== RTC_CREDIT_BODY_SIZE) {
    throw new RtcFramingError('invalid_credit_body', `expected ${RTC_CREDIT_BODY_SIZE} bytes for credit amount, got ${body.byteLength}`);
  }
  const view = Buffer.isBuffer(body) ? body : Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  const grant = view.readUInt32BE(0);
  if (grant === 0) {
    throw new RtcFramingError('invalid_credit_body', 'rtc credit grant must be > 0');
  }
  return grant;
}

export function encodeRtcCredit(sid: number, lane: RtcLaneIdValue, grantBytes: number): Buffer {
  return encodeRtcFrame({ type: RtcFrameType.Credit, lane, sid, body: encodeCreditAmount(grantBytes) });
}

export function encodeBackpressureAmount(bufferedBytes: number): Buffer {
  const buf = Buffer.allocUnsafe(8);
  const clamped = Math.max(0, Math.floor(bufferedBytes));
  buf.writeBigUInt64BE(BigInt(clamped), 0);
  return buf;
}

export function decodeBackpressureAmount(body: Uint8Array): number {
  if (body.byteLength === 0) return 0;
  if (body.byteLength !== 8) {
    throw new RtcFramingError('invalid_backpressure_body', `expected 8 bytes for backpressure amount, got ${body.byteLength}`);
  }
  const view = Buffer.isBuffer(body) ? body : Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  const val = view.readBigUInt64BE(0);
  return val > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(val);
}

/** Incrementally decodes binary stdio frames from arbitrary stream chunks. */
export class RtcFrameDecoder {
  private readonly chunks: Buffer[] = [];
  private offset = 0;
  private buffered = 0;
  readonly maxPayload: number;

  constructor(maxPayload: number = RTC_MAX_FRAME_PAYLOAD) {
    if (!Number.isInteger(maxPayload) || maxPayload <= 0 || maxPayload > RTC_MAX_FRAME_PAYLOAD) {
      throw new RangeError(`invalid maxPayload ${maxPayload}`);
    }
    this.maxPayload = maxPayload;
  }

  get pendingBytes(): number {
    return this.buffered;
  }

  push(chunk: Uint8Array, onFrame: (frame: RtcStdioFrame) => void): void {
    if (chunk.byteLength === 0) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    this.chunks.push(buf);
    this.buffered += buf.length;

    while (this.buffered >= RTC_LENGTH_PREFIX_SIZE) {
      const totalLen = this.peekU32BE();
      if (totalLen < RTC_HEADER_SIZE) {
        throw new RtcFramingError('frame_too_short', `rtc stdio frame length ${totalLen} < header size ${RTC_HEADER_SIZE}`);
      }
      if (totalLen > RTC_HEADER_SIZE + this.maxPayload) {
        throw new RtcFramingError('frame_too_large', `rtc stdio frame length ${totalLen} exceeds max ${RTC_HEADER_SIZE + this.maxPayload}`);
      }
      const wireLen = RTC_LENGTH_PREFIX_SIZE + totalLen;
      if (this.buffered < wireLen) break;

      this.consume(RTC_LENGTH_PREFIX_SIZE);
      const raw = this.consume(totalLen);
      const type = raw[0]!;
      if (!isValidRtcFrameType(type)) {
        throw new RtcFramingError('unknown_frame_type', `unknown rtc stdio frame type 0x${type.toString(16)}`);
      }
      const lane = raw[1]!;
      if (
        (type === RtcFrameType.Data || type === RtcFrameType.Pause || type === RtcFrameType.Drain || type === RtcFrameType.Credit) &&
        !isValidRtcLaneId(lane)
      ) {
        throw new RtcFramingError('invalid_lane', `invalid rtc lane id ${lane}`);
      }
      const sid = raw.readUInt32BE(2);
      const body = raw.subarray(RTC_HEADER_SIZE);
      onFrame({ type, lane, sid, body });
    }
  }

  private peekU32BE(): number {
    const first = this.chunks[0]!;
    const avail = first.length - this.offset;
    if (avail >= 4) {
      return first.readUInt32BE(this.offset);
    }
    const tmp = Buffer.allocUnsafe(4);
    let copied = 0;
    let idx = 0;
    let pos = this.offset;
    while (copied < 4) {
      const c = this.chunks[idx]!;
      const n = Math.min(4 - copied, c.length - pos);
      c.copy(tmp, copied, pos, pos + n);
      copied += n;
      idx++;
      pos = 0;
    }
    return tmp.readUInt32BE(0);
  }

  private consume(n: number): Buffer {
    if (n === 0) return Buffer.alloc(0);
    const first = this.chunks[0]!;
    const avail = first.length - this.offset;
    if (avail >= n) {
      const out = first.subarray(this.offset, this.offset + n);
      this.offset += n;
      this.buffered -= n;
      if (this.offset === first.length) {
        this.chunks.shift();
        this.offset = 0;
      }
      return out;
    }
    const out = Buffer.allocUnsafe(n);
    let copied = 0;
    while (copied < n) {
      const c = this.chunks[0]!;
      const take = Math.min(n - copied, c.length - this.offset);
      c.copy(out, copied, this.offset, this.offset + take);
      copied += take;
      this.offset += take;
      this.buffered -= take;
      if (this.offset === c.length) {
        this.chunks.shift();
        this.offset = 0;
      }
    }
    return out;
  }
}
