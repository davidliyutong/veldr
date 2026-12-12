// Table-driven driver contract for coding agents' on-disk session detection
// and transcript location (sessions.ts). Each supported transcript format
// registers one SessionDriver entry in SESSION_DRIVERS.
import type { FileHandle } from 'node:fs/promises';
import { agyCandidates, agyInfo, agyStamp, resolveAgy, resolveAgyStatus, searchAgy, searchAgyTranscript } from './agy.ts';
import { claudeCandidates, claudeInfoOf, claudeStamp, claudeSubagents, resolveClaude, searchClaude } from './claude.ts';
import { codexCandidates, codexStamp, codexSubagents, decodeSessionMeta, resolveCodex, resolveCodexStatus, searchCodex } from './codex.ts';
import {
  Format,
  LIMITS,
  type Candidate,
  type Found,
  type Info,
  type Location,
  type Proc,
  type ResolutionResult,
  type Search,
} from './common.ts';
import { readMetadata, type FileId } from './files.ts';
import { grokInfo, grokStamp, resolveGrok, resolveGrokStatus, searchGrok } from './grok.ts';
import { kimiInfo, kimiStamp, kimiSubagents, resolveKimi, resolveKimiStatus, searchKimi } from './kimi.ts';
import { openCodeInfo, openCodeStamp, resolveOpenCode, resolveOpenCodeStatus, searchOpenCode } from './opencode.ts';
import type { Resolver } from './sessions.ts';

export interface SessionSearchOptions {
  now: number;
  /** True for a full scan; false during a remembered miss to scan only
   * newly written locations (e.g. Codex dated dirs). */
  full: boolean;
  extraHomes?: readonly string[];
}

/** One coding agent transcript format's session discovery & metadata driver. */
export interface SessionDriver {
  readonly format: Format;
  resolve(r: Resolver, kind: string, p: Proc, signal: AbortSignal): Promise<Found | null>;
  /** Optional strict ambiguity-aware resolution; when omitted, Resolver.resolveStatus
   * derives ambiguity from peers > 0 and SessionFrom.Guess. */
  resolveStatus?(r: Resolver, kind: string, p: Proc, signal: AbortSignal): Promise<ResolutionResult>;
  stamp(r: Resolver, p: Proc, last: Found, out: string[]): Promise<void>;
  search(r: Resolver, s: Search, id: string, o: SessionSearchOptions): Promise<void>;
  /** Optional separate transcript file locator when the session's metadata store
   * differs from its JSONL transcript (Antigravity: conversations/<id>.db vs
   * brain/<id>/.system_generated/logs/transcript_full.jsonl or transcript.jsonl). */
  searchTranscript?(r: Resolver, s: Search, id: string): Promise<void>;
  describe(
    r: Resolver,
    id: string,
    openFile: () => Promise<{ fh: FileHandle; loc: Location }>,
    locate: () => Promise<Location>,
  ): Promise<Info>;
  subagents?(r: Resolver, loc: Location, id: string): Promise<Array<{ path: string; id: FileId }>>;
  /** Optional: the sessions the user may choose from for the agent of p
   * when its own is not known for sure (Resolver.candidates ranks and
   * bounds them); a driver without it offers none. */
  candidates?(r: Resolver, p: Proc, signal: AbortSignal): Promise<Candidate[]>;
  /** When true, a miss remembered within missTtlMs preserves its initial `at`
   * timestamp across rechecks (Codex incremental dated-dir search). */
  readonly incrementalMissSearch?: boolean;
  /** Optional cache-key suffix when extraHomes affect search results. */
  cacheKeyExtra?(extraHomes?: readonly string[]): string;
}

const claudeDriver: SessionDriver = {
  format: Format.Claude,
  resolve: (r, kind, p, signal) => resolveClaude(r, kind, p, signal),
  stamp: (r, p, last, out) => claudeStamp(r, p, last, out),
  search: (r, s, id) => searchClaude(r, s, id),
  describe: async (_r, _id, openFile) => {
    const { fh } = await openFile();
    try {
      return await claudeInfoOf(fh);
    } finally {
      await fh.close().catch(() => {});
    }
  },
  subagents: (r, loc) => claudeSubagents(r, loc),
  candidates: (r, p, signal) => claudeCandidates(r, p, signal),
};

const codexDriver: SessionDriver = {
  format: Format.Codex,
  incrementalMissSearch: true,
  cacheKeyExtra: (extraHomes) => (extraHomes?.length ? `|${extraHomes.join('\0')}` : ''),
  resolve: (r, kind, p, signal) => resolveCodex(r, kind, p, signal),
  resolveStatus: (r, kind, p, signal) => resolveCodexStatus(r, kind, p, signal),
  stamp: (r, p, last, out) => codexStamp(r, p, last, out),
  search: (r, s, id, o) => searchCodex(r, s, id, o.now, o.full, o.extraHomes),
  describe: async (_r, _id, openFile) => {
    const { fh } = await openFile();
    try {
      const m = await readMetadata(fh, LIMITS.metaLine, decodeSessionMeta);
      return m ? { cwd: m.cwd, started: m.started } : { cwd: '', started: null };
    } finally {
      await fh.close().catch(() => {});
    }
  },
  subagents: (r, loc, id) => codexSubagents(r, loc, id),
  candidates: (r, p, signal) => codexCandidates(r, p, signal),
};

const agyDriver: SessionDriver = {
  format: Format.Agy,
  resolve: (r, kind, p, signal) => resolveAgy(r, kind, p, signal),
  resolveStatus: (r, kind, p, signal) => resolveAgyStatus(r, kind, p, signal),
  stamp: (r, p, last, out) => agyStamp(r, p, last, out),
  search: (r, s, id) => searchAgy(r, s, id),
  searchTranscript: (r, s, id) => searchAgyTranscript(r, s, id),
  describe: async (r, id, _openFile, locate) => {
    const loc = await locate();
    return agyInfo(r, id, loc.file);
  },
  candidates: (r, p, signal) => agyCandidates(r, p, signal),
};

const kimiDriver: SessionDriver = {
  format: Format.Kimi,
  resolve: (r, kind, p, signal) => resolveKimi(r, kind, p, signal),
  resolveStatus: (r, kind, p, signal) => resolveKimiStatus(r, kind, p, signal),
  stamp: (r, p, last, out) => kimiStamp(r, p, last, out),
  search: (r, s, id) => searchKimi(r, s, id),
  describe: async (r, _id, _openFile, locate) => {
    const loc = await locate();
    return kimiInfo(r, loc);
  },
  subagents: (r, loc) => kimiSubagents(r, loc),
};

const grokDriver: SessionDriver = {
  format: Format.Grok,
  resolve: (r, kind, p, signal) => resolveGrok(r, kind, p, signal),
  resolveStatus: (r, kind, p, signal) => resolveGrokStatus(r, kind, p, signal),
  stamp: (r, p, last, out) => grokStamp(r, p, last, out),
  search: (r, s, id) => searchGrok(r, s, id),
  describe: async (_r, _id, openFile) => {
    const { fh, loc } = await openFile();
    try {
      return await grokInfo(fh, loc);
    } finally {
      await fh.close().catch(() => {});
    }
  },
};

const openCodeDriver: SessionDriver = {
  format: Format.OpenCode,
  resolve: (r, kind, p, signal) => resolveOpenCode(r, kind, p, signal),
  resolveStatus: (r, kind, p, signal) => resolveOpenCodeStatus(r, kind, p, signal),
  stamp: (r, p, last, out) => openCodeStamp(r, p, last, out),
  search: (r, s, id) => searchOpenCode(r, s, id),
  describe: async (r, id, _openFile, locate) => {
    const loc = await locate();
    return openCodeInfo(r, id, loc.file);
  },
};

export const SESSION_DRIVERS: ReadonlyMap<Format, SessionDriver> = new Map<Format, SessionDriver>([
  [Format.Claude, claudeDriver],
  [Format.Codex, codexDriver],
  [Format.Agy, agyDriver],
  [Format.Kimi, kimiDriver],
  [Format.Grok, grokDriver],
  [Format.OpenCode, openCodeDriver],
]);

export const driverOf = (format: Format | null): SessionDriver | undefined => (format ? SESSION_DRIVERS.get(format) : undefined);
