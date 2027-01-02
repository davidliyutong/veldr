import { spawn, type ChildProcess } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { createInterface } from 'node:readline';
import { constants } from 'node:os';
import { waitForResult } from '../../../backend/shared/lib/wait.ts';
import { developmentHolder } from '../../../backend/shared/lib/holder.ts';
import { groupMembers, groupThere, sessionKey, type SessionScope, type GroupLedger } from './groups.ts';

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
  /** How long the rest of the protocol and standard error is read once the group is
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

interface SpawnOptions {
  cwd: string;
  env: Record<string, string>;
  /** Covers startup through registration and the exec receipt. After
   * that the adapter owns cancellation and graceful protocol shutdown. */
  signal?: AbortSignal;
  drain?: number;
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

/** The adapter owns the byte streams and shutdown. Only the holder can report an exit. */
export type AgentProcess = Omit<HolderProcess, 'finish'>;

/** A root remains waitable in the holder until the last group signal. That
 * pins the PGID throughout shutdown, including after a natural root exit. */
class HolderProcess {
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stdin: WritableStream<Uint8Array>;
  readonly exited: Promise<void>;
  readonly supervisor: number;
  private readonly done = Promise.withResolvers<void>();
  private readonly reaped: Promise<void>;
  private recovery?: Promise<void>;
  private ownerExited = false;
  private readonly drained: Promise<void>;
  private readonly tail = new Tail(STDERR_KEEP);
  private result = '';
  private stopping?: Promise<void>;
  private readonly control: Writable;

  private readonly child: ChildProcess;
  readonly pid: number;
  private readonly stopped: () => void;

  private readonly ledger?: GroupLedger;
  constructor(child: ChildProcess, pid: number, stopped: () => void, ledger?: GroupLedger, drain = 1000) {
    this.ledger = ledger;
    this.child = child;
    this.pid = pid;
    this.stopped = stopped;
    this.supervisor = child.pid!;
    this.control = child.stdio[3] as Writable;
    this.reaped = new Promise((resolve) => {
      child.once('exit', (code) => {
        this.ownerExited = true;
        if (code !== 0 || !this.gone) {
          this.closeInput();
          this.recovery = this.ledger?.lost(this);
          this.finish('holder exited unexpectedly');
        }
        resolve();
        this.stopped();
      });
    });
    const stderr = new Promise<void>((resolve) => {
      child.stderr!.on('data', (bytes: Buffer) => this.tail.write(bytes));
      child.stderr!.once('end', resolve);
      child.stderr!.once('close', resolve);
      child.stderr!.once('error', () => resolve());
    });
    child.stdin!.on('error', () => {});
    child.stdout!.on('error', () => {});
    // The exit frame can overtake the agent's last output. Fetch EOF
    // only after the adapter asks for the next frame, before reporting
    // exit. An escaped descendant can keep either pipe open indefinitely.
    const stdout = Promise.withResolvers<void>();
    const source = child.stdout![Symbol.asyncIterator]();
    this.stdout = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          try {
            const chunk = await source.next();
            if (!chunk.done) {
              controller.enqueue(chunk.value);
              return;
            }
            controller.close();
          } catch (error) {
            controller.error(error);
          }
          stdout.resolve();
        },
        cancel() {
          child.stdout!.destroy();
          stdout.resolve();
        },
      },
      { highWaterMark: 0 },
    );
    this.drained = Promise.all([stdout.promise, stderr]).then(() => {});
    this.exited = this.done.promise.then(async () => {
      if (!this.ownerExited) await within(this.drained, drain);
    });
    this.stdin = Writable.toWeb(child.stdin!) as unknown as WritableStream<Uint8Array>;
  }

  finish(status: string) {
    if (this.result) return;
    this.result = status;
    this.done.resolve();
  }

  get gone() {
    return !!this.result;
  }
  stderr() {
    return this.tail.toString();
  }
  status() {
    return this.result;
  }

  signal(sig: NodeJS.Signals): void {
    if (!this.ownerExited && this.control.writable && constants.signals[sig]) this.control.write(Buffer.from([constants.signals[sig]]));
  }

  groupAlive(): boolean {
    return groupThere(this.pid);
  }

  closeInput(): void {
    if (this.child.stdin?.writable) this.child.stdin.end();
  }

  stop(t: StopTiming): Promise<void> {
    return (this.stopping ??= this.end(t).finally(this.stopped));
  }

  private async descendants(): Promise<boolean> {
    const groups = await groupMembers([this.pid]);
    return !groups || !!groups.get(this.pid)?.some((p) => p.pid !== this.pid);
  }

  private async end(t: StopTiming): Promise<void> {
    this.closeInput();
    const exited = await within(this.done.promise, t.grace);
    if (!this.ownerExited && (!exited || (await this.descendants()))) {
      this.signal('SIGTERM');
      const deadline = Date.now() + t.term;
      await within(this.done.promise, t.term);
      while (!this.ownerExited && this.gone && Date.now() < deadline && (await this.descendants())) await wait(GROUP_POLL_MS);
      if (!this.ownerExited && (!this.gone || (await this.descendants()))) this.signal('SIGKILL');
    }
    if ((await within(this.done.promise, 2000)) && this.control.writable) this.control.end(Buffer.from([255]));
    if (!(await within(this.reaped, 2000))) {
      // A stuck owner is never permission to signal the agent directly.
      // Verify and end the owner first. The exit event starts recovery.
      if (this.ledger?.ownsHolder(this)) this.child.kill('SIGKILL');
      else this.control.destroy();
      if (!(await within(this.reaped, 2000))) throw Error('agent holder did not exit');
    }
    await this.recovery;
    this.child.stdin?.destroy();
    await within(this.drained, t.drain ?? 1000);
    this.child.stdout?.destroy();
    this.child.stderr?.destroy();
  }
}

interface Registry {
  live: Set<AgentProcess>;
  closing: AbortController;
  pending: Set<Promise<AgentProcess>>;
}
export class AgentProcesses {
  private readonly registry: Registry;
  private readonly scope?: SessionScope;
  private readonly ledger?: GroupLedger;
  private readonly holder: () => Promise<string>;

  constructor(o: { ledger?: GroupLedger; holder?: () => Promise<string> } = {}, shared?: { registry: Registry; scope: SessionScope }) {
    this.registry = shared?.registry ?? { live: new Set(), closing: new AbortController(), pending: new Set() };
    this.scope = shared?.scope;
    this.ledger = o.ledger;
    this.holder = o.holder ?? (async () => developmentHolder());
  }

  forSession(id: string, kind?: string, resume?: string): AgentProcesses {
    const scope: SessionScope = { session: sessionKey(id) };
    if (kind && resume) scope.conversation = sessionKey(JSON.stringify([kind, resume]));
    return new AgentProcesses({ ledger: this.ledger, holder: this.holder }, { registry: this.registry, scope });
  }

  async bindSession(kind: string, id: string): Promise<void> {
    if (this.scope && id) await this.ledger?.bind(this.scope, sessionKey(JSON.stringify([kind, id])));
  }

  async recover(termMs?: number) {
    await this.ledger?.recover(termMs);
  }

  spawn(argv: string[], o: SpawnOptions): Promise<AgentProcess> {
    const closing = this.registry.closing.signal;
    const signal = o.signal ? AbortSignal.any([closing, o.signal]) : closing;
    const started = this.start(argv, o, signal);
    this.registry.pending.add(started);
    return started.finally(() => this.registry.pending.delete(started));
  }

  private check(signal: AbortSignal) {
    signal.throwIfAborted();
    this.ledger?.check(this.scope);
  }

  private async start(argv: string[], o: SpawnOptions, signal: AbortSignal): Promise<AgentProcess> {
    if (!argv[0]?.startsWith('/')) throw new Error('the program is not an absolute path');
    signal.throwIfAborted();
    await waitForResult(this.recover(), signal);
    this.check(signal);
    const holder = await waitForResult(this.holder(), signal);
    this.check(signal);
    const child = spawn(holder, ['--pipe', '--', ...argv], {
      cwd: o.cwd,
      env: o.env,
      stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe'],
      detached: true,
    });
    const startup = Promise.withResolvers<AgentProcess>();
    const control = child.stdio[3] as Writable;
    const events = child.stdio[4] as Readable;
    let agent: HolderProcess | undefined;
    let phase: 'starting' | 'ready' | 'failed' = 'starting';
    const fail = (error: unknown) => {
      if (phase === 'failed') return;
      control?.destroy();
      if (phase === 'starting') startup.reject(error);
      phase = 'failed';
    };
    const failed = () => phase === 'failed';
    const abort = () => fail(signal.reason);
    const reaped = Promise.withResolvers<void>();
    child.on('error', fail);
    child.once('close', () => reaped.resolve());
    child.once('exit', () => {
      reaped.resolve();
      if (phase === 'starting') fail(new Error('holder exited before agent ready'));
    });
    if (!control || !events) return startup.promise;
    signal.addEventListener('abort', abort, { once: true });
    control.on('error', fail);
    events.on('error', fail);
    const timer = setTimeout(() => fail(new Error('agent startup timed out')), 10000);
    void (async () => {
      for await (const line of createInterface({ input: events })) {
        if (failed()) return;
        const [kind, value, signalNumber] = line.split(' ');
        if (kind === 'pid' && !agent && Number.isSafeInteger(+value) && +value > 1) {
          const p: HolderProcess = new HolderProcess(child, +value, () => this.settle(p), this.ledger, o.drain);
          agent = p;
          this.registry.live.add(p);
          if (this.ledger) {
            const committed = this.ledger.add(p, this.scope);
            if (!committed) throw Error('agent registration failed');
            await committed;
          }
          this.check(signal);
          if (control.destroyed || !control.writable) throw Error('agent startup interrupted');
          control.write(Buffer.from([1]));
        } else if (kind === 'ready' && agent && phase === 'starting') {
          this.check(signal);
          phase = 'ready';
          startup.resolve(agent);
        } else if (kind === 'exit' && agent) {
          const name = Object.entries(constants.signals).find(([, number]) => number === +signalNumber)?.[0];
          agent.finish(name ? 'signal: ' + name : 'exit status ' + value);
          return;
        } else throw Error('invalid agent control message');
      }
      throw Error('agent control pipe closed');
    })().catch(fail);
    try {
      return await startup.promise;
    } catch (error) {
      // Closing the private control channel is the holder's abort. Wait
      // for its child to be gone before the caller retries this session.
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (!(await within(reaped.promise, 5000)) && agent) await agent.stop({ grace: 0, term: 1000, drain: 0 });
      throw error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    }
  }
  /** Lets p go once it is gone with its group. */
  private settle(p: AgentProcess): boolean {
    if (!p.gone || p.groupAlive()) return false;
    this.registry.live.delete(p);
    this.ledger?.remove(p);
    return true;
  }

  /** Sends sig to the group of every process started that is not known to
   * be gone with its group. */
  signal(sig: NodeJS.Signals, pid?: number): void {
    for (const p of [...this.registry.live]) if ((pid === undefined || pid === p.pid) && !this.settle(p)) p.signal(sig);
  }

  /** The processes not known to be gone with their groups. */
  get size(): number {
    for (const p of [...this.registry.live]) this.settle(p);
    return this.registry.live.size;
  }

  /** The host ends, its agents ended: the records of the groups gone within
   * waitMs go (GroupLedger.close). */
  async close(waitMs?: number, timing: StopTiming = { grace: 1000, term: 2000 }): Promise<void> {
    this.registry.closing.abort(Error('agent registry closed'));
    await Promise.allSettled([...this.registry.pending]);
    await Promise.allSettled([...this.registry.live].map((p) => p.stop(timing)));
    await this.ledger?.close(waitMs);
  }
}
