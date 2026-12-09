// A coding agent's session transcript as a machine reads it, parsed into
// events shaped as the Agent Client Protocol's (ACP v1) session/update
// notifications: members named as ACP's, and those every event has as an
// event log's (t, at). A transcript is named by its agent's kind and
// session id, never by a path.
import { SLUG } from '#shared/lib/brand.ts';

export const Transcript = {
  /** An ACP session update, in update. */
  Update: 'update',
  /** A prompt of the user, its ACP content blocks in content. */
  User: 'user',
  /** A turn started, ended or failed (state, stopReason). */
  Turn: 'turn',
  /** Something that is no session update (method, params). */
  Notice: 'notice',
  /** An operation on the agent's own queue of the messages typed while it
   * works (Claude Code's queue-operation lines): state is the operation
   * (QueueOp), key names the entry's text (a digest) and content is the
   * text of one the user typed (none for the program's own entries). */
  Queue: 'queue',
} as const;

/** The operations of Transcript.Queue: an entry added at the end; the
 * first entry taken as the next turn's prompt; the entry of key taken into
 * the running turn or dropped; every entry gone (put back into the input). */
export const QueueOp = { Enqueue: 'enqueue', Dequeue: 'dequeue', Remove: 'remove', Clear: 'clear' } as const;

export const Turn = { Start: 'start', End: 'end', Error: 'error' } as const;

/** The notices of a transcript and of a chat, by name (noticeMethod). */
export const Notice = {
  Compacted: 'compacted',
  Command: 'command',
  Error: 'error',
  Skipped: 'skipped',
  Model: 'model',
  // the chats' own
  Compacting: 'compacting',
  HandedOff: 'handed_off',
  Restarted: 'restarted',
  Imported: 'imported',
  UntrustedFolder: 'untrusted_folder',
  FullAccessOff: 'full_access_off',
  Forked: 'forked',
  Switched: 'switched',
  Rewound: 'rewound',
} as const;

/** The method of a notice: an ACP extension method, "_<slug>/<name>". */
export const noticeMethod = (name: string): string => `_${SLUG}/${name}`;

export const TranscriptLimits = {
  /** The most text of one event. */
  maxTextBytes: 256 << 10,
  /** The most of a tool call's output an event keeps (its start and end). */
  maxToolOutput: 32 << 10,
  /** The most events one line of a transcript makes. */
  maxLineEvents: 1 << 8,
  /** The most transcripts one tail request reads at once. */
  maxTailRefs: 8,
  /** The most bytes one transcript page returns. */
  maxTailBytes: 512 << 10,
  /** The longest wait (ms) a tail long poll may ask for. */
  maxTailWaitMs: 15_000,
} as const;

/** Encodes a transcript cursor from a line byte offset (or record index for DB-backed
 * transcripts) and an event index within that line (< 256). Uses safe integer math
 * (offsets up to 2^45 - 1 ≈ 35 TiB). */
export const transcriptSeq = (offset: number, index: number): number => offset * TranscriptLimits.maxLineEvents + index;

/** Byte offset (or DB record index) part of a transcript cursor. */
export const seqOffset = (seq: number): number => Math.floor(seq / TranscriptLimits.maxLineEvents);

/** Event index within the line at seqOffset(seq). */
export const seqIndex = (seq: number): number => seq % TranscriptLimits.maxLineEvents;

/** One event of a transcript, made from its line alone. */
export interface TranscriptEvent {
  /** Cursor of this event when returned by transcript tailing; omitted in standalone frames. */
  seq?: number;
  t: string;
  /** RFC 3339 (formatRFC3339); absent when unknown. */
  at?: string;
  update?: unknown;
  content?: unknown[];
  state?: string;
  stopReason?: string;
  method?: string;
  params?: unknown;
  /** Transcript.Queue: the digest of an entry's text, by which its removal
   * names it. */
  key?: string;
}

/** One transcript requested by a tail call. */
export interface TranscriptRef {
  kind: string;
  session: string;
  /** Starting cursor (0 for start on forward read, or EOF on back read). */
  from: number;
  /** When true, reads the page immediately before `from` (or before EOF when `from === 0`). */
  back?: boolean;
}

/** One page of a transcript returned by the machine's `tail` action. */
export interface TranscriptTail {
  kind: string;
  session: string;
  /** Opaque identity of the underlying transcript file/DB so clients reset when replaced. */
  file?: string;
  /** Cursor of the first event in `events` (or `from` when empty). */
  first: number;
  /** Cursor to resume forward reading from. */
  next: number;
  /** True when more events exist beyond this page in the requested direction. */
  more?: boolean;
  /** Count of lines or entries that could not be parsed. */
  unknown?: number;
  /** Session title derived from transcript metadata, if any. */
  title?: string;
  /** Error code when the transcript could not be read (never a path or prose). */
  code?: string;
  events: TranscriptEvent[];
}

export interface TailRequest {
  refs: TranscriptRef[];
  waitMs?: number;
}

export interface TailReply {
  tails: TranscriptTail[];
}

/** The codes of a transcript's readers. */
export const TranscriptCode = {
  NotFound: 'not_found',
  Compressed: 'compressed',
  TooLarge: 'too_large',
  BadRequest: 'bad_request',
} as const;

export interface ResolveReply {
  ok: boolean;
  code?: string;
}

export const RESOLVE_OTHER_CWD = 'other_cwd';

/** Why a session is offered for a terminal's agent (the agents feature's
 * action candidates), best first: the process holds it open (open), it was
 * made as the process started (start), written since the process started
 * (active), or an earlier session of the directory (recent). */
export const CandidateReason = { Open: 'open', Start: 'start', Active: 'active', Recent: 'recent' } as const;
export type CandidateReason = (typeof CandidateReason)[keyof typeof CandidateReason];

/** A session the user may choose as the one a terminal's agent runs: its
 * id, why it is offered, its directory (with the home directory as "~"),
 * when it started and was last written (ms), and its title or first
 * prompt (cut to CandidateLimits.title characters); what is not known is
 * left out. */
export interface SessionCandidate {
  id: string;
  reason: CandidateReason;
  cwd?: string;
  started?: number;
  modified?: number;
  title?: string;
}

export const CandidateLimits = {
  /** Candidates offered for one terminal. */
  max: 8,
  /** Characters of a candidate's title. */
  title: 120,
  /** What is read of a transcript for its first prompt. */
  headBytes: 256 << 10,
} as const;

/** The agents feature's codes for a terminal it cannot choose a session
 * for: no detect stream follows an agent with sessions there (unknown), or
 * its process is gone (gone). */
export const ChoiceCode = { Unknown: 'unknown_terminal', Gone: 'gone' } as const;

/** What a session of a coding agent used, at API prices. */
export interface SessionUsage {
  model?: string;
  input: number;
  cached: number;
  cacheWrite: number;
  output: number;
  reasoning?: number;
  requests: number;
  cost: number;
  priced: boolean;
  contextUsed?: number;
  contextSize?: number;
}
