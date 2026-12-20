// Table-driven driver contract for coding agents' on-disk session detection
// and transcript location (sessions.ts). Each supported transcript format
// registers one SessionDriver entry in SESSION_DRIVERS.
import type { FileHandle } from 'node:fs/promises';
import { agyCandidates, agyInfo, agyStamp, resolveAgyStatus, searchAgy, searchAgyTranscript } from './agy.ts';
import { claudeCandidates, claudeInfoOf, claudeStamp, claudeSubagents, resolveClaudeStatus, searchClaude } from './claude.ts';
import { codexCandidates, codexStamp, codexSubagents, decodeSessionMeta, resolveCodexStatus, searchCodex } from './codex.ts';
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
import type { FileId } from '#shared/host/regular.ts';
import { readMetadata } from './files.ts';
import { grokCandidates, grokInfo, grokStamp, resolveGrokStatus, searchGrok } from './grok.ts';
import { kimiCandidates, kimiInfo, kimiStamp, kimiSubagents, resolveKimiStatus, searchKimi } from './kimi.ts';
import { openCodeCandidates, openCodeInfo, openCodeStamp, resolveOpenCodeStatus, searchOpenCode } from './opencode.ts';
import { piDriver } from './pi.ts';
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
  resolve(r: Resolver, kind: string, p: Proc, signal: AbortSignal): Promise<ResolutionResult>;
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
  resolve: resolveClaudeStatus,
  stamp: claudeStamp,
  search: searchClaude,
  describe: async (_r, _id, openFile) => {
    const { fh } = await openFile();
    try {
      return await claudeInfoOf(fh);
    } finally {
      await fh.close().catch(() => {});
    }
  },
  subagents: claudeSubagents,
  candidates: claudeCandidates,
};

const codexDriver: SessionDriver = {
  format: Format.Codex,
  incrementalMissSearch: true,
  cacheKeyExtra: (extraHomes) => (extraHomes?.length ? `|${extraHomes.join('\0')}` : ''),
  resolve: resolveCodexStatus,
  stamp: codexStamp,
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
  subagents: codexSubagents,
  candidates: codexCandidates,
};

const agyDriver: SessionDriver = {
  format: Format.Agy,
  resolve: resolveAgyStatus,
  stamp: agyStamp,
  search: searchAgy,
  searchTranscript: searchAgyTranscript,
  describe: async (r, id, _openFile, locate) => {
    const loc = await locate();
    return agyInfo(r, id, loc.file);
  },
  candidates: agyCandidates,
};

const kimiDriver: SessionDriver = {
  format: Format.Kimi,
  resolve: resolveKimiStatus,
  stamp: kimiStamp,
  candidates: kimiCandidates,
  search: searchKimi,
  describe: async (r, _id, _openFile, locate) => {
    const loc = await locate();
    return kimiInfo(r, loc);
  },
  subagents: kimiSubagents,
};

const grokDriver: SessionDriver = {
  format: Format.Grok,
  resolve: resolveGrokStatus,
  stamp: grokStamp,
  candidates: grokCandidates,
  search: searchGrok,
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
  resolve: resolveOpenCodeStatus,
  stamp: openCodeStamp,
  candidates: openCodeCandidates,
  search: searchOpenCode,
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
  [Format.Pi, piDriver],
  [Format.OpenCode, openCodeDriver],
]);

export const driverOf = (format: Format | null): SessionDriver | undefined => (format ? SESSION_DRIVERS.get(format) : undefined);
