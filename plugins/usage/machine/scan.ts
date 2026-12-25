// The cost action: the CLIs' logs on the machine read (only what changed
// since they were last read) and their tokens summed by day, provider,
// model and project at API prices, and by provider and quarter of an hour
// from recentSince on.
//
// What was read of each log is kept per agent (its records, its size and
// time, the offset after its last complete line) and in the machine's
// database (cache.ts), read again only when another agent of the instance
// saved since. An unchanged log is not read again, a grown one is read on
// from its offset, a rewritten one from its start; databases are read
// whole when they or their log changed. Logs and records older than
// RETENTION leave the cache at each scan. The changes are saved in one
// transaction at most every costPersistEveryMs (or after
// costPersistBytes of logs), every costSaveEveryMs during a long scan, and
// when a scan is cut short, so a scan never starts over.
//
// One scan runs at a time per agent. Its work is reading files with
// fs/promises in chunks and SQLite in worker threads, parsing lines in
// between. The node's other sessions get the thread between chunks, and
// the summing yields every few milliseconds.
import { SerialQueue } from '../../../backend/shared/lib/wait.ts';
import { randomBytes, createHash } from 'node:crypto';
import { readdir, lstat, type FileHandle } from 'node:fs/promises';
import { posix } from 'node:path';
import {
  MAX_FULL_PREFIX_BYTES,
  advancePrefix,
  mutableFileStamp,
  verifyPrefix,
  type PrefixHash,
  type ValidationPolicy,
} from '../../../backend/machine/agents/version.ts';
import {
  pricingKey,
  createCostPricer,
  disabledCostPricer,
  type PriceTier as Tier,
  type PricingSnapshot,
} from '../../pricing/shared/index.ts';
import type { z } from '../../../backend/shared/vendor/zod.ts';
import type { costReport } from '../protocol.ts';
import { charges, type ChargeItem, type Ledger } from './charges.ts';
import { chargeBatch, cacheState, dropStale, loadCache, saveCache } from './cache.ts';
import type { CacheWorker } from './cache-worker.ts';
import { DB_LIMITS, DBError, dbFiles, readAntigravity, readOpenCode, type DBLimits, type DBRead } from './databases.ts';
import { SQLiteWorker } from './sqlworker.ts';
import { expand, getenv, type UsageEnv } from './env.ts';
import { piFileId } from '../../../backend/machine/agents/pi.ts';
import { grokHome } from './grok.ts';
import { claudeDir, codexHomes } from './limits.ts';
import { kimiHome } from './kimi.ts';
import { isGone, logStamp, NotRegular, openRegular, readGzLines, readLines, walk, type InlinePrefixHash, type Walked } from './logs.ts';
import {
  LOG,
  claudeLine,
  codexParser,
  piParser,
  grokEvent,
  grokUnified,
  grokUpdate,
  kimiLine,
  kimiProject,
  kimiStateFile,
  providerOf,
  type Entry,
  type Rec,
} from './parsers.ts';

/** How far back logs are read and records kept, in seconds. */
export const RETENTION = 90 * 86400;
/** The length of a quarter of an hour's slot, in seconds. */
export const SLOT = 900;

/** What a scan reports (the action's params). */
export interface CostOptions {
  pricing?: PricingSnapshot;
  pricingScope?: string;
  pricingDisabled?: boolean;
  /** The first instant reported (Unix seconds; at most RETENTION back). */
  since: number;
  /** The user's time zone, in minutes east of UTC: days are the user's. */
  tzOffset?: number;
  codexHomes?: string[];
  providers?: string[];
  /** The user's prices over the table's. */
  prices?: Record<string, Tier>;
  /** When given, the slots from that instant on. */
  recentSince?: number;
  /** The ETag of the caller's last report. */
  ifNoneMatch?: string;
}

export type CostReport = z.input<typeof costReport>;

/** A log to read and its kind. */
interface LogFile {
  path: string;
  kind: string;
}

/** The time of every few records the summing yields after. */
const SLICE_MS = 8;

/** Lets the node's other work in when the current slice of work ran for
 * SLICE_MS. */
class Slicer {
  private at = performance.now();
  private n = 0;

  /** Whether the slice ran long enough to pause (looked at every 1024
   * calls). */
  due(): boolean {
    return (++this.n & 1023) === 0 && performance.now() - this.at >= SLICE_MS;
  }

  async pause(signal?: AbortSignal): Promise<void> {
    await new Promise<void>((r) => setImmediate(r));
    this.at = performance.now();
    signal?.throwIfAborted();
  }
}

/** One record per key, the one with the most output (the first of
 * equals), where the key first was: Claude logs a streamed response once
 * per content block, each line with the usage so far. Records without a
 * key all stay. */
export function dedupe(rs: Iterable<Rec>): Rec[] {
  let at: Map<string, number> | undefined;
  const out: Rec[] = [];
  for (const r of rs) {
    if (!r.k) {
      out.push(r);
      continue;
    }
    at ??= new Map();
    const i = at.get(r.k);
    if (i === undefined) {
      at.set(r.k, out.length);
      out.push(r);
    } else if (r.o > out[i]!.o) out[i] = r;
  }
  return out;
}

/** OpenCode's databases: $OPENCODE_DB (relative to its data directory)
 * when set, else every channel's in the data directory. */
export async function openCodeDBs(e: UsageEnv): Promise<Walked> {
  const xdg = getenv(e, 'XDG_DATA_HOME');
  const dir = xdg ? posix.join(expand(e.home, xdg), 'opencode') : posix.join(e.home, '.local/share/opencode');
  const db = getenv(e, 'OPENCODE_DB');
  if (db) {
    if (db === ':memory:') return { files: [], complete: true };
    return { files: [posix.isAbsolute(db) ? db : posix.join(dir, db)], complete: true };
  }
  try {
    const files = (await readdir(dir, { withFileTypes: true }))
      .filter((d) => d.isFile() && (d.name === 'opencode.db' || (d.name.startsWith('opencode-') && d.name.endsWith('.db'))))
      .map((d) => posix.join(dir, d.name))
      .sort();
    return { files, complete: true };
  } catch (err) {
    return { files: [], complete: isGone(err) };
  }
}

/** Antigravity's conversation databases (desktop, CLI, IDE). */
export async function antigravityDBs(e: UsageEnv): Promise<Walked> {
  const files: string[] = [];
  let complete = true;
  for (const sub of ['.gemini/antigravity', '.gemini/antigravity-cli', '.gemini/antigravity-ide']) {
    const dir = posix.join(e.home, sub, 'conversations');
    try {
      for (const d of await readdir(dir, { withFileTypes: true }))
        if (d.isFile() && d.name.endsWith('.db')) files.push(posix.join(dir, d.name));
    } catch (err) {
      complete &&= isGone(err);
    }
  }
  return { files: files.sort(), complete };
}

/** The logs of the providers o selects, and the providers that may have more
 * of them than were found. */
async function costLogs(e: UsageEnv, o: CostOptions): Promise<{ logs: LogFile[]; incomplete: Set<string> }> {
  const want = (p: string) => !o.providers?.length || o.providers.includes(p);
  const logs: LogFile[] = [];
  const incomplete = new Set<string>();
  const found = ({ files, complete }: Walked, kind: string, root = '') => {
    for (const p of files) logs.push({ path: posix.join(root, p), kind });
    if (!complete) incomplete.add(providerOf(kind));
  };
  const add = async (root: string, kind: string, match: (rel: string) => boolean) => found(await walk(root, match, e.signal), kind, root);
  const parts = (p: string) => p.split('/');
  if (want('claude')) {
    const roots = [...new Set([posix.join(claudeDir(e), 'projects'), posix.join(e.home, '.config/claude/projects')])];
    for (const r of roots) await add(r, LOG.claude, (p) => p.endsWith('.jsonl'));
  }
  if (want('codex')) {
    for (const h of codexHomes(e, o.codexHomes))
      for (const d of ['sessions', 'archived_sessions']) await add(posix.join(h, d), LOG.codex, (p) => p.endsWith('.jsonl'));
  }
  if (want('pi')) {
    const dir = expand(e.home, getenv(e, 'PI_CODING_AGENT_DIR') || '~/.pi/agent');
    await add(posix.join(dir, 'sessions'), LOG.pi, (p) => parts(p).length === 2 && !!piFileId(p));
  }
  if (want('grok')) {
    const g = grokHome(e);
    await add(posix.join(g, 'sessions'), LOG.grok, (p) => parts(p).length === 3 && parts(p)[2] === 'updates.jsonl');
    await add(posix.join(g, 'sessions'), LOG.grokEvents, (p) => parts(p).length === 3 && parts(p)[2] === 'events.jsonl');
    await add(posix.join(g, 'logs'), LOG.grokLegacy, (p) => !p.includes('/') && p.startsWith('unified.jsonl'));
  }
  if (want('antigravity')) found(await antigravityDBs(e), LOG.antigravity);
  if (want('kimi')) {
    await add(posix.join(kimiHome(e), 'sessions'), LOG.kimi, (p) => {
      const s = parts(p);
      return (s.length === 5 && s[2] === 'agents' && s[4] === 'wire.jsonl') || (s.length === 3 && s[2] === 'wire.jsonl');
    });
  }
  if (want('opencode')) found(await openCodeDBs(e), LOG.opencode);
  return { logs, incomplete };
}

/** Per-source cache invalidation and incremental-read policy. */
export const LOG_POLICIES: Readonly<Record<string, ValidationPolicy>> = {
  [LOG.claude]: { kind: 'append-log', requireNewline: true },
  [LOG.codex]: { kind: 'append-log', requireNewline: true },
  [LOG.pi]: { kind: 'append-log', requireNewline: true },
  [LOG.grok]: { kind: 'append-log', requireNewline: true },
  [LOG.grokLegacy]: { kind: 'append-log', requireNewline: true },
  [LOG.grokEvents]: { kind: 'append-log', requireNewline: true },
  [LOG.kimi]: { kind: 'append-log', requireNewline: true },
  [LOG.opencode]: { kind: 'sqlite-db' },
  [LOG.antigravity]: { kind: 'sqlite-db' },
};

const KIMI_STATE_MAX = 64 << 10;

export function unchangedLog(old: Entry, kind: string, observation: { stamp: string; companion?: string }) {
  return (
    old.kind === kind && old.stamp === observation.stamp && (observation.companion === undefined || old.companion === observation.companion)
  );
}

async function stampOf(lf: LogFile, uid: number) {
  try {
    // A database, its log and the files SQLite opens beside it: regular
    // files of the user, none a link (dbFiles), else no database.
    if (LOG_POLICIES[lf.kind]?.kind === 'sqlite-db') {
      const { stamp, size, mtime } = await dbFiles(lf.path, uid);
      return { stamp, size, mtime };
    }
    const base = logStamp(await lstat(lf.path, { bigint: true }));
    if (lf.kind === LOG.kimi) {
      return { ...base, companion: await mutableFileStamp(kimiStateFile(lf.path), KIMI_STATE_MAX, uid) };
    }
    return base;
  } catch {
    return null;
  }
}

/** The project of a Kimi Code wire log, from its session's state.json. */
async function kimiProjectOf(file: string): Promise<string> {
  let state: string | null = null;
  try {
    const fh = await openRegular(kimiStateFile(file));
    try {
      const b = Buffer.alloc(64 << 10);
      const { bytesRead } = await fh.read(b, 0, b.length, 0);
      state = b.subarray(0, bytesRead).toString('utf8');
    } finally {
      await fh.close();
    }
  } catch {
    // its workspace's name
  }
  return kimiProject(file, state);
}

/** The line reader of a log of kind into ent (its records, models and
 * parser state); done() settles the parser's state. */
async function lineParser(
  path: string,
  ent: Entry,
  fh: FileHandle,
  readProject: boolean,
): Promise<{ line: (l: string) => void; done(): void }> {
  const out = ent.records;
  switch (ent.kind) {
    case LOG.claude:
      return { line: (l) => claudeLine(path, l, out), done() {} };
    case LOG.codex: {
      const p = codexParser(path, ent.codex, out);
      return { line: p.line, done: () => (ent.codex = p.state()) };
    }
    case LOG.pi:
      return { line: await piParser(fh, path, out), done() {} };
    case LOG.grok:
      return { line: (l) => grokUpdate(path, l, out), done() {} };
    case LOG.grokLegacy:
      return { line: (l) => grokUnified(l, out), done() {} };
    case LOG.grokEvents: {
      const models = (ent.models ??= {});
      return { line: (l) => grokEvent(l, models), done() {} };
    }
    case LOG.kimi: {
      const proj = readProject ? out[0]?.j || (await kimiProjectOf(path)) : '';
      return { line: (l) => kimiLine(proj, l, out), done() {} };
    }
  }
  return { line() {}, done() {} };
}

/** Both readers resume only a cryptographically verified append on the open
 * file (full SHA-256 of [0, old.off) up to maxFullPrefixBytes, multi-anchor
 * head+interior+tail digest above it). A session counts records as they arrive
 * and never opens another file for a project. */
export async function readLogLines(
  fh: FileHandle,
  path: string,
  ent: Entry,
  old: Entry | undefined,
  signal: AbortSignal,
  session?: { add(records: readonly Rec[], from?: number): void },
  maxFullPrefixBytes?: number,
): Promise<number> {
  let from = 0;
  let verifiedHash: PrefixHash | undefined;
  const companionMatches = session !== undefined || ent.companion === old?.companion;
  if (
    old &&
    old.kind === ent.kind &&
    old.identity &&
    old.identity === ent.identity &&
    companionMatches &&
    old.off > 0 &&
    old.off <= old.size &&
    old.size < ent.size &&
    old.mtime <= ent.mtime &&
    (ent.kind !== LOG.codex || old.codex) &&
    old.prefix
  ) {
    const check = await verifyPrefix(fh, old.off, old.prefix, {
      requireNewline: true,
      signal,
    });
    if (check.ok) {
      from = old.off;
      verifiedHash = check.hash;
      ent.records = old.records.slice();
      if (old.models) ent.models = { ...old.models };
      if (old.codex) ent.codex = { ...old.codex };
    }
  }
  session?.add(ent.records);
  const p = await lineParser(path, ent, fh, !session);
  const line = session
    ? (text: string) => {
        const count = ent.records.length;
        p.line(text);
        if (ent.records.length > count) session.add(ent.records, count);
      }
    : p.line;
  const maxFull = maxFullPrefixBytes ?? MAX_FULL_PREFIX_BYTES;
  const inlineHash: InlinePrefixHash | undefined =
    ent.size <= maxFull && (from === 0 || verifiedHash !== undefined) ? { prior: verifiedHash, overflowed: false } : undefined;
  ent.off = await readLines(fh, from, ent.size, false, line, signal, inlineHash);
  p.done();
  if (ent.off) {
    if (inlineHash && !inlineHash.overflowed && inlineHash.digest && ent.off <= maxFull) {
      ent.prefix = { mode: 'full', off: ent.off, sha256: inlineHash.digest };
    } else {
      ent.prefix = await advancePrefix(fh, from, ent.off, undefined, {
        maxFullPrefixBytes: maxFull,
        requireNewline: true,
        signal,
      });
    }
  }
  return ent.size - from;
}

/** Reads a log into ent (whose size and mtime are the file's): on from
 * where old ended when the log only grew and its prefix verifies (old's
 * records, models and parser state carried over), else from the start;
 * its last line counts once it ends (all of a compressed log). Databases
 * are read whole, from since on. The bytes read. */
async function parseLog(
  lf: LogFile,
  old: Entry | undefined,
  ent: Entry,
  since: number,
  db: DBRead,
  maxFullPrefixBytes?: number,
): Promise<number> {
  const signal = db.signal;
  if (lf.kind === LOG.opencode) {
    ent.records = await readOpenCode(lf.path, since, db);
    return ent.size;
  }
  if (lf.kind === LOG.antigravity) {
    ent.records = await readAntigravity(lf.path, since, Math.floor(ent.mtime / 1e9), db);
    return ent.size;
  }
  const fh = await openRegular(lf.path, { noFollow: true });
  try {
    // The path may have rotated since the inexpensive unchanged-file check.
    Object.assign(ent, logStamp(await fh.stat({ bigint: true })));
    if (lf.path.endsWith('.gz')) {
      const p = await lineParser(lf.path, ent, fh, true);
      await readGzLines(fh, p.line, signal);
      p.done();
      return ent.size;
    }
    return await readLogLines(fh, lf.path, ent, old, signal, undefined, maxFullPrefixBytes);
  } finally {
    await fh.close();
  }
}

/** The code of a log that could not be read: too_large, busy, damaged
 * (a database's), or unreadable. */
const readFailure = (err: unknown): string => (err instanceof DBError ? err.code : 'unreadable');

const cmp = (a: string | number, b: string | number) => (a < b ? -1 : a > b ? 1 : 0);

/** The scans of an agent and what they keep. */
export class CostScanner {
  /** The cache in memory: null until the first scan loads it. */
  private files: Map<string, Entry> | null = null;
  /** The database's generation when this loaded or saved it. */
  private dbGen = 0;
  /** This agent's generation of the cache, bumped by every change. */
  private gen = 0;
  /** Entries changed and removed since the last save. */
  private readonly changed = new Set<string>();
  private readonly removed = new Set<string>();
  private readonly queue = new SerialQueue();
  private scanning = false;
  /** Tells this agent's ETags from another's (whose generations count
   * from 0 too). */
  private readonly nonce = randomBytes(8).toString('hex');
  private readonly base: string;
  private readonly limits: DBLimits;
  private readonly cache?: CacheWorker;
  private readonly maxFullPrefixBytes?: number;

  constructor(base: string, limits: DBLimits = DB_LIMITS, cache?: CacheWorker, maxFullPrefixBytes?: number) {
    this.base = base;
    this.limits = limits;
    this.cache = cache;
    this.maxFullPrefixBytes = maxFullPrefixBytes;
  }

  readonly ledger: Ledger = async (batch, signal) => (this.cache ? this.cache.charges(batch, signal) : chargeBatch(this.base, batch));

  /** Scans for o, after the scan before ended. */
  scan(e: UsageEnv, o: CostOptions): Promise<CostReport> {
    return this.queue.run(() => this.run(e, { ...o, pricing: o.pricing ?? e.pricing }));
  }

  /** A copy of the cache's entry of a log of kind at p, undefined when it has
   * none or a scan runs (a session is read again rather than waiting for a
   * scan, which may take minutes). */
  cachedEntry(p: string, kind: string, identity: string): Entry | undefined {
    if (this.scanning || !this.files) return;
    const ent = this.files.get(p);
    if (!ent || ent.kind !== kind || ent.identity !== identity) return;
    return { ...ent, records: ent.records.slice(), codex: ent.codex && { ...ent.codex }, models: undefined };
  }

  /** The cache of a data directory no scan saved for RETENTION goes (the
   * feature is off there). */
  async housekeep(nowMs: number): Promise<void> {
    if (this.base && posix.isAbsolute(this.base) && !this.scanning) {
      const cutoff = nowMs - RETENTION * 1000;
      if (this.cache) await this.cache.sweep(cutoff);
      else dropStale(this.base, cutoff);
    }
  }

  private get dirty(): boolean {
    return this.changed.size > 0 || this.removed.size > 0;
  }

  /** The cache in memory, or the database's when another agent saved it
   * since. */
  private async acquire(signal: AbortSignal): Promise<Map<string, Entry>> {
    if (!this.base) return (this.files ??= new Map());
    try {
      if (this.files) {
        const saved = this.cache ? await this.cache.state(signal) : cacheState(this.base);
        if ((saved?.gen ?? 0) === this.dbGen) return this.files;
      }
      const { files, gen } = await (this.cache ? this.cache.load(signal) : loadCache(this.base));
      this.files = files;
      this.dbGen = gen;
      this.gen++;
      this.changed.clear();
      this.removed.clear();
      return files;
    } catch {
      signal.throwIfAborted();
      return (this.files ??= new Map());
    }
  }

  /** Saves what changed since the last save (at the wall clock's time: the
   * pace of the saves is the machine's, not the records'). */
  private async save(): Promise<void> {
    if (!this.base || !this.files || !this.dirty) return;
    try {
      const g = this.cache
        ? await this.cache.save(this.files, this.changed, this.removed, Date.now())
        : saveCache(this.base, this.files, this.changed, this.removed, Date.now());
      if (g === false) return;
      this.dbGen = g;
      this.changed.clear();
      this.removed.clear();
    } catch {
      // kept in memory, saved next time
    }
  }

  /** Whether a scan that changed the cache and read n bytes writes it:
   * none written yet, the last save is old enough, or it read enough. */
  private async persistDue(e: UsageEnv, n: number): Promise<boolean> {
    if (n >= e.t.costPersistBytes) return true;
    try {
      const s = this.cache ? await this.cache.state(e.signal) : cacheState(this.base);
      return !s || Date.now() - s.savedMs >= e.t.costPersistEveryMs;
    } catch {
      e.signal.throwIfAborted();
      return true;
    }
  }

  private async run(e: UsageEnv, o: CostOptions): Promise<CostReport> {
    this.scanning = true;
    try {
      return await this.scanNow(e, o);
    } catch (err) {
      // Cut short: what was read stays, saved now.
      await this.save();
      throw err;
    } finally {
      this.scanning = false;
    }
  }

  private async scanNow(e: UsageEnv, o: CostOptions): Promise<CostReport> {
    const cutoff = Math.floor(e.now() / 1000) - RETENTION;
    o = { ...o, since: Math.max(o.since, cutoff) };
    if (o.recentSince) o.recentSince = Math.max(o.recentSince, cutoff);
    const files = await this.acquire(e.signal);
    const seen = new Set<string>();
    const failed = new Set<string>();
    let read = 0;
    let lastSave = performance.now();
    const { logs, incomplete } = await costLogs(e, o);
    // A walk cut short looks like one that found less.
    e.signal.throwIfAborted();
    for (const provider of incomplete) failed.add(`${provider}:unreadable`);
    // The databases' reads, in a worker of this scan's.
    let driftWarned = false;
    const db: DBRead = {
      signal: e.signal,
      limits: this.limits,
      uid: e.uid,
      worker: new SQLiteWorker(this.limits.requestMs),
      warn: e.log
        ? (msg) => {
            if (driftWarned) return;
            driftWarned = true;
            e.log!(msg);
          }
        : undefined,
    };
    try {
      for (const lf of logs) {
        e.signal.throwIfAborted();
        if (this.dirty && performance.now() - lastSave >= e.t.costSaveEveryMs) {
          await this.save();
          lastSave = performance.now();
        }
        const st = await stampOf(lf, e.uid);
        if (!st || Math.floor(st.mtime / 1e9) < cutoff) continue;
        seen.add(lf.path);
        const old = files.get(lf.path);
        if (old && unchangedLog(old, lf.kind, st)) continue;
        const ent: Entry = { kind: lf.kind, ...st, off: 0, records: [] };
        try {
          read += await parseLog(lf, old, ent, cutoff, db, this.maxFullPrefixBytes);
        } catch (err) {
          e.signal.throwIfAborted();
          failed.add(`${providerOf(lf.kind)}:${err instanceof NotRegular ? 'unreadable' : readFailure(err)}`);
          continue;
        }
        ent.records = dedupe(ent.records);
        files.set(lf.path, ent);
        this.changed.add(lf.path);
        this.removed.delete(lf.path);
        this.gen++;
      }
    } finally {
      db.worker!.close();
    }
    // Logs that are gone or too old leave the cache; those of providers
    // not selected stay as they are, and those of providers not looked
    // through completely stay and count.
    const slicer = new Slicer();
    for (const [p, ent] of files) {
      if (incomplete.has(providerOf(ent.kind))) seen.add(p);
      if (!seen.has(p) && (!o.providers?.length || o.providers.includes(providerOf(ent.kind)))) {
        files.delete(p);
        this.changed.delete(p);
        this.removed.add(p);
        this.gen++;
        continue;
      }
      const kept = ent.records.filter((r) => r.t >= cutoff);
      if (kept.length !== ent.records.length) {
        ent.records = kept;
        this.changed.add(p);
        this.gen++;
      }
      if (slicer.due()) await slicer.pause();
    }
    if (this.dirty && this.base && (await this.persistDue(e, read))) await this.save();
    const fails = [...failed].sort();
    const etag = this.etag(o, fails);
    if (!o.pricingScope && this.base && o.ifNoneMatch && o.ifNoneMatch === etag)
      return {
        ...(o.pricingDisabled ? {} : { priceVersion: o.pricing?.version }),
        since: o.since,
        rows: [],
        files: 0,
        etag,
        notModified: true,
      };
    const rep = await aggregate(files, seen, o, e.signal, this.ledger, e.now());
    if (fails.length) rep.failed = fails;
    rep.etag = o.pricingScope
      ? createHash('sha256')
          .update(etag + JSON.stringify(rep))
          .digest('hex')
          .slice(0, 16)
      : etag;
    if (o.pricingScope && rep.etag === o.ifNoneMatch)
      return { priceVersion: o.pricing?.version, since: o.since, rows: [], files: 0, etag: rep.etag, notModified: true };
    if (!o.pricingDisabled) rep.priceVersion = o.pricing?.version;
    return rep;
  }

  /** The ETag of a report of o: this agent's generation of the cache and
   * the options. */
  private etag(o: CostOptions, failed: string[]): string {
    const prices = o.pricingDisabled ? [] : Object.entries(o.prices ?? {}).sort(([a], [b]) => cmp(a, b));
    const key = [
      this.nonce,
      o.pricingScope,
      o.pricingDisabled ? 'disabled' : o.pricing?.version,
      this.gen,
      o.since,
      o.tzOffset ?? 0,
      o.recentSince ?? 0,
      [...(o.providers ?? [])].sort(),
      [...(o.codexHomes ?? [])].sort(),
      failed,
      prices,
    ];
    return createHash('sha256').update(JSON.stringify(key)).digest('hex').slice(0, 16);
  }
}

type Row = CostReport['rows'] extends (infer R)[] | null | undefined ? R : never;
type Slot = NonNullable<CostReport['recent']>[number];

/** The records of the logs seen summed: deduplicated across logs (the
 * most output wins), by day, model and project from since on, by provider
 * and quarter of an hour from recentSince on. */
export async function aggregate(
  files: Map<string, Entry>,
  seen: Set<string>,
  o: CostOptions,
  signal = new AbortController().signal,
  ledger?: Ledger,
  now?: number,
): Promise<CostReport> {
  const rep: CostReport = { since: o.since, rows: [], files: 0 };
  const slicer = new Slicer();
  // Legacy Grok records name their session; its events name the model.
  const sid = new Map<string, string>();
  for (const [p, ent] of files) {
    if (!seen.has(p) || ent.kind !== LOG.grokEvents) continue;
    for (const [k, v] of Object.entries(ent.models ?? {})) if (!sid.has(k)) sid.set(k, v);
  }
  const from = o.recentSince ? Math.min(o.since, o.recentSince) : o.since;
  const best = new Map<string, { prov: string; r: Rec }>();
  const plain: ChargeItem[] = [];
  let retries = 0;
  let nfiles = 0;
  for (const p of [...files.keys()].sort()) {
    const ent = files.get(p)!;
    if (!seen.has(p) || ent.kind === LOG.grokEvents) continue;
    const prov = providerOf(ent.kind);
    nfiles++;
    for (let r of ent.records) {
      if (slicer.due()) await slicer.pause(signal);
      if (r.t < from) continue;
      if (r.e) {
        retries++;
        continue;
      }
      if (r.s && !r.m) r = { ...r, m: sid.get(r.s) || 'unknown' };
      if (!r.k) {
        plain.push({ prov, r, path: p });
        continue;
      }
      const b = best.get(r.k);
      if (!b || r.o > b.r.o) best.set(r.k, { prov, r });
    }
  }
  plain.push(...best.values());
  const rows = new Map<string, Row>();
  const slots = new Map<string, Slot>();
  const unpriced = new Set<string>();
  const tz = (o.tzOffset ?? 0) * 60;
  const days = new Map<number, string>();
  const dayOf = (t: number) => {
    const d = Math.floor((t + tz) / 86400);
    let s = days.get(d);
    if (s === undefined) days.set(d, (s = new Date(d * 86400_000).toISOString().slice(0, 10)));
    return s;
  };
  const prices = o.pricingDisabled || !o.pricing ? disabledCostPricer() : createCostPricer(o.prices, o.pricing);
  const quotes = await charges(plain, prices, signal, ledger, o.pricingScope, now, o.pricing && pricingKey(o.pricing, o.prices).revision);
  for (const [index, { prov, r }] of plain.entries()) {
    if (slicer.due()) await slicer.pause(signal);
    const { label, cost, priced, basis } = quotes[index]!;
    if (!priced && r.t >= o.since) unpriced.add(`${prov}/${r.m}`);
    if (o.recentSince && r.t >= o.recentSince) {
      const at = r.t - (r.t % SLOT);
      const sk = `${at}\0${prov}`;
      let s = slots.get(sk);
      if (!s) slots.set(sk, (s = { at, provider: prov, tokens: 0, requests: 0, cost: 0, priced: true }));
      s.tokens! += r.i + r.c + r.w + r.h + r.o;
      s.requests! += Math.max(r.n, 1);
      s.cost! += cost;
      s.priced = s.priced && priced;
    }
    if (r.t < o.since) continue;
    const day = dayOf(r.t);
    const rk = `${day}\0${prov}\0${label}\0${r.j}`;
    let row = rows.get(rk);
    if (!row) {
      row = { day, provider: prov, model: label, input: 0, cached: 0, cacheWrite: 0, output: 0, requests: 0, cost: 0, priced };
      if (r.j) row.project = r.j;
      rows.set(rk, row);
    }
    const reasons = (row.priceBasis ??= []);
    if (!reasons.includes(basis)) reasons.push(basis);
    // A model some of whose steps OpenCode recorded no cost for.
    row.priced = row.priced && priced;
    row.input! += r.i;
    row.cached! += r.c;
    row.cacheWrite! += r.w + r.h;
    row.output! += r.o;
    if (r.r) row.reasoning = (row.reasoning ?? 0) + r.r;
    row.requests! += Math.max(r.n, 1);
    row.cost! += cost;
  }
  rep.rows = [...rows.values()].sort(
    (a, b) => cmp(a.day!, b.day!) || cmp(a.provider!, b.provider!) || cmp(a.model!, b.model!) || cmp(a.project ?? '', b.project ?? ''),
  );
  rep.files = nfiles;
  if (slots.size) rep.recent = [...slots.values()].sort((a, b) => cmp(a.at!, b.at!) || cmp(a.provider!, b.provider!));
  if (retries) rep.retries = retries;
  if (unpriced.size) rep.unpriced = [...unpriced].sort();
  return rep;
}
