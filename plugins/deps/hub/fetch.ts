// Manifests use the public metadata policy. A confirmed manual SDK override
// uses the operator's registry, which may be on a private network.
import { gunzipSync } from 'node:zlib';
import { Fail } from '../../../backend/kernel/fail.ts';
import {
  isLoopbackHost,
  publicMetadata,
  readBoundedResponse,
  strictUrlRefusal,
  type FetchLike,
  type MetadataOptions,
} from '../../../backend/shared/lib/http.ts';
import { createOutboundFetch } from '../../../backend/shared/lib/outbound.ts';
import { receiveResponse } from '../../../backend/shared/lib/response-body.ts';
import { MAX_MANIFEST_BYTES, MAX_SIG_BYTES, isValidSemver, type ManifestChannel } from '../../../backend/shared/artifacts/manifest.ts';
import { sha256Hex, sha512Sri } from '../../../backend/shared/artifacts/store.ts';
import { downloadURLRefusal, shownURL } from '../../../backend/shared/lib/urls.ts';
import {
  CLAUDE_SDK,
  MAX_SDK_TARBALL,
  MAX_SDK_UNPACKED,
  NPM_REGISTRY,
  tarballURL,
} from '../../../backend/shared/artifacts/pins/claude-sdk.ts';

// Fixed upstream release host prefix (kept decoupled from downstream brand slug).
const UPSTREAM = ['vel', 'dr'].join('');

const REGISTRY_FETCH_TIMEOUT_MS = 60_000;

export type { FetchLike };

/** Default signed manifest URL for an update channel ('stable' or 'beta'). */
export function defaultChannelManifestUrl(channel: ManifestChannel): string {
  return `https://releases.${UPSTREAM}.app/deps/${channel}/deps-manifest.v1.json`;
}

/** Settings validate the mirror before it is saved. */
export function manifestUrlRefusal(raw: string): string | undefined {
  return strictUrlRefusal(raw, { label: 'manifest URL' });
}

export async function fetchSignedManifestPair(manifestUrl: string, opts: MetadataOptions & { allowLoopback?: boolean } = {}) {
  const url = manifestUrl.trim();
  const [rawJson, sigBuf] = await publicMetadata(
    {
      purpose: 'manifest',
      url,
      signature: url + '.sig',
      maxManifest: MAX_MANIFEST_BYTES,
      maxSignature: MAX_SIG_BYTES,
      allowLoopback: opts.allowLoopback,
    },
    opts,
  );

  return { rawJson, sigBase64: sigBuf.toString('utf8').trim() };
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
    readonly offline?: boolean;
    readonly fetch?: FetchLike;
    readonly allowLoopback?: boolean;
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
  } = {},
): Promise<ResolvedSdkFromRegistry> {
  if (opts.offline) {
    throw new Fail('offline', 400, 'hub is offline; supply explicit integrity and entrySha256 digests instead');
  }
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
  const fetcher = opts.fetch ?? createOutboundFetch({ policy: { kind: 'metadata', offline: opts.offline } });
  const timeout = AbortSignal.timeout(opts.timeoutMs ?? REGISTRY_FETCH_TIMEOUT_MS);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;

  let bytes: Buffer;
  try {
    const res = await receiveResponse(() => fetcher(url, { method: 'GET', credentials: 'omit', redirect: 'manual', signal }), signal);
    bytes = await readBoundedResponse(res, MAX_SDK_TARBALL, url, {}, signal);
    signal.throwIfAborted();
  } catch (error) {
    if (opts.signal?.aborted) throw new Fail('cancelled', 499);
    if (error instanceof Fail) throw error;
    throw new Fail('registry_fetch_failed', 502, `failed to fetch ${shownURL(url)}`);
  }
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
