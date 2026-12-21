// @state machine-catalog | Hub namespace and machines file | machine edit or external file change | reopen an externally changed catalog on restart | preserve unknown entries when removing a machine | Saved machine configurations
// @state-input host-file-versions | A hand edit prevents the running hub from overwriting the catalog
// The hub's list of machines, in the machines file beside its settings:
// the ssh machines added from the UI and, once it was enabled, disabled or
// renamed, a record of the local machine. Machines given with --ssh are not
// in it. The hub reads it when it starts and writes it at once after each
// change; it is the one hub of its namespace on its host (hublock.ts), so
// the file changes under it only by hand: a change then is refused
// (machines_changed) rather than written over the edit, which the hub
// takes when it starts again. Writing it keeps what this version does not
// use: entries it cannot read as machines (not an object, no id, an id
// already taken, a kind it does not have), fields of records and of the
// file it does not know, and machines whose target validTarget refuses
// (they are listed, in error, and never dialed).
import { z } from 'zod';
import { changedOnDisk, missing, read, write, type Sig } from '#shared/host/userfile.ts';
import { Fail } from '../fail.ts';
import { LOCAL_ID, validTarget, type Spec } from './spec.ts';

/** The version of the machines file this hub writes. */
const VERSION = 1;
const machinesChanged = () => new Fail('machines_changed', 409, 'the machines file changed on disk: restart the hub to take it');

type Json = Record<string, unknown>;

/** A machine and the fields this version does not know, or an entry that
 * is no machine this version can use, kept as written. */
type Entry = { spec: Spec; extra: Json } | { raw: unknown };

const record = z.object({
  id: z.string(),
  label: z.string().optional().default(''),
  kind: z.string().optional().default(''),
  target: z.string().optional(),
  enabled: z.boolean().optional().default(false),
});
const SPEC_FIELDS = ['id', 'label', 'kind', 'target', 'enabled'];

/** A stored record as a Spec: the local machine's with only what it keeps;
 * an ssh machine's labelled with its target (its id when the target is
 * refused). null for a record of no machine. */
function normalize(r: z.output<typeof record>): Spec | null {
  if (r.id === LOCAL_ID) return { id: LOCAL_ID, label: r.label, kind: 'local', enabled: r.enabled };
  if (r.id === '' || (r.kind !== '' && r.kind !== 'ssh')) return null;
  const target = r.target ?? '';
  const label = r.label || (validTarget(target) ? target : r.id);
  return { id: r.id, label, kind: 'ssh', ...(target ? { target } : {}), enabled: r.enabled };
}

export class Registry {
  private readonly path: string;
  private entries: Entry[] = [];
  private order: string[] = [];
  private forgetting = new Set<string>();
  private version = VERSION;
  private extra: Json = {};
  /** The version of the file last read or written. */
  private sig: Sig = missing;

  private constructor(path: string) {
    this.path = path;
  }

  /** A registry that keeps nothing on disk. */
  static memory(): Registry {
    return new Registry('');
  }

  /** Reads the machines file at path; a missing file is an empty list. A
   * file that is not a machines file fails, and the hub then keeps its
   * machines in memory only. */
  static open(path: string): Registry {
    const { data, sig } = read(path);
    const r = new Registry(path);
    r.sig = sig;
    r.parseFile(data);
    return r;
  }

  private parseFile(data: Buffer | null): void {
    const path = this.path;
    if (data === null) return;
    let top: unknown;
    try {
      top = JSON.parse(data.toString('utf8'));
    } catch (e) {
      throw new Error(`${path}: ${(e as Error).message}`);
    }
    if (typeof top !== 'object' || top === null || Array.isArray(top) || !('version' in top || 'machines' in top))
      throw new Error(`${path}: not a machines file (no version or machines)`);
    const { version, machines, order, forgetting, ...extra } = top as Json;
    if (version !== undefined) {
      if (typeof version !== 'number') throw new Error(`${path}: version is not a number`);
      this.version = version;
    }
    if (machines !== undefined && machines !== null && !Array.isArray(machines)) throw new Error(`${path}: machines is not a list`);
    if (order !== undefined && order !== null && !(Array.isArray(order) && order.every((x) => typeof x === 'string')))
      throw new Error(`${path}: order is not a list of ids`);
    if (forgetting !== undefined) {
      if (!Array.isArray(forgetting) || !forgetting.every((id) => typeof id === 'string' && id && id !== LOCAL_ID))
        throw new Error(`${path}: invalid machine cleanup list`);
      this.forgetting = new Set(forgetting);
    }
    this.order = (order as string[] | null) ?? [];
    this.extra = extra;
    for (const e of (machines as unknown[] | null) ?? []) this.entries.push(this.parse(e));
  }

  private parse(e: unknown): Entry {
    if (typeof e !== 'object' || e === null || Array.isArray(e)) return { raw: e };
    const p = record.safeParse(e);
    const spec = p.success ? normalize(p.data) : null;
    if (!spec || this.index(spec.id) >= 0) return { raw: e };
    const extra = Object.fromEntries(Object.entries(e).filter(([k]) => !SPEC_FIELDS.includes(k)));
    return { spec, extra };
  }

  private index(id: string): number {
    return this.entries.findIndex((e) => 'spec' in e && e.spec.id === id);
  }

  /** The machines the file holds. */
  specs(): Spec[] {
    return this.entries.flatMap((e) => ('spec' in e ? [{ ...e.spec }] : []));
  }

  /** How many entries are kept that are no machine of this version. */
  kept(): number {
    return this.entries.filter((e) => 'raw' in e).length;
  }

  get(id: string): Spec | undefined {
    const i = this.index(id);
    return i >= 0 ? { ...(this.entries[i] as { spec: Spec }).spec } : undefined;
  }

  get persistent(): boolean {
    return Boolean(this.path);
  }

  pending(): string[] {
    return [...this.forgetting];
  }

  pendingCleanup(id: string) {
    return this.forgetting.has(id);
  }

  private checkNew(id: string) {
    if (this.forgetting.has(id)) throw new Fail('machine_cleanup_pending', 409);
  }

  /** Only called after all owners have acknowledged this removal. */
  cleaned(id: string): void {
    if (this.forgetting.has(id))
      this.change(() => {
        this.forgetting.delete(id);
      });
  }

  /** Adds or replaces the record of s.id and writes the file. A target
   * validTarget refuses is taken only when the record had it already. */
  put(s: Spec): void {
    const spec = normalize({ ...s, target: s.target });
    if (!spec) throw new Error('machine record without an id');
    this.checkNew(spec.id);
    this.change(() => {
      const i = this.index(spec.id);
      const prev = i >= 0 ? (this.entries[i] as { spec: Spec; extra: Json }) : undefined;
      if (spec.kind === 'ssh' && !validTarget(spec.target ?? '') && prev?.spec.target !== spec.target)
        throw new Fail('invalid_target', 400, 'invalid ssh target');
      if (prev) this.entries[i] = { spec, extra: prev.extra };
      else this.entries.push({ spec, extra: {} });
    });
  }

  /** Replaces the stored record of oldId with next (a new id) and swaps oldId
   * for next.id in the stored order, atomically in one write. An ephemeral
   * machine (e.g. --ssh) only needs the tombstone and returns false. */
  replace(oldId: string, next: Spec): boolean {
    const spec = normalize({ ...next, target: next.target });
    if (!spec) throw new Error('machine record without an id');
    if (spec.kind === 'ssh' && !validTarget(spec.target ?? '')) throw new Fail('invalid_target', 400, 'invalid ssh target');
    if (oldId === next.id) throw new Fail('machine_exists', 409);
    this.checkNew(next.id);
    let replaced = false;
    this.change(() => {
      this.mark(oldId);
      const i = this.index(oldId);
      if (i < 0) return;
      replaced = true;
      this.entries.splice(i, 1, { spec, extra: {} });
      const oi = this.order.indexOf(oldId);
      if (oi >= 0) this.order[oi] = spec.id;
    });
    return replaced;
  }

  private mark(id: string) {
    if (!id || id === LOCAL_ID) throw new Fail('invalid', 400);
    this.checkNew(id);
    this.forgetting.add(id);
  }

  delete(id: string): void {
    this.change(() => {
      this.mark(id);
      const i = this.index(id);
      if (i >= 0) this.entries.splice(i, 1);
    });
  }

  getOrder(): string[] {
    return [...this.order];
  }

  setOrder(ids: readonly string[]): void {
    this.change(() => {
      this.order = [...ids];
    });
  }

  /** Applies a change and writes the file, unless the file changed since
   * the hub read or wrote it (machines_changed). */
  private change(fn: () => void): void {
    if (changedOnDisk(this.path, this.sig)) throw machinesChanged();
    const entries = [...this.entries];
    const order = [...this.order];
    const forgetting = new Set(this.forgetting);
    try {
      fn();
      this.save();
    } catch (e) {
      this.entries = entries;
      this.order = order;
      this.forgetting = forgetting;
      throw e;
    }
  }

  private save(): void {
    if (!this.path) return;
    const machines = this.entries.map((e) => {
      if ('raw' in e) return e.raw;
      const { id, label, kind, target, enabled } = e.spec;
      return { id, label, kind, ...(target ? { target } : {}), enabled, ...sorted(e.extra) };
    });
    const top: Json = { version: Math.max(this.version, VERSION), machines };
    if (this.order.length) top.order = this.order;
    if (this.forgetting.size) top.forgetting = this.pending();
    this.sig = write(this.path, JSON.stringify({ ...top, ...sorted(this.extra) }, null, 2) + '\n', {
      expected: this.sig,
      changed: machinesChanged,
    });
  }
}

/** The members of o sorted by name. */
const sorted = (o: Json): Json => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
