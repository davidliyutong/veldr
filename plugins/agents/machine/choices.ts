// The users' choices of the session a terminal's agent runs
// (docs/features/35-agent-native-view.md, "Choosing a session"), shared on
// a node by the agents feature's actions (candidates, choose) and its
// detect streams: which agent and process the detect streams follow in
// each terminal (follow), and the session a user chose for one of them,
// or that none of the offered ones is it (an empty session). A detector
// takes a choice over its heuristics (start, recent, ambiguous) until the
// process ends or changes, its own process names a session (pid, fd), or a session of the directory starts that was not there when
// the choice was made (detector.ts). Only the node's memory holds them,
// bounded; a node that starts again asks again.
import type { Proc } from '../../../backend/machine/agents/sessions.ts';

export function sameProc(
  a: (Pick<Proc, 'pid' | 'cwd'> & { argv: readonly string[] | null }) | null,
  b: (Pick<Proc, 'pid' | 'cwd'> & { argv: readonly string[] | null }) | null,
): boolean {
  if (!a || !b) return a === b;
  const x = a.argv ?? [],
    y = b.argv ?? [];
  return a.pid === b.pid && a.cwd === b.cwd && x.length === y.length && x.every((v, i) => v === y[i]);
}

/** An agent a detect stream follows in a terminal. */
export interface Followed {
  kind: string;
  proc: Proc;
  recommended?: string;
  listing?: { generation: string; start: number; ids: Set<string> };
}

/** A user's choice for the agent of kind that process pid (started at
 * start, ms) runs in a terminal: session, or "" for none of the offered
 * ones. known: the sessions of the directory the detector saw first after
 * the choice (its baseline); a session outside it is one started since. */
export interface Choice {
  kind: string;
  pid: number;
  start: number | null;
  session: string;
  at: number;
  known?: Set<string>;
}

export const CHOICE_LIMITS = {
  /** Terminals followed. */
  terminals: 4096,
  /** Choices kept. */
  choices: 1024,
} as const;

/** Map.set that drops the oldest entry once the map holds max. */
function setBounded<V>(m: Map<string, V>, key: string, v: V, max: number): void {
  m.delete(key);
  if (m.size >= max) m.delete(m.keys().next().value!);
  m.set(key, v);
}

export class SessionChoices {
  private readonly followed = new Map<string, Followed>();
  private readonly choices = new Map<string, Choice>();
  private readonly listeners = new Set<(terminal: string) => void>();

  /** A detect stream follows the agent of kind that proc runs in
   * terminal. */
  follow(terminal: string, kind: string, proc: Proc): void {
    const prev = this.followed.get(terminal);
    if (prev && prev.kind === kind && sameProc(prev.proc, proc)) return;
    this.drop(terminal);
    setBounded(this.followed, terminal, { kind, proc: { pid: proc.pid, argv: [...proc.argv], cwd: proc.cwd } }, CHOICE_LIMITS.terminals);
  }

  /** The agent in terminal is gone: it is no longer followed, and the
   * choice made for it ends. */
  unfollow(terminal: string): void {
    this.followed.delete(terminal);
    this.drop(terminal);
  }

  /** The agent a detect stream follows in terminal, as last seen. */
  following(terminal: string): Followed | undefined {
    return this.followed.get(terminal);
  }

  /** Records a user's choice for terminal and tells the detectors. */
  choose(terminal: string, c: Choice): void {
    setBounded(this.choices, terminal, c, CHOICE_LIMITS.choices);
    this.tell(terminal);
  }

  choice(terminal: string): Choice | undefined {
    return this.choices.get(terminal);
  }

  /** Ends terminal's choice (only c, when given: not one made since) and
   * tells the detectors. */
  drop(terminal: string, c?: Choice): void {
    const now = this.choices.get(terminal);
    if (!now || (c && now !== c)) return;
    this.choices.delete(terminal);
    this.tell(terminal);
  }

  /** Calls fn with the terminal of each choice made or ended; the function
   * it returns stops that. */
  on(fn: (terminal: string) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private tell(terminal: string): void {
    for (const fn of [...this.listeners]) {
      try {
        fn(terminal);
      } catch {
        // a listener's failure is its own
      }
    }
  }
}
