// L0 Unix domain socket (and Windows named pipe) transport for hublink.
//
// Also defines the dial relay marker and socket-owner authorization scope
// (PLAN.md §6.3, §6.5):
//   - Direct local connections to client.sock carry socket-owner privileges,
//     limited to device and Cloud management.
//   - `<slug> dial` sends DIAL_RELAY_MAGIC immediately upon connecting to
//     client.sock; the server strips the marker and strips socket-owner, so
//     the relayed connection can only establish a Noise IK session.
import { chmodSync, unlinkSync } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { byteStreamTransport } from './framing';
import type { Transport, TransportKind } from './transport';

/** 8-byte preamble sent by `<slug> dial` immediately after connecting to
 * client.sock. Starts with 0x48 ('H'), which cannot collide with a valid u32be
 * frame length (<= 65536 starts with 0x00 0x00 or 0x00 0x01). */
export const DIAL_RELAY_MAGIC = Uint8Array.from([0x48, 0x4c, 0x52, 0x4c, 0x59, 0x01, 0x00, 0x00]); // "HLRLY\x01\x00\x00"

/** Operations permitted under the local `socket-owner` identity (PLAN.md §6.3). */
export type SocketOwnerOp = 'pair' | 'devices' | 'cloud';

export const SOCKET_OWNER_OPS: ReadonlySet<SocketOwnerOp> = new Set<SocketOwnerOp>(['pair', 'devices', 'cloud']);

export function isSocketOwnerOp(op: string): op is SocketOwnerOp {
  return SOCKET_OWNER_OPS.has(op as SocketOwnerOp);
}

export interface SocketOwnerContext {
  readonly kind: TransportKind;
  readonly relayed: boolean;
  readonly encrypted: boolean;
}

/** Returns true iff the connection holds local `socket-owner` privilege for op:
 * direct (non-relayed), non-Noise connection on client.sock, for explicit management commands only. */
export function canUseSocketOwner(ctx: SocketOwnerContext, op: string): boolean {
  return ctx.kind === 'socket' && !ctx.relayed && !ctx.encrypted && isSocketOwnerOp(op);
}

export interface SocketTransportOptions {
  maxMessage?: number;
  initialBytes?: Uint8Array;
}

/** Wraps an already-connected net.Socket as a single-pipe L0 socket Transport. */
export function wrapSocket(socket: Socket, opts: SocketTransportOptions = {}): Transport {
  return byteStreamTransport(socket, socket, {
    kind: 'socket',
    maxMessage: opts.maxMessage,
    initialBytes: opts.initialBytes,
    endWritableOnClose: true,
    onDestroy: () => {
      if (!socket.destroyed) socket.destroy();
    },
  });
}

export interface SocketConnectOptions {
  maxMessage?: number;
  /** When true (used by `<slug> dial`), sends DIAL_RELAY_MAGIC immediately so
   * the Hub strips socket-owner privileges and requires a Noise IK session. */
  relayed?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** Connects to a Unix domain socket (or Windows named pipe) and returns an L0 Transport. */
export function connectSocket(socketPath: string, opts: SocketConnectOptions = {}): Promise<Transport> {
  return new Promise<Transport>((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(opts.signal.reason instanceof Error ? opts.signal.reason : new Error('aborted'));
      return;
    }
    let settled = false;
    const sock = createConnection(socketPath);
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      opts.signal?.removeEventListener('abort', onAbort);
      sock.off('connect', onConnect);
      sock.off('error', onError);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      sock.destroy();
      reject(err);
    };

    const onAbort = () => fail(opts.signal?.reason instanceof Error ? opts.signal.reason : new Error('aborted'));
    const onError = (err: Error) => fail(err);
    const onConnect = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (opts.relayed) {
        try {
          sock.write(DIAL_RELAY_MAGIC);
        } catch (err) {
          sock.destroy();
          reject(err instanceof Error ? err : new Error(String(err)));
          return;
        }
      }
      resolve(wrapSocket(sock, { maxMessage: opts.maxMessage }));
    };

    sock.once('connect', onConnect);
    sock.once('error', onError);
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    if (opts.timeoutMs !== undefined && opts.timeoutMs > 0) {
      timer = setTimeout(() => fail(new Error(`socket connect timed out after ${opts.timeoutMs}ms`)), opts.timeoutMs);
      (timer as { unref?: () => void }).unref?.();
    }
  });
}

export interface SocketConnectionInfo {
  readonly relayed: boolean;
  readonly socketOwner: boolean;
  readonly socket: Socket;
}

export interface SocketListenOptions {
  maxMessage?: number;
  /** Remove an existing socket file before listening on POSIX. Default: true. */
  unlinkExisting?: boolean;
  /** When true, peeks initial bytes to detect DIAL_RELAY_MAGIC before invoking
   * onConnection so callers know whether socket-owner applies. Default: false. */
  detectRelay?: boolean;
  /** Timeout for peeking the relay marker when detectRelay is true. Default: 5000ms. */
  relayPeekTimeoutMs?: number;
}

export interface SocketServer {
  readonly path: string;
  readonly server: Server;
  close(): Promise<void>;
}

function matchesPrefix(buf: Uint8Array, magic: Uint8Array): boolean {
  const n = Math.min(buf.byteLength, magic.byteLength);
  for (let i = 0; i < n; i++) {
    if (buf[i] !== magic[i]) return false;
  }
  return true;
}

function acceptWithRelayDetection(
  sock: Socket,
  opts: SocketListenOptions,
  onConnection: (transport: Transport, info: SocketConnectionInfo) => void,
): void {
  const chunks: Buffer[] = [];
  let total = 0;
  let done = false;
  const timeoutMs = opts.relayPeekTimeoutMs ?? 5000;
  const timer = setTimeout(() => {
    if (done) return;
    done = true;
    sock.destroy();
  }, timeoutMs);
  (timer as { unref?: () => void }).unref?.();

  const finish = (relayed: boolean, initialBytes: Uint8Array) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    sock.off('data', onData);
    sock.off('close', onEarlyEnd);
    sock.off('end', onEarlyEnd);
    sock.off('error', onEarlyEnd);
    const transport = wrapSocket(sock, { maxMessage: opts.maxMessage, initialBytes });
    onConnection(transport, { relayed, socketOwner: !relayed, socket: sock });
  };

  const onEarlyEnd = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    sock.destroy();
  };

  const onData = (chunk: Buffer) => {
    if (done) return;
    chunks.push(chunk);
    total += chunk.length;
    const combined = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
    if (!matchesPrefix(combined, DIAL_RELAY_MAGIC)) {
      // Cannot be DIAL_RELAY_MAGIC — direct local socket-owner connection.
      finish(false, combined);
      return;
    }
    if (combined.length >= DIAL_RELAY_MAGIC.length) {
      // Exact DIAL_RELAY_MAGIC matched — strip marker and strip socket-owner.
      finish(true, combined.subarray(DIAL_RELAY_MAGIC.length));
    }
  };

  sock.on('data', onData);
  sock.once('close', onEarlyEnd);
  sock.once('end', onEarlyEnd);
  sock.once('error', onEarlyEnd);
}

/** Listens on a Unix domain socket (mode 0600 on POSIX) or Windows named pipe. */
export function listenSocket(
  socketPath: string,
  onConnection: (transport: Transport, info: SocketConnectionInfo) => void,
  opts: SocketListenOptions = {},
): Promise<SocketServer> {
  return new Promise<SocketServer>((resolve, reject) => {
    if (process.platform !== 'win32' && opts.unlinkExisting !== false) {
      try {
        unlinkSync(socketPath);
      } catch {
        // path did not exist
      }
    }
    const server = createServer((sock) => {
      if (opts.detectRelay) {
        acceptWithRelayDetection(sock, opts, onConnection);
        return;
      }
      const transport = wrapSocket(sock, { maxMessage: opts.maxMessage });
      onConnection(transport, { relayed: false, socketOwner: true, socket: sock });
    });

    const onError = (err: Error) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      if (process.platform !== 'win32') {
        try {
          chmodSync(socketPath, 0o600);
        } catch (err) {
          server.close();
          reject(err instanceof Error ? err : new Error(String(err)));
          return;
        }
      }
      resolve({
        path: socketPath,
        server,
        close() {
          return new Promise<void>((res) => {
            server.close(() => {
              if (process.platform !== 'win32') {
                try {
                  unlinkSync(socketPath);
                } catch {
                  // already removed
                }
              }
              res();
            });
          });
        },
      });
    };

    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(socketPath);
  });
}
