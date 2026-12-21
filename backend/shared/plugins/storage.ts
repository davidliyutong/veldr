import { z } from 'zod';
import { openSharedFeature, withShared, type DB } from '../store/index.ts';
import type { PluginStateStore } from '../../../packages/services/src/plugin.ts';

import { join } from 'node:path';
import { lstatSync, rmSync } from 'node:fs';
import { fileKey } from '../host/hostid.ts';
import { ensurePrivateDirSync } from '../host/hostdirs.ts';
import { pluginId } from './manifest.ts';

// User state follows the plugin, not a ZIP digest. Host separation matters
// even inside a namespace, since homes may be shared between computers.
export function pluginPaths(base: string, id: string, create = true) {
  let dir = base;
  for (const part of ['plugins', fileKey(), pluginId.parse(id)]) {
    dir = join(dir, part);
    if (!create && !lstatSync(dir, { throwIfNoEntry: false })) return;
    ensurePrivateDirSync(dir);
  }
  return { database: join(dir, 'state.db'), storagePath: join(dir, 'files'), cachePath: join(dir, 'cache') };
}
export function removePluginCache(base: string, id: string) {
  const paths = pluginPaths(base, id, false);
  if (paths) rmSync(paths.cachePath, { recursive: true, force: true });
}

// @state extension-state | Plugin ID and host or desktop partition | Activation ends or schema changes | Open the same private SQLite database on upgrade | Close after plugin cleanup and preserve user state across reinstall | Extension Host
export function openPluginStorage(base: string, id: string) {
  const { database, storagePath, cachePath } = pluginPaths(base, id)!;
  ensurePrivateDirSync(storagePath);
  ensurePrivateDirSync(cachePath);
  const handle = openSharedFeature(database, 'runtime', ['CREATE TABLE plugin_state(key TEXT PRIMARY KEY,value TEXT NOT NULL)']);
  const { db } = handle;
  const key = z.string().min(1).max(512);
  const state: PluginStateStore = {
    get(name) {
      const row = db.get<{ value: string }>('SELECT value FROM plugin_state WHERE key=?', key.parse(name));
      return row && JSON.parse(row.value);
    },
    keys: () => db.all<{ key: string }>('SELECT key FROM plugin_state ORDER BY key').map((r) => r.key),
    set(name, value) {
      if (!handle.writable) throw handle.newer;
      db.run('INSERT OR REPLACE INTO plugin_state VALUES (?,?)', key.parse(name), JSON.stringify(z.json().parse(value)));
    },
    delete(name) {
      if (!handle.writable) throw handle.newer;
      db.run('DELETE FROM plugin_state WHERE key=?', key.parse(name));
    },
  };
  return { state, storagePath, cachePath, database, close: () => db.close() };
}

// The owning plugin installs its cleanup in its own schema. An uninstall
// must never require an old executable to run again. A deletion that
// predates the first open is delivered when the schema is installed.
const removals = ['CREATE TABLE plugin_machine_removals(machine TEXT PRIMARY KEY)'];

export function forgetPluginMachine(base: string, id: string, machine: string) {
  const { database } = pluginPaths(base, id)!;
  withShared(database, (db) =>
    db.durable(() => {
      db.migrate('machine_removals', removals);
      db.run('INSERT OR IGNORE INTO plugin_machine_removals VALUES (?)', machine);
    }),
  );
}

export function registerMachineCleanup(db: DB, sql: string) {
  db.migrate('machine_removals', removals);
  db.exec(`DROP TRIGGER IF EXISTS plugin_cleanup;
    CREATE TRIGGER plugin_cleanup AFTER INSERT ON plugin_machine_removals BEGIN
      ${sql}
      DELETE FROM plugin_machine_removals WHERE machine=NEW.machine;
    END;`);
  for (const { machine } of db.all<{ machine: string }>('SELECT machine FROM plugin_machine_removals'))
    db.run('INSERT OR REPLACE INTO plugin_machine_removals VALUES (?)', machine);
}
