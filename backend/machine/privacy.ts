// Full Disk Access and Accessibility on macOS (op privacy,
// docs/features/16). macOS grants them to a process's responsible process, the one it attributes the file
// accesses to: the agent's is the hub's (or the ssh session's), and so is
// code-server's, which the agent starts (VS Code has what the files side
// reports); a terminal's programs have what their core's program was
// granted: the veldr-holder of the node's own core (each disclaims the node
// as its responsible process) or herdr-core's executable (it starts as a
// launchd job).
// Accessibility is asked of the system from a program of each side, which
// answers without prompting. Full Disk Access is checked by opening, and closing again, a folder only Full
// Disk Access opens; nothing is read.
import { execFile } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { posix } from 'node:path';
import { Access, type PrivacyStatus } from '#shared/proto/agentproto/index.ts';
import type { TerminalCore } from './core.ts';
import { dialHC } from './hcConnection.ts';

/** Folders under home only Full Disk Access opens that a Mac has without
 * the user's doing: the user's privacy database's, and Safari's. */
export const fdaFolders = (home: string): string[] => [
  posix.join(home, 'Library', 'Application Support', 'com.apple.TCC'),
  posix.join(home, 'Library', 'Safari'),
];

/** The access an open's error tells: macOS refuses a protected folder with
 * EPERM; another error (EACCES from the folder's mode, an I/O error) says
 * nothing about Full Disk Access. */
export function accessOf(code: string | undefined): string {
  if (code === undefined) return Access.Granted;
  if (code === 'EPERM') return Access.Denied;
  return Access.Unknown;
}

/** Opens the first of folders that exists in this process. */
export function filesAccess(folders: string[]): string {
  for (const p of folders) {
    try {
      closeSync(openSync(p, 'r'));
      return Access.Granted;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') continue;
      return accessOf(code);
    }
  }
  return Access.Unknown;
}

/** Exits 0 when the shell may open the first of its arguments that is a
 * folder, 1 when it may not, 3 when none is. The redirection is given to
 * true: on a special builtin such as : a failed one would end the shell. */
export const FDA_SCRIPT = `for d; do [ -d "$d" ] || continue; { true <"$d"; } 2>/dev/null && exit 0; exit 1; done; exit 3`;

/** The program that exits 0 when its responsible process has Accessibility
 * and 1 when it has not. */
export const ACCESSIBILITY_ARGV = [
  '/usr/bin/osascript',
  '-l',
  'JavaScript',
  '-e',
  "ObjC.import('ApplicationServices'); ObjC.import('stdlib'); $.exit($.AXIsProcessTrusted() ? 0 : 1)",
];

const accessOfExit = (code: unknown): string => (code === 0 ? Access.Granted : code === 1 ? Access.Denied : Access.Unknown);

/** Runs a probe as this process's child: what the app was granted. */
export function childAccess([file, ...args]: string[], signal?: AbortSignal): Promise<string> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 10_000, signal }, (err) => resolve(accessOfExit(err ? err.code : 0)));
  });
}

/** Runs a probe (exit 0 granted, 1 denied) in the terminal core
 * (machine.exec: herdr-core's child, or a veldr-holder of its own in the
 * node's core, as a terminal's programs run). Without a core
 * answering on socket it is unknown; nothing is started. */
export async function terminalsAccess(socket: string, argv: string[], signal?: AbortSignal): Promise<string> {
  const timeout = AbortSignal.timeout(20_000);
  const sig = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let conn;
  try {
    conn = await dialHC(socket, sig);
  } catch {
    return Access.Unknown;
  }
  try {
    const res = await conn.call<{ code?: number | null; timed_out?: boolean }>('machine.exec', { argv, timeout: 10 }, { signal: sig });
    if (res?.code == null || res.timed_out) return Access.Unknown;
    return accessOfExit(res.code);
  } catch {
    return Access.Unknown;
  } finally {
    conn.close();
  }
}

/** op privacy's answer; os is the system the probes run on. */
export async function privacyStatus(home: string, core: TerminalCore, signal?: AbortSignal, os = process.platform): Promise<PrivacyStatus> {
  const kind = (await core.running(signal)) ?? (await core.choose('auto', signal)).kind;
  const program = kind === 'internal' ? core.internal.holderPath : core.herdr.bin;
  const p: PrivacyStatus = {
    files: Access.Unknown,
    terminals: Access.Unknown,
    accessibility: { app: Access.Unknown, terminals: Access.Unknown },
    hc: program,
    kind,
  };
  if (os === 'darwin') {
    const folders = fdaFolders(home);
    p.files = filesAccess(folders);
    const [terminals, app, controls] = await Promise.all([
      terminalsAccess(core.socket, ['/bin/sh', '-c', FDA_SCRIPT, 'sh', ...folders], signal),
      childAccess(ACCESSIBILITY_ARGV, signal),
      terminalsAccess(core.socket, ACCESSIBILITY_ARGV, signal),
    ]);
    p.terminals = terminals;
    p.accessibility = { app, terminals: controls };
  }
  return p;
}
