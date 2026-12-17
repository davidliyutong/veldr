// Loopback TCP listener binding, forward entry state, and bidirectional socket/MuxStream piping.
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { inUse, other } from '../../../backend/shared/host/loopback';
import { CancelCode, DuplexEndTracker, type MuxStream } from '../../../backend/shared/proto/hublink/index';
import type { RemoteForward, RemoteForwardMode } from '@workspace/desktop-contract';

export const MAX_REMOTE_FORWARD_LABEL_LEN = 64;
const MAX_CHUNK_BYTES = 32 * 1024;

/** Strips control & format chars, trims whitespace, caps to 64 code points. */
export function sanitizeForwardLabel(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(/[\p{Cc}\p{Cf}]/gu, '').trim();
  if (!cleaned) return undefined;
  return Array.from(cleaned).slice(0, MAX_REMOTE_FORWARD_LABEL_LEN).join('');
}

export interface LoopbackListening {
  readonly servers: Server[];
  readonly local: number;
}

export interface ListenLoopbackOptions {
  readonly strict?: boolean;
}

function listenOn(host: string, port: number): Promise<Server> {
  return new Promise((resolve, reject) => {
    const s = createServer({ pauseOnConnect: false, allowHalfOpen: true });
    s.once('error', reject);
    s.listen({ host, port, ipv6Only: host.includes(':'), exclusive: true }, () => {
      s.off('error', reject);
      resolve(s);
    });
  });
}

export function temporaryListenError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'EMFILE' || code === 'ENFILE' || code === 'ECONNABORTED' || code === 'ETIMEDOUT';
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
  const attempt = async (port: number, strict: boolean): Promise<LoopbackListening> => {
    let l4: Server;
    try {
      l4 = await listenOn('127.0.0.1', port);
    } catch (err) {
      if (strict && inUse(err)) throw Object.assign(new Error(`local port ${port} is already in use`), { code: 'port_in_use' });
      throw err;
    }
    const local = (l4.address() as AddressInfo).port;
    const o = await other(l4.address(), listenOn);
    if (o.other) return { servers: [l4, o.other], local };
    if (o.owned) return { servers: [l4], local };
    l4.close();
    if (strict && inUse(o.err)) throw Object.assign(new Error(`local port ${port} is already in use`), { code: 'port_in_use' });
    throw o.err ?? new Error('the other loopback address of the port is unavailable');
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

export class RemoteForwardEntry {
  readonly hubId: string;
  readonly deviceId: string;
  readonly m: string;
  readonly port: number;
  readonly local: number;
  readonly servers: Server[];
  readonly created: string;
  mode: RemoteForwardMode;
  label?: string;
  used: number;
  private phase: 'open' | 'suspended' | 'closed' = 'open';
  readonly sockets = new Set<Socket>();
  readonly streams = new Set<MuxStream>();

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
      connections: this.sockets.size,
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
    for (const s of [...this.sockets]) s.destroy();
    for (const st of [...this.streams]) {
      try {
        st.cancel(CancelCode.CANCELLED, reason);
      } catch {
        // ignore
      }
    }
    this.sockets.clear();
    this.streams.clear();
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

/** Pipes raw bytes bidirectionally between a local loopback socket and a hublink
 * bulk-lane forward stream with backpressure and idle-use tracking. */
export function pipeSocketAndStream(
  entry: RemoteForwardEntry,
  sock: Socket,
  stream: MuxStream,
  opts: {
    readonly now: () => number;
    readonly useEveryMs: number;
    readonly onAutoUsed: () => void;
  },
): void {
  const noteUse = () => {
    const t = opts.now();
    if (t - entry.used >= opts.useEveryMs) {
      entry.used = t;
      if (entry.mode === 'auto') opts.onAutoUsed();
    }
  };

  const tracker = new DuplexEndTracker((outcome) => {
    entry.streams.delete(stream);
    if (outcome.kind !== 'cancelled') return;
    if (!sock.destroyed) sock.destroy();
    if (outcome.cancelStream && !stream.closed) {
      try {
        stream.cancel(outcome.code, outcome.reason);
      } catch {
        // ignore
      }
    }
  });

  // Hublink forward stream -> local loopback socket
  stream.onMessage((chunk) => {
    if (tracker.finished || chunk.byteLength === 0) return;
    noteUse();
    if (sock.destroyed) {
      tracker.cancel({ cancelStream: true, reason: 'socket closed' });
      return;
    }
    const ok = sock.write(chunk);
    if (!ok) {
      stream.pause();
      sock.once('drain', () => {
        if (!tracker.finished) stream.resume();
      });
    }
  });

  stream.onEnd(() => {
    tracker.endRemote(() => {
      try {
        sock.end();
      } catch {
        // ignore
      }
    });
  });

  stream.onCancel(() => tracker.cancel({ cancelStream: false, reason: 'stream cancelled' }));

  // Local loopback socket -> hublink forward stream (bulk lane, chunked with flow control)
  const pumpInbound = async () => {
    try {
      const iterable = typeof sock.iterator === 'function' ? sock.iterator({ destroyOnReturn: false }) : sock;
      for await (const raw of iterable) {
        if (tracker.finished) break;
        noteUse();
        const buf = raw instanceof Uint8Array ? raw : Buffer.from(String(raw));
        for (let off = 0; off < buf.byteLength; off += MAX_CHUNK_BYTES) {
          if (tracker.finished) break;
          const slice = buf.subarray(off, Math.min(off + MAX_CHUNK_BYTES, buf.byteLength));
          await stream.send(slice);
        }
      }
      tracker.endLocal(() => stream.end());
    } catch {
      tracker.cancel({ cancelStream: true, reason: 'socket read error' });
    }
  };

  sock.once('error', () => tracker.cancel({ cancelStream: true, reason: 'socket error' }));
  sock.once('close', (hadError) => {
    if (hadError || (!sock.readableEnded && !tracker.localEnded)) {
      tracker.cancel({ cancelStream: true, reason: 'socket closed' });
    }
  });

  void pumpInbound();
}
