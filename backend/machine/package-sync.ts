import { randomUUID } from 'node:crypto';
import { lstat, readdir, rename, rm, rmdir, utimes, writeFile } from 'node:fs/promises';
import { posix as path } from 'node:path';
import { ensurePrivateDir } from '#shared/host/hostdirs.ts';
import { readRegular } from '#shared/host/regular.ts';
import { isDeepStrictEqual } from 'node:util';
import { SerialQueue } from '#shared/lib/wait.ts';
import { Fail } from '#shared/lib/fail.ts';
import { digest } from '#shared/plugins/archive.ts';
import { decodeCatalog, MAX_CATALOG_BYTES, SYNC_TIMEOUT, type MachineModule } from '#shared/plugins/machine.ts';
import {
  currentNativePlatform,
  extractPluginNativeAddon,
  pluginNativeExtractedFilename,
  verifyPluginNativeFile,
  type MachineNativePlatform,
} from '#shared/plugins/native.ts';
import { ChunkReader, readBody, writeLine, type Header } from '#shared/proto/agentproto/index.ts';
import { MachineProgram } from './package-action.ts';
import type { Conn } from './stream.ts';

// Serialize directory creation and eviction, never a network transfer.
// A new session can reserve the same release during an SSH/QUIC handoff.
const changes = new SerialQueue();
const root = (host: string) => path.join(host, 'node-plugins');

async function privatePath(parent: string, parts: string[]) {
  for (const part of parts) {
    parent = path.join(parent, part);
    await ensurePrivateDir(parent);
  }
  return parent;
}

async function cached(dir: string, m: MachineModule) {
  const bytes = await readRegular(path.join(dir, 'machine.mjs'), m.size, { noFollow: true }).catch(() => null);
  return bytes?.length === m.size && digest(bytes) === m.integrity;
}

function cachedNative(dir: string, id: string, spec: { integrity: string; size: number }) {
  const file = path.join(dir, 'native', pluginNativeExtractedFilename(id, spec.integrity));
  return verifyPluginNativeFile(file, spec.integrity, spec.size);
}

async function readChunkedExact(conn: Conn, size: number, expectedDigest: string, signal: AbortSignal): Promise<Buffer> {
  const bytes = Buffer.alloc(size);
  let offset = 0;
  for await (const chunk of new ChunkReader(conn.reader)) {
    signal.throwIfAborted();
    if (chunk.length + offset > bytes.length) throw new Fail('too_large');
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  if (offset !== size || digest(bytes) !== expectedDigest) throw new Fail('bad_digest');
  return bytes;
}

async function install(conn: Conn, dir: string, m: MachineModule, signal: AbortSignal) {
  const bytes = await readChunkedExact(conn, m.size, m.integrity, signal);
  const tmp = path.join(dir, '.tmp-' + randomUUID());
  try {
    await writeFile(tmp, bytes, { mode: 0o600, flag: 'wx' });
    signal.throwIfAborted();
    await rename(tmp, path.join(dir, 'machine.mjs'));
  } finally {
    await rm(tmp, { force: true });
  }
}

async function installNative(conn: Conn, dir: string, id: string, spec: { integrity: string; size: number }, signal: AbortSignal) {
  const bytes = await readChunkedExact(conn, spec.size, spec.integrity, signal);
  signal.throwIfAborted();
  extractPluginNativeAddon(bytes, path.join(dir, 'native'), id, spec.integrity);
}

async function directories(dir: string) {
  const entries = await readdir(dir, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return [];
    throw e;
  });
  return entries.filter((item) => item.isDirectory()).map((item) => path.join(dir, item.name));
}

// Only a verified sync from the same Hub can withdraw a release. Overlapping
// transports (including a QUIC handoff) keep their own workers and leases.
type Attached = () => readonly { packages: NodePackages }[];
async function removeEmpty(dir: string) {
  await rmdir(dir).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT' && e.code !== 'ENOTEMPTY' && e.code !== 'EEXIST') throw e;
  });
}
const release = /^[a-f0-9]{64}$/;
async function prune(dir: string, keep: ReadonlySet<string>) {
  // A drain can finish well after the initial directory check.
  await ensurePrivateDir(path.dirname(dir));
  await ensurePrivateDir(dir);
  for (const id of await directories(dir)) {
    for (const version of await directories(id)) {
      for (const build of await directories(version)) {
        if (release.test(path.basename(build)) && !keep.has(build)) await rm(build, { recursive: true, force: true });
      }
      await removeEmpty(version);
    }
    await removeEmpty(id);
  }
}

export function reapPackages(host: string, attached: Attached, now: Date) {
  return changes.run(async () => {
    const parent = root(host);
    if (!(await lstat(parent).catch(() => null))?.isDirectory()) return;
    await ensurePrivateDir(parent);
    for (const dir of await directories(parent)) {
      if (!release.test(path.basename(dir))) continue;
      const stat = await lstat(dir);
      if (stat.mtimeMs < now.getTime() - 30 * 86400000 && !attached().some((s) => s.packages.owner === dir))
        await rm(dir, { recursive: true, force: true });
    }
  });
}

// @state node-plugin-modules | One Hub transport and release | Node reconnect, package change or disconnect | Check the requested digest before binding | Drop session workers on withdrawal, evict unused caches after 30 days | Hub-selected machine code only
export class NodePackages {
  #programs = new Map<string, MachineProgram>();
  #staging?: Set<string>;
  #owner?: string;
  // A transport can still serve an earlier release while draining. The
  // latest verified selection for this Hub determines what stays cached.
  #selected?: ReadonlySet<string>;

  get owner() {
    return this.#owner;
  }
  static #prune(dir: string, selected: ReadonlySet<string>, attached: Attached) {
    const keep = new Set(selected);
    for (const { packages } of attached()) {
      if (packages.#owner !== dir) continue;
      packages.#selected = selected;
      for (const directory of packages.#staging ?? []) keep.add(directory);
      for (const program of packages.#programs.values()) keep.add(program.directory);
    }
    return prune(dir, keep);
  }
  get(id: string) {
    const program = this.#programs.get(id);
    if (!program) throw new Fail('plugin_not_installed', 409);
    return program;
  }
  async housekeep(now: Date) {
    await Promise.all([...this.#programs.values()].map((program) => program.housekeep(now)));
  }

  async close(attached: Attached) {
    const old = [...this.#programs.values()];
    await Promise.all(old.map((p) => p.close()));
    this.#programs.clear();
    const dir = this.#owner;
    if (!dir || !old.length) return;
    await changes.run(async () => {
      const selected = this.#selected;
      if (selected && old.some((p) => !selected.has(p.directory))) await NodePackages.#prune(dir, selected, attached);
    });
  }

  async sync(host: string, conn: Conn, h: Header, reserved: ReadonlySet<string>, attached: Attached, ended: AbortSignal) {
    const n = h.params_length;
    if (!n || !Number.isSafeInteger(n) || n < 1 || n > MAX_CATALOG_BYTES || this.#staging) throw new Fail('bad_params');
    const staging = (this.#staging = new Set<string>());
    const signal = AbortSignal.any([ended, AbortSignal.timeout(SYNC_TIMEOUT)]);
    const abort = () => conn.stream.destroy();
    signal.addEventListener('abort', abort, { once: true });
    try {
      signal.throwIfAborted();
      const { owner, entries } = decodeCatalog(await readBody(conn.reader, n), reserved);
      const dir = path.join(root(host), owner);
      if (this.#owner && this.#owner !== dir) throw new Fail('bad_params');
      this.#owner = dir;
      const next = new Map<string, MachineProgram>();
      const candidates: MachineProgram[] = [];
      await changes.run(async () => {
        await privatePath(host, ['node-plugins', owner]);
        const now = new Date();
        await utimes(dir, now, now);
        for (const m of entries) {
          signal.throwIfAborted();
          const parts = [m.id, m.version, m.digest];
          const directory = path.join(dir, ...parts);
          staging.add(directory);
          const old = this.#programs.get(m.id);
          if (old?.module.digest === m.digest) {
            if (!isDeepStrictEqual(old.module, m)) throw new Fail('bad_params');
            next.set(m.id, old);
            continue;
          }
          await privatePath(dir, parts);
          await privatePath(directory, ['cache']);
          const p = new MachineProgram(m, directory);
          next.set(m.id, p);
          candidates.push(p);
        }
      }, signal);
      const plat = currentNativePlatform();
      const missing: MachineProgram[] = [];
      const missingNative: Array<{ program: MachineProgram; platform: MachineNativePlatform; spec: { integrity: string; size: number } }> =
        [];
      for (const p of candidates) {
        signal.throwIfAborted();
        if (!(await cached(p.directory, p.module))) missing.push(p);
        if (plat && plat !== 'windows-amd64' && p.module.native) {
          const spec = p.module.native[plat];
          if (spec && !cachedNative(p.directory, p.module.id, spec)) {
            missingNative.push({ program: p, platform: plat, spec });
          }
        }
      }
      if (missing.length || missingNative.length) {
        await writeLine(conn.stream, {
          ok: true,
          plugin: missing.map((p) => p.module.id),
          ...(missingNative.length && {
            plugin_native: missingNative.map((n) => ({ id: n.program.module.id, platform: n.platform })),
          }),
        });
        for (const p of missing) await install(conn, p.directory, p.module, signal);
        for (const { program, spec } of missingNative) await installNative(conn, program.directory, program.module.id, spec, signal);
      }
      signal.throwIfAborted();
      await Promise.all([...this.#programs].map(([id, p]) => (next.get(id) === p ? undefined : p.close())));
      ended.throwIfAborted();
      this.#programs = next;
      await changes.run(() => NodePackages.#prune(dir, staging, attached), signal);
      await writeLine(conn.stream, { ok: true, plugin: [] });
    } finally {
      this.#staging = undefined;
      signal.removeEventListener('abort', abort);
    }
  }
}
