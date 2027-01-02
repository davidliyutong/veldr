import { SerialQueue } from '#shared/lib/wait.ts';
import type { NodeInfo } from '#shared/proto/agentproto/index.ts';
import type { MachineEnv, MachineSide } from './feature.ts';
import type { Running } from './dispatch.ts';
import type { PackageWorkers } from './package-action.ts';

type SessionEnv = Omit<MachineEnv, 'sessions'> & {
  sessions(): (ReturnType<MachineEnv['sessions']>[number] & { packages: PackageWorkers })[];
};
type Shared = Running & { stop: AbortController; owners: Set<PackageWorkers>; digest: string; sessions: MachineEnv['sessions'] };
export type SessionService = Running & {
  digest: string;
  loadNativeAddon: MachineEnv['loadNativeAddon'];
  withdraw: AbortController;
  sessions: MachineEnv['sessions'];
};

// Sockets and other machine resources have one owner per release. Session
// membership is separate, including when two hubs share the same module.
export class ServicePrograms {
  readonly #active = new Map<string, Shared>();
  readonly #queue = new SerialQueue();
  use(owner: PackageWorkers, side: MachineSide, digest: string, env: SessionEnv) {
    return this.#queue.run(async () => {
      env.signal.throwIfAborted();
      const { id } = side.protocol;
      let entry = this.#active.get(id);
      if (entry && entry.digest !== digest) throw Error('conflicting machine service: ' + id);
      if (!entry) {
        const stop = new AbortController();
        const owners = new Set([owner]);
        const sessions = () => env.sessions().filter((s) => owners.has(s.packages));
        const served = side.start({
          ...env,
          signal: AbortSignal.any([env.signal, stop.signal]),
          sessions,
        });
        entry = { served, protocol: side.protocol, stop, owners, digest, sessions };
        this.#active.set(id, entry);
      }
      if (owner.services.has(id)) return;
      entry.owners.add(owner);
      const { protocol, served, sessions } = entry;
      owner.services.set(id, { protocol, served, sessions, digest, loadNativeAddon: env.loadNativeAddon, withdraw: new AbortController() });
    });
  }
  logs() {
    return [...this.#active.values()].flatMap(({ served }) => served.logs ?? []);
  }

  release(owner: PackageWorkers, ids?: string[]) {
    return this.#queue.run(() => this.#withdraw(ids ?? owner.services.keys(), owner));
  }
  close() {
    // Queue behind any session already draining its last service.
    return this.#queue.run(() => this.#withdraw(this.#active.keys()));
  }

  async #withdraw(ids: Iterable<string>, owner?: PackageWorkers) {
    const retiring: Shared[] = [];
    const signals: AbortController[] = [];
    for (const id of ids) {
      const entry = this.#active.get(id);
      if (!entry) continue;
      for (const session of owner ? [owner] : entry.owners) {
        if (!entry.owners.delete(session)) continue;
        const binding = session.services.get(id)!;
        session.services.delete(id);
        signals.push(binding.withdraw);
      }
      if (entry.owners.size) continue;
      this.#active.delete(id);
      retiring.push(entry);
    }
    // Even synchronous abort callbacks must see the whole batch revoked.
    for (const signal of signals) signal.abort();
    for (const entry of retiring) entry.stop.abort();
    const results = await Promise.allSettled(retiring.map(async ({ served }) => served.close?.()));
    const failures = results.flatMap((result, i) =>
      result.status === 'rejected' ? [retiring[i]!.protocol.id + ': ' + String(result.reason)] : [],
    );
    if (failures.length) throw new Error(failures.join(', '));
  }
  async canSuspend() {
    for (const { served } of this.#active.values()) if (served.canSuspend && !(await served.canSuspend())) return false;
    return true;
  }
  async housekeep(now: Date) {
    await Promise.all([...this.#active.values()].map(({ served }) => served.housekeep?.(now)));
  }
  retire(next: NodeInfo) {
    for (const { served } of this.#active.values()) served.handOver?.(next);
  }
}
