// A replacement shell offers the last confirmed session (recover). Only
// an explicit selection or transfer requests a command (resume). The
// versioned layout claim lets at most one attached pane submit it.
import * as L from './layout';
import { CORE_ENDED, isLive, runningProgram, type RunningProgram, type TerminalRecord } from '@workspace/terminal/protocol';
import { agentOf, confirmedAgentSession } from '../lib/machine';
import { agentKind, isSessionIdFor, resumeCommand, type SessionRef } from '@workspace/client-core/agents';
import { jsonBody } from '../lib/api';

/** How long a terminal is without its agent before the layout forgets it:
 * longer than a machine takes to go down, during which its programs end
 * before the connection does. */
export const AGENT_FORGET_MS = 30_000;

export const RESOLVE_TIMEOUT_MS = 3_000;

/** Whether a terminal ended because its core or its machine did, not its program. */
export function endedWithCore(r: TerminalRecord | undefined): boolean {
  return !!r && r.state === 'finished' && typeof r.reason === 'string' && CORE_ENDED.has(r.reason);
}

/** Whether a terminal record is a kept terminal waiting for its shell to come
 * back (lost, starting, or restarting after a reboot): never pruned from the
 * layout while the terminal core restarts it. */
export function keptWhileRestarting(r: TerminalRecord | undefined): boolean {
  if (!r || isLive(r)) return false;
  if (r.state !== 'finished') return true;
  return r.keep === true && !r.reason;
}

/** Terminals named in layout that have no record because the terminal core
 * started empty (for example after a host was powered off or disabled longer
 * than finished records are retained): restored in place rather than pruned. */
export function missingOnEmptyCore(layout: L.Layout, records: readonly TerminalRecord[]): string[] {
  if (records.length > 0) return [];
  return L.layoutTerminals(layout);
}

const resumable = (agent: unknown): agent is string => typeof agent === 'string' && !!agentKind(agent)?.resumeById?.length;

export function rememberedSession(r: TerminalRecord | undefined): string | undefined {
  return confirmedAgentSession(r)?.session;
}

function without(leaf: L.TerminalLeaf, ...fields: string[]): L.TerminalLeaf {
  const next = { ...leaf };
  for (const f of fields) delete next[f];
  return next;
}

// Never carry pending input across a shell replacement. A restart event
// also invalidates the request when a PID and creation time are reused.
const shellKey = (program: RunningProgram) => `${program.pid}/${program.started ?? ''}`;
export function withResume(layout: L.Layout, address: string, ref: SessionRef, program: RunningProgram | undefined): L.Layout {
  return L.mapTerminals(layout, (leaf) => {
    if (leaf.terminal !== address || leaf.resume !== undefined) return leaf;
    const next = { ...without(leaf, 'recover', 'agent', 'pid'), session: ref.id };
    return program ? { ...next, resume: ref.kind, resumeFor: shellKey(program) } : { ...next, recover: ref.kind };
  });
}

/** Losing detection preserves a hint for manual recovery only. A running
 * agent's identity always comes from the current terminal record. */
export function rememberAgents(
  layout: L.Layout,
  record: (address: string) => TerminalRecord | undefined,
  gone: (address: string) => boolean,
  restarted?: (address: string) => boolean,
): L.Layout {
  return L.mapTerminals(layout, (leaf) => {
    const r = record(leaf.terminal);
    const program = runningProgram(r);
    if (!program) return leaf;
    if (resumable(leaf.resume) && (leaf.resumeFor !== shellKey(program) || restarted?.(leaf.terminal))) {
      return { ...without(leaf, 'resume', 'resumeFor'), recover: leaf.resume };
    }
    if (resumable(leaf.agent) && (leaf.pid !== program.pid || restarted?.(leaf.terminal)))
      return { ...without(leaf, 'agent', 'pid', 'resume'), recover: leaf.agent };
    // A reconnect snapshot may still include the previous agent's activity
    // during the hub's redetection grace. It cannot consume the offer.
    if (
      leaf.recover &&
      r?.restored_shell &&
      !rememberedSession(r) &&
      (program.foreground === undefined || program.foreground === program.pid)
    )
      return leaf;
    const agent = agentOf(r);
    if (resumable(agent)) {
      const previous = leaf.agent ?? leaf.recover ?? leaf.resume;
      const kept = previous === undefined || previous === agent ? leaf.session : undefined;
      const session = rememberedSession(r) ?? kept;
      if (leaf.agent === agent && leaf.pid === program.pid && leaf.session === session) return leaf;
      const next: L.TerminalLeaf = { ...without(leaf, 'resume', 'resumeFor', 'recover', 'session'), agent, pid: program.pid };
      return session === undefined ? next : { ...next, session };
    }
    return leaf.agent !== undefined && gone(leaf.terminal) ? without(leaf, 'agent', 'pid', 'session') : leaf;
  });
}

export function resumeSession(layout: L.Layout, address: string): { agent: string; session: string } | undefined {
  const leaf = L.findLeaf(layout, address);
  if (!leaf || !L.isTerminalLeaf(leaf)) return undefined;
  const { resume: agent, session } = leaf;
  if (!resumable(agent) || !isSessionIdFor(agent, session)) return undefined;
  return { agent, session };
}

/** A failed confirmation returns the request to the recovery notice. */
export function takeResume(
  layout: L.Layout,
  address: string,
  confirmed?: { agent: string; session: string },
): { layout: L.Layout; command?: string } | undefined {
  const leaf = L.findLeaf(layout, address);
  if (!leaf || !L.isTerminalLeaf(leaf) || leaf.resume === undefined) return undefined;
  if (confirmed && (confirmed.agent !== leaf.resume || confirmed.session !== leaf.session)) return undefined;
  const command = confirmed && resumeCommand(confirmed.agent, confirmed.session);
  return {
    layout: L.mapTerminals(layout, (x) => {
      if (x.terminal !== address) return x;
      const next = without(x, 'resume', 'resumeFor', 'recover');
      return !command && resumable(x.resume) ? { ...next, recover: x.resume } : next;
    }),
    command,
  };
}

/** A replacement never inherits permission to type into the original program. */
export function replaceTerminal(layout: L.Layout, old: string, address: string): L.Layout {
  return L.mapTerminals(layout, (leaf) => {
    if (leaf.terminal !== old) return leaf;
    const next: L.TerminalLeaf = { ...without(leaf, 'agent', 'pid', 'before', 'resume', 'resumeFor'), terminal: address };
    if (L.isAddress(old)) next.before = old;
    const kind = leaf.agent ?? leaf.resume;
    return resumable(kind) ? { ...next, recover: kind } : next;
  });
}

/** Whether path is a directory the machine is asked about: an absolute
 * POSIX path of at most 4096 bytes without NUL (the resolve route's own
 * rule, so that a request it refuses is not made). */
function askableDirectory(path: string | undefined): path is string {
  return typeof path === 'string' && path.startsWith('/') && !path.includes('\0') && new TextEncoder().encode(path).length <= 4096;
}

/** HTTP statuses from the resolve route that may succeed on a short retry
 * (concurrency cap 429 busy when many agent panes restore at once after a
 * reboot, or brief transport/gateway errors). */
const RETRYABLE_RESOLVE = new Set([429, 502, 503, 504]);
const RESOLVE_RETRY_MS = 200;

/** Whether the machine m confirms that the agent kept the session's
 * transcript and the session ran in the directory cwd (the agents plugin's
 * resolve route). False for every other answer (another directory, no such
 * session, the plugin off, an error), a failed request, and no answer
 * within RESOLVE_TIMEOUT_MS: an answer that comes later is ignored. No
 * request is made for a session that is not a session id or an agent that
 * does not resume one by its id. Never rejects. */
export function confirmSession(m: string, agent: string, session: string, cwd: string | undefined): Promise<boolean> {
  if (!resumable(agent) || !isSessionIdFor(agent, session) || !askableDirectory(cwd)) {
    return Promise.resolve(false);
  }
  return new Promise((done) => {
    let settled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(retryTimer);
      done(ok);
    };
    const abort = new AbortController();
    const timer = setTimeout(() => {
      abort.abort();
      finish(false);
    }, RESOLVE_TIMEOUT_MS);
    const query = new URLSearchParams({ kind: agent, session, cwd });
    const url = `/api/m/${encodeURIComponent(m)}/p/agents/resolve?${query}`;
    let delay = RESOLVE_RETRY_MS;
    const attempt = () => {
      if (settled) return;
      fetch(url, { cache: 'no-store', signal: abort.signal })
        .then(async (r) => {
          if (r.ok) return finish((await jsonBody(r)).ok === true);
          if (RETRYABLE_RESOLVE.has(r.status) && !settled && !abort.signal.aborted) {
            const wait = delay;
            delay *= 2;
            retryTimer = setTimeout(attempt, wait);
            return;
          }
          finish(false);
        })
        .catch(() => finish(false));
    };
    attempt();
  });
}
