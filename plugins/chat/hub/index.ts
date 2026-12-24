// Chats (docs/features/37-agent-chats.md): conversations with coding agents
// that a machine's chat host runs headless (#shared/proto/chatproto),
// relayed to the pages over one WebSocket per page (wire.ts, page.ts) and
// through the machine side's open action (protocol.ts), which gives a
// stream to the host's socket and starts the host, a hidden terminal of
// the machine's terminal core, when asked to. Its settings are in the
// section "chat", per machine, and reach each machine's host (settings.ts);
// its switch is plugins.chat.enabled.
//
// The hub watches a machine's chat host while the machine is connected,
// the feature is on and the host is in use (watch.ts); the routes
// (routes.ts) and the pages (page.ts) reach the hosts through the switchboard
// (switchboard.ts).
import { declarations } from './declarations.ts';
import { join } from 'node:path';
import { DATA_DIR_NAME } from '../../../backend/plugin-api/brand.ts';
import { userHomeDir } from '../../../backend/plugin-api/filesystem.ts';
import { VERSION } from '../../../backend/plugin-api/agentproto.ts';
import { manifest } from '../manifest.gen.ts';
import { control as chatControl, states, collaboration, type States, type ChatControl } from './contract.ts';
import { resolver, sdkStatus as statusProbe } from '../../deps/hub/contract.ts';
import { agentModels } from '../../providers/hub/contract.ts';
import { defineHubPlugin, type HubPlugin } from '../../../backend/plugin-api/plugin.ts';
import { failOf, offline } from '../../../backend/plugin-api/errors.ts';
import { LOCAL_ID } from '../../../backend/plugin-api/machines.ts';
import * as chat from '../../../backend/plugin-api/chatproto.ts';
import * as agentkinds from '../../../backend/plugin-api/agents.ts';
import { createChatControl } from './control.ts';
import type { Opener } from './hostconn.ts';
import { ChatSwitchboard } from './switchboard.ts';
import { SdkProvision, type CachedSdkStatus, type SdkProvisionOptions } from './sdkprovision.ts';
import { RuntimeProvision, type RuntimeProvisionOptions } from './runtimeprovision.ts';
import { chatProtocol } from '../protocol.ts';
import { routes } from './routes.ts';
import { Handovers, MemoryHandoverStore, SavedHandoverStore, type HandoverStore } from './handover.ts';
import { MemoryHiddenSessions, SavedHiddenSessions, type HiddenSessions } from './hidden.ts';
import { hubDBBeside } from '../../../backend/plugin-api/store.ts';
import { DEFAULT_LIMITS, DEFAULT_TIMING, type Limits, type Timing } from './timing.ts';

export interface ChatOptions {
  /** Opens a connection to a machine's chat host; the machine side's open
   * action by default. */
  open?: Opener;
  timing?: Partial<Timing>;
  limits?: Partial<Limits>;
  /** The clock, in milliseconds. */
  now?: () => number;
  /** This hub's build, whose chat host a machine's is compared to. */
  version?: () => string;
  /** How machines get Anthropic's Agent SDK for Claude Code's chats
   * (sdkprovision.ts): the operator's directories, offline, the registry,
   * the cache (~/.<slug>/cache/npm by default). */
  sdk?: Partial<SdkProvisionOptions>;
  /** How machines get the managed JS runtime for standalone chat-host.mjs
   * (runtimeprovision.ts): seedDirs, offline, cache (~/.<slug>/cache/js-runtime). */
  runtime?: Partial<RuntimeProvisionOptions>;
  /** Where each user's hidden sessions are kept (hidden.ts). */
  hidden?: HiddenSessions;
  /** Where handed-over read-only chat state is kept (handover.ts). */
  handovers?: HandoverStore;
}

export type ChatPlugin = HubPlugin &
  States & {
    switchboard(): ChatSwitchboard | undefined;
    readonly control: ChatControl;
    sdkStatus(machineId: string): CachedSdkStatus;
  };

export function chatPlugin(o: ChatOptions = {}): ChatPlugin {
  let board: ChatSwitchboard | undefined;
  const stateListeners = new Set<(m: string, states: readonly chat.ChatState[], o: { full: boolean; stale: boolean }) => void>();
  const def = defineHubPlugin(manifest, declarations, (ctx) => {
    const deps = ctx.required(resolver);
    const collaborationServices = ctx.contributions(collaboration);
    const collaborate = () => collaborationServices.current()[0]?.current();
    const timing: Timing = { ...DEFAULT_TIMING, ...o.timing };
    // Tracks chats explicitly handed over via POST /switch (handover: true)
    // in addition to collab_sessions.superseded_by, persisted in the hub's
    // database so read-only enforcement survives restarts even without Collaboration MCP.
    const handovers: HandoverStore =
      o.handovers ??
      (ctx.settings.path ? new SavedHandoverStore(hubDBBeside(ctx.settings.path, 'settings'), ctx.logger) : new MemoryHandoverStore());
    const transfers = new Handovers(handovers);
    const supersededBy = (m: string, id: string): string | undefined =>
      collaborate()?.supersededBy?.(m, id) ?? transfers.supersededBy(m, id);
    const h = new ChatSwitchboard({
      signal: ctx.signal,
      machines: ctx.machines,
      settings: ctx.settings,
      audit: ctx.audit,
      logger: ctx.logger,
      presence: ctx.presence,
      broadcast: (data, m) => {
        if (ctx.signal.aborted) return;
        ctx.broadcast(data, m);
        // A broken consumer cannot interrupt the watch or suppress a
        // notification already recorded by the watch's deduplicator.
        for (const fn of [...stateListeners]) {
          try {
            fn(m, data.states, { full: data.full, stale: data.stale === true });
          } catch {
            ctx.logger('chat: state listener failed');
          }
        }
      },
      publishAgent: (ev) => {
        if (!ctx.signal.aborted) ctx.machines.publishAgent(ev);
      },
      open:
        o.open ??
        (async (m, start, signal) => {
          const mc = ctx.machines.get(m);
          if (!mc) throw offline();
          return (await ctx.open(mc, chatProtocol, 'open', start ? {} : { start: false }, { signal })).conn;
        }),
      version: o.version ?? (() => VERSION),
      sdk: new SdkProvision({
        transport: ctx,
        cacheDir: join(userHomeDir(), DATA_DIR_NAME, 'cache', 'npm'),
        now: o.now,
        offline: ctx.host.offline,
        registry: ctx.host.npmRegistry,
        seedDirs: ctx.host.seedDirs,
        resolvePin: () => deps.resolve('claude-agent-sdk').pin,
        extraSeedDirs: () => deps.artifactDirs('claude-agent-sdk'),
        ...o.sdk,
        logger: ctx.logger,
      }),
      ...(!o.open || o.runtime
        ? {
            runtime: new RuntimeProvision({
              transport: ctx,
              cacheDir: join(userHomeDir(), DATA_DIR_NAME, 'cache', 'js-runtime'),
              now: o.now,
              offline: ctx.host.offline,
              seedDirs: ctx.host.seedDirs,
              resolveRelease: () => deps.resolve('js-runtime').pin,
              extraSeedDirs: () => deps.artifactDirs('js-runtime'),
              ...o.runtime,
              logger: ctx.logger,
            }),
          }
        : {}),
      now: o.now ?? Date.now,
      timing,
      limits: { ...DEFAULT_LIMITS, ...o.limits },
      managedConfig: (machine, workspace) => collaborate()?.managedConfig(machine, workspace) ?? { enabled: false, version: '' },
      // Workspace-scoped collaboration links have their own visibility rules.
      handedOverTo: (m, id) => {
        try {
          return transfers.supersededBy(m, id);
        } catch {
          // Writes still consult the store when the link cannot be read.
          return undefined;
        }
      },
      isReadOnly: (m, id) => supersededBy(m, id) !== undefined,
    });
    board = h;
    // Each user's hidden sessions: in the hub's database, else in memory.
    const hidden =
      o.hidden ??
      (ctx.settings.path ? new SavedHiddenSessions(hubDBBeside(ctx.settings.path, 'settings'), ctx.logger) : new MemoryHiddenSessions());
    routes(ctx, h, timing, collaborationServices, hidden, {
      begin: (m, id, check) => transfers.begin(m, id, check),
      confirmedBy: (m, id) => transfers.confirmedBy(m, id),
      markHandedOver: (m, fromId, toId) => handovers.markHandedOver(m, fromId, toId, (o.now ?? Date.now)()),
      removeChat: (m, id) => transfers.removeChat(m, id),
    });
    const kinds = new Set(agentkinds.chatKinds().map((k) => k.id));
    ctx.contribute(agentModels, {
      caps: (e) => (e.type === 'agent' && kinds.has(e.kind) ? [`chat:${e.kind}`] : []),
      // The models a machine's chat host lists for the agent (the hub's
      // own machine unless another is named); refresh starts the host.
      models: async (e, x) => {
        if (e.type !== 'agent' || !kinds.has(e.kind) || ctx.signal.aborted) return undefined;
        const m = x.machine ?? LOCAL_ID;
        try {
          if (!ctx.machines.get(m)?.ready) throw offline();
          if (x.refresh) await h.ensureSdk(m, e.kind, x.signal, { retry: true });
          const res = await h.request(
            m,
            { op: chat.Op.Models, kind: e.kind, refresh: x.refresh },
            { start: x.refresh, agent: x.refresh, signal: x.signal },
          );
          return {
            models: ((res.models ?? []) as unknown as chat.ModelOption[]).map((v) => ({
              id: v.value,
              ...(v.name && v.name !== v.value ? { name: v.name } : {}),
              ...(v.description ? { description: v.description } : {}),
            })),
            ...(typeof res.fetchedAt === 'string' ? { fetchedAt: res.fetchedAt } : {}),
          };
        } catch (err) {
          // A passive read never starts the host. It can be tried again
          // on demand, unlike a successful list with no discovered models.
          if (!x.refresh) return { models: [], unavailable: true };
          throw failOf(err);
        }
      },
    });
    ctx.provide(chatControl, {
      ...control,
      async release(machine, deadline) {
        await control.stopManagedChats({ machine, signal: deadline });
      },
    });
    ctx.provide(states, { onStates });
    ctx.contribute(statusProbe, sdkStatus);
    ctx.start((signal) => h.run(signal));
    ctx.dispose(() => {
      board = undefined;
      stateListeners.clear();
    });
    ctx.machines.onForget((m) => {
      if (!ctx.settings.path || o.hidden) hidden.removeMachine(m);
      transfers.removeMachine(m);
      h.forget(m);
      h.o.sdk.forget(m);
      h.o.runtime?.forget(m);
    });
  });
  const onStates = (fn: (m: string, states: readonly chat.ChatState[], o: { full: boolean; stale: boolean }) => void) => {
    stateListeners.add(fn);
    return () => void stateListeners.delete(fn);
  };
  const control = createChatControl(() => board, onStates);
  const sdkStatus = (machineId: string): CachedSdkStatus => board?.o.sdk.cachedStatus(machineId) ?? { state: 'unknown' };
  return Object.assign(def, {
    switchboard: () => board,
    control,
    onStates,
    sdkStatus,
  });
}
