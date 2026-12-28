import { readFileSync } from 'node:fs';

/** Containers may have a PID 1 that never reaps its orphaned children.
 * A zombie still accepts signal 0, but has closed every daemon resource.
 * An inaccessible or truncated proc entry gives no evidence of exit. */
export function daemonRunning(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) throw Error('invalid daemon pid');
  try {
    process.kill(pid, 0);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw e;
  }
  if (process.platform === 'linux') {
    try {
      const row = readFileSync('/proc/' + pid + '/stat', 'utf8');
      const end = row.lastIndexOf(')');
      if (end > 0 && row.startsWith(pid + ' (') && row.slice(end + 1, end + 4) === ' Z ') return false;
    } catch {}
  }
  return true;
}
