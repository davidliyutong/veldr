import { distributions } from './distributions.ts';
import { checkModule } from './plugin-build.ts';
import { builtins } from '#hosts/common/builtins.ts';
// `desktop`: the desktop app's hub, run directly from the Stage 1 compiled
// Bun executable (`<slug> desktop`) as a child of Electron's main process.
// It speaks the binary multiplex protocol (hosts/desktop/mux.ts) over
// stdin/stdout and listens on nothing until an administrator publishes it
// (the remote.* settings: client.sock for SSH, the WSS endpoint;
// kernel/hublink/publisher.ts, as for `serve`), using the same runtime, pty
// and remote deployment pipeline as `serve`. Its windows stay the only
// callers it serves as the desktop app. It records
// security-relevant events in <data dir>/audit.log, rotated at 5 MiB with
// one earlier file kept.
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { dirsFor, userHomeDir } from '#shared/host/hostdirs.ts';
import { HUB_BIN } from '#shared/lib/brand.ts';
import { stderrLogger, type Logger } from '#shared/lib/log.ts';
import { preloadNativeAddon } from '#shared/native/index.ts';
import { noAudit } from '#kernel/audit.ts';
import { settingsPath } from '#kernel/config/paths.ts';
import { Guard } from '#kernel/http/guard.ts';
import { controlDir as makeControlDir } from '#kernel/machines/transport/controldir.ts';
import { hubSSHFor } from '#kernel/machines/transport/hubssh.ts';
import { composeHub, type Composed } from '#hosts/common/compose.ts';
import type { Port } from '#shared/proto/hublink/bridge.ts';
import type { DesktopControlChannel, HubStart } from '#hosts/desktop/control.ts';
import { startProblem } from '#hosts/desktop/check.ts';
import { muxChild } from '#hosts/desktop/mux.ts';
import { serveParent } from '#hosts/desktop/serve.ts';
import { openPayloads } from './payloads.ts';
import { auditFile } from './audit-file.ts';
import { oneShotHost } from './ai-subscriptions.ts';
import { bunPty } from './pty.ts';

/** The built-in hub's audit file: rotated at this size, one earlier file kept. */
export const DESKTOP_AUDIT_ROTATE_BYTES = 5 << 20;

/** The audit file of the namespace's data directory (audit.log beside the
 * settings), or none when it cannot be opened (logged). */
async function desktopAudit(nodeInstance: string, logger: Logger) {
  try {
    const path = join(dirname(settingsPath(userHomeDir(), nodeInstance)), 'audit.log');
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    return await auditFile(path, logger, { rotateBytes: DESKTOP_AUDIT_ROTATE_BYTES });
  } catch (e) {
    logger(`audit log: ${(e as Error).message}; events are not recorded`);
    return undefined;
  }
}

async function startDesktopHub(s: HubStart, logger: Logger, desktopControl?: DesktopControlChannel): Promise<Composed> {
  const problem = startProblem(s);
  if (problem) throw new Error(problem);
  const controlDir = process.platform === 'win32' ? '' : makeControlDir(s.instance);
  const hubSSH = hubSSHFor(s.nodeInstance, controlDir, logger);
  const payloads = await openPayloads({
    agentDir: s.agentDir ?? '',
    extDir: '',
    payloadDir: s.payload,
    ownDigest: false,
    offline: false,
    logger,
  });
  const audit = await desktopAudit(s.nodeInstance, logger);
  await preloadNativeAddon({ hostDir: dirsFor(s.nodeInstance).host }).catch((e) => {
    logger(`native addon: ${(e as Error).message}`);
  });
  const composed = composeHub({
    checkModule,
    distributions,
    nodeInstance: s.nodeInstance,
    catalog: builtins(),
    inputs: {
      verifyKey: s.verifyKey,
      pty: process.platform === 'win32' ? undefined : bunPty,
      codeServer: { idle: 20 * 60_000 },
      seedDirs: s.seedDirs ?? [],
      aiRuntimeDir: s.aiRuntimeDir,
      desktopControl,
      oneShot: oneShotHost({ nodeInstance: s.nodeInstance, offline: payloads.offline, logger, seedDirs: s.seedDirs ?? [] }),
    },
    payloads,
    controlDir,
    hubSSH,
    localMachineOnly: s.localMachineOnly,
    // The app's windows are its clients over stdio: its origin is the one
    // the guard lets in. Paired devices come over hublink once published.
    guard: new Guard({ allowedOrigins: [s.origin], logger }),
    audit: audit?.audit ?? noAudit,
    publish: { headless: false, strictFlags: false },
    logger,
  });
  // What an administrator published (nothing by default); a failure is
  // reported in the settings, not fatal.
  await composed.publisher.start();
  return {
    ...composed,
    async run(signal) {
      try {
        await composed.run(signal);
      } finally {
        await audit?.close();
      }
    },
  };
}

export async function desktopServe(): Promise<void> {
  const logger = stderrLogger(`${HUB_BIN}: `);
  // stdout carries binary multiplex frames only; send any stray console
  // output to stderr with the hub's logs.
  const redirect = (...args: unknown[]) => logger(args.map((a) => (typeof a === 'string' ? a : String(a))).join(' '));
  console.log = redirect;
  console.info = redirect;
  console.warn = redirect;
  process.on('SIGPIPE', () => {});
  process.stdout.on('error', () => {});

  const stop = new AbortController();
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => stop.abort());

  let started = false;
  const parent = muxChild(process.stdin, process.stdout, () => {
    if (!started) process.exit(0);
    stop.abort();
  });
  process.stdin.resume();

  serveParent<Port>(parent, {
    start: (s, desktopControl) => {
      started = true;
      return startDesktopHub(s, logger, desktopControl);
    },
    port: (p) => p,
    logger,
    exit: (code) => process.exit(code),
    stop,
  });
  await new Promise<never>(() => {});
}
