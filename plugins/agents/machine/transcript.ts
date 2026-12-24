// Machine-side transcript tailing for all supported coding agents:
// Claude Code, Codex, Antigravity (agy), Kimi Code, Grok (JSONL files),
// and OpenCode (read-only SQLite via ReadOnlySQLiteWorker).
//
// Reads are strictly read-only, bounded in bytes and time, and never expose
// host filesystem paths or prose errors (error codes only).
import { createHash } from 'node:crypto';
import { watch as fsWatch, type FSWatcher } from 'node:fs';
import { posix } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { byId, validSessionIdFor } from '../../../backend/shared/agents/kinds.ts';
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
  verifyPrefix,
  type PrefixHash,
  type PrefixProof,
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
  | { readonly kind: 'jsonl'; readonly identity: string; readonly epoch: number; readonly proof: PrefixProof }
  | { readonly kind: 'opencode'; readonly identity: string; readonly epoch: number; readonly msgDigests: readonly string[] };

const tailCursors = new WeakMap<Resolver, Map<string, TailCursorState>>();

function cursorMap(r: Resolver): Map<string, TailCursorState> {
  let m = tailCursors.get(r);
  if (!m) {
    m = new Map();
    tailCursors.set(r, m);
  }
  return m;
}

function getCursor(r: Resolver, key: string): TailCursorState | undefined {
  const m = cursorMap(r);
  const hit = m.get(key);
  if (!hit) return undefined;
  m.delete(key);
  m.set(key, hit);
  return hit;
}

function setCursor(r: Resolver, key: string, state: TailCursorState): void {
  const m = cursorMap(r);
  m.delete(key);
  if (m.size >= MAX_TAIL_CURSORS) m.delete(m.keys().next().value!);
  m.set(key, state);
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
      setCursor(r, cursorKey, { kind: 'opencode', identity, epoch, msgDigests });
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
  try {
    const st = await opened.fh.stat({ bigint: true });
    const size = Number(st.size);
    const identity = fileStatProof(st).identity;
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
        const check = await verifyPrefix(opened.fh, from, prev.proof, { requireNewline: false, signal: opts.signal });
        if (!check.ok) {
          effectiveFrom = 0;
          epoch++;
        } else {
          verifiedHash = check.hash;
          reusedProof = true;
        }
      } else if (prev && prev.proof.off > 0 && prev.proof.off < from) {
        const check = await verifyPrefix(opened.fh, prev.proof.off, prev.proof, { requireNewline: false, signal: opts.signal });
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
      const nextProof =
        reusedProof && res.next === from && prev
          ? prev.proof
          : await advancePrefix(opened.fh, reusedProof ? from : 0, res.next, reusedProof ? verifiedHash : undefined, {
              maxFullPrefixBytes: opts.maxFullPrefixBytes,
              requireNewline: false,
              signal: opts.signal,
            });
      if (nextProof) setCursor(r, cursorKey, { kind: 'jsonl', identity, epoch, proof: nextProof });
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
    await opened.fh.close().catch(() => {});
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

async function waitForTranscriptGrowth(
  targets: readonly WatchTarget[],
  remainingMs: number,
  signal?: AbortSignal,
  watchFn: typeof fsWatch = fsWatch,
): Promise<void> {
  if (remainingMs <= 0 || signal?.aborted) return;

  const byDir = new Map<string, WatchTarget[]>();
  for (const t of targets) {
    if (!t.dir || !t.dir.startsWith('/')) continue;
    const list = byDir.get(t.dir) ?? [];
    list.push(t);
    byDir.set(t.dir, list);
  }

  const watchers: FSWatcher[] = [];
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let resolveWait: (() => void) | undefined;

  const cleanup = () => {
    if (settled) return;
    settled = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (signal) signal.removeEventListener('abort', cleanup);
    for (const w of watchers.splice(0)) {
      try {
        w.close();
      } catch {
        // ignore watcher close errors
      }
    }
    resolveWait?.();
  };

  try {
    await new Promise<void>((resolve) => {
      resolveWait = resolve;
      if (signal?.aborted) {
        cleanup();
        return;
      }
      if (signal) signal.addEventListener('abort', cleanup, { once: true });

      for (const [dir, dirTargets] of byDir) {
        try {
          const w = watchFn(dir, { persistent: false }, (_event, filename) => {
            if (matchesWatchEvent(filename, dirTargets)) cleanup();
          });
          w.on('error', cleanup);
          if (settled) {
            try {
              w.close();
            } catch {
              // ignore
            }
            break;
          }
          watchers.push(w);
        } catch {
          // Directory missing or fs.watch failed: fall back to timer.
        }
      }

      if (settled) return;
      const cap = watchers.length > 0 ? WATCH_TIMEOUT_CAP_MS : WATCH_FALLBACK_MS;
      timer = setTimeout(cleanup, Math.max(1, Math.min(cap, remainingMs)));
    });
  } finally {
    cleanup();
  }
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
    const targets = await resolveWatchTargets(r, cappedRefs, results);
    const remAfterResolve = deadline - Date.now();
    if (remAfterResolve <= 0 || opts.signal?.aborted) return out;
    await waitForTranscriptGrowth(targets, remAfterResolve, opts.signal, opts.watchDir);
  }
}
