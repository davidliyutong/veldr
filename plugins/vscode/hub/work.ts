// @state vscode-work | Hub | plugin disabled or hub stopped | next request obtains a new signal | abort requests and preparation together | Current VS Code enablement
import { featureOff } from '../../../backend/kernel/fail.ts';

/** All VS Code requests and preparations share one lifetime per activation. */
export class Work {
  private active?: AbortController;

  private readonly enabled: () => boolean;

  constructor(enabled: () => boolean) {
    this.enabled = enabled;
  }

  signal(): AbortSignal {
    if (!this.enabled()) throw featureOff();
    return (this.active ??= new AbortController()).signal;
  }

  stop(): void {
    const active = this.active;
    this.active = undefined;
    active?.abort(new Error('VS Code turned off'));
  }
}

interface Usage {
  refs: number;
  since?: number;
  cancel?: () => void;
}

interface ActivityOptions {
  idleMs: number;
  running(id: string): boolean;
  release(id: string, signal: AbortSignal): Promise<void>;
  now?: () => number;
  schedule?: (delay: number, fn: () => void) => () => void;
}

function schedule(delay: number, fn: () => void) {
  const timer = setTimeout(fn, delay);
  timer.unref?.();
  return () => clearTimeout(timer);
}

/** A machine's last preparation, bridge command, HTTP request or socket
 * starts its idle interval. Closing an older connection cannot affect a
 * successor with the same machine id. */
export class Activity {
  private readonly uses = new Map<string, Usage>();
  private signal?: AbortSignal;
  private readonly now: () => number;
  private readonly o: ActivityOptions;

  constructor(o: ActivityOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
  }

  start(signal: AbortSignal, running: readonly string[]) {
    if (signal.aborted || this.o.idleMs <= 0) return;
    this.signal = signal;
    signal.addEventListener(
      'abort',
      () => {
        if (this.signal !== signal) return;
        this.signal = undefined;
        for (const id of this.uses.keys()) this.forget(id);
      },
      { once: true },
    );
    for (const id of running) this.arm(id);
  }

  private use(id: string): Usage {
    let entry = this.uses.get(id);
    if (!entry) this.uses.set(id, (entry = { refs: 0 }));
    return entry;
  }

  acquire(id: string): () => void {
    if (this.o.idleMs <= 0) return () => {};
    const entry = this.use(id);
    entry.cancel?.();
    entry.cancel = undefined;
    entry.since = undefined;
    entry.refs++;
    let held = true;
    return () => {
      if (!held || this.uses.get(id) !== entry) return;
      held = false;
      if (--entry.refs === 0) this.arm(id);
    };
  }

  arm(id: string) {
    const existing = this.uses.get(id);
    if (existing?.refs || existing?.cancel) return;
    const signal = this.signal;
    if (!signal || !this.o.running(id)) {
      this.forget(id);
      return;
    }
    const entry = this.use(id);
    const now = this.now();
    entry.since ??= now;
    const remaining = entry.since + this.o.idleMs - now;
    const delay = Math.min(2_147_483_647, Math.max(1, remaining));
    const cancel = (this.o.schedule ?? schedule)(delay, () => {
      if (this.uses.get(id) !== entry || entry.cancel !== cancel || signal.aborted) return;
      entry.cancel = undefined;
      if (this.now() - entry.since! < this.o.idleMs) {
        this.arm(id);
        return;
      }
      this.uses.delete(id);
      if (this.o.running(id)) void this.o.release(id, signal);
    });
    entry.cancel = cancel;
  }

  forget(id: string) {
    const entry = this.uses.get(id);
    this.uses.delete(id);
    entry?.cancel?.();
  }
}
