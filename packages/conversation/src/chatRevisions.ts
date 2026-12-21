// @state chat-revisions | Machine and connection generation | sequence gap or reconnect | require a new baseline | discard obsolete snapshots | Chat host state feed
// One revision sequence per machine and event-channel lifetime. A chat's
// transcript seq is unrelated. Zero denotes an unnumbered legacy stream.
export function chatEventOrder(have: number | undefined, rev: number, full: boolean): 'apply' | 'ignore' | 'refresh' {
  // Even a full legacy push may predate a deletion. Only a quiet read can replace the list.
  if (rev === 0) return 'refresh';
  if (have !== undefined && rev <= have) return 'ignore';
  if (!full && (!have || rev !== have + 1)) return 'refresh';
  return 'apply';
}

/** A snapshot may fill a gap, but an unnumbered answer cannot supersede
 * a message received while the request was in flight. */
export function acceptChatSnapshot(have: number | undefined, rev: number, changed: boolean): boolean {
  return rev === 0 ? !changed && !have : have === undefined || rev >= have;
}

export interface ChatBatch<T> {
  rev: number;
  full: boolean;
  states: T[];
}

interface Gap<B> {
  through: number;
  events: Map<number, B>;
  bytes: number;
}

// A queue belongs to a single authorization and connection lifetime.
// Keep a watermark even if a burst or a large payload forces us to drop
// the data. No partial prefix is publishable before that revision.
export class ChatGaps<T extends { id: string }, B extends ChatBatch<T> = ChatBatch<T>> {
  private readonly pending = new Map<string, Gap<B>>();
  private bytes = 0;
  constructor(
    private readonly maxEvents = 200,
    private readonly maxBytes = 2 << 20,
  ) {}

  get size() {
    return this.pending.size;
  }
  has(machine: string) {
    return this.pending.has(machine);
  }
  /** Absence in a snapshot has no revision. It cannot retire a numbered
   * baseline or gap. Explicit machine removal and reconnect reset both. */
  acceptsOmission(machine: string, have: number | undefined, changed: boolean) {
    return acceptChatSnapshot(have, 0, changed) && !this.pending.get(machine)?.through;
  }
  keys() {
    return this.pending.keys();
  }
  delete(machine: string) {
    const gap = this.pending.get(machine);
    if (!gap) return;
    this.bytes -= gap.bytes;
    this.pending.delete(machine);
  }
  clear() {
    this.pending.clear();
    this.bytes = 0;
  }

  /** A damaged message still puts its revision beyond the last safe baseline. */
  miss(machine: string, have: number | undefined, rev: number, known: boolean): 'ignore' | 'refresh' {
    // Damage alone cannot establish ownership of a new machine.
    if (have === undefined && !known && !this.pending.has(machine)) return 'ignore';
    if (chatEventOrder(have, rev, false) === 'ignore') return 'ignore';
    this.reserve(machine, rev);
    return 'refresh';
  }

  private reserve(machine: string, rev: number) {
    const gap = this.pending.get(machine) ?? { through: 0, events: new Map<number, B>(), bytes: 0 };
    this.pending.set(machine, gap);
    gap.through = Math.max(gap.through, rev);
    return gap;
  }

  private queue(machine: string, batch: B) {
    const gap = this.reserve(machine, batch.rev);
    if (!batch.rev || batch.full || gap.events.has(batch.rev)) return;
    const bytes = new TextEncoder().encode(JSON.stringify(batch)).byteLength;
    if (gap.events.size >= this.maxEvents || this.bytes + bytes > this.maxBytes) {
      this.bytes -= gap.bytes;
      gap.bytes = 0;
      gap.events.clear();
    }
    if (this.bytes + bytes > this.maxBytes) return;
    gap.events.set(batch.rev, batch);
    gap.bytes += bytes;
    this.bytes += bytes;
  }

  push(machine: string, have: number | undefined, batch: B): B | 'ignore' | 'refresh' {
    const order = chatEventOrder(have, batch.rev, batch.full);
    if (order === 'ignore') return order;
    if (order === 'refresh') {
      if (batch.rev && this.pending.get(machine)?.events.has(batch.rev)) return 'ignore';
      this.queue(machine, batch);
      const first = have && this.pending.get(machine)?.events.get(have + 1);
      return (first && this.bridge(machine, first)) || 'refresh';
    }
    return this.bridge(machine, batch) ?? 'refresh';
  }

  snapshot(machine: string, have: number | undefined, batch: B, changed: boolean): B | undefined {
    if (!acceptChatSnapshot(have, batch.rev, changed)) return;
    return this.bridge(machine, batch);
  }

  private bridge(machine: string, first: B): B | undefined {
    const gap = this.pending.get(machine);
    if (!gap) return first;
    let latest = first;
    const chain = [first];
    while (latest.rev < gap.through) {
      const next = latest.rev && gap.events.get(latest.rev + 1);
      if (!next) {
        if (!first.full) this.queue(machine, first);
        return;
      }
      chain.push(next);
      latest = next;
    }
    this.delete(machine);
    if (chain.length === 1) return first;
    // Retain the final host metadata, the baseline's replacement semantics
    // and exactly one final state per chat, including deletion tombstones.
    const rows = new Map<string, T>();
    for (const batch of chain) for (const row of batch.states) rows.set(row.id, row);
    return { ...latest, full: first.full, states: [...rows.values()] };
  }
}
