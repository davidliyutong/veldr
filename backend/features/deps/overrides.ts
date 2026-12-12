// Persistent manual version/pin overrides (`deps-overrides.json`, mode 0600,
// atomic via userfile.write).
//
// Admins can pin an explicit version + verified digest for any managed
// dependency (including air-gapped overrides), inspect audit metadata
// (`pinnedAt`, `pinnedBy`, `reason`, `previous`), and atomically roll back to
// either the previous override or the manifest/compiled default.
import { Fail } from '#kernel/fail.ts';
import {
  MANAGED_DEP_IDS,
  isSafeFilename,
  isValidSemver,
  isValidSha256,
  isValidSha512Sri,
  isValidVersionTag,
  type AiRuntimeArtifactPin,
  type ManagedDepId,
  type SubscriptionGatePin,
} from '#shared/artifacts/manifest.ts';
import { validateCatalogModels, type CatalogModel } from '#shared/artifacts/model-catalog.ts';
import { read as readUserFile, sameSig, stat as statUserFile, write as writeUserFile, type Sig } from '#shared/host/userfile.ts';
import type { Logger } from '#shared/lib/log.ts';

const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const SAFE_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const MAX_REASON_CHARS = 256;
const MAX_ARTIFACT_BYTES = 2 * 1024 * 1024 * 1024;

export interface DepOverrideSnapshot {
  readonly version: string;
  readonly file?: string;
  readonly integrity?: string;
  readonly entry?: string;
  readonly entrySha256?: string;
  readonly sha256?: string;
  readonly sha256ByFile?: Readonly<Record<string, string>>;
  readonly minVersion?: string;
  readonly gates?: Readonly<Record<string, SubscriptionGatePin>>;
  readonly artifacts?: Readonly<Record<string, AiRuntimeArtifactPin>>;
  readonly models?: readonly CatalogModel[];
  readonly pinnedAt: string;
  readonly pinnedBy: string;
  readonly reason?: string;
}

export interface DepOverrideRecord extends DepOverrideSnapshot {
  readonly previous?: DepOverrideSnapshot;
}

export interface SetOverrideInput {
  readonly version?: string;
  readonly file?: string;
  readonly integrity?: string;
  readonly entry?: string;
  readonly entrySha256?: string;
  readonly sha256?: string;
  readonly sha256ByFile?: Readonly<Record<string, string>>;
  readonly minVersion?: string;
  readonly gates?: Readonly<Record<string, SubscriptionGatePin>>;
  readonly artifacts?: Readonly<Record<string, AiRuntimeArtifactPin>>;
  readonly models?: readonly CatalogModel[];
  readonly reason?: string;
}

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

function validateSha256Map(map: Readonly<Record<string, string>>, label: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(map)) {
    if (!isSafeFilename(k)) throw bad(`${label}: unsafe filename ${JSON.stringify(k)}`);
    if (!isValidSha256(v)) throw bad(`${label}[${k}]: must be a 64-character lowercase hex sha256`);
    out[k] = v;
  }
  return out;
}

function validateGates(gates: Readonly<Record<string, SubscriptionGatePin>>): Record<string, SubscriptionGatePin> {
  const out: Record<string, SubscriptionGatePin> = {};
  for (const [kind, gate] of Object.entries(gates)) {
    if (!SAFE_KEY_RE.test(kind)) throw bad(`gates: invalid agent kind ${JSON.stringify(kind)}`);
    if (gate.minVersion !== undefined && !isValidSemver(gate.minVersion)) {
      throw bad(`gates[${kind}].minVersion must be a valid semver string`);
    }
    if (gate.verified !== undefined && typeof gate.verified !== 'boolean') {
      throw bad(`gates[${kind}].verified must be a boolean`);
    }
    out[kind] = {
      ...(gate.minVersion !== undefined ? { minVersion: gate.minVersion } : {}),
      ...(gate.verified !== undefined ? { verified: gate.verified } : {}),
    };
  }
  return out;
}

function validateRuntimeArtifacts(artifacts: Readonly<Record<string, AiRuntimeArtifactPin>>): Record<string, AiRuntimeArtifactPin> {
  const out: Record<string, AiRuntimeArtifactPin> = {};
  for (const [plat, art] of Object.entries(artifacts)) {
    if (!SAFE_KEY_RE.test(plat)) throw bad(`artifacts: invalid platform ${JSON.stringify(plat)}`);
    if (!isSafeFilename(art.name)) throw bad(`artifacts[${plat}].name: unsafe filename`);
    if (!isValidSha256(art.sha256)) throw bad(`artifacts[${plat}].sha256 must be a 64-character lowercase hex sha256`);
    if (!Number.isSafeInteger(art.sizeBytes) || art.sizeBytes <= 0 || art.sizeBytes > MAX_ARTIFACT_BYTES) {
      throw bad(`artifacts[${plat}].sizeBytes must be a positive integer`);
    }
    out[plat] = { name: art.name, sha256: art.sha256, sizeBytes: art.sizeBytes };
  }
  return out;
}

function validateOverrideSnapshot(id: ManagedDepId, input: SetOverrideInput, pinnedAt: string, pinnedBy: string): DepOverrideSnapshot {
  const reason = cleanReason(input.reason);
  const base = { pinnedAt, pinnedBy: cleanActor(pinnedBy), ...(reason ? { reason } : {}) };

  switch (id) {
    case 'claude-agent-sdk': {
      if (!input.version || !isValidSemver(input.version)) {
        throw bad('claude-agent-sdk override requires a valid semver version');
      }
      if (!input.integrity || !isValidSha512Sri(input.integrity)) {
        throw bad('claude-agent-sdk override requires a valid sha512-<base64> integrity digest');
      }
      if (!input.entrySha256 || !isValidSha256(input.entrySha256)) {
        throw bad('claude-agent-sdk override requires a valid 64-character lowercase hex entrySha256');
      }
      const file = input.file ?? `claude-agent-sdk-${input.version}.tgz`;
      if (!isSafeFilename(file)) throw bad('claude-agent-sdk override file is not a safe filename');
      const entry = input.entry ?? 'sdk.mjs';
      if (!isSafeFilename(entry)) throw bad('claude-agent-sdk override entry is not a safe filename');
      return {
        ...base,
        version: input.version,
        file,
        integrity: input.integrity,
        entry,
        entrySha256: input.entrySha256,
      };
    }

    case 'subscription-gates': {
      if (input.minVersion !== undefined && !isValidSemver(input.minVersion)) {
        throw bad('subscription-gates override minVersion must be a valid semver string');
      }
      const gates = input.gates ? validateGates(input.gates) : undefined;
      if (!input.minVersion && (!gates || Object.keys(gates).length === 0)) {
        throw bad('subscription-gates override requires minVersion or a non-empty gates map');
      }
      const version = input.version ?? input.minVersion ?? 'custom';
      if (!isValidVersionTag(version)) throw bad('subscription-gates override version is invalid');
      return {
        ...base,
        version,
        ...(input.minVersion ? { minVersion: input.minVersion } : {}),
        ...(gates ? { gates } : {}),
      };
    }

    case 'code-server': {
      if (!input.version || !isValidSemver(input.version)) {
        throw bad('code-server override requires a valid semver version');
      }
      if (input.sha256 !== undefined && !isValidSha256(input.sha256)) {
        throw bad('code-server override sha256 must be a 64-character lowercase hex digest');
      }
      const sha256ByFile = input.sha256ByFile ? validateSha256Map(input.sha256ByFile, 'sha256ByFile') : undefined;
      return {
        ...base,
        version: input.version,
        ...(input.sha256 ? { sha256: input.sha256 } : {}),
        ...(sha256ByFile ? { sha256ByFile } : {}),
      };
    }

    case 'ai-runtime': {
      if (!input.version || !isValidSemver(input.version)) {
        throw bad('ai-runtime override requires a valid semver version');
      }
      if (input.sha256 !== undefined && !isValidSha256(input.sha256)) {
        throw bad('ai-runtime override sha256 must be a 64-character lowercase hex digest');
      }
      const artifacts = input.artifacts ? validateRuntimeArtifacts(input.artifacts) : undefined;
      return {
        ...base,
        version: input.version,
        ...(input.sha256 ? { sha256: input.sha256 } : {}),
        ...(artifacts ? { artifacts } : {}),
      };
    }

    case 'model-catalog': {
      if (!input.version || !isValidVersionTag(input.version)) {
        throw bad('model-catalog override requires a valid version');
      }
      if (input.sha256 !== undefined && !isValidSha256(input.sha256)) {
        throw bad('model-catalog override sha256 must be a 64-character lowercase hex digest');
      }
      let models: readonly CatalogModel[] | undefined;
      if (input.models !== undefined) {
        try {
          models = validateCatalogModels(input.models);
        } catch (e) {
          throw bad((e as Error).message);
        }
      }
      return {
        ...base,
        version: input.version,
        ...(input.sha256 ? { sha256: input.sha256 } : {}),
        ...(models ? { models } : {}),
      };
    }
  }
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
