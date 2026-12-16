// Machine chat routes talk to the host on demand. GETs never start a host.
import { z } from '../../../backend/shared/vendor/zod.ts';
import * as agentkinds from '../../../backend/shared/agents/kinds.ts';
import * as chat from '../../../backend/shared/proto/chatproto/index.ts';
import { call } from '../../../backend/kernel/agent.ts';
import { Fail } from '../../../backend/kernel/fail.ts';
import type { FeatureContext } from '../../../backend/kernel/feature.ts';
import { readBody } from '../../../backend/kernel/http/app.ts';
import type { Ctx } from '../../../backend/kernel/http/env.ts';
import { auditText } from './audit.ts';
import { badRequest, failOf, protocolError } from './errors.ts';
import type { ChatSwitchboard } from './switchboard.ts';
import { commitHandover, type TransferResult } from './handover.ts';
import type { HiddenSessions } from './hidden.ts';
import { overviews } from './overview.ts';
import { chatProtocol } from '../protocol.ts';
import type { Timing } from './timing.ts';

/** The longest body of POST new. */
const MAX_BODY = 64 << 10;
/** The longest directory a route takes. */
const MAX_PATH = 4096;
/** The longest cursor of a session listing. */
const MAX_CURSOR = 4096;

/** The form of an agent's session id a route takes (the chat host's own
 * check). */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;

/** The ids of the agent kinds with a chat. */
const chatKinds = (): string[] => agentkinds.chatKinds().map((k) => k.id);

/** Whether s is a clean absolute path of a machine (POSIX): "/", or "/"
 * and names, none of them empty, "." or "..". */
export function validCwd(s: string): boolean {
  if (!s.startsWith('/') || Buffer.byteLength(s) > MAX_PATH || s.includes('\0')) return false;
  if (s === '/') return true;
  return s
    .slice(1)
    .split('/')
    .every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

/** Whether s may be the value of an option of a new chat. */
const validOption = (s: string): boolean => Buffer.byteLength(s) <= 256 && !/[\x00-\x1f\x7f]/.test(s);
/** Whether a body's options are in their bounds: valid model and effort,
 * a mode of chatproto's, models non-empty valid values. */
const validStartOptions = (o: { model: string; effort: string; mode: string; models?: string[] | null }): boolean =>
  validOption(o.model) &&
  validOption(o.effort) &&
  (!o.mode || (chat.MODES as readonly string[]).includes(o.mode)) &&
  (o.models ?? []).every((m) => m !== '' && validOption(m));

const opt = z
  .string()
  .nullish()
  .transform((v) => v ?? '');

/** What a new chat starts with (chatproto Options). */
const startOptionsBody = z
  .object({ model: opt, effort: opt, mode: opt, models: z.array(z.string()).max(chat.MAX_START_MODELS).nullish() })
  .nullish();

/** The body of POST new. */
const newBody = z.object({
  kind: opt,
  cwd: opt,
  resume: opt,
  import: z
    .boolean()
    .nullish()
    .transform((v) => v ?? false),
  workspace: opt,
  options: startOptionsBody,
});

const optSeq = z.number().int().positive().nullish();
const optMaxBytes = z
  .number()
  .int()
  .min(2048)
  .max(512 * 1024)
  .nullish();

const modelsBody = z.object({
  kind: opt,
  cwd: opt,
  refresh: z.boolean().nullish(),
});

const forkBody = z.object({
  chat: opt,
  upToSeq: optSeq,
  title: opt,
  maxBytes: optMaxBytes,
  workspace: opt,
  side: z.boolean().nullish(),
});

/** The body of POST collab. */
const collabBody = z.object({ chat: opt, workspace: opt });

const switchBody = z.object({
  chat: opt,
  targetKind: opt,
  upToSeq: optSeq,
  maxBytes: optMaxBytes,
  workspace: opt,
  options: startOptionsBody,
  handover: z
    .boolean()
    .nullish()
    .transform((v) => v ?? false),
});

export interface WorkspaceEnvLookup {
  (
    machine: string,
    workspace: string,
  ): Promise<{
    presets: string[];
    env: Record<string, string>;
    names: string[];
    missing: string[];
    locked: boolean;
    logFailed?: boolean;
    corrupt?: boolean;
  }>;
}

export type CollabEnvLookup = (machine: string, workspace: string) => Promise<Record<string, string>>;

/** How chats collaborate (docs/features/47-agent-collab.md), as compose.ts
 * wires the collab feature: a chat made in a workspace whose Collaboration
 * MCP is on collaborates (chatproto Request.collab), and is registered as
 * the agent session of its id once made. */
export interface CollabChats {
  /** Whether a chat made in the machine's workspace collaborates. */
  enabled(machine: string, workspace: string): boolean;
  /** Registers chat, which collaborates, made on the machine for the caller
   * of c: the agent session of its id, bound to the machine's node, its
   * chain started by the caller. */
  started(c: Ctx, chat: { machine: string; workspace: string; id: string; kind: string; cwd: string }): void;
  /** Ends the agent session of a chat of the machine that was deleted. */
  deleted(machine: string, chat: string): void;
  /** Verifies that caller `c` may supersede `fromChatId` on `machine`
   * (existing supersession & ownerUser check before mutating chats). */
  checkSupersede?(c: Ctx, machine: string, fromChatId: string): void;
  /** Transfers collaboration identity from fromChatId to toChat on explicit
   * switch+handover (SessionSupersession). */
  supersede?(
    machine: string,
    workspace: string,
    fromChatId: string,
    toChat: { id: string; kind: string; cwd: string },
  ): TransferResult | undefined;
  /** Successor chat id if chat was already handed over (read-only). */
  supersededBy?(machine: string, chat: string): string | undefined;
  /** Workspace id of an existing registered collaborating chat on machine, if any. */
  workspaceOf?(machine: string, chat: string): string | undefined;
}

export interface HandoverState {
  begin(machine: string, source: string, check: () => void): () => void;
  confirmedBy(machine: string, chatId: string): string | undefined;
  markHandedOver(machine: string, fromId: string, toId: string): void;
  removeChat?(machine: string, chatId: string): void;
}

const OK = {};

/** The request's own signal, bounded by ms. */
const bounded = (c: Ctx, ms: number) => AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(ms)]);

export function routes(
  ctx: FeatureContext,
  board: ChatSwitchboard,
  timing: Timing,
  workspaceEnv?: WorkspaceEnvLookup,
  collabEnv?: CollabEnvLookup,
  collabChats?: CollabChats,
  hidden?: HiddenSessions,
  handoverState?: HandoverState,
): void {
  const api = ctx.machineApi;
  const workspaceFor = (machine: string, chat: string, workspace: string) =>
    workspace || board.workspaceOf(machine, chat) || collabChats?.workspaceOf?.(machine, chat) || '';
  /** Whose hidden sessions a request reads: the paired device's user, ""
   * for the desktop app's own windows. */
  const hiddenKey = (c: Ctx, kind: string) => ({ user: c.var.who?.user ?? '', machine: c.var.machine.id, kind });
  const collaborates = (c: Ctx, workspace: string): boolean => !!workspace && !!collabChats?.enabled(c.var.machine.id, workspace);
  /** Ordinary chats can run without collaboration. A handover must register
   * its successor before closing the source. */
  const registerCollab = (c: Ctx, workspace: string, made: Record<string, unknown>, required = false) => {
    const id = typeof made.id === 'string' ? made.id : '';
    try {
      collabChats!.started(c, {
        machine: c.var.machine.id,
        workspace,
        id,
        kind: typeof made.kind === 'string' ? made.kind : '',
        cwd: typeof made.cwd === 'string' ? made.cwd : '',
      });
      c.var.audit.collab = true;
    } catch (e) {
      c.var.audit.collab = false;
      if (required) throw e;
      ctx.logger(`chat ${id}: no collaboration session: ${(e as Error).message}`);
    }
  };
  const query = (c: Ctx, name: string) => c.req.query(name) ?? '';
  /** One request of the machine's chat host within ms: start starts the
   * host when none serves, agent configures it first. */
  const ask = async (c: Ctx, req: chat.Request, o: { ms?: number; start: boolean; agent?: boolean }) => {
    try {
      return await board.request(c.var.machine.id, req, {
        start: o.start,
        agent: o.agent ?? false,
        signal: bounded(c, o.ms ?? timing.shortMs),
      });
    } catch (e) {
      throw failOf(e);
    }
  };
  /** The route's ?chat=, audited. */
  const chatParam = (c: Ctx): string => {
    const id = query(c, 'chat');
    if (!chat.validChatID(id)) throw badRequest("chat: a chat's id");
    c.var.audit.chat = id;
    return id;
  };
  const cwdParam = (c: Ctx, cwd: string): string => {
    if (!validCwd(cwd)) throw badRequest('cwd: a clean absolute path');
    c.var.audit.cwd = auditText(cwd);
    return cwd;
  };
  /** Resolves fresh workspace vault environment variables for a new, forked,
   * or switched chat. Fails closed (no env) when no workspace is provided or
   * the vault is locked/unlinked; logs injected names and preset ids to audit. */
  const resolveWorkspaceEnv = async (
    c: Ctx,
    workspace: string,
  ): Promise<{
    env: Record<string, string> | undefined;
    vault: { injected: number; locked?: boolean; missing?: string[]; logFailed?: boolean; corrupt?: boolean } | undefined;
  }> => {
    if (workspace && (Buffer.byteLength(workspace) > 128 || /[\x00-\x1f\x7f]/.test(workspace)))
      throw badRequest('workspace: a workspace id');
    if (!workspace) return { env: undefined, vault: undefined };
    let env: Record<string, string> | undefined;
    let vault: { injected: number; locked?: boolean; missing?: string[]; logFailed?: boolean; corrupt?: boolean } | undefined;
    if (workspaceEnv) {
      const resolved = await workspaceEnv(c.var.machine.id, workspace);
      if (resolved.presets.length > 0 || resolved.corrupt) {
        if (resolved.names.length) {
          env = { ...resolved.env };
          c.var.audit.vault_env = resolved.names;
          c.var.audit.vault_presets = resolved.presets;
        }
        vault = {
          injected: resolved.names.length,
          ...(resolved.locked ? { locked: true } : {}),
          ...(resolved.missing.length ? { missing: resolved.missing } : {}),
          ...(resolved.logFailed ? { logFailed: true } : {}),
          ...(resolved.corrupt ? { corrupt: true } : {}),
        };
      }
    }
    if (collabEnv) {
      const extra = await collabEnv(c.var.machine.id, workspace);
      if (Object.keys(extra).length > 0) {
        // Vault env takes precedence if a key overlaps; collab config vars only inject into chat-host sessions.
        env = { ...extra, ...(env ?? {}) };
      }
    }
    return { env, vault };
  };

  /** Which kinds the machine can start; start starts its host. */
  const agents = async (c: Ctx, start: boolean) => {
    const kinds = chatKinds();
    const refresh = query(c, 'refresh') === '1' || query(c, 'refresh') === 'true';
    try {
      const out = await board.agents(c.var.machine.id, {
        kinds,
        start,
        refresh,
        signal: bounded(c, timing.shortMs),
      });
      return c.json({ agents: out });
    } catch (e) {
      throw failOf(e);
    }
  };
  api.get('/agents', (c) => agents(c, false));
  api.post('/agents', ctx.mutating('agents'), (c) => agents(c, true));

  api.get('/chats', async (c) => {
    const res = await ask(c, { op: chat.Op.Chats }, { start: false });
    const chats = (res.chats ?? []) as unknown as chat.Chat[];
    return c.json({ chats: chats.map((row) => ({ ...row, handedOverTo: board.watch.successor(c.var.machine.id, row) })) });
  });

  api.post('/sessions', ctx.mutating('sessions'), async (c) => {
    const kind = query(c, 'kind');
    const cwd = query(c, 'cwd');
    const cursor = query(c, 'cursor');
    const refresh = query(c, 'refresh') === '1' || query(c, 'refresh') === 'true';
    if (!chatKinds().includes(kind)) throw badRequest('kind: an agent kind with a chat');
    c.var.audit.kind = kind;
    cwdParam(c, cwd);
    if (Buffer.byteLength(cursor) > MAX_CURSOR) throw badRequest('cursor: too long');
    // Listing them may run the agent (Codex, ACP agents); served through the
    // hub's bounded TTL + coalescing cache unless ?refresh=1 is requested.
    try {
      const res = await board.sessions(c.var.machine.id, {
        kind,
        cwd,
        cursor,
        refresh,
        signal: bounded(c, timing.sessionsMs),
      });
      if (!hidden) return c.json({ sessions: res.sessions, nextCursor: res.nextCursor });
      const mine = hidden.list(hiddenKey(c, kind));
      const sessions = mine.size
        ? res.sessions.map((s) => (mine.has(String((s as { sessionId?: unknown }).sessionId)) ? { ...s, hidden: true } : s))
        : res.sessions;
      return c.json({ sessions, nextCursor: res.nextCursor, hides: true });
    } catch (e) {
      throw failOf(e);
    }
  });

  // Hides one of the agent's sessions from the caller's list, or shows it
  // again: the hub's list alone, never the agent's files.
  const hideBody = z.object({ kind: z.string(), sessionId: z.string(), hidden: z.boolean() }).strict();
  api.post('/sessions/hide', ctx.mutating('sessions_hide'), async (c) => {
    if (!hidden) throw new Fail('not_found', 404, 'hidden sessions are not kept here');
    let b: z.output<typeof hideBody>;
    try {
      const r = hideBody.safeParse(JSON.parse(Buffer.from(await readBody(c.req.raw, 4 << 10)).toString('utf8')));
      if (!r.success) throw r.error;
      b = r.data;
    } catch {
      throw badRequest('the body: {kind, sessionId, hidden}');
    }
    if (!chatKinds().includes(b.kind)) throw badRequest('kind: an agent kind with a chat');
    if (!SESSION_ID.test(b.sessionId)) throw badRequest('sessionId: a session id');
    Object.assign(c.var.audit, { kind: b.kind, session: b.sessionId, hidden: b.hidden });
    hidden.set(hiddenKey(c, b.kind), b.sessionId, b.hidden);
    return c.json({ ok: true });
  });

  api.post('/new', ctx.mutating('new'), async (c) => {
    const shape = 'the body: {kind, cwd, resume?, import?, options?}';
    let b: z.output<typeof newBody>;
    try {
      const r = newBody.safeParse(JSON.parse(Buffer.from(await readBody(c.req.raw, MAX_BODY)).toString('utf8')));
      if (!r.success) throw r.error;
      b = r.data;
    } catch {
      throw badRequest(shape);
    }
    if (!chatKinds().includes(b.kind)) throw badRequest('kind: an agent kind with a chat');
    c.var.audit.kind = b.kind;
    if (!validCwd(b.cwd)) throw badRequest('cwd: a clean absolute path');
    if (b.resume && !SESSION_ID.test(b.resume)) throw badRequest('resume: a session id');
    if (b.import && !b.resume) throw badRequest('import needs a session to resume');
    const o = b.options;
    if (o && !validStartOptions(o)) throw badRequest('options: model, effort, a mode and models');
    const { env, vault } = await resolveWorkspaceEnv(c, b.workspace);
    c.var.audit.cwd = auditText(b.cwd);
    if (b.resume) Object.assign(c.var.audit, { resume: b.resume, import: b.import });
    if (o?.mode) c.var.audit.mode = o.mode;
    const options = o && {
      ...(o.model ? { model: o.model } : {}),
      ...(o.effort ? { effort: o.effort } : {}),
      ...(o.mode ? { mode: o.mode } : {}),
      ...(o.models?.length ? { models: o.models } : {}),
    };
    // A Claude Code chat runs on Anthropic's Agent SDK, which the machine
    // gets first: asked again although it failed lately, the user asking.
    try {
      await board.ensureSdk(c.var.machine.id, b.kind, bounded(c, timing.sdkMs), {
        retry: true,
        audit: (event, fields) => ctx.audit.log(c.var.who, event, fields),
      });
    } catch (e) {
      throw failOf(e);
    }
    const collab = collaborates(c, b.workspace);
    const managed = board.managedFor(c.var.machine.id, b.workspace);
    const res = await ask(
      c,
      {
        op: chat.Op.New,
        kind: b.kind,
        cwd: b.cwd,
        ...(b.resume ? { resume: b.resume } : {}),
        ...(b.import ? { import: true } : {}),
        ...(options ? { options } : {}),
        ...(env ? { env } : {}),
        ...(collab ? { collab: true } : {}),
        ...(b.workspace ? { workspaceId: b.workspace } : {}),
        managed,
      },
      { start: true, agent: true },
    );
    const id = res.chat?.id;
    if (typeof id !== 'string' || !chat.validChatID(id)) throw failOf(protocolError("the chat host's answer has no chat"));
    c.var.audit.chat = id;
    if (collab && collaborates(c, b.workspace)) registerCollab(c, b.workspace, res.chat!);
    return c.json({ chat: res.chat, ...(vault ? { vault } : {}) });
  });

  /** A request on a chat that answers nothing but OK. */
  const simple = (op: chat.Op) => async (c: Ctx) => {
    await ask(c, { op, chat: chatParam(c) }, { start: true });
    return c.json(OK);
  };
  api.post('/close', ctx.mutating('close'), simple(chat.Op.Close));
  api.delete('/chat', ctx.mutating('delete'), async (c) => {
    const id = chatParam(c);
    await ask(c, { op: chat.Op.Delete, chat: id }, { start: true });
    // A deleted chat's agent session and handover mark end with it.
    handoverState?.removeChat?.(c.var.machine.id, id);
    collabChats?.deleted(c.var.machine.id, id);
    return c.json(OK);
  });
  api.post('/archive', ctx.mutating('archive'), simple(chat.Op.Archive));
  api.post('/unarchive', ctx.mutating('unarchive'), simple(chat.Op.Unarchive));

  api.post('/seen', ctx.mutating('seen'), async (c) => {
    const id = chatParam(c);
    const text = query(c, 'seq');
    const seq = Number(text);
    if (!/^[0-9]+$/.test(text) || !Number.isSafeInteger(seq)) throw badRequest('seq: a sequence number');
    c.var.audit.seq = seq;
    await ask(c, { op: chat.Op.Seen, chat: id, ...(seq ? { seq } : {}) }, { start: true });
    return c.json(OK);
  });

  api.post('/handoff', ctx.mutating('handoff'), async (c) => {
    const id = chatParam(c);
    try {
      await board.handoff(c.var.machine.id, id, bounded(c, timing.handoffMs));
    } catch (e) {
      throw failOf(e);
    }
    return c.json(OK);
  });

  /** Asks the machine's chat host to trust the directory ?cwd=, or to take
   * its trust back (op), audited with the directory. */
  const folderTrust = (op: chat.Op) => async (c: Ctx) => {
    const cwd = cwdParam(c, query(c, 'cwd'));
    await ask(c, { op, cwd }, { start: true });
    return c.json(OK);
  };
  api.post('/trust', ctx.mutating('trust'), folderTrust(chat.Op.Trust));
  api.post('/untrust', ctx.mutating('untrust'), folderTrust(chat.Op.Untrust));

  const trusted = async (c: Ctx, start: boolean) => {
    const res = await ask(c, { op: chat.Op.Trusted }, { start });
    return c.json({ trusted: res.trusted ?? [] });
  };
  api.get('/trusted', (c) => trusted(c, false));
  api.post('/trusted', ctx.mutating('trusted'), (c) => trusted(c, true));

  api.post('/host/stop', ctx.meta({ operation: 'machines', subOp: 'host' }), ctx.mutating('host_stop'), async (c) => {
    await ask(c, { op: chat.Op.Shutdown }, { start: false });
    board.invalidateMachine(c.var.machine.id);
    return c.json(OK);
  });

  api.post('/host/restart', ctx.meta({ operation: 'machines', subOp: 'host' }), ctx.mutating('host_restart'), async (c) => {
    try {
      const result = await call(c.var.machine, chatProtocol, 'restart', {}, { signal: c.req.raw.signal });
      return c.json(result);
    } catch (e) {
      throw failOf(e);
    } finally {
      board.invalidateMachine(c.var.machine.id);
    }
  });

  /** Cached models for a provider kind (never starts host or probes agent). */
  api.get('/models', async (c) => {
    const kind = query(c, 'kind');
    if (!chatKinds().includes(kind)) throw badRequest('kind: an agent kind with a chat');
    const res = await ask(c, { op: chat.Op.Models, kind, refresh: false }, { start: false });
    return c.json({ models: res.models ?? [], ...(res.fetchedAt ? { fetchedAt: res.fetchedAt } : {}) });
  });

  /** Refreshes (or fetches) models for a provider kind, starting the host and
   * ensuring the Claude SDK if needed. Accepts JSON body or query params. */
  api.post('/models', ctx.mutating('models'), async (c) => {
    let b: z.output<typeof modelsBody> = { kind: '', cwd: '', refresh: undefined };
    const raw = Buffer.from(await readBody(c.req.raw, MAX_BODY))
      .toString('utf8')
      .trim();
    if (raw) {
      try {
        const r = modelsBody.safeParse(JSON.parse(raw));
        if (!r.success) throw r.error;
        b = r.data;
      } catch {
        throw badRequest('the body: {kind, cwd?, refresh?}');
      }
    }
    const kind = b.kind || query(c, 'kind');
    const cwd = b.cwd || query(c, 'cwd');
    const refresh = b.refresh ?? query(c, 'refresh') !== '0';
    if (!chatKinds().includes(kind)) throw badRequest('kind: an agent kind with a chat');
    if (cwd && !validCwd(cwd)) throw badRequest('cwd: a clean absolute path');
    c.var.audit.kind = kind;
    if (cwd) c.var.audit.cwd = auditText(cwd);
    c.var.audit.refresh = refresh;
    try {
      await board.ensureSdk(c.var.machine.id, kind, bounded(c, timing.sdkMs), {
        retry: true,
        audit: (event, fields) => ctx.audit.log(c.var.who, event, fields),
      });
    } catch (e) {
      throw failOf(e);
    }
    const res = await ask(
      c,
      { op: chat.Op.Models, kind, ...(cwd ? { cwd } : {}), refresh },
      { ms: timing.sessionsMs, start: true, agent: true },
    );
    return c.json({ models: res.models ?? [], ...(res.fetchedAt ? { fetchedAt: res.fetchedAt } : {}) });
  });

  /** Forks a chat (optionally up to upToSeq) into a new chat. */
  api.post('/fork', ctx.mutating('fork'), async (c) => {
    let b: z.output<typeof forkBody> = { chat: '', upToSeq: undefined, title: '', maxBytes: undefined, workspace: '', side: undefined };
    const raw = Buffer.from(await readBody(c.req.raw, MAX_BODY))
      .toString('utf8')
      .trim();
    if (raw) {
      try {
        const r = forkBody.safeParse(JSON.parse(raw));
        if (!r.success) throw r.error;
        b = r.data;
      } catch {
        throw badRequest('the body: {chat, upToSeq?, title?, workspace?, side?}');
      }
    }
    const id = b.chat || query(c, 'chat');
    if (!chat.validChatID(id)) throw badRequest("chat: a chat's id");
    const upToSeq = b.upToSeq ?? undefined;
    const maxBytes = b.maxBytes ?? undefined;
    const title = b.title ? b.title.trim() : '';
    if (title && Buffer.byteLength(title) > 512) throw badRequest('title: too long');
    const effectiveWs = workspaceFor(c.var.machine.id, id, b.workspace);
    const { env, vault } = await resolveWorkspaceEnv(c, effectiveWs);
    c.var.audit.chat = id;
    const side = b.side === true;
    if (upToSeq && !side) c.var.audit.upToSeq = upToSeq;
    if (side) c.var.audit.side = true;
    let kind = board.watch.snapshot().machines[c.var.machine.id]?.states.find((s) => s.id === id)?.kind;
    if (!kind) {
      try {
        const listed = await ask(c, { op: chat.Op.Chats }, { start: false });
        const chats = (listed.chats ?? []) as unknown as chat.Chat[];
        kind = chats.find((ch) => ch.id === id)?.kind;
      } catch {
        // Host not running or unreachable; Op.Fork below will start/report it.
      }
    }
    if (kind) {
      try {
        await board.ensureSdk(c.var.machine.id, kind, bounded(c, timing.sdkMs), {
          retry: true,
          audit: (event, fields) => ctx.audit.log(c.var.who, event, fields),
        });
      } catch (e) {
        throw failOf(e);
      }
    }
    if (workspaceFor(c.var.machine.id, id, b.workspace) !== effectiveWs) throw new Fail('workspace_unreachable', 409);
    const collab = collaborates(c, effectiveWs);
    const managed = board.managedFor(c.var.machine.id, effectiveWs);
    const res = await ask(
      c,
      {
        op: chat.Op.Fork,
        chat: id,
        ...(upToSeq && !side ? { upToSeq } : {}),
        ...(side ? { side: true } : {}),
        ...(title ? { title } : {}),
        ...(maxBytes !== undefined ? { maxBytes } : {}),
        ...(env ? { env } : {}),
        ...(collab ? { collab: true } : {}),
        ...(effectiveWs ? { workspaceId: effectiveWs } : {}),
        managed,
      },
      { ms: timing.sessionsMs, start: true, agent: true },
    );
    const newId = res.chat?.id;
    if (typeof newId !== 'string' || !chat.validChatID(newId)) throw failOf(protocolError("the chat host's answer has no chat"));
    c.var.audit.forked_chat = newId;
    if (collab && collaborates(c, effectiveWs)) registerCollab(c, effectiveWs, res.chat!);
    return c.json({ chat: res.chat, ...(vault ? { vault } : {}) });
  });

  /** Exports conversation context from a chat and creates a new chat of targetKind. */
  api.post('/switch', ctx.mutating('switch'), async (c) => {
    let b: z.output<typeof switchBody>;
    try {
      const r = switchBody.safeParse(JSON.parse(Buffer.from(await readBody(c.req.raw, MAX_BODY)).toString('utf8')));
      if (!r.success) throw r.error;
      b = r.data;
    } catch {
      throw badRequest('the body: {chat, targetKind, options?, upToSeq?, workspace?}');
    }
    if (!chat.validChatID(b.chat)) throw badRequest("chat: a chat's id");
    if (!chatKinds().includes(b.targetKind)) throw badRequest('targetKind: an agent kind with a chat');
    const o = b.options;
    if (o && !validStartOptions(o)) throw badRequest('options: model, effort, a mode and models');
    const machine = c.var.machine.id;
    const checkSource = () => {
      collabChats?.checkSupersede?.(c, machine, b.chat);
      if (board.o.isReadOnly(machine, b.chat)) throw new Fail('already_superseded', 409, 'chat already handed over');
    };
    if (b.handover && !handoverState) throw new Fail('handover_unconfirmed', 503, 'handover store unavailable');
    const release = b.handover ? handoverState!.begin(machine, b.chat, checkSource) : undefined;
    try {
      const sourceWorkspace = collabChats?.workspaceOf?.(machine, b.chat);
      const effectiveWs = workspaceFor(machine, b.chat, b.workspace);
      const collab = collaborates(c, effectiveWs);
      const transferSession = collabChats?.workspaceOf ? sourceWorkspace !== undefined : collab && !!collabChats?.supersede;
      const confirmSession = collabChats?.supersededBy?.bind(collabChats);
      if (b.handover && transferSession && !confirmSession) throw new Fail('handover_unconfirmed', 503, 'no collaboration handover reader');
      const checkTarget = () => {
        if (b.handover) checkSource();
        if (
          sourceWorkspace !== collabChats?.workspaceOf?.(machine, b.chat) ||
          effectiveWs !== workspaceFor(machine, b.chat, b.workspace) ||
          collab !== collaborates(c, effectiveWs) ||
          (b.handover && transferSession && (!collab || !collabChats?.supersede))
        ) {
          throw new Fail('workspace_unreachable', 409, 'handover workspace is unavailable');
        }
      };
      checkTarget();
      const { env, vault } = await resolveWorkspaceEnv(c, effectiveWs);
      checkTarget();
      c.var.audit.chat = b.chat;
      c.var.audit.targetKind = b.targetKind;
      if (b.handover) c.var.audit.handover = true;
      if (b.upToSeq) c.var.audit.upToSeq = b.upToSeq;
      if (o?.mode) c.var.audit.mode = o.mode;
      const options = o && {
        ...(o.model ? { model: o.model } : {}),
        ...(o.effort ? { effort: o.effort } : {}),
        ...(o.mode ? { mode: o.mode } : {}),
        ...(o.models?.length ? { models: o.models } : {}),
      };
      try {
        await board.ensureSdk(c.var.machine.id, b.targetKind, bounded(c, timing.sdkMs), {
          retry: true,
          audit: (event, fields) => ctx.audit.log(c.var.who, event, fields),
        });
      } catch (e) {
        throw failOf(e);
      }
      checkTarget();
      const managed = board.managedFor(c.var.machine.id, effectiveWs);
      const res = await ask(
        c,
        {
          op: chat.Op.Switch,
          chat: b.chat,
          targetKind: b.targetKind,
          ...(b.upToSeq ? { upToSeq: b.upToSeq } : {}),
          ...(b.maxBytes != null ? { maxBytes: b.maxBytes } : {}),
          ...(options ? { options } : {}),
          ...(env ? { env } : {}),
          ...(collab ? { collab: true } : {}),
          ...(effectiveWs ? { workspaceId: effectiveWs } : {}),
          managed,
        },
        { ms: timing.sessionsMs, start: true, agent: true },
      );
      const newId = res.chat?.id;
      if (typeof newId !== 'string' || !chat.validChatID(newId)) throw failOf(protocolError("the chat host's answer has no chat"));
      c.var.audit.switched_chat = newId;
      if (newId === b.chat) throw failOf(protocolError('the successor is the source chat'));
      let handover;
      if (b.handover) {
        const made = res.chat!;
        handover = await commitHandover({
          source: b.chat,
          successor: newId,
          check: checkTarget,
          register: collab ? () => registerCollab(c, effectiveWs, made, true) : undefined,
          close: async () => {
            await ask(c, { op: chat.Op.Close, chat: b.chat }, { start: false });
          },
          commit: () => {
            if (!transferSession) {
              handoverState!.markHandedOver(machine, b.chat, newId);
              return;
            }
            const sup = collabChats!.supersede!(machine, effectiveWs, b.chat, {
              id: newId,
              kind: typeof made.kind === 'string' ? made.kind : b.targetKind,
              cwd: typeof made.cwd === 'string' ? made.cwd : '',
            });
            if (!sup) throw new Fail('session_not_found', 409, 'collaboration handover did not commit');
            return sup;
          },
          confirmedBy: () => (transferSession ? confirmSession!(machine, b.chat) : handoverState!.confirmedBy(machine, b.chat)),
          unregister: collab ? () => collabChats!.deleted(machine, newId) : undefined,
          discard: async () => {
            await board.request(
              machine,
              { op: chat.Op.Delete, chat: newId },
              { start: false, agent: false, signal: AbortSignal.timeout(timing.shortMs) },
            );
          },
          log: ctx.logger,
        });
        if (!transferSession) {
          try {
            board.watch.handedOver(machine, b.chat);
          } catch (error) {
            ctx.logger(`chat: failed to publish committed handover: ${error}`);
          }
        }
      } else {
        checkTarget();
        if (collab) registerCollab(c, effectiveWs, res.chat!);
      }
      return c.json({ chat: res.chat, ...(vault ? { vault } : {}), ...(handover ? { handover } : {}) });
    } finally {
      release?.();
    }
  });

  /** Lets a chat made while its workspace's Collaboration MCP was off
   * collaborate (docs/features/47-agent-collab.md): in a workspace whose
   * switch is on now. The chat host
   * keeps it with the chat and starts its agent again with the
   * collaboration server if it runs (chatproto Op.Collab; restarted), and
   * the chat is registered as the agent session of its id. A chat host of
   * an earlier build cannot (409 chat_host_outdated). */
  api.post('/collab', ctx.meta({ operation: 'collab', subOp: 'collab' }), ctx.mutating('collab'), async (c) => {
    let b: z.output<typeof collabBody>;
    try {
      const r = collabBody.safeParse(JSON.parse(Buffer.from(await readBody(c.req.raw, MAX_BODY)).toString('utf8')));
      if (!r.success) throw r.error;
      b = r.data;
    } catch {
      throw badRequest('the body: {chat, workspace}');
    }
    if (!chat.validChatID(b.chat)) throw badRequest("chat: a chat's id");
    if (!b.workspace || Buffer.byteLength(b.workspace) > 128 || /[\x00-\x1f\x7f]/.test(b.workspace))
      throw badRequest('workspace: a workspace id');
    c.var.audit.chat = b.chat;
    c.var.audit.workspace = b.workspace;
    if (!collabChats?.enabled(c.var.machine.id, b.workspace))
      throw new Fail('collab_mcp_disabled', 409, "the workspace's Collaboration MCP is off");
    const managed = board.managedFor(c.var.machine.id, b.workspace);
    let res: Awaited<ReturnType<typeof ask>>;
    try {
      res = await ask(c, { op: chat.Op.Collab, chat: b.chat, workspaceId: b.workspace, managed }, { start: true });
    } catch (e) {
      // A host of an earlier build knows no such op.
      if (e instanceof Fail && e.code === chat.Code.BadRequest)
        throw new Fail('chat_host_outdated', 409, "the machine's chat host is of an earlier build");
      throw e;
    }
    const made = res.chat;
    if (!made || made.id !== b.chat) throw failOf(protocolError("the chat host's answer has no chat"));
    board.requireWritable(c.var.machine.id, b.chat);
    collabChats.started(c, {
      machine: c.var.machine.id,
      workspace: b.workspace,
      id: b.chat,
      kind: typeof made.kind === 'string' ? made.kind : '',
      cwd: typeof made.cwd === 'string' ? made.cwd : '',
    });
    c.var.audit.collab = true;
    c.var.audit.restarted = res.restarted === true;
    return c.json({ chat: made, restarted: res.restarted === true });
  });

  /** Exports a chat's conversation as a bounded Markdown digest (default) or
   * lossless raw JSON (?format=json). Optional ?maxBytes= sets the Markdown
   * byte budget (2 KiB – 512 KiB). */
  api.get('/export', async (c) => {
    const id = chatParam(c);
    const rawSeq = query(c, 'upToSeq');
    let upToSeq: number | undefined;
    if (rawSeq !== '') {
      const n = Number(rawSeq);
      if (!/^[1-9][0-9]*$/.test(rawSeq) || !Number.isSafeInteger(n)) throw badRequest('upToSeq: a positive sequence number');
      upToSeq = n;
    }
    const rawFormat = query(c, 'format');
    if (rawFormat !== '' && rawFormat !== 'markdown' && rawFormat !== 'json') {
      throw badRequest('format: markdown or json');
    }
    const format = rawFormat === 'json' ? 'json' : undefined;
    const rawMax = query(c, 'maxBytes');
    let maxBytes: number | undefined;
    if (rawMax !== '') {
      const n = Number(rawMax);
      if (!/^[1-9][0-9]*$/.test(rawMax) || !Number.isSafeInteger(n) || n < 2048 || n > 512 * 1024) {
        throw badRequest('maxBytes: an integer between 2048 and 524288');
      }
      maxBytes = n;
    }
    const res = await ask(
      c,
      {
        op: chat.Op.Export,
        chat: id,
        ...(upToSeq ? { upToSeq } : {}),
        ...(format ? { format } : {}),
        ...(maxBytes !== undefined ? { maxBytes } : {}),
      },
      { start: false },
    );
    if (format === 'json') return c.json({ format, data: res.data ?? null });
    return c.json({ markdown: res.markdown ?? '' });
  });

  /** Reads one page of stored events of a chat before ?before= or after ?after=
   * (on-demand history paging for windowed chat loading). Never starts the host. */
  api.get('/events', async (c) => {
    const id = chatParam(c);
    const rawBefore = query(c, 'before');
    const rawAfter = query(c, 'after');
    if ((rawBefore === '' && rawAfter === '') || (rawBefore !== '' && rawAfter !== '')) {
      throw badRequest('specify exactly one of before or after');
    }
    let before: number | undefined;
    if (rawBefore !== '') {
      const n = Number(rawBefore);
      if (!/^[1-9][0-9]*$/.test(rawBefore) || !Number.isSafeInteger(n)) throw badRequest('before: a positive sequence number');
      before = n;
    }
    let after: number | undefined;
    if (rawAfter !== '') {
      const n = Number(rawAfter);
      if (!/^(0|[1-9][0-9]*)$/.test(rawAfter) || !Number.isSafeInteger(n)) throw badRequest('after: a non-negative sequence number');
      after = n;
    }
    const rawLimit = query(c, 'limit');
    let limit: number | undefined;
    if (rawLimit !== '') {
      const n = Number(rawLimit);
      if (!/^[1-9][0-9]*$/.test(rawLimit) || !Number.isSafeInteger(n) || n < 1 || n > chat.MAX_EVENTS_LIMIT) {
        throw badRequest(`limit: an integer between 1 and ${chat.MAX_EVENTS_LIMIT}`);
      }
      limit = n;
    }
    const res = await ask(
      c,
      {
        op: chat.Op.Events,
        chat: id,
        ...(before !== undefined ? { before } : {}),
        ...(after !== undefined ? { after } : {}),
        ...(limit !== undefined ? { limit } : {}),
      },
      { start: false },
    );
    return c.json({
      events: res.events ?? [],
      first: res.first ?? 0,
      last: res.last ?? 0,
      hasEarlier: res.hasEarlier === true,
      hasLater: res.hasLater === true,
    });
  });

  ctx.api.get('/hosts', ctx.meta({ operation: 'machines', subOp: 'hosts' }), async (c) => {
    const hosts = await overviews(board, c.req.raw.signal, timing.overviewMs, { refresh: query(c, 'refresh') === '1' });
    return c.json({ hosts: hosts.map((host) => ({ ...host, running: host.status === 'running' })) });
  });
  ctx.api.get('/states', (c) => c.json(board.watch.snapshot()));
  ctx.api.get('/ws', ctx.meta({ kind: 'ws' }), (c) => {
    if (!c.env.upgrade) throw new Fail('upgrade_required', 426);
    const { who, client, deviceClass } = c.var;
    const deviceId = c.env.deviceId;
    return c.env.upgrade((ch) => board.connectPage(ch, { who, client, deviceClass, deviceId }), { compress: true });
  });
}
