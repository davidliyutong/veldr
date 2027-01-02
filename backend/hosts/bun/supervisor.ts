import { selectHubDatabase } from '#shared/store/service.ts';
import { hubDBBeside } from '#shared/store/hubdb.ts';
import { network } from '#shared/host/network.ts';
import { basename, dirname, join } from 'node:path';
import { hubLockFiles, lockHub, HubLocked } from '#kernel/config/hublock.ts';
import { settingsPath } from '#kernel/config/paths.ts';
import { hostDir, userHomeDir } from '#shared/host/hostdirs.ts';
import { RpcError } from '../../../packages/services/src/rpc.ts';
import { supervisor } from './bootstrap.ts';

/** Windows reserves both child stdio handles for the service pipe. Keep
 * public output ordered and wait for the outer process to flush it. */
export async function commandOutput(text: string) {
  if (!supervisor) {
    process.stdout.write(text);
    return;
  }
  const data = Buffer.from(text);
  for (let start = 0; start < data.length;) {
    let end = Math.min(data.length, start + (64 << 10));
    // The Windows console requires complete UTF-8 code points.
    while (end < data.length && (data[end] & 0xc0) === 0x80) end--;
    await supervisor.call('stdout', null, { bytes: data.subarray(start, end) });
    start = end;
  }
}

/** The outer process keeps every lock until its writer is confirmed dead.
 * Source runs take the same SQLite locks in the current process. */
export async function claimNamespace(instance: string) {
  const file = settingsPath(userHomeDir(), instance);
  if (!supervisor) return lockHub(file);
  const files = hubLockFiles(file).map((path) => basename(path));
  try {
    const database = hubDBBeside(file, 'settings');
    const host = basename(hostDir(dirname(file)));
    const claimed = await supervisor.call('claim', { instance, files, database: basename(database), host });
    selectHubDatabase(database, host);
    network?.remember(claimed.value);
  } catch (error) {
    if (error instanceof RpcError && error.message === 'hub_locked' && typeof error.detail === 'string')
      throw new HubLocked(join(dirname(file), error.detail));
    throw error;
  }
  return { release() {} };
}
