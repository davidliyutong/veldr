// Xvfb discovery, unprivileged Debian package download/unpack and package
// retention pruning.
import { mkdir, mkdtemp, readdir, rename, rm, stat, utimes } from 'node:fs/promises';
import { posix } from 'node:path';
import { isExecutable, lookPath } from '../gpu.ts';
import { lastN, run } from '../run.ts';
import { STAGING_RETENTION_MS, VERSION_RETENTION_MS, linux } from './types.ts';

const VERSION_NAME = /^[0-9][A-Za-z0-9.+~_-]*$/;
const UNSAFE_VERSION = /[^A-Za-z0-9.+~-]/g;

/** Unpacked Xvfb packages, most recently used first. */
export async function unpackedXvfb(root: string): Promise<string[]> {
  let ents;
  try {
    ents = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const dirs: Array<{ path: string; mod: number }> = [];
  for (const e of ents) {
    if (!e.isDirectory() || e.name.startsWith('.')) continue;
    const p = posix.join(root, e.name);
    try {
      dirs.push({ path: p, mod: (await stat(p)).mtimeMs });
    } catch {
      // gone
    }
  }
  return dirs.sort((a, b) => b.mod - a.mod).map((d) => d.path);
}

/** An Xvfb on the machine or one unpacked earlier. */
export async function findXvfb(root: string, path?: string): Promise<string> {
  const p = await lookPath('Xvfb', path);
  if (p) return p;
  for (const c of ['/usr/bin/Xvfb', '/usr/local/bin/Xvfb']) if (await isExecutable(c)) return c;
  for (const d of await unpackedXvfb(root)) {
    const x = posix.join(d, 'usr', 'bin', 'Xvfb');
    if (await isExecutable(x)) return x;
  }
  return '';
}

/** Whether the distribution's Xvfb package can be fetched without
 * privileges (Debian and derivatives). */
export async function canInstallXvfb(path?: string): Promise<boolean> {
  if (!linux) return false;
  return (await lookPath('apt-get', path)) !== null && (await lookPath('dpkg-deb', path)) !== null;
}

/** Fetches the distribution's xvfb package with apt-get download
 * (verified against apt's signed package lists) and unpacks it below
 * root. It relies on the libraries, xkbcomp and keyboard data an X
 * server or Xwayland already brought onto the machine. */
export async function installXvfb(opts: {
  root: string;
  path?: string;
  environ: () => Record<string, string>;
  signal?: AbortSignal;
}): Promise<void> {
  if (!(await canInstallXvfb(opts.path))) {
    throw new Error('Xvfb is not installed and cannot be fetched without apt-get and dpkg-deb');
  }
  await mkdir(opts.root, { recursive: true, mode: 0o755 });
  const tmp = await mkdtemp(posix.join(opts.root, '.fetch-'));
  const env = opts.environ();
  const deadline = Date.now() + 5 * 60_000;
  const left = () => Math.max(1, deadline - Date.now());
  try {
    const dl = await run(['apt-get', 'download', 'xvfb'], { env, cwd: tmp, timeoutMs: left(), signal: opts.signal });
    if (dl.code !== 0) throw new Error(`apt-get download xvfb: exit status ${dl.code}: ${lastN(dl.out, 400)}`);
    const debs = (await readdir(tmp)).filter((n) => n.startsWith('xvfb_') && n.endsWith('.deb'));
    if (debs.length !== 1) throw new Error('apt-get download xvfb produced no package');
    const deb = posix.join(tmp, debs[0]);
    const f = await run(['dpkg-deb', '-f', deb, 'Version'], { env, timeoutMs: left(), signal: opts.signal });
    if (f.code !== 0) throw new Error(`dpkg-deb: ${lastN(f.out, 400)}`);
    const ver = f.out.trim().replace(UNSAFE_VERSION, '_');
    if (!VERSION_NAME.test(ver)) throw new Error(`xvfb package with an unexpected version ${JSON.stringify(ver)}`);
    const dest = posix.join(opts.root, ver);
    if (await isExecutable(posix.join(dest, 'usr', 'bin', 'Xvfb'))) {
      const now = new Date();
      await utimes(dest, now, now);
      return;
    }
    const stage = posix.join(tmp, 'root');
    const x = await run(['dpkg-deb', '-x', deb, stage], { env, timeoutMs: left(), signal: opts.signal });
    if (x.code !== 0) throw new Error(`dpkg-deb: ${lastN(x.out, 400)}`);
    if (!(await isExecutable(posix.join(stage, 'usr', 'bin', 'Xvfb')))) throw new Error('the xvfb package contains no usr/bin/Xvfb');
    await rm(dest, { recursive: true, force: true });
    await rename(stage, dest);
    await pruneXvfb(opts.root, dest);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

/** Removes unpacked packages other than keep that were not used for
 * VERSION_RETENTION_MS, and downloads that did not finish. */
export async function pruneXvfb(root: string, keep = '', now = Date.now(), stagingOnly = false): Promise<void> {
  let names: string[];
  try {
    names = await readdir(root);
  } catch {
    return;
  }
  for (const name of names) {
    const p = posix.join(root, name);
    if (p === keep) continue;
    const st = await stat(p).catch(() => null);
    if (!st) continue;
    const limit = name.startsWith('.fetch-') ? STAGING_RETENTION_MS : name.startsWith('.') || stagingOnly ? Infinity : VERSION_RETENTION_MS;
    if (now - st.mtimeMs > limit) await rm(p, { recursive: true, force: true }).catch(() => {});
  }
}
