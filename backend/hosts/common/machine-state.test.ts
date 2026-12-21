import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { discard } from '#shared/lib/log.ts';
import { hubDBBeside, withShared } from '#shared/store/index.ts';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { forgetStored } from '#kernel/plugins/machines.ts';
import { SavedHiddenSessions } from '../../../plugins/chat/hub/hidden.ts';
import { Store } from '../../../plugins/usage/hub/store.ts';
import { machineEntries } from './machine-state.ts';

test('a dormant owner can veto cleanup across the hub database, then replay is idempotent', async () => {
  const settings = join(tempDir('dormant-'), 'settings.json');
  const file = hubDBBeside(settings, 'settings');
  const hidden = new SavedHiddenSessions(file, discard);
  const key = { user: 'ann', machine: 'gone', kind: 'codex' };
  hidden.set(key, 'private', true);
  const usage = new Store(file, discard);
  usage.saveMachineCost('gone|today', 'gone', { value: 42 }, []);
  usage.saveMachineCost('live|today', 'live', { value: 9 }, []);
  const forget = () => forgetStored(machineEntries, 'gone', settings, discard, new AbortController().signal);
  const version = withShared(
    file,
    (db) => db.get<{ version: number }>("SELECT version FROM store_features WHERE feature='usage'")!.version,
  );
  withShared(file, (db) => db.run("UPDATE store_features SET version=999 WHERE feature='usage'"));
  await expect(forget()).rejects.toThrow();
  expect([...hidden.list(key)]).toEqual(['private']);
  expect(usage.readMachineCosts()?.entries.size).toBe(2);
  withShared(file, (db) => db.run("UPDATE store_features SET version=? WHERE feature='usage'", version));
  await forget();
  await forget();
  expect(hidden.list(key).size).toBe(0);
  expect([...usage.readMachineCosts()!.entries.keys()]).toEqual(['live|today']);
});
