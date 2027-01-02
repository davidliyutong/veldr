import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';

/** A detached service owns its lifetime after its socket handshake. No
 * inherited stream may tie it to a node generation or an SSH connection. */
export async function launchService(argv: string[], home: string, env: Record<string, string>, signal: AbortSignal): Promise<ChildProcess> {
  signal.throwIfAborted();
  const child = spawn(argv[0]!, argv.slice(1), { cwd: home, env, detached: true, stdio: 'ignore' });
  await once(child, 'spawn');
  child.unref();
  return child;
}
