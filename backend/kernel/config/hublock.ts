// One hub of a namespace runs on a host (docs/architecture.md#product-model):
// its files beside the settings file are its own, so nothing reconciles the
// writes of several. The hub holds the lock of hub-<host>[-<id>].lock there
// (hostFile, as a home several hosts share holds one for each) from its
// start until it stops: an exclusive SQLite lock on a database of its own,
// which the operating system drops with the process, also when it crashes,
// on Linux, macOS and Windows alike. A second hub of the namespace on the
// host does not start (HubLocked).
import * as fs from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { hostFile } from '#shared/store/host.ts';

/** Another hub of the namespace runs on this host. */
export class HubLocked extends Error {
  readonly path: string;
  constructor(path: string) {
    super(`another hub of this namespace runs on this host (it holds ${path}): stop it, or give this one its own --instance`);
    this.path = path;
  }
}

/** The lock file of the hub whose settings file is settingsFile. */
export const hubLockPath = (settingsFile: string): string => hostFile(dirname(settingsFile), 'hub.lock');

/** Takes the hub's lock beside settingsFile, creating its directory (0700)
 * and file (0600) when missing; release lets it go. Throws HubLocked while
 * another process holds it. */
export function lockHub(settingsFile: string): { release(): void } {
  const p = hubLockPath(settingsFile);
  fs.mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(p, { throwIfNoEntry: false });
  if (st && !st.isFile()) throw new Error(`${p}: not a regular file`);
  fs.closeSync(fs.openSync(p, 'a', 0o600));
  // Exclusive locking mode keeps the lock the transaction takes until the
  // connection closes; a connection that does not wait fails at once
  // (SQLITE_BUSY) while another holds it, in this process too.
  const db = new DatabaseSync(p, { timeout: 0 });
  try {
    db.exec('PRAGMA locking_mode = EXCLUSIVE');
    db.exec('BEGIN EXCLUSIVE');
  } catch (e) {
    db.close();
    if (/busy|locked/i.test((e as Error).message)) throw new HubLocked(p);
    throw e;
  }
  let held = true;
  return {
    release() {
      if (!held) return;
      held = false;
      db.close();
    },
  };
}
