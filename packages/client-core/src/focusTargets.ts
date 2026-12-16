// The same view address can be mounted twice during a layout change.
// Every event and cleanup belongs to the mount that observed it. Publishing
// a fresh record preserves live getters without touching the caller's object.
export function focusTargets<T extends { id: string; focusedAt: number }>(
  read: () => Record<string, T>,
  publish: (targets: Record<string, T>) => void,
) {
  const owners = new WeakMap<T, symbol>();
  function registration(id: string) {
    const target = read()[id];
    return target && owners.get(target);
  }
  function register(target: T) {
    const id = target.id;
    const descriptors: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(target);
    descriptors.id = { value: id, enumerable: true };
    const token = Symbol();
    const current = () => registration(id) === token;
    function update(at: number) {
      descriptors.focusedAt = { value: at, enumerable: true, writable: true, configurable: true };
      const entry = Object.defineProperties({}, descriptors) as T;
      owners.set(entry, token);
      publish({ ...read(), [id]: entry });
    }
    update(target.focusedAt);
    function dispose() {
      if (!current()) return;
      const next = { ...read() };
      delete next[id];
      publish(next);
    }
    return Object.assign(dispose, {
      id,
      current,
      activate() {
        if (current()) update(Date.now());
      },
    });
  }
  return { registration, register };
}
