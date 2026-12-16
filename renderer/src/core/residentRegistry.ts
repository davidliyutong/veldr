// A window may install new descriptors before releasing the old window's
// resources. Only a failed installation may restore a still-live owner.
// A committed installation must forget its predecessor.
export interface Registration {
  (): void;
  rollback?(): void;
  commit?(): void;
}

// Declarations name the same slots used for publication. Keeping the
// namespace private to the registry lets unrelated slots share a label.
export interface ResidentPlan {
  subscribe(start: () => Registration): undefined;
  claim(namespace: symbol, keys: readonly string[]): void;
  publish(start: () => Registration): void;
}

export function residentRegistry<T>(name: string, changed?: (values: ReadonlyMap<string, T>) => void) {
  const namespace = Symbol(name);
  type Entry = { value: T; live: boolean };
  const entries = new Map<string, Entry>();
  const notify = () => changed?.(new Map(Array.from(entries, ([id, entry]) => [id, entry.value])));
  function publish(id: string, value: T): Registration {
    let previous = entries.get(id);
    const entry = { value, live: true };
    const release = (restore: boolean) => {
      if (!entry.live) return;
      entry.live = false;
      const fallback = previous;
      previous = undefined;
      if (entries.get(id) !== entry) return;
      if (restore && fallback?.live) entries.set(id, fallback);
      else entries.delete(id);
      notify();
    };
    entries.set(id, entry);
    try {
      notify();
    } catch (error) {
      release(true);
      throw error;
    }
    return Object.assign(() => release(false), {
      rollback: () => release(true),
      commit: () => {
        previous = undefined;
      },
    });
  }
  function reserve(plan: ResidentPlan, keys: readonly string[]) {
    plan.claim(namespace, keys);
  }
  function register(plan: ResidentPlan, id: string, value: T, aliases: readonly string[] = []): undefined {
    reserve(plan, [id, ...aliases]);
    plan.publish(() => publish(id, value));
  }
  return { register, reserve, get: (id: string) => entries.get(id)?.value };
}
