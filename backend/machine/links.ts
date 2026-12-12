// Stable commands in <data dir>/bin that outlive upgrades: a POSIX shell
// script running the link of the host's system and architecture beside it
// (`<name>-$(uname -s)-$(uname -m)`; a home that hosts of several
// architectures share has a link for each), which each agent points at its
// own executable when it starts. The vault's MCP server (`<slug>-mcp`,
// #features/vault/machine/link.ts) and the product's command in terminals
// (`<slug>`, open.ts) are such commands.
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, readlink, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { machine, type } from 'node:os';
import { posix } from 'node:path';

/** The name of the link to the executable of a system and architecture
 * (uname -s, uname -m) beside the stable command name. */
export const platformName = (name: string, system: string, arch: string): string => `${name}-${system}-${arch}`;

/** Host machine name matching `uname -m` (Bun's os.machine() returns "arm64"
 * on Linux aarch64 where `uname -m` prints "aarch64"). */
export function hostMachine(): string {
  const m = machine();
  return process.platform === 'linux' && m === 'arm64' ? 'aarch64' : m;
}

/** Temporary files of a link or script being replaced. */
const PARTIAL = /\.\d+\.[0-9a-f-]{36}\.new$/;
/** How long a temporary file of another agent may be in the middle of its
 * rename before it is removed. */
const PARTIAL_RETENTION_MS = 24 * 60 * 60_000;

/** Makes dir/name the script (its bytes as given, running this host's
 * platform link) and that link, beside it, a link to exe; each replaced
 * atomically (a file beside it renamed into place), the script only when
 * it differs. */
export async function linkCommand(dir: string, name: string, script: string, exe: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const cutoff = Date.now() - PARTIAL_RETENTION_MS;
  for (const entry of await readdir(dir).catch(() => [])) {
    if (!entry.startsWith(name) || !PARTIAL.test(entry)) continue;
    const p = posix.join(dir, entry);
    const st = await lstat(p).catch(() => null);
    if (st && st.mtimeMs < cutoff) await rm(p, { force: true }).catch(() => {});
  }
  const link = posix.join(dir, platformName(name, type(), hostMachine()));
  const cur = await readlink(link).catch(() => null);
  if (cur !== exe) {
    const tmp = `${link}.${process.pid}.${randomUUID()}.new`;
    try {
      await symlink(exe, tmp);
      await rename(tmp, link);
    } finally {
      await rm(tmp, { force: true });
    }
  }
  const path = posix.join(dir, name);
  const st = await lstat(path).catch(() => null);
  if (st?.isFile() && (await readFile(path, 'utf8').catch(() => '')) === script) return;
  const tmp = `${path}.${process.pid}.${randomUUID()}.new`;
  try {
    await writeFile(tmp, script, { mode: 0o700, flag: 'wx' });
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true });
  }
}
