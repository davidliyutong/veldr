// @state chat-probes | Machine, kind, start policy or directory and cursor | offline, Full policy change or refresh | requery the chat host and overlay current sessions | abort stale probes on detach and shutdown | Machine chat host
// @state-input chat-handovers | Recheck the durable successor before dispatch after a connection or attach wait
// The hub's side of the machines' chat hosts, which the routes and the
// pages share: the connections to the hosts (HostLink), their settings
// (Configurer), the watches of them (Watcher) and the pages' WebSockets.
//
// A change (a POST or DELETE route) and a page's subscription start the
// machine's host when none serves. GET routes and the watch leave it stopped.
// Before a request that may start
// an agent, the hub gives the host the machine's settings unless that host
// process took them already.
import type { Logger } from '../../../backend/plugin-api/log.ts';
import * as chat from '../../../backend/plugin-api/chatproto.ts';
import { Fail } from '../../../backend/plugin-api/errors.ts';
import type { Audit } from '../../../backend/plugin-api/log.ts';
import type { ChannelHandlers, Channel } from '../../../backend/plugin-api/channels.ts';
import type { PresenceArbitrator } from '../../../backend/plugin-api/channels.ts';
import type { PluginSettings } from '../../../backend/plugin-api/plugin.ts';
import type { Change } from '../../../backend/plugin-api/settings.ts';
import type { PluginMachines } from '../../../backend/plugin-api/plugin.ts';
import type { AgentEvent } from '../../../backend/plugin-api/machines.ts';
import { Adapter, chatSpec, requiresFull } from '../../../backend/plugin-api/agents.ts';
import { CoalesceCache } from '../../../backend/plugin-api/async.ts';
import { OVERVIEW_CACHE_TTL_MS, type HostOverview } from './overview.ts';
import { Configurer } from './configure.ts';
import { statusOf } from './errors.ts';
import {
  AGENTS_CACHE_TTL_MS,
  SESSIONS_CACHE_MAX,
  SESSIONS_CACHE_TTL_MS,
  machinePrefix,
  overlaySessionChats,
  sessionsCacheKey,
  type CachedAgent,
  type CachedSessions,
} from './cache.ts';
import type { EnsureOptions, SdkProvision } from './sdkprovision.ts';
import type { RuntimeProvision } from './runtimeprovision.ts';
import { HostLink, readError, type HostConn, type Opener, type Response } from './hostconn.ts';
import { ChatPage, type PageDeps } from './page.ts';
import { hostSettings, isHostSettingKey } from './settings.ts';
import type { Limits, Timing } from './timing.ts';
import { Watcher } from './watch.ts';
import { HubCode, type StatesData } from '../shared/wire.ts';

export interface SwitchboardOptions {
  signal: AbortSignal;
  machines: Pick<PluginMachines, 'get' | 'states' | 'subscribe' | 'list'>;
  settings: Pick<PluginSettings, 'get' | 'string' | 'bool' | 'number' | 'onChange'>;
  audit: Audit;
  logger: Logger;
  broadcast: (data: StatesData, m: string) => void;
  publishAgent: (ev: AgentEvent) => void;
  open: Opener;
  version: () => string;
  /** Anthropic's Agent SDK on the machines, for Claude Code's chats. */
  sdk: SdkProvision;
  /** Optional managed JS runtime provisioner for standalone chat-host.mjs (Tier 2). */
  runtime?: RuntimeProvision;
  now: () => number;
  timing: Timing;
  limits: Limits;
  /** Hub-authoritative Managed Config state for (machine, workspace). */
  managedConfig?: (machine: string, workspace: string) => chat.ManagedConfigState;
  /** Standalone links visible in the state feed. */
  handedOverTo?: (machine: string, id: string) => string | undefined;
  /** The authoritative link for both collaboration and standalone chats. */
  isReadOnly: (m: string, chatId: string) => boolean;
  /** Implicit desktop input renewal when non-mobile pages send chat commands. */
  presence?: Pick<PresenceArbitrator, 'touchImplicitDesktopInput'> & Partial<Pick<PresenceArbitrator, 'removeDesktopSession'>>;
}

/** The id of the one command of a handoff's connection. */
const HANDOFF_ID = 'handoff';
/** The id of the one command of a hub prompt's connection (HubPrompt). */
const PROMPT_ID = 'prompt';

/** A prompt the hub sends a chat of its own accord (an agent's
 * collaboration: its first task, a wake; docs/features/47). */
export interface HubPrompt {
  text: string;
  /** The prompt's Command.clientId: a chat takes a prompt of an id once. */
  clientId: string;
  /** How it reaches a chat whose turn runs (Command.delivery): after the
   * turn (queue, the default), into it at its next step (steer), or the
   * turn cancelled for it (interrupt). */
  delivery?: chat.Delivery;
  /** What it resolves at: the chat's ack (the default), the agent taking
   * the prompt, or the end of the turn that took it. */
  until?: 'acked' | 'taken' | 'turnEnded';
  /** Called once when the agent took the prompt (its turn has it). */
  onTaken?: () => void;
  signal: AbortSignal;
}

/** What an attached connection's line says, as far as a hub's own command
 * follows it. */
interface Head {
  t?: unknown;
  id?: unknown;
  error?: unknown;
  clientId?: unknown;
  state?: unknown;
  stopReason?: unknown;
  parent?: unknown;
}

/** The next line of c that is a JSON object. */
async function nextHead(c: HostConn): Promise<Head> {
  for (;;) {
    let line: Buffer;
    try {
      line = await c.readLine();
    } catch (e) {
      if (e === chat.ERR_TOO_LARGE)
        throw new chat.ChatProtoError({ code: chat.Code.Protocol, message: 'a line longer than the protocol takes' });
      throw c.broken(e);
    }
    try {
      const head: unknown = JSON.parse(line.toString('utf8'));
      if (typeof head === 'object' && head !== null) return head as Head;
    } catch {
      // not a line of the protocol: skipped
    }
  }
}

/** The stop reason of a turn the user cancelled (the Agent Client
 * Protocol's). */
const CANCELLED = 'cancelled';

export class ChatSwitchboard {
  readonly o: SwitchboardOptions;
  readonly link: HostLink;
  readonly config: Configurer;
  readonly watch: Watcher;
  /** The pages' WebSockets. */
  readonly pages = new Set<ChatPage>();
  /** Hub-side bounded TTL + in-flight coalescing caches for expensive probes. */
  readonly overviewCache: CoalesceCache<HostOverview[]>;
  readonly sessionsCache: CoalesceCache<CachedSessions>;
  readonly agentsCache: CoalesceCache<CachedAgent[]>;

  constructor(o: SwitchboardOptions) {
    this.o = o;
    this.overviewCache = new CoalesceCache<HostOverview[]>({ ttlMs: OVERVIEW_CACHE_TTL_MS, maxEntries: 1, now: o.now });
    this.sessionsCache = new CoalesceCache<CachedSessions>({
      ttlMs: SESSIONS_CACHE_TTL_MS,
      maxEntries: SESSIONS_CACHE_MAX,
      now: o.now,
    });
    this.agentsCache = new CoalesceCache<CachedAgent[]>({
      ttlMs: AGENTS_CACHE_TTL_MS,
      maxEntries: 256,
      now: o.now,
    });
    this.link = new HostLink({
      open: o.open,
      helloMs: o.timing.helloMs,
      writeMs: o.timing.writeMs,
      maxHostConns: o.limits.maxHostConns,
      reservedConns: o.limits.reservedConns,
    });
    this.config = new Configurer({
      link: this.link,
      settings: (m) => hostSettings(o.settings, m),
      logger: o.logger,
      shortMs: o.timing.shortMs,
    });
    this.watch = new Watcher({
      link: this.link,
      config: this.config,
      machines: o.machines,
      handedOverTo: o.handedOverTo,
      broadcast: o.broadcast,
      publishAgent: o.publishAgent,
      onOffline: (m) => this.invalidateMachine(m),
      version: o.version,
      now: o.now,
      logger: o.logger,
      timing: o.timing,
    });
  }

  /** Whether machine m is connected. */
  isReady(m: string): boolean {
    return this.o.machines.get(m)?.ready ?? false;
  }

  /** Hub-authoritative Managed Config state for (machine, workspaceId).
   * Always returns `{ enabled: false, version: '' }` when workspaceId is empty
   * or no resolver is wired, so the chat host fails closed. */
  managedFor(m: string, workspaceId: string | undefined): chat.ManagedConfigState {
    if (!workspaceId || !this.o.managedConfig) return { enabled: false, version: '' };
    const st = this.o.managedConfig(m, workspaceId);
    return st.enabled && st.version ? { enabled: true, version: st.version } : { enabled: false, version: '' };
  }

  /** Last watched workspaceId of chat id on machine m, if known. */
  workspaceOf(m: string, id: string): string | undefined {
    const ws = this.watch.snapshot().machines[m]?.states.find((s) => s.id === id)?.workspaceId;
    return ws || undefined;
  }

  /** A connection to machine m's chat host for a route or a page: with
   * start, to a host the machine starts when none
   * serves, else not_running then. One that may start an agent (agent)
   * goes to a host that took the machine's settings. Reaching the host
   * counts as a use of it. */
  async connect(m: string, o: { start: boolean; agent: boolean; signal: AbortSignal }): Promise<HostConn> {
    if (o.start && this.o.runtime && !this.watch.isUp(m)) {
      const mc = this.o.machines.get(m);
      if (mc?.connected) await this.o.runtime.ensure(mc, o.signal);
    }
    if (o.agent) await this.config.prepare(m, o.start, o.signal);
    const c = await this.link.dial(m, { start: o.start, reserved: false, signal: o.signal });
    this.watch.used(m);
    if (o.agent) await this.config.ensure(m, c, o.signal);
    return c;
  }

  /** Makes sure machine m can run a chat of kind: Claude Code's chats run on
   * Anthropic's Agent SDK, which the machine gets before one starts
   * (sdkprovision.ts). Fails with
   * sdk_unavailable when the machine could not get it; o says whether to
   * ask again after a failure (a new chat) and who to audit the install
   * as. */
  async ensureSdk(m: string, kind: string, signal: AbortSignal, o: EnsureOptions = {}): Promise<void> {
    if (chatSpec(kind)?.adapter !== Adapter.Claude) return;
    const mc = this.o.machines.get(m);
    if (!mc?.connected) return;
    await this.o.sdk.ensure(mc, signal, o);
  }

  /** A failed confirmation cannot authorize a write or disclose a storage error. */
  writeRefusal(m: string, id: string): chat.ChatError | undefined {
    try {
      if (this.o.isReadOnly(m, id))
        return { code: HubCode.HandedOver, message: 'this chat was handed over to another agent and is read-only' };
    } catch {
      return { code: 'handover_unconfirmed', message: 'chat handover could not be confirmed' };
    }
  }

  requireWritable(m: string, id: string) {
    const e = this.writeRefusal(m, id);
    if (e) throw new Fail(e.code, statusOf(e.code), e.message);
  }

  /** Sends one request to machine m's chat host and returns its answer. */
  async request(
    m: string,
    req: chat.Request,
    o: { start: boolean; agent: boolean; signal: AbortSignal; check?: () => void },
  ): Promise<Response> {
    const enroll = req.op === chat.Op.Collab && req.chat;
    if (enroll) this.requireWritable(m, enroll);
    const c = await this.connect(m, o);
    try {
      if (enroll) this.requireWritable(m, enroll);
      if ((req.op === chat.Op.New || req.op === chat.Op.Switch) && req.options?.mode === chat.Mode.Auto && !c.supportsAutoMode) {
        throw new Fail('chat_host_outdated', 409, "the machine's chat host is of an earlier build");
      }
      o.signal.throwIfAborted();
      o.check?.();
      if (req.managed && req.op !== chat.Op.CloseManaged) req = { ...req, managed: this.managedFor(m, req.workspaceId) };
      return await c.send(req);
    } finally {
      c.close();
    }
  }

  /** Lists available chat agent kinds for machine m with hub-side TTL caching
   * and in-flight coalescing. Never caches errors (e.g. not_running). A
   * listing that starts the chat host is never answered by one that does
   * not (which fails with not_running while the host is down). */
  async agents(m: string, o: { kinds: string[]; start: boolean; refresh?: boolean; signal: AbortSignal }): Promise<CachedAgent[]> {
    const key = `${m}\0${o.start ? 'start' : 'peek'}\0${o.kinds.join(',')}`;
    const list = await this.agentsCache.get(
      key,
      { refresh: o.refresh, signal: o.signal, timeoutMs: this.o.timing.shortMs },
      async (sharedSignal) => {
        // A newly started host defaults to denying Full. Give it the
        // machine's policy before it probes a Full-only runtime.
        const allowFull = this.o.settings.get('chat.allowFullAccess', m) === true;
        const res = await this.request(
          m,
          { op: chat.Op.Agents, kinds: o.kinds },
          { start: o.start, agent: allowFull, signal: sharedSignal },
        );
        return (res.agents ?? [])
          .filter((a) => o.kinds.includes(a.kind))
          .map((a) => ({
            kind: a.kind,
            available: a.available ?? false,
            ...(a.version ? { version: a.version } : {}),
            ...(a.reason ? { reason: a.reason } : {}),
          }));
      },
    );
    const allowFull = this.o.settings.get('chat.allowFullAccess', m) === true;
    return list.map((a) => {
      const spec = chatSpec(a.kind);
      if (!allowFull && spec && requiresFull(spec)) return { kind: a.kind, available: false, reason: chat.Reason.Unsupported };
      return { ...a };
    });
  }

  /** Lists an agent's earlier sessions for (m, kind, cwd, cursor) with hub-side
   * TTL + LRU caching, in-flight deduplication, and live chat-id overlay. */
  async sessions(
    m: string,
    o: { kind: string; cwd: string; cursor: string; refresh?: boolean; signal: AbortSignal },
  ): Promise<CachedSessions> {
    const key = sessionsCacheKey(m, o.kind, o.cwd, o.cursor);
    const cached = await this.sessionsCache.get(
      key,
      { refresh: o.refresh, signal: o.signal, timeoutMs: this.o.timing.sessionsMs },
      async (sharedSignal) => {
        const res = await this.request(
          m,
          { op: chat.Op.Sessions, kind: o.kind, cwd: o.cwd, ...(o.cursor ? { cursor: o.cursor } : {}) },
          { start: true, agent: true, signal: sharedSignal },
        );
        return {
          sessions: (res.sessions ?? []) as unknown as chat.Session[],
          nextCursor: res.nextCursor ?? '',
        };
      },
    );
    const states = this.watch.snapshot().machines[m]?.states;
    return {
      sessions: overlaySessionChats(cached.sessions, o.kind, states),
      nextCursor: cached.nextCursor,
    };
  }

  /** Invalidates all hub-side probe caches for machine m (host stop, disconnect, forget). */
  invalidateMachine(m: string): void {
    this.overviewCache.clear({ abort: true });
    const prefix = machinePrefix(m);
    this.sessionsCache.invalidatePrefix(prefix, { abort: true });
    this.agentsCache.invalidatePrefix(prefix, { abort: true });
  }

  /** Attaching for a Hub command can itself wake a session. Check again
   * after dialing, and leave history subscriptions available to readers. */
  private attachForCommand(c: HostConn, m: string, id: string) {
    this.requireWritable(m, id);
    return c.send({ op: chat.Op.Attach, chat: id, from: chat.AFTER_ALL });
  }

  /** Attaches to a chat without its log, sends it a handoff and waits for
   * the answer. The attach may catch the chat up with what its session did
   * meanwhile, which runs the agent: the host takes the machine's settings
   * first. */
  async handoff(m: string, id: string, signal: AbortSignal): Promise<void> {
    this.requireWritable(m, id);
    const c = await this.connect(m, { start: true, agent: true, signal });
    try {
      await this.attachForCommand(c, m, id);
      this.requireWritable(m, id);
      try {
        await c.write(chat.line({ op: chat.CommandOp.Handoff, id: HANDOFF_ID }));
      } catch (e) {
        throw c.broken(e);
      }
      for (;;) {
        const head = await nextHead(c);
        if (head.t !== chat.EventType.Ack || head.id !== HANDOFF_ID) continue;
        const e = readError(head.error);
        if (e) throw new chat.ChatProtoError(e);
        return;
      }
    } finally {
      c.close();
    }
  }

  /** Attaches to chat id after every stored event and sends it p's text as a
   * prompt (by p.delivery). Resolves once the chat acked it and, with
   * p.until, the prompt was taken (its EventType.User, or its
   * EventType.Queued taken, by p.clientId) or the turn that took it ended
   * (the next turn's end of the main agent after it was taken); the ack may
   * come before or after. Rejects with the chat's refusal, a turn that
   * failed or was cancelled (waiting for its end), the prompt withdrawn
   * before the agent took it, and a connection that broke or p.signal
   * ended. */
  async prompt(m: string, id: string, p: HubPrompt): Promise<void> {
    this.requireWritable(m, id);
    const c = await this.connect(m, { start: true, agent: true, signal: p.signal });
    // A wait for a turn's end ends with the signal, as a write does.
    const stop = () => c.destroy();
    p.signal.addEventListener('abort', stop, { once: true });
    if (p.signal.aborted) stop();
    try {
      // The attach is answered within the routes' time, whatever p waits for.
      const late = setTimeout(stop, this.o.timing.shortMs);
      let attachWorkspace = this.workspaceOf(m, id);
      try {
        const res = await this.attachForCommand(c, m, id);
        const ws = (res.chat as { workspaceId?: unknown } | undefined)?.workspaceId;
        if (typeof ws === 'string' && ws) attachWorkspace = ws;
      } finally {
        clearTimeout(late);
      }
      this.requireWritable(m, id);
      const managed = this.managedFor(m, attachWorkspace);
      try {
        await c.write(
          chat.line({
            op: chat.CommandOp.Prompt,
            id: PROMPT_ID,
            content: [{ type: 'text', text: p.text }],
            clientId: p.clientId,
            ...(p.delivery ? { delivery: p.delivery } : {}),
            managed,
          }),
        );
      } catch (e) {
        throw c.broken(e);
      }
      let acked = false;
      let taken = false;
      let ended = false;
      for (;;) {
        const head = await nextHead(c);
        switch (head.t) {
          case chat.EventType.Ack: {
            if (head.id !== PROMPT_ID) break;
            const e = readError(head.error);
            if (e) throw new chat.ChatProtoError(e);
            acked = true;
            break;
          }
          case chat.EventType.User:
            if (head.clientId === p.clientId && !taken) {
              taken = true;
              p.onTaken?.();
            }
            break;
          case chat.EventType.Queued:
            if (head.clientId !== p.clientId) break;
            if (head.state === chat.QueuedState.Taken && !taken) {
              taken = true;
              p.onTaken?.();
            } else if (head.state === chat.QueuedState.Cancelled)
              throw new chat.ChatProtoError({ code: chat.Code.Ended, message: 'the prompt was withdrawn before the agent took it' });
            break;
          case chat.EventType.Turn:
            if (!taken || head.parent !== undefined) break;
            if (head.state === chat.TurnState.Error)
              throw new chat.ChatProtoError(readError(head.error) ?? { code: chat.Code.Failed, message: 'the turn failed' });
            if (head.state === chat.TurnState.End) {
              if (head.stopReason === CANCELLED)
                throw new chat.ChatProtoError({ code: chat.Code.Ended, message: 'the turn was cancelled' });
              ended = true;
            }
            break;
        }
        const until = p.until ?? 'acked';
        if (acked && (until === 'acked' || (until === 'taken' && taken) || ended)) return;
      }
    } finally {
      p.signal.removeEventListener('abort', stop);
      c.close();
    }
  }

  connectPage(ch: Channel, peer: PageDeps['peer']): ChannelHandlers {
    const p = new ChatPage(ch, {
      board: this,
      peer,
      audit: (event, fields) => this.o.audit.log(peer.who, event, fields),
      presence: this.o.presence,
      now: this.o.now,
      timing: this.o.timing,
      limits: this.o.limits,
    });
    this.pages.add(p);
    return p.handlers(() => this.pages.delete(p));
  }

  /** Tells each page's subscriptions that they ended with code (none for
   * ""), then closes the pages: the feature was turned off, the hub stops. */
  closePages(code: string): void {
    for (const p of [...this.pages]) p.finish(code);
  }

  /** Configures the watched hosts the changes concern. */
  settingsChanged(changes: readonly Change[], signal: AbortSignal): void {
    let all = false;
    const some = new Set<string>();
    for (const c of changes) {
      if (c.key === 'chat.allowFullAccess') {
        if (c.machine === '') this.agentsCache.clear({ abort: true });
        else this.agentsCache.invalidatePrefix(machinePrefix(c.machine), { abort: true });
      }
      if (isHostSettingKey(c.key)) {
        if (c.machine === '') all = true;
        else some.add(c.machine);
      }
    }
    if (!all && some.size === 0) return;
    this.config.invalidate(all ? undefined : some);
    for (const m of this.watch.known()) if ((all || some.has(m)) && this.watch.isUp(m)) this.config.configure(m, signal);
  }

  /** Watches the machines' chat hosts until signal ends; the pages are
   * closed then (they connect to the next hub). */
  async run(signal: AbortSignal): Promise<void> {
    const unsubscribe = this.o.settings.onChange((changes) => this.settingsChanged(changes, signal));
    try {
      await this.watch.run(signal);
    } finally {
      unsubscribe();
      this.closeAll('');
    }
  }

  private closeAll(code: string): void {
    this.overviewCache.clear({ abort: true });
    this.sessionsCache.clear({ abort: true });
    this.agentsCache.clear({ abort: true });
    this.closePages(code);
  }

  /** Drops what the hub keeps of a removed machine. */
  forget(m: string): void {
    this.invalidateMachine(m);
    this.watch.forget(m);
    this.config.forget(m);
  }
}
