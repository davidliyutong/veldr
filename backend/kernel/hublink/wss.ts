// Publishing WSS exposes only the Noise IK endpoint. Browsers require
// system-trusted TLS. The desktop app can also pin the self-signed key,
// kept beside the hub identity and reused across certificate renewals.
import { createSecureContext } from 'node:tls';
import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { read as readPrivate, write as writePrivate, type Sig } from '#shared/host/userfile.ts';
import type { Logger } from '#shared/lib/log.ts';
import { computeSpkiSha256, formatSpkiPin, generateSelfSignedCert } from '#shared/proto/hublink-transports/cert.ts';
import { network } from '#shared/host/network.ts';
import { WssEndpointServer, WssTransportError, wssLimits, type WssServerOptions } from '#shared/proto/hublink-transports/wss.ts';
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

type StoredCertRead =
  | { readonly kind: 'missing'; readonly sig: Sig }
  | { readonly kind: 'valid'; readonly cert: StoredCert; readonly sig: Sig }
  | { readonly kind: 'corrupt'; readonly sig: Sig };

class ConcurrentCertWrite extends Error {}

function readStored(file: string): StoredCertRead {
  let opened;
  try {
    opened = readPrivate(file, { private: true });
  } catch (e) {
    throw new WssEndpointError(RemoteErrorCode.WssCertUnreadable, `${file}: ${(e as Error).message}`);
  }
  if (opened.data === null) return { kind: 'missing', sig: opened.sig };
  try {
    const v = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(opened.data)) as Partial<StoredCert>;
    if (v.version !== 1 || typeof v.keyPem !== 'string' || typeof v.certPem !== 'string') {
      return { kind: 'corrupt', sig: opened.sig };
    }
    return { kind: 'valid', cert: v as StoredCert, sig: opened.sig };
  } catch {
    return { kind: 'corrupt', sig: opened.sig };
  }
}

function certFresh(certPem: string, now: number): boolean {
  try {
    return Date.parse(new X509Certificate(certPem).validTo) - now > RENEW_BEFORE_DAYS * DAY_MS;
  } catch {
    return false;
  }
}

/** The hub's self-signed certificate of file (created 0600 when missing,
 * refusing symlinks and non-regular files), certified again with the same key
 * when it expires within RENEW_BEFORE_DAYS. An empty file: a new one, kept
 * nowhere. Concurrent first starts or renewals adopt the winner's key. */
export function loadOrCreateSelfSignedCert(
  file: string,
  sanIPs: readonly string[] = [],
  now: number = Date.now(),
): { readonly certPem: string; readonly keyPem: string; readonly renewed: boolean } {
  const ipAddresses = [...new Set(['127.0.0.1', '::1', ...sanIPs])];
  if (!file) {
    const gen = generateSelfSignedCert({
      commonName: 'hublink-wss',
      ipAddresses,
      notBefore: new Date(now - 60_000),
      validDays: SELF_SIGNED_VALID_DAYS,
    });
    return { certPem: gen.certPem, keyPem: gen.keyPem, renewed: false };
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    const state = readStored(file);
    if (state.kind === 'valid' && certFresh(state.cert.certPem, now)) {
      return { certPem: state.cert.certPem, keyPem: state.cert.keyPem, renewed: false };
    }
    const gen = generateSelfSignedCert({
      commonName: 'hublink-wss',
      ipAddresses,
      notBefore: new Date(now - 60_000),
      validDays: SELF_SIGNED_VALID_DAYS,
      ...(state.kind === 'valid' ? { keyPem: state.cert.keyPem } : {}),
    });
    const payload = JSON.stringify({ version: 1, keyPem: gen.keyPem, certPem: gen.certPem } satisfies StoredCert, null, 2) + '\n';
    try {
      if (state.kind === 'missing') {
        writePrivate(file, payload, { mode: 'create', private: true });
      } else {
        writePrivate(file, payload, {
          expected: state.sig,
          private: true,
          changed: () => new ConcurrentCertWrite(),
        });
      }
      return { certPem: gen.certPem, keyPem: gen.keyPem, renewed: state.kind === 'valid' };
    } catch (e) {
      if ((state.kind === 'missing' && (e as NodeJS.ErrnoException).code === 'EEXIST') || e instanceof ConcurrentCertWrite) {
        continue;
      }
      throw e;
    }
  }

  const finalState = readStored(file);
  if (finalState.kind === 'valid') {
    return { certPem: finalState.cert.certPem, keyPem: finalState.cert.keyPem, renewed: false };
  }
  throw new WssEndpointError(RemoteErrorCode.WssCertUnreadable, `${file}: self-signed certificate changed concurrently`);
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
   * served. The TLS server cannot swap its certificate while it listens,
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
  return errno === 'EADDRINUSE' || message === 'EADDRINUSE'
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
  const options: WssServerOptions = {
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
  };
  let started: { url: string; port: number };
  let close: () => Promise<void>;
  try {
    if (network) {
      const server = await network.listen(
        {
          op: 'wss',
          host,
          port,
          path: WSS_PATH,
          cert: tls.cert,
          key: tls.key,
          maxConnections: MAX_WSS_CONNECTIONS,
          limits: wssLimits(options),
        },
        {
          accept: (connection, _relay, remote) => hublink.acceptCore(connection, 'network', remote),
        },
      );
      started = { url: `wss://${host.includes(':') ? '[' + host + ']' : host}:${server.port}${WSS_PATH}`, port: server.port };
      close = server.close;
    } else {
      const server = new WssEndpointServer(options);
      started = await server.start();
      close = () => server.close('server_shutdown');
    }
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
    close,
  };
}
