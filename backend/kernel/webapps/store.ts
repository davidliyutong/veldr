// UI-side Web Apps and Profile definitions stored in the hub state directory
// as web-apps.json (mode 0600). Only served to desktop clients (/api/web-apps).
import { z } from 'zod';
import { read, sameSig, stat, watchFile, write, type Sig } from '#shared/host/userfile.ts';
import { Fail } from '../fail.ts';
import {
  DEFAULT_WEB_APP_USER_AGENT,
  MAX_WEB_APP_ICON_BYTES,
  MAX_WEB_APP_ICON_DATA_URL_LEN,
  sameIconMime,
  sniffWebAppIconMime,
  WEB_APP_ICON_DATA_URL_RE,
  WEB_APP_ICON_NAMES,
  WEB_APP_USER_AGENTS,
  type WebAppIconName,
  type WebAppUserAgent,
} from './icons.ts';
import { safeWebUrl, type HubAddressContext } from './url.ts';

export const WEBAPPS_VERSION = 1 as const;
export const MAX_WEB_APPS = 64;
export const MAX_WEB_PROFILES = 64;
export const MAX_NAME_LEN = 64;

/** Safe identifier usable in Electron session partition names (`persist:profile-<id>`). */
export const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** Hex color (#rgb / #rrggbb) or lowercase theme color token (e.g. "blue"). */
export const COLOR_RE = /^(?:#[0-9a-fA-F]{3}(?:[0-9a-fA-F]{3})?|[a-z][a-z0-9-]{0,31})$/;

const CONTROL_RE = /[\p{Cc}\p{Cf}]/u;

/** A Web App's icon besides `{kind: 'auto'}` (the default, stored as no
 * icon): a curated lucide icon, or a raster image as a `data:` URL. */
export type WebAppIcon = { kind: 'lucide'; name: WebAppIconName } | { kind: 'image'; data: string };

export interface WebApp {
  id: string;
  name: string;
  url: string;
  profile?: string;
  /** The user agent of the app's own profile; absent is `standard`. */
  userAgent?: Exclude<WebAppUserAgent, 'standard'>;
  /** Absent is `{kind: 'auto'}`: detected from the app's pages. */
  icon?: WebAppIcon;
  /** false: the tab bar's new-tab menu does not list the app (absent: it does). */
  newTabMenu?: false;
}

export interface WebProfile {
  id: string;
  name: string;
  color: string;
}

export interface WebAppsDoc {
  version: typeof WEBAPPS_VERSION;
  apps: WebApp[];
  profiles: WebProfile[];
}

export interface WebAppsState extends WebAppsDoc {
  rev: number;
}

export interface WebAppsOptions {
  /** How often watch checks the file for external edits (2 s). */
  pollMs?: number;
  /** Known hub origins refused by safeWebUrl when loading from disk. */
  hubOrigins?: readonly string[];
}

const rawProfileSchema = z.object({
  id: z.string(),
  name: z.string(),
  color: z.string(),
});

const rawAppSchema = z.object({
  id: z.string(),
  name: z.string(),
  url: z.string(),
  profile: z.string().nullish(),
  userAgent: z.string().nullish(),
  icon: z.unknown().nullish(),
  newTabMenu: z.boolean().nullish(),
});

const USER_AGENTS: ReadonlySet<string> = new Set(WEB_APP_USER_AGENTS);
const ICON_NAMES: ReadonlySet<string> = new Set(WEB_APP_ICON_NAMES);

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

/** The stored form of an app's icon (undefined for auto), or an error. */
function parseIcon(raw: unknown, what: string): WebAppIcon | undefined {
  if (raw == null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Fail('bad_request', 400, `${what}: invalid icon`);
  const icon = raw as Record<string, unknown>;
  const keys = Object.keys(icon);
  if (icon.kind === 'auto' && keys.length === 1) return undefined;
  if (icon.kind === 'lucide' && keys.length === 2 && typeof icon.name === 'string' && ICON_NAMES.has(icon.name)) {
    return { kind: 'lucide', name: icon.name as WebAppIconName };
  }
  if (icon.kind === 'image' && keys.length === 2 && isWebAppIconDataUrl(icon.data)) return { kind: 'image', data: icon.data };
  // Never echo the icon's data.
  throw new Fail('bad_request', 400, `${what}: invalid icon`);
}

const rawDocSchema = z.object({
  version: z.literal(WEBAPPS_VERSION),
  apps: z.array(rawAppSchema),
  profiles: z.array(rawProfileSchema),
});

function cleanName(raw: string, what: string): string {
  if (CONTROL_RE.test(raw)) throw new Fail('bad_request', 400, `${what}: control characters are not allowed`);
  const s = raw.trim();
  if (!s) throw new Fail('bad_request', 400, `${what}: name is required`);
  if (Array.from(s).length > MAX_NAME_LEN) throw new Fail('bad_request', 400, `${what}: name exceeds ${MAX_NAME_LEN} characters`);
  return s;
}

/** Validates and normalizes a WebApps document. Never includes raw URLs in
 * thrown error messages. */
export function parseWebAppsDoc(raw: unknown, hub?: HubAddressContext): WebAppsDoc {
  const parsed = rawDocSchema.safeParse(raw);
  if (!parsed.success) {
    // Summarize schema paths without leaking raw URL values.
    const where = parsed.error.issues.map((i) => i.path.join('.') || 'body').join(', ');
    throw new Fail('bad_request', 400, `invalid web apps payload (${where})`);
  }
  const { apps: rawApps, profiles: rawProfiles } = parsed.data;
  if (rawProfiles.length > MAX_WEB_PROFILES) {
    throw new Fail('bad_request', 400, `at most ${MAX_WEB_PROFILES} profiles`);
  }
  if (rawApps.length > MAX_WEB_APPS) {
    throw new Fail('bad_request', 400, `at most ${MAX_WEB_APPS} apps`);
  }

  const profileIds = new Set<string>();
  const profiles: WebProfile[] = [];
  for (let i = 0; i < rawProfiles.length; i++) {
    const p = rawProfiles[i]!;
    if (!ID_RE.test(p.id)) throw new Fail('bad_request', 400, `profile ${i + 1}: invalid id`);
    if (profileIds.has(p.id)) throw new Fail('bad_request', 400, `profile ${i + 1}: duplicate id`);
    const name = cleanName(p.name, `profile ${i + 1}`);
    if (!COLOR_RE.test(p.color)) throw new Fail('bad_request', 400, `profile ${i + 1}: invalid color`);
    profileIds.add(p.id);
    profiles.push({ id: p.id, name, color: p.color });
  }

  const appIds = new Set<string>();
  const apps: WebApp[] = [];
  // A profile's partition has one user agent: the apps naming it agree.
  const profileAgents = new Map<string, { agent: WebAppUserAgent; app: number }>();
  for (let i = 0; i < rawApps.length; i++) {
    const a = rawApps[i]!;
    if (!ID_RE.test(a.id)) throw new Fail('bad_request', 400, `app ${i + 1}: invalid id`);
    if (appIds.has(a.id)) throw new Fail('bad_request', 400, `app ${i + 1}: duplicate id`);
    const name = cleanName(a.name, `app ${i + 1}`);
    const url = safeWebUrl(a.url, hub);
    if (!url) throw new Fail('bad_request', 400, `app ${i + 1}: url is not allowed`);
    let profile: string | undefined;
    if (a.profile != null && a.profile !== '') {
      if (!ID_RE.test(a.profile) || !profileIds.has(a.profile)) {
        throw new Fail('bad_request', 400, `app ${i + 1}: unknown profile`);
      }
      profile = a.profile;
    }
    const agent = a.userAgent == null || a.userAgent === '' ? DEFAULT_WEB_APP_USER_AGENT : a.userAgent;
    if (!USER_AGENTS.has(agent)) throw new Fail('bad_request', 400, `app ${i + 1}: invalid user agent`);
    if (agent !== DEFAULT_WEB_APP_USER_AGENT && !profile) {
      throw new Fail(
        'bad_request',
        400,
        `app ${i + 1}: a user agent other than ${DEFAULT_WEB_APP_USER_AGENT} needs a profile of the app's own`,
      );
    }
    if (profile) {
      const other = profileAgents.get(profile);
      if (other && other.agent !== agent) {
        throw new Fail('bad_request', 400, `app ${i + 1}: its user agent differs from app ${other.app}, which has the same profile`);
      }
      profileAgents.set(profile, { agent: agent as WebAppUserAgent, app: other?.app ?? i + 1 });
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

export class WebApps {
  readonly path: string;
  private readonly pollMs: number;
  private readonly hubOrigins: readonly string[];
  private readonly subs = new Set<(rev: number) => void>();
  private doc: WebAppsDoc = emptyDoc();
  private sig: Sig = { exists: false, mtimeNs: 0n, size: 0 };
  private _rev = 0;

  constructor(path = '', o: WebAppsOptions = {}) {
    this.path = path;
    this.pollMs = o.pollMs ?? 2_000;
    this.hubOrigins = o.hubOrigins ?? [];
  }

  get rev(): number {
    return this._rev;
  }

  state(): WebAppsState {
    return {
      version: WEBAPPS_VERSION,
      apps: this.doc.apps.map((a) => ({ ...a, ...(a.icon ? { icon: { ...a.icon } } : {}) })),
      profiles: this.doc.profiles.map((p) => ({ ...p })),
      rev: this._rev,
    };
  }

  /** Loads web-apps.json from disk (missing file starts empty). Throws on
   * unreadable or invalid JSON so the host can log and fall back cleanly. */
  load(): void {
    if (!this.path) return;
    const { data, sig } = read(this.path);
    this.sig = sig;
    if (data === null) {
      this.doc = emptyDoc();
      return;
    }
    const raw: unknown = JSON.parse(data.toString('utf8'));
    this.doc = parseWebAppsDoc(raw, { origins: this.hubOrigins });
  }

  /** Rereads the file if modified on disk since the last read or write;
   * invalid edits leave the previous valid state untouched. */
  reload(): void {
    if (!this.path) return;
    const cur = stat(this.path);
    if (sameSig(cur, this.sig)) return;
    try {
      const { data, sig } = read(this.path);
      this.sig = sig;
      const next = data === null ? emptyDoc() : parseWebAppsDoc(JSON.parse(data.toString('utf8')), { origins: this.hubOrigins });
      const changed = JSON.stringify(next) !== JSON.stringify(this.doc);
      this.doc = next;
      if (changed) this.notify();
    } catch {
      // Ignore corrupt hand edits until valid again; keep last good state.
      this.sig = cur;
    }
  }

  /** Watches web-apps.json for hand edits until signal aborts (falling back
   * to polling every pollMs / everyMs only when fs.watch is unavailable). */
  watch(signal: AbortSignal, everyMs = this.pollMs): Promise<void> {
    if (!this.path) return Promise.resolve();
    return watchFile(signal, this.path, () => this.reload(), { fallbackPollMs: everyMs });
  }

  /** Validates, saves atomically (mode 0600), increments rev, and notifies
   * subscribers. */
  set(raw: unknown, hub?: HubAddressContext): WebAppsState {
    const mergedHub: HubAddressContext = {
      origins: [...this.hubOrigins, ...(hub?.origins ?? [])],
      host: hub?.host,
    };
    const next = parseWebAppsDoc(raw, mergedHub);
    if (this.path) {
      const text = JSON.stringify(next, null, 2) + '\n';
      try {
        this.sig = write(this.path, text);
      } catch (e) {
        throw new Fail('save', 500, `could not save web-apps: ${(e as Error).message}`);
      }
    }
    this.doc = next;
    this.notify();
    return this.state();
  }

  /** Subscribes to changes; returns an unsubscribe callback. */
  onChange(fn: (rev: number) => void): () => void {
    this.subs.add(fn);
    return () => this.subs.delete(fn);
  }

  private notify(): void {
    this._rev++;
    for (const fn of [...this.subs]) fn(this._rev);
  }
}
