import { StateWorker } from '#shared/lib/state-worker.ts';
import { Fail } from '#shared/lib/fail.ts';
import type { MachineModule } from '#shared/plugins/machine.ts';
import { machineWorker } from './state-worker.ts';
import { TaskSlots } from './taskSlots.ts';
import type { ActionContext } from './feature.ts';

const slots = new TaskSlots(4);
export type MachineTarget = Pick<ActionContext, 'home' | 'host' | 'run' | 'base' | 'instance' | 'client'>;
export type PackageWorkerData = { kind: 'plugin'; target: MachineTarget; module: MachineModule; directory: string };
export type PackageActions = {
  invoke(signal: AbortSignal, action: string, params: unknown, trace?: string): Promise<unknown>;
  housekeep(signal: AbortSignal, now: number): Promise<void>;
  dispose(signal: AbortSignal): Promise<void>;
};

// One lazy worker per session and release retains sampling baselines and
// open drivers. A stuck action cannot hold a slot or a session indefinitely.
export class MachineProgram {
  #worker?: StateWorker<PackageActions>;
  #closing?: Promise<void>;
  #stop = new AbortController();
  readonly module: MachineModule;
  readonly directory: string;
  constructor(module: MachineModule, directory: string) {
    this.module = module;
    this.directory = directory;
  }

  async call(ctx: ActionContext, hash: string, action: string, params: unknown) {
    if (this.#stop.signal.aborted || this.module.digest !== hash) throw new Fail('plugin_not_installed', 409);
    if (!this.module.actions.includes(action)) throw new Fail('bad_params', 400);
    const { result } = await slots.run(ctx, async () => {
      this.#stop.signal.throwIfAborted();
      const { home, host, run, base, instance, client } = ctx;
      const data: PackageWorkerData = {
        kind: 'plugin',
        module: this.module,
        directory: this.directory,
        target: { home, host, run, base, instance, client },
      };
      const worker = (this.#worker ??= new StateWorker<PackageActions>(() => machineWorker(data), ctx.logger));
      const signal = AbortSignal.any([ctx.signal, this.#stop.signal]);
      const deadline = setTimeout(() => {
        if (this.#worker === worker) this.#worker = undefined;
        void worker.close();
      }, 65_000);
      try {
        return await worker.write('invoke', signal, action, params, ctx.taskTrace);
      } finally {
        clearTimeout(deadline);
      }
    });
    return result;
  }

  async housekeep(now: Date) {
    if (!this.#worker || this.#stop.signal.aborted) return;
    const signal = AbortSignal.any([this.#stop.signal, AbortSignal.timeout(8000)]);
    await this.#worker.request('housekeep', signal, now.getTime());
  }

  close() {
    return (this.#closing ??= this.#close());
  }

  async #close() {
    this.#stop.abort();
    const worker = this.#worker;
    this.#worker = undefined;
    if (worker) {
      await worker.request('dispose', AbortSignal.timeout(1500)).catch(() => {});
      await worker.close();
    }
  }
}
