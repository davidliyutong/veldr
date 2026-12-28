// @state hub-lock | Host identity and hub namespace | startup failure, stop or crash | reacquire current and legacy host locks together | release the whole set on failure or exit | Operating system SQLite locks
// @state-input host-files | Earlier names for this host must remain mutually exclusive
import * as fs from 'node:fs';
import { dirname, join } from 'node:path';
import { acquireExclusiveLock, LockTimeoutError, type ExclusiveLock } from '#shared/host/filelock.ts';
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

export function hubLockFiles(settingsFile: string): string[] {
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
  return [...paths].sort();
}

/** Takes the hub's lock beside settingsFile, creating its directory (0700)
 * and file (0600) when missing, and with it every lock this machine has
 * there under another name; release lets them go. Throws HubLocked while
 * another process holds one. */
export function lockHub(settingsFile: string): { release(): void } {
  const held: ExclusiveLock[] = [];
  try {
    for (const q of hubLockFiles(settingsFile)) {
      try {
        held.push(acquireExclusiveLock(q, { timeoutMs: 0 }));
      } catch (e) {
        if (e instanceof LockTimeoutError) throw new HubLocked(q);
        throw e;
      }
    }
  } catch (e) {
    for (const lock of held) lock.release();
    throw e;
  }
  let open = true;
  return {
    release() {
      if (!open) return;
      open = false;
      for (const lock of held) lock.release();
    },
  };
}
