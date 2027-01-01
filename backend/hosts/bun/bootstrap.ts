import { bindNetwork, network, type Supervisor, type HostControl, type ServiceEvent, type WorkspaceControl } from '#shared/host/network.ts';
import { RpcPeer } from '../../../packages/services/src/rpc.ts';
import { hostControl, workerPort } from '../common/extension-pipe.ts';
import { MessageChannel, Worker } from 'node:worker_threads';
import { bindStore } from '#shared/store/service.ts';
import { closeSync, readSync, writeSync } from 'node:fs';
import { basename, isAbsolute } from 'node:path';
import { bindExecutable } from '#shared/host/executable.ts';
import type { Dirs } from '#shared/host/hostdirs.ts';
import { bindHostID, validKey } from '#shared/host/hostid.ts';
import { SLUG } from '#shared/lib/brand.ts';

export function parseMachineBootstrap(context: { dirs?: unknown; hostId?: unknown }): { dirs?: Dirs; hostId?: string } {
  let dirs: Dirs | undefined;
  if (context.dirs !== undefined) {
    if (!context.dirs || typeof context.dirs !== 'object') throw new Error('invalid machine host dirs');
    const raw = context.dirs as Record<string, unknown>;
    const { home, base, host, run } = raw;
    if (
      typeof home !== 'string' ||
      typeof base !== 'string' ||
      typeof host !== 'string' ||
      typeof run !== 'string' ||
      !isAbsolute(home) ||
      !isAbsolute(base) ||
      !isAbsolute(host) ||
      !isAbsolute(run)
    ) {
      throw new Error('invalid machine host dirs');
    }
    dirs = Object.freeze({ home, base, host, run });
  }
  let hostId: string | undefined;
  if (context.hostId !== undefined) {
    if (typeof context.hostId !== 'string' || !validKey(context.hostId)) throw new Error('invalid machine host id');
    hostId = context.hostId;
  }
  return { dirs, hostId };
}

declare const BUILD_VERSION: string;
declare const BUILD_PLATFORM: string;

// Windows reserves the child's stdin/stdout for this private RPC pipe.
// The outer process alone owns the desktop transport.
function bootstrap() {
  const windows = process.platform === 'win32';
  const fd = windows ? 0 : Number(process.env.CORE_CONTROL_FD);
  delete process.env.CORE_CONTROL_FD;
  if (!windows && (!Number.isSafeInteger(fd) || fd < 3)) throw new Error('missing host control pipe');
  const bytes = Buffer.alloc(65536);
  let length = 0;
  while (length < bytes.length) {
    const n = readSync(fd, bytes, length, bytes.length - length, null);
    if (!n) break;
    length += n;
    if (bytes[length - 1] === 10) break;
  }
  if (!length || bytes[length - 1] !== 10) throw new Error('truncated host context');
  const context = JSON.parse(bytes.toString('utf8', 0, length));
  const link = SLUG + '-mcp';
  const name = basename(context.argv0);
  const cmd = process.argv[2];
  const role = name === link || name.startsWith(link + '-') ? 'mcp-link' : !cmd || cmd.startsWith('-') ? 'serve' : cmd;
  if (
    context.protocol !== 1 ||
    context.role !== role ||
    context.version !== BUILD_VERSION ||
    context.target !== BUILD_PLATFORM ||
    !/^[a-f0-9]{64}$/.test(context.build) ||
    !isAbsolute(context.executable) ||
    !isAbsolute(context.installation)
  ) {
    throw new Error('host identity mismatch');
  }
  bindExecutable(context);
  if (context.machine === true) {
    if (!['machine-host', 'machine-service'].includes(role) || windows || context.parent !== process.ppid)
      throw Error('invalid machine host owner');
    machineOwner = context.parent;
    const parsed = parseMachineBootstrap(context);
    bootstrapDirs = parsed.dirs;
    bootstrapHostId = parsed.hostId;
    if (bootstrapHostId) bindHostID(bootstrapHostId);
  }
  const supervised = ['serve', 'desktop', 'plugin'].includes(role);
  if ((context.supervised ?? false) !== supervised || (supervised && context.parent !== process.ppid)) throw Error('invalid service owner');
  if (windows || supervised || role === 'verify-host') writeSync(windows ? 1 : fd, `1 ${role} ${context.build}\n`);
  if (supervised) {
    replacement = context.generation > 0;
    const { port1, port2 } = new MessageChannel();
    const worker = new Worker(new URL('./workspace-io.ts', import.meta.url), { workerData: { fd, storage: port2 }, transferList: [port2] });
    bindStore({ port: port1 });
    worker.once('exit', () => process.exit(1));
    worker.once('error', (error) => {
      console.error(error);
      process.exit(1);
    });
    supervisor = new RpcPeer<HostControl, WorkspaceControl, never, ServiceEvent>(
      workerPort(worker),
      { network: (event, { bytes }) => network!.receive(event, bytes) },
      {
        reserveFor: hostControl,
        event(event) {
          network?.event(event);
        },
        closed() {
          // A lost parent cannot leave a writer behind with no namespace lock.
          process.exit(1);
        },
      },
    );
    if (role !== 'plugin') bindNetwork(supervisor);
  } else if (!windows) closeSync(fd);
  if (role === 'verify-host') process.exit(0);
}

export let replacement = false;
export let supervisor: Supervisor | undefined;
export let machineOwner: number | undefined;
export let bootstrapDirs: Dirs | undefined;
export let bootstrapHostId: string | undefined;
if (Bun.isStandaloneExecutable) bootstrap();
