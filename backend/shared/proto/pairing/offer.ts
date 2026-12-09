// The pairing offer a hub shows as a QR code and as text to copy, both its
// text form (docs/features/46-remote-mode.md): which hub (its id and the
// static key a device pins), the one-time pairing code and until when it
// holds, the device class it pairs, and where to reach the hub (WSS
// endpoints with their certificate pins, an SSH target). The hub, the desktop app and the mobile
// PWA's browser bundle run it: it uses no Node API.
//
// Version 1 is the cloud QR payload (mobile/src/auth/pairing.ts
// parseQrPairingPayload); this is version 2. Fields a version 2 parser does
// not know are dropped, so later additions stay optional.
import { SLUG, validInstance } from '../../lib/brand';
import { PAIR_DEVICE_CLASSES, normalizePairingCode, type PairDeviceClass } from '../hublink/pairing';

export const PAIRING_OFFER_VERSION = 2;
export const PAIRING_OFFER_TYPE = 'hublink-pair';
/** The text form is `<slug>-pair:<base64url(JSON)>`. */
export const PAIRING_OFFER_SCHEME = `${SLUG}-pair:`;

/** Longest text parsePairingOffer reads. */
export const MAX_OFFER_TEXT = 8192;
export const MAX_OFFER_NAME = 64;
export const MAX_OFFER_WSS = 4;
export const MAX_OFFER_URL = 256;
export const MAX_OFFER_BIN = 512;

export interface PairingOfferWss {
  /** A `wss://` URL of the hub's WSS endpoint. */
  readonly url: string;
  /** Its certificate's SPKI pin, `sha256/<base64>`, when clients cannot use the system's trust. */
  readonly pin?: string;
}

/** Where `<slug> dial` reaches the hub over SSH; the device asks for what is missing. */
export interface PairingOfferSsh {
  readonly user?: string;
  readonly host?: string;
  readonly instance?: string;
  /** Absolute path of the hub's binary on its host. */
  readonly bin?: string;
}

export interface PairingOffer {
  readonly v: typeof PAIRING_OFFER_VERSION;
  readonly t: typeof PAIRING_OFFER_TYPE;
  /** The hub's id: 32 lowercase hex. */
  readonly hub: string;
  /** The hub's static X25519 public key: base64url of 32 bytes, unpadded. */
  readonly key: string;
  /** The hub's display name. */
  readonly name?: string;
  /** The pairing code, normalized (normalizePairingCode). */
  readonly code: string;
  /** Epoch ms when the code stops pairing. */
  readonly exp: number;
  /** The device class the code pairs. */
  readonly cls: PairDeviceClass;
  readonly wss?: readonly PairingOfferWss[];
  readonly ssh?: PairingOfferSsh;
}

export const PairingOfferErrorCode = {
  Invalid: 'invalid_offer',
  Expired: 'offer_expired',
  UnsupportedVersion: 'unsupported_offer_version',
} as const;
export type PairingOfferErrorCode = (typeof PairingOfferErrorCode)[keyof typeof PairingOfferErrorCode];

export class PairingOfferError extends Error {
  readonly code: PairingOfferErrorCode;
  constructor(code: PairingOfferErrorCode, message: string) {
    super(message);
    this.name = 'PairingOfferError';
    this.code = code;
  }
}

const invalid = (message: string) => new PairingOfferError(PairingOfferErrorCode.Invalid, message);

const HUB_ID_RE = /^[0-9a-f]{32}$/;
// 43 characters hold 258 bits: the last one's two low bits are zero for 32 bytes.
const KEY_RE = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
// Standard base64 of 32 bytes: 43 characters, the last with two zero bits, and one '='.
const PIN_RE = /^sha256\/[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/;
// Never starting with '-', which ssh would read as an option.
const SSH_USER_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;
const SSH_HOST_RE = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,252}$/;
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function base64UrlEncode(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.byteLength; i += 3) {
    const rest = bytes.byteLength - i;
    const n = (bytes[i]! << 16) | (rest > 1 ? bytes[i + 1]! << 8 : 0) | (rest > 2 ? bytes[i + 2]! : 0);
    out += B64URL[(n >>> 18) & 63]! + B64URL[(n >>> 12) & 63]!;
    if (rest > 1) out += B64URL[(n >>> 6) & 63]!;
    if (rest > 2) out += B64URL[n & 63]!;
  }
  return out;
}

/** Unpadded base64url, or null when it is not canonical. */
function base64UrlDecode(text: string): Uint8Array | null {
  if (!BASE64URL_RE.test(text) || text.length % 4 === 1) return null;
  const out = new Uint8Array(Math.floor((text.length * 3) / 4));
  let acc = 0;
  let bits = 0;
  let j = 0;
  for (const ch of text) {
    acc = ((acc << 6) | B64URL.indexOf(ch)) & 0xfff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[j++] = (acc >>> bits) & 0xff;
    }
  }
  return (acc & ((1 << bits) - 1)) === 0 ? out : null;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const plainText = (v: unknown, max: number): v is string =>
  typeof v === 'string' && v.trim() !== '' && v.length <= max && !CONTROL_RE.test(v);

const CONTROL_ALL_RE = /[\u0000-\u001f\u007f-\u009f]/g;
// A UTF-16 surrogate pair, or half of one, which UTF-8 cannot carry (it
// would arrive as U+FFFD): the halves are dropped, the pairs kept.
const SURROGATES_RE = /[\ud800-\udbff][\udc00-\udfff]|[\ud800-\udfff]/g;

/** A hub's name as its offers carry it and it tells its devices (`hub_name`
 * of `GET /api/backend/config`): without control characters or half
 * characters, trimmed, at most MAX_OFFER_NAME UTF-16 units, cut between
 * characters; undefined when nothing is left. Any script is kept as it is
 * (a host named `张三的MacBook Pro`). */
export function cleanHubName(raw: string): string | undefined {
  let name = raw
    .replace(CONTROL_ALL_RE, '')
    .replace(SURROGATES_RE, (s) => (s.length === 2 ? s : ''))
    .trim();
  if (name.length > MAX_OFFER_NAME) {
    name = name.slice(0, MAX_OFFER_NAME);
    if (/[\ud800-\udbff]$/.test(name)) name = name.slice(0, -1);
    name = name.trim();
  }
  return name || undefined;
}

function checkWss(raw: unknown): PairingOfferWss[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_OFFER_WSS) {
    throw invalid(`wss must list 1 to ${MAX_OFFER_WSS} endpoints`);
  }
  return raw.map((ep: unknown) => {
    if (!isRecord(ep) || !plainText(ep.url, MAX_OFFER_URL)) throw invalid('a wss endpoint has no usable url');
    let url: URL;
    try {
      url = new URL(ep.url);
    } catch {
      throw invalid('a wss endpoint url is malformed');
    }
    if (url.protocol !== 'wss:' || !url.hostname || url.username || url.password) {
      throw invalid('a wss endpoint url must be wss:// without credentials');
    }
    if (ep.pin === undefined) return { url: ep.url };
    if (typeof ep.pin !== 'string' || !PIN_RE.test(ep.pin)) throw invalid('a wss endpoint pin must be sha256/<base64 of 32 bytes>');
    return { url: ep.url, pin: ep.pin };
  });
}

function checkSsh(raw: unknown): PairingOfferSsh {
  if (!isRecord(raw)) throw invalid('ssh must be an object');
  const { user, host, instance, bin } = raw;
  if (user !== undefined && (typeof user !== 'string' || !SSH_USER_RE.test(user))) throw invalid('ssh user is not a user name');
  if (host !== undefined && (typeof host !== 'string' || !SSH_HOST_RE.test(host))) throw invalid('ssh host is not a host name');
  if (instance !== undefined && (typeof instance !== 'string' || instance === '' || !validInstance(instance))) {
    throw invalid('ssh instance is not an instance name');
  }
  if (bin !== undefined && (!plainText(bin, MAX_OFFER_BIN) || !bin.startsWith('/'))) throw invalid('ssh bin must be an absolute path');
  return {
    ...(user !== undefined ? { user } : {}),
    ...(host !== undefined ? { host } : {}),
    ...(instance !== undefined ? { instance } : {}),
    ...(bin !== undefined ? { bin } : {}),
  };
}

/** The offer in raw, its known fields checked and in canonical order. */
function checkOffer(raw: unknown): PairingOffer {
  if (!isRecord(raw)) throw invalid('the offer is not a JSON object');
  if (raw.v !== PAIRING_OFFER_VERSION) {
    if (typeof raw.v === 'number') {
      throw new PairingOfferError(PairingOfferErrorCode.UnsupportedVersion, `unsupported offer version ${raw.v}`);
    }
    throw invalid('the offer has no version');
  }
  if (raw.t !== PAIRING_OFFER_TYPE) throw invalid(`the offer is not a ${PAIRING_OFFER_TYPE} offer`);
  if (typeof raw.hub !== 'string' || !HUB_ID_RE.test(raw.hub)) throw invalid('hub must be 32 lowercase hex');
  if (typeof raw.key !== 'string' || !KEY_RE.test(raw.key)) throw invalid('key must be base64url of 32 bytes');
  if (raw.name !== undefined && !plainText(raw.name, MAX_OFFER_NAME))
    throw invalid(`name must be 1 to ${MAX_OFFER_NAME} printable characters`);
  if (typeof raw.code !== 'string' || normalizePairingCode(raw.code) !== raw.code) throw invalid('code is not a normalized pairing code');
  if (typeof raw.exp !== 'number' || !Number.isSafeInteger(raw.exp) || raw.exp <= 0) throw invalid('exp must be epoch milliseconds');
  if (!(PAIR_DEVICE_CLASSES as readonly unknown[]).includes(raw.cls)) throw invalid('cls must be desktop or mobile');
  return {
    v: PAIRING_OFFER_VERSION,
    t: PAIRING_OFFER_TYPE,
    hub: raw.hub,
    key: raw.key,
    ...(raw.name !== undefined ? { name: raw.name } : {}),
    code: raw.code,
    exp: raw.exp,
    cls: raw.cls as PairDeviceClass,
    ...(raw.wss !== undefined ? { wss: checkWss(raw.wss) } : {}),
    ...(raw.ssh !== undefined ? { ssh: checkSsh(raw.ssh) } : {}),
  };
}

/** The offer's text form, `<slug>-pair:<base64url(JSON)>`. Throws
 * PairingOfferError (invalid_offer) for an offer parsePairingOffer would refuse. */
export function encodePairingOffer(offer: PairingOffer): string {
  return PAIRING_OFFER_SCHEME + base64UrlEncode(new TextEncoder().encode(JSON.stringify(checkOffer(offer))));
}

/** The base64url payload of the text form, a bare payload, or a URL carrying
 * it in its fragment (`#<payload>`, `#data=<payload>`) or `?data=`. */
function payloadOf(text: string): string {
  if (text.slice(0, PAIRING_OFFER_SCHEME.length).toLowerCase() === PAIRING_OFFER_SCHEME) return text.slice(PAIRING_OFFER_SCHEME.length);
  if (BASE64URL_RE.test(text)) return text;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw invalid('the text is not a pairing offer');
  }
  const hash = url.hash.slice(1);
  return url.searchParams.get('data') ?? (hash.startsWith('data=') ? hash.slice('data='.length) : hash);
}

/** Reads an offer from what a QR code or a pasted text holds: the text
 * form, its JSON, its bare base64url payload, or a URL carrying the payload
 * (which no hub gives out). Throws PairingOfferError: invalid_offer,
 * unsupported_offer_version, or offer_expired when exp is not after now. */
export function parsePairingOffer(text: string, now: number): PairingOffer {
  const s = text.trim();
  if (s === '' || s.length > MAX_OFFER_TEXT) throw invalid('the offer is empty or too long');
  let json = s;
  if (!s.startsWith('{')) {
    const bytes = base64UrlDecode(payloadOf(s));
    if (!bytes) throw invalid('the offer is not base64url');
    try {
      json = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw invalid('the offer is not UTF-8');
    }
  }
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw invalid('the offer is not JSON');
  }
  const offer = checkOffer(raw);
  if (offer.exp <= now) throw new PairingOfferError(PairingOfferErrorCode.Expired, 'the pairing offer has expired');
  return offer;
}
