import { executable } from '#shared/host/executable.ts';
// The command line's payloads (kernel/payloads.ts): a tar archive embedded
// in the executable at build time (`bun build --compile … payload.tar`,
// found among Bun.embeddedFiles), laid out as payloads() reads it; the
// development flags --agent-dir and --ext-dir come first, and `<slug> desktop`
// may also pass a payload directory via its stdio start message. A
// development run from the sources has no archive and reads what
// scripts/build.sh staged in the repository's dist/payload.
import { openSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirFiles, layered, payloads, RELEASE_PATH, type Files, type Payloads, type ReleaseInfo } from '#kernel/payloads.ts';

/** Characters with special meaning to Bun.Archive's glob matcher (including
 * negation and extglob operators), or path traversal/control characters: none
 * appears in payload paths. */
const UNSAFE_ARCHIVE_PATH = /[*?[\]{}!()\\\0]/;

function safeArchivePath(path: string): boolean {
  if (!path || UNSAFE_ARCHIVE_PATH.test(path)) return false;
  return !path.split('/').some((seg) => seg === '' || seg === '.' || seg === '..');
}

/** Lazy archive reader: reads each requested path from the embedded tar
 * archive when it is asked for (kernel/payloads.ts caches what it parsed)
 * instead of unpacking the archive before the hub is ready. */
export function archiveFiles(archive: Pick<Bun.Archive, 'files'>): Files {
  return {
    async get(path) {
      if (!safeArchivePath(path)) return null;
      const m = await archive.files(path);
      const f = m.get(path);
      return f ? await f.bytes() : null;
    },
  };
}

/** The embedded archive's files; null when the executable has none (a
 * development run). */
function embedded(): Files | null {
  if (!Bun.isStandaloneExecutable) return null;
  const blob = Bun.embeddedFiles.find((f) => (f as File).name?.startsWith('payload'));
  if (!blob) return null;
  // Encoders, the VSIX and the release's record are read when a machine
  // needs them (kernel/payloads.ts caches parsed metadata and encoders).
  return archiveFiles(new Bun.Archive(blob));
}

/** What this executable records of its release; null for a run from the sources. */
export async function releaseRecord(): Promise<ReleaseInfo | null> {
  const b = await embedded()?.get(RELEASE_PATH);
  return b ? (JSON.parse(Buffer.from(b).toString('utf8')) as ReleaseInfo) : null;
}

/** The running executable, opened once: on Linux the running image
 * itself, elsewhere the file at its path when the program started (a file
 * put there since, by an upgrade in place, is not it). */
let ownFd: number | undefined;
function ownExecutable(): number {
  ownFd ??= openSync(executable(), 'r');
  return ownFd;
}

export async function openPayloads(o: {
  agentDir: string;
  extDir: string;
  payloadDir?: string;
  offline: boolean;
  /** False in `<slug> desktop`, whose machine builds come from its Stage 1
   * archives directory (--agent-dir) even after macOS signs the app's hub
   * executable. */
  ownDigest?: boolean;
  logger?: (line: string) => void;
}): Promise<Payloads> {
  const e = embedded();
  // --ext-dir holds <bridge>.vsix itself; the archive has it under ext/.
  const ext: Files | null = o.extDir
    ? { get: (p) => (p.startsWith('ext/') ? dirFiles(o.extDir).get(p.slice(4)) : Promise.resolve(null)) }
    : null;
  const override = o.payloadDir ? dirFiles(o.payloadDir) : null;
  const staged = Bun.isStandaloneExecutable ? null : dirFiles(fileURLToPath(new URL('../../../dist/payload/', import.meta.url)));
  const files = layered(ext, override, e ?? staged);
  return payloads({
    files,
    agentDir: o.agentDir || undefined,
    offline: o.offline,
    ...(o.logger ? { logger: o.logger } : {}),
    // The running executable is the machine build of its platform.
    ...(Bun.isStandaloneExecutable && o.ownDigest !== false ? { ownFd: ownExecutable() } : {}),
  });
}
