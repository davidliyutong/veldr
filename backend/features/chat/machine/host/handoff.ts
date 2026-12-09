// Cross-agent session handoff compiler: builds a deterministic, token-budgeted
// representation of a conversation directly from persisted journal events (no
// AI summarization), stripping private agent state (reasoning, permissions,
// subagent internals, binary attachments) and producing either:
//   - structured user/assistant messages for backends that support native
//     history injection (e.g. Codex `thread/inject_items`), or
//   - attributed conversation context for backends that receive handoff text
//     on the first turn (Claude Code, ACP, and fallback Codex/Fork).
//
// Invariants:
//   1. Short conversations that fit within the token & byte budget are kept
//      completely intact (no per-turn artificial chopping).
//   2. Long conversations prioritize: latest user prompt (never truncated),
//      original user request, most recent turns, key command results (both
//      failed and recent completed executions), modified files, and latest
//      plan, with structured omission reference markers for omitted turns.
//   3. Multi-hop transfers (A -> B -> C) preserve provenance per turn so each
//      assistant turn stays attributed to the agent that actually wrote it.
export {
  DEFAULT_HANDOFF_BYTES,
  MAX_HANDOFF_BYTES,
  MIN_HANDOFF_BYTES,
  type BuildSeedOptions,
  type HandoffClarification,
  type HandoffCommandResult,
  type HandoffLineageEntry,
  type HandoffSeed,
  type HandoffSegment,
  type HandoffSelection,
  type HandoffToolAction,
  type HandoffTurn,
  type OmittedSpan,
  type OmittedTurnRef,
  type SelectHandoffOptions,
} from './handoff/types.ts';
export {
  agentTitle,
  bytesToTokenBudget,
  clampHandoffBytes,
  estimatePromptTokens,
  estimateTokens,
  formatHandoffContent,
  relPath,
  trimToBudget,
  trimUtf8End,
  trimUtf8Middle,
} from './handoff/budget.ts';
export { buildHandoffSeed, parseHandoffSeed } from './handoff/extract.ts';
export { selectHandoff } from './handoff/select.ts';
export {
  formatHandoffPrefixBlock,
  renderAttributedContext,
  renderNativeHistoryMessages,
  summarizeHandoffNotice,
} from './handoff/render.ts';
