// @state usage-sessions | Machine, agent kind and session or terminal | access change, idle or new observation | ask the machine for a current session | abort superseded slots and timers | Session log on the machine
// The numbers of the coding agent's session in the focused terminal, for
// the status bar (SessionItem.tsx): read from the agent's machine (GET
// /api/m/{id}/p/usage/session) when the focused pane or its session
// changes, every 30 seconds while the agent is in a turn (working, or
// blocked on a question between its work) and once when it turns done or
// idle; a session is read at most once in 10 seconds, and never from a
// hidden page (the read is owed until the page shows again). A read is
// given up after SESSION_TIMEOUT_MS, and the one when the agent stopped is
// tried once more SESSION_RETRY_MS after it failed: nothing else reads the
// session until its agent works again. The answers are kept per machine,
// agent kind and session (useUsage.sessions), so that a pane focused again
// shows its last numbers at once. A session without a transcript yet
// (not_found) is read again at its agent's next status change, one whose
// sessions are not priced (bad_request) not again.
import { useEffect, useRef } from 'react';
import type { AgentStatus } from '@host/machine';
import type { PluginContext } from '@host/services';
import { onReconnect } from '@host/reconnect';
import { isPageVisible, onVisibilityChange, startVisiblePolling } from '@workspace/ui/scheduler';
import { sessionUsageOf } from './model';
import { useAccess } from '@host/access';
import { usageActive, useUsage, type SessionEntry } from './state';

/** A coding agent's session the status bar shows. */
export interface SessionTarget {
  m: string;
  /** The agent's kind (a detector id, agentkinds). */
  kind: string;
  /** Its session id (isSessionId), when known. */
  session?: string;
  /** Its working directory, for agents matched by cwd. */
  cwd?: string;
  /** The foreground process id (used on the machine to bound cwd matches). */
  pid?: number;
  /** The terminal address (disambiguates cached cwd entries). */
  terminal?: string;
  status?: AgentStatus;
}

/** The least time between two reads of a session (ms). */
export const SESSION_MIN_GAP = 10_000;

/** How often the session of an agent that works is read (ms). */
export const SESSION_WORKING_EVERY = 30_000;

/** How many sessions' numbers the page keeps. */
export const SESSION_KEEP = 64;

/** How long a read waits for the machine's answer (ms). */
export const SESSION_TIMEOUT_MS = 15_000;

/** How long after a final read failed it is tried again, once (ms). */
export const SESSION_RETRY_MS = 10_000;

/** Initial delay before rechecking a focused session whose transcript was not
 * found yet while its agent stays idle/unknown (ms). */
export const SESSION_NOT_FOUND_RECHECK_MS = 15_000;

/** Maximum backoff delay between idle not_found rechecks (ms). */
export const SESSION_NOT_FOUND_MAX_MS = 5 * 60_000;

/** Maximum idle not_found recheck attempts before stopping until a status change. */
export const SESSION_NOT_FOUND_MAX_RETRIES = 6;

/** The key of a session in useUsage.sessions. */
export const sessionKey = (m: string, kind: string, session: string): string => JSON.stringify([m, kind, session]);

/** The key of a SessionTarget (by session id when known, else cwd + stable terminal). */
export const targetKey = (t: Pick<SessionTarget, 'm' | 'kind' | 'session' | 'cwd' | 'pid' | 'terminal'>): string =>
  t.session ? sessionKey(t.m, t.kind, t.session) : JSON.stringify([t.m, t.kind, 'cwd', t.cwd ?? '', t.terminal ?? t.pid ?? null]);

type Intent = 'poll' | 'final' | 'retry';
type Reading = { kind: 'reading'; at: number; controller: AbortController; timer: ReturnType<typeof setTimeout>; follow?: SessionTarget };
type Slot =
  | { kind: 'idle'; at: number }
  | { kind: 'hidden'; at: number; intent: 'final' | 'retry' }
  | { kind: 'waiting'; at: number; timer: ReturnType<typeof setTimeout> }
  | Reading;

const slots = new Map<string, Slot>();

// Retire the timer with the state that owns it. The reading object is also
// the identity of the request, including while its response body is pending.
function transition(key: string, next: Slot) {
  const previous = slots.get(key);
  if (previous?.kind === 'waiting' || previous?.kind === 'reading') clearTimeout(previous.timer);
  slots.set(key, next);
  if (slots.size <= SESSION_KEEP) return;
  for (const [id, slot] of slots) {
    if (slots.size <= SESSION_KEEP) break;
    if (id !== key && slot.kind === 'idle') slots.delete(id);
  }
}

/** Keeps an entry, and at most SESSION_KEEP of them: the oldest go. */
function put(key: string, e: SessionEntry) {
  useUsage.setState((s) => {
    const next = { ...s.sessions, [key]: e };
    const keys = Object.keys(next);
    if (keys.length > SESSION_KEEP) {
      keys.sort((a, b) => next[a].at - next[b].at);
      for (const k of keys.slice(0, keys.length - SESSION_KEEP)) delete next[k];
    }
    return { sessions: next };
  });
}

async function load(t: SessionTarget, signal: AbortSignal): Promise<SessionEntry | undefined> {
  const q = new URLSearchParams({ kind: t.kind });
  if (t.session) q.set('session', t.session);
  if (t.cwd) q.set('cwd', t.cwd);
  if (t.pid) q.set('pid', String(t.pid));
  try {
    const r = await fetch(`/api/m/${encodeURIComponent(t.m)}/p/usage/session?${q}`, { signal });
    if (signal.aborted) return;
    const j: unknown = await r.json();
    if (signal.aborted) return;
    if (r.ok) {
      const usage = sessionUsageOf(j);
      return usage ? { usage, at: Date.now() } : undefined;
    }
    const code = j && typeof j === 'object' && 'error' in j ? j.error : undefined;
    if (code === 'not_found' || code === 'provider_off' || code === 'bad_request') return { code, status: t.status, at: Date.now() };
  } catch {
    // Keep the last observation when the machine cannot answer.
  }
}

function requestSession(t: SessionTarget, intent: Intent = 'poll') {
  if (!usageActive()) return;
  const key = targetKey(t);
  const slot = slots.get(key);
  const at = slot?.at ?? 0;
  const visible = isPageVisible();
  if (slot?.kind === 'reading') {
    if (intent === 'final' || !visible) slot.follow = t;
    return;
  }
  if (slot?.kind === 'hidden' && intent === 'poll') intent = slot.intent;
  if (!visible) {
    transition(key, { kind: 'hidden', at, intent: intent === 'retry' ? 'retry' : 'final' });
    return;
  }
  const wait = at + SESSION_MIN_GAP - Date.now();
  if (wait > 0) {
    if (intent !== 'poll') transition(key, { kind: 'waiting', at, timer: setTimeout(() => requestSession(t, intent), wait) });
    return;
  }

  const controller = new AbortController();
  const prices = useUsage.getState().priceEpoch;
  const reading: Reading = {
    kind: 'reading',
    at: Date.now(),
    controller,
    timer: setTimeout(() => {
      finish(undefined);
      controller.abort();
    }, SESSION_TIMEOUT_MS),
  };
  transition(key, reading);
  void load(t, controller.signal).then(finish);

  function finish(entry: SessionEntry | undefined) {
    if (slots.get(key) !== reading) return;
    if (prices !== useUsage.getState().priceEpoch) return transition(key, { kind: 'idle', at: 0 });
    const { at, follow } = reading;
    if (!entry && intent === 'final' && !follow) {
      transition(key, { kind: 'waiting', at, timer: setTimeout(() => requestSession(t, 'retry'), SESSION_RETRY_MS) });
      return;
    }
    transition(key, { kind: 'idle', at });
    if (entry) put(key, entry);
    if (follow && !unpriced(key)) requestSession(follow, 'final');
  }
}

// A cancelled read never establishes a minimum gap for a rapid return.
function abortSessionRead(key: string) {
  const slot = slots.get(key);
  if (!slot || slot.kind === 'idle') return;
  transition(key, { kind: 'idle', at: slot.kind === 'reading' ? 0 : slot.at });
  if (slot.kind === 'reading') slot.controller.abort();
}

export function resetSessionReads() {
  for (const key of slots.keys()) abortSessionRead(key);
  slots.clear();
}

export function bindSessionReads(ctx: PluginContext) {
  ctx.onDeactivate(resetSessionReads);
  ctx.onDeactivate(useAccess.subscribe(resetSessionReads));
  ctx.onDeactivate(
    useUsage.subscribe((next, prev) => {
      if (next.priceEpoch !== prev.priceEpoch) resetSessionReads();
    }),
  );

  // A new connection can reach a replacement node. Retain past observations
  // while it answers, but discard old misses and unsupported-kind decisions.
  ctx.onDeactivate(
    onReconnect(() => {
      resetSessionReads();
      useUsage.setState((s) => ({ sessions: Object.fromEntries(Object.entries(s.sessions).filter(([, entry]) => entry.usage)) }));
    }),
  );
}

/** Whether the machine said the session's agent is one whose sessions are
 * not priced: it is not asked again. */
const unpriced = (key: string) => useUsage.getState().sessions[key]?.code === 'bad_request';

/** Keeps the numbers of session t current while the status bar shows it,
 * as the module's comment says. */
export function useSessionReads(t: SessionTarget | undefined) {
  const key = t ? targetKey(t) : undefined;
  const status = t?.status;
  const latest = useRef(t);
  latest.current = t;
  const access = useAccess();
  const priceEpoch = useUsage((s) => s.priceEpoch);
  useEffect(
    () =>
      onReconnect(() => {
        if (latest.current) requestSession(latest.current);
      }),
    [],
  );
  const seen = useRef<{
    key?: string;
    status?: AgentStatus;
    priceEpoch?: number;
  }>({});
  // Abort any in-flight read when switching away from a pane/session so rapid
  // terminal switches do not pile up against MAX_SESSION_READS on the hub.
  useEffect(() => {
    if (!key) return;
    return () => {
      abortSessionRead(key);
      seen.current = {};
    };
  }, [key, access]);
  // The focused session, and its agent's status.
  useEffect(() => {
    const before = seen.current;
    seen.current = { key, status, priceEpoch };
    const cur = latest.current;
    if (!cur || !key || unpriced(key)) return;
    const e = useUsage.getState().sessions[key];
    if (before.key === key && before.priceEpoch !== priceEpoch) {
      abortSessionRead(key);
      requestSession(cur, 'final');
    } else if (before.key !== key) {
      // Another pane or session: its numbers, unless the machine recently had
      // none and its agent did nothing since.
      const freshMiss = e?.code === 'not_found' && e.status === status && Date.now() - e.at < SESSION_NOT_FOUND_RECHECK_MS;
      if (!freshMiss) requestSession(cur);
    } else if (before.status !== status) {
      if (status === 'done' || status === 'idle') requestSession(cur, 'final');
      else if (e?.code) requestSession(cur);
    }
  }, [key, status, priceEpoch, access]);
  // While the agent is in a turn: working, or blocked on a question
  // between its work, which an agent may alternate faster than the reads
  // come. A tick reads when it worked since the last one, so that one
  // blocked for long is not read again and again.
  const inTurn = status === 'working' || status === 'blocked';
  const notFound = useUsage((s) => (key ? s.sessions[key]?.code === 'not_found' : false));
  const worked = useRef(false);
  useEffect(() => {
    if (status === 'working') worked.current = true;
  }, [status]);
  useEffect(() => {
    if (!key || !inTurn) return;
    worked.current = latest.current?.status === 'working';
    return startVisiblePolling(
      SESSION_WORKING_EVERY,
      () => {
        const cur = latest.current;
        const working = cur?.status === 'working';
        if (!cur || (!working && !worked.current) || unpriced(key)) return;
        worked.current = working;
        requestSession(cur);
      },
      { maxBackoffMs: SESSION_WORKING_EVERY, immediate: false, runOnShow: true },
    );
  }, [key, inTurn]);
  // A focused terminal whose transcript was not written yet: re-check with
  // exponential backoff up to SESSION_NOT_FOUND_MAX_MS and stop after
  // SESSION_NOT_FOUND_MAX_RETRIES so an idle terminal without a transcript
  // never polls forever; pauses completely while the page is hidden.
  useEffect(() => {
    if (!key || !notFound || inTurn) return;
    let retries = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = (visible: boolean) => {
      clearTimeout(timer);
      if (!visible || retries >= SESSION_NOT_FOUND_MAX_RETRIES) return;
      const delay = Math.min(SESSION_NOT_FOUND_RECHECK_MS * 2 ** retries, SESSION_NOT_FOUND_MAX_MS);
      timer = setTimeout(() => {
        const cur = latest.current;
        if (!cur || !isPageVisible() || unpriced(key)) return;
        retries++;
        schedule(true);
        requestSession(cur);
      }, delay);
    };
    schedule(isPageVisible());
    const off = onVisibilityChange(schedule);
    return () => {
      off();
      clearTimeout(timer);
    };
  }, [key, notFound, inTurn, status]);
  // A read owed while the page was hidden.
  useEffect(() => {
    if (!key) return;
    return onVisibilityChange((vis) => {
      const cur = latest.current;
      if (vis && cur && slots.get(key)?.kind === 'hidden' && !unpriced(key)) requestSession(cur);
    });
  }, [key]);
}
