// Control is private to the Rust node. An admitted connection has its own
// socket, so plugin traffic never blocks takeover or shutdown messages.
import { posix } from 'node:path';
import { rmSync } from 'node:fs';
import { RpcPeer, RpcError, type Method } from '../../../packages/services/src/rpc.ts';
import { pipePort } from '../common/extension-pipe.ts';
import type { Socket } from 'node:net';
import type { MuxStream } from '#shared/proto/mux.ts';
import { requireNativeAddon } from '#machine/sys/libc.ts';
import { Agent } from '#machine/agent.ts';
import { peerCred, socketFd } from '#machine/sys/proc.ts';
import { inode, listenUnix } from '#machine/sockets.ts';
import { Reader } from '#shared/lib/streamio.ts';
import { stderrLogger } from '#shared/lib/log.ts';
import { installation, buildDigest } from '#shared/host/executable.ts';
import { dirsFor, makeDirs } from '#shared/host/hostdirs.ts';
import { preloadNativeAddon } from '#shared/native/index.ts';
import { readLine, type NodeInfo } from '#shared/proto/agentproto/index.ts';
import { pairDuplex } from '#shared/proto/yamux.ts';
import { MachineSession } from './session.ts';
import { machineFeatures } from './features.ts';

type MachineControl = {
  prepareTakeover: Method<null, boolean>;
  start: Method<{ resumeCore: boolean }>;
  drain: Method<{ next: NodeInfo; detach: boolean }>;
};
type MachineEvent = { prepared: string } | { sessions: number };

export async function serveMachineHost(instance: string, parent: number) {
  const log = stderrLogger('machine: ');
  console.log = console.info = console.warn = console.error;
  const dirs = dirsFor(instance);
  makeDirs(dirs);
  await preloadNativeAddon({ hostDir: dirs.host, instance });
  const features = await machineFeatures();
  const path = posix.join(dirs.run, 'm' + process.pid);
  let agent: Agent | undefined;
  const sessions = new Map<number, MachineSession>();
  const serve = async (socket: Socket) => {
    let handed = false;
    socket.on('error', () => {});
    try {
      const peer = peerCred(socketFd(socket));
      if (!agent || peer.pid !== parent || peer.uid !== process.getuid!()) return;
      const reader = new Reader(socket);
      const hello = await readLine<
        { session: number } & (
          | { type: 'session'; transport: 'yamux' | 'quic'; client?: string; ssh_connection?: string }
          | { type: 'stream'; request?: number; transfer?: 'file' | 'loopback' }
        )
      >(reader);
      const rest = reader.release();
      if (hello.type === 'stream') {
        const session = sessions.get(hello.session);
        if (!session) return;
        socket.allowHalfOpen = true;
        const stream: MuxStream = rest === socket ? socket : pairDuplex(rest, socket);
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
              socket.write(JSON.stringify({ loopback: port }) + '\n');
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
        await agent.serve(mux, hello.client ?? '', hello.ssh_connection ?? '');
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
  let activate!: () => void;
  const prepared = new Agent(
    {
      instance,
      dirs,
      features,
      logger: log,
      exe: installation(),
      nodePid: parent,
      onSessionChange: (count) => control.notify({ sessions: count }),
    },
    (start) => {
      activate = start;
    },
  );
  const control = new RpcPeer<{}, MachineControl, MachineEvent, 'stop'>(
    pipePort(process.stdin, process.stdout),
    {
      async prepareTakeover(_, { signal }) {
        if (agent) throw new RpcError('already_started');
        const state = await prepared.hc.takeoverState(signal);
        if (state.phase !== 'adopted-internal') return { value: false };
        if (!(await prepared.hc.internal.available())) throw new RpcError('terminal_core_unavailable');
        return { value: true };
      },
      async start({ resumeCore }) {
        if (agent) throw new RpcError('already_started');
        agent = prepared;
        if (resumeCore) await agent.hc.adopt(agent.signal, 'handover');
        activate();
        if (!resumeCore) void agent.hc.adopt(agent.signal).catch((e) => log(e.message));
        return { value: undefined };
      },
      async drain({ next, detach }) {
        if (!agent) throw new RpcError('not_started');
        const signal = AbortSignal.timeout(2500);
        await agent.hc.handOver(detach, signal);
        if (!agent.hc.handedOver) throw new RpcError('handover_expired');
        agent.drain(next);
        return { value: undefined };
      },
    },
    {
      event: (event) => {
        if (event === 'stop') stopped.resolve();
      },
      closed: () => stopped.resolve(),
    },
  );
  try {
    control.notify({ prepared: buildDigest()! });
    await stopped.promise;
  } finally {
    server.close();
    if (inode(path) === ino) rmSync(path, { force: true });
    await agent?.close();
    control.close();
  }
}
