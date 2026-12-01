// `serve`: the headless backend hub on the command line. By default it binds
// NO TCP port and serves no browser WebUI: it listens exclusively on
// `client.sock` (mode 0600 inside the Doc 40 runtime directory, Linux & macOS)
// for paired hublink clients (`<slug> dial` over SSH, local `pair`/`devices`
// socket-owner commands). `--wss-listen` adds the WSS direct endpoint
// (kernel/hublink/wss.ts) for paired devices on the network, the mobile PWA
// among them; it is never on by default.
//
// With --parent-stdio a launcher (e.g. end-to-end tests) owns it: the hub
// writes a JSON ready line with `{event:"ready", socket, hubId, pubkey}` (and
// `wss: {url, spkiPin}` with the WSS endpoint) on stdout after binding
// `client.sock` and stops when stdin closes. The desktop app's built-in hub
// runs via `<slug> desktop` (desktop.ts) instead.
import { parseArgs } from 'node:util';
import { userHomeDir } from '#shared/host/hostdirs.ts';
import { HUB_BIN, NAME, validInstance } from '#shared/lib/brand.ts';
import { stderrLogger, type Logger } from '#shared/lib/log.ts';
import { VERSION } from '#shared/proto/agentproto/index.ts';
import { parseDuration } from '#shared/lib/gotime.ts';
import { downloadURLRefusal } from '#shared/lib/urls.ts';
import { noAudit } from '#kernel/audit.ts';
import { besideSettings, settingsPath } from '#kernel/config/paths.ts';
import { hubModules } from '#kernel/config/registry.ts';
import { settingFlags } from '#kernel/config/settings/index.ts';
import { Guard } from '#kernel/http/guard.ts';
import { clientSocketPath } from '#kernel/hublink/socket-owner.ts';
import { parseListenAddress, startWssEndpoint, type WssEndpoint } from '#kernel/hublink/wss.ts';
import { validTarget, MAX_TARGET_LEN } from '#kernel/machines/spec.ts';
import { controlDir as makeControlDir } from '#kernel/machines/transport/controldir.ts';
import { composeHub, hubFeatures } from '#hosts/common/compose.ts';
import { openPayloads } from './payloads.ts';
import { auditFile } from './audit-file.ts';
import { createBunSubscriptionRunner } from './ai-subscriptions.ts';
import { bunPty } from './pty.ts';

/** The flags of serve besides the settings' (settingFlags). */
export const OPTIONS = {
  'parent-stdio': { type: 'boolean', default: false },
  'audit-log': { type: 'string', default: '' },
  'wss-listen': { type: 'string', default: '' },
  'wss-cert': { type: 'string', default: '' },
  'wss-key': { type: 'string', default: '' },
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

/** Why the WSS endpoint's flags are refused, "" when they are not: an
 * address to listen on (`host:port`, the host written out), and a
 * certificate with its key or neither (the hub's self-signed one). */
export function wssFlagsRefusal(f: { 'wss-listen'?: string; 'wss-cert'?: string; 'wss-key'?: string }): string {
  const listen = f['wss-listen'] ?? '';
  const cert = f['wss-cert'] ?? '';
  const key = f['wss-key'] ?? '';
  if (!listen) return cert || key ? '--wss-cert and --wss-key need --wss-listen' : '';
  try {
    parseListenAddress(listen);
  } catch (e) {
    return `--wss-listen ${JSON.stringify(listen)}: ${(e as Error).message}`;
  }
  if (!cert !== !key) return '--wss-cert and --wss-key go together';
  return '';
}

function fatal(logger: Logger, msg: string): never {
  logger(msg);
  process.exit(1);
}

export async function serve(argv: string[]): Promise<void> {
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
  const badWss = wssFlagsRefusal(f);
  if (badWss) fatal(logger, badWss);
  for (const t of f.ssh)
    if (!validTarget(t))
      fatal(
        logger,
        `--ssh ${JSON.stringify(t)}: a target is [user@]host, an ssh:// URL or a ~/.ssh/config alias of at most ${MAX_TARGET_LEN} bytes, not starting with -, without whitespace, control characters or any of ! " $ & ' ( ) * ; < > ? \\ \` { | }`,
      );

  const controlDir = process.platform === 'win32' ? '' : makeControlDir(instance);
  const payloads = await openPayloads({ agentDir: f['agent-dir'], extDir: f['ext-dir'], webDir: '', logger });
  let codeServerIdle: number;
  try {
    codeServerIdle = parseDuration(f['code-server-idle']);
  } catch (e) {
    fatal(logger, `--code-server-idle: ${(e as Error).message}`);
  }
  const features = hubFeatures({
    payloads,
    controlDir,
    // Paired remote sessions derive a per-session verify key from the Noise
    // handshake hash; desktop stdio proofs belong to `<slug> desktop`.
    verifyKey: '',
    pty: bunPty,
    codeServer: {
      version: f['code-server-version'],
      tarballURL: f['code-server-url'],
      extensionURL: f['extension-url'],
      seedDirs: f['seed-dir'],
      offline: f.offline,
      idle: codeServerIdle,
    },
    chatSdk: { seedDirs: f['seed-dir'], offline: f.offline, registry: f['npm-registry'] },
    ai: {
      subscriptions: createBunSubscriptionRunner({
        nodeInstance,
        logger,
        seedDirs: f['seed-dir'],
        offline: f.offline,
        registry: f['npm-registry'],
      }),
      seedDirs: f['seed-dir'],
      offline: f.offline,
    },
  });

  const flagDefs = settingFlags(hubModules(features));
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
  const settingValues = Object.fromEntries(
    flagDefs.flatMap((d) => (typeof flags[d.name] === 'string' ? [[d.name, flags[d.name] as string]] : [])),
  );

  const audit = f['audit-log'] ? await auditFile(f['audit-log'], logger) : undefined;
  const guard = new Guard({ logger });
  const { specs, identity, hublink, run } = composeHub({
    nodeInstance,
    features,
    flags: settingValues,
    payloads,
    controlDir,
    localOnly: false,
    ssh: f.ssh,
    only: f.machine,
    guard,
    audit: audit?.audit ?? noAudit,
    serveStaticUI: false,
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

  // Bind client.sock before connecting to machines: a failed launch must not
  // start agents. No TCP listener is bound by default; the WSS direct
  // endpoint only with --wss-listen.
  let clientSock = '';
  if (process.platform !== 'win32') {
    clientSock = clientSocketPath(nodeInstance);
    try {
      await hublink.listen(clientSock);
    } catch (e) {
      fatal(logger, `client.sock (${clientSock}): ${(e as Error).message}`);
    }
  }
  let wss: WssEndpoint | undefined;
  if (f['wss-listen']) {
    // The self-signed certificate is the namespace's, beside its identity;
    // without a data directory, a new one each start.
    let selfSignedFile = '';
    try {
      selfSignedFile = besideSettings(settingsPath(userHomeDir(), nodeInstance), 'hub-wss');
    } catch {
      selfSignedFile = '';
    }
    try {
      wss = await startWssEndpoint(hublink, {
        listen: f['wss-listen'],
        ...(f['wss-cert'] ? { certFile: f['wss-cert'], keyFile: f['wss-key'] } : {}),
        selfSignedFile,
        logger,
      });
    } catch (e) {
      fatal(logger, `--wss-listen ${f['wss-listen']}: ${(e as Error).message}`);
    }
    logger(`WSS endpoint ${wss.url} (${wss.selfSigned ? 'self-signed certificate' : `certificate ${f['wss-cert']}`}, pin ${wss.spkiPin})`);
  }

  const running = run(stop.signal);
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
  await wss?.close();
  await running;
  await audit?.close();
  process.exit(0);
}
