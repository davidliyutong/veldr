// The sessions offered to the user for a terminal's agent whose own session
// is not known for sure (docs/features/35-agent-native-view.md, "Choosing
// a session"): each driver lists the root sessions of the agent's
// directory and those its process holds open (SessionDriver.candidates);
// they are ranked here (the process holds it open, made as the process
// started, nearest the start first, written since, earlier; the most
// recently written first within each), cut to CandidateLimits.max, and
// each named by its title or first prompt, read from the head of its
// transcript (CandidateLimits.headBytes). Directories under the home
// directory are written with "~". Everything is read as the user, bounded,
// and nothing is written.
import { CandidateLimits, CandidateReason, Transcript, type SessionCandidate } from '../../../backend/shared/proto/agentproto/index.ts';
import { clean, formatOf, type Candidate, type Proc } from '../../../backend/machine/agents/common.ts';
import { driverOf } from '../../../backend/machine/agents/driver.ts';
import type { Resolver } from '../../../backend/machine/agents/sessions.ts';
import { tailOneTranscript } from './transcript.ts';

/** The order of the reasons, best first. */
const RANK: Readonly<Record<string, number>> = {
  [CandidateReason.Open]: 0,
  [CandidateReason.Start]: 1,
  [CandidateReason.Active]: 2,
  [CandidateReason.Recent]: 3,
};

/** cs ranked best first and without repeated ids, at most
 * CandidateLimits.max: by reason, then those made as the process started
 * by how near its start (ms) they were made, the others by when they
 * were last written, the newest first. */
export function rankCandidates(cs: readonly Candidate[], start: number | null): Candidate[] {
  const near = (c: Candidate) => (start !== null && c.started !== null ? Math.abs(c.started - start) : Infinity);
  const sorted = [...cs].sort(
    (a, b) =>
      (RANK[a.reason] ?? 9) - (RANK[b.reason] ?? 9) ||
      (a.reason === CandidateReason.Start ? near(a) - near(b) : 0) ||
      (b.modified ?? 0) - (a.modified ?? 0) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  const ids = new Set<string>();
  const out: Candidate[] = [];
  for (const c of sorted) {
    if (ids.has(c.id)) continue;
    ids.add(c.id);
    out.push(c);
    if (out.length >= CandidateLimits.max) break;
  }
  return out;
}

/** s on one line, without repeated spaces, cut to CandidateLimits.title
 * characters (an ellipsis marks a cut). */
export function titleLine(s: string): string {
  const one = s.replace(/\s+/g, ' ').trim();
  const chars = [...one];
  return chars.length <= CandidateLimits.title ? one : `${chars.slice(0, CandidateLimits.title - 1).join('')}…`;
}

/** p with the home directory as "~". */
export function tilde(p: string, home: string): string {
  if (p === '' || home === '') return p;
  const c = clean(p);
  if (c === home) return '~';
  return c.startsWith(home + '/') ? `~${c.slice(home.length)}` : c;
}

/** The title a session's transcript gives, else its first prompt's text,
 * from the first CandidateLimits.headBytes of the transcript; "" when it
 * has neither (yet) or cannot be read. */
export async function firstPrompt(r: Resolver, kind: string, id: string, signal?: AbortSignal): Promise<string> {
  let tail;
  try {
    tail = await tailOneTranscript(r, { kind, session: id, from: 0 }, { maxBytes: CandidateLimits.headBytes, signal });
  } catch {
    return '';
  }
  if (tail.title) return titleLine(tail.title);
  for (const e of tail.events) {
    if (e.t !== Transcript.User) continue;
    const text = (e.content ?? [])
      .map((b) =>
        b && typeof b === 'object' && (b as { type?: unknown }).type === 'text' ? String((b as { text?: unknown }).text ?? '') : '',
      )
      .join(' ');
    const line = titleLine(text);
    if (line) return line;
  }
  return '';
}

/** The sessions offered for the agent of kind that p runs, ranked and
 * named (rankCandidates, firstPrompt); none for a kind whose driver lists
 * none. */
export async function sessionCandidates(r: Resolver, kind: string, p: Proc, signal: AbortSignal): Promise<SessionCandidate[]> {
  const driver = driverOf(formatOf(kind));
  if (!driver?.candidates) return [];
  const start = p.pid > 0 ? await r.startOf(p.pid) : null;
  const ranked = rankCandidates(await driver.candidates(r, p, signal), start);
  const home = r.home();
  const out: SessionCandidate[] = [];
  for (const c of ranked) {
    if (signal.aborted) break;
    const title = c.title ? titleLine(c.title) : await firstPrompt(r, kind, c.id, signal);
    out.push({
      id: c.id,
      reason: c.reason,
      ...(c.cwd ? { cwd: tilde(c.cwd, home) } : {}),
      ...(c.started !== null && Number.isFinite(c.started) ? { started: Math.trunc(c.started) } : {}),
      ...(c.modified !== null && Number.isFinite(c.modified) ? { modified: Math.trunc(c.modified) } : {}),
      ...(title ? { title } : {}),
    });
  }
  return out;
}
