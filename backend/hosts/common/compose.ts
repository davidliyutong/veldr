// What both hosts compose (Node's APIs only): the hub's features, its
// settings and keybindings, the machines file and the machines this run
// connects, and the host's own routes. The command line (hosts/bun) adds
// its flags and listens; the desktop app's utility process
// (hosts/electron) serves its windows over MessagePorts.
import { hostname } from 'node:os';
import { basename, dirname } from 'node:path';
import { NAME, SLUG } from '#shared/lib/brand.ts';
import type { Logger } from '#shared/lib/log.ts';
import { pruneStagedTemps } from '#shared/host/bundle.ts';
import { userHomeDir } from '#shared/host/hostdirs.ts';
import { ambiguousHostEntries } from '#shared/host/hostentry.ts';
import { VERSION } from '#shared/proto/agentproto/index.ts';
import { cleanHubName } from '#shared/proto/pairing/offer.ts';
import { defaultHubName, hubName as hubNameOf } from '#kernel/hublink/hubname.ts';
import { Access } from '#kernel/access/index.ts';
import { accessRoutes } from '#kernel/access/routes.ts';
import { DiagnosticHub, diagnosticRoutes } from '#kernel/diagnostics/index.ts';
import type { Audit } from '#kernel/audit.ts';
import {
  ephemeralHubIdentity,
  loadOrCreateHubIdentity,
  PairedDevices,
  type HubIdentity,
  type PresenceArbitrator,
} from '#kernel/devices/index.ts';
import { eventIdKeyOf, LAYOUT_DOCUMENT, type FetchLike } from '#shared/push/index.ts';
import { HubPushNotifier } from '#kernel/devices/push.ts';
import { AgentWatch } from '#kernel/devices/watch.ts';
import { deviceRoutes } from '#kernel/devices/routes.ts';
import { HublinkServer, HubPublisher, type HubCloudActions, type OfferEndpoints, type RemoteStatus } from '#kernel/hublink/index.ts';
import { remoteRoutes } from '#kernel/hublink/routes.ts';
import { hostFileEntry } from '#shared/store/host.ts';
import { hubDBBeside, hubDBName } from '#shared/store/hubdb.ts';
import { Keybindings } from '#kernel/config/keybindings/index.ts';
import { WebApps, webAppsRoutes } from '../../../plugins/browser/hub/webapps/index.ts';
import { hubWorker } from '#shared/lib/hub-worker.ts';
import { StateWorker } from '#shared/lib/state-worker.ts';
import type { maintenance } from './hub-state-worker.ts';
import { lockHub } from '#kernel/config/hublock.ts';
import { besideSettings, settingsPath } from '#kernel/config/paths.ts';
import { hubModules } from '#kernel/config/registry.ts';
import { settingsRoutes } from '#kernel/config/routes.ts';
import { Settings } from '#kernel/config/settings/index.ts';
import { routeMeta, type FeatureDef } from '#kernel/feature.ts';
import { createHub, type Hub } from '#kernel/hub.ts';
import type { Guard } from '#kernel/http/guard.ts';
import { uiRoutes } from '#kernel/ui/index.ts';
import { payloads as payloadsOf, type Payloads } from '#kernel/payloads.ts';
import type { SpawnPty } from '#kernel/pty.ts';
import { Machines } from '#kernel/machines/manager.ts';
import { Registry } from '#kernel/machines/registry.ts';
import { loadSpecs, validTarget, type Spec } from '#kernel/machines/spec.ts';
import { dialNode } from '#kernel/machines/transport/local.ts';
import { resolveHubQuicBinary, resolveQuicHost, tryUpgradeToQuic } from '#kernel/machines/transport/quic.ts';
import { dialWithLogin } from '#kernel/machines/transport/askpass.ts';
import { DownloadFailures, dialSSH, type Installs } from '#kernel/machines/transport/ssh.ts';
import { requireSSH, type HubSSH } from '#kernel/machines/transport/hubssh.ts';
import { DOWNLOAD, TRANSPORT } from '../../../plugins/machines/hub/settings.ts';
import { machinesFeature } from '../../../plugins/machines/hub/index.ts';
import { terminalsFeature, type TerminalsFeature } from '../../../plugins/terminals/hub/index.ts';
import { guiFeature } from '../../../plugins/gui/hub/index.ts';
import { pricingFeature } from '../../../plugins/pricing/hub/index.ts';
import { builtins } from './builtins.ts';
import { gitFeature } from '../../../plugins/git/hub/index.ts';
import { usageFeature } from '../../../plugins/usage/hub/index.ts';
import { vaultFeature } from '../../../plugins/vault/hub/index.ts';
import { filesFeature } from '../../../plugins/files/hub/index.ts';
import { fileTransfersFeature } from '../../../plugins/transfers/hub/index.ts';
import { chatFeature, type ChatFeature } from '../../../plugins/chat/hub/index.ts';
import { aiFeature, type AiOptions } from '../../../plugins/ai/hub/index.ts';
import { AI_PURPOSES } from '../../../plugins/ai/shared/settings.ts';
import { CHAT_PURPOSES } from '../../../plugins/chat/hub/settings.ts';
import { depsFeature } from '../../../plugins/deps/hub/index.ts';
import { providersFeature } from '../../../plugins/providers/hub/index.ts';
import { codestopFeature } from '../../../plugins/codestop/hub/index.ts';
import { vscodeFeature } from '../../../plugins/vscode/hub/index.ts';
import { collabFeature } from '../../../plugins/collab/hub/index.ts';
import type { DesktopControlChannel } from '#hosts/desktop/control.ts';
import { buildCollabChatBridge, buildCollabDesktopBrowserBridge, buildCollabTerminalBridge } from './collab-bridge.ts';

/** What the features take from the host. */
export interface FeatureInputs {
  payloads: Payloads;
  /** The directory of ssh's control sockets; empty on Windows. */
  controlDir: string;
  /** The hub's own ssh configuration and known hosts (hubssh.ts). */
  hubSSH?: HubSSH;
  /** The desktop app's key for its proofs; empty on the command line. */
  verifyKey: string;
  /** A terminal on the hub's host, for an interactive ssh login. */
  pty?: SpawnPty;
  codeServer: Omit<NonNullable<Parameters<typeof vscodeFeature>[0]>, 'bridgeVSIX' | 'offline'>;
  /** Where machines get Anthropic's Agent SDK for Claude Code's chats:
   * the operator's directories (--seed-dir, as code-server's) and the
   * npm registry (--npm-registry). */
  chatSdk?: { seedDirs?: readonly string[]; registry?: string };
  /** Host capabilities for the Hub AI Assistant (subscriptions, local runtime). */
  ai?: Omit<AiOptions, 'offline' | 'pricing'>;
  /** Desktop control channel (local stdio or remote hublink) for P8/P9 browser bridges. */
  desktopControl?: DesktopControlChannel;
}

/** The hub's features, as both hosts run them (also what
 * scripts/reference.ts lists the routes of and scripts/registry.ts the
 * settings of), in the order the UIs list their switches and settings
 * (kernel/config/registry.ts hubModules). */
export function hubFeatures(o: FeatureInputs): FeatureDef[] {
  const { payloads } = o;
  // Variable vault provides workspace-linked presets for new terminals and chats.
  const vault = vaultFeature({ verifyKey: o.verifyKey });
  // Program windows give new terminals their display and follow the
  // terminal cores; they type into the terminals' shells.
  const gui = guiFeature({ encoder: (os, arch, libc) => payloads.encoder(os, arch, libc), shells: (m) => terminals.shells(m) });
  const terminals = terminalsFeature({
    embeddedHC: (os, arch) => payloads.embeddedHC(os, arch),
    paneEnv: gui.paneEnv,
    workspaceEnv: (m, ws) => vault.workspaceEnv(m.id, ws, 'terminal'),
    onReady: gui.terminalReady,
  });
  // Every way to reach a model, and what each feature uses (first: the
  // features that serve or use its entries set up after it).
  const providers = providersFeature({ purposes: [...CHAT_PURPOSES, ...AI_PURPOSES] });
  // Managed external dependency channels, manual pin overrides & doctor.
  const { offline } = payloads;
  const deps = depsFeature({
    offline,
    npmRegistry: o.chatSdk?.registry,
    registry: providers.registry,
  });
  const pricing = pricingFeature({ offline });
  let collab!: ReturnType<typeof collabFeature>;
  const chat = chatFeature({
    sdk: { ...o.chatSdk, offline },
    deps,
    registry: providers.registry,
    workspaceEnv: (m, ws) => vault.workspaceEnv(m, ws, 'chat'),
    managedConfig: (m, ws) => collab.managedConfigState(m, ws),
    collabChats: {
      enabled: (m, ws) => collab.chatCollaborates(m, ws),
      started: (c, made) => collab.registerChat(c, made),
      deleted: (m, id) => collab.endChat(m, id),
      checkSupersede: (c, m, id) => collab.checkSupersedeChat(c, m, id),
      supersede: (m, ws, fromId, toChat) => collab.supersedeChat(m, ws, fromId, toChat),
      supersededBy: (m, id) => collab.chatSupersededBy(m, id),
      workspaceOf: (m, id) => collab.chatWorkspace(m, id),
    },
  });
  const desktopBrowser = buildCollabDesktopBrowserBridge(o.desktopControl);
  collab = collabFeature({
    terminals: () => buildCollabTerminalBridge(terminals),
    chats: () => buildCollabChatBridge(chat),
    browser: desktopBrowser,
    browserCdp: desktopBrowser,
    desktopControl: (ch, owner) => desktopBrowser.adoptChannel(ch, owner),
  });
  const git = gitFeature();
  const vscode = vscodeFeature({
    ...o.codeServer,
    offline,
    deps,
    bridgeVSIX: () => payloads.bridgeVSIX(),
  });
  const mutations = { onMutate: (m: string, paths: readonly string[]) => git.notifyFilesMutated(m, paths) };
  return builtins(
    {
      providers,
      deps,
      pricing,
      machines: machinesFeature({
        home: () => userHomeDir(),
        controlDir: o.controlDir,
        hubSSH: o.hubSSH,
        pty: o.pty,
        secrets: () => vault.ssh(),
      }),
      terminals,
      gui,
      vscode,
      codestop: codestopFeature(vscode.stop),
      transfers: fileTransfersFeature(mutations),
      files: filesFeature(mutations),
      git,
      usage: usageFeature({ offline, pricing }),
      vault,
      chat,
      ai: aiFeature({
        ...o.ai,
        offline,
        pricing,
        registry: providers.registry,
        deps,
      }),
      collab,
    },
    { offline },
  );
}

/** The features with placeholder inputs (no payloads, machines or
 * launcher): what they define, their settings, switches and routes, for
 * what describes the hub without running it (scripts/registry.ts,
 * scripts/reference.ts, the registry's tests). */
export function describedFeatures(): FeatureDef[] {
  return hubFeatures({
    payloads: payloadsOf({ files: { get: async () => null } }),
    controlDir: '/nonexistent',
    verifyKey: '',
    codeServer: { seedDirs: [], idle: 0 },
  });
}

/** The routes of the host beside the features': settings, keybindings,
 * web apps, the configuration. Returns what stops the push
 * subscriptions. */
export function hostRoutes(
  hub: Hub,
  o: {
    settings: Settings;
    keybindings: Keybindings;
    webApps?: WebApps;
    identity?: HubIdentity;
    sshLogin: boolean;
    /** The hub's remote publishing (kernel/hublink/publisher.ts): its status
     * (/api/remote), Cloud actions and where pairing offers say it is reached. */
    remote?: { status(): RemoteStatus; offerEndpoints(): OfferEndpoints; cloud?: HubCloudActions };
    /** The ids of the paired devices with an open hublink session. */
    online?: () => readonly string[];
    access: Access;
    /** The hub's name, which its pairing offers carry and /api/backend/config
     * tells its devices (default: kernel/hublink/hubname.ts with no
     * setting, the computer's name). */
    hubName?: () => string;
    /** Override for ambiguous hub DB entries (tests). */
    ambiguousDbs?: () => Array<{ chosen: string; others: string[] }>;
  },
): () => void {
  const { access } = o;
  const identity = o.identity ?? ephemeralHubIdentity();
  const hubName = () => (o.hubName ? cleanHubName(o.hubName()) : hubNameOf('')) ?? null;
  const stopSettings = settingsRoutes(hub.http, { settings: o.settings, pages: hub.pages });
  const stopWebApps = webAppsRoutes(hub.http, {
    webApps: o.webApps ?? new WebApps(''),
    pages: hub.pages,
    uiPages: hub.uiPages,
  });
  const stopUi = uiRoutes(hub.http, {
    settings: o.settings,
    keybindings: o.keybindings,
    version: VERSION,
    uiPages: hub.uiPages,
    legacyPages: hub.pages,
  });
  const stopAccess = accessRoutes(hub.http, {
    access,
    pages: hub.pages,
    identity,
    ...(o.remote ? { offerEndpoints: () => o.remote!.offerEndpoints() } : {}),
    hubName: () => hubName() ?? '',
  });
  deviceRoutes(hub.http, {
    identity,
    access,
    ...(o.online ? { online: o.online } : {}),
  });
  diagnosticRoutes(hub.http, {
    diagnostics: hub.diagnostics,
    machines: hub.machines,
  });
  remoteRoutes(hub.http, o.remote ? { status: () => o.remote!.status(), cloud: o.remote.cloud } : {});
  const ambiguousHubDbs = (): Array<{ chosen: string; others: string[] }> => {
    if (o.ambiguousDbs) return o.ambiguousDbs();
    const dir = o.settings.path ? dirname(o.settings.path) : '';
    const stem = o.settings.path ? hubDBName(o.settings.path, 'settings').replace(/\.db$/, '-') : 'hub-';
    return ambiguousHostEntries()
      .filter((e) => {
        const name = basename(e.path);
        if (!name.startsWith(stem) || !name.endsWith('.db')) return false;
        return !dir || dirname(e.path) === dir;
      })
      .map((e) => ({ chosen: basename(e.path), others: e.others.map((other) => basename(other)) }));
  };
  const configMeta = routeMeta({ owner: 'backend', operation: 'hub' });
  hub.http.app.get('/api/backend/config', configMeta, (c) => {
    const ambiguousDbs = ambiguousHubDbs();
    return c.json({
      version: VERSION,
      hub_name: hubName(),
      client: c.var.client,
      ssh_login: o.sshLogin,
      device_class: c.var.deviceClass,
      user: c.var.who.user ?? null,
      ...(ambiguousDbs.length > 0 ? { ambiguous_dbs: ambiguousDbs } : {}),
    });
  });
  // Combined legacy config kept for all-in-one callers; UI-side info lives at GET /api/ui/config.
  hub.http.app.get('/api/config', configMeta, (c) =>
    c.json({
      name: NAME,
      slug: SLUG,
      version: VERSION,
      ssh_login: o.sshLogin,
      client: c.var.client,
      device_class: c.var.deviceClass,
      user: c.var.who.user ?? null,
    }),
  );
  return () => {
    stopAccess();
    stopSettings();
    stopWebApps();
    stopUi();
  };
}

// Observe agents on enabled machines when a device is online or needs notifications.
export function phoneNotifications(o: {
  hubId: string;
  hubName: () => string;
  access: Access;
  relay: () => { readonly url: string; readonly token: string } | null;
  /** The paired devices with an open hublink session that shows the app. */
  inUse: () => readonly string[];
  /** The paired devices with an open hublink session. */
  online?: () => readonly string[];
  /** Tells of a device whose sessions, or whether they show the app, changed
   * (HublinkServer.onPresence): what a phone in use is not told is held for
   * it until it is not. */
  onPresence?: (fn: (deviceId: string) => void) => () => void;
  /** Shared presence arbitrator coordinating desktop activity suppression and
   * mobile foreground holding. */
  presence?: PresenceArbitrator;
  machines: Machines;
  /** The chat feature, whose chat states name the chats' notifications and tell when one is seen. */
  chat?: Pick<ChatFeature, 'onStates'>;
  /** The terminals feature, whose terminal cores keep the machines' layouts:
   * only sessions in their unmuted panes are told of; and which observes
   * the machines' terminal agents for the phones (observe). */
  terminals?: Pick<TerminalsFeature, 'readDoc' | 'onDocChange'> & Partial<Pick<TerminalsFeature, 'observe'>>;
  logger: Logger;
  fetchImpl?: FetchLike;
  now?: () => number;
  /** The hub's key of the notifications' event ids (eventIdKeyOf of its identity). */
  eventIdKey?: Uint8Array;
  /** Offline mode (--offline): suppresses outbound Cloud push relay requests. */
  offline?: boolean;
}): () => void {
  const terms = o.terminals;
  if (o.presence) {
    for (const id of o.inUse()) o.presence.reportMobileForeground(id, true);
  }
  const stopHublinkPresence =
    o.presence && o.onPresence
      ? o.onPresence((id) => {
          o.presence!.reportMobileForeground(id, o.inUse().includes(id));
        })
      : () => {};
  const notifier = new HubPushNotifier({
    hubId: o.hubId,
    ...(o.eventIdKey ? { eventIdKey: o.eventIdKey } : {}),
    hubName: o.hubName,
    devices: o.access.devices,
    relay: o.relay,
    inUse: o.inUse,
    ...(o.presence ? { presence: o.presence } : {}),
    ...(!o.presence && o.onPresence ? { onPresence: o.onPresence } : {}),
    machineLabel: (id) => o.machines.get(id)?.label,
    ...(terms
      ? {
          layouts: {
            read: (m, signal) => terms.readDoc(m, LAYOUT_DOCUMENT, signal),
            onChange: (fn) =>
              terms.onDocChange((m, name) => {
                if (name === undefined || name === LAYOUT_DOCUMENT) fn(m);
              }),
          },
        }
      : {}),
    logger: o.logger,
    ...(o.fetchImpl ? { fetchImpl: o.fetchImpl } : {}),
    ...(o.now ? { now: o.now } : {}),
    ...(o.offline ? { offline: o.offline } : {}),
  });
  // The chat feature tells a chat's state before its notification.
  const stopChats = o.chat?.onStates((m, states) => notifier.chatStates(m, states)) ?? (() => {});
  const stopAgents = o.machines.subscribe({ agent: (ev) => notifier.agent(ev) });
  // The terminal agents are detected while the phones need them, whether a
  // client follows their machines or not.
  const observe = terms?.observe;
  const watch = observe
    ? new AgentWatch({
        access: o.access,
        machines: o.machines,
        online: o.online ?? (() => []),
        ...(o.onPresence ? { onSessions: (fn: () => void) => o.onPresence!(() => fn()) } : {}),
        canNotify: () => o.relay() !== null,
        observe: (m) => observe(m),
        logger: o.logger,
      })
    : null;
  return () => {
    stopHublinkPresence();
    watch?.close();
    stopAgents();
    stopChats();
    notifier.close();
  };
}

/** Tells when this machine has several hub databases beside the settings
 * file, which releases that named them after the host's name left when
 * the name changed: the hub opens the one written last and leaves the
 * others as they are (#shared/host/hostentry.ts). */
function reportAdoption(settingsFile: string, logger: Logger): void {
  try {
    const e = hostFileEntry(dirname(settingsFile), hubDBName(settingsFile, 'settings'));
    if (e.others.length === 0) return;
    logger(
      `hub database: this machine has ${e.others.length + 1} in ${dirname(settingsFile)}, made under different host names; using ${basename(e.path)}, the one written last, and leaving ${e.others.join(', ')} untouched (docs/deployment.md#files)`,
    );
  } catch (e) {
    logger(`hub database: ${(e as Error).message}`);
  }
}

function accessOf(settingsFile: string, logger: Logger, audit: Audit): Access {
  const db = hubDBBeside(settingsFile, 'settings');
  if (!db) return new Access({ audit });
  try {
    return Access.open(db, { audit });
  } catch (e) {
    logger(`pairing: ${(e as Error).message}; pending requests will stay in memory`);
    // A bad pending-request schema should not invalidate existing device keys.
    try {
      return new Access({ devices: PairedDevices.open(db), audit });
    } catch (err) {
      logger(`paired devices: ${(err as Error).message}; remote devices cannot authenticate until readable`);
      return new Access({ audit });
    }
  }
}

/** Which machines this run connects: the local machine and this run's ssh
 * targets only (localMachineOnly, the desktop app's development instances),
 * and only those --machine names. */
export function selectSpecs(specs: Spec[], localMachineOnly: boolean, extraSSH: readonly string[], only: readonly string[]): Spec[] {
  return specs.filter((s, i) => {
    const named = (list: readonly string[]) => list.some((v) => v === s.id || v === s.label || v === s.target);
    if (localMachineOnly && i !== 0 && !named(extraSSH)) return false;
    return only.length === 0 || named(only);
  });
}

export interface ComposeOptions {
  /** The namespace of the machines' nodes, whose data directory on the
   * hub host holds the hub's files (settingsPath), shared with every hub
   * of the namespace. */
  nodeInstance: string;
  features: FeatureDef[];
  /** The settings given on the command line (settingFlags). */
  flags?: Record<string, string>;
  payloads: Payloads;
  controlDir: string;
  /** The hub's own ssh configuration and known hosts (hubssh.ts); without
   * it ssh reads the user's. */
  hubSSH?: HubSSH;
  /** Connects the local machine only, and the ssh targets of ssh. */
  localMachineOnly: boolean;
  /** ssh targets connected besides the stored machines (--ssh). */
  ssh?: readonly string[];
  /** Connects only the machines named (--machine). */
  only?: readonly string[];
  guard: Guard;
  audit: Audit;
  /** Delay before running one-off old-database maintenance in a worker thread
   * so it does not compete with startup I/O and CPU (default 5000 ms). */
  maintenanceDelayMs?: number;
  /** How the hub is published (kernel/hublink/publisher.ts): headless
   * (serve) or the desktop app's built-in hub, and whether a failure of
   * what a flag asks for stops it (serve). Default: built-in, not strict. */
  publish?: { headless: boolean; strictFlags: boolean };
  /** Optional path to the Go/Pion WebRTC L0 transport helper binary (`<slug>-rtc`). */
  rtcBin?: string;
  /** Optional path to the Go/quic-go Hub↔Node QUIC transport helper binary (`<slug>-quic`). */
  quicBin?: string;
  logger: Logger;
}

export interface Composed {
  readonly hub: Hub;
  readonly settings: Settings;
  readonly specs: readonly Spec[];
  readonly identity: HubIdentity;
  readonly devices: PairedDevices;
  readonly hublink: HublinkServer;
  /** Binds what the remote.* settings publish (client.sock, the WSS
   * endpoint) once its start() is called, before run. */
  readonly publisher: HubPublisher;
  /** Connects the machines and runs the features' services until signal
   * ends, then waits for the machines' sessions to end (so that the local
   * agent stops what it started) for at most 15 s. */
  run(signal: AbortSignal): Promise<void>;
}

/** The hub with its settings, keybindings and machines, not running yet:
 * a host binds what it serves on first, so that a failed launch starts no
 * agent. Throws HubLocked (kernel/config/hublock.ts) when another hub of
 * the namespace runs on this host: its files are that hub's. */
export function composeHub(o: ComposeOptions): Composed {
  const { nodeInstance, payloads, controlDir } = o;
  const diagnostics = new DiagnosticHub();
  const logger = diagnostics.asLogger('hub', { source: 'hub' }, o.logger);
  const modules = hubModules(o.features);
  let settingsFile = '';
  try {
    settingsFile = settingsPath(userHomeDir(), nodeInstance);
  } catch (e) {
    logger(`settings are not saved: ${(e as Error).message}`);
  }
  const lock = settingsFile ? lockHub(settingsFile) : undefined;
  let stopSettingsPush: (() => void) | undefined;
  let stopNotifications: (() => void) | undefined;
  try {
    if (settingsFile) {
      reportAdoption(settingsFile, logger);
      try {
        const pruned = pruneStagedTemps(dirname(settingsFile));
        if (pruned.length) logger(`removed stale staged temp files: ${pruned.join(', ')}`);
      } catch (e) {
        logger(`staged temp cleanup: ${(e as Error).message}`);
      }
    }
    const settings = new Settings(settingsFile, { modules, flags: o.flags ?? {}, logger });
    const keybindings = new Keybindings(settingsFile && besideSettings(settingsFile, 'keybindings'));
    const webApps = new WebApps(settingsFile && besideSettings(settingsFile, 'web-apps'));
    try {
      keybindings.load();
    } catch (e) {
      logger(`ignoring keybindings: ${(e as Error).message}`);
    }
    try {
      webApps.load();
    } catch (e) {
      logger(`ignoring web-apps: ${(e as Error).message}`);
    }
    try {
      settings.load();
    } catch (e) {
      logger(`ignoring settings: ${(e as Error).message}`);
    }
    const machinesFile = settingsFile && besideSettings(settingsFile, 'machines');

    let registry: Registry;
    try {
      registry = machinesFile ? Registry.open(machinesFile) : Registry.memory();
    } catch (e) {
      logger(`machines are not stored: ${(e as Error).message}`);
      registry = Registry.memory();
    }
    if (registry.kept() > 0)
      logger(`${machinesFile}: ${registry.kept()} entries are not machines this version can use; they are kept in the file as they are`);
    for (const s of registry.specs())
      if (s.kind === 'ssh' && !validTarget(s.target ?? ''))
        logger(`machine ${s.id}: its ssh target is refused (invalid_target); it is shown in error and never connected`);
    const ssh = o.ssh ?? [];
    const extra = ssh.map((t) => ({ id: t, label: t, target: t, enabled: true }));
    const specs = selectSpecs(loadSpecs(registry.specs(), extra, defaultHubName() || hostname()), o.localMachineOnly, ssh, o.only ?? []);

    // The known hosts of the machines there are now come from the user's
    // files once; ssh reads the hub's own from then on.
    o.hubSSH?.start(() => specs.flatMap((s) => (s.kind === 'ssh' && s.target ? [s.target] : [])));

    const builds = payloads.machine.bind(payloads);
    const downloadFailures = new DownloadFailures();
    const installs: Installs = new Map();
    const machines: Machines = new Machines({
      specs,
      registry,
      logger,
      diagnostics,
      dial: async (spec, signal, progress) => {
        if (spec.kind === 'local') {
          const session = await dialNode({ instance: nodeInstance, builds, sshConnection: process.env.SSH_CONNECTION, logger, signal });
          return { session, platform: `${process.platform}/${process.arch === 'x64' ? 'amd64' : process.arch}` };
        }
        // No ssh on the hub's host: said by its code, which the UI explains.
        requireSSH();
        await o.hubSSH?.ready();
        const ssh = () => {
          const cfg = o.hubSSH?.spawnConfig();
          return dialSSH(
            {
              target: spec.target ?? '',
              controlDir,
              config: cfg?.args,
              configCwd: cfg?.cwd,
              builds,
              logger,
              instance: nodeInstance,
              machineDownload: settings.bool(DOWNLOAD, spec.id),
              downloadFailures,
              installs,
              progress,
            },
            signal,
          );
        };
        // When ssh could not authenticate without the user: one attempt with
        // the secret they saved for the machine, if any (the machines feature's
        // storedLogin), then the dial again; else the machine asks as before.
        const login = machines.storedLogin;
        const { session, platform, upgraded } = await dialWithLogin(ssh, login && (() => login(spec, signal)), signal);
        return { session, platform: `${platform.os}/${platform.arch}`, ...(upgraded ? { upgraded } : {}) };
      },
      upgradeTransport: async (spec, session, sshConn, signal) => {
        const mode = settings.string(TRANSPORT, spec.id);
        if (mode === 'yamux') return null;
        const quicBin = resolveHubQuicBinary({ quicBin: o.quicBin });
        if (!quicBin) return null;
        const host = resolveQuicHost(spec, sshConn);
        if (!host) return null;
        return tryUpgradeToQuic(session, { host, quicBin, logger, signal });
      },
    });

    const identityFile = settingsFile && besideSettings(settingsFile, 'hub-identity');
    const identity = identityFile ? loadOrCreateHubIdentity(identityFile) : ephemeralHubIdentity();
    const access = accessOf(settingsFile, logger, o.audit);
    const { devices } = access;
    const hub = createHub({
      hubId: identity.hubId,
      guard: o.guard,
      audit: o.audit,
      logger: o.logger,
      diagnostics,
      machines,
      settings,
      features: o.features,
    });
    const hublink = new HublinkServer({ hub, identity, access, audit: o.audit, logger });
    const publisher = new HubPublisher({
      hublink,
      settings,
      access,
      audit: o.audit,
      logger,
      identity,
      host: {
        nodeInstance,
        // The self-signed certificate and Cloud credentials are the namespace's,
        // beside its identity; without a data directory, ephemeral in memory.
        selfSignedFile: settingsFile && besideSettings(settingsFile, 'hub-wss'),
        cloudFile: settingsFile && besideSettings(settingsFile, 'hub-cloud'),
        rtcBin: o.rtcBin,
        headless: o.publish?.headless ?? false,
        strictFlags: o.publish?.strictFlags ?? false,
        offline: payloads.offline,
      },
    });
    stopSettingsPush = hostRoutes(hub, {
      settings,
      keybindings,
      webApps,
      identity,
      remote: publisher,
      online: () => hublink.onlineDeviceIds(),
      sshLogin: controlDir !== '',
      access,
      hubName: () => publisher.hubName() ?? '',
    });
    stopNotifications = phoneNotifications({
      hubId: identity.hubId,
      eventIdKey: eventIdKeyOf(identity.staticKeyPair.privateKey),
      hubName: () => publisher.hubName() ?? '',
      access,
      relay: () => publisher.cloud.pushRelay(),
      inUse: () => hublink.foregroundDeviceIds(),
      online: () => hublink.onlineDeviceIds(),
      onPresence: (fn) => hublink.onPresence(fn),
      presence: hub.presence,
      machines,
      chat: o.features.find((f): f is ChatFeature => f.id === 'chat' && 'onStates' in f),
      terminals: o.features.find((f): f is TerminalsFeature => f.id === 'terminals' && 'readDoc' in f),
      logger,
      offline: payloads.offline,
    });

    return {
      hub,
      settings,
      specs,
      identity,
      devices,
      hublink,
      publisher,
      async run(signal) {
        try {
          // Defer one-off database maintenance so spawning a worker thread and
          // scanning SQLite files does not compete with initial UI hydration.
          const delayMs = o.maintenanceDelayMs ?? 5_000;
          const tidying = settingsFile
            ? (async () => {
                if (delayMs > 0) {
                  const aborted = await new Promise<boolean>((resolve) => {
                    if (signal.aborted) return resolve(true);
                    const onAbort = () => {
                      clearTimeout(t);
                      resolve(true);
                    };
                    const t = setTimeout(() => {
                      signal.removeEventListener('abort', onAbort);
                      resolve(false);
                    }, delayMs);
                    t.unref?.();
                    signal.addEventListener('abort', onAbort, { once: true });
                  });
                  if (aborted) return;
                }
                const cleanup = new StateWorker<typeof maintenance>(() => hubWorker({ kind: 'maintenance' }), logger);
                try {
                  await cleanup.request('tidy', signal, settingsFile);
                } catch (e) {
                  if (!signal.aborted) logger(`databases of earlier releases or other hosts: ${(e as Error).message}`);
                } finally {
                  await cleanup.close();
                }
              })()
            : undefined;
          // Hand edits of the settings, keybindings and web apps apply without a restart.
          const watching = Promise.all([settings.watch(signal), keybindings.watch(signal), webApps.watch(signal)]).catch(() => {});
          const running = hub.run(signal);
          await new Promise<void>((r) => (signal.aborted ? r() : signal.addEventListener('abort', () => r(), { once: true })));
          // Nothing new comes in while the machines disconnect.
          const unpublished = publisher.close();
          let timer: ReturnType<typeof setTimeout> | undefined;
          const late = await Promise.race([
            running.then(() => false),
            new Promise<boolean>((r) => {
              timer = setTimeout(() => r(true), 15_000);
            }),
          ]);
          clearTimeout(timer);
          if (late) logger('machines did not disconnect within 15s');
          await tidying;
          await watching;
          await unpublished;
          await hublink.close();
        } finally {
          try {
            stopNotifications?.();
          } finally {
            try {
              hub.presence.close();
            } finally {
              try {
                stopSettingsPush?.();
              } finally {
                lock?.release();
              }
            }
          }
        }
      },
    };
  } catch (e) {
    try {
      stopNotifications?.();
    } finally {
      try {
        stopSettingsPush?.();
      } finally {
        lock?.release();
      }
    }
    throw e;
  }
}
