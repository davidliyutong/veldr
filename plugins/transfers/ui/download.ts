import { commandWindow } from '@workspace/ui/window';
// Downloading files and directories of a machine into the browser
// (docs/features/06-quick-look-and-files.md): from a pane's menu (a path
// under the pointer, or entries chosen in the pane's directory) and from
// VS Code's explorer through the bridge. The hub streams one file as
// itself and anything else as a zip the agent makes on the fly.
//
// The browser saves the response like any download. Each one carries an id
// (?dl=) the page tells the hub it follows ("download.watch", before the
// download and after every reconnect); the hub reports to this page alone
// what it wrote and how it ended ("download" events), so the downloads panel
// (Downloads.tsx) shows progress, speed and the result, and can
// cancel it ("download.cancel"). The history of finished downloads is kept
// per browser (the last HISTORY_MAX, in localStorage; names and paths, no
// contents). In the desktop app the shell also sees where each finished
// download was saved on this computer (host downloads port): the panel then
// shows it in the file manager or opens it, by its id.

import { create } from 'zustand';
import { host, hostCaps, hostMode, type DownloadSaved } from '@host/desktop';
import { downloadUrl } from '@host/files';
import { fileGeneration } from '@host/mediaCache';
import { useStore } from '@host/windowState';
import { conn } from '@host/connection';
import { t } from '@host/i18n';
import { codeText, errorText, plainFailure, request } from '@host/http';
import { Speed, transferList } from './transferList';

/** Whether files of machine m can be downloaded from this page: not the
 * desktop app's own machine (with its built-in hub), whose files are
 * already on this computer. */
export function canDownload(m: string): boolean {
  return !(hostMode() === 'local' && useStore.getState().machines[m]?.kind === 'local');
}

export type DownloadStatus = 'starting' | 'downloading' | 'interrupted' | 'done' | 'failed' | 'cancelled';

export interface Download {
  id: string;
  /** The machine's id, and its name when the download started. */
  m: string;
  machine: string;
  /** The name it is saved under, as the hub names it once it knows. */
  name: string;
  paths: string[];
  status: DownloadStatus;
  sent: number;
  /** Total bytes; undefined for an archive, which is made while it
   * downloads. */
  size?: number;
  /** Bytes per second: over the last seconds while downloading, on
   * average once done. */
  speed: number;
  started: number;
  ended?: number;
  /** A failure's code (downloads.error.*). */
  error?: string;
  /** Not started after NO_RESPONSE_MS: the browser holds it back (behind
   * other downloads to the same host) or blocked it. */
  waiting?: boolean;
}

/** An event of the hub about a download (plugins/files);
 * unknown: the hub has not seen the id yet, or no longer knows it. */
export interface DownloadEvent {
  id: string;
  state: 'running' | 'interrupted' | 'done' | 'failed' | 'cancelled' | 'unknown';
  sent?: number;
  total?: number;
  name?: string;
  error?: string;
}

/** How long a download may go without a word from the hub (which reports
 * it as soon as the request arrives) before it shows as not started yet;
 * the time while the page is not connected does not count. */
export const NO_RESPONSE_MS = 30_000;

const list = transferList<Download>(
  'downloads',
  (x) =>
    Number.isFinite(x.started) &&
    (x.size === undefined || Number.isFinite(x.size)) &&
    Array.isArray(x.paths) &&
    x.paths.every((p) => typeof p === 'string'),
);

/** Starting and downloading downloads, oldest first, and the finished ones. */
export const useDownloads = list.store;

interface Live {
  speed: Speed;
  timer?: ReturnType<typeof setTimeout>;
  /** A resume belongs to one interruption, not the entire download. */
  command: 'idle' | 'cancelling' | symbol;
  /** Target machine generation when started; a replaced machine cannot resume in place. */
  generation: number;
  listed: boolean;
}
const live = new Map<string, Live>();

const find = list.find;

/** The message for a failure's code (downloads.error.<code>, then the
 * common ones). */
export function downloadError(code?: string): string {
  return code ? codeText(code, 'downloads.error') : t('transfers.failed');
}

/** Moves a download to the history. */
function end(id: string, p: Pick<Download, 'status'> & Partial<Download>) {
  const x = find(id);
  const l = live.get(id);
  if (l?.timer) clearTimeout(l.timer);
  live.delete(id);
  if (!x) return;
  const ended = Date.now();
  const entry: Download = { ...x, ...p, ended };
  delete entry.waiting;
  if (entry.status === 'failed') entry.error ||= 'interrupted';
  else delete entry.error;
  entry.speed = entry.status === 'done' && ended > x.started ? (entry.sent * 1000) / (ended - x.started) : 0;
  if (entry.status === 'done') entry.size = entry.sent;
  list.archive(entry);
  // The browser finishes writing the file a moment after the hub has sent it.
  if (entry.status === 'done' && hostCaps().downloads) scheduleSavedRefresh();
  if (entry.status === 'failed')
    useStore
      .getState()
      .toast(
        t('download.failed', { name: entry.name, error: downloadError(entry.error) }),
        { label: t('transfers.show'), run: () => useDownloads.getState().setPanel(true) },
        undefined,
        'error',
      );
}

/** An id the hub accepts (plugins/files), random enough
 * that no other page's download has it. */
function newId(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return btoa(String.fromCharCode(...b))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function waitForStart(id: string, l: Live) {
  if (l.timer !== undefined) return;
  l.timer = setTimeout(() => {
    l.timer = undefined;
    if (conn.connected && live.get(id) === l && find(id)?.status === 'starting') list.patch(id, { waiting: true });
  }, NO_RESPONSE_MS);
}

function pauseStartTimers() {
  for (const l of live.values()) {
    if (l.timer !== undefined) clearTimeout(l.timer);
    l.timer = undefined;
  }
}

/** Starts the browser's download of paths of machine m and follows it in
 * the downloads panel. A same-origin link keeps the transfer in the
 * browser's own downloads (and the desktop app's save dialog), with no copy
 * in memory. Returns the download's id. */
export function startDownload(m: string, paths: string[]): string | undefined {
  if (paths.length === 0) return undefined;
  const id = newId();
  const now = Date.now();
  const x: Download = {
    id,
    m,
    machine: useStore.getState().machines[m]?.label ?? m,
    name: paths.length === 1 ? paths[0].split('/').pop() || paths[0] : t('downloads.items', { n: paths.length }),
    paths,
    status: 'starting',
    sent: 0,
    speed: 0,
    started: now,
  };
  const l: Live = {
    speed: new Speed(),
    command: 'idle',
    generation: fileGeneration(m),
    listed: !!useStore.getState().machines[m],
  };
  if (conn.connected) waitForStart(id, l);
  live.set(id, l);
  list.add([x]);
  // Before the request, so that the hub reports it to this page.
  conn.send({ t: 'download.watch', ids: [id] });
  const a = commandWindow()?.document.createElement('a');
  a.href = `${downloadUrl(m, paths)}&dl=${id}`;
  a.download = '';
  a.style.display = 'none';
  commandWindow()?.document.body.appendChild(a);
  a.click();
  a.remove();
  return id;
}

/** Applies the hub's event about a download this page started; events of
 * other pages' downloads are ignored. */
export function downloadEvent(ev: DownloadEvent | Record<string, unknown>) {
  if (isDownloadEvent(ev)) applyDownloadEvent(ev);
}

function isDownloadEvent(ev: DownloadEvent | Record<string, unknown>): ev is DownloadEvent {
  return (
    !!ev &&
    typeof ev.id === 'string' &&
    typeof ev.state === 'string' &&
    ['running', 'interrupted', 'done', 'failed', 'cancelled', 'unknown'].includes(ev.state) &&
    (ev.error === undefined || typeof ev.error === 'string')
  );
}

function applyDownloadEvent(ev: DownloadEvent) {
  const x = find(ev.id);
  const l = live.get(ev.id);
  if (!x || !l) return;
  const p: Partial<Download> = {};
  if (typeof ev.name === 'string' && ev.name) p.name = ev.name;
  if (typeof ev.total === 'number' && ev.total >= 0) p.size = ev.total;
  const sent = typeof ev.sent === 'number' && ev.sent >= 0 ? ev.sent : x.sent;
  if (ev.state === 'unknown') {
    // A cancelled download the hub does not know is over; one it reported
    // and has forgotten (it restarted, or the page was away long) ended
    // somehow, as the browser's downloads tell. Before its request arrives,
    // a download is not known yet.
    if (l.command === 'cancelling') end(ev.id, { status: 'cancelled' });
    else if (x.status === 'downloading' || x.status === 'interrupted') end(ev.id, { status: 'failed', error: 'lost' });
    return;
  }
  if (l.timer !== undefined) {
    clearTimeout(l.timer);
    l.timer = undefined;
  }
  if (ev.state === 'interrupted') {
    l.speed = new Speed();
    list.patch(ev.id, { ...p, status: 'interrupted', waiting: undefined, sent, speed: 0, error: ev.error || 'interrupted' });
    return;
  }
  if (ev.state !== 'running') {
    end(ev.id, { ...p, status: ev.state, sent, error: ev.error });
    return;
  }
  // Progress retires this resume even if the next segment is interrupted
  // before Electron replies. Cancellation still waits for the hub.
  if (typeof l.command === 'symbol') l.command = 'idle';
  const first = x.status === 'starting' || x.status === 'interrupted' || p.name !== undefined || p.size !== undefined;
  const speed = l.speed.add(sent, first);
  if (speed === undefined) return;
  list.patch(ev.id, { ...p, status: 'downloading', waiting: undefined, error: undefined, sent, speed });
}

/** Cancels a download: the hub breaks off the response, so the browser's
 * download fails too, and reports it as cancelled, or how it ended before.
 * One whose request has not arrived counts as cancelled at once, and the
 * hub refuses that request if it comes. */
export function cancelDownload(id: string) {
  const l = live.get(id);
  if (!find(id) || !l) return;
  l.command = 'cancelling';
  conn.send({ t: 'download.cancel', id });
}

/** Asks the hub again about the downloads in progress, after the page
 * (re)connected: events sent meanwhile were lost. */
export function resyncDownloads() {
  const ids = useDownloads.getState().active.map((x) => {
    const l = live.get(x.id);
    if (l && x.status === 'starting' && !x.waiting) waitForStart(x.id, l);
    return x.id;
  });
  // The hub accepts only the first 256 IDs in each watch message.
  const batch = 256;
  for (let i = 0; i < ids.length; i += batch) conn.sendNow({ t: 'download.watch', ids: ids.slice(i, i + batch) });
}

/** Resumes an interrupted download in place through Electron's DownloadItem
 * when available and resumable; otherwise falls back to starting a fresh
 * download of the same paths. */
export async function resumeDownload(x: Download): Promise<void> {
  const l = live.get(x.id);
  if (!l || l.command !== 'idle' || find(x.id)?.status !== 'interrupted') return;
  if (fileGeneration(x.m) !== l.generation || (l.listed && !useStore.getState().machines[x.m])) {
    end(x.id, { status: 'failed', error: 'unavailable' });
    return;
  }
  const attempt = (l.command = Symbol());
  const current = () =>
    live.get(x.id) === l &&
    l.command === attempt &&
    fileGeneration(x.m) === l.generation &&
    (!l.listed || !!useStore.getState().machines[x.m]);
  try {
    if (hostCaps().downloads) {
      conn.send({ t: 'download.watch', ids: [x.id] });
      const res = await host().downloads.resume(x.id);
      // Progress, completion or cancellation can overtake the shell reply.
      if (!current()) return;
      if (res === 'resumed') {
        list.patch(x.id, { status: 'downloading', waiting: undefined, error: undefined });
        return;
      }
    }
    conn.send({ t: 'download.cancel', id: x.id });
    end(x.id, { status: 'cancelled' });
    startDownload(x.m, x.paths);
  } catch (error) {
    if (current())
      useStore.getState().toast(t('download.failed', { name: x.name, error: errorText(error) }), undefined, undefined, 'error');
  } finally {
    if (l.command === attempt) l.command = 'idle';
  }
}

/** Downloads the same paths again, resuming in place if interrupted. */
export function retryDownload(x: Download) {
  if (x.status === 'interrupted') {
    void resumeDownload(x);
    return;
  }
  startDownload(x.m, x.paths);
}

export const forgetDownload = list.forget;

export const clearDownloadHistory = list.clear;

export const restoreDownloadHistory = list.restore;

/** Received and total bytes of the active downloads; total is undefined
 * while one of them has no size. */
export function downloadsProgress(active: Download[]): { sent: number; size?: number } {
  let sent = 0;
  let size: number | undefined = 0;
  for (const x of active) {
    sent += x.sent;
    size = size === undefined || x.size === undefined ? undefined : size + x.size;
  }
  return { sent, size };
}

/** Downloads a path found in a pane's text, which may name nothing on the
 * machine: it is checked first, so a typo becomes a note instead of a failed
 * download. */
export async function downloadPath(m: string, path: string, signal?: AbortSignal) {
  const name = path.split('/').pop() || path;
  try {
    const r = await request(downloadUrl(m, [path]), { method: 'HEAD', signal });
    if (!r.ok) throw plainFailure(r);
  } catch (e) {
    if (signal?.aborted) return;
    useStore.getState().toast(t('download.failed', { name, error: errorText(e) }), undefined, undefined, 'error');
    return;
  }
  if (!signal?.aborted) startDownload(m, [path]);
}

// ---- where downloads were saved on this computer (desktop app) ----

/** When a finished download is asked about again: the browser may still be
 * moving it into place when the hub reports it sent. */
const SAVED_RETRY_MS = [800, 3000];

/** The finished downloads the desktop shell saw saved and still finds
 * there, by id: their path on this computer and whether they may be opened
 * (a program is only shown). Empty outside the desktop app. */
export const useSavedDownloads = create<Record<string, Omit<DownloadSaved, 'id'>>>(() => ({}));

let savedRead: object | undefined;
const savedTimers = new Map<number, ReturnType<typeof setTimeout>>();

// One pending lookup per delay covers all downloads completed in a burst.
function scheduleSavedRefresh() {
  for (const ms of SAVED_RETRY_MS) {
    const last = savedTimers.get(ms);
    if (last !== undefined) clearTimeout(last);
    savedTimers.set(
      ms,
      setTimeout(() => {
        savedTimers.delete(ms);
        void refreshSaved();
      }, ms),
    );
  }
}

/** A window owns active transfers. Replacing the plugin only detaches
 * observation; the next activation reconciles the same live downloads. */
export function followDownloads(): () => void {
  const off = useStore.subscribe((s, prev) => {
    if (s.connected === prev.connected) return;
    if (s.connected) resyncDownloads();
    else pauseStartTimers();
  });
  if (useStore.getState().connected) resyncDownloads();
  return () => {
    off();
    pauseStartTimers();
    savedRead = undefined;
    for (const timer of savedTimers.values()) clearTimeout(timer);
    savedTimers.clear();
  };
}

/** Asks the shell where the finished downloads are now. */
export async function refreshSaved(): Promise<void> {
  const read = (savedRead = {});
  const ids = useDownloads
    .getState()
    .history.filter((x) => x.status === 'done')
    .map((x) => x.id);
  try {
    const saved = ids.length && hostCaps().downloads ? await host().downloads.saved(ids) : [];
    if (savedRead !== read) return;
    const current = new Set(
      useDownloads
        .getState()
        .history.filter((x) => x.status === 'done')
        .map((x) => x.id),
    );
    useSavedDownloads.setState(
      Object.fromEntries(saved.filter((x) => current.has(x.id)).map((x) => [x.id, { path: x.path, open: x.open }])),
      true,
    );
  } catch {
    // A transient shell failure leaves the last confirmed paths available.
  } finally {
    if (savedRead === read) savedRead = undefined;
  }
}

/** Shows a finished download in the system's file manager. */
export async function revealDownload(id: string): Promise<void> {
  const r = await host().downloads.reveal(id);
  if (r !== 'shown') savedProblem(r);
}

/** Opens a finished download with its default application; a program is
 * shown in the file manager instead. */
export async function openDownload(id: string): Promise<void> {
  const r = await host().downloads.open(id);
  if (r === 'program') useStore.getState().toast(t('downloads.programShown'));
  else if (r !== 'opened') savedProblem(r);
}

function savedProblem(r: 'unknown' | 'missing' | 'failed') {
  useStore.getState().toast(t(`downloads.saved.${r}`), undefined, undefined, 'error');
  void refreshSaved();
}
