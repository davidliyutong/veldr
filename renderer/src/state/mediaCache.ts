// @state media | Window, session, machine and file path or Git source | reconnect or file change | revalidate against the file service | revoke denied data and evict idle bytes | Machine file version
// @state-input machine-list | A removed or changed machine retires its media generation
// @state-input window-access | A session change evicts cached bytes
// A bounded cache of the images and PDFs previews show (MediaView), by
// machine and path: a pane shown again (a tab or workspace switch remounts
// it, as media panes are not kept mounted hidden, keptPanes.ts) shows the
// copy it had at once instead of reading the whole file from its machine
// again. The desktop app answers its pages' requests itself (desktop
// protocol.ts), outside Chromium's HTTP cache, so without it every mount
// read the file anew.
//
// Each entry holds the file's bytes as a Blob typed by its extension
// (MEDIA_TYPES, never the answer's type: a file can never become an HTML
// document of the UI's origin), the object URL an <img> shows (PDFs are
// handed to pdf.js as bytes), the ETag it was read with and when it was
// last verified. As VS Code's file service reads with an etag, a cached
// entry is verified with a conditional GET (If-None-Match): 304 keeps it,
// 200 replaces it. That happens whenever a pane shows it (not within
// REVALIDATE_MS of the last check, lib/files.ts, so that panes mounting
// together ask once), when its machine connects again, and
// when the pane's watch (followFile, plugins/files/gone.ts) says the file
// changed and settled. A body that does not look complete (a PDF without
// its %%EOF, a PNG without IEND: a build still writing it) does not
// replace a copy shown; it is read again after INCOMPLETE_RETRY_MS, at most
// MAX_INCOMPLETE times for one version. A failed check (offline, a file
// removed while a build writes it again) keeps the copy shown.
//
// Files over MAX_MEDIA_FILE_BYTES are not kept (the hub refuses them with
// 413 for max_size): they are shown from the file's URL, a PDF through
// pdf.js's range requests, as before. The entries hold at most
// MAX_MEDIA_BYTES; the least recently shown go first, but never one a
// mounted pane shows (pinned by its count of users): the cache may exceed
// its budget by what is on screen. An entry's object URL is revoked when it
// is evicted, and REVOKE_DELAY_MS after a new copy replaced it (the panes
// that show it have moved on by then). Video and audio are not cached:
// they stream with range requests.
//
// An entry may also read its bytes from a URL of its own (src): a version
// of a file in a repository (the Git plugin's raw route, whose ETag names
// the blob), which the diff pane shows beside the working tree's. It is
// kept by that URL, never followed, verified as any other (304 keeps it)
// and taken whole as it comes (a blob is never half written); one the hub
// refuses as too large is not read from its URL: it fails.

import { useEffect, useRef, useState } from 'react';
import { create } from 'zustand';
import { useAccess } from '../platform/access';
import { onReconnect } from '../lib/reconnect';
import { boundedBytes } from '../lib/responseBody';
import { useStore } from './store';
import { t } from '../i18n';
import { errorText, plainFailure, request } from '../lib/api';
import { fileUrl, REVALIDATE_MS, versionOf, type FileVersion } from '../lib/files';

/** The bytes the cache holds at most (not counting what panes show): a
 * few dozen papers, figures and screenshots, a small part of a desktop's
 * memory (Chromium keeps large blobs on disk past its own limits). */
export const MAX_MEDIA_BYTES = 256 << 20;
/** The largest file kept; larger ones are shown from their URL. A thesis
 * full of figures fits; above it a PDF is better read by pdf.js's range
 * requests than at once, and the budget keeps at least four such files. */
export const MAX_MEDIA_FILE_BYTES = 64 << 20;
/** The limits in use (MAX_MEDIA_BYTES, MAX_MEDIA_FILE_BYTES; tests lower
 * them). */
export const mediaLimits = { total: MAX_MEDIA_BYTES, file: MAX_MEDIA_FILE_BYTES };
/** How long a replaced copy's URL stays valid. */
export const REVOKE_DELAY_MS = 2000;
/** When a body that looked incomplete is read again. */
export const INCOMPLETE_RETRY_MS = 5000;
/** How many times one version is read while it looks incomplete. */
export const MAX_INCOMPLETE = 3;

/** The types of the files the cache keeps, by extension: ours, never the
 * answer's. SVG stays an image (an <img> runs no script). */
export const MEDIA_TYPES: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  pdf: 'application/pdf',
};

/** The type the cache keeps path as, or undefined for files it does not
 * keep (video, audio, anything else). */
export function mediaType(path: string): string | undefined {
  const dot = path.lastIndexOf('.');
  if (dot < 0 || dot < path.lastIndexOf('/')) return undefined;
  const ext = path.slice(dot + 1).toLowerCase();
  return Object.hasOwn(MEDIA_TYPES, ext) ? MEDIA_TYPES[ext] : undefined;
}

const has = (b: Uint8Array, at: number, s: string) => {
  if (at < 0 || at + s.length > b.length) return false;
  for (let i = 0; i < s.length; i++) if (b[at + i] !== s.charCodeAt(i)) return false;
  return true;
};
const find = (b: Uint8Array, s: string, from: number, to: number) => {
  for (let i = Math.max(0, from); i <= Math.min(to, b.length - s.length); i++) if (has(b, i, s)) return true;
  return false;
};

/** Whether b looks like a whole file of type: a PDF has its header and
 * its %%EOF within the last KiB, a PNG ends with IEND, a GIF with its
 * trailer, a JPEG with its end marker (within the last KiB); other types
 * are taken as they are. */
export function looksComplete(type: string, b: Uint8Array): boolean {
  if (b.length === 0) return false;
  switch (type) {
    case 'application/pdf':
      return find(b, '%PDF-', 0, 1024) && find(b, '%%EOF', b.length - 1024, b.length);
    case 'image/png':
      return has(b, b.length - 8, 'IEND');
    case 'image/gif':
      return b[b.length - 1] === 0x3b;
    case 'image/jpeg':
      for (let i = b.length - 2; i >= Math.max(0, b.length - 1024); i--) if (b[i] === 0xff && b[i + 1] === 0xd9) return true;
      return false;
  }
  return true;
}

/** What a pane shows of an entry. */
export interface MediaSnapshot {
  /** loading: read the first time; ready: blob (and url for images);
   * direct: too large to keep, shown from the file's URL; error: never
   * read (error says why). */
  status: 'loading' | 'ready' | 'direct' | 'error';
  blob?: Blob;
  url?: string;
  /** The version shown (size, time and optional stamp), which changes with the file. */
  version?: string;
  error?: string;
}

export interface MediaEntry {
  key: string;
  m: string;
  path: string;
  /** The URL its bytes come from instead of the file's. */
  src?: string;
  type: string;
  snap: MediaSnapshot;
  etag?: string;
  bytes: number;
  verifiedAt: number;
  /** Panes that show it. */
  users: number;
  listeners: Set<() => void>;
  loading?: Promise<void>;
  controller?: AbortController;
  /** The version its watch said last, and how many times it said one. */
  want?: string;
  asked: number;
  incomplete?: { version: string; count: number; timer?: ReturnType<typeof setTimeout> };
  /** Dropped from the cache: its loads change nothing. */
  dead?: boolean;
}

let sequence = 0;
const generations = () => new Map(Object.keys(useStore.getState().machines).map((id) => [id, ++sequence]));
// Embedded previews may start before the machine list arrives. They
// have a separate generation and still go through the authorized hub route.
const generationsForScope = () => ({ unlisted: ++sequence, machines: generations() });
const useGeneration = create(generationsForScope);
function generationOf(state: ReturnType<typeof generationsForScope>, m: string) {
  return state.machines.get(m) ?? state.unlisted;
}
// Text, folder and media previews share the same session and machine
// identity. The key changes even for a remove/re-add within one render.
export const fileGeneration = (m: string) => generationOf(useGeneration.getState(), m);
export const useFileGeneration = (m: string) => useGeneration((current) => generationOf(current, m));
export function onFileScopeChange(refresh: () => void) {
  return useGeneration.subscribe(refresh);
}
const entries = new Map<string, MediaEntry>();
let total = 0;

const keyOf = (m: string, path: string, src?: string, generation = fileGeneration(m)) =>
  generation + '\0' + (src ? `${m}\n\0${src}` : `${m}\n${path}`);
const versionKey = (v: FileVersion) => `${v.size}-${v.mtime}` + (v.stamp ? '-' + v.stamp : '');

function set(e: MediaEntry, snap: MediaSnapshot) {
  e.snap = snap;
  for (const l of [...e.listeners]) if (e.listeners.has(l)) l();
}

// Retire replaced images after browser paint. A scope change cancels
// the grace period, including URLs already replaced in a mounted pane.
const retired = new Map<string, { machine: string; timer: ReturnType<typeof setTimeout> }>();
function revoke(url: string | undefined, laterFor?: string) {
  if (!url) return;
  if (laterFor) {
    const timer = setTimeout(() => revoke(url), REVOKE_DELAY_MS);
    retired.set(url, { machine: laterFor, timer });
    return;
  }
  clearTimeout(retired.get(url)?.timer);
  retired.delete(url);
  URL.revokeObjectURL(url);
}

function cancel(e: MediaEntry) {
  const controller = e.controller;
  e.controller = undefined;
  e.loading = undefined;
  controller?.abort();
}

function dropCopy(e: MediaEntry) {
  total -= e.bytes;
  e.bytes = 0;
  e.etag = undefined;
  e.verifiedAt = 0;
  clearTimeout(e.incomplete?.timer);
  e.incomplete = undefined;
  revoke(e.snap.url);
  e.snap = { status: 'loading' };
}

function evict(e: MediaEntry) {
  e.dead = true;
  entries.delete(e.key);
  cancel(e);
  dropCopy(e);
}

function trim() {
  for (const e of [...entries.values()]) {
    if (total <= mediaLimits.total) return;
    if (e.users === 0 && e.bytes > 0) evict(e);
  }
}

/** The entry of path of machine m (read from src when given), taken by a
 * pane until release. */
export function acquire(m: string, path: string, type: string, src?: string): MediaEntry {
  const k = keyOf(m, path, src);
  let e = entries.get(k);
  if (e) entries.delete(k);
  else
    e = {
      key: k,
      m,
      path,
      ...(src ? { src } : {}),
      type,
      snap: { status: 'loading' },
      bytes: 0,
      verifiedAt: 0,
      users: 0,
      asked: 0,
      listeners: new Set(),
    };
  // Most recently shown last.
  entries.set(k, e);
  e.users++;
  return e;
}

/** A pane no longer shows e. */
export function release(e: MediaEntry) {
  e.users = Math.max(0, e.users - 1);
  // An entry without a copy (still loading, failed, too large) is not kept.
  if (e.users === 0) {
    if (!e.bytes && entries.get(e.key) === e) evict(e);
    else if (e.controller) {
      e.verifiedAt = 0;
      cancel(e);
    }
  }
  trim();
}

export function subscribe(e: MediaEntry, fn: () => void): () => void {
  e.listeners.add(fn);
  return () => e.listeners.delete(fn);
}

/** Reads e, or verifies the copy it holds: at once with force, else unless
 * it was verified within REVALIDATE_MS. Concurrent reads of one entry are
 * one. */
export function refresh(e: MediaEntry, force = false): Promise<void> {
  if (e.dead || !e.users) return Promise.resolve();
  if (e.loading) return e.loading;
  if (!force && e.snap.status === 'ready' && Date.now() - e.verifiedAt < REVALIDATE_MS) return Promise.resolve();
  const asked = e.asked;
  const controller = new AbortController();
  e.controller = controller;
  const p = read(e, controller.signal).finally(() => {
    if (e.controller !== controller) return;
    e.loading = undefined;
    e.controller = undefined;
    // The watch told of another version while it was read: read again
    // (what the hub answered answers anything told before).
    if (!e.dead && e.asked !== asked && e.want !== e.snap.version && e.want !== e.incomplete?.version && e.users > 0) void refresh(e, true);
  });
  e.loading = p;
  return p;
}

async function read(e: MediaEntry, signal: AbortSignal): Promise<void> {
  const held = e.snap.status === 'ready' && !!e.snap.blob;
  const headers: Record<string, string> = {};
  if (held && e.etag) headers['If-None-Match'] = e.etag;
  let r: Response;
  try {
    r = await request(e.src ?? `${fileUrl(e.m, e.path)}&max_size=${mediaLimits.file}`, { cache: 'no-store', headers, signal });
  } catch (err) {
    if (!held && !signal.aborted) set(e, { status: 'error', error: t('preview.readFailed', { error: errorText(err) }) });
    return;
  }
  if (signal.aborted) {
    void r.body?.cancel().catch(() => {});
    return;
  }
  if (r.status === 304) {
    e.verifiedAt = Date.now();
    return;
  }
  const direct = () => {
    void r.body?.cancel().catch(() => {});
    clearTimeout(e.incomplete?.timer);
    e.incomplete = undefined;
    e.etag = undefined;
    total -= e.bytes;
    e.bytes = 0;
    revoke(e.snap.url, e.m);
    const v = versionOf(r.headers.get('ETag'));
    set(e, { status: 'direct', version: v ? versionKey(v) : (e.want ?? e.snap.version) });
  };
  if (r.status === 413 && !e.src) return direct();
  if (!r.ok) {
    void r.body?.cancel().catch(() => {});
    // A copy shown stays (a file a build removes and writes again, a
    // machine not connected): the pane's title tells a file gone.
    const discard = r.status === 401 || r.status === 403 || r.status === 413;
    if (discard) dropCopy(e);
    if (!held || discard) set(e, { status: 'error', error: t('preview.readFailed', { error: errorText(plainFailure(r)) }) });
    return;
  }
  const etag = r.headers.get('ETag') ?? undefined;
  const v = versionOf(etag ?? null);
  let body: Uint8Array | undefined;
  try {
    body = await boundedBytes(r, mediaLimits.file, signal);
  } catch (err) {
    if (!held && !signal.aborted) set(e, { status: 'error', error: t('preview.readFailed', { error: errorText(err) }) });
    return;
  }
  if (signal.aborted) return;
  if (!body) {
    if (!e.src) return direct();
    dropCopy(e);
    set(e, { status: 'error', error: t('preview.readFailed', { error: t('error.too_large') }) });
    return;
  }
  // A blob's ETag names its version.
  const version = v ? versionKey(v) : (etag ?? `0-${Date.now()}`);
  if (held && !e.src && !looksComplete(e.type, body)) {
    // A build still writing it: the copy shown stays, and this version is
    // read again a few times.
    const inc = e.incomplete?.version === version ? e.incomplete : { version, count: 0 };
    clearTimeout(e.incomplete?.timer);
    inc.count++;
    e.incomplete = inc;
    if (inc.count < MAX_INCOMPLETE)
      inc.timer = setTimeout(() => {
        inc.timer = undefined;
        if (!e.dead && e.users > 0) void refresh(e, true);
      }, INCOMPLETE_RETRY_MS);
    return;
  }
  clearTimeout(e.incomplete?.timer);
  e.incomplete = undefined;
  const blob = new Blob([body as BlobPart], { type: e.type });
  total += blob.size - e.bytes;
  e.bytes = blob.size;
  e.etag = etag;
  e.verifiedAt = Date.now();
  const old = e.snap.url;
  set(e, { status: 'ready', blob, url: e.type.startsWith('image/') ? URL.createObjectURL(blob) : undefined, version });
  revoke(old, e.m);
  trim();
}

/** What a pane's watch says of e's file (a settled state): read again when
 * it is another version than the one shown. */
export function noteState(e: MediaEntry, s: FileVersion & { exists: boolean }) {
  if (e.dead || !s.exists) return;
  const version = versionKey(s);
  e.want = version;
  e.asked++;
  if (version === e.snap.version) {
    e.verifiedAt = Date.now();
    return;
  }
  if (e.snap.status === 'direct') return set(e, { status: 'direct', version });
  if (version === e.incomplete?.version && e.incomplete.count >= MAX_INCOMPLETE) return;
  void refresh(e, true);
}

/** Marks the entries of machine m to be verified when next shown. */
function stale(m: string) {
  for (const e of entries.values())
    if (e.m === m) {
      cancel(e);
      e.verifiedAt = 0;
    }
}

// Assign a new generation when a machine appears or changes target.
// Removal and re-addition can happen within a single React render.
useStore.subscribe((s, previous) => {
  if (s.machines === previous.machines) return;
  const current = useGeneration.getState().machines;
  let next: Map<string, number> | undefined;
  const changed = new Set<string>();
  for (const [id, before] of Object.entries(previous.machines)) {
    const after = s.machines[id];
    if (after && before.kind === after.kind && before.target === after.target) {
      if (before.status === 'ready' && after.status !== 'ready') stale(id);
      continue;
    }
    changed.add(id);
    (next ??= new Map(current)).delete(id);
  }
  for (const id of Object.keys(s.machines)) {
    if (!(next ?? current).has(id)) {
      changed.add(id);
      (next ??= new Map(current)).set(id, ++sequence);
    }
  }
  if (!next) return;
  for (const e of [...entries.values()]) if (changed.has(e.m)) evict(e);
  for (const [url, entry] of retired) if (changed.has(entry.machine)) revoke(url);
  useGeneration.setState({ machines: next });
});

/** The cache's size (tests, diagnostics). */
export function mediaCacheStats(): { entries: number; bytes: number } {
  return { entries: entries.size, bytes: total };
}

/** Empties the cache (tests). */
export function resetMediaCache() {
  for (const e of [...entries.values()]) evict(e);
  entries.clear();
  for (const url of retired.keys()) revoke(url);
  total = 0;
}

// Invalidate mounted snapshots synchronously as well as unpinned
// entries. A replacement reader cannot join an earlier scope's request.
function invalidateScope() {
  resetMediaCache();
  useGeneration.setState(generationsForScope(), true);
}
useAccess.subscribe(invalidateScope);
onReconnect(invalidateScope);

type Follow = (m: string, path: string, listener: (s: FileVersion & { exists: boolean }) => void) => () => void;

/** What a pane shows of image or PDF path of machine m (read from src
 * when given): read once, then from the cache, verified when shown (and
 * when reload changes), and read again when follow says it changed.
 * undefined for a type the cache does not keep. A React hook. */
export function useMedia(
  m: string,
  path: string,
  o: { shown: boolean; reload: number; follow?: Follow; src?: string },
): MediaSnapshot | undefined {
  const type = mediaType(path);
  const { src } = o;
  const generation = useFileGeneration(m);
  const key = type ? keyOf(m, path, src, generation) : undefined;
  const [state, setState] = useState<{ key: string | undefined; snap: MediaSnapshot | undefined }>(() => ({
    key,
    snap: key ? (entries.get(key)?.snap ?? { status: 'loading' }) : undefined,
  }));
  const entry = useRef<MediaEntry | undefined>(undefined);
  useEffect(() => {
    if (!type || !key || generation !== fileGeneration(m)) {
      setState({ key: undefined, snap: undefined });
      return;
    }
    const e = acquire(m, path, type, src);
    entry.current = e;
    setState({ key, snap: e.snap });
    const off = subscribe(e, () => setState({ key, snap: e.snap }));
    return () => {
      off();
      if (entry.current === e) entry.current = undefined;
      release(e);
    };
  }, [m, path, type, src, key, generation]);
  // Shown (again), or asked to load again: verified.
  useEffect(() => {
    const e = entry.current;
    if (e && o.shown) void refresh(e, o.reload > 0);
  }, [m, path, type, src, key, o.shown, o.reload]);
  const { follow, shown } = o;
  useEffect(() => {
    const e = entry.current;
    if (!e || !shown || !follow || src) return;
    return follow(m, path, (s) => noteState(e, s));
  }, [m, path, type, src, key, shown, follow]);
  // Synchronously derive the snapshot for the current key when (m, path, src)
  // changed before the effect ran so consumers never pair a previous file's
  // Blob with the new path's storageKey.
  if (state.key !== key) {
    return key ? (entries.get(key)?.snap ?? { status: 'loading' }) : undefined;
  }
  return state.snap;
}

if (import.meta.env.MODE === 'test') globalThis.registerRendererReset('state', resetMediaCache);
