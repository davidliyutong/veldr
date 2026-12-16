// Build-time sources only. A script can choose a pinned release or a Codex
// tag, never an arbitrary destination, headers or redirect policy.
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, renameSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { sha256File } from '../shared/host/checksum.ts';
import { readRegularSync } from '../shared/host/regular.ts';
import { publicAddress, strictUrlRefusal, type DnsLookupLike, type FetchLike } from '../shared/lib/http.ts';
import { metadataGet } from '../shared/lib/metadataTransport.ts';
import { BoundedBody, discardResponse, receiveResponse, streamResponseBody } from '../shared/lib/response-body.ts';
import { waitForResult } from '../shared/lib/wait.ts';
import { depUrlOf, type SubmoduleRelease } from './deps.ts';
import { urlOf, type Artifact } from './hcdist.ts';

/** Fixtures replace both network operations together. */
export interface DownloadTransport {
  lookup: DnsLookupLike;
  fetch: FetchLike;
  signal?: AbortSignal;
}

const ASSETS = new Set(['https://release-assets.githubusercontent.com', 'https://objects.githubusercontent.com']);

function redirect(origin: URL, from: URL, location: string | null): URL {
  const refused = new Error(`GET ${origin.href}: redirect refused`);
  if (!location || location.length > 8192 || /[\u0000-\u001f\u007f#]/.test(location)) throw refused;
  let to: URL;
  try {
    to = new URL(location, from);
  } catch {
    throw refused;
  }
  if (to.username || to.password || to.protocol !== 'https:') throw refused;
  // Only release downloads may follow redirects. GitHub supplies an
  // expiring signed query which must never be copied into diagnostics.
  if (origin.hostname === 'github.com' && ASSETS.has(to.origin)) return to;
  if (origin.hostname === 'releases.herdr.dev' && to.origin === origin.origin) return to;
  throw refused;
}

async function download(
  url: string,
  maxBytes: number,
  timeoutMs: number,
  transport: DownloadTransport | undefined,
  write: (chunk: Uint8Array) => void,
): Promise<void> {
  if (strictUrlRefusal(url)) throw new Error('invalid release URL');
  const origin = new URL(url);
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = transport?.signal ? AbortSignal.any([deadline, transport.signal]) : deadline;
  const tooLarge = new Error(`GET ${url}: more than ${maxBytes} bytes`);
  let target = origin;
  for (let hops = 0; ; hops++) {
    signal.throwIfAborted();
    const address = await waitForResult(publicAddress(target.hostname, transport?.lookup), signal);
    let res: Response;
    try {
      res = await receiveResponse(
        () => metadataGet(target.href, address, { signal, accept: 'application/octet-stream', fetch: transport?.fetch }),
        signal,
      );
    } catch {
      signal.throwIfAborted();
      throw new Error(`GET ${url}: request failed`);
    }
    if (res.redirected || res.status !== 200 || !res.body) {
      discardResponse(res);
      if (res.redirected || hops >= 3 || ![301, 302, 303, 307, 308].includes(res.status)) {
        throw new Error(`GET ${url}: unexpected HTTP ${res.status}`);
      }
      target = redirect(origin, target, res.headers.get('location'));
      continue;
    }
    try {
      await streamResponseBody(res, maxBytes, () => tooLarge, write, signal);
      return;
    } catch (e) {
      signal.throwIfAborted();
      if (e === tooLarge) throw e;
      throw new Error(`GET ${url}: incomplete download`);
    }
  }
}

export async function codexExports(version: string, transport?: DownloadTransport): Promise<Buffer> {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('invalid Codex version');
  const file = 'codex-rs/app-server-protocol/schema/precomputed/app-server-exports-experimental.json.zst';
  const url = `https://raw.githubusercontent.com/openai/codex/rust-v${version}/${file}`;
  const maxBytes = 8 << 20;
  const body = new BoundedBody(maxBytes);
  await download(url, maxBytes, 60_000, transport, (chunk) => body.append(chunk));
  return body.bytes();
}

export function archivePath(cacheDir: string, artifact: Artifact, release?: SubmoduleRelease): string {
  const name = release ? `${release.repo}-v${release.version}-${artifact.name}` : artifact.name;
  if (!/^[a-zA-Z0-9][-a-zA-Z0-9_.]*$/.test(name)) throw new Error('invalid archive name');
  return join(cacheDir, name);
}

export function readArchive(path: string, maxBytes: number) {
  const bytes = readRegularSync(path, maxBytes, { noFollow: true });
  if (!bytes) throw new Error(`${path} is missing; run 'make deps'`);
  return bytes;
}

/** Core and submodule releases keep their existing cache names. Hash and
 * write once, then publish only the verified file by rename. */
export async function pinnedArchive(
  artifact: Artifact,
  opts: { cacheDir: string; maxBytes: number; timeoutMs: number; release?: SubmoduleRelease; transport?: DownloadTransport },
): Promise<string> {
  const { cacheDir, maxBytes, timeoutMs, release, transport } = opts;
  const path = archivePath(cacheDir, artifact, release);
  if (existsSync(path)) {
    const stat = lstatSync(path);
    if (stat.isFile() && stat.size <= maxBytes && (await sha256File(path)) === artifact.sha256) return path;
  }

  const url = release ? depUrlOf(release, artifact) : urlOf(artifact);
  mkdirSync(cacheDir, { recursive: true });
  const tmp = `${path}.${randomUUID()}.tmp`;
  const hash = createHash('sha256');
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    try {
      await download(url, maxBytes, timeoutMs, transport, (chunk) => {
        hash.update(chunk);
        for (let off = 0; off < chunk.byteLength;) {
          const n = writeSync(fd, chunk, off, chunk.byteLength - off);
          if (!n) throw new Error('short write');
          off += n;
        }
      });
    } finally {
      closeSync(fd);
    }
    const got = hash.digest('hex');
    if (got !== artifact.sha256) throw new Error(`${artifact.name}: sha256 ${got} does not match the pinned ${artifact.sha256}`);
    chmodSync(tmp, 0o644);
    renameSync(tmp, path);
    return path;
  } finally {
    rmSync(tmp, { force: true });
  }
}
