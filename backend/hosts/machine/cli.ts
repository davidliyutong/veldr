// The machine side's commands of the command line (hosts/bun/main.ts): the
// node of a machine and its clients:
//
//	<slug> node [dial | stop | migrate-terminal-core] [--instance NAME] [--client ID] [--takeover] [--terminal-core]
//
// A machine runs them from the executable the hub deployed
// (~/.<slug>/agent/<version>/<slug>), the same program as the hub's.
import { closeSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { HUB_BIN } from '#shared/lib/brand.ts';
import { dirsFor, makeRun } from '#shared/host/hostdirs.ts';
import { stderrLogger } from '#shared/lib/log.ts';
import { preloadNativeAddon } from '#shared/native/index.ts';
import { dialNode, stopNodes } from '#machine/dial.ts';
import { TerminalCore } from '#machine/core.ts';
import { holdNodeLease } from '#machine/corelease.ts';
import { migrateTerminalCore } from '#machine/coremigration.ts';
import { runNode } from '#machine/node.ts';
import { buildFile, compiled } from '#machine/self.ts';
import { machineFeatures } from './features.ts';

const USAGE = `usage: ${HUB_BIN} node [dial | stop | migrate-terminal-core] [--instance NAME] [--client ID] [--takeover] [--terminal-core]\n`;

/** `node [dial | stop | migrate-terminal-core] …`: argv after `node`; the exit status. */
export async function nodeCommand(argv: string[]): Promise<number> {
  let sub = '';
  if (argv[0] === 'dial' || argv[0] === 'stop' || argv[0] === 'migrate-terminal-core') [sub, ...argv] = argv;
  let flags;
  try {
    flags = parseArgs({
      args: argv,
      options: {
        instance: { type: 'string', default: '' },
        client: { type: 'string', default: '' },
        takeover: { type: 'boolean', default: false },
        'terminal-core': { type: 'boolean', default: false },
      },
      strict: true,
      allowPositionals: false,
    }).values;
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n${USAGE}`);
    return 2;
  }
  const instance = flags.instance ?? '';
  const logger = stderrLogger(`${HUB_BIN} node: `);
  if (sub === 'migrate-terminal-core' || (sub === 'stop' && flags['terminal-core'])) {
    await preloadNativeAddon({ instance }).catch(() => {});
  }
  switch (sub) {
    case 'dial':
      return dial(instance, flags.client ?? '', logger);
    case 'migrate-terminal-core': {
      if (flags.client || flags.takeover || flags['terminal-core']) {
        process.stderr.write(USAGE);
        return 2;
      }
      try {
        await migrateTerminalCore(instance, dirsFor(instance), { logger });
        process.stdout.write('imported the layout and stopped the drained terminal core\n');
        return 0;
      } catch (e) {
        logger((e as Error).message);
        return 1;
      }
    }
    case 'stop': {
      try {
        const n = await stopNodes(instance);
        process.stdout.write(`stopped ${n} node(s)\n`);
        if (flags['terminal-core']) {
          const dirs = dirsFor(instance);
          makeRun(dirs.run);
          const lease = holdNodeLease(dirs.run);
          try {
            if (await new TerminalCore(instance, dirs, { logger }).stop()) process.stdout.write('stopped the terminal core\n');
          } finally {
            closeSync(lease);
          }
        }
        return 0;
      } catch (e) {
        logger((e as Error).message);
        return 1;
      }
    }
  }
  const ac = new AbortController();
  process.on('SIGTERM', () => ac.abort());
  process.on('SIGINT', () => ac.abort());
  // A node outlives the ssh session or terminal that started it.
  process.on('SIGHUP', () => {});
  try {
    await runNode({
      instance,
      logger,
      features: machineFeatures(),
      takeover: flags.takeover,
      signal: ac.signal,
      build: buildFile(),
      // A run from the sources has no program to link commands in <data dir>/bin to.
      exe: compiled() ? process.execPath : undefined,
    });
    return 0;
  } catch (e) {
    logger(`exit: ${(e as Error).message}`);
    return 1;
  }
}

/** Pipes standard input and output to the node until either side ends. */
async function dial(instance: string, client: string, logger: ReturnType<typeof stderrLogger>): Promise<number> {
  const ac = new AbortController();
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(sig, () => ac.abort());
  let conn;
  try {
    conn = await dialNode({ instance, client, sshConnection: process.env.SSH_CONNECTION, logger, signal: ac.signal });
  } catch (e) {
    logger((e as Error).message);
    return 1;
  }
  await new Promise<void>((resolve) => {
    let done = false;
    const end = () => {
      if (done) return;
      done = true;
      resolve();
    };
    ac.signal.addEventListener('abort', end, { once: true });
    process.stdin.on('end', end).on('error', end);
    conn.on('end', end).on('close', end).on('error', end);
    process.stdout.on('error', end);
    process.stdin.pipe(conn);
    conn.pipe(process.stdout);
  });
  conn.destroy();
  return 0;
}
