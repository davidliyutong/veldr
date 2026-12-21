// Agent session teardown, live-agent capacity management, and journal retention
// and byte-size bounds enforcement for Host.
import * as chat from '../../../../../backend/shared/proto/chatproto/index.ts';
import type { Session } from '../../adapter.ts';
import { signalGroup, type AgentProcesses } from '../../agentproc.ts';
import { now, perr, type Chat } from '../chat.ts';
import type { HostTiming } from './runtime.ts';

/** A chat the bounds may remove, and since when it is kept. */
export interface Removable {
  c: Chat;
  archived: boolean;
  since: number;
}

/** Host state required by session teardown and journal bounds helpers. */
export interface BoundsHost {
  readonly o: HostTiming;
  readonly procs: AgentProcesses;
  readonly chats: Map<string, Chat>;
  readonly ending: Map<Session, Promise<void>>;
  readonly stopping: boolean;
  readonly fast: boolean;
  settings(): chat.ClampedHostSettings;
  liveAgents(except: Chat | null): number;
  setLastSignal(cb: (() => void) | null): void;
  forget(c: Chat): Promise<void>;
  pokeQuiet(): void;
  logf(line: string): void;
}

/** Ends a session whose start its chat no longer waited for. While the host
 * stops, it settles once the agent is gone (killed at once on a signal of the
 * terminal core): no agent outlives the host. */
export async function endLateSession(h: BoundsHost, sess: Session): Promise<void> {
  if (h.stopping && h.fast && sess.pid > 0) signalGroup(sess.pid, 'SIGKILL');
  await endAgentSession(h, sess, h.stopping);
}

/** Ends an agent session the host let go of: gracefully, within closeGrace,
 * and whatever is left of its process group is killed. With wait, it settles
 * once the agent is gone. */
export function endAgentSession(h: BoundsHost, sess: Session | null, wait: boolean): Promise<void> {
  if (!sess) return Promise.resolve();
  let p = h.ending.get(sess);
  if (!p) {
    p = (async () => {
      let gone = false;
      void sess.done.then(() => (gone = true));
      const signal = AbortSignal.timeout(h.o.closeGrace);
      let err = '';
      try {
        await sess.close(signal);
      } catch (e) {
        err = (e as Error).message;
      }
      await Promise.race([sess.done, new Promise((r) => (signal.aborted ? r(0) : signal.addEventListener('abort', r, { once: true })))]);
      if (!gone) {
        h.logf(`an agent did not end in ${h.o.closeGrace / 1000} s${err ? ` (${err})` : ''}: killed`);
        if (sess.pid > 0) signalGroup(sess.pid, 'SIGKILL');
      }
      h.ending.delete(sess);
      h.pokeQuiet();
    })();
    h.ending.set(sess, p);
  }
  return wait ? p : Promise.resolve();
}

/** Stops the agents idle the longest while more run than maxLive, counting
 * except as one that runs. False when the agents that run all work, wait or
 * start. */
export function makeLiveRoom(h: BoundsHost, except: Chat | null): boolean {
  const max = h.settings().maxLive;
  for (;;) {
    const n = h.liveAgents(except) + (except ? 1 : 0);
    if (n <= max) return true;
    let victim: Chat | null = null;
    for (const c of h.chats.values()) {
      if (c === except) continue;
      const idle = c.sess && c.r.chat.state === chat.State.Idle && c.canRetire();
      if (idle && (!victim || c.idleSince < victim.idleSince)) victim = c;
    }
    if (!victim) return false;
    h.logf(`chat ${victim.id}: its agent stopped, idle the longest of ${n}`);
    const sess = victim.stopAgent(chat.State.Sleeping);
    void endAgentSession(h, sess, false);
  }
}

/** Ends every agent as the host stops; the chats sleep. Fast, on a signal of
 * the terminal core, which kills the host a second later: every agent's
 * process group gets SIGTERM at once while the adapters end their agents, and
 * SIGKILL at the next signal or after killAfter. Otherwise the adapters have
 * closeGrace to end their agents, and what is left of them is killed. */
export async function stopAllAgents(h: BoundsHost, fast: boolean): Promise<void> {
  const sessions: Session[] = [];
  for (const c of h.chats.values()) {
    if (!c.sess && !c.starting) continue;
    const noSession = c.r.chat.sessionId === '';
    const sess = c.stopAgent(
      noSession ? chat.State.Failed : chat.State.Sleeping,
      noSession ? perr(chat.Code.Ended, 'the chat host stopped before the session existed') : undefined,
      perr(chat.Code.Ended, 'the chat host stopped'),
    );
    if (sess) sessions.push(sess);
  }
  for (const s of h.ending.keys()) if (!sessions.includes(s)) sessions.push(s);
  const killAll = () => {
    for (const s of sessions) if (s.pid > 0) signalGroup(s.pid, 'SIGKILL');
    h.procs.signal('SIGKILL');
  };
  if (!fast) {
    for (const s of sessions) void endAgentSession(h, s, false);
    await Promise.race([Promise.all([...h.ending.values()]), new Promise((r) => setTimeout(r, h.o.closeGrace + 1000))]);
    killAll();
    return;
  }
  for (const s of sessions) if (s.pid > 0) signalGroup(s.pid, 'SIGTERM');
  h.procs.signal('SIGTERM');
  const signal = AbortSignal.timeout(h.o.killAfter);
  const all = Promise.all(
    sessions.map((s) =>
      s.close(signal).then(
        () => s.done,
        () => s.done,
      ),
    ),
  );
  await Promise.race([
    all,
    new Promise((r) => signal.addEventListener('abort', r, { once: true })),
    new Promise<void>((r) => h.setLastSignal(r)),
  ]);
  // What started meanwhile goes too.
  killAll();
}

/** Makes room for one more chat within maxChats: the first removable chat
 * goes; too_many when none can. */
export async function makeRoomForChat(h: BoundsHost): Promise<chat.ChatError | undefined> {
  const max = h.settings().maxChats;
  while (h.chats.size >= max) {
    const [victim] = removableChats(h);
    if (!victim) return perr(chat.Code.TooMany, `the host keeps ${h.chats.size} chats, none closed`);
    h.logf(`chat ${victim.c.id}: removed, the first to go of ${h.chats.size} chats`);
    try {
      await h.forget(victim.c);
    } catch (e) {
      h.logf(`chat ${victim.c.id}: remove: ${(e as Error).message}`);
      return perr(chat.Code.Failed, 'the journal did not remove a chat');
    }
  }
  return undefined;
}

/** The closed chats in the order the bounds remove them: the archived ones
 * first, then the others, each the one kept the longest first. */
export function removableChats(h: BoundsHost): Removable[] {
  const out: Removable[] = [];
  for (const c of h.chats.values()) {
    if (c.r.chat.state !== chat.State.Closed || c.sess || !c.canRetire() || c.deleted) continue;
    const closed = Date.parse(c.r.chat.closed ?? '') || 0;
    const archived = Date.parse(c.r.chat.archived ?? '') || 0;
    out.push({ c, archived: archived > 0, since: Math.max(closed, archived) });
  }
  return out.sort((a, b) => {
    if (a.archived !== b.archived) return a.archived ? -1 : 1;
    if (a.since !== b.since) return a.since - b.since;
    return a.c.id < b.c.id ? -1 : a.c.id > b.c.id ? 1 : 0;
  });
}

/** Keeps the journal within the settings: closed chats past their retention
 * go, then the removable chats in their order while there are more chats than
 * maxChats or more bytes than maxTotalBytes; when none is left and the bytes
 * are still too many, the largest chats lose their oldest events. */
export async function enforceJournalBounds(h: BoundsHost): Promise<void> {
  const s = h.settings();
  const cutoff = now() - s.retentionDays * h.o.day;
  for (const v of removableChats(h)) {
    if (v.since >= cutoff) continue;
    h.logf(`chat ${v.c.id}: removed, kept closed more than ${s.retentionDays} days`);
    await h.forget(v.c);
  }
  for (;;) {
    let total = 0;
    let largest: Chat | null = null;
    for (const c of h.chats.values()) {
      total += c.r.bytes;
      if (!largest || c.r.bytes > largest.r.bytes) largest = c;
    }
    if (h.chats.size <= s.maxChats && total <= s.maxTotalBytes) return;
    const [victim] = removableChats(h);
    if (victim) {
      h.logf(`chat ${victim.c.id}: removed, the first to go (${h.chats.size} chats, ${total} bytes)`);
      await h.forget(victim.c);
      continue;
    }
    if (total <= s.maxTotalBytes || !largest) return;
    const before = largest.r.bytes;
    await largest.trim(Math.max(before - (total - s.maxTotalBytes), 0));
    if (largest.r.bytes >= before) return;
  }
}
