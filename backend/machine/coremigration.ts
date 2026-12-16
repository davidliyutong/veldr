// Offline, explicitly requested transition of a drained legacy instance.
// No terminal input, kill, takeover, or automatic retry on a failed stop.
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync } from 'node:fs';
import { makeRun, type Dirs } from '#shared/host/hostdirs.ts';
import { LAYOUT_DOCUMENT } from '#shared/lib/layout.ts';
import { waitMs } from '#shared/lib/wait.ts';
import { Conn, coreKindOf, type Terminal } from '#shared/proto/hc/index.ts';
import { TerminalCore, type TerminalCoreOptions } from './core.ts';
import { withDrainedNodes } from './corelease.ts';
import { dialUnix } from './sockets.ts';
import { peerCred, socketFd } from './sys/proc.ts';
import { TermcoreStore, termcoreDbPath } from './termcore/store.ts';

function identity(socket: string) {
  const st = lstatSync(socket, { bigint: true });
  if (!st.isSocket() || Number(st.uid) !== process.getuid!()) throw new Error('invalid terminal core socket');
  return `${st.dev}/${st.ino}/${st.ctimeNs}`;
}

async function snapshot(core: TerminalCore, signal: AbortSignal) {
  const socket = identity(core.socket);
  const stream = await dialUnix(core.socket, signal);
  try {
    const { pid, uid } = peerCred(socketFd(stream));
    if (pid <= 1 || uid !== process.getuid!()) throw new Error('unknown terminal core process');
    const { hello, conn } = await Conn.dial(stream, signal);
    try {
      if (coreKindOf(hello) !== 'herdr-core' || !hello.core?.id || !hello.version) throw new Error('expected a running legacy core');
      const list = await conn.call<{ terminals: Terminal[]; hidden_finished?: number }>('terminal.list', { all: true }, { signal });
      if (!Array.isArray(list.terminals) || (list.hidden_finished ?? 0) !== 0) throw new Error('incomplete terminal list');
      const addresses = list.terminals
        .map((t) => {
          if (t?.state !== 'finished' || typeof t.address !== 'string' || !/^t[1-9][0-9]*$/.test(t.address))
            throw new Error('terminal core not drained');
          return t.address;
        })
        .sort();
      const doc = await conn.call<{ version: number; value: unknown }>('doc.get', { name: LAYOUT_DOCUMENT }, { signal });
      const layout = doc.value as { version?: number; workspaces?: unknown; tabs?: unknown } | null;
      if (
        !Number.isSafeInteger(doc.version) ||
        doc.version < 0 ||
        (doc.version === 0
          ? layout !== null
          : !layout ||
            !(
              (layout.version === 2 && Array.isArray(layout.workspaces)) ||
              ((layout.version === 1 || layout.version === undefined) && Array.isArray(layout.tabs))
            ))
      )
        throw new Error('unknown legacy layout');
      if (socket !== identity(core.socket)) throw new Error('terminal core socket changed');
      const hash = createHash('sha256')
        .update(JSON.stringify([socket, pid, hello.core.id, hello.version, addresses, doc.version, layout]))
        .digest('hex');
      return { hash, addresses, layout, pid, socket };
    } finally {
      conn.close();
    }
  } finally {
    stream.destroy();
  }
}

function requireNoHolders(dir: string) {
  try {
    if (readdirSync(dir).some((name) => name.endsWith('.sock'))) throw new Error('existing terminal holders');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
}

async function confirmExit(pid: number, socket: string) {
  const signal = AbortSignal.timeout(5000);
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e;
      if (lstatSync(socket, { throwIfNoEntry: false })) throw new Error('terminal core socket still present');
      return;
    }
    await waitMs(50, signal);
  }
}

export async function migrateTerminalCore(instance: string, dirs: Dirs, options: TerminalCoreOptions = {}): Promise<void> {
  makeRun(dirs.run);
  const core = new TerminalCore(instance, dirs, options);
  await withDrainedNodes(dirs.run, async () => {
    const signal = AbortSignal.timeout(30_000);
    const old = await snapshot(core, signal);
    requireNoHolders(core.internal.ptyDir);
    const carried = await core.herdr.embedded();
    if (!carried || (await core.herdr.digest(true)) !== carried.digest) throw new Error('legacy executable does not match this build');
    const holder = await core.internal.embedded();
    if (
      !holder ||
      (await core.internal.binary()) !== core.internal.holder.path ||
      (await core.internal.holder.digest(true)) !== holder.digest
    )
      throw new Error('missing verified terminal holder');
    const path = termcoreDbPath(dirs.base);
    const store = TermcoreStore.open(path);
    let floor: number;
    try {
      if ((await snapshot(core, signal)).hash !== old.hash) throw new Error('legacy state changed before import');
      floor = store.importLegacyLayout(old.layout, old.addresses, signal, old.hash);
    } finally {
      store.close();
    }
    const check = TermcoreStore.open(path);
    try {
      check.verifyLegacyImport(old.hash, old.layout, floor);
    } finally {
      check.close();
    }
    if ((await core.herdr.digest(true)) !== carried.digest || (await core.internal.holder.digest(true)) !== holder.digest)
      throw new Error('terminal executable changed');
    if ((await snapshot(core, signal)).hash !== old.hash) throw new Error('legacy state changed before stop');
    requireNoHolders(core.internal.ptyDir);
    if (identity(core.socket) !== old.socket) throw new Error('terminal core socket changed');
    signal.throwIfAborted();
    await core.herdr.stop(signal);
    await confirmExit(old.pid, core.socket);
  });
}
