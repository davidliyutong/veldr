// WSS Direct Endpoint client & dedicated server listener implementing hublink L0
// `Transport` (`kind: 'wss'`, single-pipe) per PLAN.md §8.1.
//
// Security & resource guardrails:
//   - Server listener is DISABLED unless explicitly enabled (`enabled: true`).
//   - Client requires `wss://` (rejects plaintext `ws://`).
//   - Client supports two explicit TLS verification modes:
//       1. `system`: system/CA-trusted certificate + hostname check via
//          `checkServerIdentity` (with optional belt-and-suspenders SPKI pin).
//       2. `pinned`: QR-pinned self-signed certificate verified by SPKI SHA-256
//          public key hash (`timingSafeEqual`) during TLS `secureConnect` BEFORE
//          any HTTP Upgrade bytes are written to the socket.
//   - Bounded server connections, maxPayload (`>= 65536`), binary-only frames,
//     and clean teardown with no orphan sockets.

import type { IncomingMessage } from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import tls, { type ConnectionOptions, type PeerCertificate, type TLSSocket } from 'node:tls';
import { URL } from 'node:url';

import { WebSocket, WebSocketServer, type RawData } from 'ws';

import { generateSelfSignedCert, verifyPeerCertSpki, type SelfSignedCertOptions } from './cert';
import { MIN_MAX_MESSAGE, type Lane, type Transport } from './transport';

export type WssErrorCode =
  | 'wss_disabled'
  | 'insecure_scheme'
  | 'invalid_config'
  | 'tls_pin_mismatch'
  | 'tls_cert_missing'
  | 'tls_cert_invalid'
  | 'tls_cert_expired'
  | 'connect_failed'
  | 'message_too_large';

export class WssTransportError extends Error {
  readonly code: WssErrorCode;
  /** cause: the system's error (its errno code), when there is one. */
  constructor(code: WssErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'WssTransportError';
    this.code = code;
  }
}

export type WssClientTlsConfig =
  | {
      /** Standard CA + hostname validation using system roots or explicit `ca`. */
      readonly mode: 'system';
      readonly ca?: string | Buffer | ReadonlyArray<string | Buffer>;
      readonly servername?: string;
      /** Optional additional SPKI SHA-256 pin checked inside checkServerIdentity. */
      readonly pinnedSpkiSha256?: string | Uint8Array;
    }
  | {
      /** QR-pinned self-signed certificate verified by SPKI public-key SHA-256 hash. */
      readonly mode: 'pinned';
      readonly pinnedSpkiSha256: string | Uint8Array;
      readonly servername?: string;
      readonly ignoreDates?: boolean;
    };

export interface WssClientOptions {
  readonly url: string;
  readonly tls: WssClientTlsConfig;
  /** Maximum single L0 message size in bytes (default 65536, must be >= 65536). */
  readonly maxMessage?: number;
  /** Connection + TLS + WebSocket handshake timeout in ms (default 10_000). */
  readonly handshakeTimeoutMs?: number;
  /** Optional custom HTTP headers sent ONLY after TLS verification succeeds. */
  readonly headers?: Readonly<Record<string, string>>;
  /** BufferedAmount high-water mark for backpressure (default 1 MiB). */
  readonly highWaterMark?: number;
  /** BufferedAmount low-water mark for drain emission (default 256 KiB). */
  readonly lowWaterMark?: number;
  /** Optional AbortSignal to cancel connection setup. */
  readonly signal?: AbortSignal;
}

export type WssServerTlsConfig =
  | {
      readonly mode: 'provided';
      readonly cert: string | Buffer;
      readonly key: string | Buffer;
      readonly ca?: string | Buffer;
    }
  | {
      readonly mode: 'self-signed';
      readonly certOptions?: SelfSignedCertOptions;
    };

export interface WssServerOptions {
  /** Listener is disabled unless explicitly set to true (PLAN.md §8.1). Default: false. */
  readonly enabled?: boolean;
  readonly host?: string;
  readonly port?: number;
  /** Allowed WebSocket upgrade path (default '/hublink'). */
  readonly path?: string;
  readonly tls: WssServerTlsConfig;
  /** Maximum concurrent WSS client connections (default 16). */
  readonly maxConnections?: number;
  /** Maximum single L0 message size in bytes (default 65536, must be >= 65536). */
  readonly maxMessage?: number;
  /** Maximum time allowed for TLS + HTTP upgrade handshake in ms (default 10_000). */
  readonly handshakeTimeoutMs?: number;
  readonly highWaterMark?: number;
  readonly lowWaterMark?: number;
  readonly onConnection?: (transport: Transport, req: IncomingMessage) => void;
}

const DEFAULT_MAX_CONNECTIONS = 16;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const DEFAULT_HIGH_WATER_MARK = 1 << 20; // 1 MiB
const DEFAULT_LOW_WATER_MARK = 256 << 10; // 256 KiB
const DEFAULT_PATH = '/hublink';

function rawDataToUint8Array(data: RawData): Uint8Array {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data as Uint8Array);
}

interface WrapWsOptions {
  readonly maxMessage: number;
  readonly highWaterMark: number;
  readonly lowWaterMark: number;
  readonly onDestroy?: (reason: string) => void;
}

/** Wraps an open WebSocket as a single-pipe hublink L0 Transport (`kind: 'wss'`). */
export function wrapWebSocketTransport(ws: WebSocket, opts: WrapWsOptions): Transport {
  const { maxMessage, highWaterMark, lowWaterMark } = opts;
  if (!Number.isInteger(maxMessage) || maxMessage < MIN_MAX_MESSAGE) {
    throw new WssTransportError('invalid_config', `maxMessage must be >= ${MIN_MAX_MESSAGE}, got ${maxMessage}`);
  }

  const drainListeners = new Set<() => void>();
  const closeListeners = new Set<(reason: string) => void>();
  let messageHandler: ((msg: Uint8Array) => void) | undefined;
  const preQueue: Uint8Array[] = [];
  let preQueueBytes = 0;
  const preQueueCap = Math.max(maxMessage * 16, 4 << 20);
  let paused = false;
  let closed = false;
  let closeReason = '';

  const finish = (reason: string, closeCode?: number) => {
    if (closed) return;
    closed = true;
    closeReason = reason;
    preQueue.length = 0;
    preQueueBytes = 0;
    drainListeners.clear();
    messageHandler = undefined;
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      try {
        if (closeCode !== undefined) {
          ws.close(closeCode, reason.slice(0, 120));
        } else {
          ws.close(1000, reason.slice(0, 120));
        }
      } catch {
        try {
          ws.terminate();
        } catch {
          // ignore
        }
      }
    }
    try {
      opts.onDestroy?.(reason);
    } catch {
      // best effort
    }
    const listeners = [...closeListeners];
    closeListeners.clear();
    for (const fn of listeners) fn(reason);
  };

  const checkDrain = () => {
    if (closed || !paused) return;
    if (ws.bufferedAmount <= lowWaterMark) {
      paused = false;
      for (const fn of [...drainListeners]) {
        if (closed) break;
        fn();
      }
    }
  };

  ws.on('message', (data: RawData, isBinary: boolean) => {
    if (closed) return;
    if (!isBinary) {
      finish('protocol_error:text_frame', 1003);
      return;
    }
    const msg = rawDataToUint8Array(data);
    if (msg.byteLength > maxMessage) {
      finish('message_too_large', 1009);
      return;
    }
    if (messageHandler) {
      messageHandler(msg);
      return;
    }
    if (preQueueBytes + msg.byteLength > preQueueCap) {
      finish('pre_handler_overflow', 1008);
      return;
    }
    preQueue.push(msg);
    preQueueBytes += msg.byteLength;
  });

  ws.on('close', (code, reasonBuf) => {
    const text = reasonBuf?.length ? reasonBuf.toString('utf8') : '';
    finish(text || `ws_closed:${code}`);
  });

  ws.on('error', (err) => {
    finish(`ws_error:${err.message}`);
  });

  // Also observe underlying TCP/TLS socket drain events when available.
  const rawSocket = (ws as unknown as { _socket?: Partial<Duplex> })._socket;
  if (rawSocket && typeof rawSocket.on === 'function') {
    rawSocket.on('drain', checkDrain);
  }

  const lane: Lane = {
    send(msg: Uint8Array): boolean {
      if (closed || ws.readyState !== WebSocket.OPEN) return false;
      if (msg.byteLength > maxMessage) {
        throw new WssTransportError('message_too_large', `wss message ${msg.byteLength} exceeds maxMessage ${maxMessage}`);
      }
      ws.send(msg, { binary: true }, (err) => {
        if (err && !closed) {
          finish(`ws_send_error:${err.message}`);
          return;
        }
        checkDrain();
      });
      if (ws.bufferedAmount >= highWaterMark) {
        paused = true;
        return false;
      }
      return !paused && !closed;
    },
    onDrain(fn: () => void): void {
      if (closed) return;
      drainListeners.add(fn);
    },
    onMessage(fn: (msg: Uint8Array) => void): void {
      messageHandler = fn;
      if (closed) return;
      while (preQueue.length > 0 && !closed && messageHandler) {
        const next = preQueue.shift()!;
        preQueueBytes -= next.byteLength;
        messageHandler(next);
      }
    },
  };

  return {
    kind: 'wss',
    maxMessage,
    lanes: { control: lane, events: lane, bulk: lane },
    close(reason = 'closed') {
      finish(reason);
    },
    onClose(fn: (reason: string) => void) {
      if (closed) {
        const r = closeReason;
        queueMicrotask(() => fn(r));
        return;
      }
      closeListeners.add(fn);
    },
  };
}

/** Creates an https.Agent that performs SPKI public-key pin verification on TLS
 * `secureConnect` BEFORE handing the socket to HTTP Upgrade — guaranteeing zero
 * application or upgrade bytes are sent to an unpinned peer. */
function createPinnedHttpsAgent(
  pinnedSpkiSha256: string | Uint8Array,
  opts: { readonly servername?: string; readonly ignoreDates?: boolean; readonly timeoutMs: number },
): https.Agent {
  class PinnedTlsAgent extends https.Agent {
    override createConnection(
      options: https.RequestOptions,
      oncreate?: (err: Error | null, stream: Duplex) => void,
    ): Duplex | null | undefined {
      const host = String(options.host ?? options.hostname ?? '127.0.0.1');
      const port = Number(options.port ?? 443);
      const tlsOpts: ConnectionOptions = {
        host,
        port,
        servername: opts.servername ?? (typeof options.servername === 'string' ? options.servername : undefined),
        // Self-signed certs are authenticated strictly by SPKI pin below before any data flows.
        rejectUnauthorized: false,
      };
      const socket = tls.connect(tlsOpts);
      let done = false;
      const finish = (err: Error | null) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        socket.off('secureConnect', onSecureConnect);
        socket.off('error', onError);
        if (err) {
          // Swallow any late teardown error after rejecting via oncreate(err).
          socket.on('error', () => {});
          socket.destroy();
        }
        oncreate?.(err, socket);
      };

      const timer = setTimeout(() => {
        finish(new WssTransportError('connect_failed', `TLS handshake timed out after ${opts.timeoutMs}ms`));
      }, opts.timeoutMs);
      timer.unref?.();

      const onError = (err: Error) => {
        finish(err);
      };

      const onSecureConnect = () => {
        const peerCert = socket.getPeerCertificate(false);
        const verdict = verifyPeerCertSpki(peerCert, pinnedSpkiSha256, { ignoreDates: opts.ignoreDates });
        if (!verdict.ok) {
          finish(new WssTransportError(verdict.code, verdict.reason));
          return;
        }
        finish(null);
      };

      socket.once('secureConnect', onSecureConnect);
      socket.once('error', onError);
      return undefined;
    }
  }

  return new PinnedTlsAgent({ keepAlive: false });
}

/** Connects to a WSS direct endpoint (`wss://...`) with either system CA verification
 * or QR-pinned self-signed SPKI public-key verification, returning an L0 `Transport`. */
export function connectWssTransport(opts: WssClientOptions): Promise<Transport> {
  const maxMessage = opts.maxMessage ?? MIN_MAX_MESSAGE;
  if (!Number.isInteger(maxMessage) || maxMessage < MIN_MAX_MESSAGE) {
    return Promise.reject(new WssTransportError('invalid_config', `maxMessage must be >= ${MIN_MAX_MESSAGE}, got ${maxMessage}`));
  }

  let parsed: URL;
  try {
    parsed = new URL(opts.url);
  } catch {
    return Promise.reject(new WssTransportError('invalid_config', `invalid WSS endpoint URL: ${opts.url}`));
  }
  if (parsed.protocol !== 'wss:') {
    return Promise.reject(new WssTransportError('insecure_scheme', `WSS direct endpoint requires wss://, got ${parsed.protocol}`));
  }

  const handshakeTimeoutMs = opts.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
  const highWaterMark = opts.highWaterMark ?? DEFAULT_HIGH_WATER_MARK;
  const lowWaterMark = Math.min(opts.lowWaterMark ?? DEFAULT_LOW_WATER_MARK, Math.max(0, highWaterMark - 1));

  if (opts.signal?.aborted) {
    return Promise.reject(new WssTransportError('connect_failed', 'aborted before connect'));
  }

  return new Promise<Transport>((resolve, reject) => {
    let settled = false;
    let agent: https.Agent | undefined;
    let pinFailure: WssTransportError | undefined;

    const cleanupAgent = () => {
      if (agent) {
        try {
          agent.destroy();
        } catch {
          // ignore
        }
        agent = undefined;
      }
    };

    const wsOptions: ConstructorParameters<typeof WebSocket>[2] = {
      handshakeTimeout: handshakeTimeoutMs,
      maxPayload: maxMessage,
      headers: opts.headers ? { ...opts.headers } : undefined,
      perMessageDeflate: false,
    };

    if (opts.tls.mode === 'pinned') {
      agent = createPinnedHttpsAgent(opts.tls.pinnedSpkiSha256, {
        servername: opts.tls.servername,
        ignoreDates: opts.tls.ignoreDates,
        timeoutMs: handshakeTimeoutMs,
      });
      wsOptions.agent = agent;
    } else {
      const sysTls = opts.tls;
      const agentOpts: https.AgentOptions = {
        keepAlive: false,
        rejectUnauthorized: true,
        ca: Array.isArray(sysTls.ca) ? [...sysTls.ca] : (sysTls.ca as string | Buffer | undefined),
        servername: sysTls.servername,
        checkServerIdentity: (host: string, cert: PeerCertificate) => {
          const hostErr = tls.checkServerIdentity(host, cert);
          if (hostErr) return hostErr;
          if (sysTls.pinnedSpkiSha256 !== undefined) {
            const verdict = verifyPeerCertSpki(cert, sysTls.pinnedSpkiSha256);
            if (!verdict.ok) {
              pinFailure = new WssTransportError(verdict.code, verdict.reason);
              return pinFailure;
            }
          }
          return undefined;
        },
      };
      agent = new https.Agent(agentOpts);
      wsOptions.agent = agent;
    }

    const ws = new WebSocket(parsed.toString(), wsOptions);

    const onAbort = () => {
      if (settled) return;
      settled = true;
      ws.terminate();
      cleanupAgent();
      reject(new WssTransportError('connect_failed', 'aborted during connect'));
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    ws.once('open', () => {
      if (settled) return;
      // Defense-in-depth re-verification of SPKI pin on the live TLSSocket.
      if (opts.tls.mode === 'pinned') {
        const sock = (ws as unknown as { _socket?: TLSSocket })._socket;
        const peerCert = sock && typeof sock.getPeerCertificate === 'function' ? sock.getPeerCertificate(false) : undefined;
        const verdict = verifyPeerCertSpki(peerCert, opts.tls.pinnedSpkiSha256, { ignoreDates: opts.tls.ignoreDates });
        if (!verdict.ok) {
          settled = true;
          opts.signal?.removeEventListener('abort', onAbort);
          ws.terminate();
          cleanupAgent();
          reject(new WssTransportError(verdict.code, verdict.reason));
          return;
        }
      }
      settled = true;
      opts.signal?.removeEventListener('abort', onAbort);
      resolve(
        wrapWebSocketTransport(ws, {
          maxMessage,
          highWaterMark,
          lowWaterMark,
          onDestroy: cleanupAgent,
        }),
      );
    });

    ws.once('error', (err) => {
      if (settled) return;
      settled = true;
      opts.signal?.removeEventListener('abort', onAbort);
      cleanupAgent();
      if (err instanceof WssTransportError) {
        reject(err);
      } else if (pinFailure) {
        reject(pinFailure);
      } else {
        reject(new WssTransportError('connect_failed', err.message, { cause: err }));
      }
    });

    ws.once('unexpected-response', (_req, res) => {
      if (settled) return;
      settled = true;
      opts.signal?.removeEventListener('abort', onAbort);
      res.resume();
      ws.terminate();
      cleanupAgent();
      reject(new WssTransportError('connect_failed', `unexpected HTTP status ${res.statusCode ?? 'unknown'}`));
    });
  });
}

/** Dedicated HTTPS/WSS direct endpoint listener for a Hub (disabled unless enabled=true). */
export class WssEndpointServer {
  private readonly enabled: boolean;
  private readonly host: string;
  private readonly port: number;
  private readonly path: string;
  private readonly tlsConfig: WssServerTlsConfig;
  private readonly maxConnections: number;
  private readonly maxMessage: number;
  private readonly handshakeTimeoutMs: number;
  private readonly highWaterMark: number;
  private readonly lowWaterMark: number;
  private readonly onConnection?: (transport: Transport, req: IncomingMessage) => void;

  private server: https.Server | undefined;
  private wss: WebSocketServer | undefined;
  private _certPem: string | undefined;
  private _spkiPin: string | undefined;
  private _url: string | undefined;
  private readonly active = new Set<Transport>();

  constructor(opts: WssServerOptions) {
    this.enabled = opts.enabled ?? false;
    this.host = opts.host ?? '127.0.0.1';
    this.port = opts.port ?? 0;
    this.path = opts.path ?? DEFAULT_PATH;
    this.tlsConfig = opts.tls;
    this.maxConnections = opts.maxConnections ?? DEFAULT_MAX_CONNECTIONS;
    this.maxMessage = opts.maxMessage ?? MIN_MAX_MESSAGE;
    this.handshakeTimeoutMs = opts.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this.highWaterMark = opts.highWaterMark ?? DEFAULT_HIGH_WATER_MARK;
    this.lowWaterMark = Math.min(opts.lowWaterMark ?? DEFAULT_LOW_WATER_MARK, Math.max(0, this.highWaterMark - 1));
    this.onConnection = opts.onConnection;

    if (!Number.isInteger(this.maxMessage) || this.maxMessage < MIN_MAX_MESSAGE) {
      throw new WssTransportError('invalid_config', `maxMessage must be >= ${MIN_MAX_MESSAGE}, got ${this.maxMessage}`);
    }
    if (!Number.isInteger(this.maxConnections) || this.maxConnections < 1) {
      throw new WssTransportError('invalid_config', `maxConnections must be >= 1, got ${this.maxConnections}`);
    }
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  get isListening(): boolean {
    return this.server !== undefined && this.server.listening;
  }

  get url(): string | undefined {
    return this._url;
  }

  get spkiPin(): string | undefined {
    return this._spkiPin;
  }

  get certPem(): string | undefined {
    return this._certPem;
  }

  get activeConnectionCount(): number {
    return this.active.size;
  }

  async start(): Promise<{ readonly url: string; readonly port: number; readonly spkiPin?: string }> {
    if (!this.enabled) {
      throw new WssTransportError('wss_disabled', 'WSS direct endpoint listener is disabled');
    }
    if (this.server) {
      const addr = this.server.address() as AddressInfo;
      return { url: this._url!, port: addr.port, spkiPin: this._spkiPin };
    }

    let cert: string | Buffer;
    let key: string | Buffer;
    let ca: string | Buffer | undefined;

    if (this.tlsConfig.mode === 'self-signed') {
      const generated = generateSelfSignedCert(this.tlsConfig.certOptions);
      cert = generated.certPem;
      key = generated.keyPem;
      this._certPem = generated.certPem;
      this._spkiPin = generated.spkiPin;
    } else {
      cert = this.tlsConfig.cert;
      key = this.tlsConfig.key;
      ca = this.tlsConfig.ca;
      this._certPem = Buffer.isBuffer(cert) ? cert.toString('utf8') : cert;
    }

    const server = https.createServer({ cert, key, ca, handshakeTimeout: this.handshakeTimeoutMs }, (_req, res) => {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
    });

    const wss = new WebSocketServer({
      noServer: true,
      maxPayload: this.maxMessage,
      perMessageDeflate: false,
    });

    server.on('upgrade', (req, socket, head) => {
      const reqPath = (req.url ?? '').split('?')[0];
      if (reqPath !== this.path) {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      if (this.active.size >= this.maxConnections) {
        socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        const transport = wrapWebSocketTransport(ws, {
          maxMessage: this.maxMessage,
          highWaterMark: this.highWaterMark,
          lowWaterMark: this.lowWaterMark,
          onDestroy: () => {
            this.active.delete(transport);
          },
        });
        this.active.add(transport);
        this.onConnection?.(transport, req);
      });
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off('listening', onListening);
        reject(new WssTransportError('connect_failed', err.message, { cause: err }));
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(this.port, this.host);
    });

    const addr = server.address() as AddressInfo;
    const hostFormatted = addr.family === 'IPv6' ? `[${addr.address}]` : addr.address;
    this.server = server;
    this.wss = wss;
    this._url = `wss://${hostFormatted}:${addr.port}${this.path}`;
    return { url: this._url, port: addr.port, spkiPin: this._spkiPin };
  }

  async close(reason = 'server_closed'): Promise<void> {
    for (const transport of [...this.active]) {
      transport.close(reason);
    }
    this.active.clear();

    const wss = this.wss;
    const server = this.server;
    this.wss = undefined;
    this.server = undefined;
    this._url = undefined;

    if (wss) {
      for (const client of wss.clients) {
        try {
          client.terminate();
        } catch {
          // ignore
        }
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
}
