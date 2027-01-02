import { join } from 'node:path';
import { hostDir } from '../host/hostdirs.ts';
import { INSTALLATIONS_DB } from '../store/service.ts';
import { open, exists, type DB } from '../store/index.ts';
import { digest, MAX_ZIP, readPackage, type CheckModule } from './archive.ts';
import { requireCompatible } from './package.ts';

// @state installed-plugins | Host and node namespace | Local package CLI | Revalidate approved archives at startup | A confirmed update replaces the previous bytes, uninstall removes them | Trusted executable code
// Only the process holding the hub lock changes this database. Nodes
// receive machine modules over their own authenticated sessions.
const migrations = [
  'CREATE TABLE installed (id TEXT PRIMARY KEY, version TEXT NOT NULL, digest TEXT NOT NULL, archive BLOB NOT NULL);' +
    'CREATE TABLE pending (id TEXT PRIMARY KEY, version TEXT, digest TEXT, archive BLOB);',
  'CREATE TABLE shipped(id TEXT PRIMARY KEY,digest TEXT NOT NULL);',
  'CREATE TABLE machine_owners(id TEXT PRIMARY KEY);',
  'ALTER TABLE installed ADD COLUMN signer TEXT; ALTER TABLE pending ADD COLUMN signer TEXT;',
  `ALTER TABLE installed ADD COLUMN source TEXT;
   ALTER TABLE pending ADD COLUMN source TEXT;
   UPDATE installed SET source='builtin' WHERE EXISTS (SELECT 1 FROM shipped WHERE shipped.id=installed.id AND shipped.digest=installed.digest);
   CREATE TABLE removed(id TEXT PRIMARY KEY);
   INSERT INTO removed SELECT id FROM shipped WHERE id NOT IN (SELECT id FROM installed);
   DROP TABLE shipped;
   CREATE TABLE sources(id TEXT PRIMARY KEY, kind TEXT NOT NULL, location TEXT NOT NULL, UNIQUE(kind,location));`,
  'ALTER TABLE removed ADD COLUMN setting_keys TEXT;',
  `CREATE TABLE registry_trust(singleton INTEGER PRIMARY KEY CHECK(singleton=1), roots TEXT NOT NULL, raw TEXT, signature TEXT,
    CHECK((raw IS NULL)=(signature IS NULL)));`,
];
export interface Installed {
  id: string;
  version: string;
  digest: string;
  signer?: string | null;
  source?: string | null;
}
export interface RecordBytes extends Installed {
  archive: Uint8Array;
  machineState?: boolean;
}
export interface InstalledRecord extends Required<Installed> {
  archive: Uint8Array | null;
}
type Pending = { id: string; version: string | null; digest: string | null; signer: string | null; source: string | null };
export interface PendingRecord extends Pending {
  archive: Uint8Array | null;
}
export interface StoreSnapshot {
  active: InstalledRecord[];
  pending: PendingRecord[];
  removed: Set<string>;
}
type Selection = { id: string; settingKeys?: readonly string[] };
export type PackageWrite = Selection & { record?: RecordBytes };

export function installationStore(base: string) {
  const path = join(hostDir(base), INSTALLATIONS_DB);
  function use<T>(fn: (db: DB) => T) {
    const db = open(path, { migrations });
    try {
      if (db.newer) throw db.newer;
      return fn(db);
    } finally {
      db.close();
    }
  }
  // Even a single approved ZIP can exceed the control window. The archive
  // and its metadata always belong to the same SQLite snapshot.
  function records(db: DB, table: 'installed'): InstalledRecord[];
  function records(db: DB, table: 'installed' | 'pending', id?: string): PendingRecord[];
  function records(db: DB, table: 'installed' | 'pending', id?: string): PendingRecord[] {
    const rows = db.all<Pending & { key: number | bigint; size: number | null }>(
      'SELECT rowid AS key,id,version,digest,signer,source,length(archive) AS size FROM ' +
        table +
        (id === undefined ? ' ORDER BY id' : ' WHERE id=?'),
      ...(id === undefined ? [] : [id]),
    );
    return rows.map(({ key, size, ...row }) => ({
      ...row,
      archive: row.digest !== null && size !== null && size <= MAX_ZIP ? db.readBlob(table, 'archive', key, size) : null,
    }));
  }
  function recordBytes(row: PendingRecord): RecordBytes | undefined {
    const { digest, version, archive } = row;
    if (digest !== null && version !== null && archive !== null) return { ...row, digest, version, archive };
  }
  function put(db: DB, { id, record }: PackageWrite) {
    if (record?.machineState) db.run('INSERT OR IGNORE INTO machine_owners VALUES (?)', id);
    const { lastInsertRowid } = db.run(
      'INSERT OR REPLACE INTO pending VALUES (?,?,?,' + (record ? 'zeroblob(?)' : '?') + ',?,?)',
      id,
      record?.version ?? null,
      record?.digest ?? null,
      record?.archive.length ?? null,
      record?.signer ?? null,
      record?.source ?? null,
    );
    if (record) db.writeBlob('pending', 'archive', lastInsertRowid, record.archive);
  }
  function publish(db: DB, { id, settingKeys }: Selection) {
    // Save names only, in the transaction that drops the approved ZIP.
    db.run(
      'INSERT OR IGNORE INTO removed(id,setting_keys) SELECT id,? FROM pending WHERE id=? AND digest IS NULL',
      settingKeys?.length ? JSON.stringify(settingKeys) : null,
      id,
    );
    db.run('DELETE FROM removed WHERE id=? AND EXISTS (SELECT 1 FROM pending WHERE id=? AND digest IS NOT NULL)', id, id);
    db.run('DELETE FROM installed WHERE id=? AND EXISTS (SELECT 1 FROM pending WHERE id=?)', id, id);
    db.run('INSERT INTO installed SELECT * FROM pending WHERE id=? AND digest IS NOT NULL', id);
    db.run('DELETE FROM pending WHERE id=?', id);
  }
  return {
    // Persist authenticated metadata separately from downloadable caches.
    // A new root invalidates the old epoch even if no new index is available.
    registryTrust() {
      if (!exists(path)) return;
      return use(
        (db) =>
          db.all<{ roots: string; raw: string | null; signature: string | null }>('SELECT roots,raw,signature FROM registry_trust')[0],
      );
    },
    trustRoots(roots: string) {
      use((db) => db.run('INSERT OR REPLACE INTO registry_trust(singleton,roots) VALUES (1,?)', roots));
    },
    trustIndex(raw: Buffer, signature: Buffer) {
      use((db) =>
        db.run('UPDATE registry_trust SET raw=?,signature=? WHERE singleton=1', raw.toString('base64'), signature.toString('base64')),
      );
    },
    discardPending(ids: readonly string[]) {
      if (ids.length)
        use((db) =>
          db.update(() => {
            for (const id of ids) db.run('DELETE FROM pending WHERE id=?', id);
          }),
        );
    },
    removed() {
      return new Set(exists(path) ? use((db) => db.all<{ id: string }>('SELECT id FROM removed').map((row) => row.id)) : []);
    },
    removedSettings() {
      const keys = new Map<string, string[]>();
      if (exists(path))
        use((db) => {
          for (const { id, setting } of db.all<{ id: string; setting: string }>(
            "SELECT r.id, k.value AS setting FROM removed r, json_each(r.setting_keys) k WHERE k.type='text'",
          )) {
            const owned = keys.get(id) ?? [];
            owned.push(setting);
            keys.set(id, owned);
          }
        });
      return keys;
    },
    sources() {
      if (!exists(path)) return [];
      return use((db) =>
        db.all<{ id: string; kind: 'directory'; location: string }>('SELECT id,kind,location FROM sources ORDER BY rowid'),
      );
    },
    addSource(id: string, kind: 'directory', location: string) {
      use((db) => db.run('INSERT OR IGNORE INTO sources VALUES (?,?,?)', id, kind, location));
    },
    removeSource(id: string) {
      use((db) => db.run('DELETE FROM sources WHERE id=?', id));
    },
    // State survives uninstall. Its cleanup obligation outlives the code.
    machineOwners() {
      if (!exists(path)) return [];
      return use((db) => db.all<{ id: string }>('SELECT id FROM machine_owners').map((row) => row.id));
    },
    list() {
      if (!exists(path)) return [];
      return use((db) => db.all<Installed>('SELECT id,version,digest,signer,source FROM installed ORDER BY id'));
    },
    pending() {
      if (!exists(path)) return [];
      return use((db) => db.all<Pending>('SELECT id,version,digest,signer,source FROM pending ORDER BY id'));
    },
    snapshot(): StoreSnapshot {
      if (!exists(path)) return { active: [], pending: [], removed: new Set() };
      return use((db) =>
        db.snapshot(() => ({
          active: records(db, 'installed'),
          pending: records(db, 'pending'),
          removed: new Set(db.all<{ id: string }>('SELECT id FROM removed').map((row) => row.id)),
        })),
      );
    },
    read(id: string, pending = false) {
      if (!exists(path)) return;
      return use((db) =>
        db.snapshot(() => {
          const row = records(db, pending ? 'pending' : 'installed', id)[0];
          return row && recordBytes(row);
        }),
      );
    },
    install(writes: readonly PackageWrite[]) {
      if (writes.length)
        use((db) =>
          db.update(() => {
            for (const change of writes) {
              put(db, change);
              publish(db, change);
            }
          }),
        );
    },
    stage(writes: readonly PackageWrite[]) {
      // A second update can supersede a change already waiting for restart.
      // Failed activation must restore that exact pending selection too.
      const previous: PackageWrite[] = [];
      use((db) =>
        db.update(() => {
          for (const change of writes) {
            const row = records(db, 'pending', change.id)[0];
            if (row) {
              const record = recordBytes(row);
              if (row.digest !== null && !record) throw Error('damaged pending plugin: ' + change.id);
              previous.push({ id: change.id, record });
            }
            put(db, change);
          }
        }),
      );
      return () =>
        use((db) =>
          db.update(() => {
            for (const { id } of writes) db.run('DELETE FROM pending WHERE id=?', id);
            for (const change of previous) put(db, change);
          }),
        );
    },
    commit(changes: readonly Selection[]) {
      if (changes.length)
        use((db) =>
          db.update(() => {
            for (const change of changes) publish(db, change);
          }),
        );
    },
  };
}

export async function loadInstalled(record: RecordBytes, check?: CheckModule) {
  const bytes = Buffer.from(record.archive);
  if (digest(bytes) !== record.digest) throw Error('damaged installed plugin: ' + record.id);
  const result = await readPackage(bytes, check);
  if ((record.signer ?? null) !== (result.signer ?? null) || record.id !== result.manifest.id || record.version !== result.manifest.version)
    throw Error('inconsistent installed plugin: ' + record.id);
  requireCompatible(result.manifest);
  return result;
}
