// Web App icons detected by the main process (docs/features/45-web-apps.md):
// for every Web App whose icon is `auto`, the app's start page is fetched
// through that app's own session and the best icon it names is kept:
// `apple-touch-icon`, then the web app manifest's icons, then `<link
// rel=icon>` of 32 px or more, then `/favicon.ico`. Every fetch is bounded
// (safeWebUrl, a timeout, a byte cap); redirects are followed by hand, at most
// MAX_WEB_APP_ICON_REDIRECTS, each address checked again; the local machine and
// network are reached only for an app that is itself there; the profile's
// cookies go only to the app's own site (iconCredentials). An icon is kept
// only when its bytes are a PNG, JPEG, ICO or WebP of at most 32 KiB, in a
// cache of at most 64 icons under `<userData>/web-app-icons` (mode
// 0700/0600). A running app's own favicon stands in while no icon was
// detected.
import { Readable } from 'node:stream';
import type { ClientRequest, ClientRequestConstructorOptions } from 'electron';
import { MAX_WEB_APP_ICON_BYTES } from '../../backend/kernel/webapps/icons';
import type { WebAppIconUpdate } from '../../web/src/host/contract';
import { safeWebUrl } from './policy';
import { readBoundedBytes, type FaviconCache, type SyncedWebApp } from './webApps';

/** How much of a start page is read for its `<link>`s (its head). */
export const WEB_APP_ICON_PAGE_MAX_BYTES = 256 * 1024;
/** The largest web app manifest read. */
export const WEB_APP_ICON_MANIFEST_MAX_BYTES = 64 * 1024;
/** Each fetch's time limit (page, manifest, icon). */
export const WEB_APP_ICON_FETCH_TIMEOUT_MS = 8_000;
/** A detected icon is fetched again after a week. */
export const WEB_APP_ICON_REFRESH_MS = 7 * 24 * 60 * 60_000;
/** An app whose detection found nothing is tried again after six hours. */
export const WEB_APP_ICON_RETRY_MS = 6 * 60 * 60_000;
/** The most redirects one fetch follows (each to an address checked again). */
export const MAX_WEB_APP_ICON_REDIRECTS = 3;
/** The most icon images fetched for one app (the last is /favicon.ico). */
export const MAX_WEB_APP_ICON_TRIES = 4;
/** Icons a page declares smaller than this come after /favicon.ico. */
export const MIN_WEB_APP_ICON_SIZE = 32;
/** The size a well-drawn icon is closest to. */
const PREFERRED_ICON_SIZE = 128;
/** The most `<link>` tags and manifest icons considered. */
const MAX_ICON_CANDIDATES = 32;

export type IconSource = 'apple-touch-icon' | 'manifest' | 'icon' | 'favicon';

/** An icon a page or its manifest names, with the largest size it declares
 * (0 when it declares none). */
export interface IconCandidate {
  readonly url: string;
  readonly source: IconSource;
  readonly size: number;
}

/** Whether a fetch sends the app profile's cookies (and other credentials). */
export const IconCredentials = {
  Include: 'include',
  Omit: 'omit',
} as const;
export type IconCredentials = (typeof IconCredentials)[keyof typeof IconCredentials];

/** Fetches one address and follows no redirect: a redirect is answered as
 * its own 3xx response with its `Location`, which detectWebAppIcon checks
 * before fetching it. */
export type IconFetcher = (
  url: string,
  init: { signal: AbortSignal; headers?: Record<string, string>; credentials: IconCredentials },
) => Promise<Response>;

const ATTR_RE = /([^\s=/>"']+)\s*(?:=\s*("[^"]*"|'[^']*'|[^\s"'>]+))?/g;
const LINK_RE = /<link\b[^>]*>/gi;
const HEAD_END_RE = /<\/head\s*>|<body[\s>]/i;
const SVG_RE = /\.svgz?(?:$|[?#])/i;

function attrs(tag: string): Map<string, string> {
  const out = new Map<string, string>();
  const body = tag.replace(/^<link\b/i, '').replace(/\/?>$/, '');
  for (const m of body.matchAll(ATTR_RE)) {
    const name = m[1]!.toLowerCase();
    let value = m[2] ?? '';
    if (value.startsWith('"') || value.startsWith("'")) value = value.slice(1, -1);
    if (!out.has(name)) out.set(name, decodeEntities(value));
  }
  return out;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

/** The largest square size of a `sizes` value ("16x16 32x32" -> 32; "any" -> 0). */
export function largestIconSize(sizes: string | undefined): number {
  let best = 0;
  for (const m of (sizes ?? '').matchAll(/(\d{1,4})\s*[xX]\s*(\d{1,4})/g)) {
    best = Math.max(best, Math.min(Number(m[1]), Number(m[2])));
  }
  return best;
}

function resolveUrl(href: string, base: string): string | undefined {
  try {
    const u = new URL(href.trim(), base);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : undefined;
  } catch {
    return undefined;
  }
}

/** The icons and manifest a page's head names (`<link rel=…>`), resolved
 * against the page's address; SVG icons are left out (an icon is raster). */
export function parseIconLinks(html: string, pageUrl: string): { icons: IconCandidate[]; manifest?: string } {
  const end = html.search(HEAD_END_RE);
  const head = end >= 0 ? html.slice(0, end) : html;
  const icons: IconCandidate[] = [];
  let manifest: string | undefined;
  for (const m of head.matchAll(LINK_RE)) {
    if (icons.length >= MAX_ICON_CANDIDATES) break;
    const a = attrs(m[0]);
    const rels = (a.get('rel') ?? '').toLowerCase().split(/\s+/).filter(Boolean);
    const href = a.get('href');
    if (!href) continue;
    const url = resolveUrl(href, pageUrl);
    if (!url) continue;
    if (rels.includes('manifest')) {
      manifest ??= url;
      continue;
    }
    const type = (a.get('type') ?? '').toLowerCase();
    if (type.includes('svg') || SVG_RE.test(url)) continue;
    const size = largestIconSize(a.get('sizes'));
    if (rels.includes('apple-touch-icon') || rels.includes('apple-touch-icon-precomposed')) {
      icons.push({ url, source: 'apple-touch-icon', size });
    } else if (rels.includes('icon')) {
      icons.push({ url, source: 'icon', size });
    }
  }
  return { icons, ...(manifest ? { manifest } : {}) };
}

/** The raster icons of a web app manifest whose purpose includes `any`. */
export function parseManifestIcons(raw: unknown, manifestUrl: string): IconCandidate[] {
  if (typeof raw !== 'object' || raw === null) return [];
  const list = (raw as { icons?: unknown }).icons;
  if (!Array.isArray(list)) return [];
  const out: IconCandidate[] = [];
  for (const item of list.slice(0, MAX_ICON_CANDIDATES)) {
    if (typeof item !== 'object' || item === null) continue;
    const i = item as { src?: unknown; sizes?: unknown; type?: unknown; purpose?: unknown };
    if (typeof i.src !== 'string') continue;
    const purpose = typeof i.purpose === 'string' ? i.purpose.toLowerCase().split(/\s+/) : ['any'];
    if (!purpose.includes('any')) continue;
    if (typeof i.type === 'string' && i.type.toLowerCase().includes('svg')) continue;
    const url = resolveUrl(i.src, manifestUrl);
    if (!url || SVG_RE.test(url)) continue;
    out.push({ url, source: 'manifest', size: largestIconSize(typeof i.sizes === 'string' ? i.sizes : undefined) });
  }
  return out;
}

const SOURCE_RANK: Record<IconSource, number> = { 'apple-touch-icon': 0, manifest: 1, icon: 2, favicon: 4 };

/** The order icons are tried in: apple-touch-icon, manifest icons of 32 px or
 * more, `<link rel=icon>` of 32 px or more, those of unknown size, then
 * /favicon.ico, then smaller ones; within each, the size nearest 128 px first. */
export function rankIconCandidates(candidates: readonly IconCandidate[], pageUrl: string): IconCandidate[] {
  const tier = (c: IconCandidate): number => {
    if (c.source === 'favicon') return SOURCE_RANK.favicon;
    if (c.source === 'apple-touch-icon') return SOURCE_RANK['apple-touch-icon'];
    if (c.size > 0 && c.size < MIN_WEB_APP_ICON_SIZE) return 5;
    if (c.size === 0) return c.source === 'manifest' ? 3.5 : 3;
    return SOURCE_RANK[c.source];
  };
  const distance = (c: IconCandidate) => (c.size > 0 ? Math.abs(Math.log2(c.size / PREFERRED_ICON_SIZE)) : 0);
  const seen = new Set<string>();
  const ranked: IconCandidate[] = [];
  const favicon = resolveUrl('/favicon.ico', pageUrl);
  const all = favicon ? [...candidates, { url: favicon, source: 'favicon' as const, size: 0 }] : [...candidates];
  for (const c of all
    .map((c, i) => ({ c, i }))
    .sort((a, b) => tier(a.c) - tier(b.c) || distance(a.c) - distance(b.c) || a.i - b.i)
    .map(({ c }) => c)) {
    if (seen.has(c.url)) continue;
    seen.add(c.url);
    ranked.push(c);
  }
  return ranked;
}

/** The icons to fetch: the best MAX_WEB_APP_ICON_TRIES - 1, and /favicon.ico. */
export function iconTries(ranked: readonly IconCandidate[]): IconCandidate[] {
  const head = ranked.slice(0, MAX_WEB_APP_ICON_TRIES - 1);
  const favicon = ranked.find((c) => c.source === 'favicon');
  return favicon && !head.includes(favicon) ? [...head, favicon] : head;
}

/** Reads at most maxBytes of a body (the rest is not read). */
async function readPrefix(res: Response, maxBytes: number): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array(await res.arrayBuffer()).slice(0, maxBytes);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const part = value.byteLength > maxBytes - total ? value.subarray(0, maxBytes - total) : value;
      chunks.push(part);
      total += part.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

const signal = () => AbortSignal.timeout(WEB_APP_ICON_FETCH_TIMEOUT_MS);

const hostOf = (url: string): string => {
  try {
    return new URL(url).hostname
      .toLowerCase()
      .replace(/^\[|\]$/g, '')
      .replace(/\.+$/, '');
  } catch {
    return '';
  }
};

function ipv4(host: string): number[] | undefined {
  const parts = host.split('.');
  if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p))) return undefined;
  const n = parts.map(Number);
  return n.every((x) => x <= 255) ? n : undefined;
}

/** Loopback, unspecified, private, shared (CGNAT), link-local, multicast and
 * reserved IPv4 addresses. */
function localIPv4(a: number, b: number): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a >= 224
  );
}

/** The eight groups of an IPv6 address (an IPv4 tail read as two), or
 * undefined. */
function ipv6Groups(host: string): number[] | undefined {
  let h = host;
  const tail = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(h);
  if (tail) {
    const v4 = ipv4(tail[1]!);
    if (!v4) return undefined;
    const [a, b, c, d] = v4 as [number, number, number, number];
    h = `${h.slice(0, -tail[1]!.length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = h.split('::');
  if (halves.length > 2) return undefined;
  const split = (s: string) => (s ? s.split(':') : []);
  const head = split(halves[0]!);
  const rest = halves.length === 2 ? split(halves[1]!) : [];
  const fill = 8 - head.length - rest.length;
  if (halves.length === 2 ? fill < 1 : fill !== 0) return undefined;
  const groups = [...head, ...Array<string>(halves.length === 2 ? fill : 0).fill('0'), ...rest];
  if (!groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return undefined;
  return groups.map((g) => parseInt(g, 16));
}

/** Loopback, unspecified, unique local, link-local, site-local and
 * multicast IPv6 addresses, and IPv4 addresses embedded in IPv6 (mapped,
 * compatible, NAT64) that are local. */
function localIPv6(g: number[]): boolean {
  const zeros = (n: number) => g.slice(0, n).every((x) => x === 0);
  const g0 = g[0]!;
  if (zeros(8) || (zeros(7) && g[7] === 1)) return true;
  if ((g0 & 0xfe00) === 0xfc00 || (g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0 || (g0 & 0xff00) === 0xff00) return true;
  const embedded = zeros(5) && (g[5] === 0xffff || g[5] === 0);
  const nat64 = g0 === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0);
  return (embedded || nat64) && localIPv4(g[6]! >> 8, g[6]! & 0xff);
}

/** Whether a URL's host is of the local machine or network: a loopback,
 * private, link-local (or otherwise not public) address, `localhost` and
 * names below it, a `.local` (mDNS) name, or a single-label name. */
export function isLocalWebHost(url: string): boolean {
  const h = hostOf(url);
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')) return true;
  const v4 = ipv4(h);
  if (v4) return localIPv4(v4[0]!, v4[1]!);
  if (h.includes(':')) {
    const g = ipv6Groups(h);
    return g ? localIPv6(g) : true;
  }
  return !h.includes('.');
}

/** Whether `url` may be fetched for the icon of the app at appUrl: a page a
 * view may load (safeWebUrl), and on the local machine or network only for
 * an app that is itself there (a local development server). */
export function iconUrlAllowed(url: string, appUrl: string, origin: string): boolean {
  return safeWebUrl(url, origin) && (isLocalWebHost(appUrl) || !isLocalWebHost(url));
}

/** The credentials a fetch of `url` for the app at appUrl sends: the app
 * profile's cookies to the app's own site only, its host or a host one is a
 * subdomain of the other's (a stand-in for the registrable domain, which
 * would need the public suffix list); nothing to any other. */
export function iconCredentials(url: string, appUrl: string): IconCredentials {
  const t = hostOf(url);
  const a = hostOf(appUrl);
  const same = t !== '' && a !== '' && (t === a || t.endsWith(`.${a}`) || (t.includes('.') && a.endsWith(`.${t}`)));
  return same ? IconCredentials.Include : IconCredentials.Omit;
}

const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

/** Fetches `url` for the icon of the app at appUrl, following at most
 * MAX_WEB_APP_ICON_REDIRECTS redirects, each hop checked by iconUrlAllowed
 * and sent the credentials iconCredentials gives it: the response, when it
 * answered OK, and the address that answered. */
async function fetchSafe(
  url: string,
  fetcher: IconFetcher,
  appUrl: string,
  origin: string,
  accept?: string,
): Promise<{ res: Response; url: string } | undefined> {
  const limit = signal();
  let at = url;
  for (let hop = 0; ; hop++) {
    if (!iconUrlAllowed(at, appUrl, origin)) return undefined;
    const res = await fetcher(at, {
      signal: limit,
      credentials: iconCredentials(at, appUrl),
      ...(accept ? { headers: { Accept: accept } } : {}),
    });
    if (REDIRECT_STATUSES.has(res.status)) {
      await res.body?.cancel().catch(() => {});
      const location = res.headers.get('location');
      const next = location !== null && hop < MAX_WEB_APP_ICON_REDIRECTS ? resolveUrl(location, at) : undefined;
      if (!next) return undefined;
      at = next;
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return undefined;
    }
    return { res, url: at };
  }
}

/** An IconFetcher over Electron's `net.request` in the app profile's
 * session (`request`: `(o) => net.request({ ...o, session })`): each call
 * one request that sends cookies only as `credentials` says and follows no
 * redirect (Electron's `fetch` follows them, or with `redirect: 'manual'`
 * fails without saying where to), answering a redirect as its 3xx response
 * with its `Location`. */
export function electronIconFetcher(request: (options: ClientRequestConstructorOptions) => ClientRequest): IconFetcher {
  return (url, init) =>
    new Promise<Response>((resolve, reject) => {
      if (init.signal.aborted) {
        reject(init.signal.reason);
        return;
      }
      const req = request({ url, method: 'GET', redirect: 'manual', credentials: init.credentials });
      let settled = false;
      const settle = (fn: () => void) => {
        if (settled) return;
        settled = true;
        fn();
      };
      // Also ends a body still being read.
      init.signal.addEventListener(
        'abort',
        () => {
          req.abort();
          settle(() => reject(init.signal.reason));
        },
        { once: true },
      );
      for (const [name, value] of Object.entries(init.headers ?? {})) req.setHeader(name, value);
      // Not followed (no followRedirect): the request ends here.
      req.on('redirect', (statusCode, _method, redirectUrl) =>
        settle(() => resolve(new Response(null, { status: statusCode, headers: { location: redirectUrl } }))),
      );
      req.on('response', (res) => {
        const headers = new Headers();
        for (const [name, value] of Object.entries(res.headers)) {
          for (const v of Array.isArray(value) ? value : [value]) if (typeof v === 'string') headers.append(name, v);
        }
        const empty = [101, 204, 205, 304].includes(res.statusCode);
        const body = empty ? null : (Readable.toWeb(res as unknown as Readable) as ReadableStream<Uint8Array>);
        settle(() => resolve(new Response(body, { status: res.statusCode, headers })));
      });
      req.on('error', (err) => settle(() => reject(err)));
      req.end();
    });
}

/** Detects an app's icon: reads its start page's head (and manifest), then
 * fetches its best icons in turn until one is a raster image of at most
 * 32 KiB, which `store` keeps; '' when none is. */
export async function detectWebAppIcon(
  appUrl: string,
  fetcher: IconFetcher,
  origin: string,
  store: (bytes: Uint8Array, contentType: string | null) => string | undefined,
): Promise<string> {
  let pageUrl = appUrl;
  let found: IconCandidate[] = [];
  try {
    const page = await fetchSafe(appUrl, fetcher, appUrl, origin, 'text/html,application/xhtml+xml');
    if (page) {
      pageUrl = page.url;
      const type = (page.res.headers.get('content-type') ?? '').toLowerCase();
      if (!type || type.includes('html')) {
        const html = new TextDecoder('utf-8', { fatal: false }).decode(await readPrefix(page.res, WEB_APP_ICON_PAGE_MAX_BYTES));
        const links = parseIconLinks(html, pageUrl);
        found = links.icons;
        if (links.manifest) {
          const manifest = await fetchSafe(links.manifest, fetcher, appUrl, origin, 'application/manifest+json,application/json');
          const bytes = manifest ? await readBoundedBytes(manifest.res, WEB_APP_ICON_MANIFEST_MAX_BYTES) : undefined;
          if (manifest && bytes) {
            try {
              found = [...found, ...parseManifestIcons(JSON.parse(new TextDecoder().decode(bytes)), manifest.url)];
            } catch {
              // a manifest that does not read names no icons
            }
          }
        }
      } else {
        await page.res.body?.cancel().catch(() => {});
      }
    }
  } catch {
    // the page did not load: /favicon.ico is still tried
  }
  for (const c of iconTries(rankIconCandidates(found, pageUrl))) {
    try {
      const icon = await fetchSafe(c.url, fetcher, appUrl, origin, 'image/*');
      if (!icon) continue;
      const bytes = await readBoundedBytes(icon.res, MAX_WEB_APP_ICON_BYTES);
      const dataUrl = bytes ? store(bytes, icon.res.headers.get('content-type')) : undefined;
      if (dataUrl) return dataUrl;
    } catch {
      // next one
    }
  }
  return '';
}

export interface WebAppIconsOptions {
  /** The app's origin (`APP_ORIGIN`), never fetched. */
  origin: string;
  /** The icons' cache (FaviconCache with `iconsOnly`, `<userData>/web-app-icons`). */
  cache: FaviconCache;
  /** Fetches through the session of the app's profile, following no
   * redirect (electronIconFetcher; undefined: the profile is not
   * whitelisted, nothing is fetched). */
  fetcherFor(profile: string | undefined): IconFetcher | undefined;
  /** An app's icon changed ('' when it has none). */
  onIcon(update: WebAppIconUpdate): void;
  now?: () => number;
}

const cacheKey = (app: SyncedWebApp) => `webapp:${app.id}\n${app.url}`;

/** The detected icons of the Web Apps whose icon is `auto`: one detection at a
 * time, each app at most once per WEB_APP_ICON_RETRY_MS when it finds nothing
 * and once per WEB_APP_ICON_REFRESH_MS when it did. */
export class WebAppIcons {
  private apps = new Map<string, SyncedWebApp>();
  private readonly icons = new Map<string, string>();
  private readonly failedAt = new Map<string, number>();
  private readonly queue: string[] = [];
  private running?: Promise<void>;
  private readonly now: () => number;

  constructor(private readonly o: WebAppIconsOptions) {
    this.now = o.now ?? Date.now;
  }

  /** Every app's icon held now. */
  list(): WebAppIconUpdate[] {
    return [...this.icons].map(([app, icon]) => ({ app, icon }));
  }

  /** Takes the apps of a sync: icons of apps gone, no longer `auto` or moved to
   * another address are dropped; apps without a fresh icon are detected. */
  sync(apps: readonly SyncedWebApp[]): void {
    const next = new Map(apps.filter((a) => a.autoIcon).map((a) => [a.id, a] as const));
    for (const [id, prev] of this.apps) {
      const now = next.get(id);
      if (!now || now.url !== prev.url || now.profile !== prev.profile) {
        this.failedAt.delete(id);
        if (this.icons.delete(id)) this.o.onIcon({ app: id, icon: '' });
      }
    }
    this.apps = next;
    for (const app of next.values()) {
      const hit = this.o.cache.entry(cacheKey(app));
      if (hit && this.icons.get(app.id) !== hit.dataUrl) {
        this.icons.set(app.id, hit.dataUrl);
        this.o.onIcon({ app: app.id, icon: hit.dataUrl });
      }
      const stale = !hit || this.now() - hit.storedAt >= WEB_APP_ICON_REFRESH_MS;
      const failed = this.failedAt.get(app.id);
      if (stale && (failed === undefined || this.now() - failed >= WEB_APP_ICON_RETRY_MS)) this.enqueue(app.id);
    }
  }

  /** A running app's page gave a favicon: it is the app's icon while none was
   * detected (and when it is a raster image of at most 32 KiB). */
  noteFavicon(appId: string, dataUrl: string): void {
    const app = this.apps.get(appId);
    if (!app || this.icons.has(appId)) return;
    const m = /^data:[^;,]+;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
    if (!m) return;
    const kept = this.o.cache.put(cacheKey(app), null, Buffer.from(m[1]!, 'base64'));
    if (!kept) return;
    this.icons.set(appId, kept);
    this.o.onIcon({ app: appId, icon: kept });
  }

  /** Resolves once the queue is empty (tests). */
  async idle(): Promise<void> {
    while (this.running) await this.running;
  }

  private enqueue(id: string): void {
    if (this.queue.includes(id)) return;
    this.queue.push(id);
    this.running ??= this.drain().finally(() => {
      this.running = undefined;
    });
  }

  private async drain(): Promise<void> {
    for (let id = this.queue.shift(); id !== undefined; id = this.queue.shift()) {
      const app = this.apps.get(id);
      if (!app) continue;
      const fetcher = this.o.fetcherFor(app.profile);
      if (!fetcher) continue;
      const key = cacheKey(app);
      const icon = await detectWebAppIcon(app.url, fetcher, this.o.origin, (bytes, type) => this.o.cache.put(key, type, bytes)).catch(
        () => '',
      );
      // The app may have changed while its icon was fetched.
      if (this.apps.get(id) !== app) continue;
      if (!icon) {
        this.failedAt.set(id, this.now());
        continue;
      }
      this.failedAt.delete(id);
      if (this.icons.get(id) !== icon) {
        this.icons.set(id, icon);
        this.o.onIcon({ app: id, icon });
      }
    }
  }
}
