// Standalone ESM entrypoint for chat-host.mjs (bundled via
// backend/scripts/chat-host-bundle.ts using ONLY node:* built-in modules,
// compatible with both Node >= 22.13.0 and Bun >= 1.4.0):
//
//   <runtime> <hostDir>/chat-host.mjs --base DIR --run DIR --holder-sha256 DIGEST
//   <runtime> <hostDir>/chat-host.mjs collab-mcp --session ID --socket PATH
//
// When spawned as a worker_threads Worker with `{ kind: 'journal' }`, this
// same bundle serves the chat SQLite journal worker directly (zero extra files).
// Anthropic's @anthropic-ai/claude-agent-sdk is strictly excluded from the
// bundle and dynamically loaded from `<base>/claude-agent-sdk/<version>/sdk.mjs`.
import { utimes } from 'node:fs/promises';
import { posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { isMainThread, workerData } from 'node:worker_threads';
import { chatSpec } from '#shared/agents/kinds.ts';
import { sha256File } from '#shared/host/checksum.ts';
import { pinHolder } from '#shared/host/holder.ts';
import { HUB_BIN, SLUG } from '#shared/lib/brand.ts';
import { dropForeignRuntimeVars } from '#shared/lib/bunenv.ts';
import { JS_RUNTIME_DIR } from '#shared/artifacts/pins/js-runtime.ts';
import { setVersion, VERSION } from '#shared/proto/agentproto/index.ts';
import { RunningError, detectHostRuntime, serveHost } from '../../../plugins/chat/machine/host/host.ts';
import { serveJournal } from '../../../plugins/chat/machine/host/journal-worker.ts';
import { LogFile, hostLogger } from '../../../plugins/chat/machine/host/log.ts';
import { restoreNodeOptions, runtimeArgv } from '../../../plugins/chat/shared/runtimecommand.ts';
import { chatAdapters } from './chat-adapters.ts';
import { buildCollabMcpServer, collabMcpCommand } from './collabmcp-core.ts';

const USAGE = `usage: chat-host.mjs --base DIR --run DIR --holder-sha256 DIGEST\n`;
/** Far below the retention of the managed runtimes (JS_RUNTIME_RETENTION_MS). */
const RUNTIME_USED_MS = 60 * 60_000;

/** The runtime as it was started: execPath has the links resolved, and a
 * package manager's versioned directory goes with its next upgrade while
 * this host runs on. A version manager's shim gives no absolute path. */
const runtimeBin = posix.isAbsolute(process.argv0) ? process.argv0 : process.execPath;

/** Counts the managed runtime this host runs on as used, which the node's
 * housekeeping removes otherwise. */
function markRuntimeUsed(base: string): void {
  const dir = posix.dirname(runtimeBin);
  if (posix.dirname(dir) !== posix.join(base, JS_RUNTIME_DIR)) return;
  const touch = () => {
    const now = new Date();
    void utimes(dir, now, now).catch(() => {});
  };
  touch();
  setInterval(touch, RUNTIME_USED_MS).unref();
}

const SIGNALS = ['SIGHUP', 'SIGTERM', 'SIGINT'] as const;

async function runChatHost(argv: string[]): Promise<number> {
  let pluginVersion: string | undefined;
  let base = '';
  let run = '';
  let expected: string | undefined;
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      options: {
        'host-version': { type: 'string' },
        'holder-sha256': { type: 'string' },
        'plugin-version': { type: 'string' },
        base: { type: 'string', default: '' },
        run: { type: 'string', default: '' },
      },
      strict: true,
      allowPositionals: true,
    });
    if (values['host-version']) setVersion(values['host-version']);
    expected = values['holder-sha256'];
    pluginVersion = values['plugin-version'];
    base = values.base ?? '';
    run = values.run ?? '';
    if (positionals.length > 0) throw new Error('arguments after the flags');
  } catch {
    base = '';
  }
  if (!expected || !/^[a-f0-9]{64}$/.test(expected) || base === '' || run === '') {
    process.stderr.write(USAGE);
    return 2;
  }
  const log = await LogFile.open(base).catch(() => null);
  const logger = hostLogger(`${HUB_BIN} chat-host: `, log);

  markRuntimeUsed(base);
  const collabCommand = runtimeArgv(process.versions.bun ? 'bun' : 'node', runtimeBin, fileURLToPath(import.meta.url));
  let code = 0;
  try {
    const path = await pinHolder(posix.dirname(fileURLToPath(import.meta.url)), expected);
    await serveHost({
      pluginVersion,
      holder: async () => {
        if ((await sha256File(path, { noFollow: true, uid: process.getuid!() })) !== expected)
          throw Error('process holder digest mismatch');
        return path;
      },
      runtime: detectHostRuntime(process.versions, false),
      base,
      run,
      logger,
      adapters: chatAdapters({ base }),
      spec: chatSpec,
      // The agent's NODE_OPTIONS are for the user's programs.
      collabMcp: (chat) => ({ ...buildCollabMcpServer(run, chat, collabCommand), env: { NODE_OPTIONS: '' } }),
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

async function main(argv: string[]): Promise<number> {
  dropForeignRuntimeVars();
  restoreNodeOptions();
  if (argv[0] === 'collab-mcp') {
    return collabMcpCommand(argv.slice(1));
  }
  return runChatHost(argv);
}

if (!isMainThread && (workerData as { kind?: unknown } | null)?.kind === 'journal') {
  serveJournal();
} else if (isMainThread) {
  void main(process.argv.slice(2)).then(
    (code) => {
      process.exit(code);
    },
    () => {
      process.stderr.write(`${HUB_BIN} chat-host: startup failed\n`);
      process.exit(1);
    },
  );
}
