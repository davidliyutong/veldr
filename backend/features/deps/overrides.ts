// Persistent manual version/pin overrides (`deps-overrides.json`, mode 0600,
// atomic via userfile.write).
//
// Admins can pin an explicit version + verified digest for any managed
// dependency (including air-gapped overrides), inspect audit metadata
// (`pinnedAt`, `pinnedBy`, `reason`, `previous`), and atomically roll back to
// either the previous override or the manifest/compiled default.
import { Fail } from '#kernel/fail.ts';
import {
  DEPENDENCY_DESCRIPTOR_MAP,
  MANAGED_DEP_IDS,
  type DepOverrideRecord,
  type DepOverrideSnapshot,
  type ManagedDepId,
  type SetOverrideInput,
} from '#shared/artifacts/index.ts';
import { read as readUserFile, sameSig, stat as statUserFile, write as writeUserFile, type Sig } from '#shared/host/userfile.ts';
import type { Logger } from '#shared/lib/log.ts';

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
  if (!trimmed || CONTROL_RE.test(trimmed)) return 'admin';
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

export class OverridesStore {
  readonly path: string;
  private readonly logger?: Logger;
  private readonly now: () => number;
  private overrides = new Map<ManagedDepId, DepOverrideRecord>();
  private sig: Sig = { exists: false, mtimeNs: 0n, size: 0 };
  private loaded = false;

  constructor(o: { readonly path: string; readonly logger?: Logger; readonly now?: () => number }) {
    this.path = o.path;
    this.logger = o.logger;
    this.now = o.now ?? Date.now;
    this.load();
  }

  /** Reloads deps-overrides.json from disk when its signature changed. */
  load(): boolean {
    if (!this.path) {
      this.loaded = true;
      return false;
    }
    const curSig = statUserFile(this.path);
    if (this.loaded && sameSig(curSig, this.sig)) return false;
    this.loaded = true;
    try {
      const r = readUserFile(this.path);
      this.sig = r.sig;
      this.overrides.clear();
      if (r.data === null) return true;
      const parsed = JSON.parse(r.data.toString('utf8')) as { version?: unknown; overrides?: Record<string, unknown> };
      if (parsed?.version !== 1 || !parsed.overrides || typeof parsed.overrides !== 'object') {
        this.logger?.(`deps overrides: ignoring invalid ${this.path}`);
        return true;
      }
      for (const [id, raw] of Object.entries(parsed.overrides)) {
        if (!isManagedDepId(id) || !raw || typeof raw !== 'object') continue;
        const rObj = raw as Partial<DepOverrideRecord>;
        try {
          const snap = validateOverrideSnapshot(
            id,
            rObj,
            typeof rObj.pinnedAt === 'string' ? rObj.pinnedAt : new Date(this.now()).toISOString(),
            typeof rObj.pinnedBy === 'string' ? rObj.pinnedBy : 'admin',
          );
          let previous: DepOverrideSnapshot | undefined;
          if (rObj.previous && typeof rObj.previous === 'object') {
            try {
              previous = validateOverrideSnapshot(
                id,
                rObj.previous,
                typeof rObj.previous.pinnedAt === 'string' ? rObj.previous.pinnedAt : snap.pinnedAt,
                typeof rObj.previous.pinnedBy === 'string' ? rObj.previous.pinnedBy : 'admin',
              );
            } catch {
              // Drop invalid previous snapshot rather than rejecting valid active override.
            }
          }
          this.overrides.set(id, previous ? { ...snap, previous } : snap);
        } catch (e) {
          this.logger?.(`deps overrides: skipping invalid override for ${id}: ${(e as Error).message}`);
        }
      }
      return true;
    } catch (e) {
      this.logger?.(`deps overrides: reading ${this.path}: ${(e as Error).message}`);
      return false;
    }
  }

  private save(): void {
    if (!this.path) return;
    const sorted = Object.fromEntries([...this.overrides.entries()].sort(([a], [b]) => a.localeCompare(b)));
    this.sig = writeUserFile(this.path, JSON.stringify({ version: 1, overrides: sorted }, null, 2) + '\n');
  }

  get(id: ManagedDepId): DepOverrideRecord | undefined {
    this.load();
    return this.overrides.get(id);
  }

  all(): Readonly<Partial<Record<ManagedDepId, DepOverrideRecord>>> {
    this.load();
    return Object.fromEntries(this.overrides.entries()) as Partial<Record<ManagedDepId, DepOverrideRecord>>;
  }

  /** Validates version/digest fields, snapshots any prior override into `previous`,
   * and atomically persists `deps-overrides.json` (mode 0600). */
  setOverride(id: ManagedDepId, input: SetOverrideInput, pinnedBy: string): DepOverrideRecord {
    this.load();
    const pinnedAt = new Date(this.now()).toISOString();
    const snap = validateOverrideSnapshot(id, input, pinnedAt, pinnedBy);
    const existing = this.overrides.get(id);
    const record: DepOverrideRecord = existing ? { ...snap, previous: stripPrevious(existing) } : snap;
    this.overrides.set(id, record);
    this.save();
    return record;
  }

  /** Atomically removes the override for `id` (returning to manifest/compiled pin),
   * or restores `previous` when `opts.toPrevious` is true and a previous snapshot exists. */
  rollbackOverride(id: ManagedDepId, opts: { readonly toPrevious?: boolean } = {}): RollbackResult {
    this.load();
    const existing = this.overrides.get(id);
    if (!existing) return { rolledBack: false, mode: 'none' };

    if (opts.toPrevious && existing.previous) {
      const restored: DepOverrideRecord = { ...existing.previous };
      this.overrides.set(id, restored);
      this.save();
      return { rolledBack: true, mode: 'restored_previous', previous: existing, active: restored };
    }

    this.overrides.delete(id);
    this.save();
    return { rolledBack: true, mode: 'removed', previous: existing };
  }

  /** Reloads deps-overrides.json when modified externally on disk. */
  reload(): boolean {
    if (!this.path) return false;
    if (sameSig(statUserFile(this.path), this.sig)) return false;
    return this.load();
  }
}
