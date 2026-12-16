// @state hub-lock | Host identity and hub namespace | startup failure, stop or crash | reacquire current and legacy host locks together | release the whole set on failure or exit | Operating system SQLite locks
// @state-input host-files | Earlier names for this host must remain mutually exclusive
import * as fs from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as hostid from '#shared/host/hostid.ts';
import { hostFile, hostFileName, machineFiles } from '#shared/store/host.ts';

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
 * and file (0600) when missing, and with it every lock this machine has
 * there under another name; release lets them go. Throws HubLocked while
 * another process holds one. */
export function lockHub(settingsFile: string): { release(): void } {
  const p = hubLockPath(settingsFile);
  const dir = dirname(p);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const paths = new Set([p, ...machineFiles(dir, 'hub.lock').map((n) => join(dir, n))]);
  // Hold both the host-id lock and the legacy hostname-key lock when the host
  // has a machine id, so neither start order (new-then-old nor old-then-new)
  // can start two hubs of this namespace on the same host.
  if (hostid.keySuffix() !== '') {
    paths.add(join(dir, hostFileName('hub.lock', hostid.id())));
    paths.add(join(dir, hostFileName('hub.lock', hostid.key())));
  }
  const held: DatabaseSync[] = [];
  try {
    for (const q of [...paths].sort()) held.push(lockFile(q));
  } catch (e) {
    for (const db of held) db.close();
    throw e;
  }
  let open = true;
  return {
    release() {
      if (!open) return;
      open = false;
      for (const db of held) db.close();
    },
  };
}

function lockFile(p: string): DatabaseSync {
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
  return db;
}
