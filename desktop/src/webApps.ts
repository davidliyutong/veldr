// @state browser-profiles | Local hub and profile | configuration or directory identity changes | synchronize with a verified profile list | require confirmed removal and matching partition | Hub profile manifest
// @state-input web-profiles | Catalog changes invalidate permitted views and outstanding deletion receipts
// Desktop Web Apps support:
// 1. Profile partition whitelist synced from the built-in Hub's `/api/ui/web-apps`,
//    refusing unknown or deleted profiles, clearing partitions when a profile is
//    explicitly deleted.
// 2. Bounded local favicon cache (at most 64 icons, each at most 32 KiB) for
//    native browser views' `page-favicon-updated` events.
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ProfilePartitionReclaimer, type PartitionConfirmResult, type PartitionReclaimDecision } from './partition';
import { sniffWebAppIconMime } from '../../plugins/webapps/shared/contract';
import { CONTRACT_LIMITS, type BrowserViewError, type EndpointParams, type ProfileSyncResult } from '@workspace/desktop-contract';
import {
  BROWSER_PARTITION,
  DEFAULT_BROWSER_USER_AGENT_MODE,
  isBrowserUserAgentMode,
  isValidProfileId,
  profilePartition,
  safeWebUrl,
  type BrowserUserAgentMode,
} from './policy';

export const MAX_FAVICON_ICONS = 64;
export const MAX_FAVICON_BYTES = 32 * 1024;
export const FAVICON_FETCH_TIMEOUT_MS = 5_000;

const ALLOWED_FAVICON_MIMES: ReadonlySet<string> = new Set([
  'image/png',
  'image/x-icon',
  'image/vnd.microsoft.icon',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/svg+xml',
]);

export interface HubWebAppsLink {
  fetch(path: string, init?: RequestInit): Promise<{ ok: boolean; status?: number; json(): Promise<unknown> }>;
}

/** Parses valid whitelisted profile IDs from a `GET /api/ui/web-apps` payload. */
export function parseWebAppsProfileIds(reply: unknown): string[] | undefined {
  if (typeof reply !== 'object' || reply === null) return undefined;
  const rawProfiles = (reply as { profiles?: unknown }).profiles;
  if (!Array.isArray(rawProfiles) || rawProfiles.length > CONTRACT_LIMITS.maxProfiles) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of rawProfiles) {
    if (typeof item !== 'object' || item === null) return undefined;
    const id = (item as { id?: unknown }).id;
    if (typeof id !== 'string' || !isValidProfileId(id)) return undefined;
    if (seen.has(id)) return undefined;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/** What the main process keeps of a Web App from `GET /api/ui/web-apps`: where
 * its start page is, its profile, the user agent of that profile, and whether
 * its icon is detected (`auto`). Names and images stay with the page. */
export interface SyncedWebApp {
  readonly id: string;
  readonly url: string;
  readonly profile?: string;
  readonly userAgent: BrowserUserAgentMode;
  readonly autoIcon: boolean;
}

/** Parses the apps of a `GET /api/ui/web-apps` payload (as the built-in Hub
 * validated them: plugins/webapps/hub/store.ts), or undefined when one does
 * not read, so that a sync fails closed. */
export function parseWebAppsApps(reply: unknown): SyncedWebApp[] | undefined {
  if (typeof reply !== 'object' || reply === null) return undefined;
  const rawApps = (reply as { apps?: unknown }).apps;
  if (rawApps === undefined) return [];
  if (!Array.isArray(rawApps) || rawApps.length > CONTRACT_LIMITS.maxWebApps) return undefined;
  const out: SyncedWebApp[] = [];
  const seen = new Set<string>();
  for (const item of rawApps) {
    if (typeof item !== 'object' || item === null) return undefined;
    const a = item as { id?: unknown; url?: unknown; profile?: unknown; userAgent?: unknown; icon?: unknown };
    if (typeof a.id !== 'string' || !isValidProfileId(a.id) || seen.has(a.id)) return undefined;
    if (typeof a.url !== 'string' || a.url.length > CONTRACT_LIMITS.maxWebUrlLen) return undefined;
    if (a.profile != null && (typeof a.profile !== 'string' || !isValidProfileId(a.profile))) return undefined;
    const userAgent = a.userAgent == null ? DEFAULT_BROWSER_USER_AGENT_MODE : a.userAgent;
    if (!isBrowserUserAgentMode(userAgent)) return undefined;
    const kind = a.icon == null ? 'auto' : typeof a.icon === 'object' ? (a.icon as { kind?: unknown }).kind : undefined;
    seen.add(a.id);
    out.push({
      id: a.id,
      url: a.url,
      ...(typeof a.profile === 'string' && a.profile ? { profile: a.profile } : {}),
      userAgent,
      autoIcon: kind === 'auto',
    });
  }
  return out;
}

/** The user agent of each named profile's partition: what its apps ask for
 * (the built-in Hub refuses apps of one profile that disagree; the first one
 * counts should a hand edit slip through). The Default partition is never in
 * it: it keeps DEFAULT_BROWSER_USER_AGENT_MODE. */
export function profileUserAgentModes(apps: readonly SyncedWebApp[]): Map<string, BrowserUserAgentMode> {
  const out = new Map<string, BrowserUserAgentMode>();
  for (const a of apps) {
    if (a.profile && !out.has(a.profile)) out.set(a.profile, a.userAgent);
  }
  return out;
}

export type PartitionResolution =
  | { readonly ok: true; readonly partition: string; readonly profile?: string }
  | { readonly ok: false; readonly error: Extract<BrowserViewError, 'unknown_profile' | 'deleted_profile'> };

const HEX64_RE = /^[0-9a-f]{64}$/;

export interface ProfileWhitelistOptions {
  hub: HubWebAppsLink;
  userDataDir: string;
  platform?: string;
  onProfileDisabled?: (profileId: string) => void;
  onProfileRemoved?: (profileId: string) => Promise<boolean | void> | boolean | void;
  /** Called after each successful sync with the apps it read (user agents, icons). */
  onAppsSynced?: (apps: readonly SyncedWebApp[]) => void;
  /** Privacy-safe partition reclamation outcomes (no profile IDs, paths or errors). */
  onReclaimDecision?: (decision: PartitionReclaimDecision) => void;
}

/** Authoritative main-process whitelist of browser identity profiles read from
 * the built-in Hub's `/api/ui/web-apps`. Refuses views for unknown or deleted
 * profiles. Only an explicit committed deletion may clear site data. */
export class ProfileWhitelist {
  private readonly allowed = new Set<string>();
  private readonly deleted = new Set<string>();
  private syncedApps: readonly SyncedWebApp[] = [];
  private userAgentModes = new Map<string, BrowserUserAgentMode>();
  // Permission, revision and removal receipt come from one successful read.
  private catalog?: {
    digest?: string;
    rev?: number;
    removal?: { profileId: string; removalId: string };
  };
  private readonly reclaimer: ProfilePartitionReclaimer;
  private syncing?: Promise<ProfileSyncResult>;
  private refreshPending = false;

  constructor(private readonly o: ProfileWhitelistOptions) {
    this.reclaimer = new ProfilePartitionReclaimer(o.onReclaimDecision);
  }

  /** Whether the last whitelist refresh succeeded. */
  get isSynced(): boolean {
    return !!this.catalog;
  }

  /** Snapshot of currently allowed profile IDs. */
  list(): string[] {
    return [...this.allowed].sort();
  }

  /** The apps of the last successful sync. */
  apps(): readonly SyncedWebApp[] {
    return this.syncedApps;
  }

  /** The user agent of a partition's sessions: the Default partition's is
   * always DEFAULT_BROWSER_USER_AGENT_MODE; a named profile's is what its
   * apps ask for. */
  userAgentMode(profileId?: string): BrowserUserAgentMode {
    return (profileId && this.userAgentModes.get(profileId)) || DEFAULT_BROWSER_USER_AGENT_MODE;
  }

  /** Resolves the session partition for an optional profile id.
   * Empty/undefined -> `persist:browser`. Named profile -> must be syntactically
   * valid AND present in the active whitelist; otherwise refused. */
  resolve(profileId?: string): PartitionResolution {
    if (!profileId) return { ok: true, partition: BROWSER_PARTITION };
    const part = profilePartition(profileId);
    if (!part) return { ok: false, error: 'unknown_profile' };
    if (this.catalog && this.allowed.has(profileId) && !this.reclaimer.isReclaiming(profileId))
      return { ok: true, partition: part, profile: profileId };
    if (this.deleted.has(profileId)) return { ok: false, error: 'deleted_profile' };
    return { ok: false, error: 'unknown_profile' };
  }

  /** Fetches `/api/ui/web-apps` from the built-in Hub, updates the whitelist,
   * and disables views for profiles no longer listed. */
  sync(): Promise<ProfileSyncResult> {
    if (this.syncing) {
      this.refreshPending = true;
      return this.syncing;
    }
    // A broadcast can arrive after the Hub read the first snapshot. Drain
    // that invalidation before any caller acts on the result.
    const refresh = async () => {
      let result: ProfileSyncResult;
      do {
        this.refreshPending = false;
        const read = await this.doSync();
        // A reservation is not a new whitelist. Keep active profiles, but
        // require a fresh catalog for any clear or removal.
        result = read === 'retiring' ? { ok: false, profiles: this.list() } : read;
        if (read !== 'retiring' && !result.ok && !this.refreshPending) {
          const wasSynced = this.catalog;
          this.catalog = undefined;
          if (wasSynced) for (const id of this.allowed) this.o.onProfileDisabled?.(id);
        }
      } while (this.refreshPending);
      return result;
    };
    const run = refresh().finally(() => {
      if (this.syncing === run) this.syncing = undefined;
    });
    this.syncing = run;
    return run;
  }

  private async doSync(): Promise<ProfileSyncResult | 'retiring'> {
    let ids: string[] | undefined;
    let apps: SyncedWebApp[] | undefined;
    let catalog: typeof this.catalog;
    try {
      const res = await this.o.hub.fetch('/api/ui/web-apps?cleanup=explicit', { signal: AbortSignal.timeout(5_000) });
      if (!res.ok) {
        if (res.status === 503 && ((await res.json()) as { error?: string })?.error === 'plugin_unavailable') return 'retiring';
        return { ok: false, profiles: this.list() };
      }
      const reply = await res.json();
      if (!reply || typeof reply !== 'object' || !('version' in reply) || reply.version !== 1 || !('apps' in reply))
        return { ok: false, profiles: this.list() };
      catalog = {
        digest: 'digest' in reply && typeof reply.digest === 'string' && HEX64_RE.test(reply.digest) ? reply.digest : undefined,
        rev: 'rev' in reply && typeof reply.rev === 'number' && Number.isSafeInteger(reply.rev) && reply.rev >= 0 ? reply.rev : undefined,
        removal:
          'removedProfile' in reply &&
          typeof reply.removedProfile === 'string' &&
          isValidProfileId(reply.removedProfile) &&
          'removalId' in reply &&
          typeof reply.removalId === 'string' &&
          HEX64_RE.test(reply.removalId)
            ? { profileId: reply.removedProfile, removalId: reply.removalId }
            : undefined,
      };
      ids = parseWebAppsProfileIds(reply);
      apps = parseWebAppsApps(reply);
    } catch {
      return { ok: false, profiles: this.list() };
    }
    if (!ids || !apps || apps.some((a) => a.profile && !ids?.includes(a.profile))) return { ok: false, profiles: this.list() };

    // A newer invalidation arrived before this reply. Avoid exposing stale
    // permissions to onAppsSynced, even for the duration of the next fetch.
    if (this.refreshPending) return { ok: true, profiles: this.list() };
    const next = new Set(ids);
    const removed: string[] = [];
    for (const prev of this.allowed) {
      if (!next.has(prev)) removed.push(prev);
    }

    this.allowed.clear();
    for (const id of next) {
      this.allowed.add(id);
      this.deleted.delete(id);
    }
    for (const id of removed) this.deleted.add(id);
    this.syncedApps = apps;
    this.userAgentModes = profileUserAgentModes(apps);
    this.catalog = catalog;
    this.o.onAppsSynced?.(apps);

    for (const id of removed) this.o.onProfileDisabled?.(id);
    return { ok: true, profiles: this.list() };
  }

  /** Clears a profile's site data (cookies, storage, cache) with `clear`
   * given its partition: the Default profile's (`''`, `persist:browser`) or
   * a profile the whitelist has after a refresh from `/api/ui/web-apps`; any
   * other id clears nothing. */
  async clearData(target: EndpointParams<'profiles.clearData'>, clear: (partition: string) => Promise<boolean>): Promise<boolean> {
    if (target === '') return clear(BROWSER_PARTITION);
    // A remove and recreate can restore the exact same digest.
    const part = profilePartition(target.profileId);
    if (!part) return false;
    return this.reclaimer.runExclusive(
      target.profileId,
      async () => {
        while (this.syncing) await this.syncing;
        const result = await this.sync();
        if (!result.ok || this.syncing || this.refreshPending || !this.catalog) return false;
        if (this.catalog.digest !== target.digest || this.catalog.rev !== target.rev || !this.allowed.has(target.profileId)) return false;
        return clear(part);
      },
      false,
    );
  }

  private async confirmRemoval(profileId: string, removalId: string): Promise<PartitionConfirmResult> {
    while (this.syncing) await this.syncing;
    const result = await this.sync();
    if (!result.ok || this.syncing || this.refreshPending || !this.catalog) {
      return { ok: false, reason: 'catalog_unavailable' };
    }
    if (result.profiles.includes(profileId)) return { ok: false, reason: 'profile_active' };
    const lower = profileId.toLowerCase();
    if (result.profiles.some((id) => id.toLowerCase() === lower)) return { ok: false, reason: 'case_alias' };
    if (this.catalog.removal?.profileId !== profileId || this.catalog.removal.removalId !== removalId) {
      return { ok: false, reason: 'receipt_unconfirmed' };
    }
    return { ok: true };
  }

  /** Confirm the explicit deletion and the partition identity around
   * asynchronous session cleanup via the centralized reclaimer. */
  async deletePartition(profileId: string, removalId: string): Promise<boolean> {
    const outcome = await this.reclaimer.reclaim({
      userDataDir: this.o.userDataDir,
      profileId,
      removalId,
      confirm: () => this.confirmRemoval(profileId, removalId),
      onConfirmedRemoval: () => {
        this.deleted.add(profileId);
        this.o.onProfileDisabled?.(profileId);
      },
      clearSession: () => this.o.onProfileRemoved?.(profileId),
    });
    return outcome.kind === 'removed';
  }
}

// ---- Bounded local favicon cache (max 64 icons, max 32 KiB each) ----

function normalizeMime(contentType: string | null | undefined, bytes: Uint8Array, iconsOnly: boolean): string | undefined {
  // A Web App's icon is what its bytes are, among the raster types only.
  if (iconsOnly) return sniffWebAppIconMime(bytes);
  if (contentType) {
    const base = contentType.split(';', 1)[0]!.trim().toLowerCase();
    if (ALLOWED_FAVICON_MIMES.has(base)) return base;
  }
  // Fallback magic-byte sniffing for servers that omit or mislabel Content-Type.
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes.length >= 4 && bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && bytes[3] === 0x00) return 'image/x-icon';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif';
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  return undefined;
}

function faviconKey(url: string): string {
  return createHash('sha256').update(url).digest('hex').slice(0, 32);
}

interface DiskIconRecord {
  url: string;
  dataUrl: string;
  touchedAt: number;
  /** When the icon was fetched (absent in records of earlier builds: touchedAt). */
  storedAt?: number;
}

/** Reads at most maxBytes of a response's body (refusing a larger declared
 * length up front), or undefined when it is empty or longer. */
export async function readBoundedBytes(res: Response, maxBytes: number): Promise<Uint8Array | undefined> {
  const lenHeader = res.headers.get('content-length');
  if (lenHeader) {
    const declared = Number(lenHeader);
    if (Number.isFinite(declared) && declared > maxBytes) return undefined;
  }
  if (!res.body) {
    const ab = await res.arrayBuffer();
    return ab.byteLength > 0 && ab.byteLength <= maxBytes ? new Uint8Array(ab) : undefined;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return undefined;
      }
      chunks.push(value);
    }
  } catch {
    return undefined;
  }
  if (total === 0) return undefined;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

export interface FaviconCacheOptions {
  /** Directory on disk (`<userData>/browser-favicons`), or empty for memory-only. */
  dir?: string;
  maxIcons?: number;
  maxBytes?: number;
  now?: () => number;
  /** Keeps Web App icons only: PNG, JPEG, ICO or WebP as their bytes say,
   * whatever Content-Type the server gave (never SVG). */
  iconsOnly?: boolean;
}

interface MemIcon {
  dataUrl: string;
  touchedAt: number;
  storedAt: number;
}

/** Local LRU cache for browser view favicons (max 64 icons, max 32 KiB raw
 * bytes each), persisted under `<userData>/browser-favicons` with mode 0700/0600. */
export class FaviconCache {
  private readonly dir: string;
  private readonly maxIcons: number;
  private readonly maxBytes: number;
  private readonly now: () => number;
  private readonly iconsOnly: boolean;
  private readonly mem = new Map<string, MemIcon>();
  private loaded = false;

  constructor(o: FaviconCacheOptions = {}) {
    this.dir = o.dir ? resolve(o.dir) : '';
    this.maxIcons = o.maxIcons ?? MAX_FAVICON_ICONS;
    this.maxBytes = o.maxBytes ?? MAX_FAVICON_BYTES;
    this.now = o.now ?? Date.now;
    this.iconsOnly = o.iconsOnly === true;
  }

  get size(): number {
    this.ensureLoaded();
    return this.mem.size;
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.dir) return;
    let files: string[];
    try {
      files = readdirSync(this.dir);
    } catch {
      return;
    }
    const items: Array<{ key: string } & MemIcon> = [];
    for (const file of files) {
      if (!/^[0-9a-f]{32}\.json$/.test(file)) continue;
      const full = join(this.dir, file);
      try {
        const st = statSync(full);
        if (!st.isFile() || st.size > 64 * 1024) continue;
        const parsed = JSON.parse(readFileSync(full, 'utf8')) as Partial<DiskIconRecord>;
        if (typeof parsed.dataUrl === 'string' && parsed.dataUrl.startsWith('data:image/') && typeof parsed.touchedAt === 'number') {
          const storedAt = typeof parsed.storedAt === 'number' ? parsed.storedAt : parsed.touchedAt;
          items.push({ key: file.slice(0, 32), dataUrl: parsed.dataUrl, touchedAt: parsed.touchedAt, storedAt });
        }
      } catch {
        // ignore corrupt cache file
      }
    }
    items.sort((a, b) => a.touchedAt - b.touchedAt);
    for (const item of items) this.mem.set(item.key, { dataUrl: item.dataUrl, touchedAt: item.touchedAt, storedAt: item.storedAt });
    this.evict();
  }

  get(url: string): string | undefined {
    return this.entry(url)?.dataUrl;
  }

  /** The cached icon under `url` and when it was fetched (refreshing its LRU place). */
  entry(url: string): { dataUrl: string; storedAt: number } | undefined {
    this.ensureLoaded();
    const key = faviconKey(url);
    const entry = this.mem.get(key);
    if (!entry) return undefined;
    // Refresh LRU order.
    this.mem.delete(key);
    entry.touchedAt = this.now();
    this.mem.set(key, entry);
    return { dataUrl: entry.dataUrl, storedAt: entry.storedAt };
  }

  /** Forgets the icon under `url` (memory and disk). */
  delete(url: string): void {
    this.ensureLoaded();
    const key = faviconKey(url);
    if (!this.mem.delete(key) || !this.dir) return;
    try {
      rmSync(join(this.dir, `${key}.json`), { force: true });
    } catch {
      // ignore
    }
  }

  put(url: string, contentType: string | null | undefined, bytes: Uint8Array): string | undefined {
    this.ensureLoaded();
    if (bytes.byteLength === 0 || bytes.byteLength > this.maxBytes) return undefined;
    const mime = normalizeMime(contentType, bytes, this.iconsOnly);
    if (!mime) return undefined;
    const dataUrl = `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`;
    const key = faviconKey(url);
    const touchedAt = this.now();
    this.mem.delete(key);
    this.mem.set(key, { dataUrl, touchedAt, storedAt: touchedAt });
    if (this.dir) this.writeDisk(key, { url, dataUrl, touchedAt, storedAt: touchedAt });
    this.evict();
    return dataUrl;
  }

  /** Captures and caches a favicon URL (`data:image/...` or safe `http(s):` via
   * the view's session fetcher). Returns the cached data URL, or `''` if
   * invalid, forbidden, or exceeding 32 KiB. */
  async capture(faviconUrl: string, fetcher: (url: string, signal: AbortSignal) => Promise<Response>, appOrigin: string): Promise<string> {
    if (typeof faviconUrl !== 'string' || !faviconUrl) return '';
    const cached = this.get(faviconUrl);
    if (cached) return cached;

    const dataMatch = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(faviconUrl);
    if (dataMatch) {
      const mime = dataMatch[1]!.toLowerCase();
      if (!ALLOWED_FAVICON_MIMES.has(mime) && !this.iconsOnly) return '';
      const raw = Buffer.from(dataMatch[2]!.replace(/\s+/g, ''), 'base64');
      return this.put(faviconUrl, mime, raw) ?? '';
    }

    if (!safeWebUrl(faviconUrl, appOrigin)) return '';
    try {
      const res = await fetcher(faviconUrl, AbortSignal.timeout(FAVICON_FETCH_TIMEOUT_MS));
      if (!res.ok) return '';
      const bytes = await readBoundedBytes(res, this.maxBytes);
      if (!bytes) return '';
      return this.put(faviconUrl, res.headers.get('content-type'), bytes) ?? '';
    } catch {
      return '';
    }
  }

  private writeDisk(key: string, record: DiskIconRecord): void {
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const target = join(this.dir, `${key}.json`);
      const tmp = join(this.dir, `.${key}.${process.pid}.tmp`);
      writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
      renameSync(tmp, target);
    } catch {
      // cache persistence is best-effort
    }
  }

  private evict(): void {
    while (this.mem.size > this.maxIcons) {
      const oldestKey = this.mem.keys().next().value;
      if (!oldestKey) break;
      this.mem.delete(oldestKey);
      if (this.dir) {
        try {
          rmSync(join(this.dir, `${oldestKey}.json`), { force: true });
        } catch {
          // ignore
        }
      }
    }
  }
}
