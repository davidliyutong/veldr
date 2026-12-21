// One subscription per type and callback. A new registration supersedes
// the previous disposer, even when a module reuses the same callback.
type Listener = (msg: Record<string, unknown>) => void;

export class ChannelListeners {
  private readonly groups = new Map<string, Map<Listener, symbol>>();
  constructor(private readonly name: string) {}

  subscribe(type: string, fn: Listener) {
    const group = this.groups.get(type) ?? new Map<Listener, symbol>();
    this.groups.set(type, group);
    const owner = Symbol();
    group.set(fn, owner);
    return () => {
      if (group.get(fn) !== owner) return;
      group.delete(fn);
      if (!group.size) this.groups.delete(type);
    };
  }

  dispatch(msg: Record<string, unknown>) {
    if (typeof msg.t !== 'string' || !msg.t) return;
    const group = this.groups.get(msg.t);
    if (!group) return;
    for (const [fn, owner] of [...group]) {
      if (group.get(fn) !== owner) continue;
      try {
        fn(msg);
      } catch (err) {
        console.warn(`${this.name}: listener for '${msg.t}' threw`, err);
      }
    }
  }
}

export function eventMessage({ data }: MessageEvent): Record<string, unknown> | undefined {
  if (typeof data !== 'string') return;
  try {
    const message: unknown = JSON.parse(data);
    if (message && typeof message === 'object' && !Array.isArray(message)) return message as Record<string, unknown>;
  } catch {
    // A malformed frame must not discard other events in the batch.
  }
}
