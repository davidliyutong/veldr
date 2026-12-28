// Control is private to the Rust node. An admitted connection has its own
// socket, so plugin traffic never blocks takeover or shutdown messages.
import { posix } from 'node:path';
import { rmSync } from 'node:fs';
import { RpcPeer, type Method } from '../../../packages/services/src/rpc.ts';
import { pipePort } from '../common/extension-pipe.ts';
import type { MachineModule } from '#shared/plugins/machine.ts';
import type { Socket } from 'node:net';
import type { MuxStream } from '#shared/proto/mux.ts';
import { requireNativeAddon } from '#machine/sys/libc.ts';
import { Agent } from '#machine/agent.ts';
import { peerCred, socketFd } from '#machine/sys/proc.ts';
import { activateSockets, inode, listenUnix } from '#machine/sockets.ts';
import { raceTimeout } from '#shared/lib/process-lifecycle.ts';
import { Reader, write } from '#shared/lib/streamio.ts';
import { stderrLogger } from '#shared/lib/log.ts';
import { buildDigest } from '#shared/host/executable.ts';
import { dirsFor, makeDirs, type Dirs } from '#shared/host/hostdirs.ts';
import { bootstrapDirs } from '../bun/bootstrap.ts';
import { preloadNativeAddon } from '#shared/native/index.ts';
import { readLine, type NodeInfo } from '#shared/proto/agentproto/index.ts';
import { pairDuplex } from '#shared/proto/yamux.ts';
import { MachineSession } from './session.ts';
import { machineFeatures } from './features.ts';

type MachineControl = { idle: Method<null, boolean> };
type MachineEvent = { ready: string };

export async function serveMachineHost(instance: string, parent: number, suppliedDirs?: Dirs) {
  const log = stderrLogger('machine: ');
  console.log = console.info = console.warn = console.error;
  const dirs = suppliedDirs ?? bootstrapDirs ?? dirsFor(instance);
  makeDirs(dirs);
  await preloadNativeAddon({ hostDir: dirs.host, instance });
  const sockets = activateSockets(dirs.run);
  const features = await machineFeatures();
  const path = posix.join(dirs.run, 'm' + process.pid);
  let bound = Promise.withResolvers<void>();
  let boundResolved = false;
  const agent = new Agent({
    instance,
    dirs,
    features,
    logger: log,
    onSessionChange: (count) => {
      if (count > 0) {
        boundResolved = true;
        bound.resolve();
      } else if (boundResolved) {
        bound = Promise.withResolvers<void>();
        boundResolved = false;
      }
    },
  });
  const sessions = new Map<number, MachineSession>();
  const serve = async (socket: Socket) => {
    let handed = false;
    socket.on('error', () => {});
    try {
      const peer = peerCred(socketFd(socket));
      if (peer.pid !== parent || peer.uid !== (process.geteuid?.() ?? process.getuid!())) return;
      const reader = new Reader(socket);
      const hello = await readLine<
        { session: number } & (
          | { type: 'local'; name: string; pid: number; uid: number }
          | { type: 'session'; transport: 'yamux' | 'quic'; client?: string; ssh_connection?: string }
          | { type: 'withdraw'; ids: string[] }
          | {
              type: 'stream';
              request?: number;
              program?: { module: MachineModule; directory: string };
              transfer?: import('#shared/proto/protocol.ts').Action['transfer'];
            }
        )
      >(reader);
      const rest = reader.release();
      if (hello.type === 'local') {
        if (rest !== socket) throw Error('early local payload');
        // Wake and mux reattachment are concurrent. A local CLI request
        // needs the hub binding before it can open a reverse stream.
        if (!sessions.size) await raceTimeout(bound.promise, 1500);
        sockets.accept(hello.name, socket, { uid: hello.uid, pid: hello.pid });
        handed = true;
        return;
      }
      if (hello.type === 'withdraw') {
        const session = sessions.get(hello.session);
        if (!session) return;
        await session.programs.withdraw(hello.ids);
        await write(socket, Buffer.from([1]));
        return;
      }
      if (hello.type === 'stream') {
        const session = sessions.get(hello.session);
        if (!session) return;
        socket.allowHalfOpen = true;
        const stream: MuxStream = rest === socket ? socket : pairDuplex(rest, socket);
        if (hello.program) session.programs.load(hello.program.module, hello.program.directory);
        if (hello.transfer === 'file')
          stream.sendFile = (fd, range) => {
            requireNativeAddon().sysSendDescriptor(socketFd(socket), fd);
            socket.write(JSON.stringify(range) + '\n');
          };
        if (hello.transfer === 'loopback')
          stream.pipeLoopback = async (port, signal) => {
            signal.throwIfAborted();
            const cancel = () => socket.destroy();
            signal.addEventListener('abort', cancel, { once: true });
            try {
              const grant = Buffer.alloc(3);
              grant.writeUInt16BE(port, 1);
              socket.write(grant);
              socket.resume();
              await new Promise<void>((resolve) => {
                if (socket.destroyed || socket.readableEnded) return resolve();
                socket.once('end', resolve).once('close', resolve);
              });
            } finally {
              signal.removeEventListener('abort', cancel);
            }
          };
        session.attach(stream, hello.request);
        handed = true;
        return;
      }
      if (sessions.has(hello.session)) return;
      const mux = new MachineSession(socket, hello.transport);
      sessions.set(hello.session, mux);
      socket.write('ready\n');
      try {
        await agent.serve(mux, hello.client ?? '', hello.ssh_connection ?? '', mux.programs);
      } finally {
        sessions.delete(hello.session);
        mux.close();
      }
    } finally {
      if (!handed) socket.destroy();
    }
  };
  const { server, ino } = await listenUnix(path, (socket) => void serve(socket).catch((err) => log(err.message)));
  const stopped = Promise.withResolvers<void>();
  const control = new RpcPeer<{}, MachineControl, MachineEvent, 'stop' | { retire: NodeInfo }>(
    pipePort(process.stdin, process.stdout),
    {
      async idle(_, { signal }) {
        return { value: await agent.canSuspend(signal) };
      },
    },
    {
      event: (event) => {
        if (event === 'stop') stopped.resolve();
        else agent.retire(event.retire);
      },
      closed: () => stopped.resolve(),
    },
  );
  try {
    sockets.published();
    control.notify({ ready: buildDigest()! });
    await stopped.promise;
  } finally {
    server.close();
    if (inode(path) === ino) rmSync(path, { force: true });
    await agent.close();
    control.close();
  }
}
