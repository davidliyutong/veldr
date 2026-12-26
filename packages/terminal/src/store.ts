import type { BackendState, TerminalRecord } from './protocol';

/** Structural equality for JSON-like protocol payloads so unchanged updates
 * keep existing object references and avoid downstream React notifications. */
function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const ba = b as unknown[];
    if (a.length !== ba.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameValue(a[i], ba[i])) return false;
    return true;
  }
  const oa = a as Record<string, unknown>;
  const ob = b as Record<string, unknown>;
  const ka = Object.keys(oa);
  if (ka.length !== Object.keys(ob).length) return false;
  for (const k of ka) if (!Object.hasOwn(ob, k) || !sameValue(oa[k], ob[k])) return false;
  return true;
}

/**
 * The terminals of the machines a client subscribed to, kept current from
 * the hub's backend, snapshot and event messages. Events are applied as
 * herdr-core's API describes, as the hub does.
 */
export class TerminalStore {
  readonly backends = new Map<string, BackendState>();
  private readonly records = new Map<string, Map<string, TerminalRecord>>();

  /** Drops what is known of a machine that was removed. */
  forget(machine: string) {
    this.backends.delete(machine);
    this.records.delete(machine);
  }

  /** A machine's terminals, oldest first. */
  terminals(machine: string): TerminalRecord[] {
    const created = (t: TerminalRecord) => (typeof t.created_ms === 'number' ? t.created_ms : 0);
    return [...(this.records.get(machine)?.values() ?? [])].sort(
      (a, b) => created(a) - created(b) || (a.address < b.address ? -1 : a.address > b.address ? 1 : 0),
    );
  }

  /** A machine's terminal map without copying or sorting. */
  recordsOf(machine: string): ReadonlyMap<string, TerminalRecord> | undefined {
    return this.records.get(machine);
  }

  terminal(machine: string, address: string): TerminalRecord | undefined {
    return this.records.get(machine)?.get(address);
  }

  /** Applies a text message of the protocol; true when it changed something this store holds. */
  apply(msg: Record<string, unknown>): boolean {
    const machine = msg.m;
    if (typeof machine !== 'string') return false;
    switch (msg.t) {
      case 'backend': {
        const phase = msg.state;
        if (phase !== 'starting' && phase !== 'ready' && phase !== 'error') return false;
        const detail = typeof msg.detail === 'string' && msg.detail ? msg.detail : undefined;
        const next: BackendState = {
          phase,
          code: String(msg.code ?? ''),
          ...(detail ? { detail } : {}),
          version: String(msg.version ?? ''),
        };
        const prev = this.backends.get(machine);
        const hadRecords = this.records.has(machine);
        if (phase !== 'ready') this.records.delete(machine);
        if (prev && prev.phase === next.phase && prev.code === next.code && prev.detail === next.detail && prev.version === next.version) {
          return phase !== 'ready' && hadRecords;
        }
        this.backends.set(machine, next);
        return true;
      }
      case 'snapshot': {
        const prevTerms = this.records.get(machine);
        const terms = new Map<string, TerminalRecord>();
        let changed = !prevTerms;
        for (const raw of Array.isArray(msg.terminals) ? (msg.terminals as TerminalRecord[]) : []) {
          if (!raw || typeof raw.address !== 'string' || !raw.address) continue;
          const existing = prevTerms?.get(raw.address);
          if (existing && sameValue(existing, raw)) {
            terms.set(raw.address, existing);
          } else {
            terms.set(raw.address, raw);
            changed = true;
          }
        }
        if (prevTerms && terms.size !== prevTerms.size) changed = true;
        if (!changed) return false;
        this.records.set(machine, terms);
        return true;
      }
      case 'event':
        return this.event(machine, msg);
      default:
        return false;
    }
  }

  private event(machine: string, msg: Record<string, unknown>): boolean {
    const kind = msg.type;
    const address = msg.terminal;
    if (typeof kind !== 'string' || typeof address !== 'string') return false;
    const data = (msg.data ?? null) as Record<string, unknown> | null;
    let terms = this.records.get(machine);
    if (!terms) this.records.set(machine, (terms = new Map()));
    const term = terms.get(address);
    switch (kind) {
      case 'created':
      case 'restarted':
        if (!data) return false;
        if (term && sameValue(term, data)) return false;
        terms.set(address, data as TerminalRecord);
        return true;
      case 'removed':
        return terms.delete(address);
      case 'labels':
        if (data?.record) {
          if (term && sameValue(term, data.record)) return false;
          terms.set(address, data.record as TerminalRecord);
          return true;
        }
        if (!term) return false;
        if (sameValue(term.labels, data?.labels)) return false;
        terms.set(address, { ...term, labels: data?.labels });
        return true;
      case 'turn':
        if (!term) return false;
        if (sameValue(term.turn, data?.turn)) return false;
        terms.set(address, { ...term, turn: data?.turn });
        return true;
      case 'foreground': {
        if (!term) return false;
        if (data) {
          if (sameValue(term.foreground, data)) return false;
          terms.set(address, { ...term, foreground: data });
        } else {
          if (!Object.hasOwn(term, 'foreground')) return false;
          const next = { ...term };
          delete next.foreground;
          terms.set(address, next);
        }
        return true;
      }
      default: {
        if (!term) return false;
        const next: TerminalRecord = { ...term };
        for (const [key, value] of Object.entries(data ?? {})) {
          if (value === null) delete next[key];
          else next[key] = value;
        }
        if (kind === 'finished') {
          next.state = 'finished';
          delete next.foreground;
        } else if (kind === 'lost') {
          delete next.pid;
          delete next.foreground;
        }
        if (sameValue(term, next)) return false;
        terms.set(address, next);
        return true;
      }
    }
  }
}
