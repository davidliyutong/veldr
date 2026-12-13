// Terminal MCP tools: list_terminal, read_terminal, send_text, send_keys, wait_for, run_in_pane, close_terminal.
import { Fail } from '#kernel/fail.ts';
import type { Level } from '#kernel/access/types.ts';
import { type CollabSession, type TerminalInfo, type TrackedObject, validCollabId, workspaceKey } from '../types.ts';
import { assertSameUserPool } from './approvals.ts';
import { clampWaitMs, encodeTerminalKeys, sleepAbortable, validCleanPosixPath, type ServiceContext } from './types.ts';

async function resolveTargetTerminal(
  ctx: ServiceContext,
  session: CollabSession,
  args: Record<string, unknown>,
  requiredLevel: Level,
  signal?: AbortSignal,
): Promise<{ nodeId: string; terminalId: string; workspaceId: string; tracked?: TrackedObject }> {
  const nodeId = typeof args.nodeId === 'string' && args.nodeId ? args.nodeId : session.nodeId;
  const terminalId = typeof args.terminalId === 'string' ? args.terminalId : '';
  if (!validCollabId(nodeId)) throw new Fail('invalid_node', 400, 'invalid nodeId');
  if (!terminalId || terminalId.length > 128 || /[\x00-\x1f\x7f/]/.test(terminalId)) {
    throw new Fail('invalid_terminal', 400, 'invalid terminalId');
  }
  if (typeof args.workspaceId === 'string' && args.workspaceId) {
    if (!validCollabId(args.workspaceId)) throw new Fail('invalid_workspace', 400, 'invalid workspaceId');
    assertSameUserPool(ctx, session, nodeId, args.workspaceId);
  }
  if (!ctx.authorizeNode(session, nodeId, 'terminal', undefined, requiredLevel)) {
    throw new Fail('forbidden', 403, `user '${session.ownerUser}' lacks '${requiredLevel}' permission for 'terminal' on node ${nodeId}`);
  }
  const storeObj = ctx.store.getObject(terminalId);
  const rawTracked = storeObj?.objectKind === 'terminal' ? storeObj : undefined;
  const liveList = ctx.terminals ? await ctx.terminals.list(nodeId, signal) : [];
  const live = liveList.find((t) => t.terminalId === terminalId);

  // Reject node mismatch when the terminal is bound to another node and is not a
  // distinct live terminal on the requested node.
  if (rawTracked && rawTracked.nodeId !== nodeId && !live) {
    throw new Fail('terminal_node_mismatch', 403, 'terminal belongs to a different node');
  }
  const tracked = rawTracked && rawTracked.nodeId === nodeId ? rawTracked : undefined;
  const liveWorkspaceId = typeof live?.workspaceId === 'string' && live.workspaceId ? live.workspaceId : undefined;
  // A user's terminal is in the workspace whose tab holds it; one in no tab
  // (shown nowhere) is in none, never the caller's.
  if (live && !tracked && !liveWorkspaceId) throw new Fail('not_found', 404, 'terminal is in no workspace');
  const workspaceId =
    tracked?.workspaceId ??
    liveWorkspaceId ??
    (typeof args.workspaceId === 'string' && args.workspaceId ? args.workspaceId : session.workspaceId);
  if (!validCollabId(workspaceId)) throw new Fail('invalid_workspace', 400, 'invalid workspaceId');

  // Merge tracked store metadata and live terminal labels so protected/owner/workspace
  // checks always apply even to untracked user terminals.
  let targetObject: TrackedObject | undefined = tracked;
  if (tracked && live) {
    const ref = ctx.store.verifyWorkspace({ nodeId, workspaceId });
    targetObject = {
      ...tracked,
      workspaceId: ref.workspaceId,
      workspaceKey: workspaceKey(ref),
      owner: tracked.owner ?? live.owner ?? 'user',
      protected: Boolean(tracked.protected || live.protected),
    };
  } else if (!tracked && live) {
    const ref = ctx.store.verifyWorkspace({ nodeId, workspaceId });
    targetObject = {
      objectId: terminalId,
      objectKind: 'terminal',
      hubId: ref.hubId,
      nodeId: ref.nodeId,
      workspaceId: ref.workspaceId,
      workspaceKey: workspaceKey(ref),
      owner: live.owner ?? 'user',
      protected: Boolean(live.protected),
      metadata: {},
      createdAt: 0,
    };
  }

  return { nodeId, terminalId, workspaceId, tracked: targetObject };
}

export async function toolListTerminal(ctx: ServiceContext, session: CollabSession, args: Record<string, unknown>, signal: AbortSignal) {
  const nodeId = typeof args.nodeId === 'string' && args.nodeId ? args.nodeId : session.nodeId;
  const workspaceId = typeof args.workspaceId === 'string' && args.workspaceId ? args.workspaceId : session.workspaceId;
  await ctx.enforcePolicy({
    session,
    targetNodeId: nodeId,
    targetWorkspaceId: workspaceId,
    objectId: `node:${nodeId}/ws:${workspaceId}`,
    objectKind: 'terminal',
    action: 'list_terminal',
    operation: 'terminal',
    requiredLevel: 'view',
    signal,
  });
  const raw: TerminalInfo[] = ctx.terminals ? await ctx.terminals.list(nodeId, signal) : [];
  const trackedById = new Map(ctx.store.listObjects({ nodeId, objectKind: 'terminal' }).map((o) => [o.objectId, o]));
  const terminals = raw
    .map((t) => {
      const obj = trackedById.get(t.terminalId);
      return {
        ...t,
        workspaceId: obj?.workspaceId ?? t.workspaceId,
        owner: obj?.owner ?? t.owner ?? 'user',
        protected: Boolean(obj?.protected || t.protected),
      };
    })
    .filter((t) => t.workspaceId === workspaceId);
  return { nodeId, workspaceId, terminals };
}

export async function toolReadTerminal(
  ctx: ServiceContext,
  session: CollabSession,
  args: Record<string, unknown>,
  approvalId: string | undefined,
  signal: AbortSignal,
) {
  const { nodeId, terminalId, workspaceId, tracked } = await resolveTargetTerminal(ctx, session, args, 'view', signal);
  await ctx.enforcePolicy({
    session,
    targetNodeId: nodeId,
    targetWorkspaceId: workspaceId,
    objectId: terminalId,
    objectKind: 'terminal',
    action: 'read_terminal',
    operation: 'terminal',
    requiredLevel: 'view',
    targetObject: tracked,
    approvalId,
    detail: { terminalId },
    signal,
  });
  if (!ctx.terminals) throw new Fail('terminals_unavailable', 503, 'terminal bridge unavailable');
  // ALWAYS pass lines: 0 per AGENTS.md and PLAN.md §9.3 so background reads
  // never scroll alternate-screen programs.
  const res = await ctx.terminals.readScreen(nodeId, terminalId, { lines: 0, signal });
  return { nodeId, terminalId, lines: 0, text: res.text };
}

export async function toolSendText(
  ctx: ServiceContext,
  session: CollabSession,
  args: Record<string, unknown>,
  approvalId: string | undefined,
  signal: AbortSignal,
) {
  const text = typeof args.text === 'string' ? args.text : '';
  if (!text) throw new Fail('invalid_params', 400, 'send_text requires non-empty text');
  if (Buffer.byteLength(text, 'utf8') > 64 * 1024) throw new Fail('text_too_large', 413, 'text exceeds 64 KiB');
  const { nodeId, terminalId, workspaceId, tracked } = await resolveTargetTerminal(ctx, session, args, 'operate', signal);
  await ctx.enforcePolicy({
    session,
    targetNodeId: nodeId,
    targetWorkspaceId: workspaceId,
    objectId: terminalId,
    objectKind: 'terminal',
    action: 'send_text',
    operation: 'terminal',
    requiredLevel: 'operate',
    targetObject: tracked,
    approvalId,
    detail: { terminalId, bytes: Buffer.byteLength(text, 'utf8') },
    signal,
  });
  if (!ctx.terminals) throw new Fail('terminals_unavailable', 503, 'terminal bridge unavailable');
  await ctx.terminals.sendText(nodeId, terminalId, text, signal);
  return { ok: true, nodeId, terminalId, bytes: Buffer.byteLength(text, 'utf8') };
}

export async function toolSendKeys(
  ctx: ServiceContext,
  session: CollabSession,
  args: Record<string, unknown>,
  approvalId: string | undefined,
  signal: AbortSignal,
) {
  const keys = Array.isArray(args.keys) ? args.keys : typeof args.keys === 'string' ? [args.keys] : [];
  if (keys.length === 0 || keys.length > 64 || !keys.every((k) => typeof k === 'string')) {
    throw new Fail('invalid_params', 400, 'send_keys requires 1-64 key strings');
  }
  const encoded = encodeTerminalKeys(keys as string[]);
  const { nodeId, terminalId, workspaceId, tracked } = await resolveTargetTerminal(ctx, session, args, 'operate', signal);
  await ctx.enforcePolicy({
    session,
    targetNodeId: nodeId,
    targetWorkspaceId: workspaceId,
    objectId: terminalId,
    objectKind: 'terminal',
    action: 'send_keys',
    operation: 'terminal',
    requiredLevel: 'operate',
    targetObject: tracked,
    approvalId,
    detail: { terminalId, keys },
    signal,
  });
  if (!ctx.terminals) throw new Fail('terminals_unavailable', 503, 'terminal bridge unavailable');
  await ctx.terminals.sendKeys(nodeId, terminalId, encoded, signal);
  return { ok: true, nodeId, terminalId, sentKeys: keys.length };
}

export async function toolWaitFor(
  ctx: ServiceContext,
  session: CollabSession,
  args: Record<string, unknown>,
  approvalId: string | undefined,
  signal: AbortSignal,
) {
  const pattern = typeof args.pattern === 'string' ? args.pattern : '';
  if (!pattern || pattern.length > 512) throw new Fail('invalid_params', 400, 'wait_for requires pattern (1-512 chars)');
  const useRegex = args.regex === true;
  let re: RegExp | undefined;
  if (useRegex) {
    try {
      re = new RegExp(pattern);
    } catch {
      throw new Fail('bad_regex', 400, 'invalid regex pattern');
    }
  }
  const timeoutMs = clampWaitMs(typeof args.timeoutSec === 'number' ? args.timeoutSec : undefined, ctx.defaultWaitSeconds());
  const { nodeId, terminalId, workspaceId, tracked } = await resolveTargetTerminal(ctx, session, args, 'view', signal);
  await ctx.enforcePolicy({
    session,
    targetNodeId: nodeId,
    targetWorkspaceId: workspaceId,
    objectId: terminalId,
    objectKind: 'terminal',
    action: 'wait_for',
    operation: 'terminal',
    requiredLevel: 'view',
    targetObject: tracked,
    approvalId,
    detail: { terminalId, timeoutMs },
    signal,
  });
  if (!ctx.terminals) throw new Fail('terminals_unavailable', 503, 'terminal bridge unavailable');

  const started = ctx.now();
  const deadline = started + timeoutMs;
  let lastText = '';
  while (true) {
    if (signal.aborted || !ctx.isWorkspaceMcpEnabled(session.nodeId, session.workspaceId)) {
      throw new Fail('collab_mcp_disabled', 403, 'wait_for cancelled');
    }
    // Always lines: 0!
    const res = await ctx.terminals.readScreen(nodeId, terminalId, { lines: 0, signal });
    lastText = res.text;
    const matched = re ? re.test(lastText) : lastText.includes(pattern);
    if (matched) {
      return { matched: true, nodeId, terminalId, text: lastText, elapsedMs: ctx.now() - started };
    }
    const remaining = deadline - ctx.now();
    if (remaining <= 0) {
      return { matched: false, nodeId, terminalId, text: lastText, elapsedMs: ctx.now() - started };
    }
    await sleepAbortable(Math.min(ctx.pollIntervalMs, remaining), signal);
  }
}

export async function toolRunInPane(
  ctx: ServiceContext,
  session: CollabSession,
  args: Record<string, unknown>,
  approvalId: string | undefined,
  signal: AbortSignal,
) {
  const nodeId = typeof args.nodeId === 'string' && args.nodeId ? args.nodeId : session.nodeId;
  const workspaceId = typeof args.workspaceId === 'string' && args.workspaceId ? args.workspaceId : session.workspaceId;
  const command = typeof args.command === 'string' ? args.command : undefined;
  const cwd = typeof args.cwd === 'string' ? args.cwd : session.cwd;
  const focus = args.focus === true;
  if (cwd && !validCleanPosixPath(cwd)) throw new Fail('invalid_path', 400, 'cwd must be a clean absolute POSIX path');
  const objectId = `pane:${nodeId}/${workspaceId}`;

  await ctx.enforcePolicy({
    session,
    targetNodeId: nodeId,
    targetWorkspaceId: workspaceId,
    objectId,
    objectKind: 'terminal',
    action: 'run_in_pane',
    operation: 'terminal',
    requiredLevel: 'operate',
    changesFocus: focus,
    approvalId,
    detail: { nodeId, workspaceId, command, focus },
    signal,
  });
  if (!ctx.terminals) throw new Fail('terminals_unavailable', 503, 'terminal bridge unavailable');
  const created = await ctx.terminals.spawn(nodeId, {
    command,
    cwd,
    workspaceId,
    label: typeof args.label === 'string' ? args.label.slice(0, 64) : undefined,
    signal,
  });
  // Bind created terminal to target workspace as agent-owned (§9.2).
  const bound = ctx.store.bindObject({
    objectId: created.terminalId,
    objectKind: 'terminal',
    nodeId,
    workspaceId,
    owner: 'agent',
    createdBySession: session.sessionId,
    protected: false,
    metadata: { cwd, ...(command ? { command } : {}) },
  });
  // Every terminal run is shown in a tab of its workspace; focus (which the
  // user confirmed) also selects it.
  ctx.openings.add({ action: 'open_terminal', nodeId, workspaceId, terminalId: created.terminalId, ownerUser: session.ownerUser, focus });
  return {
    terminalId: created.terminalId,
    nodeId,
    workspaceId,
    workspaceKey: bound.workspaceKey,
    owner: bound.owner,
  };
}

export async function toolCloseTerminal(
  ctx: ServiceContext,
  session: CollabSession,
  args: Record<string, unknown>,
  approvalId: string | undefined,
  signal: AbortSignal,
) {
  const { nodeId, terminalId, workspaceId, tracked } = await resolveTargetTerminal(ctx, session, args, 'operate', signal);
  await ctx.enforcePolicy({
    session,
    targetNodeId: nodeId,
    targetWorkspaceId: workspaceId,
    objectId: terminalId,
    objectKind: 'terminal',
    action: 'close_terminal',
    operation: 'terminal',
    requiredLevel: 'operate',
    targetObject: tracked,
    closingTerminal: true,
    approvalId,
    detail: { terminalId, owner: tracked?.owner ?? 'user' },
    signal,
  });
  if (!ctx.terminals) throw new Fail('terminals_unavailable', 503, 'terminal bridge unavailable');
  await ctx.terminals.close(nodeId, terminalId, signal);
  const existing = ctx.store.getObject(terminalId);
  if (existing && existing.nodeId === nodeId) ctx.store.removeObject(terminalId);
  return { ok: true, nodeId, terminalId };
}
