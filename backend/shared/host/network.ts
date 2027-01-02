import type { NativeSpliceHandoff } from '../proto/mux.ts';
import type { ActivationId } from '../../../packages/hub-contract/src/plugins.ts';
import type { ViewerEvent, ViewerGrant } from './viewer.ts';
import type { BodyTransfer } from '../proto/hublink/bridge/transfer.ts';
import type { MachineCommand, MachineEvent, MachineResponse, TransferProgress, TryAdoptResult } from './machine-network.ts';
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
import type { HublinkSession } from '../proto/hublink/session.ts';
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
  relay: boolean;
  localPairing: boolean;
  networkPairing: boolean;
  maxSessions: number;
  maxPairingSessions: number;
  maxHandshakesPerRemote: number;
  replaceConfirmMs: number;
  graceMs: number;
  probeIntervalMs: number;
  probeTimeoutMs: number;
  probeMisses: number;
  hello: Hello;
  handshakeTimeoutMs?: number;
  maxStreamRecvBytes: number;
  maxSessionRecvBytes: number;
  maxSessionReassemblyBytes: number;
  maxConcurrentStreams: number;
};
type RtcCommand =
  | { op: 'publish'; url?: string }
  | { op: 'start'; options: NativeRtcSessionConfig; remote?: string }
  | ({ session: number } & (
      | { op: 'wait' | 'answer' | 'event' }
      | { op: 'close'; reason: string }
      | { op: 'remote'; description: NativeRtcSessionDescription }
      | { op: 'ice'; candidate: Omit<NativeRtcIceCandidate, 'sdpMLineIndex'> & { sdpMlineIndex?: number } }
    ));
type RtcReply = Admitted | NativeRtcEvent | NativeRtcSessionDescription | number | null;
type Command =
  | ({ listener: number } & Listen)
  | { op: 'stop'; listener: number }
  | { op: 'desktop'; maxMessage: number }
  | { op: 'configure'; config: Admission; listeners?: number[] }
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

type Open = Target & { op: 'open'; stats: MuxStats; kind: StreamKind; sendLane: LaneClass; recvLane: LaneClass };
type Frame = Target & ({ op: 'data'; aux: number; part?: Part } | { op: 'end' } | { op: 'cancel'; code: CancelCodeValue; reason: string });
type Event =
  { op: 'owner'; listener: number } | { op: 'message'; session: number } | { op: 'close'; session: number; reason: string } | Open | Frame;
type Admitted = Pick<HublinkSession, 'peerBuild' | 'mode' | 'transportKind' | 'proto' | 'api' | 'caps'> & {
  deviceId: string | null;
  handshakeHash: number[] | null;
  peerStaticPubKey: number[] | null;
  verifyKey: string | null;
};
interface Callbacks {
  accept(connection: ServiceConnection, relayed: boolean, remote?: string): Promise<void>;
  owner?(message: Buffer): Promise<Uint8Array>;
}

export type LiveListenerSnapshot =
  { listener: number; kind: 'wss'; host: string; port: number } | { listener: number; kind: 'socket' | 'rtc' };
export type ServiceEvent =
  | MachineEvent
  | { op: 'connected'; listener: number; session: number; identity: Admitted; remote: string | null; relayed: boolean }
  | { op: 'close'; session: number; reason: string }
  | { op: 'listenerClosed'; listener: number; reason: string };
export type RouteEndpoint = { kind: 'route'; method: string; path: string } | { kind: 'forward' };
type Catalog = { binding: ActivationId } & (
  { op: 'register'; endpoints: RouteEndpoint[] } | { op: 'withdraw' } | (Target & { op: 'grant'; endpoint: RouteEndpoint })
);
type LocalCommand =
  | { op: 'bind'; binding: ActivationId; port: number; limit: number }
  | { op: 'resolve'; listener: number; ticket: number; channel?: number }
  | { op: 'close'; listener: number };
type LoopbackEvent = Extract<ServiceEvent, { op: 'loopback' | 'listenerFailed' }>;
type LoopbackSlot = { kind: 'pending'; events: LoopbackEvent[] } | { kind: 'attached'; callbacks: LocalCallbacks };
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
  claim: Method<
    { instance: string; files: string[]; database: string; host: string },
    { highest: number; listeners?: LiveListenerSnapshot[] }
  >;
  ready: Method<null, null>;
  stdout: Method<null, null>;
  rtc: Method<RtcCommand, RtcReply>;
  machine: Method<MachineCommand, MachineResponse>;
  net: Method<Command, { port: number } | number | null>;
};
export type WorkspaceControl = { network: Method<Event, null> };
export type Supervisor = RpcPeer<HostControl, WorkspaceControl, never, ServiceEvent>;
export let network: ServiceNetwork | undefined;
export function bindNetwork(peer: Supervisor | undefined) {
  network = peer ? new ServiceNetwork(peer) : undefined;
}

export type ServiceConnection = (hooks: NativeMuxCallbacks) => HublinkSession;

class ServiceNetwork {
  private next = 0;
  private readonly liveListeners = new Map<number, LiveListenerSnapshot>();
  private readonly listenerClosedHandlers = new Set<(listener: number, reason: string) => void>();
  remember({ highest, listeners }: { highest: number; listeners?: LiveListenerSnapshot[] }) {
    this.next = highest;
    this.liveListeners.clear();
    for (const item of listeners ?? []) this.liveListeners.set(item.listener, item);
  }
  liveListener(listener: number): LiveListenerSnapshot | undefined {
    return this.liveListeners.get(listener);
  }
  preserveListener(listener: number, callbacks: Callbacks) {
    const live = this.liveListeners.get(listener);
    if (!live) return undefined;
    this.listeners.set(listener, callbacks);
    return {
      port: live.kind === 'wss' ? live.port : 0,
      host: live.kind === 'wss' ? live.host : undefined,
      close: async () => {
        this.liveListeners.delete(listener);
        if (this.listeners.delete(listener)) await this.send({ op: 'stop', listener });
      },
    };
  }
  onListenerClosed(fn: (listener: number, reason: string) => void): () => void {
    this.listenerClosedHandlers.add(fn);
    return () => {
      this.listenerClosedHandlers.delete(fn);
    };
  }
  forgetSession(session: number, mux?: ServiceMux) {
    if (!mux || this.sessions.get(session) === mux) this.sessions.delete(session);
  }
  async tryAdopt(identity: string): Promise<TryAdoptResult> {
    if (!identity) return { status: 'none' };
    const { value } = await this.machine({ op: 'tryAdopt', identity });
    return value as TryAdoptResult;
  }
  drainMachine(machine: number) {
    void this.machine({ op: 'drain', machine }).catch(() => {});
  }
  async catalog(command: Catalog) {
    try {
      await this.peer.call('catalog', command);
    } catch (error) {
      if (command.op === 'withdraw') this.checkRelease(error);
      throw error;
    }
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
  private readonly loopbacks = new Map<number, LoopbackSlot>();
  private readonly earlyLoopbacks = new Map<number, LoopbackEvent[]>();
  private pendingLoopbackBinds = 0;
  async bindLoopback(binding: ActivationId, port: number, limit: number, callbacks?: LocalCallbacks): Promise<BoundLoopback> {
    this.pendingLoopbackBinds++;
    try {
      const { value } = await this.peer.call('loopback', { op: 'bind', binding, port, limit }).catch((error) => {
        if (error instanceof RpcError && error.message === 'EADDRINUSE') throw Object.assign(error, { code: 'EADDRINUSE' });
        throw error;
      });
      if (!value) throw Error('loopback listener unavailable');
      const { listener } = value;
      const early = this.earlyLoopbacks.get(listener) ?? [];
      this.earlyLoopbacks.delete(listener);
      this.loopbacks.set(listener, { kind: 'pending', events: early });
      const attach = (handlers: LocalCallbacks) => {
        const slot = this.loopbacks.get(listener);
        if (!slot) return;
        this.loopbacks.set(listener, { kind: 'attached', callbacks: handlers });
        if (slot.kind === 'pending') {
          for (const ev of slot.events) {
            const current = this.loopbacks.get(listener);
            if (current?.kind !== 'attached' || current.callbacks !== handlers) break;
            this.dispatchLoopback(ev, handlers);
          }
        }
      };
      if (callbacks) attach(callbacks);
      return {
        local: value.port,
        attach,
        close: () => {
          this.loopbacks.delete(listener);
          void this.peer.call('loopback', { op: 'close', listener }).catch((error) => this.checkRelease(error));
        },
      };
    } finally {
      if (--this.pendingLoopbackBinds === 0) this.earlyLoopbacks.clear();
    }
  }
  private dispatchLoopback(event: LoopbackEvent, callbacks: LocalCallbacks) {
    if (event.op === 'listenerFailed') {
      this.loopbacks.delete(event.listener);
      callbacks.failed(Error('accept failed'));
      return;
    }
    callbacks.update(event.connections, event.ticket === null ? event.idleMs : 0);
    if (event.ticket !== null) void this.routeLocal(event.listener, event.ticket, callbacks);
  }
  private async routeLocal(listener: number, ticket: number, callbacks?: LocalCallbacks) {
    let target = await callbacks?.dial().catch(() => null);
    const current = this.loopbacks.get(listener);
    if (
      target &&
      (target.owner !== 'service' || target.initialReadBytes?.length || current?.kind !== 'attached' || current.callbacks !== callbacks)
    ) {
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
  event(event: ServiceEvent) {
    if (event.op === 'connected') {
      const { session, listener, identity } = event;
      const handler = this.listeners.get(listener);
      if (!handler) {
        void this.send({ op: 'close', session, reason: 'not_admitted' }).catch(() => {});
        return;
      }
      if (this.sessions.has(session)) return;
      const mux = new ServiceMux(this, session, {}, identity.transportKind !== 'rtc', true);
      this.sessions.set(session, mux);
      let attached = false;
      const attach: ServiceConnection = (hooks) => {
        if (attached) throw Error('session already attached');
        attached = true;
        mux.attachHooks(hooks);
        return this.connected(mux, identity);
      };
      const accepted = handler.accept(attach, event.relayed, event.remote ?? undefined);
      void Promise.resolve(accepted)
        .catch(() => {})
        .finally(() => {
          if (!attached) {
            this.forgetSession(session, mux);
            mux.finish('not_admitted');
            void this.send({ op: 'close', session, reason: 'not_admitted' }).catch(() => {});
          }
        });
      return;
    }
    if (event.op === 'close') {
      const mux = this.sessions.get(event.session);
      this.sessions.delete(event.session);
      mux?.finish(event.reason);
      return;
    }
    if (event.op === 'listenerClosed') {
      this.listeners.delete(event.listener);
      this.liveListeners.delete(event.listener);
      for (const fn of [...this.listenerClosedHandlers]) {
        try {
          fn(event.listener, event.reason);
        } catch {
          // ignore listenerClosed observer errors
        }
      }
      return;
    }
    if (event.op === 'listenerFailed' || event.op === 'loopback') {
      const slot = this.loopbacks.get(event.listener);
      if (slot?.kind === 'attached') {
        this.dispatchLoopback(event, slot.callbacks);
      } else if (slot?.kind === 'pending') {
        slot.events.push(event);
      } else if (this.pendingLoopbackBinds > 0) {
        let queue = this.earlyLoopbacks.get(event.listener);
        if (!queue) {
          queue = [];
          this.earlyLoopbacks.set(event.listener, queue);
        }
        queue.push(event);
      }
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
      if (command.op === 'close' || command.op === 'reset' || command.op === 'controlView' || command.op === 'drain')
        this.checkRelease(error);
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
  async configure(policy: Admission, key: Uint8Array, syncListeners = true) {
    const keep = syncListeners ? [...this.listeners.keys()] : undefined;
    await this.send(
      {
        op: 'configure',
        config: policy,
        ...(keep ? { listeners: keep } : {}),
      },
      key,
    );
    if (keep) {
      for (const id of [...this.liveListeners.keys()]) {
        if (!keep.includes(id) && !this.listeners.has(id)) this.liveListeners.delete(id);
      }
    }
  }

  private async signal(command: RtcCommand) {
    return (await this.peer.call('rtc', command)).value;
  }

  async publishRtc(url: string | undefined, accept: Callbacks['accept']) {
    const prev = this.listeners.get(3);
    const next = url ? { accept } : undefined;
    if (next) this.listeners.set(3, next);
    else this.listeners.delete(3);
    try {
      await this.signal({ op: 'publish', url });
      if (next && this.listeners.get(3) === next) {
        this.liveListeners.set(3, { listener: 3, kind: 'rtc' });
      } else if (!next && !this.listeners.has(3)) {
        this.liveListeners.delete(3);
      }
    } catch (error) {
      const unchanged = next ? this.listeners.get(3) === next : !this.listeners.has(3);
      if (unchanged) {
        if (prev) this.listeners.set(3, prev);
        else this.listeners.delete(3);
      }
      throw error;
    }
  }

  async rtc(options: NativeRtcSessionConfig, remote?: string): Promise<ServiceRtc> {
    const session = await this.signal({ op: 'start', options, remote });
    if (typeof session !== 'number') throw Error('rtc unavailable');
    const signal = this.signal.bind(this);
    return {
      connect: async (hooks) => {
        const mux = this.channel(session, hooks ?? {}, false);
        try {
          const result = await signal({ op: 'wait', session });
          if (!result || typeof result !== 'object' || !('mode' in result)) throw Error('invalid admission');
          return this.connected(mux, result);
        } catch (e) {
          this.sessions.delete(session);
          throw e;
        }
      },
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
      if (this.listeners.get(listener) === callbacks) {
        this.liveListeners.set(
          listener,
          settings.op === 'wss' ? { listener, kind: 'wss', host: settings.host, port } : { listener, kind: 'socket' },
        );
      }
      return {
        port,
        close: async () => {
          if (this.listeners.get(listener) === callbacks) {
            this.liveListeners.delete(listener);
            this.listeners.delete(listener);
            await this.send({ op: 'stop', listener });
          }
        },
      };
    } catch (error) {
      if (this.listeners.get(listener) === callbacks) {
        this.listeners.delete(listener);
        this.liveListeners.delete(listener);
      }
      throw error;
    }
  }
  desktop(maxMessage: number, callbacks: NativeMuxCallbacks) {
    const mux = new ServiceMux(this, 0, callbacks);
    this.sessions.set(0, mux);
    void this.send({ op: 'desktop', maxMessage }).catch((error) => mux.finish(String(error)));
    return mux;
  }
  private channel(id: number, hooks: NativeMuxCallbacks, singlePipe: boolean) {
    if (this.sessions.has(id)) throw Error('session already attached');
    const mux = new ServiceMux(this, id, hooks, singlePipe);
    this.sessions.set(id, mux);
    return mux;
  }
  private connected(mux: ServiceMux, result: Admitted): HublinkSession {
    const { peerStaticPubKey, handshakeHash, deviceId, verifyKey, ...meta } = result;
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
  }

  async receive(message: Event, bytes: Uint8Array): Promise<Reply<null>> {
    if (message.op === 'owner') {
      const owner = this.listeners.get(message.listener)?.owner;
      if (!owner) throw Error('no owner');
      return { value: null, bytes: await owner(Buffer.from(bytes)) };
    }
    const mux = this.sessions.get(message.session);
    if (message.op === 'close') {
      this.sessions.delete(message.session);
      mux?.finish(message.reason);
    } else {
      if (!mux) throw Error('unknown session');
      mux.receive(message, bytes);
    }
    return { value: null };
  }
}

export class ServiceMux implements MuxLike {
  readonly singlePipe: boolean;
  readonly peerGoaway = undefined;
  closed = false;
  private snapshot?: MuxStats;
  queued = 0;
  assembling = 0;
  readonly streams = new Map<number, ServiceStream>();
  readonly owner: ServiceNetwork;
  readonly session: number;
  private hooks: NativeMuxCallbacks;
  private pendingEvents?: Array<{ event: Open | Frame | { op: 'message' }; bytes: Uint8Array }>;
  constructor(owner: ServiceNetwork, session: number, hooks: NativeMuxCallbacks, singlePipe = true, pendingAttach = false) {
    this.singlePipe = singlePipe;
    this.owner = owner;
    this.session = session;
    this.hooks = hooks;
    if (pendingAttach) this.pendingEvents = [];
  }

  attachHooks(hooks: NativeMuxCallbacks) {
    this.hooks = hooks;
    const queued = this.pendingEvents;
    this.pendingEvents = undefined;
    if (!queued || this.closed) return;
    for (const item of queued) {
      if (this.closed) break;
      this.dispatch(item.event, item.bytes);
    }
  }

  receive(event: Open | Frame | { op: 'message' }, bytes: Uint8Array) {
    if (this.closed) throw Error('closed');
    if (this.pendingEvents) {
      this.pendingEvents.push({ event, bytes: Buffer.from(bytes) });
      return;
    }
    this.dispatch(event, bytes);
  }
  private dispatch(event: Open | Frame | { op: 'message' }, bytes: Uint8Array) {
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
    void this.owner.send({ op: 'close', session: this.session, reason }).catch(() => {
      this.owner.forgetSession(this.session, this);
      this.finish(reason);
    });
  }
  finish(reason: string) {
    if (this.closed) return;
    this.closed = true;
    this.pendingEvents = undefined;
    this.owner.forgetSession(this.session, this);
    for (const stream of [...this.streams.values()]) stream.lost(reason);
    this.streams.clear();
    this.hooks.onClose?.(reason);
  }
}

type PartialMessage = { buffer: Buffer; offset: number; aux: number };
type StreamLifecycle =
  { kind: 'open'; local: 'open' | 'ending' | 'ended'; remote: 'open' | 'ended'; partial?: PartialMessage } | { kind: 'closed' };
type StreamReader =
  | { kind: 'idle' }
  | { kind: 'reserved' }
  | { kind: 'workspace' }
  | { kind: 'native_body'; direction: 'upload' | 'download' }
  | { kind: 'spliced' };

export class ServiceStream implements MuxStream {
  readonly id: number;
  readonly kind: StreamKind;
  readonly sendLane: LaneClass;
  readonly recvLane: LaneClass;
  readonly recvBufferedBytes = 0;
  private readonly target: Target;
  private readonly events = new NativeStreamEvents(this);
  private lifecycle: StreamLifecycle = { kind: 'open', local: 'open', remote: 'open' };
  private reader: StreamReader = { kind: 'idle' };
  private queued = 0;
  private writes = Promise.resolve();
  private readonly mux: ServiceMux;
  readonly openPayload: Uint8Array;
  constructor(mux: ServiceMux, open: Open, openPayload: Uint8Array) {
    this.mux = mux;
    this.openPayload = openPayload;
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
  async attachViewer(channel: number, viewer: number, grant: ViewerGrant) {
    if (this.closed || this.kind !== 'channel') throw Error('channel closed');
    const { value } = await this.mux.owner.machine({ op: 'attachView', ...this.target, channel, viewer, grant });
    return value as number;
  }
  async spliceMachine(channel: number, signal: AbortSignal) {
    if (this.reader.kind !== 'idle' || this.closed) throw Error('stream is busy');
    this.reader = { kind: 'spliced' };
    try {
      await this.mux.owner.machine({ op: 'forward', ...this.target, channel }, undefined, signal);
      this.closeStream();
    } catch (error) {
      if (!this.closed) this.cancel(CancelCode.CANCELLED, 'forward_failed');
      throw error;
    }
  }
  get closed() {
    return this.mux.closed || this.lifecycle.kind === 'closed';
  }
  private releasePartial() {
    if (this.lifecycle.kind !== 'open' || !this.lifecycle.partial) return;
    this.mux.assembling -= this.lifecycle.partial.buffer.length;
    this.lifecycle.partial = undefined;
  }
  private closeStream() {
    this.releasePartial();
    this.lifecycle = { kind: 'closed' };
    this.mux.streams.delete(this.id);
  }
  private checkEnded() {
    if (this.lifecycle.kind === 'open' && this.lifecycle.local === 'ended' && this.lifecycle.remote === 'ended') {
      this.closeStream();
    }
  }
  receive(event: Frame, bytes: Uint8Array) {
    if (this.lifecycle.kind !== 'open') return;
    if (event.op === 'data' && event.part) {
      const { offset, total } = event.part;
      if (
        !this.lifecycle.partial &&
        offset === 0 &&
        Number.isSafeInteger(total) &&
        total > 0 &&
        total <= MAX_MESSAGE &&
        this.mux.assembling + total <= 2 * MAX_MESSAGE
      ) {
        this.lifecycle.partial = { buffer: Buffer.allocUnsafe(total), offset, aux: event.aux };
        this.mux.assembling += total;
      }
      const part = this.lifecycle.partial;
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
    } else if (this.lifecycle.partial && event.op !== 'cancel') {
      this.cancel(CancelCode.OVERFLOW, 'incomplete message');
    } else if (event.op === 'data') {
      this.events.deliver({ kind: 'message', aux: event.aux, data: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) });
    } else if (event.op === 'end') {
      this.lifecycle.remote = 'ended';
      this.events.deliver({ kind: 'end' });
      this.checkEnded();
    } else {
      this.lost(event.reason, event.code);
    }
  }
  lost(reason: string, code: CancelCodeValue = CancelCode.CANCELLED) {
    if (this.lifecycle.kind === 'closed') return;
    this.closeStream();
    this.events.deliver({ kind: 'cancelled', code, reason });
  }
  private isBenignClosed(op: Command, error: unknown): boolean {
    if (!(error instanceof RpcError) || error.message !== 'stream_closed') return false;
    const benignOp = op.op === 'pause' || op.op === 'resume' || op.op === 'end' || (op.op === 'attach' && op.discard);
    if (!benignOp) return false;
    return this.lifecycle.kind === 'closed' || this.lifecycle.local !== 'open' || this.lifecycle.remote === 'ended';
  }
  private command(op: Command) {
    void this.mux.owner.send(op).catch((error) => {
      if (this.isBenignClosed(op, error)) return;
      this.lost('stream_closed');
    });
  }
  onMessage(fn: (msg: Uint8Array, aux: number) => void) {
    this.events.onMessage(fn);
    if (this.reader.kind === 'idle') this.attach();
  }
  private attach(discard = false) {
    this.reader = { kind: 'workspace' };
    if (this.lifecycle.kind !== 'open') return;
    this.command({ ...this.target, op: 'attach', discard });
  }
  reserveBody(): BodyTransfer {
    if (this.reader.kind !== 'idle') throw Error('reader already selected');
    this.reader = { kind: 'reserved' };
    const select = async (direction: 'upload' | 'download') => {
      if (this.reader.kind !== 'reserved' || this.closed) throw Error('reader already selected');
      this.reader = { kind: 'native_body', direction };
      // Send the initial credit or the response head before any body.
      await this.writes;
      if (this.closed || this.events.cancelled) throw Error('stream cancelled');
    };
    return {
      workspace: (discard) => {
        if (this.reader.kind === 'reserved') this.attach(discard);
      },
      upload: async (channel, limit, declared, leased, signal) => {
        try {
          await select('upload');
          const reply = await this.mux.owner.machine({ op: 'upload', ...this.target, channel, limit, declared, leased }, undefined, signal);
          if (!reply.bytes) throw Error('missing upload receipt');
          if (this.reader.kind === 'native_body') this.reader = { kind: 'workspace' };
          return reply.bytes;
        } catch (error) {
          if (error instanceof RpcError && error.message === 'too_large') {
            if (this.reader.kind === 'native_body') this.reader = { kind: 'workspace' };
          } else if (!this.closed) {
            this.cancel(CancelCode.CANCELLED, 'transfer_failed');
          }
          throw error;
        }
      },
      download: async (channel, length, signal, progress) => {
        try {
          await select('download');
          await this.mux.owner.download(this.target, channel, length, signal, progress);
        } catch (error) {
          if (!this.closed) this.cancel(CancelCode.CANCELLED, 'transfer_failed');
          throw error;
        }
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
    if (this.lifecycle.kind !== 'open') return;
    this.command({ ...this.target, op: 'pause', bypass: !!bypass });
  }
  resume() {
    if (this.lifecycle.kind !== 'open') return;
    this.command({ ...this.target, op: 'resume' });
  }
  cancel(code: CancelCodeValue = CancelCode.CANCELLED, reason = '') {
    if (this.lifecycle.kind === 'closed') return;
    if (!this.mux.closed) {
      void this.mux.owner.send({ ...this.target, op: 'cancel', code, reason }).catch(() => {});
    }
    this.lost(reason, code);
  }
  private queue(data: Uint8Array, opts: StreamSendOptions) {
    if (this.lifecycle.kind !== 'open' || this.lifecycle.local !== 'open' || this.mux.closed) return;
    const cost = data.byteLength + 128;
    if (this.queued + cost > MAX_MESSAGE + 128 || this.mux.queued + cost > 2 * MAX_MESSAGE) {
      this.cancel(CancelCode.OVERFLOW, 'outbound limit');
      return;
    }
    this.queued += cost;
    this.mux.queued += cost;
    const payload = Buffer.from(data);
    const fin = opts.fin ?? false;
    if (fin) this.lifecycle.local = 'ending';
    const write = this.writes.then(async () => {
      if (this.lifecycle.kind !== 'open' || this.events.cancelled) throw Error('cancelled');
      const aux = opts.aux ?? 0;
      if (payload.length <= FRAGMENT) {
        await this.mux.owner.send({ ...this.target, op: 'send', fin, aux }, payload);
      } else {
        for (let offset = 0; offset < payload.length; offset += FRAGMENT) {
          if (this.lifecycle.kind !== 'open' || this.events.cancelled) throw Error('cancelled');
          const end = Math.min(offset + FRAGMENT, payload.length);
          await this.mux.owner.send(
            { ...this.target, op: 'send', fin: fin && end === payload.length, aux, part: { offset, total: payload.length } },
            payload.subarray(offset, end),
          );
        }
      }
      if (fin && this.lifecycle.kind === 'open') {
        this.lifecycle.local = 'ended';
        this.checkEnded();
      }
    });
    this.writes = write
      .catch(() => this.cancel(CancelCode.CANCELLED, 'write failed'))
      .finally(() => {
        this.queued -= cost;
        this.mux.queued -= cost;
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
    if (this.lifecycle.kind !== 'open' || this.lifecycle.local !== 'open' || this.mux.closed) return;
    this.lifecycle.local = 'ending';
    const op: Command = { ...this.target, op: 'end' };
    const finalize = this.writes.then(async () => {
      if (this.lifecycle.kind !== 'open' || this.events.cancelled) return;
      try {
        await this.mux.owner.send(op);
      } catch (error) {
        if (!this.isBenignClosed(op, error)) {
          this.lost('stream_closed');
          return;
        }
      }
      if (this.lifecycle.kind === 'open') {
        this.lifecycle.local = 'ended';
        this.checkEnded();
      }
    });
    this.writes = finalize.catch(() => {});
  }
}
