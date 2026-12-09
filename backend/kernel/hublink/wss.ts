// The hub's WSS direct endpoint (PLAN.md §8.1): a TLS WebSocket listener
// whose connections are hublink L0 transports (`kind: 'wss'`) handed to the
// HublinkServer, which requires Noise IK on them as on a relayed client.sock
// connection: a paired device's session, or an unknown device's pairing-only
// one. Nothing else is served on it (no HTTP routes, no socket-owner).
//
// Off unless an administrator publishes it (`remote.wss.listen`, or
// `--wss-listen`; publisher.ts starts it). The certificate is one the
// clients trust (`remote.wss.cert`/`remote.wss.key`: a browser, the mobile
// PWA, needs a system-trusted one) or the hub's own self-signed one, which
// clients pin by its SPKI SHA-256 (the desktop app, a QR code). The
// self-signed key is kept beside the hub's identity (0600) and certified
// again before its certificate expires, so its pin does not change.
import { createSecureContext } from 'node:tls';
import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { write as writePrivate } from '#shared/host/userfile.ts';
import type { Logger } from '#shared/lib/log.ts';
import { computeSpkiSha256, formatSpkiPin, generateSelfSignedCert } from '#shared/proto/hublink-transports/cert.ts';
import { WssEndpointServer, WssTransportError } from '#shared/proto/hublink-transports/wss.ts';
import { isWildcardHost, parseListenAddress, WSS_PATH } from './listen.ts';
import { RemoteErrorCode } from './remote-types.ts';
import type { HublinkServer } from './server.ts';

export { parseListenAddress, WSS_PATH, type ListenAddress } from './listen.ts';

/** Validity of a self-signed certificate; it is certified again when less
 * than RENEW_BEFORE_DAYS remain. */
export const SELF_SIGNED_VALID_DAYS = 365;
export const RENEW_BEFORE_DAYS = 30;
/** Most concurrent WSS connections, handshaking or not (the hublink server
 * keeps its own cap on sessions). */
export const MAX_WSS_CONNECTIONS = 16;

const DAY_MS = 86_400_000;

/** Why the endpoint could not start or take its certificate. */
export class WssEndpointError extends Error {
  readonly code: RemoteErrorCode;
  constructor(code: RemoteErrorCode, message: string) {
    super(message);
    this.name = 'WssEndpointError';
    this.code = code;
  }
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

/** What the served certificate says: its subject, DNS names and end
 * (epoch ms). */
export interface WssCertInfo {
  readonly subject: string;
  readonly dnsNames: string[];
  readonly notAfter: number;
}

/** The subject, DNS names and end of a PEM certificate (its first one). */
export function certInfo(certPem: string): WssCertInfo {
  const x = new X509Certificate(certPem);
  const dnsNames = (x.subjectAltName ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.startsWith('DNS:'))
    .map((s) => s.slice('DNS:'.length));
  return { subject: x.subject.replace(/\n/g, ', '), dnsNames, notAfter: Date.parse(x.validTo) };
}

/** A certificate with its key, ready to serve. */
export interface WssTls {
  readonly cert: string;
  readonly key: string;
  readonly selfSigned: boolean;
  /** Whether the self-signed certificate was certified again. */
  readonly renewed: boolean;
  readonly spkiPin: string;
  readonly info: WssCertInfo;
}

export interface WssTlsSource {
  /** PEM files of a certificate (chain) and its key that clients trust;
   * both or neither. */
  readonly certFile?: string;
  readonly keyFile?: string;
  /** Where the self-signed certificate is kept when none is given. */
  readonly selfSignedFile?: string;
  /** The address listened on: a specific IP goes into the self-signed
   * certificate's names. */
  readonly host?: string;
}

/** Reads the certificate the endpoint serves: the operator's files, or the
 * hub's self-signed one (created or certified again when due). Throws
 * WssEndpointError: wss_cert_key_pair (a certificate without its key, or
 * a key that is not the certificate's), wss_cert_unreadable. */
export function loadWssTls(o: WssTlsSource): WssTls {
  if (!o.certFile !== !o.keyFile) {
    throw new WssEndpointError(RemoteErrorCode.WssCertKeyPair, 'a certificate needs its key and a key its certificate');
  }
  let cert: string;
  let key: string;
  let selfSigned = false;
  let renewed = false;
  if (o.certFile && o.keyFile) {
    try {
      cert = readFileSync(o.certFile, 'utf8');
      key = readFileSync(o.keyFile, 'utf8');
    } catch (e) {
      throw new WssEndpointError(RemoteErrorCode.WssCertUnreadable, (e as Error).message);
    }
  } else {
    const host = o.host ?? '';
    const s = loadOrCreateSelfSignedCert(o.selfSignedFile ?? '', isIP(host) && !isWildcardHost(host) ? [host] : []);
    cert = s.certPem;
    key = s.keyPem;
    selfSigned = true;
    renewed = s.renewed;
  }
  let info: WssCertInfo;
  let spkiPin: string;
  try {
    info = certInfo(cert);
    spkiPin = formatSpkiPin(computeSpkiSha256(cert));
  } catch (e) {
    throw new WssEndpointError(RemoteErrorCode.WssCertUnreadable, `not a PEM certificate: ${(e as Error).message}`);
  }
  try {
    createSecureContext({ cert, key });
  } catch (e) {
    throw new WssEndpointError(RemoteErrorCode.WssCertKeyPair, (e as Error).message);
  }
  return { cert, key, selfSigned, renewed, spkiPin, info };
}

export interface WssEndpointOptions extends Omit<WssTlsSource, 'host'> {
  /** Where to listen: `host:port` (parseListenAddress). */
  readonly listen: string;
  readonly logger: Logger;
}

export interface WssEndpoint {
  /** `wss://host:port/hublink` as bound (the port chosen for port 0). */
  readonly url: string;
  readonly host: string;
  readonly port: number;
  /** The certificate's SPKI SHA-256 as clients pin it (`sha256/<base64>`). */
  readonly spkiPin: string;
  readonly selfSigned: boolean;
  readonly cert: WssCertInfo;
  /** Reads the certificate again (the operator's files, or the self-signed
   * one certified again when due) and says whether it differs from the one
   * served. Bun's TLS server cannot swap its certificate while it listens,
   * so the publisher starts the endpoint again to serve a changed one.
   * Throws WssEndpointError; the certificate served stays. */
  certChanged(): boolean;
  close(): Promise<void>;
}

/** The code of a failure to listen: the address is taken, or the system
 * refuses it (a privileged port, an address of no interface). */
function listenFailure(e: unknown): WssEndpointError {
  const cause = e instanceof WssTransportError ? e.cause : e;
  const errno = (cause as NodeJS.ErrnoException | undefined)?.code;
  const message = (e as Error).message;
  return errno === 'EADDRINUSE'
    ? new WssEndpointError(RemoteErrorCode.WssAddressInUse, message)
    : new WssEndpointError(RemoteErrorCode.WssListenDenied, message);
}

/** Starts the WSS endpoint and hands each connection to hublink as a
 * remote one. Throws WssEndpointError. */
export async function startWssEndpoint(hublink: HublinkServer, o: WssEndpointOptions): Promise<WssEndpoint> {
  let address: { host: string; port: number };
  try {
    address = parseListenAddress(o.listen);
  } catch (e) {
    throw new WssEndpointError(RemoteErrorCode.WssListenDenied, (e as Error).message);
  }
  const { host, port } = address;
  const source: WssTlsSource = { certFile: o.certFile, keyFile: o.keyFile, selfSignedFile: o.selfSignedFile, host };
  let tls = loadWssTls(source);
  if (tls.renewed) o.logger(`wss: self-signed certificate renewed (same key, same pin)`);
  const server = new WssEndpointServer({
    enabled: true,
    host,
    port,
    path: WSS_PATH,
    tls: { mode: 'provided', cert: tls.cert, key: tls.key },
    maxConnections: MAX_WSS_CONNECTIONS,
    onConnection: (transport, req) => {
      const addr = req.socket.remoteAddress ?? '';
      const remote = addr ? `${addr.includes(':') ? `[${addr}]` : addr}:${req.socket.remotePort ?? 0}` : undefined;
      void hublink.acceptTransport(transport, remote ? { remote } : {});
    },
  });
  let started: { url: string; port: number };
  try {
    started = await server.start();
  } catch (e) {
    throw listenFailure(e);
  }
  return {
    url: started.url,
    host,
    port: started.port,
    get spkiPin() {
      return tls.spkiPin;
    },
    get selfSigned() {
      return tls.selfSigned;
    },
    get cert() {
      return tls.info;
    },
    certChanged() {
      const next = loadWssTls(source);
      if (next.renewed) o.logger(`wss: self-signed certificate renewed (same key, same pin)`);
      return next.cert !== tls.cert || next.key !== tls.key;
    },
    close: () => server.close('server_shutdown'),
  };
}
