// A one-operation activation helper. The detached service owns its work.
// Never instantiate an Agent, terminal lifecycle or unrelated extensions here.
import { servePlugin } from '#machine/dispatch.ts';
import { cleanEnv } from '#machine/env.ts';
import type { ServiceEnv } from '#machine/feature.ts';
import { launchService } from '#machine/service.ts';
import { dirsFor, makeDirs, type Dirs } from '#shared/host/hostdirs.ts';
import { bootstrapDirs } from '../bun/bootstrap.ts';
import { stderrLogger } from '#shared/lib/log.ts';
import { Reader, write } from '#shared/lib/streamio.ts';
import { sleep } from '#shared/lib/wait.ts';
import { preloadNativeAddon } from '#shared/native/index.ts';
import { Op, readLine, type Header } from '#shared/proto/agentproto/index.ts';
import type { MuxStream } from '#shared/proto/mux.ts';
import { pairDuplex } from '#shared/proto/yamux.ts';
import { installedProgram, packagedNativeLoader, type InstalledProgram } from './installed.ts';

export async function activateService(instance: string, id: string, parent: number, suppliedDirs?: Dirs) {
  console.log = console.info = console.warn = console.error;
  const logger = stderrLogger('service: ');
  const dirs = suppliedDirs ?? bootstrapDirs ?? dirsFor(instance);
  makeDirs(dirs);
  await preloadNativeAddon({ hostDir: dirs.host, instance });
  const stream: MuxStream = pairDuplex(process.stdin, process.stdout);
  stream.on('error', () => {});
  const reader = new Reader(stream);
  const program = await readLine<InstalledProgram>(reader);
  const side = await installedProgram<import('#machine/feature.ts').ServiceSide>(program);
  if (side.protocol.id !== id || process.ppid !== parent) throw Error('invalid machine service owner');
  const owner = new AbortController();
  // A deferred upgrade may outlive the request that authorized it. Keep it
  // only while this node is still its parent, even on an unclean node exit.
  const monitor = setInterval(() => {
    if (process.ppid !== parent) owner.abort();
  }, 1000);
  const env: ServiceEnv = {
    instance,
    ...dirs,
    logger,
    packageVersion: program.module.version,
    loadNativeAddon: packagedNativeLoader(program.module, program.directory),
    signal: owner.signal,
    environ: () => cleanEnv(),
    launchService: (argv, signal) => launchService(argv, dirs.home, cleanEnv(), signal),
  };
  const served = side.start(env);
  try {
    const header = await readLine<Header>(reader);
    if (header.op !== Op.Plugin || header.plugin !== id || header.digest !== undefined) throw Error('invalid service operation');
    const request = AbortSignal.any([owner.signal, AbortSignal.timeout(11 * 60_000)]);
    await servePlugin(
      { stream, reader },
      header,
      new Map([[id, { protocol: side.protocol, served }]]),
      (signal) => ({ ...env, signal }),
      request,
      logger,
      { grant: (peer) => write(stream, '\0' + JSON.stringify(peer) + '\n') },
    );
    // Release stdio as soon as the reply is flushed. A deferred replacement
    // watches its own service over its own socket.
    if (!stream.writableFinished && !stream.destroyed) await new Promise<void>((done) => stream.once('finish', done).once('close', done));
    let next = 0;
    do {
      if (Date.now() >= next) {
        await Promise.resolve(served.housekeep?.(new Date())).catch((e: Error) => logger(e.message));
        next = Date.now() + 30_000;
      }
      if (!served.canSuspend || (await served.canSuspend())) break;
      await sleep(1000, owner.signal);
    } while (!owner.signal.aborted);
  } finally {
    clearInterval(monitor);
    owner.abort();
    await served.close?.();
  }
}
