// Authoritative TypeScript contract for the core Rust N-API addon
// (`native/rust/crates/native-addon/src/lib.rs`, built into `dist/native/native-<platform>.node`).
// Pure TypeScript types and runtime type guards: safe for Bun, Node, and Electron Main.

/** Current native addon ABI version verified at load time. */
export const NATIVE_ABI_VERSION = 6;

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

import type { ClientEndpoint } from '../proto/hublink/bridgewire';
export interface NativeHublinkStream extends ClientEndpoint {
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
  attach(): void;
  waitTerminalIfIdle(): Promise<NativeStreamEvent | null>;
  waitReadable(): Promise<boolean>;
  tryRecv(): NativeStreamEvent | null;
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

export interface NativeStdioOutbound {
  readonly outboundWire?: Buffer;
  readonly yieldBulk: boolean;
  readonly retiredStreamIds: number[];
  readonly closedReason?: string;
}

export interface NativeStdioInbound {
  readonly sessionMessages: Buffer[];
  readonly newStreams: NativeStdioStreamInfo[];
  readonly readableStreamIds: number[];
  readonly shouldPauseInbound: boolean;
  readonly closedReason?: string;
}

export interface NativeStdioOpenResult {
  readonly stream: NativeStdioStreamInfo;
  readonly outbound: NativeStdioOutbound;
}

export interface NativeStdioTrySendResult {
  readonly ok: boolean;
  readonly outbound: NativeStdioOutbound;
}

export interface NativeStdioL1Mux {
  readonly isClosed: boolean;
  readonly shouldPauseInbound: boolean;
  stats(): NativeMuxStats;
  setWritable(writable: boolean): NativeStdioOutbound;
  pushWire(chunk: Uint8Array): NativeStdioInbound;
  flushOutbound(): NativeStdioOutbound;
  sendSessionMessage(data: Uint8Array): NativeStdioOutbound;
  openStream(kind: string, payload: Uint8Array, fin?: boolean | null): NativeStdioOpenResult;
  streamAttach(streamId: number): void;
  streamTryRecv(streamId: number): NativeStreamEvent | null;
  streamIsRetired(streamId: number): boolean;
  streamTrySend(streamId: number, data: Uint8Array, fin?: boolean | null, aux?: number | null): NativeStdioTrySendResult;
  streamEnd(streamId: number): NativeStdioOutbound;
  streamCancel(streamId: number, code?: number | null, reason?: string | null): NativeStdioOutbound;
  streamPause(streamId: number, bypassBridgeControl: boolean): void;
  streamResume(streamId: number): void;
  streamIsClosed(streamId: number): boolean;
  streamRecvBufferedBytes(streamId: number): number;
  onTransportClosed(reason?: string | null): NativeStdioOutbound;
  close(reason?: string | null): NativeStdioOutbound;
}

export interface NativeStdioL1MuxConstructor {
  new (opts: NativeStdioL1MuxOptions): NativeStdioL1Mux;
}

// ---------------------------------------------------------------------------
// Wave 4D: Rust NativeHublinkSession L0 Bridges (WSS, SSH, client.sock)
// ---------------------------------------------------------------------------

export interface NativeHublinkMessageBridgeOptions {
  readonly kind: string;
  readonly maxMessage?: number;
  readonly singlePipe?: boolean;
  readonly highWaterMark?: number;
  readonly lowWaterMark?: number;
}

export interface NativeHublinkMessageBridge {
  readonly closeReason: string | null;
  pushInbound(msg: Uint8Array, lane?: string | null): boolean;
  waitInboundWritable(): Promise<void>;
  pullOutbound(): Promise<Buffer[] | null>;
  waitClosed(): Promise<string>;
  close(reason?: string | null): void;
}

export interface NativeTransportProcess {
  readonly pid: number;
  desktop(options: NativeMuxOptions): NativeHublinkSession;
  close(): void;
  diagnostic(): Promise<string | null>;
  stderrTail(): string;
  exited(): Promise<number>;
  relay(maxMessage: number): NativeLink;
  yamux(options: NativeYamuxConfig): NativeYamuxSession;
}

export interface NativeWireLimits {
  maxMessage: number;
  high: number;
  low: number;
  timeoutMs: number;
}

export interface NativeLink {
  readonly remoteAddress: string;
  readonly remotePort: number;
  close(reason: string): void;
  waitClosed(): Promise<string>;
  send(data: Uint8Array): boolean;
  recv(): Promise<{ data?: Buffer; drain: boolean } | null>;
}

export interface NativeSocketRequest {
  readonly relayed: boolean;
  readonly ownerMessage: Buffer | null;
  respond(bytes: Uint8Array): Promise<void>;
  attach(): NativeLink;
  close(): void;
}

export interface NativeSocketListener {
  accept(): Promise<NativeSocketRequest | null>;
  close(): void;
}

export interface NativeWssServer {
  readonly port: number;
  accept(): Promise<NativeLink | null>;
  close(): Promise<void>;
}

export interface NativeDial {
  cancel(): void;
  wss(options: {
    url: string;
    pinned: boolean;
    pin?: Uint8Array;
    roots?: string[];
    serverName?: string;
    ignoreDates: boolean;
    headers: Readonly<Record<string, string>>;
    limits: NativeWireLimits;
  }): Promise<NativeLink>;
}

export interface NativeHublinkByteStreamBridgeOptions {
  readonly kind: string;
  readonly maxMessage?: number;
  readonly initialBytes?: Uint8Array;
  readonly highWaterMark?: number;
  readonly lowWaterMark?: number;
}

export interface NativeHublinkByteStreamBridge {
  readonly closeReason: string | null;
  pushWire(chunk: Uint8Array): boolean;
  waitInboundWritable(): Promise<void>;
  endInbound(): void;
  pullWire(): Promise<Buffer | null>;
  waitClosed(): Promise<string>;
  close(reason?: string | null): void;
}

export interface NativeHublinkClientOptions {
  readonly hello: NativeHello;
  readonly staticPrivateKey: Uint8Array;
  readonly staticPublicKey: Uint8Array;
  readonly serverStaticPubKey: Uint8Array;
  readonly handshakeTimeoutMs?: number;
  readonly mux?: NativeMuxOptions;
}

export interface NativeHublinkServerOptions {
  readonly hello: NativeHello;
  readonly staticPrivateKey: Uint8Array;
  readonly staticPublicKey: Uint8Array;
  readonly handshakeTimeoutMs?: number;
  readonly rejectCloseDelayMs?: number;
  readonly mux?: NativeMuxOptions;
}

export interface NativeHublinkServerAcceptor {
  nextDeviceLookup(): Promise<NativeDeviceLookupRequest | null>;
  waitSession(): Promise<NativeHublinkSession>;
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

export interface NativeStreamReadStats {
  readonly readCount: number;
  readonly totalBytes: number;
  readonly le256B: number;
  readonly le4KB: number;
  readonly le16KB: number;
  readonly le64KB: number;
  readonly gt64KB: number;
  readonly wastedCapBytes: number;
}

export interface NativeLoopbackListener {
  readonly port: number;
  accept(): Promise<NativeSocketHandle | null>;
  close(): void;
}

export interface NativeSocketHandle {
  readonly handle: number;
  close(): void;
}

export interface NativeSpliceReport {
  readonly outcome: 'closed' | 'cancelled' | string;
  readonly reason?: string;
  readonly aToBBytes: number;
  readonly bToABytes: number;
  readonly aToBChunks: number;
  readonly bToAChunks: number;
}

export interface NativeSpliceSession {
  idleMs(): number;
  cancel(): void;
  wait(): Promise<NativeSpliceReport>;
}

// ---------------------------------------------------------------------------
// Machine OS primitives (`machine-sys`)
// ---------------------------------------------------------------------------

export interface NativeOpenNoLinksResult {
  readonly fd: number;
  readonly refusedEverywhere: boolean;
}

export interface NativePeerCred {
  readonly pid: number;
  readonly uid: number;
}

export interface NativeProcParent {
  readonly ppid: number;
  readonly name: string;
}

export interface NativeProcEntry {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
}

export interface NativeEnvEntry {
  readonly key: string;
  readonly value: string;
}

export interface NativeDirEntry {
  readonly name: string;
  readonly kind: 'file' | 'dir' | 'link' | 'other' | 'unknown' | string;
}

export interface NativeDirBatch {
  readonly entries: NativeDirEntry[];
  readonly end: boolean;
}

export interface NativeDirPoolOptions {
  readonly size?: number;
  readonly waitMs?: number;
  readonly idleMs?: number;
}

export interface NativeDirReader {
  open(path: string, follow?: boolean | null, resolved?: boolean | null): Promise<number>;
  read(id: number, max: number, path: string): Promise<NativeDirBatch | null>;
  closeFolder(id: number): Promise<void>;
  end(): Promise<void>;
}

export interface NativeDirReaderConstructor {
  new (): NativeDirReader;
  supported(): boolean;
}

export interface NativeDirPool {
  readonly readers: number;
  list(path: string, max: number): Promise<NativeDirEntry[]>;
}

export interface NativeDirPoolConstructor {
  new (opts?: NativeDirPoolOptions | null): NativeDirPool;
}

// ---------------------------------------------------------------------------
// Machine domain-agnostic I/O primitives (`machine-io`)
// ---------------------------------------------------------------------------

/** unanswered: nothing is known yet (a mount that does not answer). */
export type NativeWatchableFs = 'watchable' | 'unsupported' | 'unanswered';

export interface NativeCancelToken {
  readonly isCancelled: boolean;
  cancel(): void;
  /** Resolves once every thread of the walks started with this token ended. */
  idle(): Promise<void>;
}

export interface NativeCancelTokenConstructor {
  new (): NativeCancelToken;
}

export interface NativeWalkOptions {
  readonly dir: string;
  readonly mode?: 'parallel' | 'bfs' | string;
  readonly respectGitignore?: boolean;
  readonly includeHidden?: boolean;
  readonly allowNames?: string[];
  readonly skipDirs?: string[];
  readonly deferDirs?: string[];
  readonly excludeGlobs?: string[];
  readonly maxDepth?: number;
  readonly maxEntries?: number;
  readonly timeoutMs?: number;
  readonly threads?: number;
  readonly filesOnly?: boolean;
  readonly sort?: boolean;
}

export interface NativeWalkEntry {
  readonly rel: string;
  readonly name: string;
  readonly isDir: boolean;
}

export interface NativeWalkResult {
  readonly entries: NativeWalkEntry[];
  readonly visited: number;
  /** Folders not read, or not wholly, that were still there. */
  readonly unreadable: number;
  readonly truncated: boolean;
  readonly reason?: string;
}

export interface NativeDiskUsageOptions {
  readonly paths: string[];
  readonly maxEntries?: number;
  readonly timeoutMs?: number;
}

export interface NativeDiskUsageItem {
  readonly path: string;
  readonly exists: boolean;
  readonly isDir?: boolean;
  readonly isLink?: boolean;
  readonly size: number;
  readonly mtime: number;
  readonly mode?: number;
  readonly error?: string;
}

export interface NativeDiskUsageResult {
  readonly items: NativeDiskUsageItem[];
  readonly files: number;
  readonly dirs: number;
  readonly links: number;
  readonly others: number;
  readonly size: number;
  readonly disk: number;
  readonly skipped: number;
  readonly unreadable: number;
  readonly partial?: string;
}

export interface NativeCopyTreeOutcome {
  readonly made: boolean;
  readonly errorCode?: string;
  readonly errorErrno?: number;
  readonly errorSyscall?: string;
  readonly errorMessage?: string;
}

export interface NativeDirWatchOptions {
  readonly checkWatchable?: boolean;
  readonly recursive?: boolean;
  readonly settleMs?: number;
}

export interface NativeDirWatchEvent {
  readonly kind: 'change' | 'error' | string;
  readonly name?: string;
  readonly message?: string;
}

export interface NativeDirWatch {
  nextEvent(): Promise<NativeDirWatchEvent | null>;
  close(): void;
}

export interface NativeDirWatchConstructor {
  start(dir: string, opts?: NativeDirWatchOptions | null): NativeDirWatch;
}

export interface NativePrefixProof {
  readonly mode: 'full' | 'sampled' | string;
  readonly off: number;
  readonly sha256: string;
  readonly window?: number;
  readonly anchors?: number;
  readonly identity?: string;
  readonly ctimeNs?: string;
}

export interface NativePrefixOptions {
  readonly maxFullPrefixBytes?: number;
  readonly windowBytes?: number;
  readonly anchors?: number;
  readonly requireNewline?: boolean;
}

export interface NativePrefixHasher {
  update(data: Uint8Array): void;
  digestHex(): string | null;
}

export interface NativePrefixVerifyResult {
  readonly ok: boolean;
  takeHasher(): NativePrefixHasher | null;
}

export interface NativeFileLineReaderOptions {
  readonly fromOff?: number;
  readonly size?: number;
  readonly includeFinal?: boolean;
  readonly maxLineBytes?: number;
  readonly batchLines?: number;
  readonly batchBytes?: number;
  readonly hashPrefix?: boolean;
}

export interface NativeFileLineBatch {
  readonly lines: string[];
  readonly endedOff: number;
  readonly done: boolean;
}

export interface NativeFileChunkBatch {
  readonly text: string;
  readonly endedOff: number;
  readonly done: boolean;
}

export interface NativeFileBytesBatch {
  readonly data: Buffer;
  readonly endedOff: number;
  readonly done: boolean;
}

export interface NativeFileLineReader {
  readonly endedOff: number;
  nextBatch(): Promise<NativeFileLineBatch>;
  nextChunk(): Promise<NativeFileChunkBatch>;
  nextBytes(): Promise<NativeFileBytesBatch>;
  finishHashHex(): string | null;
  close(): void;
}

export interface NativeFileLineReaderConstructor {
  fromFd(fd: number, opts?: NativeFileLineReaderOptions | null, prior?: NativePrefixHasher | null): NativeFileLineReader;
}

export interface NativeGzLineReader {
  nextBatch(): Promise<NativeFileLineBatch>;
  nextChunk(): Promise<NativeFileChunkBatch>;
  nextBytes(): Promise<NativeFileBytesBatch>;
  close(): void;
}

export interface NativeGzLineReaderConstructor {
  fromFd(fd: number, maxLineBytes?: number | null): NativeGzLineReader;
  fromPath(path: string, maxLineBytes?: number | null): NativeGzLineReader;
}

export interface NativeSqliteFingerprint {
  readonly wal: boolean;
  readonly stamp: string;
  readonly size: number;
  readonly mtime: number;
}

export type NativeSqlValue = null | number | bigint | string | Uint8Array;
export type NativeSqlRow = Record<string, NativeSqlValue>;
export type NativeSqlParam = null | number | bigint | string | Uint8Array | boolean;

export type NativeSqlReply =
  | { readonly ok: true; readonly rows?: NativeSqlRow[]; readonly done?: boolean }
  | { readonly ok: false; readonly errcode: number; readonly message?: string };

export interface NativeSqliteReader {
  readonly running: boolean;
  open(target: string, isUri: boolean, timeoutMs: number): Promise<NativeSqlReply>;
  all(sql: string, params: NativeSqlParam[], timeoutMs: number): Promise<NativeSqlReply>;
  query(
    sql: string,
    params: NativeSqlParam[],
    maxRows?: number | null,
    maxBytes?: number | null,
    timeoutMs?: number | null,
  ): Promise<NativeSqlReply>;
  more(timeoutMs: number): Promise<NativeSqlReply>;
  closeDb(timeoutMs: number): Promise<NativeSqlReply>;
  abortWorker(): void;
  close(): void;
}

export interface NativeSqliteReaderConstructor {
  new (): NativeSqliteReader;
}

// ---------------------------------------------------------------------------
// Top-level NativeAddon contract
// ---------------------------------------------------------------------------

/** Exports of the core native N-API addon. */
export interface NativeAddon {
  deviceRegistry(path: string, command: string): string;
  desktopStdio(options: NativeMuxOptions): NativeHublinkSession;
  readonly NativeDial: new () => NativeDial;
  readonly NativeTransportProcess: new (options: {
    executable: string;
    args: readonly string[];
    cwd?: string;
    env: Record<string, string>;
    graceMs?: number;
  }) => NativeTransportProcess;
  /** The local management socket is available only on POSIX. */
  listenHubSocket?(path: string, maxPending: number): Promise<NativeSocketListener>;
  wssListen(options: {
    host: string;
    port: number;
    path: string;
    cert: string;
    key: string;
    maxConnections: number;
    limits: NativeWireLimits;
  }): Promise<NativeWssServer>;
  /** Minimal liveness probe for cross-runtime addon verification; returns `"pong"`. */
  ping(): string;
  /** Numeric ABI version implemented by this native addon binary. */
  abiVersion(): number;
  readonly NativeQuicPeer: NativeQuicPeerConstructor;
  readonly NativeYamuxSession: NativeYamuxSessionConstructor;
  readonly NativeStdioL1Mux: NativeStdioL1MuxConstructor;
  hublinkCreateMessageBridge?(opts: NativeHublinkMessageBridgeOptions): NativeHublinkMessageBridge;
  hublinkCreateByteStreamBridge?(opts: NativeHublinkByteStreamBridgeOptions): NativeHublinkByteStreamBridge;
  hublinkOpenClientOnBridge?(
    bridge: NativeHublinkMessageBridge | NativeHublinkByteStreamBridge | NativeLink,
    clientOpts: NativeHublinkClientOptions,
  ): Promise<NativeHublinkSession>;
  hublinkAcceptServerOnBridge?(
    bridge: NativeHublinkMessageBridge | NativeHublinkByteStreamBridge | NativeLink,
    serverOpts: NativeHublinkServerOptions,
  ): NativeHublinkServerAcceptor;
  rtcCreatePeer(cfg: NativeRtcSessionConfig): Promise<NativeRtcPeer>;
  rtcStartFusedClient(rtcCfg: NativeRtcSessionConfig, clientOpts: NativeFusedClientOptions): Promise<NativeFusedRtcClient>;
  rtcStartFusedServer(rtcCfg: NativeRtcSessionConfig, serverOpts: NativeFusedServerOptions): Promise<NativeFusedRtcServer>;
  listenLoopback(port: number): Promise<NativeLoopbackListener>;
  spliceStreams(
    handleA: number,
    handleB: number,
    initialBToA?: Uint8Array | null,
    chunkSize?: number | null,
    halfCloseTimeoutMs?: number | null,
  ): NativeSpliceSession;
  unixConnectSpliceHandle?(path: string, timeoutMs?: number | null): Promise<NativeSocketHandle>;
  streamReadStats?(): NativeStreamReadStats;
  resetStreamReadStats?(): void;

  // machine-sys
  sysOpenNoLinks(path: string, flags: number, mode?: number | null): NativeOpenNoLinksResult;
  sysOpenDirAt(dirFd: number, dirPath: string, name: string): number;
  sysUnlinkAt(dirFd: number, name: string, removeDir: boolean, errPath?: string | null): void;
  sysRenameNoReplace(from: string, to: string): void;
  sysFlock(fd: number, shared: boolean, nonblocking: boolean): boolean;
  sysFunlock(fd: number): void;
  sysPeerCred(fd: number): NativePeerCred;
  sysSocketPair(): number[];
  sysSendDescriptor(socket: number, fd: number): void;
  sysExecReplace(argv: string[], envEntries: NativeEnvEntry[]): never;
  sysIsWatchableFs(path: string): boolean;
  sysIsWatchableFsAsync(path: string, timeoutMs: number): Promise<NativeWatchableFs>;
  sysDarwinIsWatchableFs(path: string): boolean;
  sysParentOf(pid: number): NativeProcParent | null;
  sysStartOf(pid: number, procRoot?: string | null): number | null;
  sysStartOfAsync(pid: number, procRoot?: string | null): Promise<number | null>;
  sysStartToken(pid: number): string | null;
  sysPgidOf(pid: number): number | null;
  sysTpgidOf(pid: number): number | null;
  sysProcessGroup(pgid: number, max: number): NativeProcEntry[] | null;
  sysProcessGroupAsync(pgid: number, max: number): Promise<NativeProcEntry[] | null>;
  sysListProcsAsync(procRoot?: string | null, maxProcs?: number | null): Promise<NativeProcEntry[]>;
  sysOpenFilesOf(pid: number, maxFds: number, procRoot?: string | null): string[] | null;
  sysOpenFilesOfAsync(pid: number, maxFds: number, procRoot?: string | null): Promise<string[] | null>;
  sysCwdOf(pid: number, procRoot?: string | null): string | null;
  sysEnvironOf(pid: number, maxBytes: number, allowlist?: string[] | null, procRoot?: string | null): NativeEnvEntry[] | null;
  sysEnvironOfAsync(pid: number, maxBytes: number, allowlist?: string[] | null, procRoot?: string | null): Promise<NativeEnvEntry[] | null>;
  sysArgvOf(pid: number, maxBytes?: number | null, procRoot?: string | null): string[] | null;
  readonly NativeDirReader: NativeDirReaderConstructor;
  readonly NativeDirPool: NativeDirPoolConstructor;

  // machine-io
  readonly NativeCancelToken: NativeCancelTokenConstructor;
  ioWalkDir(opts: NativeWalkOptions, cancel?: NativeCancelToken | null): Promise<NativeWalkResult>;
  ioMeasureDiskUsage(opts: NativeDiskUsageOptions, cancel?: NativeCancelToken | null): Promise<NativeDiskUsageResult>;
  ioRemoveTree(path: string, cancel?: NativeCancelToken | null): Promise<void>;
  ioCopyDescriptors(src: number, dst: number, length: number): Promise<void>;
  ioCopyFile(src: string, dst: string, mode: number, cancel?: NativeCancelToken | null): Promise<void>;
  ioCopyTree(src: string, dst: string, cancel?: NativeCancelToken | null): Promise<NativeCopyTreeOutcome>;
  ioMoveNoReplace(src: string, dst: string, cancel?: NativeCancelToken | null): Promise<void>;
  readonly NativeDirWatch: NativeDirWatchConstructor;
  ioVerifyFilePrefixFd(
    fd: number,
    off: number,
    proof: NativePrefixProof,
    requireNewline: boolean,
    checkStat: boolean,
    cancel?: NativeCancelToken | null,
  ): Promise<NativePrefixVerifyResult>;
  ioVerifyFilePrefixFdSync(
    fd: number,
    off: number,
    proof: NativePrefixProof,
    requireNewline: boolean,
    checkStat: boolean,
  ): NativePrefixVerifyResult;
  ioVerifyFilePrefixPath(
    path: string,
    off: number,
    proof: NativePrefixProof,
    requireNewline: boolean,
    cancel?: NativeCancelToken | null,
  ): Promise<boolean>;
  ioComputeFilePrefixFd(
    fd: number,
    off: number,
    opts?: NativePrefixOptions | null,
    cancel?: NativeCancelToken | null,
  ): Promise<NativePrefixProof | null>;
  ioComputeFilePrefixFdSync(fd: number, off: number, opts?: NativePrefixOptions | null): NativePrefixProof | null;
  ioAdvanceFilePrefixFd(
    fd: number,
    fromOff: number,
    toOff: number,
    prior?: NativePrefixHasher | null,
    opts?: NativePrefixOptions | null,
    cancel?: NativeCancelToken | null,
  ): Promise<NativePrefixProof | null>;
  ioAdvanceFilePrefixFdSync(
    fd: number,
    fromOff: number,
    toOff: number,
    prior?: NativePrefixHasher | null,
    opts?: NativePrefixOptions | null,
  ): NativePrefixProof | null;
  ioMutableFileStamp(path: string, maxBytes: number, uid?: number | null): Promise<string>;
  readonly NativeFileLineReader: NativeFileLineReaderConstructor;
  readonly NativeGzLineReader: NativeGzLineReaderConstructor;
  ioSqliteFingerprint(path: string, uid?: number | null): Promise<NativeSqliteFingerprint>;
  readonly NativeSqliteReader: NativeSqliteReaderConstructor;
  ioSqliteReadOnlyQuery(
    target: string,
    isUri: boolean,
    sql: string,
    params: NativeSqlParam[],
    timeoutMs?: number | null,
  ): Promise<NativeSqlReply>;
}

/** Runtime shape check applied immediately after `process.dlopen`. */
export function isNativeAddon(value: unknown): value is NativeAddon {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.ping === 'function' &&
    typeof candidate.abiVersion === 'function' &&
    typeof candidate.NativeDial === 'function' &&
    typeof candidate.NativeTransportProcess === 'function' &&
    typeof candidate.sysSendDescriptor === 'function' &&
    typeof candidate.desktopStdio === 'function' &&
    typeof candidate.wssListen === 'function' &&
    typeof candidate.NativeQuicPeer === 'function' &&
    typeof candidate.NativeYamuxSession === 'function' &&
    typeof candidate.NativeStdioL1Mux === 'function' &&
    typeof candidate.rtcCreatePeer === 'function' &&
    typeof candidate.rtcStartFusedClient === 'function' &&
    typeof candidate.rtcStartFusedServer === 'function' &&
    typeof candidate.listenLoopback === 'function' &&
    typeof candidate.spliceStreams === 'function' &&
    typeof candidate.sysOpenNoLinks === 'function' &&
    typeof candidate.NativeDirReader === 'function' &&
    typeof candidate.NativeDirPool === 'function' &&
    typeof candidate.ioWalkDir === 'function' &&
    typeof candidate.ioMeasureDiskUsage === 'function' &&
    typeof candidate.NativeDirWatch === 'function' &&
    typeof candidate.deviceRegistry === 'function' &&
    typeof candidate.NativeSqliteReader === 'function'
  );
}
