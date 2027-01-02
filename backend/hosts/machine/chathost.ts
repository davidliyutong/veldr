import { prepareHolder } from '#machine/holder.ts';
// The chat-host command of the command line (hosts/bun/main.ts):
//
//	<slug> chat-host --base DIR --run DIR
//
// The process of a machine that runs coding agents headless for the chat
// feature (features/chat/machine/host): it serves the socket of the
// instance's run directory --run, keeps its journal in the instance's data
// directory --base, logs to its private file there, and
// ends on SIGHUP, SIGTERM or SIGINT, when told
// to, or when it has nothing left to do; one that has not ended 30 s after it
// began to stop exits with status 1, its agents killed. Status 2 is a wrong
// command line, 1 a host that did not serve (another serves the socket, the
// directories are not the user's alone, a newer host's journal). The chat plugin
// starts it as a detached service.
import { isAbsolute } from 'node:path';
import { parseArgs } from 'node:util';
import { hostDir } from '#shared/host/hostdirs.ts';
import { HUB_BIN, SLUG } from '#shared/lib/brand.ts';
import { preloadNativeAddon } from '#shared/native/index.ts';
import { chatSpec } from '#shared/agents/kinds.ts';
import { VERSION } from '#shared/proto/agentproto/index.ts';
import { RunningError, detectHostRuntime, serveHost } from '../../../plugins/chat/machine/host/host.ts';
import { LogFile, hostLogger } from '../../../plugins/chat/machine/host/log.ts';
import { collabMcpServer } from './collabmcp.ts';
import { chatAdapters } from './chat-adapters.ts';

const USAGE = `usage: ${HUB_BIN} chat-host --base DIR --run DIR [--host DIR]\n`;

const SIGNALS = ['SIGHUP', 'SIGTERM', 'SIGINT'] as const;

/** `chat-host …`: argv after `chat-host`; the exit status. */
export async function chatHostCommand(argv: string[]): Promise<number> {
  let pluginVersion: string | undefined;
  let base = '';
  let run = '';
  let host: string | undefined;
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      options: {
        'plugin-version': { type: 'string' },
        base: { type: 'string', default: '' },
        run: { type: 'string', default: '' },
        host: { type: 'string' },
      },
      strict: true,
      allowPositionals: true,
    });
    pluginVersion = values['plugin-version'];
    base = values.base ?? '';
    run = values.run ?? '';
    host = values.host;
    if (positionals.length > 0) throw new Error('arguments after the flags');
  } catch {
    base = '';
  }
  if (base === '' || run === '' || (host !== undefined && !isAbsolute(host))) {
    process.stderr.write(USAGE);
    return 2;
  }
  const log = await LogFile.open(base).catch(() => null);
  const logger = hostLogger(`${HUB_BIN} chat-host: `, log);

  const resolvedHost = host ?? hostDir(base);
  await preloadNativeAddon({ hostDir: resolvedHost }).catch((e) => logger(`native addon: ${(e as Error).message}`));
  let code = 0;
  try {
    await serveHost({
      pluginVersion,
      holder: async () => (await prepareHolder(resolvedHost)).path,
      runtime: detectHostRuntime(process.versions, Bun.isStandaloneExecutable),
      base,
      run,
      logger,
      adapters: chatAdapters({ base }),
      spec: chatSpec,
      collabMcp: (chat) => collabMcpServer(run, chat),
      client: { name: SLUG, version: VERSION },
      signals: (on) => {
        const handlers = SIGNALS.map((sig) => [sig, () => on(sig)] as const);
        for (const [sig, h] of handlers) process.on(sig, h);
        return () => {
          for (const [sig, h] of handlers) process.off(sig, h);
        };
      },
      exit: (c) => process.exit(c),
    });
  } catch (e) {
    if (e instanceof RunningError) logger(`another chat host serves ${run}`);
    else logger(`exit: ${(e as Error).message}`);
    code = 1;
  }
  await log?.close();
  return code;
}
