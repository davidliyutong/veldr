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
import { join } from 'node:path';
import { DATA_DIR_NAME } from '../../../backend/shared/lib/brand.ts';
import { userHomeDir } from '../../../backend/shared/host/hostdirs.ts';
import { VERSION } from '../../../backend/shared/proto/agentproto/index.ts';
import { open } from '../../../backend/kernel/agent.ts';
import { defineFeature, type FeatureDef } from '../../../backend/kernel/feature.ts';
import { ERROR_CODES } from '../protocol.ts';
import { failOf, offline } from '../../../backend/kernel/fail.ts';
import { LOCAL_ID } from '../../../backend/kernel/machines/spec.ts';
import * as chat from '../../../backend/shared/proto/chatproto/index.ts';
import * as agentkinds from '../../../backend/shared/agents/kinds.ts';
import type { DepsResolver } from '../../../backend/shared/artifacts/descriptors.ts';
import type { Registry } from '../../providers/hub/registry.ts';
import { createChatControl, type ChatControl } from './control.ts';
import type { Opener } from './hostconn.ts';
import { ChatSwitchboard } from './switchboard.ts';
import { SdkProvision, type CachedSdkStatus, type SdkProvisionOptions } from './sdkprovision.ts';
import { chatProtocol } from '../protocol.ts';
import { routes, type CollabChats, type WorkspaceEnvLookup, type CollabEnvLookup } from './routes.ts';
import { Handovers, MemoryHandoverStore, SavedHandoverStore, type HandoverStore } from './handover.ts';
import { MemoryHiddenSessions, SavedHiddenSessions, type HiddenSessions } from './hidden.ts';
import { hubDBBeside } from '../../../backend/shared/store/index.ts';
import { settings } from './settings.ts';
import { DEFAULT_LIMITS, DEFAULT_TIMING, type Limits, type Timing } from './timing.ts';

export interface ChatOptions {
  /** The AI provider registry (compose.ts): the chat plugin serves its
   * agent entries' chats and lists their models from the chat hosts. */
  registry?: () => Registry;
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
  /** Shared managed-dependency resolver (features/deps). */
  deps?: DepsResolver;
  /** Optional vault preset environment variables for a workspace's new
   * chats (feature 30); none by default. */
  workspaceEnv?: WorkspaceEnvLookup;
  /** Optional session-only managed config env variables injected into chat-host
   * sessions when Managed Config is enabled for (machine, workspace) (feature 47). */
  collabEnv?: CollabEnvLookup;
  /** Authoritative Managed Config state for (machine, workspace), stamped onto
   * every start/wake request and command so chat-host compiles managed bundles
   * strictly when enabled and fails closed when disabled (feature 47). */
  managedConfig?: (machine: string, workspace: string) => chat.ManagedConfigState;
  /** Whether chats collaborate, and their agent sessions (feature 47);
   * none collaborates when absent. */
  collabChats?: CollabChats;
  /** Where each user's hidden sessions are kept (hidden.ts). */
  hidden?: HiddenSessions;
  /** Where handed-over read-only chat state is kept (handover.ts). */
  handovers?: HandoverStore;
}

export interface ChatFeature extends FeatureDef {
  /** @internal The switchboard, once the hub set the feature up (tests). */
  switchboard(): ChatSwitchboard | undefined;
  /** Programmatic chat operations (collaboration agents, prompts, states). */
  readonly control: ChatControl;
  /** Read-only cached Agent SDK provisioning status for a machine (for Dependency Doctor). */
  sdkStatus(machineId: string): CachedSdkStatus;
  /** Calls fn with the states of machine m's chats each time the hub tells
   * them to the pages (those that changed, or all), until the returned
   * function is called (feature 47's agents). */
  onStates(fn: (m: string, states: readonly chat.ChatState[], o: { full: boolean; stale: boolean }) => void): () => void;
}

export function chatFeature(o: ChatOptions = {}): ChatFeature {
  let board: ChatSwitchboard | undefined;
  const stateListeners = new Set<(m: string, states: readonly chat.ChatState[], o: { full: boolean; stale: boolean }) => void>();
  const def = defineFeature({
    id: 'chat',
    operation: 'chat',
    settings,
    errorCodes: ERROR_CODES,
    setup(ctx) {
      const timing: Timing = { ...DEFAULT_TIMING, ...o.timing };
      // Tracks chats explicitly handed over via POST /switch (handover: true)
      // in addition to collab_sessions.superseded_by, persisted in the hub's
      // database so read-only enforcement survives restarts even without Collaboration MCP.
      const handovers: HandoverStore =
        o.handovers ??
        (ctx.settings.path ? new SavedHandoverStore(hubDBBeside(ctx.settings.path, 'settings'), ctx.logger) : new MemoryHandoverStore());
      const transfers = new Handovers(handovers);
      const supersededBy = (m: string, id: string): string | undefined =>
        o.collabChats?.supersededBy?.(m, id) ?? transfers.supersededBy(m, id);
      const h = new ChatSwitchboard({
        machines: ctx.machines,
        settings: ctx.settings,
        audit: ctx.audit,
        logger: ctx.logger,
        presence: ctx.presence,
        enabled: ctx.enabled,
        broadcast: (data, m) => {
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
        publishAgent: (ev) => ctx.machines.publishAgent(ev),
        open:
          o.open ??
          (async (m, start, signal) => {
            const mc = ctx.machines.get(m);
            if (!mc) throw offline();
            return (await open(mc, chatProtocol, 'open', start ? {} : { start: false }, { signal })).conn;
          }),
        version: o.version ?? (() => VERSION),
        sdk: new SdkProvision({
          cacheDir: join(userHomeDir(), DATA_DIR_NAME, 'cache', 'npm'),
          now: o.now,
          ...(o.deps
            ? {
                resolvePin: () => o.deps!.resolve('claude-agent-sdk').pin,
                extraSeedDirs: () => o.deps!.artifactDirs('claude-agent-sdk'),
              }
            : {}),
          ...o.sdk,
          logger: ctx.logger,
        }),
        now: o.now ?? Date.now,
        timing,
        limits: { ...DEFAULT_LIMITS, ...o.limits },
        managedConfig: o.managedConfig,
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
      routes(ctx, h, timing, o.workspaceEnv, o.collabEnv, o.collabChats, hidden, {
        begin: (m, id, check) => transfers.begin(m, id, check),
        confirmedBy: (m, id) => transfers.confirmedBy(m, id),
        markHandedOver: (m, fromId, toId) => handovers.markHandedOver(m, fromId, toId, (o.now ?? Date.now)()),
        removeChat: (m, id) => transfers.removeChat(m, id),
      });
      const kinds = new Set(agentkinds.chatKinds().map((k) => k.id));
      o.registry?.().extend('agent', {
        caps: (e) => (e.type === 'agent' && kinds.has(e.kind) ? [`chat:${e.kind}`] : []),
        // The models a machine's chat host lists for the agent (the hub's
        // own machine unless another is named); refresh starts the host.
        models: async (e, x) => {
          if (e.type !== 'agent' || !kinds.has(e.kind) || !ctx.enabled()) return undefined;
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
      ctx.onEnabledChange(() => h.watch.poke());
      ctx.service('watch', (signal) => h.run(signal));
      ctx.onForget((m) => {
        hidden.removeMachine(m);
        transfers.removeMachine(m);
        h.forget(m);
        h.o.sdk.forget(m);
      });
    },
  });
  const onStates = (fn: (m: string, states: readonly chat.ChatState[], o: { full: boolean; stale: boolean }) => void) => {
    stateListeners.add(fn);
    return () => void stateListeners.delete(fn);
  };
  const control = createChatControl(() => board, onStates);
  const sdkStatus = (machineId: string): CachedSdkStatus => board?.o.sdk.cachedStatus(machineId) ?? { state: 'unknown' };
  o.deps?.registerMachineSdkStatus?.(sdkStatus);
  return Object.assign(def, {
    switchboard: () => board,
    control,
    onStates,
    sdkStatus,
  });
}
