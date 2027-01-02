// @state desktop-downloads | Desktop profile, Hub and download id | completed download, hub removal or external file changes | retain verified paths from the current document | evict oldest records and forget removed hubs only from a complete unchanged file | Desktop saved download locations
// Only the shell knows the save path. A window can ask about a download
// of its Hub by id. Show executable files in the file manager instead of
// running them.
import { statSync } from 'node:fs';
import { DOWNLOAD_ID_RE } from '@workspace/desktop-contract/contract/downloads';
import { isValidHubId } from './policy';
import { privateRecords, type RecordStore } from './privateRecords';

export interface DownloadItemLike {
  getURL(): string;
  getSavePath(): string;
  once(event: 'done', listener: (event: unknown, state: 'completed' | 'cancelled' | 'interrupted') => void): unknown;
  canResume?(): boolean;
  resume?(): void;
}

/** The file system and the system's shell, as the records use them. */
export interface DownloadsHost extends RecordStore<DownloadRecord> {
  /** The file's kind, undefined when nothing is there. */
  stat(path: string): { file: boolean; executable: boolean } | undefined;
  showItemInFolder(path: string): void;
  /** Resolves with the system's error, '' when it opened. */
  openPath(path: string): Promise<string>;
  now(): number;
}

export interface DownloadRecord {
  hub: string;
  id: string;
  path: string;
  at: number;
}

/** How many downloads are remembered, across hubs (the page keeps fewer). */
export const MAX_RECORDS = 200;
/** Maximum in-progress or interrupted DownloadItems retained for in-place resume. */
const MAX_LIVE = 64;

const ROUTE_RE = /^\/api\/m\/[^/]+\/download$/;

/** Types of file that run something when opened: shown, never opened. */
const PROGRAMS = new Set(
  [
    // macOS
    'app command tool terminal workflow action scpt scptd applescript osax prefpane kext pkg mpkg webloc inetloc fileloc',
    // Windows
    'exe com bat cmd msi msp msc scr pif cpl hta reg lnk url ps1 psm1 vbs vbe js jse wsf wsh jar gadget application appref-ms appx msix',
    // Linux and scripts anywhere
    'sh bash zsh csh ksh fish run bin desktop appimage deb rpm py pl rb',
  ]
    .join(' ')
    .split(' ')
    .map((x) => `.${x}`),
);

/** Whether a file of this name is a program by its type. */
export function isProgramName(path: string): boolean {
  const base = path.split(/[\\/]/).pop() ?? '';
  const dot = base.lastIndexOf('.');
  return dot > 0 && PROGRAMS.has(base.slice(dot).toLowerCase());
}

/** The download id of an address, when it is the hub's download route on
 * `origin`. */
export function downloadIdOf(url: string, origin: string): string | undefined {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return undefined;
  }
  if (u.origin !== origin || !ROUTE_RE.test(u.pathname)) return undefined;
  const id = u.searchParams.get('dl');
  return id && DOWNLOAD_ID_RE.test(id) ? id : undefined;
}

type TrackedDownload = { phase: 'active'; item?: DownloadItemLike } | { phase: 'interrupted'; item: DownloadItemLike; watch: () => void };

export class DownloadRecords {
  private records: DownloadRecord[] | undefined;
  /** In-progress or interrupted Electron DownloadItems keyed by `${hub}\0${id}`
   * so the page can call downloads.resume(id) without restarting from byte 0. */
  private readonly tracked = new Map<string, TrackedDownload>();
  /** One session activity lease per hub while at least one download is active. */
  private readonly activityLeases = new Map<string, () => void>();

  constructor(
    private readonly host: DownloadsHost,
    private readonly max = MAX_RECORDS,
    private readonly acquireActivity?: (hubId: string) => () => void,
  ) {}

  private hasActiveDownloads(hub: string): boolean {
    const prefix = `${hub}\0`;
    for (const [key, entry] of this.tracked) {
      if (key.startsWith(prefix) && entry.phase === 'active') return true;
    }
    return false;
  }

  private syncActivity(hub: string): void {
    const active = this.hasActiveDownloads(hub);
    const held = this.activityLeases.get(hub);
    if (active && !held) {
      const release = this.acquireActivity?.(hub);
      if (release) this.activityLeases.set(hub, release);
    } else if (!active && held) {
      this.activityLeases.delete(hub);
      held();
    }
  }

  /** Follows a download of a window of `hub` served at `origin`; anything
   * but the hub's download route is not the page's and stays unrecorded. */
  track(hub: string, origin: string, item: DownloadItemLike): void {
    const id = downloadIdOf(item.getURL(), origin);
    if (!id) return;
    const key = `${hub}\0${id}`;
    // An absent entry was completed, cancelled, replaced or retired. A
    // delayed event must not recreate it after its successor completed.
    const watch = () => {
      const entry: TrackedDownload = { item, phase: 'active' };
      this.tracked.set(key, entry);
      this.syncActivity(hub);
      item.once('done', (_ev, state) => {
        if (this.tracked.get(key) !== entry) return;
        if (state === 'interrupted' && entry.item?.canResume?.()) {
          this.tracked.set(key, { item, phase: 'interrupted', watch });
          this.syncActivity(hub);
          return;
        }
        this.tracked.delete(key);
        if (state === 'completed') {
          const path = item.getSavePath();
          if (path) this.put({ hub, id, path, at: this.host.now() });
        }
        this.syncActivity(hub);
      });
    };
    this.tracked.delete(key);
    if (this.tracked.size >= MAX_RECORDS) {
      const evictedKey = this.tracked.keys().next().value!;
      const evictedHub = evictedKey.slice(0, evictedKey.indexOf('\0'));
      this.tracked.delete(evictedKey);
      if (evictedHub !== hub) this.syncActivity(evictedHub);
    }
    watch();
    // Keep native handles only for the latest MAX_LIVE items. A running
    // download can still finish later, so retain its identity for the
    // record, without keeping its item or enabling resume.
    if (this.tracked.size > MAX_LIVE) {
      const [oldKey, old] = [...this.tracked][this.tracked.size - MAX_LIVE - 1];
      if (old.phase === 'interrupted') this.tracked.delete(oldKey);
      else delete old.item;
    }
  }

  /** A resumable interruption can consume Electron's one-shot done listener.
   * Rearm it only then, before asking Chromium to resume. */
  resume(hub: string, id: string): 'resumed' | 'not_resumable' | 'unknown' {
    const key = `${hub}\0${id}`;
    const entry = this.tracked.get(key);
    if (!entry?.item) return 'unknown';
    const { item } = entry;
    if (!item.canResume?.() || !item.resume) {
      if (entry.phase === 'interrupted') this.tracked.delete(key);
      return 'not_resumable';
    }
    try {
      if (entry.phase === 'interrupted') entry.watch();
      item.resume();
      return 'resumed';
    } catch {
      if (this.tracked.get(key)?.item === item) this.tracked.delete(key);
      this.syncActivity(hub);
      return 'not_resumable';
    }
  }

  /** The downloads of `ids` recorded for `hub` whose file is still there. */
  saved(hub: string, ids: readonly string[]): { id: string; path: string; open: boolean }[] {
    const want = new Set(ids);
    const out: { id: string; path: string; open: boolean }[] = [];
    for (const r of this.list()) {
      if (r.hub !== hub || !want.has(r.id)) continue;
      const st = this.host.stat(r.path);
      if (!st) continue;
      out.push({ id: r.id, path: r.path, open: this.openable(r.path, st) });
    }
    return out;
  }

  reveal(hub: string, id: string): 'shown' | 'unknown' | 'missing' {
    const r = this.find(hub, id);
    if (!r) return 'unknown';
    if (!this.host.stat(r.path)) return 'missing';
    this.host.showItemInFolder(r.path);
    return 'shown';
  }

  async open(hub: string, id: string): Promise<'opened' | 'unknown' | 'missing' | 'program' | 'failed'> {
    const r = this.find(hub, id);
    if (!r) return 'unknown';
    const st = this.host.stat(r.path);
    if (!st) return 'missing';
    if (!this.openable(r.path, st)) {
      this.host.showItemInFolder(r.path);
      return 'program';
    }
    const error = await this.host.openPath(r.path).catch((e: unknown) => String(e) || 'failed');
    return error ? 'failed' : 'opened';
  }

  /** Forgets a paired hub's downloads (the hub was removed). */
  forgetHub(hub: string): void {
    const prefix = `${hub}\0`;
    for (const key of this.tracked.keys()) {
      if (key.startsWith(prefix)) this.tracked.delete(key);
    }
    this.syncActivity(hub);
    const list = this.list();
    const kept = list.filter((r) => r.hub !== hub);
    if (kept.length === list.length) return;
    this.records = kept;
    this.save();
  }

  private openable(path: string, st: { file: boolean; executable: boolean }): boolean {
    return st.file && !st.executable && !isProgramName(path);
  }

  private find(hub: string, id: string): DownloadRecord | undefined {
    return this.list().find((r) => r.hub === hub && r.id === id);
  }

  private put(r: DownloadRecord): void {
    const list = this.list().filter((x) => !(x.hub === r.hub && x.id === r.id));
    list.push(r);
    this.records = list.slice(-this.max);
    this.save();
  }

  private list(): DownloadRecord[] {
    if (this.records) return this.records;
    this.records = this.host.load(this.max);
    return this.records;
  }

  private save(): void {
    try {
      this.host.save(this.list());
    } catch {
      // Kept in memory for this run; the next save tries again.
    }
  }
}

function downloads(value: unknown, limit = MAX_RECORDS): DownloadRecord[] {
  const doc = value as { v?: unknown; records?: unknown } | null;
  if (doc?.v !== 1 || !Array.isArray(doc.records)) return [];
  const records: DownloadRecord[] = [];
  const seen = new Set<string>();
  for (let i = doc.records.length - 1; i >= 0 && records.length < limit; i--) {
    const row = doc.records[i];
    if (!row || typeof row !== 'object') continue;
    const { hub, id, path, at } = row as Partial<DownloadRecord>;
    if (!isValidHubId(hub) || typeof id !== 'string' || !DOWNLOAD_ID_RE.test(id)) continue;
    if (typeof path !== 'string' || !path || path.includes('\0') || typeof at !== 'number' || !Number.isFinite(at)) continue;
    const key = `${hub}\0${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    records.push({ hub, id, path, at });
  }
  return records.reverse();
}

/** The host of the records on this computer: `file` keeps them (0600, in
 * a 0700 directory, replaced whole), `shell` is Electron's. */
export function fileDownloadsHost(
  file: string,
  shell: { showItemInFolder(path: string): void; openPath(path: string): Promise<string> },
  platform: string = process.platform,
): DownloadsHost {
  return {
    stat(path) {
      try {
        const st = statSync(path);
        // Windows has no mode bits that say a file runs; its programs are
        // told by their type.
        const executable = platform !== 'win32' && st.isFile() && (st.mode & 0o111) !== 0;
        return { file: st.isFile(), executable };
      } catch {
        return undefined;
      }
    },
    showItemInFolder: (path) => shell.showItemInFolder(path),
    openPath: (path) => shell.openPath(path),
    ...privateRecords(file, 8 << 20, downloads, (records) => ({ v: 1, records })),
    now: () => Date.now(),
  };
}
