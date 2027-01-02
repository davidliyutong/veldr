// A SOCKS5 listener on this computer's loopback that carries the connections
// of browser pages to one node. Any local process can connect to it, so it
// serves only the hosts its rules name.
import { createServer, type Server, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { pipeSocket } from '../../../backend/shared/proto/socketPipe';

const MAX_CONNECTIONS = 256;
const HANDSHAKE_MS = 10_000;

const enum Reply {
  Ok = 0,
  Failed = 1,
  NotAllowed = 2,
  Unsupported = 7,
}

export interface SocksTunnelOptions {
  allowed(host: string): boolean;
  /** Connects through the node; rejects when it cannot. */
  dial(host: string, port: number, signal: AbortSignal): Promise<Duplex>;
}

/** The next whole message of a handshake, or undefined until it is there. */
function request(buf: Buffer): { size: number; command: number; host: string; port: number } | undefined {
  if (buf.length < 5) return undefined;
  const type = buf[3]!;
  const start = type === 3 ? 5 : 4;
  const length = type === 1 ? 4 : type === 4 ? 16 : type === 3 ? buf[4]! : 0;
  const size = start + length + 2;
  if (buf.length < size) return undefined;
  const address = buf.subarray(start, start + length);
  const host =
    type === 1
      ? address.join('.')
      : type === 4
        ? Array.from({ length: 8 }, (_, i) => address.readUInt16BE(i * 2).toString(16)).join(':')
        : address.toString('latin1');
  return { size, command: buf[1]!, host: host.toLowerCase(), port: buf.readUInt16BE(size - 2) };
}

export class SocksTunnel {
  private readonly connections = new Map<Socket, { host?: string; abort: AbortController }>();

  private constructor(
    private readonly server: Server,
    private readonly o: SocksTunnelOptions,
    readonly port: number,
  ) {
    server.on('connection', (c) => this.accept(c));
  }

  static listen(o: SocksTunnelOptions): Promise<SocksTunnel> {
    return new Promise((resolve, reject) => {
      const server = createServer({ allowHalfOpen: true });
      server.maxConnections = MAX_CONNECTIONS;
      server.once('error', reject);
      server.listen({ host: '127.0.0.1', port: 0, exclusive: true }, () => {
        server.off('error', reject);
        // A listener that fails later refuses connections, which pages report.
        server.on('error', () => {});
        resolve(new SocksTunnel(server, o, (server.address() as { port: number }).port));
      });
    });
  }

  /** Ends the connections to hosts the rules no longer send here. */
  recheck(): void {
    for (const [socket, { host }] of this.connections) if (host !== undefined && !this.o.allowed(host)) socket.destroy();
  }

  close(): void {
    this.server.close();
    for (const socket of this.connections.keys()) socket.destroy();
  }

  private accept(socket: Socket): void {
    const entry: { host?: string; abort: AbortController } = { abort: new AbortController() };
    this.connections.set(socket, entry);
    socket.setNoDelay(true);
    socket.on('error', () => {});
    socket.once('close', () => {
      this.connections.delete(socket);
      entry.abort.abort();
    });
    socket.setTimeout(HANDSHAKE_MS, () => socket.destroy());
    const answer = (reply: Reply) => {
      const bytes = Buffer.from([5, reply, 0, 1, 0, 0, 0, 0, 0, 0]);
      if (reply === Reply.Ok) socket.write(bytes);
      else socket.end(bytes, () => socket.destroy());
    };
    let buf = Buffer.alloc(0);
    let greeted = false;
    const read = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf[0] !== 5 || buf.length > 1024) return void socket.destroy();
      if (!greeted) {
        if (buf.length < 2 || buf.length < 2 + buf[1]!) return;
        greeted = true;
        socket.write(Buffer.from([5, 0]));
        buf = buf.subarray(2 + buf[1]!);
        if (!buf.length) return;
      }
      const ask = request(buf);
      if (!ask) return;
      socket.off('data', read);
      socket.pause();
      socket.setTimeout(0);
      if (ask.command !== 1) return answer(Reply.Unsupported);
      if (!ask.port || !this.o.allowed(ask.host)) return answer(Reply.NotAllowed);
      entry.host = ask.host;
      const rest = buf.subarray(ask.size);
      this.o.dial(ask.host, ask.port, entry.abort.signal).then(
        (remote) => {
          remote.on('error', () => {});
          if (socket.destroyed || !this.o.allowed(ask.host)) {
            remote.destroy();
            socket.destroy();
            return;
          }
          answer(Reply.Ok);
          if (rest.length) socket.unshift(rest);
          void pipeSocket(socket, remote, remote);
        },
        () => answer(Reply.Failed),
      );
    };
    socket.on('data', read);
  }
}
