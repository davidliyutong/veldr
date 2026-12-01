// The hub's WSS direct endpoint (PLAN.md §8.1): a TLS WebSocket listener
// whose connections are hublink L0 transports (`kind: 'wss'`) handed to the
// HublinkServer, which requires Noise IK on them as on a relayed client.sock
// connection: a paired device's session, or an unknown device's pairing-only
// one. Nothing else is served on it (no HTTP routes, no socket-owner).
//
// Off unless a host enables it (`serve --wss-listen`). The certificate is one
// the clients trust (`--wss-cert`/`--wss-key`: a browser, the mobile PWA,
// needs a system-trusted one) or the hub's own self-signed one, which clients
// pin by its SPKI SHA-256 (the desktop app, a QR code). The self-signed key
// is kept beside the hub's identity (0600) and certified again before its
// certificate expires, so its pin does not change.
import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { write as writePrivate } from '#shared/host/userfile.ts';
import type { Logger } from '#shared/lib/log.ts';
import { computeSpkiSha256, formatSpkiPin, generateSelfSignedCert } from '#shared/proto/hublink-transports/cert.ts';
import { WssEndpointServer } from '#shared/proto/hublink-transports/wss.ts';
import type { HublinkServer } from './server.ts';

/** The path the endpoint upgrades (every other path is answered 404). */
export const WSS_PATH = '/hublink';
/** Validity of a self-signed certificate; it is certified again when less
 * than RENEW_BEFORE_DAYS remain. */
export const SELF_SIGNED_VALID_DAYS = 365;
export const RENEW_BEFORE_DAYS = 30;
/** Most concurrent WSS connections, handshaking or not (the hublink server
 * keeps its own cap on sessions). */
export const MAX_WSS_CONNECTIONS = 16;

const DAY_MS = 86_400_000;

export interface ListenAddress {
  readonly host: string;
  readonly port: number;
}

/** Parses `host:port` or `[ipv6]:port` (port 0: a free one). The host is
 * required, so listening on every interface (`0.0.0.0`, `[::]`) is always
 * written out. Throws a message for the flag otherwise. */
export function parseListenAddress(s: string): ListenAddress {
  const m = /^\[([^\]]+)\]:(\d{1,5})$/.exec(s) ?? /^([^:[\]]+):(\d{1,5})$/.exec(s);
  if (!m) throw new Error('expected host:port or [ipv6]:port');
  const host = m[1]!;
  const port = Number(m[2]);
  if (!Number.isInteger(port) || port > 65535) throw new Error(`port ${m[2]} out of range`);
  if (s.startsWith('[') && isIP(host) !== 6) throw new Error(`${host} is not an IPv6 address`);
  if (!isIP(host) && !/^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/.test(host)) throw new Error(`${host} is not a host name`);
  return { host, port };
}

interface StoredCert {
  version: 1;
  keyPem: string;
  certPem: string;
}

function readStored(file: string): StoredCert | null {
  try {
    const v = JSON.parse(readFileSync(file, 'utf8')) as Partial<StoredCert>;
    if (v.version !== 1 || typeof v.keyPem !== 'string' || typeof v.certPem !== 'string') return null;
    return v as StoredCert;
  } catch {
    return null;
  }
}

/** The hub's self-signed certificate of file (created 0600 when missing),
 * certified again with the same key when it expires within
 * RENEW_BEFORE_DAYS. An empty file: a new one, kept nowhere. */
export function loadOrCreateSelfSignedCert(
  file: string,
  sanIPs: readonly string[] = [],
  now: number = Date.now(),
): { readonly certPem: string; readonly keyPem: string; readonly renewed: boolean } {
  const stored = file ? readStored(file) : null;
  if (stored) {
    let validTo = 0;
    try {
      validTo = Date.parse(new X509Certificate(stored.certPem).validTo);
    } catch {
      validTo = 0;
    }
    if (validTo - now > RENEW_BEFORE_DAYS * DAY_MS) return { certPem: stored.certPem, keyPem: stored.keyPem, renewed: false };
  }
  const gen = generateSelfSignedCert({
    commonName: 'hublink-wss',
    ipAddresses: [...new Set(['127.0.0.1', '::1', ...sanIPs])],
    notBefore: new Date(now - 60_000),
    validDays: SELF_SIGNED_VALID_DAYS,
    ...(stored ? { keyPem: stored.keyPem } : {}),
  });
  if (file)
    writePrivate(file, JSON.stringify({ version: 1, keyPem: gen.keyPem, certPem: gen.certPem } satisfies StoredCert, null, 2) + '\n');
  return { certPem: gen.certPem, keyPem: gen.keyPem, renewed: stored !== null };
}

export interface WssEndpointOptions {
  /** Where to listen: `host:port` (parseListenAddress). */
  readonly listen: string;
  /** PEM files of a certificate (chain) and its key that clients trust;
   * both or neither. */
  readonly certFile?: string;
  readonly keyFile?: string;
  /** Where the self-signed certificate is kept when none is given. */
  readonly selfSignedFile?: string;
  readonly logger: Logger;
}

export interface WssEndpoint {
  /** `wss://host:port/hublink` as bound (the port chosen for port 0). */
  readonly url: string;
  /** The certificate's SPKI SHA-256 as clients pin it (`sha256/<base64>`). */
  readonly spkiPin: string;
  readonly selfSigned: boolean;
  close(): Promise<void>;
}

/** Starts the WSS endpoint and hands each connection to hublink as a
 * remote one. */
export async function startWssEndpoint(hublink: HublinkServer, o: WssEndpointOptions): Promise<WssEndpoint> {
  const { host, port } = parseListenAddress(o.listen);
  if (!o.certFile !== !o.keyFile) throw new Error('a certificate needs its key and a key its certificate');
  let cert: string;
  let key: string;
  let selfSigned = false;
  if (o.certFile && o.keyFile) {
    cert = readFileSync(o.certFile, 'utf8');
    key = readFileSync(o.keyFile, 'utf8');
  } else {
    const s = loadOrCreateSelfSignedCert(o.selfSignedFile ?? '', isIP(host) && host !== '0.0.0.0' && host !== '::' ? [host] : []);
    if (s.renewed) o.logger(`wss: self-signed certificate renewed (same key, same pin)`);
    cert = s.certPem;
    key = s.keyPem;
    selfSigned = true;
  }
  const spkiPin = formatSpkiPin(computeSpkiSha256(cert));
  const server = new WssEndpointServer({
    enabled: true,
    host,
    port,
    path: WSS_PATH,
    tls: { mode: 'provided', cert, key },
    maxConnections: MAX_WSS_CONNECTIONS,
    onConnection: (transport, req) => {
      const addr = req.socket.remoteAddress ?? '';
      const remote = addr ? `${addr.includes(':') ? `[${addr}]` : addr}:${req.socket.remotePort ?? 0}` : undefined;
      void hublink.acceptTransport(transport, remote ? { remote } : {});
    },
  });
  const started = await server.start();
  return {
    url: started.url,
    spkiPin,
    selfSigned,
    close: () => server.close('server_shutdown'),
  };
}
