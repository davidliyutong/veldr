// Persistent manual version/pin overrides (`deps-overrides.json`, mode 0600,
// atomic via userfile.write).
//
// Admins can pin an explicit version + verified digest for any managed
// dependency (including air-gapped overrides), inspect audit metadata
// (`pinnedAt`, `pinnedBy`, `reason`, `previous`), and atomically roll back to
// either the previous override or the manifest/compiled default.
import { Fail } from '../../../backend/plugin-api/errors.ts';
import {
  DEPENDENCY_DESCRIPTOR_MAP,
  MANAGED_DEP_IDS,
  type DepOverrideRecord,
  type DepOverrideSnapshot,
  type ManagedDepId,
  type SetOverrideInput,
} from '../../../backend/plugin-api/artifacts.ts';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { changedOnDisk, missing, read as readUserFile, write as writeUserFile, type Sig } from '../../../backend/plugin-api/userfile.ts';
import type { Logger } from '../../../backend/plugin-api/log.ts';

export type { DepOverrideRecord, DepOverrideSnapshot, SetOverrideInput };

const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const MAX_REASON_CHARS = 256;

export interface RollbackResult {
  readonly rolledBack: boolean;
  readonly mode: 'removed' | 'restored_previous' | 'none';
  readonly previous?: DepOverrideRecord;
  readonly active?: DepOverrideRecord;
}

const bad = (msg: string) => new Fail('bad_request', 400, msg);

export function isManagedDepId(id: string): id is ManagedDepId {
  return (MANAGED_DEP_IDS as readonly string[]).includes(id);
}

function cleanReason(reason: string | undefined): string | undefined {
  if (reason === undefined) return undefined;
  const trimmed = reason.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > MAX_REASON_CHARS || CONTROL_RE.test(trimmed)) {
    throw bad(`reason must be at most ${MAX_REASON_CHARS} printable characters`);
  }
  return trimmed;
}

function cleanActor(actor: string | undefined): string {
  const trimmed = (actor ?? '').trim();
  if (!trimmed || CONTROL_RE.test(trimmed)) return 'unknown';
  return trimmed.slice(0, 128);
}

function validateOverrideSnapshot(id: ManagedDepId, input: SetOverrideInput, pinnedAt: string, pinnedBy: string): DepOverrideSnapshot {
  const reason = cleanReason(input.reason);
  const meta = { pinnedAt, pinnedBy: cleanActor(pinnedBy), ...(reason ? { reason } : {}) };
  return DEPENDENCY_DESCRIPTOR_MAP[id].validateCompat(input, meta);
}

function stripPrevious(rec: DepOverrideRecord): DepOverrideSnapshot {
  const { previous: _prev, ...snap } = rec;
  return snap;
}

// One request can contain 128 KiB. Keep room for every active pin, its
// predecessor and the on-disk representation with indentation.
const MAX_OVERRIDE_BYTES = 8 << 20;
type Overrides = Map<ManagedDepId, DepOverrideRecord>;
const invalid = () => new Fail('overrides_invalid', 409);
const changed = () => new Fail('overrides_changed', 409);

function parseOverrides(bytes: Buffer): Overrides {
  const file = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (
    file?.version !== 1 ||
    !file.overrides ||
    typeof file.overrides !== 'object' ||
    Array.isArray(file.overrides) ||
    Object.keys(file).length !== 2
  )
    throw invalid();
  const result: Overrides = new Map();
  for (const [id, value] of Object.entries(file.overrides)) {
    if (!isManagedDepId(id) || !value || typeof value !== 'object') throw invalid();
    const raw = value as DepOverrideRecord;
    const snapshot = (entry: DepOverrideSnapshot) => {
      if (typeof entry.pinnedAt !== 'string' || !Number.isFinite(Date.parse(entry.pinnedAt)) || typeof entry.pinnedBy !== 'string')
        throw invalid();
      return validateOverrideSnapshot(id, entry, entry.pinnedAt, entry.pinnedBy);
    };
    const record = { ...snapshot(raw), ...(raw.previous ? { previous: snapshot(raw.previous) } : {}) };
    // A newer or partially understood field would be lost on the next save.
    if (!isDeepStrictEqual(JSON.parse(JSON.stringify(record)), raw)) throw invalid();
    result.set(id, record);
  }
  return result;
}

export class OverridesStore {
  readonly path: string;
  private readonly logger?: Logger;
  private readonly now: () => number;
  private overrides: Overrides = new Map();
  private revision: string = randomUUID();
  private announced: string;
  private unreadable = false;
  private sig?: Sig;
  private saved: Buffer | null = null;

  constructor(o: { readonly path: string; readonly logger?: Logger; readonly now?: () => number }) {
    this.path = o.path;
    this.logger = o.logger;
    this.now = o.now ?? Date.now;
    this.load();
    this.announced = this.revision;
  }

  private load(force = false): boolean {
    if (!this.path) return false;
    try {
      if (!force && this.sig !== undefined && !changedOnDisk(this.path, this.sig, { private: true })) return false;
      const { data: bytes, sig } = readUserFile(this.path, { private: true, maxBytes: MAX_OVERRIDE_BYTES });
      if (!bytes && (this.saved || this.unreadable)) throw invalid();
      if (!this.unreadable && (bytes === this.saved || (bytes && this.saved?.equals(bytes)))) {
        this.sig = sig;
        return false;
      }
      const records = bytes ? parseOverrides(bytes) : new Map();
      this.sig = sig;
      this.publish(records, bytes);
      return true;
    } catch {
      this.sig = undefined;
      if (this.unreadable) return false;
      this.unreadable = true;
      this.revision = randomUUID();
      this.overrides.clear();
      this.logger?.('deps overrides: file is unreadable or incompatible, changes suspended');
      return true;
    }
  }

  private publish(records: Overrides, bytes: Buffer | null) {
    this.overrides = records;
    this.saved = bytes;
    this.unreadable = false;
    this.revision = randomUUID();
  }

  snapshot() {
    this.load();
    return {
      overrideRevision: this.revision,
      overridesInvalid: this.unreadable,
      overrides: Object.fromEntries(this.overrides) as Partial<Record<ManagedDepId, DepOverrideRecord>>,
    };
  }

  get(id: ManagedDepId) {
    this.load();
    return this.overrides.get(id);
  }

  requireRevision(expected?: string): string {
    this.load(true);
    if (this.unreadable) throw invalid();
    if (expected !== undefined && expected !== this.revision) throw changed();
    return this.revision;
  }

  private save(next: Overrides, expected: string) {
    const sorted = Object.fromEntries([...next].sort(([a], [b]) => a.localeCompare(b)));
    const bytes = Buffer.from(JSON.stringify({ version: 1, overrides: sorted }, null, 2) + '\n');
    if (bytes.length > MAX_OVERRIDE_BYTES) throw bad('override file too large');
    this.requireRevision(expected);
    if (this.path) {
      this.sig = writeUserFile(this.path, bytes, { expected: this.sig ?? missing, private: true, changed });
    }
    this.publish(next, bytes);
    this.announced = this.revision;
  }

  setOverride(id: ManagedDepId, input: SetOverrideInput, pinnedBy: string, expected: string): DepOverrideRecord {
    this.requireRevision(expected);
    const snap = validateOverrideSnapshot(id, input, new Date(this.now()).toISOString(), pinnedBy);
    const existing = this.overrides.get(id);
    const record = existing ? { ...snap, previous: stripPrevious(existing) } : snap;
    this.save(new Map(this.overrides).set(id, record), expected);
    return record;
  }

  rollbackOverride(id: ManagedDepId, opts: { readonly toPrevious?: boolean; readonly expectedRevision?: string } = {}): RollbackResult {
    const revision = this.requireRevision(opts.expectedRevision);
    const existing = this.overrides.get(id);
    if (!existing) return { rolledBack: false, mode: 'none' };
    const next = new Map(this.overrides);
    if (opts.toPrevious) {
      if (!existing.previous) return { rolledBack: false, mode: 'none' };
      const restored = { ...existing.previous };
      next.set(id, restored);
      this.save(next, revision);
      return { rolledBack: true, mode: 'restored_previous', previous: existing, active: restored };
    }
    next.delete(id);
    this.save(next, revision);
    return { rolledBack: true, mode: 'removed', previous: existing };
  }

  reload() {
    this.load(true);
    if (this.announced === this.revision) return false;
    this.announced = this.revision;
    return true;
  }
}
