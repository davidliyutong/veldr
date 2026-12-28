// Which terminal a process runs in, so that the Task Manager can show its
// pane. A terminal's program leads its own session and owns its terminal
// (veldr-holder makes it so), so the terminal (tty) of the process whose pid
// is a terminal record's is that terminal's, and every process on that tty
// runs in it; a process without one is found through its parents.

import type { TerminalRecord } from '@workspace/terminal/protocol';
import type { ProcessInfo } from './api';

/** How far up the parents a process is followed. */
const MAX_DEPTH = 64;

/** A function that tells the terminal (its address) a process runs in. */
export function terminalFinder(
  procs: readonly ProcessInfo[],
  records: Readonly<Record<string, TerminalRecord>> | undefined,
): (p: ProcessInfo) => string | undefined {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const leaders = new Map<number, string>();
  for (const r of Object.values(records ?? {})) if (typeof r.pid === 'number' && r.pid > 0) leaders.set(r.pid, r.address);
  const byTty = new Map<string, string>();
  for (const [pid, address] of leaders) {
    const tty = byPid.get(pid)?.tty;
    if (tty) byTty.set(tty, address);
  }
  return (p) => {
    const on = p.tty && byTty.get(p.tty);
    if (on) return on;
    let cur: ProcessInfo | undefined = p;
    for (let i = 0; cur && i < MAX_DEPTH; i++) {
      const own = leaders.get(cur.pid);
      if (own) return own;
      cur = cur.ppid > 1 ? byPid.get(cur.ppid) : undefined;
    }
    return undefined;
  };
}
