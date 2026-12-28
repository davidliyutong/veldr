import {
  getLoadedNativeAddonSync,
  type NativeLoopbackListener,
  type NativeSocketHandle,
  type NativeSpliceSession,
} from '../../../backend/shared/native/index';
import { defaultConfig } from '../../../backend/shared/proto/yamux';
import { CancelCode, type MuxStream } from '../../../backend/shared/proto/hublink/index';
import type { RemoteForward, RemoteForwardMode } from '@workspace/desktop-contract';

export const MAX_REMOTE_FORWARD_LABEL_LEN = 64;

/** Strips control & format chars, trims whitespace, caps to 64 code points. */
export function sanitizeForwardLabel(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(/[\p{Cc}\p{Cf}]/gu, '').trim();
  if (!cleaned) return undefined;
  return Array.from(cleaned).slice(0, MAX_REMOTE_FORWARD_LABEL_LEN).join('');
}

export interface LoopbackListening {
  readonly servers: Pick<NativeLoopbackListener, 'accept' | 'close'>[];
  readonly local: number;
}

export interface ListenLoopbackOptions {
  readonly strict?: boolean;
}

/** Where a privileged port (below 1024) is forwarded when free: 80 on 10080. */
export const PRIVILEGED_PORT_OFFSET = 10_000;

/** The local port a forward of `port` tries first: the same number, and for a
 * privileged one, which is the system's to give, `PRIVILEGED_PORT_OFFSET` above
 * it (as the hub's `preferredLocal`); 0 when it is no port. */
export function preferredLocalPort(port: number): number {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return 0;
  return port >= 1024 ? port : port + PRIVILEGED_PORT_OFFSET;
}

/** Binds strictly on `127.0.0.1` and `::1` (matching P3a `listenLoopback`). */
export async function listenLocalLoopback(pref: number, opts?: ListenLoopbackOptions): Promise<LoopbackListening> {
  const addon = getLoadedNativeAddonSync();
  if (!addon) throw Error('native forwarding unavailable');
  const attempt = async (port: number, strict: boolean): Promise<LoopbackListening> => {
    try {
      const listener = await addon.listenLoopback(port);
      return { servers: [listener], local: listener.port };
    } catch (error) {
      if (strict && error instanceof Error && error.message.includes('[port_in_use]'))
        throw Object.assign(new Error(`local port ${port} is already in use`), { code: 'port_in_use' });
      throw error;
    }
  };

  if (opts?.strict) {
    if (!Number.isInteger(pref) || pref < 1024 || pref > 65535) {
      throw Object.assign(new Error('local port must be 1024 to 65535'), { code: 'bad_request' });
    }
    return attempt(pref, true);
  }
  const first = preferredLocalPort(pref);
  if (first) {
    try {
      return await attempt(first, false);
    } catch {
      // fall through to ephemeral port
    }
  }
  let lastErr: unknown;
  for (let i = 0; i < 5; i++) {
    try {
      return await attempt(0, false);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

export interface ForwardKey {
  readonly hubId: string;
  readonly deviceId: string;
  readonly m: string;
  readonly port: number;
}

export function forwardKey(k: ForwardKey): string {
  return `${k.hubId}\0${k.deviceId}\0${k.m}\0${k.port}`;
}

type ForwardStream = Pick<MuxStream, 'takeNativeSpliceHandle' | 'cancel'>;
type ForwardConnection = { stream: ForwardStream; splice?: NativeSpliceSession };
export class RemoteForwardEntry {
  readonly hubId: string;
  readonly deviceId: string;
  readonly m: string;
  readonly port: number;
  readonly local: number;
  readonly servers: Pick<NativeLoopbackListener, 'accept' | 'close'>[];
  readonly created: string;
  mode: RemoteForwardMode;
  label?: string;
  used: number;
  private phase: 'open' | 'suspended' | 'closed' = 'open';
  private readonly connections = new Map<NativeSocketHandle, ForwardConnection>();

  get count() {
    return this.connections.size;
  }

  refresh(now: number) {
    for (const { splice } of this.connections.values()) {
      if (splice) this.used = Math.max(this.used, now - splice.idleMs());
    }
  }

  async connect(socket: NativeSocketHandle, stream: ForwardStream, now: () => number) {
    const connection: ForwardConnection = { stream };
    this.connections.set(socket, connection);
    try {
      const handle = await stream.takeNativeSpliceHandle?.();
      if (!this.connections.has(socket)) return;
      if (!handle) throw Error('forward retired');
      const addon = getLoadedNativeAddonSync();
      if (!addon) throw Error('native forwarding unavailable');
      const splice = (connection.splice = addon.spliceStreams(
        handle,
        socket.handle,
        undefined,
        undefined,
        defaultConfig.streamCloseTimeoutMs,
      ));
      await splice.wait();
      if (this.connections.has(socket)) this.used = Math.max(this.used, now() - splice.idleMs());
    } catch {
      stream.cancel(CancelCode.CANCELLED, 'splice_handoff_failed');
    } finally {
      this.connections.delete(socket);
      socket.close();
    }
  }

  constructor(k: ForwardKey, l: LoopbackListening, now: number, o: { mode: RemoteForwardMode; label?: string; created?: string }) {
    this.hubId = k.hubId;
    this.deviceId = k.deviceId;
    this.m = k.m;
    this.port = k.port;
    this.local = l.local;
    this.servers = l.servers;
    this.mode = o.mode;
    this.label = o.label;
    this.created = o.created ?? new Date(now).toISOString();
    this.used = now;
  }

  public(): RemoteForward {
    return {
      hubId: this.hubId,
      m: this.m,
      port: this.port,
      local: this.local,
      mode: this.mode,
      ...(this.label ? { label: this.label } : {}),
      created: this.created,
      connections: this.count,
      ...(this.phase === 'suspended' ? { suspended: true } : {}),
    };
  }

  get active(): boolean {
    return this.phase === 'open';
  }

  suspend(): void {
    if (!this.active) return;
    this.phase = 'suspended';
    this.dropActiveConnections('hub_disconnected');
  }

  resume(now: number): boolean {
    if (this.phase !== 'suspended') return false;
    this.phase = 'open';
    this.used = now;
    return true;
  }

  private dropActiveConnections(reason: string): void {
    for (const [socket, { stream, splice }] of this.connections) {
      socket.close();
      if (splice) splice.cancel();
      else stream.cancel(CancelCode.CANCELLED, reason);
    }
    this.connections.clear();
  }

  /** Closes the loopback listeners AND destroys all active sockets/streams permanently. */
  end(reason = 'stopped'): void {
    if (this.phase === 'closed') return;
    this.phase = 'closed';
    this.dropActiveConnections(reason);
    for (const srv of this.servers) {
      try {
        srv.close();
      } catch {
        // ignore
      }
    }
  }
}
