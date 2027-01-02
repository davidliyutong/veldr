// Machine-side transcript tailing for all supported coding agents:
// Claude Code, Codex, Antigravity (agy), Kimi Code, Grok (JSONL files),
// and OpenCode (read-only SQLite via ReadOnlySQLiteWorker).
//
// Reads are strictly read-only, bounded in bytes and time, and never expose
// host filesystem paths or prose errors (error codes only).
import { createHash } from 'node:crypto';
import { watch as fsWatch, type FSWatcher } from 'node:fs';
import { type FileHandle } from 'node:fs/promises';
import { posix } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { byId, validSessionIdFor } from '../../../backend/shared/agents/kinds.ts';
import { waitForResult } from '../../../backend/shared/lib/wait.ts';
import {
  parseOpenCodeSession,
  tailJsonlTranscript,
  type JsonlTranscriptFormat,
  type Limits,
  type OpenCodeMessageInput,
} from '../../../backend/shared/agents/transcript/index.ts';
import {
  TranscriptCode,
  TranscriptLimits,
  type TranscriptRef,
  type TranscriptTail,
} from '../../../backend/shared/proto/agentproto/index.ts';
import { readOpenCodeSessionRows } from '../../../backend/machine/agents/opencode.ts';
import { Format, SessionError, formatOf, type Resolver } from '../../../backend/machine/agents/sessions.ts';
import {
  advancePrefix,
  fileStatProof,
  hashRowSnapshot,
  isNewlineBoundary,
  sqliteStamp,
  verifyPrefix,
  type PrefixHash,
  type PrefixProof,
  type PrefixVerification,
  type SQLiteStamp,
} from '../../../backend/machine/agents/version.ts';

/** Safety timeout cap while watching parent directories for transcript growth. */
const WATCH_TIMEOUT_CAP_MS = 2000;
/** Fallback poll interval when `fs.watch` cannot be established. */
const WATCH_FALLBACK_MS = 1000;
/** Minimum floor between consecutive no-op rechecks after a wakeup burst. */
const MIN_RECHECK_GAP_MS = 25;

function opaqueFileId(dev: number | bigint, ino: number | bigint, extra = ''): string {
  return createHash('sha256').update(`${dev}:${ino}:${extra}`).digest('hex').slice(0, 16);
}

function errorCode(e: unknown): string {
  if (e instanceof SessionError) {
    if (e.code === 'compressed') return TranscriptCode.Compressed;
    if (e.code === 'bad_id' || e.code === 'unknown_kind') return TranscriptCode.BadRequest;
  }
  return TranscriptCode.NotFound;
}

function toJsonlFormat(f: Format | null): JsonlTranscriptFormat | null {
  switch (f) {
    case Format.Claude:
      return 'claude';
    case Format.Codex:
      return 'codex';
    case Format.Agy:
      return 'agy';
    case Format.Kimi:
      return 'kimi';
    case Format.Pi:
      return 'pi';
    case Format.Grok:
      return 'grok';
    default:
      return null;
  }
}

export interface TailOptions {
  maxBytes?: number;
  lim?: Limits;
  signal?: AbortSignal;
  /** Optional `fs.watch` override for deterministic unit tests. */
  watchDir?: typeof fsWatch;
  /** Optional threshold override for full vs sampled prefix verification (tests). */
  maxFullPrefixBytes?: number;
}

const MAX_TAIL_CURSORS = 128;

/** Per-session verification state kept on a Resolver so forward tails detect
 * in-place rewrites before the client's cursor without breaking pure appends. */
type TailCursorState =
  | {
      readonly kind: 'jsonl';
      readonly identity: string;
      readonly stamp: string;
      readonly epoch: number;
      readonly proof: PrefixProof;
    }
  | {
      readonly kind: 'opencode';
      readonly identity: string;
      readonly dbStamp: string;
      readonly msgCount: number;
      readonly title?: string;
      readonly epoch: number;
      readonly msgDigests: readonly string[];
    };

const tailCursors = new WeakMap<Resolver, Map<string, TailCursorState>>();

interface FhHold {
  readonly settled: boolean;
  readonly promise: Promise<unknown>;
}

interface InFlightVerify {
  readonly ac: AbortController;
  promise: Promise<PrefixVerification>;
  settled: boolean;
  waiters: number;
  hashTaken: boolean;
}

interface InFlightAdvance {
  readonly ac: AbortController;
  promise: Promise<PrefixProof | undefined>;
  settled: boolean;
  waiters: number;
}

const inFlightVerifies = new WeakMap<Resolver, Map<string, InFlightVerify>>();
const inFlightAdvances = new WeakMap<Resolver, Map<string, InFlightAdvance>>();

function resolverMap<V>(wm: WeakMap<Resolver, Map<string, V>>, r: Resolver): Map<string, V> {
  let m = wm.get(r);
  if (!m) {
    m = new Map();
    wm.set(r, m);
  }
  return m;
}

function getCursor(r: Resolver, key: string): TailCursorState | undefined {
  const m = resolverMap(tailCursors, r);
  const hit = m.get(key);
  if (!hit) return undefined;
  m.delete(key);
  m.set(key, hit);
  return hit;
}

function setCursor(r: Resolver, key: string, state: TailCursorState): void {
  const m = resolverMap(tailCursors, r);
  const cur = m.get(key);
  if (cur && cur.kind === state.kind && cur.identity === state.identity && cur.epoch > state.epoch) return;
  m.delete(key);
  if (m.size >= MAX_TAIL_CURSORS) m.delete(m.keys().next().value!);
  m.set(key, state);
}

/** Coalesces concurrent `verifyPrefix` calls for the same `(cursor, stamp, proof)`
 * per Resolver with ref-counted cancellation (only aborts the underlying verify
 * when every waiter aborts) and hands the mutable `NativePrefixHasher` at most once. */
async function verifyPrefixCoalesced(
  r: Resolver,
  key: string,
  fh: FileHandle,
  off: number,
  proof: PrefixProof,
  signal: AbortSignal | undefined,
  holdFh: (hold: FhHold) => void,
): Promise<PrefixVerification> {
  signal?.throwIfAborted();
  const map = resolverMap(inFlightVerifies, r);
  let entry = map.get(key);
  if (!entry) {
    const ac = new AbortController();
    const created: InFlightVerify = {
      ac,
      promise: null!,
      settled: false,
      waiters: 0,
      hashTaken: false,
    };
    const p = verifyPrefix(fh, off, proof, { requireNewline: false, signal: ac.signal }).finally(() => {
      created.settled = true;
      if (map.get(key) === created) map.delete(key);
    });
    // Suppress unhandled rejection if all waiters abort before settlement.
    p.catch(() => {});
    created.promise = p;
    entry = created;
    map.set(key, entry);
    holdFh(created);
  }
  entry.waiters++;
  try {
    const res = await waitForResult(entry.promise, signal);
    if (!res.ok) return { ok: false };
    if (res.hash && !entry.hashTaken) {
      entry.hashTaken = true;
      return { ok: true, hash: res.hash };
    }
    return { ok: true };
  } finally {
    entry.waiters--;
    if (entry.waiters === 0 && !entry.settled) {
      if (map.get(key) === entry) map.delete(key);
      entry.ac.abort();
    }
  }
}

/** Coalesces concurrent `advancePrefix` calls for the same immutable target proof
 * per Resolver so followers reuse the leader's incremental proof computation
 * without sharing any mutable `NativePrefixHasher`. */
async function advancePrefixCoalesced(
  r: Resolver,
  key: string,
  fh: FileHandle,
  fromOff: number,
  toOff: number,
  priorHash: PrefixHash | undefined,
  maxFullPrefixBytes: number | undefined,
  signal: AbortSignal | undefined,
  holdFh: (hold: FhHold) => void,
): Promise<PrefixProof | undefined> {
  signal?.throwIfAborted();
  const map = resolverMap(inFlightAdvances, r);
  let entry = map.get(key);
  if (!entry) {
    const ac = new AbortController();
    const created: InFlightAdvance = {
      ac,
      promise: null!,
      settled: false,
      waiters: 0,
    };
    const p = advancePrefix(fh, fromOff, toOff, priorHash, {
      maxFullPrefixBytes,
      requireNewline: false,
      signal: ac.signal,
    }).finally(() => {
      created.settled = true;
      if (map.get(key) === created) map.delete(key);
    });
    p.catch(() => {});
    created.promise = p;
    entry = created;
    map.set(key, entry);
    holdFh(created);
  }
  entry.waiters++;
  try {
    return await waitForResult(entry.promise, signal);
  } finally {
    entry.waiters--;
    if (entry.waiters === 0 && !entry.settled) {
      if (map.get(key) === entry) map.delete(key);
      entry.ac.abort();
    }
  }
}

interface WatchTarget {
  dir: string;
  base?: string;
  session: string;
}

interface InternalTailResult {
  tail: TranscriptTail;
  targetPath?: string;
}

/** Reads one page (forward or backward) of a single agent session transcript. */
export async function tailOneTranscript(r: Resolver, ref: TranscriptRef, opts: TailOptions = {}): Promise<TranscriptTail> {
  return (await tailOneInternal(r, ref, opts)).tail;
}

async function tailOneInternal(r: Resolver, ref: TranscriptRef, opts: TailOptions = {}): Promise<InternalTailResult> {
  const base = { kind: ref.kind, session: ref.session };
  if (!byId(ref.kind)?.transcript || !validSessionIdFor(ref.kind, ref.session)) {
    return { tail: { ...base, first: 0, next: 0, code: TranscriptCode.BadRequest, events: [] } };
  }
  const from = Number.isSafeInteger(ref.from) && ref.from >= 0 ? ref.from : 0;
  const back = ref.back === true;
  const maxBytes = Math.min(Math.max(opts.maxBytes ?? TranscriptLimits.maxTailBytes, 4096), TranscriptLimits.maxTailBytes);
  const fmt = formatOf(ref.kind);

  if (fmt === Format.OpenCode) {
    let loc;
    try {
      loc = await r.locate(ref.kind, ref.session);
    } catch (e) {
      return { tail: { ...base, first: from, next: from, code: errorCode(e), events: [] } };
    }
    const st = await r.files.lstat(loc.path);
    const identity = st?.isFile() ? fileStatProof(st).identity : '';
    const cursorKey = `${ref.kind}\0${ref.session}`;
    const prevRaw = getCursor(r, cursorKey);
    const prev = prevRaw?.kind === 'opencode' && prevRaw.identity === identity ? prevRaw : undefined;
    let dbSt: SQLiteStamp | undefined;
    if (identity) {
      try {
        dbSt = await sqliteStamp(loc.path, r.files.uid);
      } catch {
        dbSt = undefined;
      }
    }
    if (!back && from > 0 && prev && dbSt && prev.dbStamp !== '' && prev.dbStamp === dbSt.stamp && from === prev.msgCount) {
      const fileId = st ? opaqueFileId(st.dev, st.ino, `${st.birthtimeNs}:${ref.session}:${prev.epoch}`) : '';
      return {
        tail: {
          ...base,
          ...(fileId ? { file: fileId } : {}),
          first: from,
          next: from,
          ...(prev.title ? { title: prev.title } : {}),
          events: [],
        },
        targetPath: loc.path,
      };
    }
    const rows = await readOpenCodeSessionRows(r, loc.path, ref.session, opts.signal);
    if (!rows) {
      const fileId = st ? opaqueFileId(st.dev, st.ino, `${st.birthtimeNs}:${ref.session}:${prev?.epoch ?? 0}`) : '';
      return {
        tail: { ...base, file: fileId || undefined, first: from, next: from, code: TranscriptCode.NotFound, events: [] },
        targetPath: loc.path,
      };
    }
    const safeObj = (raw: string): Record<string, unknown> => {
      if (!raw) return {};
      try {
        const v: unknown = JSON.parse(raw);
        return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
      } catch {
        return {};
      }
    };
    const msgDigests = rows.messages.map((m) =>
      hashRowSnapshot([m.id, String(m.timeCreated), m.data, ...m.parts.flatMap((pt) => [pt.id, String(pt.timeCreated), pt.data])]),
    );
    const decodedMessages: OpenCodeMessageInput[] = rows.messages.map((m) => ({
      id: m.id,
      timeCreated: m.timeCreated,
      timeUpdated: m.timeCreated,
      data: safeObj(m.data),
      parts: m.parts.map((pt) => ({
        id: pt.id,
        timeCreated: pt.timeCreated,
        timeUpdated: pt.timeCreated,
        data: safeObj(pt.data),
      })),
    }));
    let epoch = prev?.epoch ?? 0;
    let effectiveFrom = from;
    if (!back && from > 0) {
      if (from > decodedMessages.length) {
        effectiveFrom = 0;
        epoch++;
      } else if (prev) {
        const checkLen = Math.min(from, prev.msgDigests.length);
        let mutated = false;
        for (let i = 0; i < checkLen; i++) {
          if (msgDigests[i] !== prev.msgDigests[i]) {
            mutated = true;
            break;
          }
        }
        if (mutated) {
          effectiveFrom = 0;
          epoch++;
        }
      }
    }
    if (identity) {
      setCursor(r, cursorKey, {
        kind: 'opencode',
        identity,
        dbStamp: dbSt?.stamp ?? '',
        msgCount: decodedMessages.length,
        ...(rows.title ? { title: rows.title } : {}),
        epoch,
        msgDigests,
      });
    }
    const fileId = st ? opaqueFileId(st.dev, st.ino, `${st.birthtimeNs}:${ref.session}:${epoch}`) : '';
    const page = parseOpenCodeSession(decodedMessages, effectiveFrom, back, maxBytes, opts.lim);
    const backEnd = from > 0 && from <= decodedMessages.length ? from : decodedMessages.length;
    return {
      tail: {
        ...base,
        ...(fileId ? { file: fileId } : {}),
        first: back ? page.next : effectiveFrom,
        next: back ? backEnd : page.next,
        ...(page.more ? { more: true } : {}),
        ...(rows.title ? { title: rows.title } : {}),
        events: page.events,
      },
      targetPath: loc.path,
    };
  }

  const jsonlFmt = toJsonlFormat(fmt);
  if (!jsonlFmt) {
    return { tail: { ...base, first: 0, next: 0, code: TranscriptCode.BadRequest, events: [] } };
  }

  let opened;
  try {
    opened = await r.openTranscript(ref.kind, ref.session);
  } catch (e) {
    return { tail: { ...base, first: from, next: from, code: errorCode(e), events: [] } };
  }
  const rawPath = (opened as { path?: unknown; file?: { path?: unknown } }).path ?? (opened as { file?: { path?: unknown } }).file?.path;
  const targetPath = typeof rawPath === 'string' && rawPath.startsWith('/') ? rawPath : undefined;
  const fhHolds: FhHold[] = [];
  const holdFh = (hold: FhHold) => {
    fhHolds.push(hold);
  };
  try {
    const st = await opened.fh.stat({ bigint: true });
    const statProof = fileStatProof(st);
    const size = statProof.size;
    const identity = statProof.identity;
    const stamp = statProof.stamp;
    const cursorKey = `${ref.kind}\0${ref.session}`;
    const prevRaw = getCursor(r, cursorKey);
    const prev = prevRaw?.kind === 'jsonl' && prevRaw.identity === identity ? prevRaw : undefined;
    let epoch = prev?.epoch ?? 0;
    let effectiveFrom = from;
    let verifiedHash: PrefixHash | undefined;
    let reusedProof = false;

    if (!back && from > 0) {
      if (from > size) {
        effectiveFrom = 0;
        epoch++;
      } else if (prev && prev.proof.off === from) {
        if (size === from && prev.stamp === stamp) {
          return {
            tail: {
              ...base,
              file: opaqueFileId(st.dev, st.ino, `${st.birthtimeNs}:${epoch}`),
              first: from,
              next: from,
              events: [],
            },
            targetPath,
          };
        }
        const verifyKey = `${cursorKey}\0${stamp}\0${prev.proof.off}\0${prev.proof.sha256}`;
        const check = await verifyPrefixCoalesced(r, verifyKey, opened.fh, from, prev.proof, opts.signal, holdFh);
        if (!check.ok) {
          effectiveFrom = 0;
          epoch++;
        } else {
          if (size === from) {
            setCursor(r, cursorKey, { kind: 'jsonl', identity, stamp, epoch, proof: prev.proof });
            return {
              tail: {
                ...base,
                file: opaqueFileId(st.dev, st.ino, `${st.birthtimeNs}:${epoch}`),
                first: from,
                next: from,
                events: [],
              },
              targetPath,
            };
          }
          verifiedHash = check.hash;
          reusedProof = true;
        }
      } else if (prev && prev.proof.off > 0 && prev.proof.off < from) {
        const verifyKey = `${cursorKey}\0${stamp}\0${prev.proof.off}\0${prev.proof.sha256}`;
        const check = await verifyPrefixCoalesced(r, verifyKey, opened.fh, prev.proof.off, prev.proof, opts.signal, holdFh);
        const boundary = check.ok && (from === size || (await isNewlineBoundary(opened.fh, from, opts.signal)));
        if (!boundary) {
          effectiveFrom = 0;
          epoch++;
        }
      } else if (from < size && !(await isNewlineBoundary(opened.fh, from, opts.signal))) {
        effectiveFrom = 0;
        epoch++;
      }
    }

    const fileId = opaqueFileId(st.dev, st.ino, `${st.birthtimeNs}:${epoch}`);
    const res = await tailJsonlTranscript(jsonlFmt, opened.fh, size, effectiveFrom, back, maxBytes, opts.lim, opts.signal, ref.session);

    if (res.next > 0 && (!back || !prev || epoch !== prev.epoch || res.next > prev.proof.off)) {
      const latestRaw = getCursor(r, cursorKey);
      const latestProof =
        latestRaw?.kind === 'jsonl' &&
        latestRaw.identity === identity &&
        latestRaw.stamp === stamp &&
        latestRaw.epoch === epoch &&
        latestRaw.proof.off === res.next &&
        (opts.maxFullPrefixBytes === undefined || (latestRaw.proof.mode === 'full') === res.next <= opts.maxFullPrefixBytes)
          ? latestRaw.proof
          : undefined;
      let nextProof: PrefixProof | undefined;
      if (reusedProof && res.next === from && prev) {
        nextProof = prev.proof;
      } else if (latestProof) {
        nextProof = latestProof;
      } else {
        const advKey = `${cursorKey}\0${stamp}\0${res.next}\0${opts.maxFullPrefixBytes ?? ''}`;
        nextProof = await advancePrefixCoalesced(
          r,
          advKey,
          opened.fh,
          reusedProof && verifiedHash ? from : 0,
          res.next,
          reusedProof ? verifiedHash : undefined,
          opts.maxFullPrefixBytes,
          opts.signal,
          holdFh,
        );
      }
      if (nextProof) setCursor(r, cursorKey, { kind: 'jsonl', identity, stamp, epoch, proof: nextProof });
    }

    return {
      tail: {
        ...base,
        file: fileId,
        first: res.first,
        next: res.next,
        ...(res.more ? { more: true } : {}),
        ...(res.unknown > 0 ? { unknown: res.unknown } : {}),
        ...(res.title ? { title: res.title } : {}),
        events: res.events,
      },
      targetPath,
    };
  } finally {
    const pending = fhHolds.filter((h) => !h.settled).map((h) => h.promise);
    if (pending.length > 0) {
      void Promise.allSettled(pending).finally(() => opened.fh.close().catch(() => {}));
    } else {
      await opened.fh.close().catch(() => {});
    }
  }
}

async function resolveWatchTargets(
  r: Resolver,
  refs: readonly TranscriptRef[],
  results: readonly InternalTailResult[],
): Promise<WatchTarget[]> {
  const out: WatchTarget[] = [];
  for (let i = 0; i < refs.length; i++) {
    const ref = refs[i];
    const targetPath = results[i]?.targetPath;
    if (targetPath) {
      const dir = posix.dirname(targetPath);
      const base = posix.basename(targetPath);
      out.push({ dir, base, session: ref.session });
      if (formatOf(ref.kind) === Format.Agy && base === 'transcript.jsonl') {
        out.push({ dir, base: 'transcript_full.jsonl', session: ref.session });
      }
      continue;
    }
    const fmt = formatOf(ref.kind);
    if (fmt === Format.OpenCode) {
      for (const dir of r.openCodeDirs()) {
        if (dir.startsWith('/')) out.push({ dir, base: 'opencode.db', session: ref.session });
      }
      continue;
    }
    try {
      const loc = await r.locate(ref.kind, ref.session);
      if (fmt === Format.Agy) {
        // agy's locate() points to `<agyDir>/conversations/<id>.db`, while its
        // transcript lives at `<agyDir>/brain/<id>/.system_generated/logs/`
        // (`transcript_full.jsonl`, falling back to `transcript.jsonl`).
        const agyDir = posix.dirname(posix.dirname(loc.path));
        const logsDir = posix.join(agyDir, 'brain', ref.session, '.system_generated', 'logs');
        if ((await r.files.lstat(logsDir))?.isDirectory()) {
          out.push(
            { dir: logsDir, base: 'transcript_full.jsonl', session: ref.session },
            { dir: logsDir, base: 'transcript.jsonl', session: ref.session },
          );
        } else {
          for (const dir of [
            posix.join(agyDir, 'brain', ref.session, '.system_generated'),
            posix.join(agyDir, 'brain', ref.session),
            posix.join(agyDir, 'brain'),
            agyDir,
          ]) {
            const st = await r.files.lstat(dir);
            if (st?.isDirectory()) {
              out.push({ dir, base: undefined, session: ref.session });
              break;
            }
          }
        }
      } else {
        out.push({ dir: posix.dirname(loc.path), base: posix.basename(loc.path), session: ref.session });
      }
    } catch {
      // File not located yet: if Claude config dirs exist, watch their projects root if present.
      if (fmt === Format.Claude) {
        for (const cdir of r.claudeDirs()) {
          const proj = posix.join(cdir, 'projects');
          const st = await r.files.lstat(proj);
          if (st?.isDirectory()) out.push({ dir: proj, session: ref.session });
        }
      }
    }
  }
  return out;
}

function matchesWatchEvent(filename: string | Buffer | null | undefined, targets: readonly WatchTarget[]): boolean {
  if (!filename) return true;
  const name = typeof filename === 'string' ? filename : filename.toString('utf8');
  if (!name) return true;
  for (const t of targets) {
    if (!t.base) return true;
    if (name === t.base || name.startsWith(`${t.base}-`) || name.startsWith(`${t.base}.`) || name.includes(t.session)) {
      return true;
    }
  }
  return false;
}

function watchTranscriptGrowth(
  targets: readonly WatchTarget[],
  remainingMs: number,
  signal?: AbortSignal,
  watchFn: typeof fsWatch = fsWatch,
) {
  const byDir = new Map<string, WatchTarget[]>();
  for (const t of targets) {
    if (!t.dir || !t.dir.startsWith('/')) continue;
    const list = byDir.get(t.dir) ?? [];
    list.push(t);
    byDir.set(t.dir, list);
  }

  const { promise, resolve } = Promise.withResolvers<void>();
  const watchers: FSWatcher[] = [];
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    signal?.removeEventListener('abort', close);
    for (const w of watchers.splice(0)) {
      try {
        w.close();
      } catch {
        // A failed close must not strand the other directories.
      }
    }
    resolve();
  };
  signal?.addEventListener('abort', close, { once: true });
  for (const [dir, dirTargets] of byDir) {
    if (closed) break;
    try {
      const w = watchFn(dir, { persistent: false }, (_event, filename) => {
        if (matchesWatchEvent(filename, dirTargets)) close();
      });
      if (closed) w.close();
      else {
        watchers.push(w);
        w.on('error', close);
      }
    } catch {
      // A missing directory still gets the fallback timer.
    }
  }
  if (!closed) {
    const cap = watchers.length > 0 ? WATCH_TIMEOUT_CAP_MS : WATCH_FALLBACK_MS;
    timer = setTimeout(close, Math.max(1, Math.min(cap, remainingMs)));
  }
  return { changed: promise, close };
}

/** Reads one or more transcripts; when waitMs > 0 and every ref is a forward
 * tail that currently has no new events, waits via `fs.watch` on the parent
 * directories (bounded by maxTailWaitMs, 2000ms safety cap, 1000ms fallback,
 * and signal) until any transcript grows or errors clear. */
export async function tailTranscripts(
  r: Resolver,
  refs: readonly TranscriptRef[],
  waitMs = 0,
  opts: TailOptions = {},
): Promise<TranscriptTail[]> {
  const cappedRefs = refs.slice(0, TranscriptLimits.maxTailRefs);
  const perRefBudget = Math.max(Math.floor((opts.maxBytes ?? TranscriptLimits.maxTailBytes) / Math.max(cappedRefs.length, 1)), 16 << 10);
  const clampedWait = Math.min(Math.max(Math.trunc(waitMs || 0), 0), TranscriptLimits.maxTailWaitMs);
  const deadline = clampedWait > 0 ? Date.now() + clampedWait : 0;
  const anyBack = cappedRefs.some((x) => x.back === true);
  let lastReadAt = 0;

  let watch: ReturnType<typeof watchTranscriptGrowth> | undefined;
  try {
    for (;;) {
      if (lastReadAt > 0 && !opts.signal?.aborted) {
        const sinceLast = Date.now() - lastReadAt;
        const remBeforeRead = deadline - Date.now();
        if (sinceLast < MIN_RECHECK_GAP_MS && remBeforeRead > 0) {
          try {
            await delay(Math.min(MIN_RECHECK_GAP_MS - sinceLast, remBeforeRead), undefined, { signal: opts.signal });
          } catch {
            // aborted; read loop below will check opts.signal.aborted
          }
        }
      }
      lastReadAt = Date.now();

      const results: InternalTailResult[] = [];
      const out: TranscriptTail[] = [];
      let hasUpdate = false;
      for (const ref of cappedRefs) {
        if (opts.signal?.aborted) break;
        const res = await tailOneInternal(r, ref, { ...opts, maxBytes: perRefBudget });
        results.push(res);
        const tail = res.tail;
        out.push(tail);
        if (
          tail.events.length > 0 ||
          tail.next !== ref.from ||
          (!ref.back && ref.from > 0 && tail.first !== ref.from) ||
          (tail.code && tail.code !== TranscriptCode.NotFound)
        ) {
          hasUpdate = true;
        }
      }
      if (hasUpdate || anyBack || deadline === 0 || opts.signal?.aborted) return out;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return out;
      if (watch) {
        await watch.changed;
        watch = undefined;
        continue;
      }
      const targets = await resolveWatchTargets(r, cappedRefs, results);
      const remAfterResolve = deadline - Date.now();
      if (remAfterResolve <= 0 || opts.signal?.aborted) return out;
      // A file can appear between the read and the directory subscription.
      // Read once more with the same watchers armed before blocking on them.
      watch = watchTranscriptGrowth(targets, remAfterResolve, opts.signal, opts.watchDir);
    }
  } finally {
    watch?.close();
  }
}
