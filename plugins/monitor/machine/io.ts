// The monitor's access to the system, bounded: a file of /proc or /sys, a
// file system's statfs or a helper program (nvidia-smi, sysctl, ioreg…)
// that does not answer in time is given up on, and while one read of a
// path is still stuck no other starts, so a dead mount or a process stuck
// in the kernel holds one thread of the pool, not one per sample. Reads are
// asynchronous: the agent's other sessions go on meanwhile.
import { readdir, readFile, readlink, stat, statfs } from 'node:fs/promises';
import { execa } from '../../../backend/shared/vendor/execa.ts';
import { lookPath } from '../../../backend/shared/host/path.ts';

/** The statfs of a file system, as numbers. */
export interface StatFS {
  bsize: number;
  blocks: number;
  bfree: number;
  bavail: number;
}

interface DeadlineEntry {
  readonly deadline: number;
  readonly expire: () => void;
}

/** What runs a sample's reads; one per agent. */
export class Bounded {
  private readonly pending = new Map<string, Promise<unknown>>();
  private readonly deadlines = new Set<DeadlineEntry>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private timerAt = Infinity;

  /** Shares a read of key and its deadline. A timed-out read still blocks
   * a new one until its underlying operation completes. */
  run<T>(key: string, ms: number, f: () => Promise<T>): Promise<T | null> {
    const pending = this.pending.get(key);
    if (pending) return pending as Promise<T | null>;
    const p = Promise.resolve()
      .then(f)
      .catch(() => null)
      .finally(() => this.pending.delete(key));
    const result = new Promise<T | null>((resolve) => {
      let settled = false;
      const finish = (value: T | null) => {
        if (settled) return;
        settled = true;
        this.removeDeadline(entry);
        resolve(value);
      };
      const delay = Number.isFinite(ms) ? Math.max(0, ms) : 0;
      const entry: DeadlineEntry = {
        deadline: performance.now() + delay,
        expire: () => finish(null),
      };
      this.addDeadline(entry);
      void p.then(finish);
    });
    this.pending.set(key, result);
    return result;
  }

  private addDeadline(entry: DeadlineEntry): void {
    this.deadlines.add(entry);
    if (entry.deadline < this.timerAt) {
      this.armTimer(entry.deadline);
    }
  }

  private removeDeadline(entry: DeadlineEntry): void {
    if (!this.deadlines.delete(entry)) return;
    if (this.deadlines.size === 0) {
      this.clearTimer();
    }
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.timerAt = Infinity;
  }

  private armTimer(targetAt: number, minDelay = 0): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timerAt = targetAt;
    const delay = Math.max(minDelay, Math.ceil(targetAt - performance.now()));
    this.timer = setTimeout(() => this.onTimer(), delay);
  }

  private onTimer(): void {
    this.timer = undefined;
    this.timerAt = Infinity;
    if (this.deadlines.size === 0) return;
    const now = performance.now();
    let nextAt = Infinity;
    const expired: DeadlineEntry[] = [];
    for (const entry of this.deadlines) {
      if (entry.deadline <= now) expired.push(entry);
      else if (entry.deadline < nextAt) nextAt = entry.deadline;
    }
    for (const entry of expired) {
      this.deadlines.delete(entry);
      entry.expire();
    }
    if (this.deadlines.size > 0 && this.timer === undefined && nextAt < Infinity) {
      this.armTimer(nextAt, 1);
    }
  }

  /** Whether a run of key is pending (a read that did not answer). */
  busy(key: string): boolean {
    return this.pending.has(key);
  }

  /** A file's text, null when it cannot be read within ms. */
  text(path: string, ms: number): Promise<string | null> {
    return this.run(`text:${path}`, ms, () => readFile(path, 'utf8'));
  }

  /** A file's bytes, null when it cannot be read within ms. */
  bytes(path: string, ms: number): Promise<Buffer | null> {
    return this.run(`bytes:${path}`, ms, () => readFile(path));
  }

  /** A directory's names, null when it cannot be read within ms. */
  names(path: string, ms: number): Promise<string[] | null> {
    return this.run(`readdir:${path}`, ms, () => readdir(path));
  }

  /** Where a link points, null when it cannot be read within ms. */
  link(path: string, ms: number): Promise<string | null> {
    return this.run(`readlink:${path}`, ms, () => readlink(path));
  }

  /** The owner of a path, null when it cannot be read within ms. */
  uid(path: string, ms: number): Promise<number | null> {
    return this.run(`stat:${path}`, ms, async () => (await stat(path)).uid);
  }

  /** A file system's statfs, null when it does not answer within ms. */
  statfs(path: string, ms: number): Promise<StatFS | null> {
    return this.run(`statfs:${path}`, ms, async () => {
      const s = await statfs(path, { bigint: true });
      return { bsize: Number(s.bsize), blocks: Number(s.blocks), bfree: Number(s.bfree), bavail: Number(s.bavail) };
    });
  }

  /** A helper program's standard output, null when it fails or does not
   * answer within ms (even if a setuid binary such as macOS `/usr/bin/top`
   * or a process in uninterruptible sleep cannot be killed immediately). */
  cmd(file: string, args: string[], o: { env: Record<string, string>; ms: number; signal?: AbortSignal }): Promise<string | null> {
    return this.run(`cmd:${file}\0${args.join('\0')}`, o.ms, () => runCmd(file, args, o));
  }
}

/** Runs a helper program with LC_ALL=C; its standard output, null when it
 * is missing, fails or takes longer than ms. */
export async function runCmd(
  file: string,
  args: string[],
  o: { env: Record<string, string>; ms: number; signal?: AbortSignal },
): Promise<string | null> {
  try {
    const r = await execa(file, args, {
      env: { ...o.env, LC_ALL: 'C' },
      extendEnv: false,
      timeout: o.ms,
      cancelSignal: o.signal,
      reject: false,
      stdin: 'ignore',
      stderr: 'ignore',
      stripFinalNewline: false,
      forceKillAfterDelay: 1000,
      maxBuffer: 64 << 20,
    });
    return r.exitCode === 0 && !r.failed ? r.stdout : null;
  } catch {
    return null;
  }
}

/** Whether name is an executable in a directory of path (PATH). */
export async function onPath(name: string, path: string | undefined): Promise<boolean> {
  return (await lookPath(name, path ?? '')) !== null;
}
