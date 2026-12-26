import { join } from 'node:path';
import { hostDir } from '../host/hostdirs.ts';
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
export interface InstalledRecord extends Installed {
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
export type PackageWrite = { id: string; record?: RecordBytes };

export function installationStore(base: string) {
  const path = join(hostDir(base), 'plugins.db');
  function use<T>(fn: (db: DB) => T) {
    const db = open(path, { migrations });
    try {
      if (db.newer) throw db.newer;
      return fn(db);
    } finally {
      db.close();
    }
  }
  function put(db: DB, { id, record }: PackageWrite) {
    if (record?.machineState) db.run('INSERT OR IGNORE INTO machine_owners VALUES (?)', id);
    db.run(
      'INSERT OR REPLACE INTO pending VALUES (?,?,?,?,?,?)',
      id,
      record?.version ?? null,
      record?.digest ?? null,
      record?.archive ?? null,
      record?.signer ?? null,
      record?.source ?? null,
    );
  }
  function publish(db: DB, id: string) {
    db.run('INSERT OR IGNORE INTO removed SELECT id FROM pending WHERE id=? AND digest IS NULL', id);
    db.run('DELETE FROM removed WHERE id=? AND EXISTS (SELECT 1 FROM pending WHERE id=? AND digest IS NOT NULL)', id, id);
    db.run('DELETE FROM installed WHERE id=? AND EXISTS (SELECT 1 FROM pending WHERE id=?)', id, id);
    db.run('INSERT INTO installed SELECT * FROM pending WHERE id=? AND digest IS NOT NULL', id);
    db.run('DELETE FROM pending WHERE id=?', id);
  }
  return {
    removed() {
      return new Set(exists(path) ? use((db) => db.all<{ id: string }>('SELECT id FROM removed').map((row) => row.id)) : []);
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
      return use((db) => ({
        active: db.all<InstalledRecord>(
          'SELECT id,version,digest,signer,source,CASE WHEN length(archive)<=? THEN archive ELSE NULL END AS archive FROM installed ORDER BY id',
          MAX_ZIP,
        ),
        pending: db.all<PendingRecord>(
          'SELECT id,version,digest,signer,source,CASE WHEN digest IS NOT NULL AND length(archive)<=? THEN archive ELSE NULL END AS archive FROM pending ORDER BY id',
          MAX_ZIP,
        ),
        removed: new Set(db.all<{ id: string }>('SELECT id FROM removed').map((row) => row.id)),
      }));
    },
    read(id: string, pending = false) {
      if (!exists(path)) return;
      return use((db) =>
        db.get<RecordBytes>(
          'SELECT * FROM ' + (pending ? 'pending' : 'installed') + ' WHERE id=? AND digest IS NOT NULL AND length(archive)<=?',
          id,
          MAX_ZIP,
        ),
      );
    },
    install(writes: readonly PackageWrite[]) {
      if (writes.length)
        use((db) =>
          db.update(() => {
            for (const change of writes) {
              put(db, change);
              publish(db, change.id);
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
            const row = db.get<RecordBytes>('SELECT * FROM pending WHERE id=?', change.id);
            if (row) previous.push({ id: change.id, record: row.digest ? row : undefined });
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
    commit(ids: readonly string[]) {
      if (ids.length)
        use((db) =>
          db.update(() => {
            for (const id of ids) publish(db, id);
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
