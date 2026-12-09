// Pure-Node X.509 self-signed ECDSA P-256 certificate generation and
// SubjectPublicKeyInfo (SPKI) SHA-256 pinning helpers for WSS direct endpoints
// (PLAN.md §8.1). Uses only `node:crypto` and `node:tls` — no external CLI tools.

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  createSign,
  generateKeyPairSync,
  randomBytes,
  timingSafeEqual,
  X509Certificate,
  type KeyObject,
} from 'node:crypto';
import type { PeerCertificate } from 'node:tls';

export interface SelfSignedCertOptions {
  /** Common Name in Subject / Issuer (default 'hublink-wss'). */
  readonly commonName?: string;
  /** DNS SAN entries (default ['localhost']). */
  readonly dnsNames?: readonly string[];
  /** IPv4 or IPv6 SAN entries (default ['127.0.0.1', '::1']). */
  readonly ipAddresses?: readonly string[];
  /** Validity duration in days (default 365; ignored if notAfter is provided). */
  readonly validDays?: number;
  /** Explicit validity start (default now - 60s). */
  readonly notBefore?: Date;
  /** Explicit validity end. */
  readonly notAfter?: Date;
  /** An ECDSA P-256 private key (PKCS#8 PEM) to certify instead of a new
   * one: a renewed certificate of the same key keeps its SPKI pin. */
  readonly keyPem?: string;
}

export interface GeneratedSelfSignedCert {
  readonly keyPem: string;
  readonly certPem: string;
  readonly certDer: Buffer;
  readonly spkiDer: Buffer;
  readonly spkiSha256: Buffer;
  /** Canonical QR pin string formatted as `sha256/<base64>`. */
  readonly spkiPin: string;
}

export type SpkiVerifyResult =
  | { readonly ok: true; readonly fingerprint: string; readonly digest: Buffer }
  | {
      readonly ok: false;
      readonly code: 'tls_cert_missing' | 'tls_cert_invalid' | 'tls_cert_expired' | 'tls_pin_mismatch';
      readonly reason: string;
      readonly actual?: string;
    };

/** Formats a 32-byte SHA-256 SPKI digest as `sha256/<base64>`. */
export function formatSpkiPin(digest: Uint8Array): string {
  if (digest.byteLength !== 32) {
    throw new RangeError(`SPKI SHA-256 digest must be 32 bytes, got ${digest.byteLength}`);
  }
  const buf = Buffer.isBuffer(digest) ? digest : Buffer.from(digest.buffer, digest.byteOffset, digest.byteLength);
  return `sha256/${buf.toString('base64')}`;
}

/** Parses an SPKI SHA-256 pin from Uint8Array, `sha256/<base64>`, `sha256:<hex>`,
 * 64-char hex, base64, or base64url into a 32-byte Buffer. */
export function parseSpkiPin(pin: string | Uint8Array): Buffer {
  if (pin instanceof Uint8Array) {
    if (pin.byteLength !== 32) {
      throw new RangeError(`SPKI SHA-256 pin must be 32 bytes, got ${pin.byteLength}`);
    }
    return Buffer.from(pin);
  }
  const trimmed = pin.trim();
  if (trimmed.length === 0) {
    throw new RangeError('empty SPKI SHA-256 pin');
  }
  const withoutPrefix = trimmed.startsWith('sha256/') ? trimmed.slice(7) : trimmed.startsWith('sha256:') ? trimmed.slice(7) : trimmed;

  // 64 hex chars (optionally colon-separated like OpenSSL fingerprints)
  const hexCandidate = withoutPrefix.replaceAll(':', '');
  if (/^[0-9a-fA-F]{64}$/.test(hexCandidate)) {
    return Buffer.from(hexCandidate, 'hex');
  }

  // Standard base64 or base64url encoding of 32 bytes (43 or 44 chars)
  if (/^[A-Za-z0-9+/_-]{43,44}={0,2}$/.test(withoutPrefix)) {
    const normalized = withoutPrefix.replaceAll('-', '+').replaceAll('_', '/');
    const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
    const decoded = Buffer.from(normalized + pad, 'base64');
    if (decoded.byteLength === 32) {
      return decoded;
    }
  }
  throw new RangeError(`invalid SPKI SHA-256 pin format: ${pin}`);
}

/** Computes the 32-byte SHA-256 digest of a certificate's SubjectPublicKeyInfo (DER). */
export function computeSpkiSha256(cert: Uint8Array | string | X509Certificate): Buffer {
  const x509 = cert instanceof X509Certificate ? cert : new X509Certificate(cert);
  const spkiDer = x509.publicKey.export({ type: 'spki', format: 'der' });
  return createHash('sha256').update(spkiDer).digest();
}

/** Verifies a TLS PeerCertificate (or raw DER bytes) against a pinned SPKI SHA-256 hash
 * using constant-time comparison, plus optional validity-window enforcement. */
export function verifyPeerCertSpki(
  peerCert: PeerCertificate | Uint8Array | undefined | null,
  expectedPin: string | Uint8Array,
  opts: { readonly now?: Date; readonly ignoreDates?: boolean } = {},
): SpkiVerifyResult {
  const expected = parseSpkiPin(expectedPin);

  let raw: Uint8Array | undefined;
  if (peerCert instanceof Uint8Array) {
    raw = peerCert;
  } else if (peerCert && peerCert.raw && peerCert.raw.byteLength > 0) {
    raw = peerCert.raw;
  }
  if (!raw || raw.byteLength === 0) {
    return { ok: false, code: 'tls_cert_missing', reason: 'peer did not present a TLS certificate' };
  }

  let x509: X509Certificate;
  try {
    x509 = new X509Certificate(raw);
  } catch (err) {
    return {
      ok: false,
      code: 'tls_cert_invalid',
      reason: `failed to parse peer X.509 certificate: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!opts.ignoreDates) {
    const nowMs = (opts.now ?? new Date()).getTime();
    const fromMs = Date.parse(x509.validFrom);
    const toMs = Date.parse(x509.validTo);
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || nowMs < fromMs || nowMs > toMs) {
      return {
        ok: false,
        code: 'tls_cert_expired',
        reason: `peer certificate outside validity window (${x509.validFrom} .. ${x509.validTo})`,
      };
    }
  }

  const digest = computeSpkiSha256(x509);
  const actual = formatSpkiPin(digest);
  if (!timingSafeEqual(digest, expected)) {
    return {
      ok: false,
      code: 'tls_pin_mismatch',
      reason: `peer certificate SPKI pin mismatch (expected ${formatSpkiPin(expected)}, got ${actual})`,
      actual,
    };
  }
  return { ok: true, fingerprint: actual, digest };
}

// ---------------------------------------------------------------------------
// Minimal ASN.1 DER X.509 v3 self-signed ECDSA P-256 certificate generator
// ---------------------------------------------------------------------------

function derLength(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Uint8Array): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLength(content.byteLength), content]);
}

function derSequence(items: readonly Uint8Array[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(items: readonly Uint8Array[]): Buffer {
  return derTag(0x31, Buffer.concat(items));
}

function derInteger(bytes: Uint8Array): Buffer {
  let start = 0;
  while (start < bytes.byteLength - 1 && bytes[start] === 0 && (bytes[start + 1]! & 0x80) === 0) {
    start++;
  }
  const slice = bytes.subarray(start);
  if (slice.byteLength === 0) return derTag(0x02, Buffer.from([0]));
  if ((slice[0]! & 0x80) !== 0) {
    return derTag(0x02, Buffer.concat([Buffer.from([0x00]), slice]));
  }
  return derTag(0x02, slice);
}

function derBitString(bytes: Uint8Array): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), bytes]));
}

function derOctetString(bytes: Uint8Array): Buffer {
  return derTag(0x04, bytes);
}

function derOid(arcs: readonly number[]): Buffer {
  const out: number[] = [arcs[0]! * 40 + arcs[1]!];
  for (let i = 2; i < arcs.length; i++) {
    let v = arcs[i]!;
    if (v < 0x80) {
      out.push(v);
    } else {
      const chunks: number[] = [v & 0x7f];
      v >>>= 7;
      while (v > 0) {
        chunks.unshift((v & 0x7f) | 0x80);
        v >>>= 7;
      }
      out.push(...chunks);
    }
  }
  return derTag(0x06, Buffer.from(out));
}

function derUtf8(str: string): Buffer {
  return derTag(0x0c, Buffer.from(str, 'utf8'));
}

function derTime(date: Date): Buffer {
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const y = date.getUTCFullYear();
  const body =
    `${pad2(date.getUTCMonth() + 1)}${pad2(date.getUTCDate())}` +
    `${pad2(date.getUTCHours())}${pad2(date.getUTCMinutes())}${pad2(date.getUTCSeconds())}Z`;
  if (y >= 1950 && y <= 2049) {
    return derTag(0x17, Buffer.from(pad2(y % 100) + body, 'ascii')); // UTCTime
  }
  return derTag(0x18, Buffer.from(String(y).padStart(4, '0') + body, 'ascii')); // GeneralizedTime
}

function encodeIpBytes(ip: string): Buffer | null {
  // IPv4
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) {
    const parts = ip.split('.').map(Number);
    if (parts.every((p) => p >= 0 && p <= 255)) {
      return Buffer.from(parts);
    }
    return null;
  }
  // IPv6 (handles :: shorthand)
  if (ip.includes(':')) {
    const halves = ip.split('::');
    if (halves.length > 2) return null;
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves[1] ? halves[1].split(':') : [];
    const missing = 8 - (left.length + right.length);
    if (halves.length === 1 && missing !== 0) return null;
    if (halves.length === 2 && missing < 1) return null;
    const groups = halves.length === 2 ? [...left, ...Array<string>(missing).fill('0'), ...right] : left;
    if (groups.length !== 8) return null;
    const out = Buffer.alloc(16);
    for (let i = 0; i < 8; i++) {
      const val = parseInt(groups[i]!, 16);
      if (!Number.isFinite(val) || val < 0 || val > 0xffff) return null;
      out.writeUInt16BE(val, i * 2);
    }
    return out;
  }
  return null;
}

function derToPem(label: string, der: Buffer): string {
  const b64 = der.toString('base64');
  const lines = b64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

// OIDs
const OID_ECDSA_WITH_SHA256 = [1, 2, 840, 10045, 4, 3, 2] as const;
const OID_COMMON_NAME = [2, 5, 4, 3] as const;
const OID_BASIC_CONSTRAINTS = [2, 5, 29, 19] as const;
const OID_SUBJECT_ALT_NAME = [2, 5, 29, 17] as const;

/** Generates a fresh self-signed ECDSA P-256 X.509 v3 certificate in pure Node crypto. */
export function generateSelfSignedCert(opts: SelfSignedCertOptions = {}): GeneratedSelfSignedCert {
  let publicKey: KeyObject;
  let privateKey: KeyObject;
  if (opts.keyPem) {
    privateKey = createPrivateKey(opts.keyPem);
    const curve = privateKey.asymmetricKeyDetails?.namedCurve;
    if (privateKey.asymmetricKeyType !== 'ec' || (curve !== 'prime256v1' && curve !== 'P-256')) {
      throw new RangeError('keyPem must be an ECDSA P-256 private key');
    }
    publicKey = createPublicKey(privateKey);
  } else {
    ({ publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }));
  }
  const spkiDer = Buffer.from(publicKey.export({ type: 'spki', format: 'der' }));
  const keyPem = String(privateKey.export({ type: 'pkcs8', format: 'pem' }));

  const commonName = opts.commonName ?? 'hublink-wss';
  const dnsNames = opts.dnsNames ?? ['localhost'];
  const ipAddresses = opts.ipAddresses ?? ['127.0.0.1', '::1'];
  const now = Date.now();
  const notBefore = opts.notBefore ?? new Date(now - 60_000);
  const notAfter = opts.notAfter ?? new Date(notBefore.getTime() + (opts.validDays ?? 365) * 86_400_000);

  // Positive 16-byte random serial number (high bit cleared).
  const serialBytes = randomBytes(16);
  serialBytes[0] = (serialBytes[0]! & 0x7f) | 0x01;

  const algId = derSequence([derOid(OID_ECDSA_WITH_SHA256)]);
  const name = derSequence([derSet([derSequence([derOid(OID_COMMON_NAME), derUtf8(commonName)])])]);
  const validity = derSequence([derTime(notBefore), derTime(notAfter)]);

  // Extensions: BasicConstraints (CA:FALSE) + SubjectAltName
  const extensions: Buffer[] = [
    derSequence([
      derOid(OID_BASIC_CONSTRAINTS),
      Buffer.from([0x01, 0x01, 0xff]), // critical: TRUE
      derOctetString(derSequence([])),
    ]),
  ];

  const sanEntries: Buffer[] = [];
  for (const dns of dnsNames) {
    sanEntries.push(derTag(0x82, Buffer.from(dns, 'ascii'))); // dNSName [2]
  }
  for (const ip of ipAddresses) {
    const ipBuf = encodeIpBytes(ip);
    if (ipBuf) sanEntries.push(derTag(0x87, ipBuf)); // iPAddress [7]
  }
  if (sanEntries.length > 0) {
    extensions.push(derSequence([derOid(OID_SUBJECT_ALT_NAME), derOctetString(derSequence(sanEntries))]));
  }

  const tbs = derSequence([
    derTag(0xa0, derInteger(Buffer.from([0x02]))), // version [0] EXPLICIT v3 (2)
    derInteger(serialBytes),
    algId,
    name,
    validity,
    name,
    spkiDer,
    derTag(0xa3, derSequence(extensions)), // extensions [3] EXPLICIT
  ]);

  const signer = createSign('SHA256');
  signer.update(tbs);
  const signature = signer.sign(privateKey);

  const certDer = derSequence([tbs, algId, derBitString(signature)]);
  const certPem = derToPem('CERTIFICATE', certDer);
  const spkiSha256 = createHash('sha256').update(spkiDer).digest();

  return {
    keyPem,
    certPem,
    certDer,
    spkiDer,
    spkiSha256,
    spkiPin: formatSpkiPin(spkiSha256),
  };
}
