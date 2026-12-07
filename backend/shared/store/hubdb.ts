// The hub's database: hub-<host>.db beside the settings file in the
// namespace's data directory (kernel/config/paths.ts), which the features
// that keep state there share (usage, the vault's access log) and every hub
// of the namespace on this host opens, named for this host (hostFile: its
// id, which its name does not change; a database an earlier release named
// after the host's name is adopted where it is), as
// a home shared by several hosts holds one for each. Releases before
// the rename of the core to the hub named it core[-<instance>]-<host>.db;
// its records are not carried over: when the hub starts it removes this
// host's old database of its instance, and the old databases other hosts
// of a shared home left go after the retention, as other hosts' hub
// databases do (pruneHostFiles).
import * as fs from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { hostFile, hostFileName, JOURNALS, machineFiles, pruneHostFiles, removeFiles, removeUnheld, thisHost } from './host.ts';

/** The stem of the hub's database names. */
export const HUB_DB = 'hub';

/** The stem releases before the rename gave the hub's database. */
export const OLD_HUB_DB = 'core';

/** The name of the hub's database beside the file of kind (settings.json,
 * vault.json), before hostFile: hub.db; stem gives another stem. */
export function hubDBName(file: string, kind: string, stem = HUB_DB): string {
  const name = basename(file).replace(kind, stem);
  return name.slice(0, name.length - extname(name).length) + '.db';
}

/** The hub's database of this host beside file of kind (hubDBName); ""
 * for "", a hub without such a file, which keeps no state. */
export function hubDBBeside(file: string, kind: string): string {
  if (!file) return '';
  return hostFile(dirname(file), hubDBName(file, kind));
}

/** What tidyHubDBs removed: this host's database of the old name, and
 * other hosts' databases (of either name) past the retention. */
export interface Tidied {
  old: string[];
  others: string[];
}

/** Removes, beside the instance's settings file, this host's databases of
 * the old name (core[-<instance>]-<host>.db, under every name the host had, with its journal files; one
 * a process still holds stays) and the databases of other hosts that
 * pruneHostFiles removes, of the new name and the old. Only this
 * instance's names are looked at: core.db of the default instance never
 * takes core-<instance>-<host>.db (pruneHostFiles' instancesBeside). */
export function tidyHubDBs(settingsFile: string, retention?: number, now?: Date): Tidied {
  const out: Tidied = { old: [], others: [] };
  if (!settingsFile) return out;
  const dir = dirname(settingsFile);
  const oldName = hubDBName(settingsFile, 'settings', OLD_HUB_DB);
  // Every one this machine left, whatever its name was then, and the
  // journal files one left without its database.
  const mine = new Set([...machineFiles(dir, oldName), hostFileName(oldName, thisHost())]);
  for (const name of [...mine].sort()) if (removeOld(join(dir, name))) out.old.push(name);
  for (const name of [hubDBName(settingsFile, 'settings'), oldName]) out.others.push(...pruneHostFiles(dir, name, retention, now));
  return out;
}

/** Removes the database at p and its journal files unless a process holds
 * it (removeUnheld; on Windows, where removeUnheld removes nothing, an
 * open file cannot be removed anyway). Journal files without their
 * database go too. Whether anything was removed. */
function removeOld(p: string): boolean {
  const there = (s: string) => {
    try {
      return fs.lstatSync(p + s).isFile();
    } catch {
      return false;
    }
  };
  if (!there('')) {
    const left = JOURNALS.filter(there);
    for (const s of left) fs.unlinkSync(p + s);
    return left.length > 0;
  }
  if (process.platform === 'win32') {
    removeFiles(p);
    return true;
  }
  return removeUnheld(p, () => true);
}
