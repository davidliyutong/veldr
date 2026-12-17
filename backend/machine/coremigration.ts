// Offline, explicitly requested transition of a drained legacy instance.
// No terminal input, kill, takeover, or automatic retry on a failed stop.
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync } from 'node:fs';
import * as hostid from '#shared/host/hostid.ts';
import { makeRun, type Dirs } from '#shared/host/hostdirs.ts';
import { LAYOUT_DOCUMENT } from '#shared/lib/layout.ts';
import { waitMs } from '#shared/lib/wait.ts';
import { Conn, coreKindOf, type Terminal } from '#shared/proto/hc/index.ts';
import { TerminalCore, type TerminalCoreOptions } from './core.ts';
import { withDrainedNodes } from './corelease.ts';
import {
  abortCoreMigration,
  beginCoreMigration,
  completeCoreMigration,
  observeTakeoverState,
  recordVerifiedMigration,
  socketIdentity,
  type CoreTakeoverState,
} from './coretakeover.ts';
import { dialUnix } from './sockets.ts';
import { peerCred, socketFd, startToken } from './sys/proc.ts';
import { TermcoreStore, termcoreDbPath } from './termcore/store.ts';

export type MigrateStage = 'locked' | 'before-import' | 'after-import' | 'after-verify' | 'before-stop';

export interface MigrateHooks {
  onStage?: (stage: MigrateStage) => Promise<void> | void;
  stopLegacy?: (core: TerminalCore, signal: AbortSignal) => Promise<void>;
  confirmExit?: (pid: number, token: string | null, socket: string, signal: AbortSignal) => Promise<void>;
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface MigrateOptions extends TerminalCoreOptions {
  hooks?: MigrateHooks;
}

export interface MigrateResult {
  readonly floor: number;
  readonly layoutVersion: number;
  readonly fingerprint: string;
}

export interface ConfirmExitDeps {
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readStartToken?: (pid: number) => string | null;
  probePid?: (pid: number) => void;
}

function identity(socket: string) {
  const st = lstatSync(socket, { bigint: true });
  if (!st.isSocket() || Number(st.uid) !== process.getuid!()) throw new Error('invalid terminal core socket');
  return socketIdentity(st);
}

async function snapshot(core: TerminalCore, signal: AbortSignal) {
  const socket = identity(core.socket);
  const stream = await dialUnix(core.socket, signal);
  try {
    const { pid, uid } = peerCred(socketFd(stream));
    if (pid <= 1 || uid !== process.getuid!()) throw new Error('unknown terminal core process');
    const token = startToken(pid);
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
      if (token !== null && startToken(pid) !== token) throw new Error('terminal core process changed');
      const hash = createHash('sha256')
        .update(JSON.stringify([socket, pid, token, hello.core.id, hello.version, addresses, doc.version, layout]))
        .digest('hex');
      const adopted = observeTakeoverState({
        kind: 'hello',
        hello,
        socketId: socket,
        pid,
        startToken: token,
        hostedHere: false,
        occupancy: {
          instance: core.instance,
          host: hostid.id(),
          state: 'legacy-empty',
          live: 0,
          chatHosts: 0,
          layoutVersion: doc.version,
        },
      });
      return { hash, addresses, layout, pid, startToken: token, socket, adopted };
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

// Failing to read a start token (null) never proves the process exited; only a distinct non-null token or ESRCH does.
export async function confirmExit(
  pid: number,
  token: string | null,
  socket: string,
  signal: AbortSignal,
  deps: ConfirmExitDeps = {},
): Promise<void> {
  const wait = deps.wait ?? waitMs;
  const readToken = deps.readStartToken ?? startToken;
  const probe = deps.probePid ?? ((p: number) => process.kill(p, 0));
  const sig = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
  for (;;) {
    let exited = false;
    if (token !== null) {
      const current = readToken(pid);
      if (current !== null && current !== token) {
        exited = true;
      }
    }
    if (!exited) {
      try {
        probe(pid);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e;
        exited = true;
      }
    }
    if (exited) {
      if (lstatSync(socket, { throwIfNoEntry: false })) throw new Error('terminal core socket still present');
      return;
    }
    sig.throwIfAborted();
    await wait(50, sig);
  }
}

export async function migrateTerminalCore(instance: string, dirs: Dirs, options: MigrateOptions = {}): Promise<MigrateResult> {
  makeRun(dirs.run);
  const { hooks, ...coreOptions } = options;
  const core = new TerminalCore(instance, dirs, coreOptions);
  return await withDrainedNodes(dirs.run, async () => {
    const signal = AbortSignal.timeout(30_000);
    await hooks?.onStage?.('locked');
    const old = await snapshot(core, signal);
    let state: CoreTakeoverState = beginCoreMigration(old.adopted, old.hash);
    try {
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
      await hooks?.onStage?.('before-import');
      const store = TermcoreStore.open(path);
      let floor: number;
      try {
        if ((await snapshot(core, signal)).hash !== old.hash) throw new Error('legacy state changed before import');
        floor = store.importLegacyLayout(old.layout, old.addresses, signal, old.hash);
      } finally {
        store.close();
      }
      await hooks?.onStage?.('after-import');
      const check = TermcoreStore.open(path);
      let layoutVersion: number;
      try {
        check.verifyLegacyImport(old.hash, old.layout, floor);
        layoutVersion = check.getDoc(LAYOUT_DOCUMENT).version;
      } finally {
        check.close();
      }
      state = recordVerifiedMigration(state, floor);
      await hooks?.onStage?.('after-verify');
      if ((await core.herdr.digest(true)) !== carried.digest || (await core.internal.holder.digest(true)) !== holder.digest)
        throw new Error('terminal executable changed');
      await hooks?.onStage?.('before-stop');
      if ((await snapshot(core, signal)).hash !== old.hash) throw new Error('legacy state changed before stop');
      requireNoHolders(core.internal.ptyDir);
      if (identity(core.socket) !== old.socket) throw new Error('terminal core socket changed');
      signal.throwIfAborted();
      const stopLegacy = hooks?.stopLegacy ?? ((c, sig) => c.herdr.stop(sig));
      const waitExit = hooks?.confirmExit ?? ((pid, token, socket, sig) => confirmExit(pid, token, socket, sig, { wait: hooks?.wait }));
      await stopLegacy(core, signal);
      await waitExit(old.pid, old.startToken, core.socket, signal);
      const migrated = completeCoreMigration(state);
      return { floor: migrated.addressFloor, layoutVersion, fingerprint: migrated.snapshotHash };
    } catch (e) {
      if (state.phase === 'migrating') state = abortCoreMigration(state);
      throw e;
    }
  });
}
