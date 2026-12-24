// Replaces this process image with another program and environment via
// execve(2), preserving PID, process group, session and controlling terminal.
// Backed by Rust `machine-sys`.
import { requireNativeAddon, rethrowSysError } from './libc.ts';

/** Replaces the calling process with argv and env, searching PATH when
 * argv[0] contains no "/" and falling back to /bin/sh on ENOEXEC as POSIX
 * execvp(3) specifies. Always throws on failure; never returns on success. */
export function execReplace(argv: readonly string[], env: Record<string, string>): never {
  const entries = Object.entries(env).map(([key, value]) => ({ key, value }));
  try {
    return requireNativeAddon().sysExecReplace([...argv], entries);
  } catch (e) {
    rethrowSysError(e, 'execve', argv[0] ?? '');
  }
}
