// Persisted hubs.json store (mode 0600) and orphaned `hub-*` partition cleanup.
import { readdirSync, rmSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { validInstance } from '../../../backend/shared/lib/brand';
import { CONTRACT_LIMITS, isValidHubBinary, isValidSpkiPin, isValidWssHubUrl, type HubAddress } from '../../../web/src/host/contract';
import { HUB_DIR_PREFIX } from '../origin';
import { isValidHubId } from '../policy';
import { writeAtomic } from '../unlockStore';
import {
  CONTROL_CHARS,
  HUBS_FILE,
  HubKeyMismatchError,
  isPlainObject,
  MAX_PAIRED_HUBS,
  normalizePubkeyHex,
  type StoredHubRecord,
} from './types';

const MAX_HUBS_FILE_BYTES = 256 * 1024;

interface PersistedHubsFile {
  version: 1;
  hubs: StoredHubRecord[];
}

function sanitizeStoredAddress(raw: unknown): HubAddress | undefined {
  if (!isPlainObject(raw) || typeof raw.kind !== 'string' || !raw.kind || raw.kind.length > 32 || CONTROL_CHARS.test(raw.kind)) {
    return undefined;
  }
  if (raw.kind === 'ssh') {
    if (
      typeof raw.target !== 'string' ||
      !raw.target.trim() ||
      raw.target.length > CONTRACT_LIMITS.maxSshTargetLen ||
      CONTROL_CHARS.test(raw.target)
    ) {
      return undefined;
    }
    const out: { kind: 'ssh'; target: string; instance?: string; binary?: string } = { kind: 'ssh', target: raw.target.trim() };
    if (raw.instance !== undefined && raw.instance !== '') {
      if (typeof raw.instance !== 'string' || !validInstance(raw.instance)) return undefined;
      out.instance = raw.instance;
    }
    if (raw.binary !== undefined && raw.binary !== '') {
      if (!isValidHubBinary(raw.binary)) return undefined;
      out.binary = raw.binary;
    }
    return out;
  }
  if (raw.kind === 'wss') {
    // wss:// only, without credentials, and a pin of the one form the dialer takes.
    const url = typeof raw.url === 'string' ? raw.url.trim() : undefined;
    if (!isValidWssHubUrl(url)) return undefined;
    const out: { kind: 'wss'; url: string; spkiPin?: string } = { kind: 'wss', url };
    if (raw.spkiPin !== undefined && raw.spkiPin !== '') {
      if (!isValidSpkiPin(raw.spkiPin)) return undefined;
      out.spkiPin = raw.spkiPin;
    }
    return out;
  }
  if (raw.kind === 'rtc') {
    if (typeof raw.hubId !== 'string' || !isValidHubId(raw.hubId)) return undefined;
    const out: { kind: 'rtc'; hubId: string; cloudUrl?: string } = { kind: 'rtc', hubId: raw.hubId };
    if (raw.cloudUrl !== undefined && raw.cloudUrl !== '') {
      if (typeof raw.cloudUrl !== 'string' || raw.cloudUrl.length > CONTRACT_LIMITS.maxWebUrlLen || CONTROL_CHARS.test(raw.cloudUrl)) {
        return undefined;
      }
      out.cloudUrl = raw.cloudUrl.trim();
    }
    return out;
  }
  // Preserve unknown future address kinds untouched (PLAN.md §6.6).
  return { ...raw, kind: raw.kind } as HubAddress;
}

function sanitizeStoredHub(raw: unknown): StoredHubRecord | undefined {
  if (!isPlainObject(raw)) return undefined;
  if (typeof raw.id !== 'string' || !isValidHubId(raw.id) || raw.id === 'local') return undefined;
  if (typeof raw.name !== 'string' || !raw.name.trim() || raw.name.length > CONTRACT_LIMITS.maxHubNameLen || CONTROL_CHARS.test(raw.name)) {
    return undefined;
  }
  const pubkey = normalizePubkeyHex(raw.pubkey);
  if (!pubkey) return undefined;
  const address = sanitizeStoredAddress(raw.address);
  if (!address) return undefined;
  const out: StoredHubRecord = {
    id: raw.id,
    name: raw.name.trim(),
    address,
    pubkey,
  };
  if (typeof raw.notifications === 'boolean') out.notifications = raw.notifications;
  if (typeof raw.build === 'string' && raw.build.length <= CONTRACT_LIMITS.maxHubBuildLen) out.build = raw.build;
  if (typeof raw.apiVersion === 'number' && Number.isInteger(raw.apiVersion) && raw.apiVersion >= 1) out.apiVersion = raw.apiVersion;
  if (typeof raw.deviceId === 'string' && raw.deviceId.length > 0 && raw.deviceId.length <= 128 && !CONTROL_CHARS.test(raw.deviceId)) {
    out.deviceId = raw.deviceId;
  }
  return out;
}

/** Reads a file up to `maxBytes` without following symlinks (`O_NOFOLLOW`). */
async function readBoundedFile(file: string, maxBytes: number): Promise<string | undefined> {
  const { constants } = await import('node:fs');
  const { open } = await import('node:fs/promises');
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch {
    return undefined;
  }
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size > maxBytes) return undefined;
    const buf = Buffer.alloc(st.size);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
}

/** Persistent store for `<userData>/hubs.json` (mode `0600`). Enforces permanent
 * backend pubkey pinning per `hubId` and preserves unknown future address `kind`
 * entries verbatim across load/save cycles. */
export class HubsStore {
  readonly file: string;
  private records: StoredHubRecord[] = [];
  private loaded = false;

  constructor(userDataDir: string) {
    this.file = join(userDataDir, HUBS_FILE);
  }

  async load(): Promise<readonly StoredHubRecord[]> {
    const text = await readBoundedFile(this.file, MAX_HUBS_FILE_BYTES);
    this.loaded = true;
    if (text === undefined) {
      this.records = [];
      return this.list();
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      this.records = [];
      return this.list();
    }
    if (!isPlainObject(parsed) || parsed.version !== 1 || !Array.isArray(parsed.hubs)) {
      this.records = [];
      return this.list();
    }
    const seen = new Set<string>();
    const out: StoredHubRecord[] = [];
    for (const item of parsed.hubs) {
      if (out.length >= MAX_PAIRED_HUBS) break;
      const rec = sanitizeStoredHub(item);
      if (!rec || seen.has(rec.id)) continue;
      seen.add(rec.id);
      out.push(rec);
    }
    this.records = out;
    return this.list();
  }

  list(): StoredHubRecord[] {
    return this.records.map((r) => ({ ...r, address: { ...r.address } }));
  }

  get(hubId: string): StoredHubRecord | undefined {
    const r = this.records.find((x) => x.id === hubId);
    return r ? { ...r, address: { ...r.address } } : undefined;
  }

  /** Persists a newly paired hub or updates metadata for an existing hub.
   * Throws `HubKeyMismatchError` if `record.id` already exists with a different
   * pinned backend static public key! */
  async upsert(record: StoredHubRecord): Promise<StoredHubRecord> {
    if (!this.loaded) await this.load();
    const clean = sanitizeStoredHub(record);
    if (!clean) throw new Error('invalid hub record');
    const idx = this.records.findIndex((x) => x.id === clean.id);
    if (idx >= 0) {
      const prev = this.records[idx]!;
      if (prev.pubkey !== clean.pubkey) {
        throw new HubKeyMismatchError(`hub ${clean.id} pubkey mismatch (pinned key differs from offered key)`);
      }
      const merged: StoredHubRecord = {
        ...prev,
        ...clean,
        pubkey: prev.pubkey, // pinned permanently
        notifications: clean.notifications ?? prev.notifications,
        build: clean.build ?? prev.build,
        apiVersion: clean.apiVersion ?? prev.apiVersion,
        deviceId: clean.deviceId ?? prev.deviceId,
      };
      this.records[idx] = merged;
      await this.save();
      return { ...merged, address: { ...merged.address } };
    }
    if (this.records.length >= MAX_PAIRED_HUBS) {
      throw new Error(`at most ${MAX_PAIRED_HUBS} paired hubs allowed`);
    }
    this.records.push(clean);
    await this.save();
    return { ...clean, address: { ...clean.address } };
  }

  /** Updates non-security metadata (build, apiVersion, notifications, deviceId, name)
   * without touching `pubkey` or unknown address fields. */
  async patchMetadata(
    hubId: string,
    patch: Partial<Pick<StoredHubRecord, 'name' | 'notifications' | 'build' | 'apiVersion' | 'deviceId'>>,
  ): Promise<StoredHubRecord | undefined> {
    if (!this.loaded) await this.load();
    const idx = this.records.findIndex((x) => x.id === hubId);
    if (idx < 0) return undefined;
    const prev = this.records[idx]!;
    const next: StoredHubRecord = { ...prev };
    if (
      typeof patch.name === 'string' &&
      patch.name.trim() &&
      patch.name.length <= CONTRACT_LIMITS.maxHubNameLen &&
      !CONTROL_CHARS.test(patch.name)
    ) {
      next.name = patch.name.trim();
    }
    if (typeof patch.notifications === 'boolean') next.notifications = patch.notifications;
    if (typeof patch.build === 'string' && patch.build.length <= CONTRACT_LIMITS.maxHubBuildLen) next.build = patch.build;
    if (typeof patch.apiVersion === 'number' && Number.isInteger(patch.apiVersion) && patch.apiVersion >= 1) {
      next.apiVersion = patch.apiVersion;
    }
    if (
      typeof patch.deviceId === 'string' &&
      patch.deviceId.length > 0 &&
      patch.deviceId.length <= 128 &&
      !CONTROL_CHARS.test(patch.deviceId)
    ) {
      next.deviceId = patch.deviceId;
    }
    this.records[idx] = next;
    await this.save();
    return { ...next, address: { ...next.address } };
  }

  async remove(hubId: string): Promise<boolean> {
    if (!this.loaded) await this.load();
    const before = this.records.length;
    this.records = this.records.filter((x) => x.id !== hubId);
    if (this.records.length === before) return false;
    await this.save();
    return true;
  }

  async save(): Promise<void> {
    const payload: PersistedHubsFile = { version: 1, hubs: this.records };
    await writeAtomic(this.file, JSON.stringify(payload, null, 2) + '\n');
  }
}

/** Deletes `<userDataDir>/Partitions/hub-<id>` directories that are not present
 * in `allowedHubIds`. Never follows symlinks and verifies strict containment
 * inside `Partitions/`. Returns the removed directory names. */
export function cleanupOrphanedHubDirs(
  userDataDir: string,
  allowedHubIds: ReadonlySet<string>,
  platform: string = process.platform,
): string[] {
  if (!userDataDir) return [];
  const partitionsDir = resolve(join(userDataDir, 'Partitions'));
  let entries;
  try {
    entries = readdirSync(partitionsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const caseInsensitive = platform === 'darwin' || platform === 'win32';
  const allowedLower = caseInsensitive ? new Set([...allowedHubIds].map((id) => id.toLowerCase())) : undefined;
  const removed: string[] = [];

  for (const entry of entries) {
    if (!entry.name.startsWith(HUB_DIR_PREFIX)) continue;
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    const id = entry.name.slice(HUB_DIR_PREFIX.length);
    const keep = allowedHubIds.has(id) || (allowedLower !== undefined && allowedLower.has(id.toLowerCase()));
    if (keep) continue;
    const full = resolve(partitionsDir, entry.name);
    if (!full.startsWith(partitionsDir + sep)) continue;
    try {
      rmSync(full, { recursive: true, force: true });
      removed.push(entry.name);
    } catch {
      // ignore locked/in-use files during startup sweep
    }
  }
  return removed;
}

/** Removes `<userDataDir>/Partitions/hub-<hubId>` safely without path traversal. */
export function removeHubPartitionDir(userDataDir: string, hubId: string): boolean {
  if (!userDataDir || !isValidHubId(hubId)) return false;
  const partitionsDir = resolve(join(userDataDir, 'Partitions'));
  const target = resolve(partitionsDir, `${HUB_DIR_PREFIX}${hubId}`);
  if (!target.startsWith(partitionsDir + sep)) return false;
  try {
    rmSync(target, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}
