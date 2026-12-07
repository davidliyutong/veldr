// Choosing the session a terminal's coding agent runs when the machine
// cannot tell it for sure (docs/features/35-agent-native-view.md,
// "Choosing a session"): the sessions it offers for the terminal
// (GET /api/m/:id/p/agents/candidates), and the user's choice of one, or
// that none of them is it (POST /api/m/:id/p/agents/choose), which the
// machine keeps for the agent's process and reports in the terminal's
// record (agent_session_source "user", agent_session_status "declined").
// Both go through the client's routes (host.ts candidates, choose), else to
// its own origin.
import { answer, jsonInit, request } from '../../lib/api';
import { terminalPreviewHost } from './host';

/** Why a session is offered (agentproto's CandidateReason), best first. */
export type CandidateReason = 'open' | 'start' | 'active' | 'recent';

/** A session offered: its id, why, its directory ("~" for the home
 * directory), when it started and was last written (ms), its title or
 * first prompt. */
export interface SessionCandidate {
  id: string;
  reason: CandidateReason;
  cwd?: string;
  started?: number;
  modified?: number;
  title?: string;
}

export interface CandidatesAnswer {
  kind: string;
  candidates: SessionCandidate[];
  /** unknown_terminal (no agent followed there), gone (its process
   * ended). */
  code?: string;
}

const base = (m: string) => `/api/m/${encodeURIComponent(m)}/p/agents`;

/** The sessions machine m offers for the agent in terminal. */
export async function fetchCandidates(m: string, terminal: string, signal?: AbortSignal): Promise<CandidatesAnswer> {
  const a = terminalPreviewHost.candidates
    ? await terminalPreviewHost.candidates(m, terminal, signal)
    : await answer<CandidatesAnswer>(
        await request(`${base(m)}/candidates?${new URLSearchParams({ terminal })}`, { cache: 'no-store', signal }),
      );
  return { kind: a.kind ?? '', candidates: Array.isArray(a.candidates) ? a.candidates : [], ...(a.code ? { code: a.code } : {}) };
}

/** Tells machine m the session of the agent in terminal: session, or ""
 * for none of those offered. */
export async function chooseSession(m: string, terminal: string, session: string): Promise<{ ok: boolean; code?: string }> {
  if (terminalPreviewHost.choose) return terminalPreviewHost.choose(m, terminal, session);
  const r = await request(`${base(m)}/choose`, jsonInit('POST', { terminal, session }));
  return answer<{ ok: boolean; code?: string }>(r);
}

/** A session id as a person tells it apart: its first and last characters
 * (a UUID of version 7 begins with the time it was made, which sessions
 * made the same minute share). */
export function shortSessionId(id: string): string {
  return id.length > 16 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;
}
