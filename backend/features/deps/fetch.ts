// Secure outbound fetches for dependency manifests and confirmed manual registry
// resolution:
//   - HTTPS-only (unless explicit allowLoopback in tests)
//   - Zero redirects (`redirect: 'manual'`, refusing all 3xx responses)
//   - No URL userinfo, query parameters, or fragments
//   - Private / link-local / loopback / cloud-metadata SSRF guard (literal + DNS)
//   - Bounded response bodies (MAX_MANIFEST_BYTES / MAX_SIG_BYTES / MAX_SDK_TARBALL)
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { gunzipSync } from 'node:zlib';
import { Fail } from '#kernel/fail.ts';
import { MAX_MANIFEST_BYTES, MAX_SIG_BYTES, isValidSemver, type ManifestChannel } from '#shared/artifacts/manifest.ts';
import { sha256Hex, sha512Sri } from '#shared/artifacts/store.ts';
import { downloadURLRefusal, shownURL } from '#shared/lib/urls.ts';
import { CLAUDE_SDK, MAX_SDK_TARBALL, MAX_SDK_UNPACKED, NPM_REGISTRY, tarballURL } from '#features/chat/claudesdk.ts';

// Fixed upstream release host prefix (kept decoupled from downstream brand slug).
const UPSTREAM = ['vel', 'dr'].join('');

const MANIFEST_FETCH_TIMEOUT_MS = 15_000;
const REGISTRY_FETCH_TIMEOUT_MS = 60_000;
const MAX_URL_LENGTH = 1024;

export interface ManifestUrlValidationOptions {
  /** Permits loopback hosts (127.0.0.1, ::1, localhost) and loopback http in unit tests ONLY. */
  readonly allowLoopback?: boolean;
}

/** Default signed manifest URL for an update channel ('stable' or 'beta'). */
export function defaultChannelManifestUrl(channel: ManifestChannel): string {
  return `https://releases.${UPSTREAM}.app/deps/${channel}/deps-manifest.v1.json`;
}

/** Signature file URL corresponding to a validated manifest JSON URL. */
export function manifestSignatureUrl(manifestUrl: string): string {
  return `${manifestUrl}.sig`;
}

function stripBrackets(host: string): string {
  return host.replace(/^\[|\]$/g, '').toLowerCase();
}

/** Whether host is an explicit loopback address or localhost name. */
export function isLoopbackHost(host: string): boolean {
  const h = stripBrackets(host);
  if (h === 'localhost' || h === '::1') return true;
  if (isIP(h) === 4) {
    const first = Number(h.split('.')[0]);
    return first === 127;
  }
  const mapped = parseMappedIpv4(h);
  if (mapped) return mapped[0] === 127;
  return false;
}

function isPrivateOrReservedIpv4(octets: readonly [number, number, number, number]): boolean {
  const [a, b, c] = octets;
  if (a === 0) return true; // 0.0.0.0/8 ("this network")
  if (a === 10) return true; // 10.0.0.0/8 RFC 1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC 1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF / TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC 1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast & reserved (224.0.0.0/4, 240.0.0.0/4)
  return false;
}

/** Parses an IPv4-mapped IPv6 address (either dotted `::ffff:a.b.c.d` or normalized hex `::ffff:XXXX:YYYY`). */
function parseMappedIpv4(ipv6: string): [number, number, number, number] | null {
  const dotted = /^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/i.exec(ipv6);
  if (dotted) {
    const octets = [Number(dotted[1]), Number(dotted[2]), Number(dotted[3]), Number(dotted[4])] as [number, number, number, number];
    return octets.every((n) => n >= 0 && n <= 255) ? octets : null;
  }
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(ipv6);
  if (hex) {
    const hi = parseInt(hex[1]!, 16);
    const lo = parseInt(hex[2]!, 16);
    return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
  }
  return null;
}

/** Whether ip (v4 or v6) is non-global / private / loopback / link-local / multicast / reserved. */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  const h = stripBrackets(rawIp);
  const v = isIP(h);
  if (v === 4) {
    const parts = h.split('.').map(Number) as [number, number, number, number];
    return isPrivateOrReservedIpv4(parts);
  }
  if (v === 6) {
    if (h === '::' || h === '::1') return true;
    const mapped = parseMappedIpv4(h);
    if (mapped) return isPrivateOrReservedIpv4(mapped);
    const firstPart = h.split(':')[0] || '0';
    const first = parseInt(firstPart, 16);
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    if (h.startsWith('2001:db8:') || h.startsWith('2001:0db8:')) return true; // documentation
    if (h.startsWith('64:ff9b:')) return true; // NAT64 well-known prefix
    return false;
  }
  return false;
}

/** Whether a hostname is disallowed for public manifest mirror fetches (SSRF guard). */
export function isDisallowedManifestHost(hostname: string): boolean {
  const h = stripBrackets(hostname).replace(/\.$/, '');
  if (!h) return true;
  if (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h.endsWith('.local') ||
    h.endsWith('.internal') ||
    h === 'metadata' ||
    h === 'metadata.google.internal'
  ) {
    return true;
  }
  if (isIP(h) !== 0) return isPrivateOrReservedIp(h);
  return false;
}

/** Validates a manifest mirror URL: HTTPS-only, no credentials/query/fragment,
 * no private/loopback/metadata IP or local hostname (unless allowLoopback in tests).
 * Returns an error string on refusal, or undefined when valid. */
export function manifestUrlRefusal(raw: string, opts: ManifestUrlValidationOptions = {}): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return 'manifest URL is empty';
  if (trimmed.length > MAX_URL_LENGTH) return `manifest URL exceeds ${MAX_URL_LENGTH} characters`;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return 'manifest URL contains control characters';

  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return 'not a valid URL';
  }

  const loopback = Boolean(opts.allowLoopback) && isLoopbackHost(u.hostname);
  if (u.protocol !== 'https:' && !(loopback && u.protocol === 'http:')) {
    return 'must use https';
  }
  if (!u.hostname) return 'missing host';
  if (u.username !== '' || u.password !== '') return 'credentials are forbidden in manifest URL';
  if (u.search !== '' || trimmed.includes('?')) return 'query parameters are forbidden in manifest URL';
  if (u.hash !== '' || trimmed.includes('#')) return 'fragments are forbidden in manifest URL';

  if (!loopback && isDisallowedManifestHost(u.hostname)) {
    return 'private, loopback, or local addresses are not allowed for manifest URLs';
  }
  return undefined;
}

async function assertPublicDns(hostname: string): Promise<void> {
  const clean = stripBrackets(hostname);
  if (isIP(clean) !== 0) {
    if (isPrivateOrReservedIp(clean)) {
      throw new Fail('manifest_url_refused', 400, 'private IP address refused');
    }
    return;
  }
  let records: { address: string }[];
  try {
    records = await lookup(clean, { all: true, verbatim: true });
  } catch {
    // Let fetch report the network/DNS failure uniformly.
    return;
  }
  for (const r of records) {
    if (isPrivateOrReservedIp(r.address)) {
      throw new Fail('manifest_url_refused', 400, `manifest host ${clean} resolved to a private or reserved IP address`);
    }
  }
}

async function readBoundedResponse(res: Response, maxBytes: number, url: string): Promise<Buffer> {
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => {});
    throw new Fail('manifest_redirect_refused', 502, `redirects are refused for ${shownURL(url)}`);
  }
  if (!res.ok || !res.body) {
    await res.body?.cancel().catch(() => {});
    throw new Fail('manifest_fetch_failed', 502, `GET ${shownURL(url)} returned HTTP ${res.status}`);
  }
  const declaredLen = Number(res.headers.get('content-length') ?? '0');
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    await res.body.cancel().catch(() => {});
    throw new Fail('manifest_too_large', 502, `${shownURL(url)} exceeds ${maxBytes} bytes`);
  }
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new Fail('manifest_too_large', 502, `${shownURL(url)} exceeds ${maxBytes} bytes`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface FetchManifestOptions {
  readonly fetch?: FetchLike;
  readonly allowLoopback?: boolean;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

/** Fetches `deps-manifest.v1.json` and its companion `.sig` file with strict
 * HTTPS-only, zero-redirect, SSRF-guarded, size-bounded transport. */
export async function fetchSignedManifestPair(
  manifestUrl: string,
  opts: FetchManifestOptions = {},
): Promise<{ rawJson: Buffer; sigBase64: string; manifestUrl: string; sigUrl: string }> {
  const trimmed = manifestUrl.trim();
  const why = manifestUrlRefusal(trimmed, { allowLoopback: opts.allowLoopback });
  if (why) throw new Fail('manifest_url_refused', 400, why);

  const u = new URL(trimmed);
  const fetcher = opts.fetch ?? globalThis.fetch;
  const usingDefaultFetch = opts.fetch === undefined;
  if (usingDefaultFetch && !opts.allowLoopback) {
    await assertPublicDns(u.hostname);
  }

  const sigUrl = manifestSignatureUrl(trimmed);
  const timeout = AbortSignal.timeout(opts.timeoutMs ?? MANIFEST_FETCH_TIMEOUT_MS);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;

  const get = async (target: string, max: number, accept: string): Promise<Buffer> => {
    let res: Response;
    try {
      res = await fetcher(target, {
        method: 'GET',
        redirect: 'manual',
        signal,
        headers: {
          Accept: accept,
          'Cache-Control': 'no-cache',
        },
      });
    } catch (e) {
      if (opts.signal?.aborted) throw new Fail('cancelled', 499, 'manifest check cancelled');
      throw new Fail('manifest_fetch_failed', 502, `could not reach ${shownURL(target)}: ${(e as Error).message}`);
    }
    return readBoundedResponse(res, max, target);
  };

  const [rawJson, sigBuf] = await Promise.all([
    get(trimmed, MAX_MANIFEST_BYTES, 'application/json'),
    get(sigUrl, MAX_SIG_BYTES, 'text/plain'),
  ]);

  return {
    rawJson,
    sigBase64: sigBuf.toString('utf8').trim(),
    manifestUrl: trimmed,
    sigUrl,
  };
}

/** Extracts a single named entry (e.g. `sdk.mjs` under a top-level `package/` dir)
 * from an uncompressed POSIX ustar/PAX/GNU tar buffer without writing to disk. */
export function extractTarEntry(tarBuf: Buffer, targetSuffix: string): Buffer | null {
  let offset = 0;
  let nextLongName: string | undefined;
  let nextPaxPath: string | undefined;

  while (offset + 512 <= tarBuf.byteLength) {
    const header = tarBuf.subarray(offset, offset + 512);
    // Two consecutive zero blocks mark end of archive.
    if (header.every((b) => b === 0)) break;

    const rawName = readCString(header, 0, 100);
    const rawPrefix = readCString(header, 345, 155);
    const typeFlag = header[156]!;
    const size = parseTarSize(header.subarray(124, 136));
    offset += 512;

    if (size < 0 || offset + size > tarBuf.byteLength) {
      throw new Error('corrupt tar archive: entry exceeds buffer');
    }

    const data = tarBuf.subarray(offset, offset + size);
    const padded = Math.ceil(size / 512) * 512;
    offset += padded;

    // GNU long name ('L' = 76)
    if (typeFlag === 76) {
      nextLongName = data.toString('utf8').replace(/\0+$/, '');
      continue;
    }
    // PAX extended header ('x' = 120)
    if (typeFlag === 120) {
      const pax = parsePaxPath(data.toString('utf8'));
      if (pax) nextPaxPath = pax;
      continue;
    }
    // Global PAX header ('g' = 103)
    if (typeFlag === 103) continue;

    const fullName = nextPaxPath ?? nextLongName ?? (rawPrefix ? `${rawPrefix}/${rawName}` : rawName);
    nextLongName = undefined;
    nextPaxPath = undefined;

    // Regular file ('0' = 48 or '\0' = 0)
    if (typeFlag !== 48 && typeFlag !== 0) continue;

    const normalized = fullName.replace(/^\.\//, '');
    const slash = normalized.indexOf('/');
    const rel = slash >= 0 ? normalized.slice(slash + 1) : normalized;
    if (rel === targetSuffix) {
      return Buffer.from(data);
    }
  }
  return null;
}

function readCString(buf: Buffer, start: number, len: number): string {
  const slice = buf.subarray(start, start + len);
  const zero = slice.indexOf(0);
  return (zero >= 0 ? slice.subarray(0, zero) : slice).toString('utf8');
}

function parseTarSize(field: Buffer): number {
  if ((field[0]! & 0x80) !== 0) {
    // GNU base-256 big-endian integer
    let val = 0;
    for (let i = 1; i < field.length; i++) {
      val = val * 256 + field[i]!;
    }
    return val;
  }
  const text = field.toString('ascii').replace(/\0.*$/, '').trim();
  if (!text) return 0;
  const n = parseInt(text, 8);
  return Number.isFinite(n) && n >= 0 ? n : -1;
}

function parsePaxPath(text: string): string | undefined {
  let idx = 0;
  while (idx < text.length) {
    const sp = text.indexOf(' ', idx);
    if (sp < 0) break;
    const len = parseInt(text.slice(idx, sp), 10);
    if (!Number.isFinite(len) || len <= 0 || idx + len > text.length) break;
    const rec = text.slice(sp + 1, idx + len).replace(/\n$/, '');
    if (rec.startsWith('path=')) return rec.slice(5);
    idx += len;
  }
  return undefined;
}

export interface ResolvedSdkFromRegistry {
  readonly version: string;
  readonly file: string;
  readonly integrity: string;
  readonly entry: string;
  readonly entrySha256: string;
  readonly bytes: Buffer;
}

/** Downloads a specific version of `@anthropic-ai/claude-agent-sdk` from the
 * configured npm registry and computes both its SHA-512 SRI tarball digest and
 * its `sdk.mjs` SHA-256 digest in memory (zip-bomb bounded, zero temp files). */
export async function resolveClaudeSdkFromRegistry(
  version: string,
  opts: {
    readonly registry?: string;
    readonly fetch?: FetchLike;
    readonly allowLoopback?: boolean;
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
  } = {},
): Promise<ResolvedSdkFromRegistry> {
  if (!isValidSemver(version)) {
    throw new Fail('bad_request', 400, 'version must be a valid semver string');
  }
  const registry = opts.registry || NPM_REGISTRY;
  const whyUrl = downloadURLRefusal(registry);
  if (whyUrl) throw new Fail('bad_request', 400, `invalid npm registry: ${whyUrl}`);
  const regUrl = new URL(registry);
  const loopback = Boolean(opts.allowLoopback) && isLoopbackHost(regUrl.hostname);
  if (regUrl.protocol !== 'https:' && !(loopback && regUrl.protocol === 'http:')) {
    throw new Fail('bad_request', 400, 'npm registry must use https');
  }

  const file = `claude-agent-sdk-${version}.tgz`;
  const url = tarballURL({ ...CLAUDE_SDK, version, file }, registry);
  const fetcher = opts.fetch ?? globalThis.fetch;
  const timeout = AbortSignal.timeout(opts.timeoutMs ?? REGISTRY_FETCH_TIMEOUT_MS);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;

  let res: Response;
  try {
    res = await fetcher(url, { method: 'GET', redirect: 'manual', signal });
  } catch (e) {
    throw new Fail('registry_fetch_failed', 502, `failed to fetch ${shownURL(url)}: ${(e as Error).message}`);
  }
  const bytes = await readBoundedResponse(res, MAX_SDK_TARBALL, url);
  const integrity = sha512Sri(bytes);

  let tarBuf: Buffer;
  try {
    tarBuf = gunzipSync(bytes, { maxOutputLength: MAX_SDK_UNPACKED });
  } catch (e) {
    throw new Fail('invalid_tarball', 502, `could not decompress ${file}: ${(e as Error).message}`);
  }

  const entryBytes = extractTarEntry(tarBuf, CLAUDE_SDK.entry);
  if (!entryBytes || entryBytes.byteLength === 0) {
    throw new Fail('invalid_tarball', 502, `${file} does not contain ${CLAUDE_SDK.entry}`);
  }

  return {
    version,
    file,
    integrity,
    entry: CLAUDE_SDK.entry,
    entrySha256: sha256Hex(entryBytes),
    bytes,
  };
}
