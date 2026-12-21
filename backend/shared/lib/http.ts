// Public metadata checks are separate from administrator-selected model
// endpoints and authenticated streams. They never inherit request headers.
import { lookup } from 'node:dns/promises';
import { Fail } from './fail.ts';
import { createOutboundFetch } from './outbound.ts';
import { discardResponse, readResponseBody, receiveResponse } from './response-body.ts';
import { waitForResult } from './wait.ts';
import { isLoopbackIp, parseIpv4, parseIpv6, unwrapIpLiteral } from './ip.ts';
import { metadataGet } from './metadataTransport.ts';
import { shownURL } from './urls.ts';

const MAX_URL_LENGTH = 1024;
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
export type DnsLookupLike = (hostname: string, options: { all: true; verbatim: true }) => Promise<readonly { address: string }[]>;

/** Whether host is an explicit loopback address or localhost name. */
export function isLoopbackHost(host: string): boolean {
  const raw = host.trim().toLowerCase();
  if (!raw || raw.includes('..')) return false;
  if (isLoopbackIp(raw)) return true;
  if (raw.startsWith('[') || raw.includes(':')) return false;
  return raw.replace(/\.+$/, '') === 'localhost';
}

/** Whether raw is an IP address a connection can dial: no zone, nothing else. */
function isDialableIp(raw: unknown): raw is string {
  return typeof raw === 'string' && Boolean(parseIpv4(raw) || parseIpv6(raw, { allowZone: false }));
}

/** Validates a strict HTTPS-only URL (plain HTTP only to loopback with
 * allowLoopback) without credentials, query parameters or fragments. Private
 * and reserved hosts are allowed: a fake-IP DNS proxy answers with reserved
 * addresses, and every paired device already has full access to the hub's
 * network. */
export function strictUrlRefusal(raw: string, opts: { allowLoopback?: boolean; label?: string } = {}): string | undefined {
  const label = opts.label ?? 'URL';
  const trimmed = raw.trim();
  if (!trimmed) return `${label} is empty`;
  if (trimmed.length > MAX_URL_LENGTH) return `${label} exceeds ${MAX_URL_LENGTH} characters`;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return `${label} contains control characters`;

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
  if (u.username !== '' || u.password !== '') return `credentials are forbidden in ${label}`;
  if (u.search !== '' || trimmed.includes('?')) return `query parameters are forbidden in ${label}`;
  if (u.hash !== '' || trimmed.includes('#')) return `fragments are forbidden in ${label}`;
  return undefined;
}

/** Resolves hostname once and returns the exact address for the connection. */
export async function resolveAddress(hostname: string, lookupFn: DnsLookupLike = lookup): Promise<string> {
  const errorCode = 'manifest_url_refused';
  const clean = unwrapIpLiteral(hostname.trim());
  if (!clean) {
    throw new Fail(errorCode, 400, 'invalid host');
  }
  if (isDialableIp(clean)) return clean;
  let records: readonly { address: string }[];
  try {
    records = await lookupFn(clean, { all: true, verbatim: true });
  } catch {
    throw new Fail(errorCode, 400, 'address lookup failed');
  }
  const addresses = records.map((r) => r?.address).filter(isDialableIp);
  if (!addresses.length) throw new Fail(errorCode, 400, 'address lookup returned no usable address');
  // Prefer IPv4 on dual-stack machines without an IPv6 route. Both
  // members of a signed pair use this one immutable choice.
  return addresses.find((a) => parseIpv4(a)) ?? addresses[0]!;
}

/** Metadata and the manual registry GET request a complete file, never a
 * range. A 206 can contain a valid JSON prefix but cannot stand in for it. */
export async function readBoundedResponse(
  res: Response,
  maxBytes: number,
  url: string,
  codes: { redirect?: string; fetch?: string; tooLarge?: string } = {},
  signal?: AbortSignal,
): Promise<Buffer> {
  const redirectCode = codes.redirect ?? 'manifest_redirect_refused';
  const fetchCode = codes.fetch ?? 'manifest_fetch_failed';
  const tooLargeCode = codes.tooLarge ?? 'manifest_too_large';
  if (res.redirected || (res.status >= 300 && res.status < 400)) {
    discardResponse(res);
    throw new Fail(redirectCode, 502, `redirects are refused for ${shownURL(url)}`);
  }
  if (res.status !== 200 || !res.body) {
    discardResponse(res);
    throw new Fail(fetchCode, 502, `GET ${shownURL(url)} returned HTTP ${res.status}`);
  }
  return readResponseBody(res, maxBytes, () => new Fail(tooLargeCode, 502, `${shownURL(url)} exceeds ${maxBytes} bytes`), signal);
}

// The pricing plugin uses one origin,
// fixed independently of every endpoint that accepts an administrator URL.
export const LITELLM_URL = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';

// Status feed URLs are public and fixed. The browser opens the human
// status pages separately and a provider may have only a link.
export const STATUS_URLS: Readonly<Record<string, string>> = Object.freeze({
  claude: 'https://status.claude.com/api/v2/status.json',
  codex: 'https://status.openai.com/api/v2/status.json',
  antigravity: 'https://www.google.com/appsstatus/dashboard/incidents.json',
});

export interface MetadataOptions {
  readonly offline?: boolean;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly fetch?: FetchLike;
  readonly lookup?: DnsLookupLike;
}

export type Reference = { purpose: 'doi' | 'arxiv'; id: string };

export function referenceUrl(input: Reference) {
  const id = input.id;
  if (typeof id === 'string' && id.length <= 200) {
    if (
      input.purpose === 'doi' &&
      /^10\.\d{4,9}\/[a-z0-9][-a-z0-9_.:;()/]*$/i.test(id) &&
      !id.split('/').some((part) => !part || part === '.' || part === '..')
    )
      return 'https://api.crossref.org/works/' + id.split('/').map(encodeURIComponent).join('/');
    if (input.purpose === 'arxiv' && /^(?:\d{2}(?:0[1-9]|1[0-2])\.\d{4,5}|[a-z][-a-z.]{0,25}\/\d{7})(?:v[1-9]\d{0,4})?$/i.test(id))
      return 'https://export.arxiv.org/api/query?id_list=' + encodeURIComponent(id) + '&max_results=1';
  }
  throw new Fail('bad_request', 400);
}

/** One deadline across resolution, headers and all streamed bodies. A
 * rejected sibling closes the other transfer. Transports injected by
 * offline fixtures own DNS unless they supply a resolver explicitly. */
export async function publicMetadata(
  request:
    | { purpose: 'manifest'; url: string; signature: string; maxManifest: number; maxSignature: number; allowLoopback?: boolean }
    | { purpose: 'model-prices' }
    | { purpose: 'provider-status'; provider: string }
    | Reference,
  opts: MetadataOptions = {},
): Promise<Buffer[]> {
  const status = request.purpose === 'provider-status';
  if (status && (typeof request.provider !== 'string' || !Object.hasOwn(STATUS_URLS, request.provider))) throw new Fail('bad_request', 400);
  const manifest = request.purpose === 'manifest';
  const reference = request.purpose === 'doi' || request.purpose === 'arxiv';
  if (!status && !manifest && !reference && request.purpose !== 'model-prices') throw new Fail('bad_request', 400);
  if (opts.offline) throw new Fail('offline', 400);
  const url = status ? STATUS_URLS[request.provider]! : manifest ? request.url : reference ? referenceUrl(request) : LITELLM_URL;
  const allowLoopback = manifest && request.allowLoopback;
  const why = strictUrlRefusal(reference ? new URL(url).origin : url, { allowLoopback, label: manifest ? 'manifest URL' : undefined });
  if (why || (manifest && request.signature !== url + '.sig')) throw new Fail('manifest_url_refused', 400, why);
  const host = new URL(url).hostname;
  const cancel = new AbortController();
  const deadline = AbortSignal.timeout(opts.timeoutMs ?? (reference ? 10_000 : manifest || status ? 15_000 : 60_000));
  const signal = AbortSignal.any([cancel.signal, deadline, ...(opts.signal ? [opts.signal] : [])]);
  let address: string | undefined;
  const get = async (target: string, max: number, accept: string) => {
    const response = await receiveResponse(
      () =>
        address
          ? metadataGet(target, address, { signal, accept, fetch: opts.fetch })
          : (opts.fetch ?? createOutboundFetch({ policy: { kind: 'metadata', offline: opts.offline } }))(target, {
              method: 'GET',
              credentials: 'omit',
              redirect: 'manual',
              signal,
              headers: { Accept: accept, 'Cache-Control': 'no-cache' },
            }),
      signal,
    );
    return readBoundedResponse(response, max, target, {}, signal);
  };
  try {
    signal.throwIfAborted();
    if ((!opts.fetch || opts.lookup) && !(allowLoopback && isLoopbackHost(host))) {
      address = await waitForResult(resolveAddress(host, opts.lookup), signal);
    }
    if (manifest)
      return await Promise.all([
        get(url, request.maxManifest, 'application/json'),
        get(request.signature, request.maxSignature, 'text/plain'),
      ]);
    if (status) return [await get(url, 8 << 20, 'application/json')];
    if (reference) return [await get(url, 256 << 10, request.purpose === 'doi' ? 'application/json' : 'application/atom+xml')];
    return [await get(url, 64 << 20, 'application/json')];
  } catch (e) {
    if (opts.signal?.aborted) throw new Fail('cancelled', 499);
    if (e instanceof Fail) throw e;
    throw new Fail('manifest_fetch_failed', 502, deadline.aborted ? 'metadata timeout' : 'metadata request failed');
  } finally {
    cancel.abort();
  }
}
