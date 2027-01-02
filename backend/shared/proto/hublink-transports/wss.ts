// The executable and Electron share one TLS/WebSocket implementation. The
// Noise session takes the native connection before any lane callback starts.
import tls from 'node:tls';
import { getLoadedNativeAddonSync, type NativeLink, type NativeWireLimits, type NativeWssServer } from '../../native/index';
import { generateSelfSignedCert, parseSpkiPin, type SelfSignedCertOptions } from './cert';
import { nativeTransport } from './native';
import { MIN_MAX_MESSAGE, type Transport } from './transport';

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
      /** Optional additional SPKI pin checked after CA verification. */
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
  readonly onConnection?: (transport: Transport, req: { socket: Pick<NativeLink, 'remoteAddress' | 'remotePort'> }) => void;
}

const DEFAULT_MAX_CONNECTIONS = 16;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const DEFAULT_HIGH_WATER_MARK = 1 << 20; // 1 MiB
const DEFAULT_LOW_WATER_MARK = 256 << 10; // 256 KiB
const DEFAULT_PATH = '/hublink';

let systemTrustCache: string[] | null | undefined;

/** Node's bundled roots and the operating system's trusted certificates
 * (an operator's own CA), where this Node can read them; undefined leaves
 * Node's default. Read once. */
function systemTrust(): string[] | undefined {
  if (systemTrustCache === undefined) {
    const get = (tls as { getCACertificates?: (type?: string) => string[] }).getCACertificates;
    try {
      systemTrustCache = get ? [...new Set([...get('default'), ...get('system')])] : null;
    } catch {
      systemTrustCache = null;
    }
  }
  return systemTrustCache ?? [...tls.rootCertificates];
}

function runtime() {
  const addon = getLoadedNativeAddonSync();
  if (!addon) throw new WssTransportError('invalid_config', 'native WSS unavailable');
  return addon;
}

export function wssLimits(opts: WssClientOptions | WssServerOptions): NativeWireLimits {
  const high = opts.highWaterMark ?? DEFAULT_HIGH_WATER_MARK;
  const low = Math.min(opts.lowWaterMark ?? DEFAULT_LOW_WATER_MARK, high - 1);
  const timeoutMs = opts.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
  const maxMessage = opts.maxMessage ?? MIN_MAX_MESSAGE;
  if (
    ![high, low, timeoutMs, maxMessage].every((v) => Number.isSafeInteger(v) && v >= 0 && v <= 0xffffffff) ||
    !timeoutMs ||
    maxMessage < MIN_MAX_MESSAGE
  )
    throw new WssTransportError('invalid_config', 'invalid WSS limits');
  return { maxMessage, high, low, timeoutMs };
}

function failure(error: unknown) {
  if (error instanceof WssTransportError) return error;
  const message = error instanceof Error ? error.message : String(error);
  const code = /^\[(tls_pin_mismatch|tls_cert_expired|tls_cert_invalid|tls_cert_missing|insecure_scheme|invalid_config)\]/.exec(
    message,
  )?.[1];
  const cause = message.startsWith('[EADDRINUSE]') ? Object.assign(new Error(message), { code: 'EADDRINUSE' }) : error;
  return new WssTransportError((code as WssErrorCode) ?? 'connect_failed', message, { cause });
}

function wrap(link: NativeLink, maxMessage: number) {
  return nativeTransport(link, 'wss', maxMessage, () => new WssTransportError('message_too_large', 'WSS message too large'));
}

export async function connectWssTransport(opts: WssClientOptions): Promise<Transport> {
  let url: URL;
  try {
    url = new URL(opts.url);
  } catch {
    throw new WssTransportError('invalid_config', 'invalid WSS URL');
  }
  if (url.protocol !== 'wss:') throw new WssTransportError('insecure_scheme', 'expected wss://');
  const policy = wssLimits(opts);
  const tls = opts.tls;
  const ca = tls.mode === 'system' ? (tls.ca ?? systemTrust()) : undefined;
  const roots = ca === undefined ? undefined : (Array.isArray(ca) ? ca : [ca]).map((c) => c.toString());
  const dial = new (runtime().NativeDial)();
  const abort = () => dial.cancel();
  opts.signal?.addEventListener('abort', abort, { once: true });
  try {
    opts.signal?.throwIfAborted();
    const link = await dial.wss({
      url: url.href,
      limits: policy,
      pinned: tls.mode === 'pinned',
      roots,
      pin: tls.pinnedSpkiSha256 === undefined ? undefined : parseSpkiPin(tls.pinnedSpkiSha256),
      serverName: tls.servername,
      ignoreDates: tls.mode === 'pinned' && tls.ignoreDates === true,
      headers: opts.headers ?? {},
    });
    if (opts.signal?.aborted) {
      link.close('cancelled');
      opts.signal.throwIfAborted();
    }
    return wrap(link, policy.maxMessage);
  } catch (err) {
    throw failure(err);
  } finally {
    opts.signal?.removeEventListener('abort', abort);
  }
}

export class WssEndpointServer {
  private readonly opts: WssServerOptions;
  private readonly policy: NativeWireLimits;
  private listener?: NativeWssServer;
  private endpoint?: { url: string; port: number; spkiPin?: string };
  private cert?: string;
  private readonly active = new Set<Transport>();

  constructor(opts: WssServerOptions) {
    this.opts = opts;
    this.policy = wssLimits(opts);
    if (opts.maxConnections !== undefined && (!Number.isSafeInteger(opts.maxConnections) || opts.maxConnections < 1))
      throw new WssTransportError('invalid_config', 'invalid WSS connection limit');
  }
  get isEnabled() {
    return this.opts.enabled === true;
  }
  get isListening() {
    return !!this.listener;
  }
  get url() {
    return this.endpoint?.url;
  }
  get spkiPin() {
    return this.endpoint?.spkiPin;
  }
  get certPem() {
    return this.cert;
  }
  get activeConnectionCount() {
    return this.active.size;
  }

  async start() {
    if (!this.isEnabled) throw new WssTransportError('wss_disabled', 'WSS is disabled');
    if (this.endpoint) return this.endpoint;
    const host = this.opts.host ?? '127.0.0.1',
      path = this.opts.path ?? DEFAULT_PATH,
      tls = this.opts.tls;
    const { certPem, keyPem, spkiPin } =
      tls.mode === 'self-signed'
        ? generateSelfSignedCert(tls.certOptions)
        : { certPem: tls.cert.toString(), keyPem: tls.key.toString(), spkiPin: undefined };
    this.cert = certPem;
    try {
      const listener = await runtime().wssListen({
        host,
        port: this.opts.port ?? 0,
        path,
        cert: certPem,
        key: keyPem,
        maxConnections: this.opts.maxConnections ?? DEFAULT_MAX_CONNECTIONS,
        limits: this.policy,
      });
      this.listener = listener;
      const port = listener.port;
      const formatted = host.includes(':') ? '[' + host + ']' : host;
      this.endpoint = { url: `wss://${formatted}:${port}${path}`, port, spkiPin };
      void this.accept(listener);
      return this.endpoint;
    } catch (e) {
      throw failure(e);
    }
  }

  private async accept(listener: NativeWssServer) {
    while (this.listener === listener) {
      const link = await listener.accept();
      if (!link) return;
      if (this.listener !== listener) {
        link.close('server_closed');
        return;
      }
      const transport = wrap(link, this.policy.maxMessage);
      this.active.add(transport);
      transport.onClose(() => this.active.delete(transport));
      try {
        this.opts.onConnection?.(transport, { socket: link });
      } catch {
        transport.close('accept_failed');
      }
    }
  }

  async close(reason = 'server_closed') {
    const listener = this.listener;
    this.listener = undefined;
    this.endpoint = undefined;
    for (const transport of this.active) transport.close(reason);
    this.active.clear();
    await listener?.close();
  }
}
