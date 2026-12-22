// A product release as its updaters see it (docs/features/58-updates.md): the
// releases page a build came from, the latest tag, and the manifest of
// digests (SHA256SUMS), which the hub also holds the machines' builds to.
import semver from 'semver';
import type { OutboundFetch } from '#shared/lib/outbound.ts';
import { discardResponse, readResponseBody, receiveResponse } from '#shared/lib/response-body.ts';
import { shownURL } from '#shared/lib/urls.ts';

/** Bounds the manifest. */
export const MAX_SUMS = 1 << 20;

/** The manifest's name in a release and in --agent-dir. */
export const SUMS = 'SHA256SUMS';

/** How long the manifest and the latest tag may take: a release that does
 * not answer within this is unreachable. */
const SUMS_TIMEOUT_MS = 15_000;

/** The page of all releases, from the URL a build records of its own. */
export function releasesURL(release: string): string {
  const m = /^(https?:\/\/.+\/releases)\/download\/[^/]+\/?$/.exec(release);
  if (!m) throw new Error(`this build's release (${release}) is not one that can be updated from`);
  return m[1];
}

/** A version as its release's tag: v1.2.3. */
export function tagOf(version: string): string {
  const v = semver.valid(version);
  if (!v) throw new Error(`${JSON.stringify(version)} is not a release version`);
  return `v${v}`;
}

/** Whether tag is a later version than current. */
export const newer = (tag: string, current: string): boolean => semver.gt(tag, current);

/** The tag of the latest release, which the releases page redirects to: no
 * API, whose anonymous requests are limited per address. */
export async function latestTag(releases: string, send: OutboundFetch): Promise<string> {
  const res = await send(`${releases}/latest`, { redirect: 'manual', signal: AbortSignal.timeout(SUMS_TIMEOUT_MS) });
  const location = res.headers.get('location') ?? '';
  discardResponse(res);
  const tag = /\/releases\/tag\/([^/?#]+)$/.exec(location)?.[1];
  if (!tag) throw new Error(`${releases}/latest names no release (HTTP ${res.status})`);
  return tagOf(decodeURIComponent(tag));
}

/** The lines of a manifest: name to SHA-256 (sha256sum's format, text or
 * binary mode); other lines are ignored. Two lines that name a file with
 * different digests make it no manifest. */
export function parseSums(text: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const line of text.split('\n')) {
    const r = /^([0-9a-fA-F]{64}) [ *](.+)$/.exec(line.trimEnd());
    if (!r) continue;
    const d = r[1].toLowerCase();
    if (m.has(r[2]) && m.get(r[2]) !== d) throw new Error(`${SUMS} names ${r[2]} twice, with different digests`);
    m.set(r[2], d);
  }
  return m;
}

// A manifest must be complete. Once headers arrive we have reached
// the host, so a body failure cannot authorize retry through a machine.
export async function releaseManifest(url: string, send: OutboundFetch): Promise<string> {
  const signal = AbortSignal.timeout(SUMS_TIMEOUT_MS);
  const response = await receiveResponse(() => send(url, { signal, redirect: 'follow', credentials: 'omit' }), signal);
  if (response.status !== 200 || !response.body) {
    discardResponse(response);
    throw new Error(shownURL(url) + ' returned HTTP ' + response.status);
  }
  const tooLarge = new Error(shownURL(url) + ' exceeds the release manifest limit');
  try {
    const bytes = await readResponseBody(response, MAX_SUMS, () => tooLarge, signal);
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (error) {
    if (error === tooLarge) throw error;
    throw new Error('Incomplete or invalid release manifest');
  }
}
