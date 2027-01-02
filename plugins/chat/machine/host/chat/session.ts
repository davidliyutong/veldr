// Agent process launch, wake/resume orchestration, crash recovery, and
// adapter event dispatch for a Chat.
import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { MANAGED_CONFIG_DIR } from '../../../../../backend/shared/contracts/managedMcp.ts';
import { requiresFull, type ChatSpec } from '../../../../../backend/shared/agents/kinds.ts';
import type { Logger } from '../../../../../backend/shared/lib/log.ts';
import { Notice, noticeMethod } from '../../../../../backend/shared/proto/agentproto/index.ts';
import * as chat from '../../../../../backend/shared/proto/chatproto/index.ts';
import type { Adapter, ClientInfo, McpServer, Session, Sink, StartParams } from '../../adapter.ts';
import type { AgentProcesses } from '../../agentproc.ts';
import { compileHarnessPlan, coreHarnessConfigFromSettings } from '../../../shared/harness/index.ts';
import { resolveAdapterCommand } from '../../runtime.ts';
import { agentEnv, type Env } from '../env.ts';
import { capStderr } from '../events.ts';
import type { Journal, Row } from '../journal.ts';
import type { PromptDedup } from './dedup.ts';
import type { ChatHistory } from './history.ts';
import type { ChatLifecycle, Start } from './lifecycle.ts';
import type { PendingTracker } from './pending.ts';
import { SESSION_ID, Way, errEnded, errorOf, fullMode, perr } from './policy.ts';
import type { HandoffSeedManager } from './seed.ts';
import type { ChatUpdates } from './updates.ts';

/** Narrow Chat/Host surface required by agent launch, recovery, and event intake. */
export interface SessionRuntimeHost {
  readonly id: string;
  readonly row: Row;
  readonly journal: Journal;
  readonly lifecycle: ChatLifecycle;
  readonly pendingTracker: PendingTracker;
  readonly dedup: PromptDedup;
  readonly seeds: HandoffSeedManager;
  readonly historyMgr: ChatHistory;
  readonly updates: ChatUpdates;
  readonly startTimeout: number;
  readonly baseDir: string;
  readonly hostStopping: boolean;
  readonly procs: AgentProcesses;
  readonly client: ClientInfo;
  readonly logger: Logger;
  held: boolean;
  untrustedGen: number;
  extraEnv?: Record<string, string>;
  /** Hub-authoritative managed config state supplied by the request or
   * command triggering this start/wake (never persisted; undefined -> fail
   * closed). */
  pendingManaged?: chat.ManagedConfigState;
  settings(): chat.ClampedHostSettings;
  spec(kind: string): { spec: ChatSpec; adapter: Adapter } | chat.ChatError;
  /** The collaboration MCP server of this chat's agent session, given
   * whatever the chat says (ChatHost.collabMcp). */
  collabMcp(): McpServer | undefined;
  checkCwd(cwd: string): Promise<chat.ChatError | undefined>;
  env(signal: AbortSignal): Promise<Env>;
  trusted(cwd: string): Promise<boolean>;
  inTerminal(kind: string, cwd: string, session: string): Promise<chat.ChatError | null>;
  makeRoom(): boolean;
  endLate(sess: Session): Promise<void>;
  track(p: Promise<unknown>): void;
  pokeQuiet(): void;
  sink(gen: number): Sink;
  beginStart(): Start;
  stopAgent(rest: string, e?: chat.ChatError, turnErr?: chat.ChatError): Session | null;
  madeSeq(): number;
  emit(ev: chat.Event): void;
  live(ev: chat.Event): void;
  emitInfo(): void;
  settle(): void;
  save(): void;
  notify(): void;
  awaitNext(): void;
  endNext(): void;
  logf(line: string): void;
}

/** Recovers a chat whose agent ran when the last host ended: cancels any open
 * permission/question requests and ends any in-progress turn with an error. */
export async function recoverChat(h: SessionRuntimeHost): Promise<void> {
  let evs: chat.Event[] = [];
  try {
    evs = await h.journal.eventsOf(
      h.id,
      chat.EventType.Permission,
      chat.EventType.Question,
      chat.EventType.PermissionDone,
      chat.EventType.QuestionDone,
    );
  } catch (e) {
    h.logf(`recover: ${(e as Error).message}`);
  }
  const open = new Map<string, string>();
  for (const ev of evs) {
    if (!ev.id) continue;
    if (ev.t === chat.EventType.Permission || ev.t === chat.EventType.Question) open.set(ev.id, ev.t);
    else open.delete(ev.id);
  }
  for (const [id, t] of open) {
    if (t === chat.EventType.Permission)
      h.emit({
        t: chat.EventType.PermissionDone,
        id,
        by: chat.By.Ended,
        outcome: { outcome: chat.OutcomeKind.Cancelled },
      });
    else h.emit({ t: chat.EventType.QuestionDone, id, by: chat.By.Ended });
  }
  const state = h.row.chat.state;
  if (state === chat.State.Working || state === chat.State.Waiting)
    h.emit({ t: chat.EventType.Turn, state: chat.TurnState.Error, error: perr(chat.Code.Ended, 'the chat host ended') });
  h.lifecycle.setRest(chat.State.Sleeping);
  if (h.row.chat.sessionId === '') {
    h.lifecycle.setRest(chat.State.Failed);
    h.row.chat.error = perr(chat.Code.Ended, 'the chat host ended before the session existed');
  }
  h.settle();
}

/** Starts the chat's agent (new or resumed) and settles when running or failed. */
export async function launchAgent(h: SessionRuntimeHost, st: Start, resume: string): Promise<void> {
  try {
    const r = await startAdapterSession(h, st, resume);
    const sess = 'sess' in r ? r.sess : null;
    let e = 'err' in r ? capStderr(r.err) : undefined;
    if (h.lifecycle.gen !== st.gen || h.lifecycle.deleted) {
      st.err = perr(chat.Code.Ended, "the chat's start was cancelled");
      if (sess) await h.endLate(sess);
      return;
    }
    if (!sess) {
      h.lifecycle.failStart(st.gen, chat.State.Failed);
      h.extraEnv = undefined;
      delete h.row.chat.managedVersion;
      delete h.row.chat.appliedReport;
      e ??= perr(chat.Code.StartFailed, 'the adapter made no session');
      st.err = e;
      h.logf(`did not start: ${e.code}`);
      h.row.chat.error = e;
      if (h.row.chat.state === chat.State.Failed) h.emit({ t: chat.EventType.State, state: chat.State.Failed, error: e });
      h.settle();
      h.save();
      h.notify();
      h.pokeQuiet();
      return;
    }
    const id = sess.id;
    if (id !== '' && SESSION_ID.test(id)) h.row.chat.sessionId = id;
    if (h.untrustedGen !== st.gen) h.row.untrustedTold = false;
    delete h.row.chat.handedOff;
    delete h.row.chat.closed;
    delete h.row.chat.error;
    if ('managedVersion' in r && r.managedVersion) h.row.chat.managedVersion = r.managedVersion;
    else delete h.row.chat.managedVersion;
    // appliedReport was seeded from plan.appliedReport before adapter.start()
    // so dynamic runtime refinements via sink.update() (e.g. Codex default
    // model resolution or ACP context_window configOptions) are preserved.
    if (!h.row.chat.appliedReport && 'appliedReport' in r && r.appliedReport) {
      h.row.chat.appliedReport = [...r.appliedReport];
    }
    // Complete native handoff injection BEFORE exposing sess and clearing
    // starting so an early prompt waits for st.done instead of duplicating inject_items.
    if (resume === '' && typeof sess.injectHistory === 'function') {
      await h.seeds.tryNativeInject(sess, st.gen, st.abort.signal);
      if (h.lifecycle.gen !== st.gen || h.lifecycle.deleted) {
        st.err = perr(chat.Code.Ended, "the chat's start was cancelled");
        await h.endLate(sess);
        return;
      }
    }
    h.lifecycle.completeStart(st.gen, sess);
    h.extraEnv = undefined;
    h.emitInfo();
    h.settle();
    const gen = h.lifecycle.gen;
    h.track(watchSession(h, sess, gen));
    h.pokeQuiet();
  } finally {
    st.resolve();
  }
}

async function startAdapterSession(
  h: SessionRuntimeHost,
  st: Start,
  resume: string,
): Promise<{ sess: Session; managedVersion?: string; appliedReport: readonly chat.HarnessAppliedItem[] } | { err: chat.ChatError }> {
  const { kind, cwd, id, config, workspaceId } = h.row.chat;
  const opts: chat.Options = { ...h.row.options };
  const found = h.spec(kind);
  if ('code' in found) return { err: found };
  const bad = await h.checkCwd(cwd);
  if (bad) return { err: bad };
  const signal = AbortSignal.any([st.abort.signal, AbortSignal.timeout(h.startTimeout)]);
  const extra = h.extraEnv ? { ...h.extraEnv, ...found.spec.env } : found.spec.env;
  const env = agentEnv(await h.env(signal), extra, cwd);
  const resolved = await resolveAdapterCommand(found.adapter, found.spec, env, signal);
  if (!resolved.ok) return { err: perr(chat.Code.NotFound, `${resolved.missing} is not in the user's PATH`) };
  if (!h.makeRoom()) return { err: perr(chat.Code.TooMany, 'as many agents as the settings allow work, wait or start') };
  const settings = h.settings();
  if (!opts.mode) opts.mode = settings.defaultModes?.[kind] ?? settings.defaultMode;
  if (requiresFull(found.spec) && (!settings.allowFull || opts.mode !== chat.Mode.Full))
    return { err: perr(chat.Code.NotAllowed, 'the agent requires full access') };
  if (!settings.allowFull && fullMode(config, opts.mode)) {
    h.updates.fullAccessOff(st, opts.mode);
    opts.mode = chat.Mode.Default;
  }
  // A collaborating chat's agent gets its collaboration server at each
  // start (Request.collab). Built-in servers always take precedence over
  // managed mcp/*.json in AgentHarnessCompiler.
  const collab = h.row.collab ? h.collabMcp() : undefined;
  if (h.row.collab && found.spec.collaboration && !collab) return { err: perr(chat.Code.Unsupported, 'collaboration server unavailable') };
  const managedBundleRoot = h.baseDir ? posix.join(h.baseDir, MANAGED_CONFIG_DIR) : null;
  const plan = compileHarnessPlan({
    kind,
    surface: 'chat',
    cwd,
    sessionId: id,
    workspaceId,
    mode: opts.mode as chat.Mode | undefined,
    model: opts.model,
    coreConfig: coreHarnessConfigFromSettings(settings),
    managed: h.pendingManaged ?? null,
    managedBundleRoot,
    builtinMcpServers: collab ? [collab] : [],
  });
  const firstTurnPreamble = !h.row.preambleInjected && plan.acp?.firstTurnPreamble ? plan.acp.firstTurnPreamble : undefined;
  const newSessionMeta =
    found.spec.newSessionMeta || plan.acp?.sessionMeta
      ? { ...(found.spec.newSessionMeta ?? {}), ...(plan.acp?.sessionMeta ?? {}) }
      : undefined;
  const finalEnv = plan.acp?.env ? { ...env, ...plan.acp.env } : env;
  const sessionId = resume === '' ? randomUUID() : '';
  const p: StartParams = {
    chatId: id,
    kind,
    argv: resolved.argv,
    env: finalEnv,
    cwd,
    resume,
    sessionId,
    ...(newSessionMeta ? { newSessionMeta } : {}),
    options: opts,
    trusted: await h.trusted(cwd),
    client: h.client,
    settings,
    ...(plan.mcpServers.length > 0 ? { mcpServers: plan.mcpServers } : {}),
    ...(plan.httpMcpServers.length > 0
      ? {
          httpMcpServers: plan.httpMcpServers
            .filter(
              (m): m is typeof m & { transport: 'http' | 'sse'; url: string } =>
                (m.transport === 'http' || m.transport === 'sse') && !!m.url,
            )
            .map((m) => ({
              name: m.name,
              transport: m.transport,
              url: m.url,
              ...(m.headers ? { headers: m.headers } : {}),
            })),
        }
      : {}),
    builtinCollabMcpName: collab ? collab.name : '',
    ...(firstTurnPreamble
      ? {
          firstTurnPreamble,
          onPreambleInjected: () => {
            h.row.preambleInjected = true;
            h.save();
          },
        }
      : {}),
    ...(plan.claude ? { claudeHarness: plan.claude } : {}),
    ...(plan.codex ? { codexHarness: { threadConfig: plan.codex.threadConfig } } : {}),
    ...(h.row.chat.sideOf ? { side: true } : {}),
    procs: h.procs.forSession(id, kind, resume || sessionId),
    logger: (l) => h.logger(`chat ${id}: ${l}`),
  };
  // Trust and environment lookup cross asynchronous settings changes.
  if (signal.aborted) signal.throwIfAborted();
  if (fullMode(config, opts.mode) && !h.settings().allowFull) return { err: perr(chat.Code.NotAllowed, 'full access was revoked') };
  // Seed appliedReport before adapter.start() so adapters can refine dynamic
  // items (e.g. Codex resolved model limits, ACP configOptions) via sink.update().
  if (h.lifecycle.gen === st.gen && !h.lifecycle.deleted) {
    h.row.chat.appliedReport = [...plan.appliedReport];
  }
  try {
    const sess = await found.adapter.start(p, h.sink(st.gen), signal);
    if (!sess) return { err: perr(chat.Code.StartFailed, 'the adapter made no session') };
    try {
      await p.procs.bindSession(kind, sess.id);
      signal.throwIfAborted();
    } catch (error) {
      await h.endLate(sess);
      throw error;
    }
    return {
      sess,
      ...(plan.managedVersion ? { managedVersion: plan.managedVersion } : {}),
      appliedReport: plan.appliedReport,
    };
  } catch (e) {
    if (signal.aborted && !st.abort.signal.aborted) return { err: perr(chat.Code.StartFailed, 'the agent did not start in time') };
    return { err: errorOf(e, signal) };
  }
}

async function watchSession(h: SessionRuntimeHost, sess: Session, gen: number): Promise<void> {
  const err = await sess.done;
  if (h.lifecycle.gen !== gen || h.lifecycle.sess !== sess) return;
  const rest = err ? chat.State.Failed : chat.State.Sleeping;
  const e = err ? capStderr(err) : undefined;
  h.logf(`its agent ended (${e?.code ?? 'no error'})`);
  h.stopAgent(rest, e, perr(chat.Code.Ended, 'the agent ended'));
  h.pokeQuiet();
}

/** Ensures the chat has a live agent session, waking or waiting on an in-flight start. */
export async function ensureAgentRunning(
  h: SessionRuntimeHost,
  shareStart = false,
  alreadyHeld = false,
): Promise<chat.ChatError | undefined> {
  let checked = false;
  for (;;) {
    if (h.lifecycle.deleted) return perr(chat.Code.UnknownChat, 'no such chat');
    if (h.lifecycle.sess) return undefined;
    if (h.lifecycle.starting && h.lifecycle.start) {
      if (h.held && !shareStart && !alreadyHeld) return perr(chat.Code.Busy, 'the chat is starting');
      const st = h.lifecycle.start;
      const takeHold = !shareStart && !alreadyHeld;
      if (takeHold) h.held = true;
      try {
        await st.done;
      } finally {
        if (takeHold) h.held = false;
      }
      if (!h.lifecycle.sess && !h.lifecycle.starting) return st.err ?? errEnded();
      continue;
    }
    if (h.held && !alreadyHeld) return perr(chat.Code.Busy, 'the chat is starting');
    if (h.hostStopping) return perr(chat.Code.Ended, 'the host stops');
    const handedOff = !!h.row.chat.handedOff;
    const session = h.row.fresh ? '' : h.row.chat.sessionId;
    if (session !== '' && !checked) {
      checked = true;
      const e = await h.inTerminal(h.row.chat.kind, h.row.chat.cwd, session);
      if (e) return e;
      continue;
    }
    const st = h.beginStart();
    const takeHold = !shareStart && !alreadyHeld;
    if (takeHold) h.held = true;
    try {
      if (handedOff && session !== '') await h.historyMgr.withHistory(() => h.historyMgr.run(st.abort.signal, session, Way.CatchUpStart));
      await launchAgent(h, st, session);
    } finally {
      if (takeHold) h.held = false;
    }
    if (!h.lifecycle.sess && !h.lifecycle.starting) return st.err ?? errEnded();
  }
}

/** Routes an event emitted by the chat's adapter through the ChatFlow and ChatLifecycle. */
export function handleAgentEvent(h: SessionRuntimeHost, gen: number, ev: chat.Event): void {
  if (h.lifecycle.gen !== gen || h.lifecycle.deleted) return;
  const drop = (kind: string) => {
    if (h.dedup.noteDropped(kind)) h.logf(`the adapter's events ${JSON.stringify(kind)} are left out`);
  };
  if (ev.live) {
    if (!ev.item) return drop(`live ${ev.t} without an item`);
    return h.live(ev);
  }
  switch (ev.t) {
    case chat.EventType.Update:
    case chat.EventType.User:
    case chat.EventType.Notice:
      if (ev.t === chat.EventType.Update) {
        h.row.fresh = false;
        h.seeds.noteUpdate();
      }
      if (ev.t === chat.EventType.Notice && ev.method === noticeMethod(Notice.UntrustedFolder)) {
        h.untrustedGen = gen;
        if (h.row.untrustedTold) return;
        h.row.untrustedTold = true;
        h.emit(ev);
        h.save();
        return;
      }
      h.emit(ev);
      return;
    case chat.EventType.Queued:
      h.pendingTracker.followQueued(ev, h.madeSeq() + 1);
      h.emit(ev);
      if (h.lifecycle.next && h.pendingTracker.queued.size === 0 && !h.lifecycle.nextTaken) {
        h.endNext();
        h.settle();
        h.notify();
      }
      return;
    case chat.EventType.Turn:
      if (ev.state === chat.TurnState.Start) {
        h.lifecycle.enterTurn();
        h.endNext();
        h.emit(ev);
      } else if (ev.state === chat.TurnState.End || ev.state === chat.TurnState.Error) {
        h.pendingTracker.cancelPending(chat.By.Ended, undefined, false);
        h.lifecycle.exitTurn();
        if (ev.state === chat.TurnState.End) {
          h.row.fresh = false;
          h.seeds.clearTurnSeed();
        } else {
          const toRestore = h.seeds.takeTurnSeedOnZeroOutputError();
          if (toRestore) h.track(h.seeds.restoreSeed(toRestore));
        }
        h.emit(ev);
        h.awaitNext();
      } else return drop(`${ev.t}:${ev.state}`);
      h.settle();
      h.notify();
      return;
  }
  drop(ev.t);
}
