// The agents' processes: every program the chat host runs (an agent of a
// chat, an agent asked for its sessions, the login shell) starts here, in a
// process group of its own (a session of its own: detached), with pipes to
// its standard input and output and the end of its standard error kept.
// The host keeps every live one (AgentProcesses), so that it can signal
// their groups as it stops, and each is ended gracefully: its input closes,
// SIGTERM goes to its group after a grace period, SIGKILL after another,
// and what the program left running in its group goes once it is gone.
// The chat host also puts each group on record (groups.ts), so that the
// next host ends what one that was killed left.
import { spawn, type ChildProcess } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import type { GroupLedger } from './groups.ts';

/** How much of the end of a program's standard error is kept. */
export const STDERR_KEEP = 16 << 10;

/** The times of a process's end. */
export interface StopTiming {
  /** How long a program whose input closed may take to exit before its
   * group gets SIGTERM. */
  grace: number;
  /** How long after SIGTERM before SIGKILL; also how long what is left of
   * the group after the program exited has after SIGTERM. */
  term: number;
  /** How long the rest of the standard error is read once the group is
   * gone: a program that left the group may hold the pipe open. */
  drain?: number;
}

/** How often stop looks whether a group is gone. */
const GROUP_POLL_MS = 20;

/** Keeps the last max bytes written to it. */
export class Tail {
  private buf = Buffer.alloc(0);
  private readonly max: number;

  constructor(max: number) {
    this.max = max;
  }

  write(b: Uint8Array): void {
    if (b.length >= this.max) {
      this.buf = Buffer.from(b.subarray(b.length - this.max));
      return;
    }
    const keep = Math.max(0, this.buf.length + b.length - this.max);
    this.buf = Buffer.concat([this.buf.subarray(keep), b]);
  }

  /** What it holds as text: bytes that are no UTF-8, and a character cut at
   * its start, become U+FFFD. */
  toString(): string {
    return this.buf.toString('utf8');
  }
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Whether p settles within ms. */
async function within(p: Promise<unknown>, ms: number): Promise<boolean> {
  let t: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((r) => (t = setTimeout(() => r(false), Math.max(ms, 0))));
  try {
    return await Promise.race([p.then(() => true), timeout]);
  } finally {
    clearTimeout(t);
  }
}

/** Sends sig to process group pgid; false when none of it is there. */
export function signalGroup(pgid: number, sig: NodeJS.Signals | 0): boolean {
  if (pgid <= 1) return false;
  try {
    process.kill(-pgid, sig);
    return true;
  } catch {
    // ESRCH: gone; EPERM: only zombies left (macOS), or no longer ours.
    return false;
  }
}

/** A program the host started: its own process group, its pipes, the end
 * of its standard error. Whoever started it ends it with stop, also when it
 * exited by itself: what it left running in its group goes then. */
export class AgentProcess {
  /** The program's process id, which is its group's. */
  readonly pid: number;
  /** Its standard output, and its standard input (the write end). */
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stdin: WritableStream<Uint8Array>;
  /** Settles once the program exited and was waited for. */
  readonly exited: Promise<void>;
  /** Settles once its standard error was read to its end. */
  private readonly drained: Promise<void>;
  private readonly tail = new Tail(STDERR_KEEP);
  private exitCode: number | null = null;
  private exitSignal: NodeJS.Signals | null = null;
  private hasExited = false;
  private stopping: Promise<void> | null = null;
  private readonly child: ChildProcess;
  private readonly stopped: () => void;

  /** @internal Use AgentProcesses.spawn; stopped is called once stop has
   * ended the group. */
  constructor(child: ChildProcess, stopped: () => void = () => {}, earlyExit?: { code: number | null; signal: NodeJS.Signals | null }) {
    this.child = child;
    this.stopped = stopped;
    this.pid = child.pid ?? 0;
    if (earlyExit || child.exitCode !== null || child.signalCode !== null) {
      this.hasExited = true;
      this.exitCode = earlyExit ? earlyExit.code : child.exitCode;
      this.exitSignal = earlyExit ? earlyExit.signal : child.signalCode;
      this.exited = Promise.resolve();
    } else {
      this.exited = new Promise((resolve) =>
        child.once('exit', (code, signal) => {
          this.hasExited = true;
          this.exitCode = code;
          this.exitSignal = signal;
          resolve();
        }),
      );
    }
    this.drained = new Promise((resolve) => {
      if (!child.stderr || child.stderr.destroyed || child.stderr.readableEnded) return resolve();
      child.stderr.on('data', (b: Buffer) => this.tail.write(b));
      child.stderr.once('close', () => resolve());
      child.stderr.once('error', () => resolve());
    });
    child.stdin?.on('error', () => {});
    child.stdout?.on('error', () => {});
    this.stdout = Readable.toWeb(child.stdout!) as unknown as ReadableStream<Uint8Array>;
    this.stdin = Writable.toWeb(child.stdin!) as unknown as WritableStream<Uint8Array>;
  }

  /** Whether the program exited. */
  get gone(): boolean {
    return this.hasExited;
  }

  /** The end of what the program wrote to its standard error. */
  stderr(): string {
    return this.tail.toString();
  }

  /** How the program ended ("exit status 1", "signal: SIGKILL"), once it did;
   * "" while it runs. */
  status(): string {
    if (!this.hasExited) return '';
    if (this.exitSignal) return `signal: ${this.exitSignal}`;
    return `exit status ${this.exitCode ?? 0}`;
  }

  /** Sends sig to the program's group, falling back to the direct child if
   * signaling the group fails while the child has not exited yet. */
  signal(sig: NodeJS.Signals): void {
    const sent = signalGroup(this.pid, sig);
    if (!sent && !this.hasExited) {
      try {
        this.child.kill(sig);
      } catch {
        // already gone
      }
    }
  }

  /** Whether a process of the program's group is still there. */
  groupAlive(): boolean {
    return signalGroup(this.pid, 0);
  }

  /** Closes the program's input (its end of stdin). */
  closeInput(): void {
    this.child.stdin?.end();
    this.child.stdin?.destroy();
  }

  /** Ends the program's group gracefully, once: its input closes; a program
   * still there grace later gets SIGTERM, with the rest of its group, and
   * SIGKILL term after that. A group the program left behind gets the same
   * from SIGTERM on. The pipes are closed then. Resolves once all of it is
   * done; every call returns the same promise. */
  stop(t: StopTiming): Promise<void> {
    this.stopping ??= this.end(t).finally(this.stopped);
    return this.stopping;
  }

  private async end(t: StopTiming): Promise<void> {
    this.closeInput();
    if (!(await within(this.exited, t.grace))) {
      this.signal('SIGTERM');
      if (!(await within(this.exited, t.term))) this.signal('SIGKILL');
      await this.exited;
    }
    // The program is gone; what it started in its group goes too.
    if (this.groupAlive()) {
      this.signal('SIGTERM');
      const deadline = Date.now() + t.term;
      while (this.groupAlive() && Date.now() < deadline) await wait(GROUP_POLL_MS);
      if (this.groupAlive()) this.signal('SIGKILL');
    }
    if (!(await within(this.drained, t.drain ?? 1000))) this.child.stderr?.destroy();
    this.child.stdout?.destroy();
    this.child.stderr?.destroy();
  }
}

/** The processes the host started that have not ended, and the way they
 * are started. With a ledger, each group is on record while it has a
 * process. */
export class AgentProcesses {
  private readonly live = new Set<AgentProcess>();
  private readonly ledger: GroupLedger | null;

  constructor(o: { ledger?: GroupLedger } = {}) {
    this.ledger = o.ledger ?? null;
  }

  /** Runs argv (argv[0] an absolute path) in cwd with env as the whole
   * environment, in a process group of its own. Rejects when the program
   * cannot be started. */
  spawn(argv: string[], o: { cwd: string; env: Record<string, string> }): Promise<AgentProcess> {
    if (argv.length === 0 || !argv[0]!.startsWith('/')) return Promise.reject(new Error('the program is not an absolute path'));
    return new Promise((resolve, reject) => {
      let child: ChildProcess;
      try {
        child = spawn(argv[0]!, argv.slice(1), { cwd: o.cwd, env: o.env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
      } catch (e) {
        return reject(e as Error);
      }
      let settled = false;
      let earlyExit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
      const finish = () => {
        if (settled) return;
        settled = true;
        // Kept while its group may hold what it started.
        const p: AgentProcess = new AgentProcess(child, () => this.settle(p), earlyExit);
        this.live.add(p);
        this.ledger?.add(p);
        void p.exited.then(() => this.settle(p));
        resolve(p);
      };
      // Every error after the start (a signal to a process gone) is passed
      // over: the process's end is what tells.
      child.on('error', (e) => {
        if (settled) return;
        settled = true;
        reject(e);
      });
      child.once('exit', (code, signal) => {
        earlyExit = { code, signal };
        if (!settled && child.pid) finish();
      });
      child.once('spawn', finish);
    });
  }

  /** Lets p go once it is gone with its group. */
  private settle(p: AgentProcess): boolean {
    if (!p.gone || p.groupAlive()) return false;
    this.live.delete(p);
    this.ledger?.remove(p);
    return true;
  }

  /** Sends sig to the group of every process started that is not known to
   * be gone with its group. */
  signal(sig: NodeJS.Signals): void {
    for (const p of [...this.live]) if (!this.settle(p)) p.signal(sig);
  }

  /** The processes not known to be gone with their groups. */
  get size(): number {
    for (const p of [...this.live]) this.settle(p);
    return this.live.size;
  }

  /** The host ends, its agents ended: the records of the groups gone within
   * waitMs go (GroupLedger.close). */
  async close(waitMs?: number): Promise<void> {
    for (const p of [...this.live]) this.settle(p);
    await this.ledger?.close(waitMs);
  }
}
