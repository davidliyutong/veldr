import { distributions } from './distributions.ts';
import { checkModule } from './plugin-build.ts';
import { builtins } from '#hosts/common/builtins.ts';
// `serve`: the headless backend hub on the command line. By default it binds
// NO TCP port and serves no browser WebUI: it listens exclusively on
// `client.sock` (mode 0600 inside the Doc 40 runtime directory, Linux & macOS)
// for paired hublink clients (`<slug> dial` over SSH, local `pair`/`devices`
// socket-owner commands). An administrator's `remote.wss.listen` setting, or
// `--wss-listen`, adds the WSS direct endpoint (kernel/hublink/wss.ts) for
// paired devices on the network, the mobile PWA among them; it is never on by
// default. kernel/hublink/publisher.ts binds both, as for the desktop app's
// built-in hub.
//
// With --parent-stdio a launcher (e.g. end-to-end tests) owns it: the hub
// writes a JSON ready line with `{event:"ready", socket, hubId, pubkey}` (and
// `wss: {url, spkiPin}` with the WSS endpoint) on stdout after binding
// `client.sock` and stops when stdin closes. The desktop app's built-in hub
// runs via `<slug> desktop` (desktop.ts) instead.
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { env as brandEnv, HUB_BIN, NAME, SLUG, validInstance } from '#shared/lib/brand.ts';
import { stderrLogger, type Logger } from '#shared/lib/log.ts';
import { VERSION } from '#shared/proto/agentproto/index.ts';
import { parseDuration } from '#shared/lib/times.ts';
import { downloadURLRefusal } from '#shared/lib/urls.ts';
import { noAudit } from '#kernel/audit.ts';
import { catalogModules } from '#kernel/config/modules.ts';
import { settingFlags } from '#kernel/config/settings/index.ts';
import { Guard } from '#kernel/http/guard.ts';
import { cloudUrlRefusal, parseListenAddress } from '#kernel/hublink/listen.ts';
import { validTarget, MAX_TARGET_LEN } from '#kernel/machines/spec.ts';
import { controlDir as makeControlDir } from '#kernel/machines/transport/controldir.ts';
import { hubSSHFor } from '#kernel/machines/transport/hubssh.ts';
import { composeHub } from '#hosts/common/compose.ts';
import { openPayloads } from './payloads.ts';
import { dirsFor } from '#shared/host/hostdirs.ts';
import { installCarried } from '#machine/exefile.ts';
import { auditFile } from './audit-file.ts';
import { oneShotHost } from './ai-subscriptions.ts';
import { bunPty } from './pty.ts';

/** The flags of serve besides the settings' (settingFlags). */
export const OPTIONS = {
  'parent-stdio': { type: 'boolean', default: false },
  'audit-log': { type: 'string', default: '' },
  instance: { type: 'string', default: '' },
  'node-instance': { type: 'string' },
  'code-server-idle': { type: 'string', default: '20m' },
  'agent-dir': { type: 'string', default: '' },
  'ext-dir': { type: 'string', default: '' },
  machine: { type: 'string', multiple: true, default: [] as string[] },
  ssh: { type: 'string', multiple: true, default: [] as string[] },
  'code-server-version': { type: 'string' },
  'code-server-url': { type: 'string' },
  'extension-url': { type: 'string' },
  'seed-dir': { type: 'string', multiple: true, default: [] as string[] },
  offline: { type: 'boolean', default: false },
  'npm-registry': { type: 'string', default: '' },
} as const;

/** The flags naming where the hub and the machines download from: the
 * machines get these URLs on their command lines, which every local user
 * there can read, so they hold no credentials (shared/lib/urls.ts). */
const URL_FLAGS = ['npm-registry', 'code-server-url'] as const;

/** Why the download URLs of flags f are refused, "" when they are not: each
 * http or https with a host, without user information, query or fragment.
 * A mirror that needs credentials is served through a --seed-dir. */
export function urlFlagsRefusal(f: Partial<Record<(typeof URL_FLAGS)[number], unknown>>): string {
  for (const name of URL_FLAGS) {
    const v = f[name];
    if (v === undefined || v === '') continue;
    const why = typeof v === 'string' ? downloadURLRefusal(v) : 'no value';
    if (why)
      return `--${name}: ${why}; it must be an http or https URL without user information, query or fragment (put what a mirror that needs credentials serves into a --seed-dir instead)`;
  }
  return '';
}

/** Why the WSS endpoint's flags (the remote.wss.* settings' flags) are
 * refused, "" when they are not: an address to listen on (`host:port`, the
 * host written out; empty: off), and a certificate with its key or neither
 * (the hub's self-signed one). */
export function wssFlagsRefusal(f: { 'wss-listen'?: unknown; 'wss-cert'?: unknown; 'wss-key'?: unknown }): string {
  const listen = typeof f['wss-listen'] === 'string' ? f['wss-listen'] : '';
  const cert = typeof f['wss-cert'] === 'string' ? f['wss-cert'] : '';
  const key = typeof f['wss-key'] === 'string' ? f['wss-key'] : '';
  if (listen) {
    try {
      parseListenAddress(listen);
    } catch (e) {
      return `--wss-listen ${JSON.stringify(listen)}: ${(e as Error).message}`;
    }
  }
  if (!cert !== !key) return '--wss-cert and --wss-key go together';
  return '';
}

/** Why the Cloud URL flag (`--cloud-url` / `${ENV_PREFIX}CLOUD_URL`) is refused,
 * "" when valid or empty. Never echoes the URL in case it contains credentials. */
export function cloudFlagsRefusal(f: { 'cloud-url'?: unknown }): string {
  const raw = typeof f['cloud-url'] === 'string' ? f['cloud-url'] : '';
  if (!raw) return '';
  const why = cloudUrlRefusal(raw);
  return why ? `--cloud-url: ${why}` : '';
}

/** The certificate flags' files, made absolute (the settings take absolute paths). */
const PATH_FLAGS = ['wss-cert', 'wss-key'] as const;

function fatal(logger: Logger, msg: string): never {
  logger(msg);
  process.exit(1);
}

export async function serve(
  argv: string[],
  catalog: () => readonly import('#kernel/plugins/catalog.ts').CatalogEntry[] = builtins,
): Promise<void> {
  const logger = stderrLogger(`${HUB_BIN}: `);
  // The settings' flags depend on the features, which depend on the
  // instance: a first pass reads the command line's own flags, the second
  // checks every flag, the settings' too.
  const { values: f } = parseArgs({ args: argv, options: OPTIONS, strict: false, allowPositionals: true }) as unknown as {
    values: ReturnType<typeof parseArgs<{ options: typeof OPTIONS }>>['values'];
  };

  // A launcher that is gone makes writes fail instead of killing us.
  if (f['parent-stdio']) process.on('SIGPIPE', () => {});
  const instance = f.instance;
  if (!validInstance(instance)) fatal(logger, '--instance must be lowercase letters, digits and dashes');
  const nodeInstance = f['node-instance'] ?? instance;
  if (!validInstance(nodeInstance)) fatal(logger, '--node-instance must be lowercase letters, digits and dashes');
  const badURL = urlFlagsRefusal(f);
  if (badURL) fatal(logger, badURL);
  for (const t of f.ssh)
    if (!validTarget(t))
      fatal(
        logger,
        `--ssh ${JSON.stringify(t)}: a target is [user@]host, an ssh:// URL or a ~/.ssh/config alias of at most ${MAX_TARGET_LEN} bytes, not starting with -, without whitespace, control characters or any of ! " $ & ' ( ) * ; < > ? \\ \` { | }`,
      );

  const controlDir = process.platform === 'win32' ? '' : makeControlDir(instance);
  const hubSSH = hubSSHFor(nodeInstance, controlDir, logger);
  const payloads = await openPayloads({ agentDir: f['agent-dir'], extDir: f['ext-dir'], offline: f.offline, logger });
  let codeServerIdle: number;
  try {
    codeServerIdle = parseDuration(f['code-server-idle']);
  } catch (e) {
    fatal(logger, `--code-server-idle: ${(e as Error).message}`);
  }
  const features = catalog();
  const inputs = {
    verifyKey: '',
    pty: bunPty,
    seedDirs: f['seed-dir'],
    npmRegistry: f['npm-registry'],
    codeServer: {
      version: f['code-server-version'],
      tarballURL: f['code-server-url'],
      extensionURL: f['extension-url'],
      idle: codeServerIdle,
    },
    oneShot: oneShotHost({ nodeInstance, logger, seedDirs: f['seed-dir'], offline: payloads.offline, registry: f['npm-registry'] }),
  };

  const flagDefs = settingFlags(catalogModules(features));
  let flags: Record<string, string | boolean | undefined>;
  try {
    flags = parseArgs({
      args: argv,
      options: { ...OPTIONS, ...Object.fromEntries(flagDefs.map((d) => [d.name, { type: 'string' as const }])) },
      strict: true,
      allowPositionals: false,
    }).values as unknown as Record<string, string | boolean | undefined>;
  } catch (e) {
    fatal(logger, (e as Error).message);
  }
  const badWss = wssFlagsRefusal(flags);
  if (badWss) fatal(logger, badWss);
  const settingValues: Record<string, string> = Object.fromEntries(
    flagDefs.flatMap((d) => {
      const v = flags[d.name];
      if (typeof v !== 'string') return [];
      return [[d.name, v && (PATH_FLAGS as readonly string[]).includes(d.name) ? resolve(v) : v]];
    }),
  );
  if (flags['cloud-url'] === undefined) {
    const envCloudUrl = process.env[brandEnv('CLOUD_URL')]?.trim();
    if (envCloudUrl) settingValues['cloud-url'] = envCloudUrl;
  }
  const badCloud = cloudFlagsRefusal(settingValues);
  if (badCloud) fatal(logger, badCloud);

  const audit = f['audit-log'] ? await auditFile(f['audit-log'], logger) : undefined;
  // The helpers this executable carries, put beside the hub's state (its
  // host's directory): the hub's side of the QUIC transport and the Cloud's
  // WebRTC connections. <ENV_PREFIX>QUIC_BIN and RTC_BIN name others.
  const hostDir = dirsFor(nodeInstance).host;
  const [quicBin, rtcBin] = await Promise.all(
    (['quic', 'rtc'] as const).map(
      async (helper) =>
        process.env[brandEnv(helper === 'quic' ? 'QUIC_BIN' : 'RTC_BIN')]?.trim() || (await carriedHelper(helper, hostDir, logger)),
    ),
  );
  const guard = new Guard({ logger });
  const { hub, specs, identity, hublink, publisher, run } = composeHub({
    checkModule,
    distributions,
    nodeInstance,
    catalog: features,
    inputs,
    flags: settingValues,
    payloads,
    controlDir,
    hubSSH,
    localMachineOnly: false,
    ssh: f.ssh,
    only: f.machine,
    guard,
    audit: audit?.audit ?? noAudit,
    publish: { headless: true, strictFlags: true },
    ...(rtcBin ? { rtcBin } : {}),
    ...(quicBin ? { quicBin } : {}),
    logger,
  });

  const stop = new AbortController();
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => stop.abort());
  if (f['parent-stdio']) {
    // The pipe belongs to the launcher: its end, also a crash, stops us.
    process.stdin
      .on('end', () => stop.abort())
      .on('close', () => stop.abort())
      .resume();
  }

  // Bind client.sock (and the WSS endpoint, when published) before
  // connecting to machines: a failed launch must not start agents. No TCP
  // listener is bound by default.
  try {
    await publisher.start();
  } catch (e) {
    fatal(logger, (e as Error).message);
  }
  const clientSock = hublink.socketPath ?? '';
  const wss = publisher.endpoint();

  const running = run(stop.signal);
  await hub.ready;
  logger(`${NAME} ${VERSION} listening on ${clientSock || 'no local socket'} (${specs.length} machines)`);
  if (f['parent-stdio']) {
    process.stdout.write(
      JSON.stringify({
        event: 'ready',
        socket: clientSock,
        hubId: identity.hubId,
        pubkey: identity.publicKeyHex,
        ...(wss ? { wss: { url: wss.url, spkiPin: wss.spkiPin } } : {}),
      }) + '\n',
    );
  }

  await new Promise<void>((r) => (stop.signal.aborted ? r() : stop.signal.addEventListener('abort', () => r(), { once: true })));
  await running;
  await audit?.close();
  process.exit(0);
}

/** A helper this executable carries, installed at <hostDir>/<slug>-<helper>-hub
 * (a name of the hub's own: the node's <slug>-quic may be another build's)
 * and checked by its SHA-256; undefined in a build without one, such as a run
 * from the sources, which uses dist/native. */
async function carriedHelper(helper: 'quic' | 'rtc', hostDir: string, logger: Logger): Promise<string | undefined> {
  try {
    return (await installCarried(`${helper}.gz`, resolve(hostDir, `${SLUG}-${helper}-hub`))) ?? undefined;
  } catch (e) {
    logger(`${helper}: ${(e as Error).message}`);
    return undefined;
  }
}
