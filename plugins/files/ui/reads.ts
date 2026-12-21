// @state file-reads | File tree, shared editor read or watch batch | last reader leaves or scope changes | read again on demand | window counters | Counts and elapsed time only
// @state-input plugin-activation | The file plugin releases outstanding reads on deactivation
// No paths, machine names, payloads or signals are stored here.
type Kind = 'directory' | 'filter' | 'editor' | 'poll' | 'confirmation';
const active = new Set<{ kind: Kind; since: number }>();
let completed = 0;
let cancelled = 0;
let failed = 0;

export async function fileRead<T>(kind: Kind, signal: AbortSignal, read: () => Promise<T>): Promise<T> {
  const entry = { kind, since: performance.now() };
  active.add(entry);
  try {
    signal.throwIfAborted();
    const result = await read();
    signal.throwIfAborted();
    completed++;
    return result;
  } catch (error) {
    if (signal.aborted) cancelled++;
    else failed++;
    throw error;
  } finally {
    active.delete(entry);
  }
}

export function readCounts() {
  const counts = { directory: 0, filter: 0, editor: 0, poll: 0, confirmation: 0 };
  const now = performance.now();
  let oldest = now;
  for (const entry of active) {
    counts[entry.kind]++;
    oldest = Math.min(oldest, entry.since);
  }
  return { ...counts, oldestMs: Math.round(now - oldest), completed, cancelled, failed };
}
