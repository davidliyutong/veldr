// @state web-profiles | Desktop shell and profile | configuration digest changes | reread valid configuration | explicit conditional removal only | Local Web Apps catalog
// The Web Apps & Profiles of this computer (docs/features/45-web-apps.md):
// web-apps.json (mode 0600) in the app's namespace data directory, beside
// the built-in hub's settings.json, where a hand edit, a backup or a restore
// finds it. The shell owns it: no hub serves it, and every window reads and
// saves it here whichever hub it shows, since the profiles' sign-ins are
// this computer's partitions.
import { createHash, randomBytes } from 'node:crypto';
import { read, sameSig, watchFile, write, type Sig } from '../../backend/shared/host/userfile';
import {
  webAppsDocSchema,
  type WebAppsCatalogError,
  type WebAppsCatalogSnapshot,
  type WebAppsDocInput,
  type WebAppsSaveRequest,
  type WebAppsSaveResult,
  type WebAppsReadResult,
} from '@workspace/desktop-contract';
import {
  COLOR_RE,
  DEFAULT_WEB_APP_USER_AGENT,
  ID_RE,
  MAX_NAME_LEN,
  MAX_WEB_APP_ICON_BYTES,
  MAX_WEB_APP_ICON_DATA_URL_LEN,
  MAX_WEB_APP_URL_LEN,
  WEBAPPS_VERSION,
  WEB_APP_ICON_DATA_URL_RE,
  WEB_APP_ICON_NAMES,
  WEB_APP_USER_AGENTS,
  boundedWebAppUrl,
  sameIconMime,
  sniffWebAppIconMime,
  webAppName,
  type WebAppIconName,
  type WebAppUserAgent,
} from '@workspace/desktop-contract/contract/webApps';
import { APP_ORIGIN } from './origin';
import { safeWebUrl } from './policy';

export type WebApp = WebAppsCatalogSnapshot['apps'][number];
export type WebProfile = WebAppsCatalogSnapshot['profiles'][number];
export type WebAppIcon = NonNullable<WebApp['icon']>;
export interface WebAppsDoc {
  version: typeof WEBAPPS_VERSION;
  apps: WebApp[];
  profiles: WebProfile[];
}

/** A refusal of the catalog: its code is what a page reads; the message,
 * which never holds an address, is for the log. */
export class WebAppsCatalogFailure extends Error {
  constructor(
    readonly code: Exclude<WebAppsCatalogError, 'unavailable'>,
    message: string = code,
  ) {
    super(message);
    this.name = 'WebAppsCatalogFailure';
  }
}

const refuse = (message: string) => new WebAppsCatalogFailure('bad_request', message);

const USER_AGENTS: ReadonlySet<string> = new Set(WEB_APP_USER_AGENTS);
const ICON_NAMES: ReadonlySet<string> = new Set(WEB_APP_ICON_NAMES);
const FORMAT_CHARS = /\p{Cf}/u;

/** The address a Web App may start at, normalized: http(s) without
 * credentials, never the app's own (desktop/src/policy.ts safeWebUrl), and
 * no format characters that would hide part of it. */
export function webAppUrl(raw: string): string | undefined {
  if (raw.length > MAX_WEB_APP_URL_LEN || FORMAT_CHARS.test(raw) || !safeWebUrl(raw, APP_ORIGIN)) return undefined;
  return boundedWebAppUrl(new URL(raw).href);
}

/** Whether `data` is a `data:` URL of an allowed raster image of at most
 * MAX_WEB_APP_ICON_BYTES whose bytes are the type it declares. */
export function isWebAppIconDataUrl(data: unknown): data is string {
  if (typeof data !== 'string' || data.length > MAX_WEB_APP_ICON_DATA_URL_LEN) return false;
  const m = WEB_APP_ICON_DATA_URL_RE.exec(data);
  if (!m) return false;
  const bytes = Buffer.from(m[2]!, 'base64');
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_WEB_APP_ICON_BYTES) return false;
  const sniffed = sniffWebAppIconMime(bytes);
  return !!sniffed && sameIconMime(m[1]!, sniffed);
}

/** The stored form of an app's icon (undefined for auto). */
function parseIcon(raw: unknown, what: string): WebAppIcon | undefined {
  if (raw == null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw refuse(`${what}: invalid icon`);
  const icon = raw as Record<string, unknown>;
  const keys = Object.keys(icon);
  if (icon.kind === 'auto' && keys.length === 1) return undefined;
  if (icon.kind === 'lucide' && keys.length === 2 && typeof icon.name === 'string' && ICON_NAMES.has(icon.name)) {
    return { kind: 'lucide', name: icon.name as WebAppIconName };
  }
  if (icon.kind === 'image' && keys.length === 2 && isWebAppIconDataUrl(icon.data)) return { kind: 'image', data: icon.data };
  // Never echo the icon's data.
  throw refuse(`${what}: invalid icon`);
}

function cleanName(raw: string, what: string): string {
  const result = webAppName(raw);
  if (result.value !== undefined) return result.value;
  if (result.error === 'control') throw refuse(`${what}: control characters are not allowed`);
  if (result.error === 'required') throw refuse(`${what}: name is required`);
  throw refuse(`${what}: name exceeds ${MAX_NAME_LEN} characters`);
}

/** Validates a document and gives it its stored form; a refusal never
 * names an address. */
export function parseWebAppsDoc(raw: unknown): WebAppsDoc {
  const parsed = webAppsDocSchema.safeParse(raw);
  if (!parsed.success) {
    const where = parsed.error.issues.map((i) => i.path.join('.') || 'document').join(', ');
    throw refuse(`invalid web apps document (${where})`);
  }
  return normalize(parsed.data);
}

function normalize({ apps: rawApps, profiles: rawProfiles }: WebAppsDocInput): WebAppsDoc {
  const profileIds = new Set<string>();
  const profiles: WebProfile[] = [];
  for (const [i, p] of rawProfiles.entries()) {
    if (!ID_RE.test(p.id)) throw refuse(`profile ${i + 1}: invalid id`);
    if (profileIds.has(p.id)) throw refuse(`profile ${i + 1}: duplicate id`);
    const name = cleanName(p.name, `profile ${i + 1}`);
    if (!COLOR_RE.test(p.color)) throw refuse(`profile ${i + 1}: invalid color`);
    profileIds.add(p.id);
    profiles.push({ id: p.id, name, color: p.color });
  }

  const appIds = new Set<string>();
  const apps: WebApp[] = [];
  // A profile's partition has one user agent: the apps naming it agree.
  const profileAgents = new Map<string, { agent: string; app: number }>();
  for (const [i, a] of rawApps.entries()) {
    if (!ID_RE.test(a.id)) throw refuse(`app ${i + 1}: invalid id`);
    if (appIds.has(a.id)) throw refuse(`app ${i + 1}: duplicate id`);
    const name = cleanName(a.name, `app ${i + 1}`);
    const url = webAppUrl(a.url);
    if (!url) throw refuse(`app ${i + 1}: url is not allowed`);
    let profile: string | undefined;
    if (a.profile != null && a.profile !== '') {
      if (!ID_RE.test(a.profile) || !profileIds.has(a.profile)) throw refuse(`app ${i + 1}: unknown profile`);
      profile = a.profile;
    }
    const agent: string = a.userAgent == null || a.userAgent === '' ? DEFAULT_WEB_APP_USER_AGENT : a.userAgent;
    if (!USER_AGENTS.has(agent)) throw refuse(`app ${i + 1}: invalid user agent`);
    if (agent !== DEFAULT_WEB_APP_USER_AGENT && !profile) {
      throw refuse(`app ${i + 1}: a user agent other than ${DEFAULT_WEB_APP_USER_AGENT} needs a profile of the app's own`);
    }
    if (profile) {
      const other = profileAgents.get(profile);
      if (other && other.agent !== agent)
        throw refuse(`app ${i + 1}: its user agent differs from app ${other.app}, which has the same profile`);
      profileAgents.set(profile, { agent, app: other?.app ?? i + 1 });
    }
    const icon = parseIcon(a.icon, `app ${i + 1}`);
    appIds.add(a.id);
    apps.push({
      id: a.id,
      name,
      url,
      ...(profile ? { profile } : {}),
      ...(agent !== DEFAULT_WEB_APP_USER_AGENT ? { userAgent: agent as Exclude<WebAppUserAgent, 'standard'> } : {}),
      ...(icon ? { icon } : {}),
      ...(a.newTabMenu === false ? { newTabMenu: false as const } : {}),
    });
  }
  return { version: WEBAPPS_VERSION, apps, profiles };
}

const emptyDoc = (): WebAppsDoc => ({ version: WEBAPPS_VERSION, apps: [], profiles: [] });

export interface WebAppsCatalogOptions {
  /** How often watch checks the file when the system cannot report changes (2 s). */
  pollMs?: number;
}

/** The catalog of web-apps.json at path (none: kept in memory, for tests). */
export class WebAppsCatalog {
  private readonly pollMs: number;
  private readonly subs = new Set<(rev: number) => void>();
  private doc: WebAppsDoc = emptyDoc();
  private disk: 'initial' | 'missing' | 'valid' | 'invalid' = 'initial';
  private sig: Sig | undefined;
  private removal?: { removedProfile: string; removalId: string };
  private _rev = 0;

  constructor(
    readonly path = '',
    o: WebAppsCatalogOptions = {},
  ) {
    this.pollMs = o.pollMs ?? 2_000;
  }

  get rev(): number {
    return this._rev;
  }

  private get digest(): string {
    return createHash('sha256').update(JSON.stringify(this.doc)).digest('hex');
  }

  /** The catalog as the file holds it now, with its digest, revision and
   * the receipt of the profile the last save removed; throws
   * `web_apps_unavailable` while the file does not read. */
  snapshot(): WebAppsCatalogSnapshot {
    this.reload();
    if (this.disk === 'invalid') throw new WebAppsCatalogFailure('web_apps_unavailable');
    return {
      version: WEBAPPS_VERSION,
      apps: this.doc.apps.map((a) => ({ ...a, ...(a.icon ? { icon: { ...a.icon } } : {}) })),
      profiles: this.doc.profiles.map((p) => ({ ...p })),
      rev: this._rev,
      digest: this.digest,
      ...this.removal,
    };
  }

  /** snapshot() as a page reads it. */
  read(): WebAppsReadResult {
    try {
      return { ok: true, catalog: this.snapshot() };
    } catch {
      return { ok: false, error: 'web_apps_unavailable' };
    }
  }

  /** Loads web-apps.json (a missing file is an empty catalog); throws on
   * one that does not read, which then stays unavailable until repaired. */
  load(): void {
    if (!this.path) return;
    const previous = this.disk;
    const prevSig = this.sig;
    this.disk = 'invalid';
    this.sig = undefined;
    const { data, sig } = read(this.path);
    if (data === null) {
      // A file that existed and is gone cannot tell that its profiles were removed.
      if (previous !== 'initial' && previous !== 'missing') throw new WebAppsCatalogFailure('web_apps_unavailable');
      this.disk = 'missing';
      this.sig = sig;
      return;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
    } catch {
      throw new WebAppsCatalogFailure('web_apps_unavailable', 'web-apps.json does not read');
    }
    const next = parseWebAppsDoc(raw);
    if (JSON.stringify(next) !== JSON.stringify(this.doc) || (prevSig && !sameSig(prevSig, sig))) this.removal = undefined;
    this.doc = next;
    this.sig = sig;
    this.disk = 'valid';
  }

  /** Rereads the file (even a same-size edit with a restored timestamp);
   * a change of its contents is a new revision. */
  reload(): void {
    if (!this.path) return;
    const prev = this.digest;
    const recovering = this.disk === 'invalid';
    try {
      this.load();
    } catch {
      this.removal = undefined;
      if (!recovering) this.notify();
      return;
    }
    if (recovering || prev !== this.digest) this.notify();
  }

  /** Follows hand edits of web-apps.json until signal aborts. */
  watch(signal: AbortSignal, everyMs = this.pollMs): Promise<void> {
    if (!this.path) return Promise.resolve();
    return watchFile(signal, this.path, () => this.reload(), { fallbackPollMs: everyMs });
  }

  /** Saves a whole document over the catalog the page read: refused
   * (`web_apps_conflict`) when the catalog changed since (its digest), and
   * when it removes a profile other than `deleteProfile`, more than one, or
   * one without the revision the page saw. A removal is given a receipt
   * that authorizes deleting the profile's partition, unless another
   * profile's id differs only in case (Electron lowercases partition
   * directories). */
  save(request: WebAppsSaveRequest): WebAppsCatalogSnapshot {
    const next = normalize(request);
    const current = this.snapshot();
    const removed = current.profiles.filter((p) => !next.profiles.some((n) => n.id === p.id));
    if (
      request.digest !== current.digest ||
      removed.length > 1 ||
      request.deleteProfile !== removed[0]?.id ||
      (removed.length > 0 && request.rev !== current.rev)
    )
      throw new WebAppsCatalogFailure('web_apps_conflict');
    const gone = removed[0];
    const removal =
      gone && !next.profiles.some((p) => p.id.toLowerCase() === gone.id.toLowerCase())
        ? { removedProfile: gone.id, removalId: randomBytes(32).toString('hex') }
        : undefined;
    if (this.path) {
      try {
        this.sig = write(this.path, JSON.stringify(next, null, 2) + '\n', {
          expected: this.sig,
          changed: () => new WebAppsCatalogFailure('web_apps_conflict'),
        });
        this.disk = 'valid';
      } catch (e) {
        if (e instanceof WebAppsCatalogFailure) throw e;
        throw new WebAppsCatalogFailure('save', `could not save web-apps.json: ${(e as Error).message}`);
      }
    }
    this.doc = next;
    this.removal = removal;
    this.notify();
    return this.snapshot();
  }

  /** save() as a page asks for it. */
  saveFor(request: WebAppsSaveRequest): WebAppsSaveResult {
    try {
      return { ok: true, catalog: this.save(request) };
    } catch (e) {
      if (e instanceof WebAppsCatalogFailure) return { ok: false, error: e.code };
      return { ok: false, error: 'save' };
    }
  }

  /** Subscribes to new revisions; returns an unsubscribe. */
  onChange(fn: (rev: number) => void): () => void {
    this.subs.add(fn);
    return () => void this.subs.delete(fn);
  }

  private notify(): void {
    this._rev++;
    for (const fn of [...this.subs]) fn(this._rev);
  }
}
