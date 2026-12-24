// Authoritative TypeScript contract for the core Rust N-API addon
// (`native/rust/crates/native-addon/src/lib.rs`, built into `dist/native/native-<platform>.node`).
// Pure TypeScript types and runtime type guards: safe for Bun, Node, and Electron Main.

/** Current native addon ABI version verified at load time. */
export const NATIVE_ABI_VERSION = 2;

// ---------------------------------------------------------------------------
// QUIC (`net-quic`)
// ---------------------------------------------------------------------------

export interface NativeQuicListenOptions {
  readonly bind?: string;
  readonly peerSpkiSha256: string;
  readonly token: string;
  readonly acceptTimeoutMs?: number;
}

export interface NativeQuicDialOptions {
  readonly addr: string;
  readonly peerSpkiSha256: string;
  readonly token: string;
  readonly timeoutMs?: number;
}

export interface NativeQuicStream {
  readonly id: number;
  readonly spliceHandle: number;
  prepareSplice(): void;
  read(maxBytes?: number | null): Promise<Buffer | null>;
  write(data: Uint8Array): Promise<void>;
  finish(): void;
  reset(code?: number | null): void;
}

export interface NativeQuicSession {
  readonly remoteAddr: string;
  readonly isClosed: boolean;
  openStream(): Promise<NativeQuicStream>;
  acceptStream(): Promise<NativeQuicStream>;
  waitClosed(): Promise<string>;
  close(reason?: string | null): void;
}

export interface NativeQuicListenHandle {
  readonly port: number;
  readonly addr: string;
  readonly spkiSha256: string;
  accept(): Promise<NativeQuicSession>;
  close(): void;
}

export interface NativeQuicPeer {
  readonly spkiSha256: string;
  listen(opts: NativeQuicListenOptions): Promise<NativeQuicListenHandle>;
  dial(opts: NativeQuicDialOptions): Promise<NativeQuicSession>;
}

export interface NativeQuicPeerConstructor {
  new (): NativeQuicPeer;
}

// ---------------------------------------------------------------------------
// Yamux (`net-yamux`)
// ---------------------------------------------------------------------------

export interface NativeYamuxConfig {
  readonly maxStreamWindow?: number;
  readonly acceptBacklog?: number;
  readonly keepAliveMs?: number;
  readonly writeTimeoutMs?: number;
  readonly streamOpenTimeoutMs?: number;
  readonly streamCloseTimeoutMs?: number;
}

export interface NativeYamuxStream {
  readonly id: number;
  readonly spliceHandle: number;
  prepareSplice(): void;
  read(maxBytes?: number | null): Promise<Buffer | null>;
  write(data: Uint8Array): Promise<void>;
  growWindow(bytes: number): void;
  finish(): void;
  reset(): void;
}

export interface NativeYamuxSession {
  readonly isClosed: boolean;
  readonly numStreams: number;
  pushWire(chunk: Uint8Array): boolean;
  waitWireWritable(): Promise<void>;
  endWire(): void;
  pullWire(): Promise<Buffer | null>;
  openStream(): Promise<NativeYamuxStream>;
  acceptStream(): Promise<NativeYamuxStream>;
  ping(timeoutMs?: number | null): Promise<number>;
  goAway(): void;
  close(): void;
  waitClosed(): Promise<string | null>;
}

export interface NativeYamuxSessionConstructor {
  new (isClient: boolean, config?: NativeYamuxConfig | null): NativeYamuxSession;
}

// ---------------------------------------------------------------------------
// Hublink L2 / L1 (`net-hublink`)
// ---------------------------------------------------------------------------

export interface NativeVersionRange {
  readonly min: number;
  readonly max: number;
}

export interface NativeHello {
  readonly proto: NativeVersionRange;
  readonly api: NativeVersionRange;
  readonly caps: string[];
  readonly build: string;
}

export interface NativeMuxOptions {
  readonly maxFrameBytes?: number;
  readonly maxMessageBytes?: number;
  readonly initialStreamWindow?: number;
  readonly bulkStreamWindow?: number;
  readonly maxStreamRecvBytes?: number;
  readonly maxSessionRecvBytes?: number;
  readonly maxSessionReassemblyBytes?: number;
  readonly maxConcurrentStreams?: number;
  readonly singlePipeBulkBurst?: number;
}

export interface NativeLaneCounters {
  readonly control: number;
  readonly events: number;
  readonly bulk: number;
}

export interface NativeMuxStats {
  readonly openStreams: number;
  readonly openingStreams: number;
  readonly sessionReassemblyBytes: number;
  readonly sessionRecvBytes: number;
  readonly framesSent: NativeLaneCounters;
  readonly framesRecv: NativeLaneCounters;
}

export interface NativeOpenStreamOptions {
  readonly kind?: string;
  readonly initLane?: string;
  readonly respLane?: string;
  readonly payload?: Uint8Array;
  readonly fin?: boolean;
}

export interface NativeStreamEvent {
  readonly kind: 'message' | 'end' | 'cancelled' | string;
  readonly data?: Buffer;
  readonly aux?: number;
  readonly code?: number;
  readonly reason?: string;
}

export interface NativeHublinkStream {
  readonly id: number;
  readonly kind: string;
  readonly sendLane: string;
  readonly recvLane: string;
  readonly openPayload: Buffer;
  readonly isClosed: boolean;
  readonly recvBufferedBytes: number;
  readonly spliceHandle: number;
  prepareSplice(): void;
  send(data: Uint8Array, fin?: boolean | null, aux?: number | null): Promise<void>;
  trySend(data: Uint8Array, fin?: boolean | null, aux?: number | null): boolean;
  end(): void;
  cancel(code?: number | null, reason?: string | null): void;
  pause(bypassBridgeControl: boolean): void;
  resume(): void;
  cancelIdleWait(): void;
  waitTerminalIfIdle(): Promise<NativeStreamEvent | null>;
  recv(): Promise<NativeStreamEvent | null>;
}

export interface NativeHublinkSession {
  readonly role: string;
  readonly transportKind: string;
  readonly encrypted: boolean;
  readonly mode: string;
  readonly proto: number;
  readonly api: number;
  readonly caps: string[];
  readonly peerBuild: string;
  readonly peerStaticPubKey: Buffer | null;
  readonly deviceId: string | null;
  readonly handshakeHash: Buffer | null;
  readonly verifyKey: string | null;
  readonly isClosed: boolean;
  readonly peerGoaway: string | null;
  stats(): NativeMuxStats;
  openStream(opts?: NativeOpenStreamOptions | null): NativeHublinkStream;
  sendSessionMessage(data: Uint8Array): void;
  ping(payload?: Uint8Array | null, timeoutMs?: number | null): Promise<number>;
  goaway(code?: number | null, reason?: string | null, graceMs?: number | null): void;
  close(reason?: string | null): void;
  nextStream(): Promise<NativeHublinkStream | null>;
  nextSessionMessage(): Promise<Buffer | null>;
  waitClosed(): Promise<string>;
}

// ---------------------------------------------------------------------------
// Stage 2B-2: Synchronous L1-only Stdio Mux
// ---------------------------------------------------------------------------

export interface NativeStdioL1MuxOptions {
  readonly role: 'initiator' | 'responder';
  readonly maxFrameBytes?: number;
  readonly maxMessageBytes?: number;
  readonly initialStreamWindow?: number;
  readonly bulkStreamWindow?: number;
  readonly maxStreamRecvBytes?: number;
  readonly maxSessionRecvBytes?: number;
  readonly maxSessionReassemblyBytes?: number;
  readonly maxConcurrentStreams?: number;
  readonly singlePipeBulkBurst?: number;
}

export interface NativeStdioStreamInfo {
  readonly id: number;
  readonly kind: string;
  readonly sendLane: string;
  readonly recvLane: string;
  readonly openPayload: Buffer;
}

export interface NativeStdioStreamEvent {
  readonly streamId: number;
  readonly event: NativeStreamEvent;
}

export interface NativeStdioBatch {
  readonly outboundWire: Buffer[];
  readonly yieldBulk: boolean;
  readonly sessionMessages: Buffer[];
  readonly newStreams: NativeStdioStreamInfo[];
  readonly streamEvents: NativeStdioStreamEvent[];
  readonly retiredStreamIds: number[];
  readonly closedReason?: string;
}

export interface NativeStdioOpenResult {
  readonly stream: NativeStdioStreamInfo;
  readonly batch: NativeStdioBatch;
}

export interface NativeStdioTrySendResult {
  readonly ok: boolean;
  readonly batch: NativeStdioBatch;
}

export interface NativeStdioL1Mux {
  readonly isClosed: boolean;
  stats(): NativeMuxStats;
  setWritable(writable: boolean): NativeStdioBatch;
  pushWire(chunk: Uint8Array): NativeStdioBatch;
  flushOutbound(): NativeStdioBatch;
  sendSessionMessage(data: Uint8Array): NativeStdioBatch;
  openStream(kind: string, payload: Uint8Array, fin?: boolean | null): NativeStdioOpenResult;
  streamAttach(streamId: number): NativeStdioBatch;
  streamTrySend(streamId: number, data: Uint8Array, fin?: boolean | null, aux?: number | null): NativeStdioTrySendResult;
  streamEnd(streamId: number): NativeStdioBatch;
  streamCancel(streamId: number, code?: number | null, reason?: string | null): NativeStdioBatch;
  streamPause(streamId: number, bypassBridgeControl: boolean): void;
  streamResume(streamId: number): NativeStdioBatch;
  streamIsClosed(streamId: number): boolean;
  streamRecvBufferedBytes(streamId: number): number;
  onTransportClosed(reason?: string | null): NativeStdioBatch;
  close(reason?: string | null): NativeStdioBatch;
}

export interface NativeStdioL1MuxConstructor {
  new (opts: NativeStdioL1MuxOptions): NativeStdioL1Mux;
}

// ---------------------------------------------------------------------------
// WebRTC (`net-rtc`) — Standalone L0 & Fused WebRTC + Noise IK + L1
// ---------------------------------------------------------------------------

export interface NativeRtcIceServer {
  readonly urls: string[];
  readonly username?: string;
  readonly credential?: string;
}

export interface NativeRtcSessionConfig {
  readonly role: 'offerer' | 'answerer';
  readonly iceServers?: NativeRtcIceServer[];
  readonly highWaterMark?: number;
  readonly lowWaterMark?: number;
  readonly maxMessageSize?: number;
  readonly maxMessageCap?: number;
  readonly includeLoopback?: boolean;
  readonly failedGraceMs?: number;
}

export interface NativeRtcSessionDescription {
  readonly type: 'offer' | 'answer';
  readonly sdp: string;
  readonly iceRestart?: boolean;
}

export interface NativeRtcIceCandidate {
  readonly candidate: string;
  readonly sdpMid?: string;
  readonly sdpMLineIndex?: number;
  readonly usernameFragment?: string;
}

export interface NativeRtcEvent {
  readonly op: 'sdp' | 'iceCandidate' | 'state' | 'open' | 'iceRestart' | 'closed' | 'error' | string;
  readonly type?: 'offer' | 'answer';
  readonly sdp?: string;
  readonly iceRestart?: boolean;
  readonly candidate?: string;
  readonly sdpMid?: string;
  readonly sdpMLineIndex?: number;
  readonly usernameFragment?: string;
  readonly connectionState?: string;
  readonly iceConnectionState?: string;
  readonly iceGatheringState?: string;
  readonly maxMessage?: number;
  readonly lanes?: string[];
  readonly phase?: string;
  readonly generation?: number;
  readonly message?: string;
  readonly reason?: string;
  readonly code?: string;
  readonly opRef?: string;
}

export interface NativeRtcLanePacket {
  readonly lane: string;
  readonly payload: Buffer;
}

export interface NativeRtcPeer {
  createOffer(iceRestart?: boolean | null): Promise<NativeRtcSessionDescription>;
  createAnswer(): Promise<NativeRtcSessionDescription>;
  setRemoteDescription(desc: NativeRtcSessionDescription): Promise<void>;
  addIceCandidate(cand: NativeRtcIceCandidate): Promise<void>;
  iceRestart(): Promise<NativeRtcSessionDescription>;
  sendLane(lane: string, data: Uint8Array): Promise<void>;
  close(reason?: string | null): void;
  nextEvent(): Promise<NativeRtcEvent | null>;
  nextData(): Promise<NativeRtcLanePacket | null>;
}

export interface NativeFusedClientOptions {
  readonly hello: NativeHello;
  readonly staticPrivateKey: Uint8Array;
  readonly staticPublicKey: Uint8Array;
  readonly serverStaticPubKey: Uint8Array;
  readonly handshakeTimeoutMs?: number;
  readonly mux?: NativeMuxOptions;
}

export interface NativeFusedServerOptions {
  readonly hello: NativeHello;
  readonly staticPrivateKey: Uint8Array;
  readonly staticPublicKey: Uint8Array;
  readonly handshakeTimeoutMs?: number;
  readonly rejectCloseDelayMs?: number;
  readonly mux?: NativeMuxOptions;
}

export interface NativeFusedRtcClient {
  createOffer(iceRestart?: boolean | null): Promise<NativeRtcSessionDescription>;
  setRemoteDescription(desc: NativeRtcSessionDescription): Promise<void>;
  addIceCandidate(cand: NativeRtcIceCandidate): Promise<void>;
  iceRestart(): Promise<NativeRtcSessionDescription>;
  close(reason?: string | null): void;
  nextEvent(): Promise<NativeRtcEvent | null>;
  waitSession(): Promise<NativeHublinkSession>;
}

export interface NativeDeviceLookupRequest {
  readonly pubkey: Buffer;
  readonly hello: NativeHello;
  resolveOk(deviceId: string): void;
  resolveUnknown(allowPairing: boolean): void;
  resolveRevoked(): void;
  resolveDrop(reason: string): void;
  reject(message: string): void;
}

export interface NativeFusedRtcServer {
  createAnswer(): Promise<NativeRtcSessionDescription>;
  setRemoteDescription(desc: NativeRtcSessionDescription): Promise<void>;
  addIceCandidate(cand: NativeRtcIceCandidate): Promise<void>;
  close(reason?: string | null): void;
  nextEvent(): Promise<NativeRtcEvent | null>;
  nextDeviceLookup(): Promise<NativeDeviceLookupRequest | null>;
  waitSession(): Promise<NativeHublinkSession>;
}

// ---------------------------------------------------------------------------
// Authorized Point-to-Point Byte Splice (`net-splice`)
// ---------------------------------------------------------------------------

export interface NativeSpliceReport {
  readonly outcome: 'closed' | 'cancelled' | string;
  readonly reason?: string;
  readonly aToBBytes: number;
  readonly bToABytes: number;
  readonly aToBChunks: number;
  readonly bToAChunks: number;
}

export interface NativeSpliceSession {
  cancel(): void;
  wait(): Promise<NativeSpliceReport>;
}

// ---------------------------------------------------------------------------
// Top-level NativeAddon contract
// ---------------------------------------------------------------------------

/** Exports of the core native N-API addon. */
export interface NativeAddon {
  /** Minimal liveness probe for cross-runtime addon verification; returns `"pong"`. */
  ping(): string;
  /** Numeric ABI version implemented by this native addon binary. */
  abiVersion(): number;
  readonly NativeQuicPeer: NativeQuicPeerConstructor;
  readonly NativeYamuxSession: NativeYamuxSessionConstructor;
  readonly NativeStdioL1Mux: NativeStdioL1MuxConstructor;
  rtcCreatePeer(cfg: NativeRtcSessionConfig): Promise<NativeRtcPeer>;
  rtcStartFusedClient(rtcCfg: NativeRtcSessionConfig, clientOpts: NativeFusedClientOptions): Promise<NativeFusedRtcClient>;
  rtcStartFusedServer(rtcCfg: NativeRtcSessionConfig, serverOpts: NativeFusedServerOptions): Promise<NativeFusedRtcServer>;
  spliceStreams(handleA: number, handleB: number, initialBToA?: Uint8Array | null, chunkSize?: number | null): NativeSpliceSession;
}

/** Runtime shape check applied immediately after `process.dlopen`. */
export function isNativeAddon(value: unknown): value is NativeAddon {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.ping === 'function' &&
    typeof candidate.abiVersion === 'function' &&
    typeof candidate.NativeQuicPeer === 'function' &&
    typeof candidate.NativeYamuxSession === 'function' &&
    typeof candidate.NativeStdioL1Mux === 'function' &&
    typeof candidate.rtcCreatePeer === 'function' &&
    typeof candidate.rtcStartFusedClient === 'function' &&
    typeof candidate.rtcStartFusedServer === 'function' &&
    typeof candidate.spliceStreams === 'function'
  );
}
