import { lstatSync, unlinkSync, type BigIntStats } from 'node:fs';
import { Fail } from '#shared/lib/fail.ts';
import { HCCode } from '#shared/proto/agentproto/index.ts';
import { dialUnix } from './sockets.ts';

export function sameOwnedSocket(path: string, before: BigIntStats): boolean {
  try {
    const now = lstatSync(path, { bigint: true });
    return (
      now.isSocket() &&
      Number(now.uid) === process.getuid!() &&
      now.dev === before.dev &&
      now.ino === before.ino &&
      now.ctimeNs === before.ctimeNs
    );
  } catch {
    return false;
  }
}

/** A refusal belongs only to the socket we observed before connecting. */
export function removeRefusedSocket(path: string, before: BigIntStats): boolean {
  if (!sameOwnedSocket(path, before)) return false;
  try {
    unlinkSync(path);
    return true;
  } catch {
    return false;
  }
}

/** Under the start lock. A timeout or a bad hello cannot prove that a
 * previous server is gone. Only a refused connection to the same socket
 * permits removing a stale entry. A successor publishes exclusively. */
export async function prepareCoreSocket(path: string): Promise<void> {
  const st = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!st) return;
  if (st.isSocket() && Number(st.uid) === process.getuid!()) {
    try {
      (await dialUnix(path, AbortSignal.timeout(1000))).destroy();
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ECONNREFUSED' && removeRefusedSocket(path, st)) return;
    }
  }
  throw new Fail(HCCode.StartFailed, 409, 'terminal core socket is occupied');
}
