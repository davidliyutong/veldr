// Where the app's windows saved what they downloaded from machines
// (web/src/download.ts, docs/features/06-quick-look-and-files.md), so the
// downloads panel can show a file in the system's file manager or open it.
//
// Each `will-download` of an app window's session (the built-in hub's, or a
// paired hub's) whose address is that window's own origin and the hub's
// download route (`/api/m/<machine>/download?...&dl=<id>`) is recorded under
// its download id, with the path the browser saved it at once the download
// completes; a download cancelled or broken off is not kept. The page asks
// by id only, never with a path, and only about downloads of the hub its
// window shows: the shell opens or shows nothing it did not record itself.
// Opening runs no program: a file of a program's type, or one marked
// executable, is shown in the file manager instead.
//
// What is recorded (the hub, the id, the path, when) is kept in a file of
// the app's data (0600), the last MAX_RECORDS; a paired hub's records go
// with the hub.

import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export interface DownloadItemLike {
  getURL(): string;
  getSavePath(): string;
  on?(event: 'updated', listener: (event: unknown, state: 'progressing' | 'interrupted') => void): unknown;
  once(event: 'done', listener: (event: unknown, state: 'completed' | 'cancelled' | 'interrupted') => void): unknown;
  canResume?(): boolean;
  resume?(): void;
  getState?(): 'progressing' | 'completed' | 'cancelled' | 'interrupted';
  isPaused?(): boolean;
}

/** The file system and the system's shell, as the records use them. */
export interface DownloadsHost {
  /** The file's kind, undefined when nothing is there. */
  stat(path: string): { file: boolean; executable: boolean } | undefined;
  showItemInFolder(path: string): void;
  /** Resolves with the system's error, '' when it opened. */
  openPath(path: string): Promise<string>;
  /** The saved records' text, undefined when there are none. */
  read(): string | undefined;
  write(text: string): void;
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

/** A download id as the page makes them (web/src/host/contract/downloads.ts). */
const ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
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
  return id && ID_RE.test(id) ? id : undefined;
}

interface LiveDownload {
  item: DownloadItemLike;
  doneFired: boolean;
  attachDone: () => void;
}

export class DownloadRecords {
  private records: DownloadRecord[] | undefined;
  /** In-progress or interrupted Electron DownloadItems keyed by `${hub}\0${id}`
   * so the page can call downloads.resume(id) without restarting from byte 0. */
  private readonly live = new Map<string, LiveDownload>();

  constructor(
    private readonly host: DownloadsHost,
    private readonly max = MAX_RECORDS,
  ) {}

  /** Follows a download of a window of `hub` served at `origin`; anything
   * but the hub's download route is not the page's and stays unrecorded. */
  track(hub: string, origin: string, item: DownloadItemLike): void {
    const id = downloadIdOf(item.getURL(), origin);
    if (!id) return;
    const key = `${hub}\0${id}`;
    const attachDone = () => {
      item.once('done', (_ev, state) => {
        const entry = this.live.get(key);
        if (entry) entry.doneFired = true;
        if (state === 'completed') {
          this.live.delete(key);
          const path = item.getSavePath();
          if (!path) return;
          this.put({ hub, id, path, at: this.host.now() });
          return;
        }
        if (state === 'interrupted' && item.canResume?.()) {
          return;
        }
        this.live.delete(key);
      });
    };
    this.rememberLive(key, { item, doneFired: false, attachDone });
    attachDone();
    item.on?.('updated', (_ev, state) => {
      if (state === 'interrupted' && item.canResume?.()) {
        const cur = this.live.get(key);
        if (!cur) this.rememberLive(key, { item, doneFired: false, attachDone });
      }
    });
  }

  /** Resumes an interrupted Electron DownloadItem in place on its existing
   * partial file when Chromium reports `canResume()`. */
  resume(hub: string, id: string): 'resumed' | 'not_resumable' | 'unknown' {
    const key = `${hub}\0${id}`;
    const entry = this.live.get(key);
    if (!entry) return 'unknown';
    if (!entry.item.canResume?.() || typeof entry.item.resume !== 'function') {
      if (entry.doneFired) this.live.delete(key);
      return 'not_resumable';
    }
    if (entry.doneFired) {
      entry.doneFired = false;
      entry.attachDone();
    }
    try {
      entry.item.resume();
      return 'resumed';
    } catch {
      this.live.delete(key);
      return 'not_resumable';
    }
  }

  private rememberLive(key: string, entry: LiveDownload): void {
    this.live.delete(key);
    if (this.live.size >= MAX_LIVE) {
      const oldest = this.live.keys().next().value;
      if (oldest !== undefined) this.live.delete(oldest);
    }
    this.live.set(key, entry);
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
    for (const key of this.live.keys()) {
      if (key.startsWith(prefix)) this.live.delete(key);
    }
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
    this.records = parseRecords(this.host.read()).slice(-this.max);
    return this.records;
  }

  private save(): void {
    try {
      this.host.write(JSON.stringify({ v: 1, records: this.records ?? [] }));
    } catch {
      // Kept in memory for this run; the next save tries again.
    }
  }
}

/** The records of the saved file's text; anything malformed is dropped. */
export function parseRecords(text: string | undefined): DownloadRecord[] {
  if (!text) return [];
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return [];
  }
  const list = v && typeof v === 'object' ? (v as { records?: unknown }).records : undefined;
  if (!Array.isArray(list)) return [];
  return list.filter(
    (r): r is DownloadRecord =>
      !!r &&
      typeof r === 'object' &&
      typeof r.hub === 'string' &&
      typeof r.id === 'string' &&
      ID_RE.test(r.id) &&
      typeof r.path === 'string' &&
      r.path !== '' &&
      typeof r.at === 'number',
  );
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
    read() {
      try {
        return readFileSync(file, 'utf8');
      } catch {
        return undefined;
      }
    },
    write(text) {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      const tmp = join(dirname(file), `.downloads.${process.pid}.tmp`);
      writeFileSync(tmp, text, { mode: 0o600 });
      renameSync(tmp, file);
    },
    now: () => Date.now(),
  };
}
