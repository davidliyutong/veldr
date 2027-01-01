// The coding agents detected in a machine's terminals (op detect, feature
// 25): merged into the terminal records as agent and agent_status, with
// when the hub saw that agent and status begin (agent_status_ms) and the
// session the agent runs as (agent_session, agent_session_source; feature
// 35) while the machines resolve sessions. Each change reaches the
// subscribers of the terminal protocol as an "agent" event and /ws as an
// agent message, which notifications and sounds follow. A turn that ended
// (done) counts as seen (idle) once a client has the terminal focused, and
// that outlives the terminal core through a label. What the hub knows of
// the agents outlives their detection: only the session binding expires, and
// an agent is told gone (agent_left) only once the hub found it no more.
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { nextAgentStatus, validSessionIdFor } from '../../../backend/plugin-api/agents.ts';
import { retryDelay } from '../../../backend/plugin-api/async.ts';
import { Op, readLine, SessionFrom, SessionStatus, type DetectEvent } from '../../../backend/plugin-api/agentproto.ts';
import type { Machine } from '../../../backend/plugin-api/machines.ts';
import { closeStream } from '../../../backend/plugin-api/machines.ts';
import { otherMachine, isObject, type Rec } from './records.ts';

/** The label that keeps which turn of a terminal's program a client saw
 * end: the record's turn, when the program reports its own status (OSC
 * 7501) and still says done. That report outlives the hub: after the hub
 * or the agent starts again, a new detection reads it as a turn that just
 * ended, and the label tells that it was seen. */
export const SEEN_LABEL = 'seen';

/** What the agents need of the backend they belong to. */
export interface AgentHost {
  /** The machine's id. */
  readonly id: string;
  /** A terminal's record the clients have. */
  record(addr: string): Rec | undefined;
  /** Whether the terminal is hidden (its agent is nobody's to know). */
  isHidden(addr: string): boolean;
  /** Whether a client has a stream of the terminal with the focus. */
  focused(addr: string): boolean;
  /** Sets labels of a terminal in the background. */
  label(addr: string, labels: Record<string, string>): void;
  /** Sends a message to the subscribers of the terminal protocol. */
  broadcast(msg: object): void;
  /** Sends an agent message to /ws. */
  notify(data: object): void;
}

const SOURCES: ReadonlySet<string> = new Set(Object.values(SessionFrom).filter((s) => s !== SessionFrom.Ambiguous));

const STATUSES: ReadonlySet<string> = new Set(Object.values(SessionStatus));

/** s when it is a session_status (SessionStatus); undefined otherwise. */
const sessionStatusOf = (s: unknown): SessionStatus | undefined =>
  typeof s === 'string' && STATUSES.has(s) ? (s as SessionStatus) : undefined;

/** ev without a session that is not a session id with a known source, for
 * an agent. */
export function checkSession(ev: DetectEvent): DetectEvent {
  const out: DetectEvent = { terminal: ev.terminal, agent: ev.agent, status: ev.status };
  if (ev.agent && sessionStatusOf(ev.session_status)) {
    out.session_status = ev.session_status;
  } else if (ev.agent && validSessionIdFor(ev.agent, ev.session ?? '') && SOURCES.has(ev.session_source ?? '')) {
    out.session = ev.session;
    out.session_source = ev.session_source;
  }
  return out;
}

/** A line of a detect stream: absent and null members are empty, members
 * of the wrong type make the line, and the stream, invalid (undefined). */
export function detectEvent(v: unknown): DetectEvent | undefined {
  if (!isObject(v)) return v === null ? { terminal: '', agent: '', status: '' } : undefined;
  const s = (k: string): string | undefined =>
    v[k] === undefined || v[k] === null ? '' : typeof v[k] === 'string' ? (v[k] as string) : undefined;
  const sessionStatus = s('session_status');
  const ev = {
    terminal: s('terminal'),
    agent: s('agent'),
    status: s('status'),
    session: s('session'),
    session_source: s('session_source'),
  };
  if (sessionStatus === undefined || Object.values(ev).some((x) => x === undefined)) return undefined;
  const out: DetectEvent = ev as DetectEvent;
  const status = sessionStatusOf(sessionStatus);
  if (status) out.session_status = status;
  return out;
}

const same = (a: DetectEvent, b: DetectEvent) =>
  a.terminal === b.terminal &&
  a.agent === b.agent &&
  a.status === b.status &&
  (a.session ?? '') === (b.session ?? '') &&
  (a.session_source ?? '') === (b.session_source ?? '') &&
  (a.session_status ?? '') === (b.session_status ?? '');

/** Whether b is the agent and status of a as the hub tells them: the same,
 * or a's ended turn, seen. */
const continues = (a: DetectEvent, b: DetectEvent) =>
  a.agent === b.agent && (a.status === b.status || (a.status === 'done' && b.status === 'idle'));

function programState(t: Rec | undefined, agent: string): string | undefined {
  if (t?.state !== 'live' || !isObject(t.status)) return;
  const { app, state } = t.status;
  if (app && app !== agent) return;
  return typeof state === 'string' && state ? state : undefined;
}

/** The hub timestamps activity changes. A new session binding or a client
 * seeing an ended turn (done becoming idle) keeps the original time. */
export interface KnownAgent extends DetectEvent {
  since: number;
}

/** How long what the hub knew of the agents stands once their detection
 * ended (AgentsTiming): a new detection has redetectGraceMs to report each
 * agent again, and while the hub goes on observing the machine without one
 * (its connection or detect stream lost), agentsStaleMs pass before they
 * count as gone. */
export interface AgentsTiming {
  redetectGraceMs: number;
  agentsStaleMs: number;
}

/** The agents of one machine's terminals, by address. What the hub knows
 * of them outlives their detection: when it ends (its stream or the
 * connection lost, the hub no longer observing the machine, the machines'
 * sessions switched) nobody is told anything, and the next detection
 * confirms each agent, or changes it, as news only when it differs (an
 * agent whose screen it has not read yet, unknown, settles nothing). An
 * agent it does not report within the grace, or one the hub cannot
 * observe for agentsStaleMs while it tries, is gone: only then are the
 * clients told so, an agent message with agent_left. */
export class Agents {
  private readonly byTerminal = new Map<string, KnownAgent>();
  /** The terminals whose agent is known from a detection that ended, until
   * a new one reports it. */
  private readonly unconfirmed = new Set<string>();
  /** What a new detection said of an unconfirmed terminal that settles
   * nothing yet (an agent whose screen it has not read): applied if nothing
   * better comes within the grace. */
  private readonly pending = new Map<string, DetectEvent>();
  private grace: ReturnType<typeof setTimeout> | undefined;
  private stale: ReturnType<typeof setTimeout> | undefined;
  private readonly host: AgentHost;
  private readonly now: () => number;
  private readonly timing: AgentsTiming;

  constructor(host: AgentHost, o: { now?: () => number; timing?: Partial<AgentsTiming> } = {}) {
    this.host = host;
    this.now = o.now ?? Date.now;
    this.timing = { redetectGraceMs: 10_000, agentsStaleMs: 60_000, ...o.timing };
  }

  get(addr: string): KnownAgent | undefined {
    return this.byTerminal.get(addr);
  }

  get size(): number {
    return this.byTerminal.size;
  }

  /** Whether terminal addr's agent waits for a new detection to report it. */
  isUnconfirmed(addr: string): boolean {
    return this.unconfirmed.has(addr);
  }

  /** Forgets a terminal's agent, telling nobody (it became hidden). */
  forget(addr: string): void {
    this.byTerminal.delete(addr);
    this.unconfirmed.delete(addr);
    this.pending.delete(addr);
  }

  /** The agents now, by terminal. */
  entries(): Map<string, KnownAgent> {
    return new Map(this.byTerminal);
  }

  /** The detection of the machine's agents ended: what is known of each
   * keeps its status but loses its session binding. While the hub goes on
   * observing the machine (observing: the connection or the detect stream
   * was lost, the sessions switched), the agents not confirmed within
   * agentsStaleMs of the first such end are gone; when it stopped observing
   * (no client and nothing of the hub follows the machine, the hub stops),
   * they wait for the next detection. */
  suspend(observing: boolean): void {
    clearTimeout(this.grace);
    this.grace = undefined;
    this.pending.clear();
    for (const [addr, prev] of this.byTerminal) {
      this.unconfirmed.add(addr);
      if (!prev.session && !prev.session_status) continue;
      // Status survives the observation gap. Write authority does not.
      const next: KnownAgent = { terminal: addr, agent: prev.agent, status: prev.status, since: prev.since };
      this.byTerminal.set(addr, next);
      this.writeRecord(addr);
      this.host.broadcast(this.message(next));
    }
    if (!observing) {
      clearTimeout(this.stale);
      this.stale = undefined;
      return;
    }
    if (this.unconfirmed.size > 0 && this.stale === undefined) this.stale = setTimeout(() => this.expire(), this.timing.agentsStaleMs);
  }

  /** A detect stream opened: the agents it does not report within
   * redetectGraceMs are gone. */
  resume(): void {
    clearTimeout(this.grace);
    this.grace = this.unconfirmed.size > 0 ? setTimeout(() => this.expire(), this.timing.redetectGraceMs) : undefined;
  }

  /** Settles the unconfirmed agents: with what the new detection said of
   * them, or as gone. */
  private expire(): void {
    clearTimeout(this.grace);
    clearTimeout(this.stale);
    this.grace = this.stale = undefined;
    const left = [...this.unconfirmed];
    const said = new Map(this.pending);
    this.unconfirmed.clear();
    this.pending.clear();
    for (const addr of left) this.applyDetected(said.get(addr) ?? { terminal: addr, agent: '', status: '' });
  }

  /** Records a terminal's agent, status and session (DetectEvent with no
   * agent: none runs there) and tells the clients. */
  apply(ev: DetectEvent): void {
    this.applyDetected(ev);
  }

  /** apply for an event of a detect stream. An agent known from a
   * detection that ended is the same agent while the new one has not read
   * its screen (unknown), and keeps its ended turn, seen (idle) or not
   * (done), when the new one reports the other: the hub cannot tell a turn
   * that ended while it did not observe from the one it told of. The
   * machine changes an agent's session in an event of its own, which
   * carries the status it already reported: such an event changes only the
   * record's session and reaches only the terminal protocol's subscribers,
   * as no news. */
  applyDetected(raw: DetectEvent): void {
    const ev = checkSession(raw);
    const h = this.host;
    if (h.isHidden(ev.terminal) || otherMachine(ev.terminal)) {
      // What runs in a hidden terminal, or on another machine of the
      // terminal core, is not the clients' to know.
      this.forget(ev.terminal);
      return;
    }
    const prev = this.byTerminal.get(ev.terminal);
    // The terminal subscription and detect stream can arrive in either order.
    // Once identified, a reporting program's activity follows the ordered
    // terminal stream. Detection still owns identity and session changes.
    const state = ev.agent && programState(h.record(ev.terminal), ev.agent);
    if (state) ev.status = prev?.agent === ev.agent ? prev.status : nextAgentStatus(undefined, state);
    if (this.unconfirmed.has(ev.terminal)) {
      if (prev && ev.agent === prev.agent && ev.status === 'unknown' && prev.status !== 'unknown') {
        this.pending.set(ev.terminal, ev);
        return;
      }
      this.unconfirmed.delete(ev.terminal);
      this.pending.delete(ev.terminal);
      if (this.unconfirmed.size === 0) {
        clearTimeout(this.grace);
        clearTimeout(this.stale);
        this.grace = this.stale = undefined;
      }
      if (
        prev &&
        ev.agent === prev.agent &&
        ((prev.status === 'done' && ev.status === 'idle') || (prev.status === 'idle' && ev.status === 'done'))
      )
        ev.status = prev.status;
    }
    this.commit(ev, prev);
  }

  private commit(ev: DetectEvent, prev: KnownAgent | undefined): void {
    const h = this.host;
    const sessionChanged =
      !!prev &&
      prev.agent === ev.agent &&
      ((prev.session ?? '') !== (ev.session ?? '') ||
        (prev.session_source ?? '') !== (ev.session_source ?? '') ||
        (prev.session_status ?? '') !== (ev.session_status ?? ''));
    const sameOrSeenStatus = !!prev && (ev.status === prev.status || (prev.status === 'idle' && ev.status === 'done'));
    if (!ev.agent) {
      if (!prev) return;
      this.byTerminal.delete(ev.terminal);
    } else if (sessionChanged && sameOrSeenStatus) {
      // Session-only update (or already-seen done carried on a session change):
      // keep the hub's status and its time, and notify only terminal
      // subscribers.
      const next: KnownAgent = { ...prev };
      delete next.session;
      delete next.session_source;
      delete next.session_status;
      if (ev.session) Object.assign(next, { session: ev.session, session_source: ev.session_source });
      else if (ev.session_status) next.session_status = ev.session_status;
      this.byTerminal.set(ev.terminal, next);
      this.writeRecord(ev.terminal);
      h.broadcast(this.message(next));
      return;
    } else {
      // A snapshot can contain a turn a client already saw before reconnecting.
      const completed = ev.status === 'done';
      if (completed && (h.focused(ev.terminal) || this.seenBefore(ev.terminal))) ev.status = 'idle';
      if (prev && same(prev, ev)) {
        if (completed) this.keepSeen(ev.terminal);
        return this.writeRecord(ev.terminal);
      }
      // The agent's status began when the hub knew it began: an ended turn
      // seen, or the status found again, keeps it. Else the agent or its
      // status changed now.
      const since = prev && continues(prev, ev) ? prev.since : this.now();
      this.byTerminal.set(ev.terminal, { ...ev, since });
      this.keepSeen(ev.terminal);
    }
    this.writeRecord(ev.terminal);
    this.notify(this.byTerminal.get(ev.terminal) ?? ev);
  }

  /** Marks a terminal's ended turn seen (a client focused it): done
   * becomes idle. */
  seen(addr: string): void {
    const ev = this.byTerminal.get(addr);
    if (!ev || ev.status !== 'done') return;
    const next = { ...ev, status: 'idle' };
    this.byTerminal.set(addr, next);
    this.writeRecord(addr);
    this.keepSeen(addr);
    this.notify(next);
  }

  /** The turn whose end terminal addr's program reports (its own status is
   * done); "" when it reports no done. */
  private reportedDone(addr: string): string {
    const t = this.host.record(addr);
    if (t?.reported !== true) return '';
    if (!isObject(t.status) || t.status.state !== 'done') return '';
    const turn = typeof t.turn === 'number' && t.turn > 0 ? t.turn : 0;
    return BigInt(Math.trunc(turn)).toString();
  }

  /** Whether the done terminal addr's program reports is the turn a client
   * saw (SEEN_LABEL). */
  private seenBefore(addr: string): boolean {
    const turn = this.reportedDone(addr);
    const labels = this.host.record(addr)?.labels;
    return turn !== '' && isObject(labels) && labels[SEEN_LABEL] === turn;
  }

  /** Labels terminal addr with the turn its program reports as done while
   * the clients hold that turn seen (its agent idle), so the core still
   * knows after it starts again. The core's own event of the new label
   * follows. */
  keepSeen(addr: string): void {
    const ev = this.byTerminal.get(addr);
    const turn = this.reportedDone(addr);
    if (!ev || ev.status !== 'idle' || turn === '' || this.seenBefore(addr)) return;
    this.host.label(addr, { [SEEN_LABEL]: turn });
  }

  /** A fresh report can change activity during a detection gap, but cannot
   * confirm the agent or restore its session. Snapshots use the same path. */
  merge(addr: string): void {
    const prev = this.byTerminal.get(addr);
    const state = prev && programState(this.host.record(addr), prev.agent);
    if (prev && state) return this.commit({ ...prev, status: nextAgentStatus(prev.status, state) }, prev);
    this.writeRecord(addr);
  }

  private writeRecord(addr: string): void {
    const t = this.host.record(addr);
    if (!t) return;
    const ev = this.byTerminal.get(addr);
    if (ev) Object.assign(t, { agent: ev.agent, agent_status: ev.status, agent_status_ms: ev.since });
    else {
      delete t.agent;
      delete t.agent_status;
      delete t.agent_status_ms;
    }
    if (ev?.session) {
      Object.assign(t, { agent_session: ev.session, agent_session_source: ev.session_source });
      delete t.agent_session_status;
    } else {
      delete t.agent_session;
      delete t.agent_session_source;
      if (ev?.session_status) t.agent_session_status = ev.session_status;
      else delete t.agent_session_status;
    }
  }

  /** The terminal protocol's event of a terminal's agent: every member is
   * there, null when unknown, so that a client that merges the event into
   * its record loses a session that ended. */
  message(ev: DetectEvent & { since?: number }): object {
    const data = {
      agent: null as string | null,
      agent_status: null as string | null,
      agent_status_ms: null as number | null,
      agent_session: null as string | null,
      agent_session_source: null as string | null,
      agent_session_status: null as string | null,
    };
    if (ev.agent) {
      data.agent = ev.agent;
      data.agent_status = ev.status;
      data.agent_status_ms = ev.since ?? null;
      if (ev.session) {
        data.agent_session = ev.session;
        data.agent_session_source = ev.session_source ?? '';
      } else if (ev.session_status) {
        data.agent_session_status = ev.session_status;
      }
    }
    return { t: 'event', m: this.host.id, type: 'agent', terminal: ev.terminal, data };
  }

  /** The agent event of a terminal that has an agent, for a record the
   * core replaced: clients get the agent again right behind. */
  again(addr: string): object | null {
    const ev = this.byTerminal.get(addr);
    return ev ? this.message(ev) : null;
  }

  /** Sends a terminal's agent change to the subscribers and to /ws. An
   * agent that is gone (none runs there, its terminal ended, or the hub
   * found it no more) is told with agent_left: a client of an earlier hub,
   * which also cleared the agents when it stopped observing the machine,
   * gets none, and takes its null as no more than that. */
  private notify(ev: DetectEvent & { since?: number }): void {
    const agent = ev.agent || null;
    const status = ev.agent ? ev.status : null;
    this.host.broadcast(this.message(ev));
    const title = this.host.record(ev.terminal)?.title;
    this.host.notify({
      agent,
      agent_status: status,
      agent_status_ms: ev.agent ? (ev.since ?? null) : null,
      display_agent: agent,
      terminal: ev.terminal,
      title: typeof title === 'string' ? title : '',
      ...(ev.agent ? {} : { agent_left: true }),
    });
  }
}

export interface DetectTiming {
  /** The first wait before a failed detect stream is opened again. */
  detectRetryMs: number;
  /** The longest base delay for repeated detect stream failures. */
  detectRetryMaxMs: number;
  /** A connection that lasted this long resets the retry delay. */
  stableMs: number;
}

/** Follows the coding agents in the machine's terminals through its agent
 * (op detect) until signal ends, opening the stream again with backoff
 * when it fails, and at once when the agents plugin is switched, which
 * makes the machine detect every agent again. Each stream that opens has
 * the agents known before reported again (Agents.resume); one that ends
 * while signal goes on leaves them as they were, unconfirmed
 * (Agents.suspend), so that the agents found again tell nothing they told
 * already, and nothing is told meanwhile. The end of signal (the
 * connection's) is the backend's to tell the agents. current() tells
 * whether the agents are still this connection's, so that a late end
 * changes nothing of the next one. */
export async function followAgents(
  m: Machine,
  agents: Agents,
  o: {
    sessions: () => boolean;
    onSessionsChange: (changed: () => void) => () => void;
    signal: AbortSignal;
    current: () => boolean;
    timing: DetectTiming;
  },
): Promise<void> {
  const { signal, timing } = o;
  let retry = timing.detectRetryMs;
  while (!signal.aborted) {
    const sessions = o.sessions();
    const change = new AbortController();
    const attempt = AbortSignal.any([signal, change.signal]);
    const unsubscribe = o.onSessionsChange(() => {
      if (o.sessions() !== sessions) change.abort();
    });
    try {
      if (!sessions) {
        // Only the registered observer supplies the machine's Detect op.
        if (!attempt.aborted) await once(attempt, 'abort');
        continue;
      }
      let openedAt: number | undefined;
      try {
        const { conn } = await m.open({ op: Op.Detect, sessions }, { signal: attempt });
        openedAt = performance.now();
        if (o.current() && !attempt.aborted) agents.resume();
        const end = () => conn.stream.destroy();
        attempt.addEventListener('abort', end, { once: true });
        if (attempt.aborted) end();
        try {
          while (!attempt.aborted) {
            const ev = detectEvent(await readLine<unknown>(conn.reader));
            if (!ev || attempt.aborted) break;
            if (o.current()) agents.applyDetected(ev);
          }
        } finally {
          attempt.removeEventListener('abort', end);
          conn.reader.release();
          closeStream(conn.stream);
        }
      } catch {
        // The stream ended or could not open.
      }
      // What the stream said stands until a new one says it again.
      if (!signal.aborted && o.current()) agents.suspend(true);
      if (change.signal.aborted || (openedAt !== undefined && performance.now() - openedAt >= timing.stableMs)) {
        retry = timing.detectRetryMs;
      }
      if (!attempt.aborted) {
        await delay(retryDelay(retry), undefined, { signal: attempt }).catch(() => {});
        retry = change.signal.aborted ? timing.detectRetryMs : Math.min(retry * 2, timing.detectRetryMaxMs);
      }
    } finally {
      unsubscribe();
    }
  }
}
