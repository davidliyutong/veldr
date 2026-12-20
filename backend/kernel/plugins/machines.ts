import { dirname } from 'node:path';
import { installationStore } from '#shared/plugins/installed.ts';
import { forgetPluginMachine } from '#shared/plugins/storage.ts';
import { lstatSync } from 'node:fs';
import type { Logger } from '#shared/lib/log.ts';
import { hubDBBeside, withShared } from '#shared/store/index.ts';

// A cleanup owner must confine persistent state to the named hub store.
// No path or worker is provided when the entire catalog runs in memory.
export type MachineOwner =
  | { storage: 'database'; forget(id: string, env: { file: string; logger: Logger }): void }
  | { storage: 'settings'; forget(id: string, env: { settingsFile: string; logger: Logger }): Promise<void> };

export interface MachineEntry {
  readonly id: string;
  machines(): Promise<{ machineState: MachineOwner }>;
}

/** Run in the maintenance worker. Resolve every owner before the first
 * change. A failed owner or a read-only schema leaves the tombstone intact. */
export async function forgetStored(
  entries: readonly MachineEntry[],
  id: string,
  settingsFile: string,
  logger: Logger,
  signal: AbortSignal,
) {
  const owners = await Promise.all(entries.map(async (e) => (await e.machines()).machineState));
  if (!settingsFile || !id || owners.some((o) => !o || typeof o.forget !== 'function')) throw Error('incomplete machine cleanup catalog');
  for (const owner of owners) {
    signal.throwIfAborted();
    if (owner.storage === 'settings') await owner.forget(id, { settingsFile, logger });
  }
  const base = dirname(settingsFile);
  for (const plugin of installationStore(base).machineOwners()) {
    signal.throwIfAborted();
    forgetPluginMachine(base, plugin, id);
  }
  const file = hubDBBeside(settingsFile, 'settings');
  if (!lstatSync(file, { throwIfNoEntry: false })) return;
  withShared(file, (db) =>
    db.durable(() => {
      for (const owner of owners) {
        signal.throwIfAborted();
        if (owner.storage === 'database') owner.forget(id, { file, logger });
      }
    }),
  );
}
