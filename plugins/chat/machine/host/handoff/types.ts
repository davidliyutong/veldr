// Shared types and constants for the cross-agent session handoff compiler.
import type * as chat from '../../../../../backend/shared/proto/chatproto/index.ts';

/** Default UTF-8 byte ceiling for handoff/export budgets (96 KiB -> ~24k tokens). */
export const DEFAULT_HANDOFF_BYTES = 96 << 10;
/** Minimum allowed byte budget (2 KiB). */
export const MIN_HANDOFF_BYTES = 2 << 10;
/** Maximum allowed byte budget (512 KiB). */
export const MAX_HANDOFF_BYTES = 512 << 10;

export const MAX_TOOL_DETAIL_BYTES = 384;
export const MAX_FAILED_OUTPUT_BYTES = 1200;
export const MAX_COMPLETED_OUTPUT_BYTES = 600;
export const MAX_MODIFIED_FILES = 40;
export const MAX_KEY_COMMANDS = 12;
export const MAX_OMITTED_INDEX_ITEMS = 12;
export const MIN_HISTORY_TOKENS = 384;
export const MAX_STORED_TURNS = 240;

export interface HandoffLineageEntry {
  chatId: string;
  kind: string;
  upToSeq?: number;
}

export interface HandoffToolAction {
  title: string;
  kind: string;
  status: string;
  locations: string[];
  detail: string;
  exitCode?: number;
  output?: string;
}

export interface HandoffClarification {
  question: string;
  answers: string[];
}

export interface HandoffCommandResult {
  turnIndex: number;
  chatId: string;
  agentKind: string;
  command: string;
  status: string;
  exitCode?: number;
  output: string;
}

export interface HandoffTurn {
  /** 1-based chronological turn index across the full lineage. */
  index: number;
  chatId: string;
  agentKind: string;
  seqStart: number;
  seqEnd: number;
  at?: string;
  userText: string;
  clarifications: HandoffClarification[];
  assistantText: string;
  tools: HandoffToolAction[];
  notices: string[];
}

export interface OmittedTurnRef {
  index: number;
  chatId: string;
  agentKind: string;
  seqStart: number;
  seqEnd: number;
  summary: string;
  touched: string[];
}

export interface OmittedSpan {
  fromTurn: number;
  toTurn: number;
  count: number;
  sources: Array<{ chatId: string; agentKind: string; seqStart: number; seqEnd: number }>;
  refs: OmittedTurnRef[];
}

/** Structured handoff payload persisted under `seed:<chatId>` until injected. */
export interface HandoffSeed {
  version: 1;
  title?: string;
  cwd?: string;
  targetKind?: string;
  maxBytes: number;
  maxTokens: number;
  lineage: HandoffLineageEntry[];
  /** Total turns extracted across the entire lineage before any pre-pruning. */
  totalTurns: number;
  /** Original user request (from turn 1) kept explicitly for long conversations. */
  originalRequest?: {
    turnIndex: number;
    chatId: string;
    agentKind: string;
    seq: number;
    text: string;
  };
  /** Pre-omitted middle turn references when a huge lineage exceeded storage window. */
  preOmitted: OmittedTurnRef[];
  /** Retained chronological turns available for final selection. */
  turns: HandoffTurn[];
  /** Key command results from pre-omitted turns (failed + key completed). */
  preCommandResults: HandoffCommandResult[];
  modifiedFiles: string[];
  latestPlan: string[];
  /** Legacy raw Markdown seed (for seamless upgrade compatibility). */
  legacyMarkdown?: string;
}

export interface HandoffSegment {
  chatId: string;
  kind: string;
  cwd?: string;
  upToSeq?: number;
  events: readonly chat.Event[];
}

export interface BuildSeedOptions {
  title?: string;
  cwd?: string;
  targetKind?: string;
  maxBytes?: number;
  /** Optional fallback seed from an ancestor whose journal chat was deleted. */
  fallbackSeed?: HandoffSeed;
}

export interface SelectHandoffOptions {
  /** Estimated tokens of the user's new prompt being sent right now. Deducted
   * from history budget so the latest user prompt is never truncated. */
  promptTokens?: number;
  /** Target model context window size in tokens, if known. */
  targetContextTokens?: number;
  maxTokens?: number;
  maxBytes?: number;
}

export interface HandoffSelection {
  seed: HandoffSeed;
  truncated: boolean;
  totalTurns: number;
  keptTurns: HandoffTurn[];
  omittedSpan?: OmittedSpan;
  originalRequest?: NonNullable<HandoffSeed['originalRequest']>;
  keyCommands: HandoffCommandResult[];
  modifiedFiles: string[];
  latestPlan: string[];
  lineageKinds: string[];
  effectiveTokenBudget: number;
  effectiveByteBudget: number;
  estimatedTokens: number;
}
