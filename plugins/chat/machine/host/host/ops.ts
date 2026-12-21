// Host query and administration RPC operations: agent availability probes,
// session listings, model catalog caching/refresh, trust management, settings
// configuration, seen cursors, and host status reporting.
import { posix } from 'node:path';
import type { ChatSpec } from '../../../../../backend/shared/agents/kinds.ts';
import { sameFile } from '../../../../../backend/shared/host/regular.ts';
import type { Logger } from '../../../../../backend/shared/lib/log.ts';
import { VERSION } from '../../../../../backend/shared/proto/agentproto/index.ts';
import * as chat from '../../../../../backend/shared/proto/chatproto/index.ts';
import type { Adapter, ClientInfo, Session } from '../../adapter.ts';
import type { AgentProcesses } from '../../agentproc.ts';
import { resolveAdapterCommand } from '../../runtime.ts';
import { errorOf, now, type Chat } from '../chat.ts';
import { agentEnv, userHome, type Env } from '../env.ts';
import { timeOf, type Journal, type TrustedDir } from '../journal.ts';
import type { Request } from '../requests.ts';
import { cleanAbs, trustable } from '../trust.ts';
import type { ProbeGate } from './rpc.ts';
import { MAX_KINDS, refusal, type HostOptionsBase, type HostTiming } from './runtime.ts';

/** Narrow Host surface required by query and admin operations. */
export interface OpsHost {
  readonly o: HostTiming;
  readonly opts: Pick<HostOptionsBase<never>, 'base' | 'run' | 'hostEnv'>;
  readonly logger: Logger;
  readonly procs: AgentProcesses;
  readonly client: ClientInfo;
  readonly journal: Journal;
  readonly signal: AbortSignal;
  readonly startedAt: number;
  readonly chats: Map<string, Chat>;
  readonly connsSize: number;
  readonly watchersSize: number;
  readonly endingSize: number;
  readonly probeGate: ProbeGate;
  readonly modelCache: Map<string, { models: chat.ModelOption[]; fetchedAt: string }>;
  settings(): chat.ClampedHostSettings;
  setSettings(s: chat.ClampedHostSettings): void;
  spec(kind: string | undefined): { spec: ChatSpec; adapter: Adapter } | chat.ChatError;
  checkCwd(cwd: string | undefined): Promise<chat.ChatError | undefined>;
  env(signal: AbortSignal): Promise<Env>;
  lookup(id: string | undefined): Chat | undefined;
  endSession(sess: Session | null, wait: boolean): Promise<void>;
  makeRoom(except: Chat | null): boolean;
  enforceSoon(): void;
  logf(line: string): void;
}

/** Tells which kinds' runtimes are available on this machine. */
export async function agentsOp(h: OpsHost, req: Request): Promise<chat.Response> {
  const kinds = req.kinds ?? [];
  if (kinds.length > MAX_KINDS) return refusal(chat.Code.BadRequest, 'too many kinds');
  const user = await h.env(h.signal);
  const agents: chat.AgentStatus[] = [];
  for (const kind of kinds) {
    const found = h.spec(kind);
    if ('code' in found) {
      agents.push({ kind, available: false, reason: chat.Reason.Unsupported });
      continue;
    }
    const resolved = await resolveAdapterCommand(found.adapter, found.spec, agentEnv(user, found.spec.env, ''), h.signal);
    if (!resolved.ok) agents.push({ kind, available: false, reason: chat.Reason.NotFound });
    else agents.push({ kind, available: true });
  }
  return { ok: true, agents };
}

/** Lists the sessions an agent kept for a directory, and which chat has each. */
export async function sessionsOp(h: OpsHost, req: Request, connSignal?: AbortSignal): Promise<chat.Response> {
  const found = h.spec(req.kind);
  if ('code' in found) return { error: found };
  if (!req.cwd || !cleanAbs(req.cwd)) return refusal(chat.Code.BadRequest, 'cwd is not a clean absolute path');
  if ((req.cursor ?? '').length > 4096) return refusal(chat.Code.BadRequest, 'cursor too long');
  const refused = await h.probeGate.acquire(h.probeGate.signal(h.signal, h.o.startTimeout, connSignal));
  if (refused) return refused;
  const signal = h.probeGate.signal(h.signal, h.o.startTimeout, connSignal);
  try {
    const env = agentEnv(await h.env(signal), found.spec.env, req.cwd);
    const resolved = await resolveAdapterCommand(found.adapter, found.spec, env, signal);
    if (!resolved.ok) return refusal(chat.Code.NotFound, `${resolved.missing} is not in the user's PATH`);
    let list: { sessions: chat.Session[]; next: string };
    try {
      list = await found.adapter.sessions(
        {
          kind: req.kind!,
          argv: resolved.argv,
          env,
          cwd: req.cwd,
          cursor: req.cursor ?? '',
          procs: h.procs,
          logger: h.logger,
        },
        signal,
      );
    } catch (e) {
      return { error: errorOf(e, signal) };
    }
    const have = new Map<string, string>();
    for (const c of h.chats.values())
      if (c.r.chat.kind === req.kind && c.r.chat.sessionId !== '' && !c.deleted) have.set(c.r.chat.sessionId, c.id);
    const sessions = list.sessions.map((s) => {
      const out: chat.Session = { ...s };
      const id = have.get(s.sessionId);
      if (id) out.chat = id;
      else delete out.chat;
      return out;
    });
    return { ok: true, sessions, ...(list.next ? { nextCursor: list.next } : {}) };
  } finally {
    h.probeGate.release();
  }
}

/** Notes what the user saw of a chat. */
export function seenOp(h: OpsHost, req: Request): chat.Response {
  const c = h.lookup(req.chat);
  if (!c || c.deleted) return refusal(chat.Code.UnknownChat, 'no such chat');
  const seq = Math.min(req.seq ?? 0, c.r.chat.seq);
  if (seq > c.r.chat.seen) {
    c.r.chat.seen = seq;
    c.save();
    c.notify();
  }
  return { ok: true };
}

/** Takes the hub's settings. Without full access, a chat whose agent runs in
 * a mode of full access starts it again in the default mode (revokeFull). */
export async function configureOp(h: OpsHost, req: Request): Promise<chat.Response> {
  if (!req.settings) return refusal(chat.Code.BadRequest, 'configure needs settings');
  const s = chat.clampHostSettings(req.settings as chat.HostSettings);
  h.setSettings(s);
  // Retire affected sessions in the same turn as the policy change. A
  // pending journal write must not extend their previous permissions.
  const saved = h.journal.putSettings(s).catch((e: Error) => h.logf(`settings: ${e.message}`));
  for (const c of [...h.chats.values()]) {
    c.armIdle();
    if (!s.allowFull) void h.endSession(c.revokeFull(), false);
  }
  await saved;
  h.makeRoom(null);
  h.enforceSoon();
  return { ok: true };
}

/** Whether the user trusted dir, or a directory above it, and that directory
 * still may be trusted and is the one that was: stale entries are removed. */
export async function checkTrusted(h: OpsHost, dir: string): Promise<boolean> {
  let rows;
  try {
    rows = await h.journal.trustedAbove(dir);
  } catch (e) {
    h.logf(`trusted ${dir}: ${(e as Error).message}`);
    return false;
  }
  return (await validTrustEntries(h, rows, 'first')).length !== 0;
}

async function validTrustEntries(h: OpsHost, rows: readonly TrustedDir[], mode: 'first' | 'all'): Promise<chat.TrustedFolder[]> {
  const home = userHome(h.opts.hostEnv ?? (process.env as Env));
  const gone: string[] = [];
  const trusted: chat.TrustedFolder[] = [];
  for (const t of rows) {
    try {
      if (sameFile(await trustable(t.path, home), t.id)) {
        trusted.push({ cwd: t.path, at: timeOf(t.at) });
        if (mode === 'first') break;
        continue;
      }
      h.logf(`${t.path} is trusted no more: it is another directory now`);
    } catch (e) {
      h.logf(`${t.path} is trusted no more: ${(e as Error).message}`);
    }
    gone.push(t.path);
  }
  await h.journal.untrust(gone).catch((e: Error) => h.logf(`untrust ${gone.join(', ')}: ${e.message}`));
  return trusted;
}

/** Adds a directory to the ones the user trusts. */
export async function trustOp(h: OpsHost, req: Request): Promise<chat.Response> {
  if ((req.cwd ?? '').length > 4096) return refusal(chat.Code.BadRequest, 'cwd too long');
  const bad = await h.checkCwd(req.cwd);
  if (bad) return { error: bad };
  let id;
  try {
    id = await trustable(req.cwd!, userHome(h.opts.hostEnv ?? (process.env as Env)));
  } catch (e) {
    return { error: errorOf(e) };
  }
  try {
    await h.journal.trust(req.cwd!, now(), id);
  } catch (e) {
    h.logf(`trust ${req.cwd}: ${(e as Error).message}`);
    return refusal(chat.Code.Failed, 'the journal did not take the directory');
  }
  h.logf(`trusted ${req.cwd}`);
  return { ok: true };
}

/** Takes back the trust that covers a directory: its own and that of directories above it. */
export async function untrustOp(h: OpsHost, req: Request): Promise<chat.Response> {
  if ((req.cwd ?? '').length > 4096) return refusal(chat.Code.BadRequest, 'cwd too long');
  if (!req.cwd || !cleanAbs(req.cwd)) return refusal(chat.Code.BadRequest, 'cwd is not a clean absolute path');
  let paths: string[];
  try {
    paths = (await h.journal.trustedAbove(req.cwd)).map((t) => t.path);
    await h.journal.untrust(paths);
  } catch (e) {
    h.logf(`untrust ${req.cwd}: ${(e as Error).message}`);
    return refusal(chat.Code.Failed, 'the journal did not take it');
  }
  if (paths.length > 0) h.logf(`trusted no more: ${paths.join(', ')}`);
  return { ok: true };
}

/** Every trusted folder that remains valid and safe; the others are taken off the list. */
export async function listTrustedOp(h: OpsHost): Promise<chat.Response> {
  let rows;
  try {
    rows = await h.journal.listTrusted();
  } catch (e) {
    h.logf(`list trusted: ${(e as Error).message}`);
    return refusal(chat.Code.Failed, 'the journal did not answer');
  }
  return { ok: true, trusted: await validTrustEntries(h, rows, 'all') };
}

/** Builds the Op.HostStatus diagnostics payload. */
export function hostStatusOp(h: OpsHost, busy: boolean): chat.Response {
  const sessions: chat.HostSessionInfo[] = [];
  let totalBytes = 0;
  let liveAgents = 0;
  for (const c of h.chats.values()) {
    totalBytes += c.r.bytes;
    if ((!c.sess && !c.starting) || c.deleted) continue;
    liveAgents++;
    const s = c.snapshot();
    const info: chat.HostSessionInfo = {
      chat: s.id,
      kind: s.kind,
      title: s.title,
      cwd: s.cwd,
      sessionId: s.sessionId,
      state: s.state,
      status: s.status,
      updated: s.updated,
      bytes: c.r.bytes,
    };
    if (c.sess?.pid) info.pid = c.sess.pid;
    if (c.starting) info.starting = true;
    if (s.state === chat.State.Idle && c.idleSince) info.idleSince = timeOf(c.idleSince);
    if (s.agentVersion) info.agentVersion = s.agentVersion;
    if (s.workspaceId) info.workspaceId = s.workspaceId;
    if (s.managedVersion) info.managedVersion = s.managedVersion;
    sessions.push(info);
  }
  sessions.sort((a, b) => {
    const x = Date.parse(a.updated) || 0;
    const y = Date.parse(b.updated) || 0;
    if (x !== y) return y - x;
    return a.chat < b.chat ? -1 : a.chat > b.chat ? 1 : 0;
  });
  const terminalId = (h.opts.hostEnv ?? (process.env as Env)).HC_TERMINAL_ID;
  return {
    ok: true,
    hostStatus: {
      proto: chat.PROTO,
      version: VERSION,
      pid: process.pid,
      modes: [...chat.MODES],
      ...(terminalId ? { terminalId } : {}),
      startedAt: timeOf(h.startedAt),
      socket: posix.join(h.opts.run, chat.SOCKET_NAME),
      base: h.opts.base,
      conns: h.connsSize,
      watchers: h.watchersSize,
      liveAgents,
      totalChats: h.chats.size,
      totalBytes,
      busy,
      ending: h.endingSize,
      settings: h.settings(),
      sessions,
    },
  };
}

/** Lists or refreshes the models available for req.kind. */
export async function modelsOp(h: OpsHost, req: Request, connSignal?: AbortSignal): Promise<chat.Response> {
  const found = h.spec(req.kind);
  if ('code' in found) return { error: found };
  const kind = req.kind!;
  const key = `models:${kind}`;
  if (!req.refresh) {
    let cached = h.modelCache.get(kind);
    if (!cached) {
      const stored = await h.journal.getSetting<{ models?: chat.ModelOption[]; fetchedAt?: string }>(key).catch(() => undefined);
      if (stored && Array.isArray(stored.models)) {
        cached = { models: stored.models, fetchedAt: typeof stored.fetchedAt === 'string' ? stored.fetchedAt : '' };
        h.modelCache.set(kind, cached);
      }
    }
    return { ok: true, models: cached?.models ?? [], ...(cached?.fetchedAt ? { fetchedAt: cached.fetchedAt } : {}) };
  }
  const cwd = req.cwd || userHome(h.opts.hostEnv ?? (process.env as Env));
  const bad = await h.checkCwd(cwd);
  if (bad) return { error: bad };
  const refused = await h.probeGate.acquire(h.probeGate.signal(h.signal, h.o.startTimeout, connSignal));
  if (refused) return refused;
  const signal = h.probeGate.signal(h.signal, h.o.startTimeout, connSignal);
  try {
    let list: chat.ModelOption[];
    if (found.adapter.models) {
      const env = agentEnv(await h.env(signal), found.spec.env, cwd);
      const resolved = await resolveAdapterCommand(found.adapter, found.spec, env, signal);
      if (!resolved.ok) return refusal(chat.Code.NotFound, `${resolved.missing} is not in the user's PATH`);
      try {
        list = await found.adapter.models(
          {
            kind,
            argv: resolved.argv,
            env,
            cwd,
            procs: h.procs,
            logger: h.logger,
            client: h.client,
          },
          signal,
        );
      } catch (e) {
        return { error: errorOf(e, signal) };
      }
    } else {
      // Fallback: read from a live chat of this kind if any has discovered models.
      const live = [...h.chats.values()].find((c) => !c.deleted && c.r.chat.kind === kind && c.r.chat.config?.length);
      const opt = live?.r.chat.config?.find((o) => o.category === chat.Category.Model);
      if (!opt?.options?.length) return refusal(chat.Code.Unsupported, 'the adapter does not list models');
      list = opt.options.map((v) => ({ value: v.value, name: v.name, ...(v.description ? { description: v.description } : {}) }));
    }
    const fetchedAt = timeOf(now());
    const entry = { models: list, fetchedAt };
    h.modelCache.set(kind, entry);
    await h.journal.putSetting(key, entry).catch((e: Error) => h.logf(`save models ${kind}: ${e.message}`));
    for (const c of h.chats.values()) if (!c.deleted && c.r.chat.kind === kind && c.sess) c.updateModels(list);
    return { ok: true, models: list, fetchedAt };
  } finally {
    h.probeGate.release();
  }
}
