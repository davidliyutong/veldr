// @state hub-partitions | desktop instance and paired hub id | pairing changes and manifest integrity | recover the manifest before changing records | explicit persisted unpair only | Desktop pairing manifest
// Persisted hubs.json store (mode 0600) and explicit `hub-*` partition removal.
import { lstatSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { validInstance } from '../../../backend/shared/lib/brand';
import { CONTRACT_LIMITS, isValidHubBinary, isValidSpkiPin, isValidWssHubUrl, type HubAddress } from '@workspace/desktop-contract';
import { HUB_DIR_PREFIX } from '../origin';
import { capturePartition } from '../partition';
import { isValidHubId } from '../policy';
import { writeAtomic } from '../unlockStore';
import {
  CONTROL_CHARS,
  HUBS_FILE,
  HubKeyMismatchError,
  isKnownAddressKind,
  isPlainObject,
  MAX_PAIRED_HUBS,
  normalizePubkeyHex,
  type StoredHubRecord,
  type CatalogStatus,
  type PartitionEvidence,
  type PartitionOutcome,
} from './types';

const MAX_HUBS_FILE_BYTES = 256 * 1024;
const readFailure = (e: unknown): CatalogStatus => (e instanceof Error && e.message === 'oversized' ? 'oversized' : 'unreadable');

interface PartitionCleanup {
  detach(): Promise<boolean | void>;
  clear(): Promise<boolean | void>;
}

interface FileSig {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly ctimeNs: bigint;
  readonly mtimeNs: bigint;
}

interface CatalogSnapshot {
  readonly text: string;
  readonly sig: FileSig;
}

class RemovalAbortedError extends Error {}

function sameFileSig(a: FileSig, b: FileSig): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs;
}

function sameSnapshot(a: CatalogSnapshot | undefined, b: CatalogSnapshot | undefined): boolean {
  if (!a || !b) return a === b;
  return a.text === b.text && sameFileSig(a.sig, b.sig);
}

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

// A missing catalog permits first use only while no previous hub
// partition exists. Do not follow a redirected Partitions directory.
function partitionRoot(file: string) {
  const root = join(dirname(file), 'Partitions');
  const stat = lstatSync(root, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error('unsafe partition root');
  return stat ? root : undefined;
}
function hasPartitions(file: string) {
  const root = partitionRoot(file);
  return !!root && readdirSync(root).some((name) => name.toLowerCase().startsWith(HUB_DIR_PREFIX));
}

/** Reads a file up to `maxBytes` without following symlinks (`O_NOFOLLOW`),
 * returning both its decoded UTF-8 text and its verified file signature. */
async function readBoundedFile(file: string, maxBytes: number): Promise<CatalogSnapshot | undefined> {
  const original = lstatSync(file, { throwIfNoEntry: false, bigint: true });
  if (!original) return;
  if (!original.isFile() || original.nlink !== 1n) throw new Error('unreadable');
  const { constants } = await import('node:fs');
  const { open } = await import('node:fs/promises');
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const st = await handle.stat({ bigint: true });
    const sig: FileSig = { dev: st.dev, ino: st.ino, size: st.size, ctimeNs: st.ctimeNs, mtimeNs: st.mtimeNs };
    if (!st.isFile() || !sameFileSig(original, sig)) throw new Error('unreadable');
    if (st.size > maxBytes) throw new Error('oversized');
    const buf = Buffer.alloc(Number(st.size));
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    if (
      bytesRead !== buf.length ||
      !sameFileSig(await handle.stat({ bigint: true }), sig) ||
      !sameFileSig(lstatSync(file, { bigint: true }), sig)
    )
      throw new Error('incomplete read');
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(buf), sig };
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
  private source?: CatalogSnapshot;
  private pending = Promise.resolve();
  private readonly detaching = new Map<string, { pubkey: string; current: () => boolean }>();
  status: CatalogStatus = 'initial';
  private readonly counts = new Map<PartitionOutcome, number>();
  private record(outcome: PartitionOutcome) {
    const count = (this.counts.get(outcome) ?? 0) + 1;
    this.counts.set(outcome, count);
    try {
      this.report?.({ catalog: this.status, outcome, count });
    } catch {
      /* Diagnostics cannot change a removal decision. */
    }
  }

  constructor(
    userDataDir: string,
    private readonly report?: (decision: PartitionEvidence) => void,
    private readonly commitFile: typeof writeAtomic = writeAtomic,
  ) {
    this.file = join(userDataDir, HUBS_FILE);
  }

  get writable(): boolean {
    return this.status === 'complete' || this.status === 'missing';
  }

  load(): Promise<readonly StoredHubRecord[]> {
    return this.enqueue(async () => {
      const records = await this.readCatalog();
      if (!this.writable) this.record('blocked');
      return records;
    });
  }

  private async readCatalog(): Promise<readonly StoredHubRecord[]> {
    this.records = [];
    this.source = undefined;
    try {
      this.source = await readBoundedFile(this.file, MAX_HUBS_FILE_BYTES);
      if (this.source === undefined) {
        this.status = hasPartitions(this.file) ? 'missing_with_partitions' : 'missing';
        return [];
      }
    } catch (e) {
      this.status = readFailure(e);
      return [];
    }
    this.status = 'invalid';
    let parsed: unknown;
    try {
      parsed = JSON.parse(this.source.text);
    } catch {
      return [];
    }
    if (!isPlainObject(parsed)) return [];
    if (parsed.version !== 1) {
      this.status = 'unsupported';
      return [];
    }
    if (!Array.isArray(parsed.hubs)) return [];
    const seen = new Set<string>();
    const out: StoredHubRecord[] = [];
    for (const item of parsed.hubs) {
      if (out.length >= MAX_PAIRED_HUBS) break;
      const rec = sanitizeStoredHub(item);
      if (!rec || seen.has(rec.id)) continue;
      seen.add(rec.id);
      out.push(rec);
    }
    this.status = out.length === parsed.hubs.length ? 'complete' : 'partial';
    this.records = out;
    return this.list();
  }

  list(): StoredHubRecord[] {
    return this.records.map((r) => ({ ...r, address: { ...r.address } }));
  }

  /** A changed or externally replaced file invalidates the held snapshot until
   * a complete reload, even if the original bytes reappear. Keep its rows for display. */
  private async matchesDisk() {
    if (!this.writable) return false;
    try {
      const disk = await readBoundedFile(this.file, MAX_HUBS_FILE_BYTES);
      if (sameSnapshot(disk, this.source)) return true;
      this.status = 'invalid';
    } catch (e) {
      this.status = readFailure(e);
    }
    this.record('catalog_changed');
    return false;
  }

  get(hubId: string): StoredHubRecord | undefined {
    const r = this.records.find((x) => x.id === hubId);
    return r ? { ...r, address: { ...r.address } } : undefined;
  }

  /** Only a complete catalog can authorize a connection or opening a native partition. */
  connectionRecord(hubId: string) {
    if (this.status !== 'complete') return;
    const rec = this.records.find((r) => r.id === hubId);
    if (rec && isKnownAddressKind(rec.address)) return { ...rec, address: { ...rec.address } };
  }

  /** Persists a newly paired hub or updates metadata for an existing hub.
   * Throws `HubKeyMismatchError` if `record.id` already exists with a different
   * pinned backend static public key! */
  upsert(record: StoredHubRecord, current?: () => boolean): Promise<StoredHubRecord> {
    return this.edit((records) => this.insert(records, record), current);
  }
  private insert(records: StoredHubRecord[], record: StoredHubRecord): StoredHubRecord {
    const clean = sanitizeStoredHub(record);
    if (!clean) throw new Error('invalid hub record');
    const idx = records.findIndex((x) => x.id === clean.id);
    if (idx >= 0) {
      const prev = records[idx]!;
      // An SSH server supplies its own Hub ID. It cannot take over a Cloud
      // route's partition, even if it knows the public pin.
      if (
        prev.pubkey !== clean.pubkey ||
        (prev.address.kind === 'rtc') !== (clean.address.kind === 'rtc') ||
        (prev.address.kind === 'rtc' &&
          clean.address.kind === 'rtc' &&
          (clean.address.hubId !== prev.address.hubId || clean.address.cloudUrl !== prev.address.cloudUrl))
      ) {
        throw new HubKeyMismatchError(`hub ${clean.id} pinned identity or Cloud route changed`);
      }
      const merged: StoredHubRecord = {
        ...prev,
        ...clean,
        pubkey: prev.pubkey, // pinned permanently
        notifications: prev.notifications ?? clean.notifications,
        build: clean.build ?? prev.build,
        apiVersion: clean.apiVersion ?? prev.apiVersion,
        deviceId: clean.deviceId ?? prev.deviceId,
      };
      records[idx] = merged;
      return { ...merged, address: { ...merged.address } };
    }
    if (records.length >= MAX_PAIRED_HUBS) {
      throw new Error(`at most ${MAX_PAIRED_HUBS} paired hubs allowed`);
    }
    records.push(clean);
    return { ...clean, address: { ...clean.address } };
  }

  /** Updates non-security metadata (build, apiVersion, notifications, deviceId, name)
   * without touching `pubkey` or unknown address fields. */
  async patchMetadata(
    hubId: string,
    patch: Partial<Pick<StoredHubRecord, 'name' | 'notifications' | 'build' | 'apiVersion' | 'deviceId'>>,
  ): Promise<StoredHubRecord | undefined> {
    return this.edit((records) => {
      const idx = records.findIndex((x) => x.id === hubId);
      if (idx < 0) return undefined;
      const prev = records[idx]!;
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
      records[idx] = next;
      return { ...next, address: { ...next.address } };
    });
  }

  /** Capture the exact registration before any asynchronous self-revoke. */
  prepareRemoval(hubId: string) {
    const record = this.records.find((r) => r.id === hubId);
    if (!record || !this.writable) return undefined;
    const root = dirname(this.file);
    const partition = capturePartition(root, 'hub', hubId);
    return {
      current: () => this.writable && this.records.includes(record),
      commit: async (cleanup?: PartitionCleanup, current?: () => boolean): Promise<boolean> => {
        let committed: StoredHubRecord[] | undefined;
        try {
          committed = await this.edit(
            (records) => {
              const index = records.indexOf(record);
              if (index < 0) return undefined;
              records.splice(index, 1);
              return records;
            },
            current,
            () => new RemovalAbortedError(),
          );
        } catch (error) {
          if (error instanceof RemovalAbortedError) {
            this.record('registration_changed');
            return false;
          }
          throw error;
        }
        if (!committed) {
          this.record('registration_changed');
          return false;
        }
        if (!cleanup) return true;
        // Detach can re-enter the store, so never keep the writer queue
        // occupied while waiting for windows to close.
        const handoff = partition && { pubkey: record.pubkey, current: partition.current };
        if (handoff) this.detaching.set(hubId, handoff);
        let detached = false;
        try {
          detached = (await cleanup.detach()) !== false;
        } catch (error) {
          this.record('cleanup_failed');
          throw error;
        } finally {
          if (handoff && this.detaching.get(hubId) === handoff) this.detaching.delete(hubId);
        }
        if (!detached) {
          this.record('cleanup_failed');
          return true;
        }
        if (!partition) {
          this.record('directory_unverified');
          return true;
        }
        await this.enqueue(async () => {
          const valid = async () => {
            if (this.records !== committed) {
              this.record('catalog_changed');
              return false;
            }
            if (!(await this.matchesDisk())) return false;
            if (!partition.current()) {
              this.record('directory_changed');
              return false;
            }
            return true;
          };
          try {
            if (!(await valid())) return;
            if ((await cleanup.clear()) === false) {
              this.record('cleanup_failed');
              return;
            }
            if (await valid()) this.record(partition.remove() ? 'removed' : 'cleanup_failed');
          } catch {
            this.record('cleanup_failed');
          }
        });
        return true;
      },
    };
  }

  async remove(hubId: string, cleanup?: PartitionCleanup): Promise<boolean> {
    if (this.status === 'initial') await this.load();
    return this.prepareRemoval(hubId)?.commit(cleanup) ?? false;
  }

  /** Resolves when all catalog operations requested so far have settled. */
  whenIdle(): Promise<void> {
    return this.pending;
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.pending.then(fn);
    this.pending = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  private edit<T>(
    fn: (records: StoredHubRecord[]) => T,
    current?: () => boolean,
    supersededError: () => Error = () => new Error('Pairing superseded'),
  ): Promise<T> {
    return this.enqueue(async () => {
      if (this.status === 'initial') await this.readCatalog();
      if (!(await this.matchesDisk())) throw new Error('hub catalog unavailable or changed');
      if (current && !current()) throw supersededError();
      const records = this.records.slice();
      const result = fn(records);
      if (records.length === this.records.length && records.every((r, i) => r === this.records[i])) return result;
      const payload: PersistedHubsFile = { version: 1, hubs: records };
      const text = JSON.stringify(payload, null, 2) + '\n';
      if (Buffer.byteLength(text) > MAX_HUBS_FILE_BYTES) throw new Error('oversized');
      // The catalog and partition tree can change while the staged
      // file is being written. A directory name is no proof of ownership.
      const written = await this.commitFile(this.file, text, undefined, async () => {
        if (!(await this.matchesDisk())) throw new Error('hub catalog changed');
        if (current && !current()) throw supersededError();
        if (this.status === 'missing' && hasPartitions(this.file)) {
          this.status = 'missing_with_partitions';
          throw new Error('missing hub catalog');
        }
        for (const next of records) {
          if (this.records.some((prev) => prev.id === next.id)) continue;
          const root = partitionRoot(this.file);
          if (!root || !lstatSync(join(root, HUB_DIR_PREFIX + next.id), { throwIfNoEntry: false })) continue;
          const handoff = this.detaching.get(next.id);
          if (handoff?.pubkey !== next.pubkey || !handoff.current()) {
            this.record('directory_unverified');
            throw new Error('unverified hub partition');
          }
        }
      });
      this.records = records;
      try {
        const installed = await readBoundedFile(this.file, MAX_HUBS_FILE_BYTES);
        if (installed && installed.text === text && installed.sig.dev === written.dev && installed.sig.ino === written.ino) {
          this.source = installed;
          this.status = 'complete';
        } else {
          this.source = undefined;
          this.status = 'invalid';
          this.record('catalog_changed');
        }
      } catch (e) {
        this.source = undefined;
        this.status = readFailure(e);
        this.record('catalog_changed');
      }
      return result;
    });
  }
}
