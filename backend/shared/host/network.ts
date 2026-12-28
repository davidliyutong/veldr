import type { NativeSpliceHandoff } from '../proto/mux.ts';
import type { ActivationId } from '../../../packages/hub-contract/src/plugins.ts';
import type { LiveViewer, ViewerEvent, ViewerReply } from './viewer.ts';
import type { AttachParams } from '../proto/hc/types.ts';
import type { BodyTransfer } from '../proto/hublink/bridge/transfer.ts';
import type { MachineCommand, MachineEvent, MachineResponse, TransferProgress } from './machine-network.ts';
// A workspace receives application messages only. Session ids are issued
// by the outer service. A stream id has meaning only within its session.
import { RpcError, type Method, type Reply, type RpcPeer } from '../../../packages/services/src/rpc.ts';
import type {
  NativeWireLimits,
  NativeRtcSessionConfig,
  NativeRtcSessionDescription,
  NativeRtcIceCandidate,
  NativeRtcEvent,
} from '../native/types.ts';
import { MAX_MESSAGE } from '../proto/hublink/bridgewire.ts';
import { CancelCode, type CancelCodeValue, type StreamKind } from '../proto/hublink/frame.ts';
import type { Hello } from '../proto/hublink/hello.ts';
import type { MuxLike, MuxStats, MuxStream, StreamSendOptions } from '../proto/hublink/mux.ts';
import { acceptNativeStream, NativeStreamEvents, type NativeMuxCallbacks } from '../proto/hublink/nativeSession.ts';
import type { DeviceLookupResult, HublinkSession, LookupDevice, ServerSessionOptions } from '../proto/hublink/session.ts';
import type { ServiceRtc } from '../proto/hublink/rtcSession.ts';
import type { LaneClass } from '../proto/hublink/transport.ts';

// A WebSocket message can exceed the private RPC frame. A stream has
// only one writer and returns credit for each ordered fragment.
const FRAGMENT = 512 << 10;
type Part = { offset: number; total: number };
type Target = { session: number; stream: number };
type Listen =
  | { op: 'socket'; path: string; limit: number }
  | { op: 'wss'; host: string; port: number; path: string; key: string; cert: string; maxConnections: number; limits: NativeWireLimits };
type Admission = {
  hello: Hello;
  handshakeTimeoutMs?: number;
  maxStreamRecvBytes?: number;
  maxSessionRecvBytes?: number;
  maxSessionReassemblyBytes?: number;
  maxConcurrentStreams?: number;
};
type RtcCommand =
  | { op: 'publish'; url?: string }
  | { op: 'start'; options: NativeRtcSessionConfig; config: Admission; remote?: string }
  | ({ session: number } & (
      | { op: 'wait' | 'answer' | 'event' }
      | { op: 'close'; reason: string }
      | { op: 'remote'; description: NativeRtcSessionDescription }
      | { op: 'ice'; candidate: Omit<NativeRtcIceCandidate, 'sdpMLineIndex'> & { sdpMlineIndex?: number } }
    ));
type RtcReply = { sessions?: SavedSession[] } | Admitted | NativeRtcEvent | NativeRtcSessionDescription | number | null;
function admission(options: ServerSessionOptions): Admission {
  const hooks = options.mux ?? {};
  return {
    hello: options.hello,
    handshakeTimeoutMs: options.handshakeTimeoutMs,
    maxStreamRecvBytes: hooks.maxStreamRecvBytes,
    maxSessionRecvBytes: hooks.maxSessionRecvBytes,
    maxSessionReassemblyBytes: hooks.maxSessionReassemblyBytes,
    maxConcurrentStreams: hooks.maxConcurrentStreams,
  };
}
type Command =
  | ({ listener: number } & Listen)
  | { op: 'stop'; listener: number }
  | { op: 'desktop'; maxMessage: number }
  | { op: 'accept'; session: number; config: Admission }
  | { op: 'revoke'; device: string; graceMs: number }
  | { op: 'message'; session: number }
  | { op: 'ping'; session: number; timeoutMs: number }
  | { op: 'goaway'; session: number; code: number; reason: string; graceMs: number }
  | { op: 'close'; session: number; reason: string }
  | (Target &
      (
        | { op: 'attach'; discard: boolean }
        | { op: 'end' | 'resume' }
        | { op: 'cancel'; code: number; reason: string }
        | { op: 'pause'; bypass: boolean }
        | { op: 'send'; fin: boolean; aux: number; part?: Part }
      ));

type Open = Target & { op: 'open'; viewers?: LiveViewer[]; stats: MuxStats; kind: StreamKind; sendLane: LaneClass; recvLane: LaneClass };
type Frame = Target & ({ op: 'data'; aux: number; part?: Part } | { op: 'end' } | { op: 'cancel'; code: CancelCodeValue; reason: string });
type Event =
  | { op: 'owner'; listener: number }
  | { op: 'offer'; listener: number; session: number; remote: string | null; relayed: boolean }
  | { op: 'lookup'; session: number; hello: Hello }
  | { op: 'message'; session: number }
  | { op: 'close'; session: number; reason: string }
  | Open
  | Frame;
type Admitted = Pick<HublinkSession, 'peerBuild' | 'mode' | 'transportKind' | 'proto' | 'api' | 'caps'> & {
  serverKey: number[];
  deviceId: string | null;
  handshakeHash: number[] | null;
  peerStaticPubKey: number[] | null;
  verifyKey: string | null;
};
interface Callbacks {
  accept(connection: ServiceConnection, relayed: boolean, remote?: string): Promise<void>;
  owner?(message: Buffer): Promise<Uint8Array>;
}

type SavedMachine = { identity: string; machine: number; kind: 'yamux' | 'quic' };
type SavedSession = { id: number; identity: Admitted; remote: string | null; relayed: boolean };
export type RouteEndpoint = { kind: 'route'; method: string; path: string } | { kind: 'forward' };
type ActionEndpoint = { kind: 'agent' | 'event'; name: string };
type Catalog = { binding: ActivationId } & (
  | { op: 'register'; digest?: string; endpoints: (RouteEndpoint | ActionEndpoint)[] }
  | { op: 'withdraw' }
  | { op: 'dispatch'; endpoint: ActionEndpoint }
  | (Target & { op: 'grant'; endpoint: RouteEndpoint })
);
type LocalCommand =
  | { op: 'bind'; binding: ActivationId; port: number; limit: number }
  | { op: 'resolve'; listener: number; ticket: number; channel?: number }
  | { op: 'close'; listener: number };
interface LocalCallbacks {
  dial(): Promise<NativeSpliceHandoff | null>;
  update(connections: number, idleMs: number): void;
  failed(error: Error): void;
}
export interface BoundLoopback {
  local: number;
  attach(handlers: LocalCallbacks): void;
  close(): void;
}
export type HostControl = {
  loopback: Method<LocalCommand, { listener: number; port: number } | null>;
  catalog: Method<Catalog, null>;
  claim: Method<{ instance: string; files: string[]; database: string; host: string }, { highest: number; machines: SavedMachine[] }>;
  ready: Method<null, null>;
  stdout: Method<null, null>;
  rtc: Method<RtcCommand, RtcReply>;
  machine: Method<MachineCommand, MachineResponse>;
  net: Method<Command, Admitted | { port: number; sessions?: SavedSession[] } | number | null>;
};
export type WorkspaceControl = { network: Method<Event, DeviceLookupResult | null> };
export type Supervisor = RpcPeer<HostControl, WorkspaceControl, never, MachineEvent>;
export let network: ServiceNetwork | undefined;
export function bindNetwork(peer: Supervisor) {
  network = new ServiceNetwork(peer);
}

export class ServiceConnection {
  private state: 'pending' | 'accepting' | 'closed' = 'pending';
  private readonly owner: ServiceNetwork;
  private readonly id: number;
  private readonly saved?: Admitted;
  constructor(owner: ServiceNetwork, id: number, saved?: Admitted) {
    this.owner = owner;
    this.id = id;
    this.saved = saved;
  }
  async accept(options: ServerSessionOptions): Promise<HublinkSession> {
    if (this.state !== 'pending') throw Error('connection unavailable');
    this.state = 'accepting';
    return this.owner.accept(this.id, options, this.saved);
  }
  // The enclosing offer returns to Rust and retires an unused wire.
  close(_reason: string) {
    this.state = 'closed';
  }
}

class ServiceNetwork {
  private next = 0;
  private readonly dormant = new Map<string, SavedMachine | undefined>();
  remember({ highest, machines }: { highest: number; machines: SavedMachine[] }) {
    this.next = highest;
    for (const m of machines) {
      // During a hand-off there can be two live transports for one spec.
      // Neither is a safe choice without a unique owner.
      if (m.identity) this.dormant.set(m.identity, this.dormant.has(m.identity) ? undefined : m);
    }
  }
  retained(identity: string) {
    return !!this.dormant.get(identity);
  }
  take(identity: string) {
    const machine = this.dormant.get(identity);
    if (machine) this.dormant.delete(identity);
    return machine;
  }
  async catalog(command: Catalog) {
    await this.peer.call('catalog', command);
  }
  ready() {
    return this.peer.call('ready', null);
  }

  private readonly machines = new Map<number, (event: Extract<MachineEvent, { machine: number }>) => void>();
  registerMachine(handler: (event: Extract<MachineEvent, { machine: number }>) => void, id = ++this.next) {
    this.machines.set(id, handler);
    return id;
  }
  forgetMachine(machine: number) {
    this.machines.delete(machine);
  }
  private readonly progress = new Map<number, TransferProgress>();
  private readonly viewers = new Map<number, (event: ViewerEvent) => void>();
  observe(view: number, handler: (event: ViewerEvent) => void) {
    this.viewers.set(view, handler);
  }
  unobserve(view: number) {
    this.viewers.delete(view);
  }
  private readonly loopbacks = new Map<number, LocalCallbacks>();
  private readonly closingPorts = new Map<number, Promise<void>>();
  async bindLoopback(binding: ActivationId, port: number, limit: number): Promise<BoundLoopback> {
    const prior = this.closingPorts.get(port);
    if (prior) await prior;
    const { value } = await this.peer.call('loopback', { op: 'bind', binding, port, limit }).catch((error) => {
      if (error instanceof RpcError && error.message === 'EADDRINUSE') throw Object.assign(error, { code: 'EADDRINUSE' });
      throw error;
    });
    if (!value) throw Error('loopback listener unavailable');
    const { listener } = value;
    return {
      local: value.port,
      attach: (handlers) => this.loopbacks.set(listener, handlers),
      close: () => {
        this.loopbacks.delete(listener);
        const closing = this.peer.call('loopback', { op: 'close', listener }).then(
          () => {},
          (error) => this.checkRelease(error),
        );
        this.closingPorts.set(value.port, closing);
        void closing.finally(() => {
          if (this.closingPorts.get(value.port) === closing) this.closingPorts.delete(value.port);
        });
      },
    };
  }
  private async routeLocal(listener: number, ticket: number, callbacks?: LocalCallbacks) {
    let target = await callbacks?.dial().catch(() => null);
    if (target && (target.owner !== 'service' || target.initialReadBytes?.length || this.loopbacks.get(listener) !== callbacks)) {
      target.abort?.();
      target = null;
    }
    try {
      await this.peer.call('loopback', { op: 'resolve', listener, ticket, channel: target?.handle });
    } catch (error) {
      target?.abort?.();
      this.checkRelease(error);
    }
  }
  event(event: MachineEvent) {
    if (event.op === 'listenerFailed') {
      this.loopbacks.get(event.listener)?.failed(Error('accept failed'));
      return;
    }
    if (event.op === 'loopback') {
      const callbacks = this.loopbacks.get(event.listener);
      callbacks?.update(event.connections, event.ticket === null ? event.idleMs : 0);
      if (event.ticket !== null) void this.routeLocal(event.listener, event.ticket, callbacks);
      return;
    }
    if (event.op === 'typed' || event.op === 'viewClosed') {
      this.viewers.get(event.view)?.(event);
      return;
    }
    if (event.op === 'progress') {
      const progress = this.progress.get(event.channel);
      if (event.done) progress?.onSent?.();
      else progress?.onProgress?.(event.sent);
    } else this.machines.get(event.machine)?.(event);
  }
  async download(target: Target, channel: number, length: number | undefined, signal: AbortSignal, onProgress: (sent: number) => void) {
    this.progress.set(channel, { onProgress });
    try {
      await this.machine({ op: 'download', ...target, channel, length }, undefined, signal);
    } finally {
      this.progress.delete(channel);
    }
  }
  async copy(channel: number, destination: number, length: number, limit: number, opts: TransferProgress & { signal?: AbortSignal }) {
    this.progress.set(channel, opts);
    try {
      return await this.machine({ op: 'copy', channel, destination, length, limit }, undefined, opts.signal);
    } finally {
      this.progress.delete(channel);
    }
  }
  async machine(command: MachineCommand, bytes?: Uint8Array, signal?: AbortSignal) {
    try {
      return await this.peer.call('machine', command, { bytes, signal });
    } catch (error) {
      if (command.op === 'close' || command.op === 'reset' || command.op === 'controlView') this.checkRelease(error);
      throw error;
    }
  }
  private checkRelease(error: unknown) {
    // Retire this generation if a cleanup command cannot even be queued.
    if (error instanceof RpcError && (error.message === 'rpc_busy' || error.message === 'rpc_overflow')) this.peer.close();
  }
  releaseChannel(channel: number) {
    void this.machine({ op: 'reset', channel }).catch(() => {});
  }
  private readonly listeners = new Map<number, Callbacks>();
  private readonly sessions = new Map<number, ServiceMux>();
  private readonly lookup = new Map<number, LookupDevice>();

  private readonly peer: Supervisor;
  constructor(peer: Supervisor) {
    this.peer = peer;
  }
  async send(command: Command, bytes?: Uint8Array) {
    try {
      return (await this.peer.call('net', command, { bytes })).value;
    } catch (error) {
      if (command.op === 'close' || command.op === 'cancel' || command.op === 'end' || command.op === 'stop') this.checkRelease(error);
      throw error;
    }
  }
  private restore(callbacks: Callbacks, reply: RtcReply | { port: number; sessions?: SavedSession[] }) {
    if (reply && typeof reply === 'object' && 'sessions' in reply) {
      for (const saved of reply.sessions ?? []) {
        // Admission can wait for hub.ready, which itself follows listener setup.
        void callbacks
          .accept(new ServiceConnection(this, saved.id, saved.identity), saved.relayed, saved.remote ?? undefined)
          .catch(() => {})
          .finally(() => {
            if (!this.sessions.has(saved.id)) void this.send({ op: 'close', session: saved.id, reason: 'not_admitted' }).catch(() => {});
          });
      }
    }
  }
  private async signal(command: RtcCommand, bytes?: Uint8Array) {
    return (await this.peer.call('rtc', command, { bytes })).value;
  }
  async publishRtc(url: string | undefined, accept: Callbacks['accept']) {
    this.restore({ accept }, await this.signal({ op: 'publish', url }));
  }
  async rtc(options: NativeRtcSessionConfig, server: ServerSessionOptions, remote?: string): Promise<ServiceRtc> {
    const session = await this.signal({ op: 'start', options, config: admission(server), remote }, server.staticKeyPair.privateKey);
    if (typeof session !== 'number') throw Error('rtc unavailable');
    const signal = this.signal.bind(this);
    return {
      connect: (hooks) => this.accept(session, { ...server, mux: { ...server.mux, ...hooks } }, undefined, true),
      createAnswer: async () => (await this.signal({ op: 'answer', session })) as NativeRtcSessionDescription,
      async setRemoteDescription(description) {
        await signal({ op: 'remote', description, session });
      },
      async addIceCandidate({ sdpMLineIndex, ...rest }) {
        await signal({ op: 'ice', session, candidate: { ...rest, sdpMlineIndex: sdpMLineIndex } });
      },
      close: (reason) => {
        void this.signal({ op: 'close', session, reason: reason ?? 'closed' }).catch(() => {});
      },
      nextEvent: async () => (await this.signal({ op: 'event', session })) as NativeRtcEvent | null,
    };
  }
  async listen(settings: Listen, callbacks: Callbacks) {
    const listener = settings.op === 'socket' ? 1 : 2;
    this.listeners.set(listener, callbacks);
    try {
      const reply = await this.send({ ...settings, listener });
      const port = reply && typeof reply === 'object' && 'port' in reply ? reply.port : 0;
      this.restore(callbacks, reply);
      return {
        port,
        close: async () => {
          if (this.listeners.delete(listener)) await this.send({ op: 'stop', listener });
        },
      };
    } catch (error) {
      this.listeners.delete(listener);
      throw error;
    }
  }
  revoke(device: string, graceMs: number) {
    void this.send({ op: 'revoke', device, graceMs }).catch(() => this.peer.close());
  }
  desktop(maxMessage: number, callbacks: NativeMuxCallbacks) {
    const mux = new ServiceMux(this, 0, callbacks);
    this.sessions.set(0, mux);
    void this.send({ op: 'desktop', maxMessage }).catch((error) => mux.finish(String(error)));
    return mux;
  }
  async accept(session: number, options: ServerSessionOptions, saved?: Admitted, rtc = false): Promise<HublinkSession> {
    const hooks = options.mux ?? {};
    this.lookup.set(session, options.lookupDevice);
    const mux = new ServiceMux(this, session, hooks, !rtc && saved?.transportKind !== 'rtc');
    this.sessions.set(session, mux);
    try {
      if (saved) {
        if (!saved.peerStaticPubKey || !Buffer.from(saved.serverKey).equals(options.staticKeyPair.publicKey))
          throw Error('identity changed');
        const verified = await options.lookupDevice(Uint8Array.from(saved.peerStaticPubKey), options.hello);
        if (verified.status !== 'ok' || saved.deviceId !== verified.deviceId) throw Error('device revoked');
      }
      const result =
        saved ??
        (rtc
          ? await this.signal({ op: 'wait', session })
          : await this.send({ op: 'accept', session, config: admission(options) }, options.staticKeyPair.privateKey));
      if (!result || typeof result !== 'object' || !('mode' in result)) throw Error('invalid admission');
      const { serverKey: _, peerStaticPubKey, handshakeHash, deviceId, verifyKey, ...meta } = result;
      return {
        ...meta,
        role: 'responder',
        encrypted: true,
        ...(deviceId ? { deviceId } : {}),
        ...(verifyKey ? { verifyKey } : {}),
        ...(peerStaticPubKey ? { peerStaticPubKey: Uint8Array.from(peerStaticPubKey) } : {}),
        ...(handshakeHash ? { handshakeHash: Uint8Array.from(handshakeHash) } : {}),
        mux,
        openStream: () => mux.openStream(),
        ping: (data, timeout) => mux.ping(data, timeout),
        close: (reason) => mux.close(reason),
      };
    } catch (e) {
      this.sessions.delete(session);
      throw e;
    } finally {
      this.lookup.delete(session);
    }
  }

  async receive(message: Event, bytes: Uint8Array): Promise<Reply<DeviceLookupResult | null>> {
    if (message.op === 'owner') {
      const owner = this.listeners.get(message.listener)?.owner;
      if (!owner) throw Error('no owner');
      return { value: null, bytes: await owner(Buffer.from(bytes)) };
    }
    if (message.op === 'offer') {
      const callback = this.listeners.get(message.listener);
      if (callback) await callback.accept(new ServiceConnection(this, message.session), message.relayed, message.remote ?? undefined);
    } else if (message.op === 'lookup') {
      const find = this.lookup.get(message.session);
      if (!find) throw Error('stale lookup');
      return { value: await find(bytes, message.hello) };
    } else {
      const mux = this.sessions.get(message.session);
      if (message.op === 'close') {
        this.sessions.delete(message.session);
        mux?.finish(message.reason);
      } else {
        if (!mux) throw Error('unknown session');
        mux.receive(message, bytes);
      }
    }
    return { value: null };
  }
}

class ServiceMux implements MuxLike {
  readonly singlePipe: boolean;
  readonly peerGoaway = undefined;
  closed = false;
  private snapshot?: MuxStats;
  queued = 0;
  assembling = 0;
  readonly streams = new Map<number, ServiceStream>();
  readonly owner: ServiceNetwork;
  readonly session: number;
  private readonly hooks: NativeMuxCallbacks;
  constructor(owner: ServiceNetwork, session: number, hooks: NativeMuxCallbacks, singlePipe = true) {
    this.singlePipe = singlePipe;
    this.owner = owner;
    this.session = session;
    this.hooks = hooks;
  }

  receive(event: Open | Frame | { op: 'message' }, bytes: Uint8Array) {
    if (this.closed) throw Error('closed');
    if (event.op === 'message') this.hooks.onSessionMessage?.(bytes);
    else if (event.op === 'open') {
      this.snapshot = event.stats;
      const stream = new ServiceStream(this, event, bytes);
      this.streams.set(stream.id, stream);
      acceptNativeStream(stream, this.hooks.onStream);
    } else this.streams.get(event.stream)?.receive(event, bytes);
  }
  stats(): MuxStats {
    if (this.snapshot) return { ...this.snapshot, openStreams: this.streams.size };
    return {
      openStreams: 0,
      openingStreams: 0,
      sessionRecvBytes: 0,
      sessionReassemblyBytes: 0,
      framesSent: { control: 0, events: 0, bulk: 0 },
      framesRecv: { control: 0, events: 0, bulk: 0 },
    };
  }
  // This side exclusively serves inbound workbench streams.
  openStream(): never {
    throw Error('only a client can open a request');
  }
  sendSessionMessage(bytes: Uint8Array) {
    void this.owner.send({ op: 'message', session: this.session }, bytes).catch(() => this.close('message_failed'));
  }
  async ping(data?: Uint8Array, timeoutMs = 10000) {
    return (await this.owner.send({ op: 'ping', session: this.session, timeoutMs }, data)) as number;
  }
  goaway(code = 0, reason = '', graceMs = 0) {
    void this.owner.send({ op: 'goaway', session: this.session, code, reason, graceMs }).catch(() => this.close(reason));
  }
  close(reason = 'closed') {
    if (this.closed) return;
    void this.owner.send({ op: 'close', session: this.session, reason }).catch(() => this.finish(reason));
  }
  finish(reason: string) {
    if (this.closed) return;
    this.closed = true;
    for (const stream of this.streams.values()) stream.lost(reason);
    this.streams.clear();
    this.hooks.onClose?.(reason);
  }
}

export class ServiceStream implements MuxStream {
  readonly id: number;
  readonly kind: StreamKind;
  readonly sendLane: LaneClass;
  readonly recvLane: LaneClass;
  readonly recvBufferedBytes = 0;
  private readonly target: Target;
  private readonly events = new NativeStreamEvents(this);
  private reader: 'idle' | 'reserved' | 'workspace' | 'native' = 'idle';
  private local = false;
  private remote = false;
  private queued = 0;
  private partial?: { buffer: Buffer; offset: number; aux: number };
  private writes = Promise.resolve();
  private readonly mux: ServiceMux;
  readonly viewers?: LiveViewer[];
  readonly openPayload: Uint8Array;
  constructor(mux: ServiceMux, open: Open, openPayload: Uint8Array) {
    this.mux = mux;
    this.openPayload = openPayload;
    this.viewers = open.viewers;
    if (open.viewers) this.reader = 'workspace';
    this.id = open.stream;
    this.kind = open.kind;
    this.sendLane = open.sendLane;
    this.recvLane = open.recvLane;
    this.target = { session: open.session, stream: open.stream };
  }
  grant(binding: ActivationId, endpoint: RouteEndpoint) {
    return this.mux.owner.catalog({ op: 'grant', ...this.target, binding, endpoint });
  }
  flushed() {
    return this.writes;
  }
  async attachViewer(channel: number, viewer: number, machineKey: string, params: AttachParams, signal: AbortSignal) {
    if (this.closed || this.kind !== 'channel') throw Error('channel closed');
    const { value } = await this.mux.owner.machine(
      { op: 'attachView', ...this.target, channel, viewer, machineKey, params },
      undefined,
      signal,
    );
    return value as ViewerReply;
  }
  async spliceMachine(channel: number, signal: AbortSignal) {
    if (this.reader !== 'idle' || this.closed) throw Error('stream is busy');
    this.reader = 'native';
    try {
      await this.mux.owner.machine({ op: 'forward', ...this.target, channel }, undefined, signal);
    } finally {
      this.releasePartial();
      this.local = this.remote = true;
      this.done();
    }
  }
  get closed() {
    return this.mux.closed || (this.local && this.remote);
  }
  private done() {
    if (this.closed) this.mux.streams.delete(this.id);
  }
  private releasePartial() {
    if (!this.partial) return;
    this.mux.assembling -= this.partial.buffer.length;
    this.partial = undefined;
  }
  receive(event: Frame, bytes: Uint8Array) {
    if (event.op === 'data' && event.part) {
      const { offset, total } = event.part;
      if (
        !this.partial &&
        offset === 0 &&
        Number.isSafeInteger(total) &&
        total > 0 &&
        total <= MAX_MESSAGE &&
        this.mux.assembling + total <= 2 * MAX_MESSAGE
      ) {
        this.partial = { buffer: Buffer.allocUnsafe(total), offset, aux: event.aux };
        this.mux.assembling += total;
      }
      const part = this.partial;
      if (
        !part ||
        part.aux !== event.aux ||
        part.offset !== offset ||
        part.buffer.length !== total ||
        !bytes.length ||
        bytes.length > total - offset
      ) {
        this.cancel(CancelCode.OVERFLOW, 'invalid message fragment');
        return;
      }
      part.buffer.set(bytes, offset);
      part.offset += bytes.length;
      if (part.offset === total) {
        this.releasePartial();
        this.events.deliver({ kind: 'message', aux: event.aux, data: part.buffer });
      }
    } else if (this.partial && event.op !== 'cancel') this.cancel(CancelCode.OVERFLOW, 'incomplete message');
    else if (event.op === 'data')
      this.events.deliver({ kind: 'message', aux: event.aux, data: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) });
    else if (event.op === 'end') {
      this.remote = true;
      this.events.deliver({ kind: 'end' });
      this.done();
    } else this.lost(event.reason, event.code);
  }
  lost(reason: string, code: CancelCodeValue = CancelCode.CANCELLED) {
    this.local = this.remote = true;
    this.events.deliver({ kind: 'cancelled', code, reason });
    this.done();
  }
  private command(op: Command) {
    void this.mux.owner.send(op).catch(() => this.lost('stream_closed'));
  }
  onMessage(fn: (msg: Uint8Array, aux: number) => void) {
    this.events.onMessage(fn);
    if (this.reader === 'idle') this.attach();
  }
  private attach(discard = false) {
    this.reader = 'workspace';
    this.command({ ...this.target, op: 'attach', discard });
  }
  reserveBody(): BodyTransfer {
    if (this.reader !== 'idle') throw Error('reader already selected');
    this.reader = 'reserved';
    const select = async () => {
      if (this.reader !== 'reserved' || this.closed) throw Error('reader already selected');
      this.reader = 'native';
      // Send the initial credit or the response head before any body.
      await this.writes;
      if (this.events.cancelled) throw Error('stream cancelled');
    };
    return {
      workspace: (discard) => {
        if (this.reader === 'reserved') this.attach(discard);
      },
      upload: async (channel, limit, declared, signal) => {
        await select();
        const reply = await this.mux.owner.machine({ op: 'upload', ...this.target, channel, limit, declared }, undefined, signal);
        if (!reply.bytes) throw Error('missing upload receipt');
        return reply.bytes;
      },
      download: async (channel, length, signal, progress) => {
        await select();
        await this.mux.owner.download(this.target, channel, length, signal, progress);
      },
    };
  }
  onEnd(fn: () => void) {
    this.events.onEnd(fn);
  }
  onCancel(fn: (code: CancelCodeValue, reason: string) => void) {
    this.events.onCancel(fn);
  }
  pause(bypass?: (msg: Uint8Array, aux: number) => boolean) {
    this.command({ ...this.target, op: 'pause', bypass: !!bypass });
  }
  resume() {
    this.command({ ...this.target, op: 'resume' });
  }
  cancel(code: CancelCodeValue = CancelCode.CANCELLED, reason = '') {
    if (this.closed) return;
    this.command({ ...this.target, op: 'cancel', code, reason });
    this.lost(reason, code);
  }
  private queue(data: Uint8Array, opts: StreamSendOptions) {
    if (this.local || this.closed) return;
    const cost = data.byteLength + 128;
    if (this.queued + cost > MAX_MESSAGE + 128 || this.mux.queued + cost > 2 * MAX_MESSAGE) {
      this.cancel(CancelCode.OVERFLOW, 'outbound limit');
      return;
    }
    this.queued += cost;
    this.mux.queued += cost;
    const payload = Buffer.from(data);
    const fin = opts.fin ?? false;
    if (fin) this.local = true;
    const write = this.writes.then(async () => {
      if (this.events.cancelled) throw Error('cancelled');
      const aux = opts.aux ?? 0;
      if (payload.length <= FRAGMENT) {
        await this.mux.owner.send({ ...this.target, op: 'send', fin, aux }, payload);
        return;
      }
      for (let offset = 0; offset < payload.length; offset += FRAGMENT) {
        if (this.events.cancelled) throw Error('cancelled');
        const end = Math.min(offset + FRAGMENT, payload.length);
        await this.mux.owner.send(
          { ...this.target, op: 'send', fin: fin && end === payload.length, aux, part: { offset, total: payload.length } },
          payload.subarray(offset, end),
        );
      }
    });
    this.writes = write
      .catch(() => this.cancel(CancelCode.CANCELLED, 'write failed'))
      .finally(() => {
        this.queued -= cost;
        this.mux.queued -= cost;
        this.done();
      });
    return write;
  }
  send(data: Uint8Array, opts: StreamSendOptions = {}): Promise<void> {
    return this.queue(data, opts) ?? Promise.reject(Error('stream closed'));
  }
  trySend(data: Uint8Array, opts: StreamSendOptions = {}) {
    return !!this.queue(data, opts);
  }
  end() {
    if (this.local || this.closed) return;
    this.local = true;
    void this.writes.then(() => {
      if (!this.events.cancelled) this.command({ ...this.target, op: 'end' });
      this.done();
    });
  }
}
