// The agents feature's actions on a machine, as the machine side serves them
// (features/agents/machine):
// - resolve: whether a coding agent's session is one to resume in a directory.
// - tail: reads bounded pages of up to maxTailRefs transcripts (all supported
//   agents, including read-only SQLite for OpenCode), with optional long-poll wait.
// - candidates: the sessions the user may choose from for a terminal's agent.
// - recover: list by directory when the original program is gone.
// - choose: accept an offered session for the same observed process.
import { TERMINAL_ADDRESS } from '../../backend/shared/contracts/terminal.ts';
import { z } from '../../backend/shared/vendor/zod.ts';
import { CandidateLimits, CandidateReason, TranscriptLimits } from '../../backend/shared/contracts/agentproto.ts';
import { defineProtocol } from '../../backend/shared/contracts/protocol.ts';

/** How long a resolve may take: a search of the machine's session
 * directories for an id it does not know. */
export const RESOLVE_MS = 15_000;

/** How long a tail call (including maxTailWaitMs long-poll) may take. */
export const TAIL_MS = 45_000;

/** The machine's answer (agentproto.ResolveReply): ok, or a code
 * (not_found, bad_request, other_cwd when the session ran elsewhere). Only
 * these members reach the page (not the directory of other_cwd); an empty
 * code is left out. */
export const resolveReply = z
  .object({ ok: z.boolean().optional(), code: z.string().optional() })
  .transform((r) => ({ ok: r.ok ?? false, ...(r.code ? { code: r.code } : {}) }));
export type ResolveReply = z.output<typeof resolveReply>;

export const transcriptRefSchema = z.object({
  kind: z.string(),
  session: z.string(),
  from: z.number().int().min(0),
  back: z.boolean().optional(),
});

export const transcriptEventSchema = z.object({
  seq: z.number().int().min(0).optional(),
  t: z.string(),
  at: z.string().optional(),
  update: z.unknown().optional(),
  content: z.array(z.unknown()).optional(),
  state: z.string().optional(),
  stopReason: z.string().optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
});

export const transcriptTailSchema = z.object({
  kind: z.string(),
  session: z.string(),
  file: z.string().optional(),
  first: z.number().int().min(0),
  next: z.number().int().min(0),
  more: z.boolean().optional(),
  unknown: z.number().int().min(0).optional(),
  title: z.string().optional(),
  code: z.string().optional(),
  events: z.array(transcriptEventSchema),
});

export const tailReply = z.object({
  tails: z.array(transcriptTailSchema),
});
export type TailReplyResult = z.output<typeof tailReply>;

/** A terminal core's address as the page names a terminal. */
export const terminalAddress = z.string().regex(TERMINAL_ADDRESS);

export const sessionCandidateSchema = z.object({
  id: z.string().max(160),
  reason: z.enum(Object.values(CandidateReason) as [CandidateReason, ...CandidateReason[]]),
  cwd: z.string().max(4096).optional(),
  started: z.number().int().optional(),
  modified: z.number().int().optional(),
  title: z
    .string()
    .max(CandidateLimits.title * 2)
    .optional(),
});

/** The machine's answer to candidates: the agent's kind and its candidates,
 * or a code (unknown_terminal, gone). */
export const candidatesReply = z.object({
  generation: z.string().optional(),
  kind: z.string(),
  candidates: z.array(sessionCandidateSchema).max(CandidateLimits.max),
  code: z.string().optional(),
});
export type CandidatesReply = z.output<typeof candidatesReply>;

export const agentsProtocol = defineProtocol('agents', {
  resolve: {
    params: z.object({ kind: z.string(), session: z.string(), cwd: z.string() }),
    result: resolveReply,
    timeoutMs: RESOLVE_MS,
  },
  tail: {
    params: z.object({
      refs: z.array(transcriptRefSchema).min(1).max(TranscriptLimits.maxTailRefs),
      waitMs: z.number().int().min(0).max(TranscriptLimits.maxTailWaitMs).optional(),
    }),
    result: tailReply,
    timeoutMs: TAIL_MS,
  },
  candidates: {
    params: z.object({ terminal: terminalAddress }),
    result: candidatesReply,
    timeoutMs: RESOLVE_MS,
  },
  recover: {
    params: z.object({ kind: z.string(), cwd: z.string() }),
    result: candidatesReply,
    timeoutMs: RESOLVE_MS,
  },
  choose: {
    params: z.object({ terminal: terminalAddress, generation: z.string().min(1).max(256), session: z.string().max(160) }),
    result: resolveReply,
    timeoutMs: RESOLVE_MS,
  },
});

/** Public HTTP/protocol error codes emitted by the agents feature. */
export const ERROR_CODES = ['bad_request', 'busy'] as const;
