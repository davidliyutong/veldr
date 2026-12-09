// Browser view lifecycle, user takeover tracking, and browser MCP tools:
// open_browser, list_browser, read_browser, browser_act, browser_takeover_status.
import { randomBytes } from 'node:crypto';
import { Fail } from '#kernel/fail.ts';
import { isSafeBrowserAutomationUrl, sanitizeBrowserCdpResult, sanitizeBrowserReadResult, sanitizeBrowserUrl } from '../browser.ts';
import {
  BROWSER_CDP_ACTIONS,
  type BrowserCaller,
  type BrowserCdpAction,
  type BrowserTakeoverEvent,
  type BrowserTakeoverStatus,
  type CollabSession,
  validBrowserViewId,
} from '../types.ts';
import type { ServiceContext } from './types.ts';

/** Tracks active browser automation ops and user-taken-over views for CollabService. */
export class BrowserAutomationRuntime {
  /** Active in-flight P9 browser automation calls per viewId so user takeover aborts them immediately. */
  private readonly activeBrowserOps = new Map<string, Set<AbortController>>();
  /** Browser views locked out by user takeover until explicitly re-authorized. */
  private readonly takenOverViews = new Map<string, { reason?: 'user_input' | 'explicit' | 'devtools'; at: number }>();
  private readonly ctx: ServiceContext;
  private readonly unsubTakeover?: () => void;

  constructor(ctx: ServiceContext) {
    this.ctx = ctx;
    this.unsubTakeover = ctx.browserCdp.onTakeoverEvent?.((ev) => this.handleTakeoverEvent(ev));
  }

  /** The views the user took over, which agents drive no more until the
   * user gives them back (the pages' snapshot). */
  takeovers(): { viewId: string; reason?: string; at: number }[] {
    return [...this.takenOverViews].map(([viewId, t]) => ({ viewId, ...t }));
  }

  /** Handles takeover/reauthorize/close events pushed from Desktop over stdio or hublink. */
  handleTakeoverEvent(ev: BrowserTakeoverEvent): void {
    if (!ev || typeof ev.viewId !== 'string' || !ev.viewId) return;
    if (ev.kind === 'user_takeover') {
      const reason = ev.reason === 'user_input' || ev.reason === 'explicit' || ev.reason === 'devtools' ? ev.reason : 'user_input';
      this.takenOverViews.set(ev.viewId, { reason, at: ev.at || this.ctx.now() });
      this.ctx.approvals.cancelObject(ev.viewId, 'browser_act:');
      const ops = this.activeBrowserOps.get(ev.viewId);
      if (ops) {
        for (const ac of [...ops]) ac.abort(new Fail('user_takeover', 409, 'user took control of browser view'));
        this.activeBrowserOps.delete(ev.viewId);
      }
      this.ctx.emit({ kind: 'browser_takeover', viewId: ev.viewId, takenOver: true, reason, at: ev.at || this.ctx.now() });
      return;
    }
    if (ev.kind === 'takeover_cleared') {
      this.takenOverViews.delete(ev.viewId);
      this.ctx.emit({ kind: 'browser_takeover', viewId: ev.viewId, takenOver: false, reason: 'reauthorized', at: this.ctx.now() });
      return;
    }
    if (ev.kind === 'view_closed') {
      this.takenOverViews.delete(ev.viewId);
      this.ctx.approvals.cancelObject(ev.viewId, 'browser_act:');
      const ops = this.activeBrowserOps.get(ev.viewId);
      if (ops) {
        for (const ac of [...ops]) ac.abort(new Fail('not_found', 404, 'browser view was closed'));
        this.activeBrowserOps.delete(ev.viewId);
      }
      this.ctx.emit({ kind: 'browser_view_closed', viewId: ev.viewId, at: ev.at || this.ctx.now() });
    }
  }

  /** Explicit user takeover of a browser view (aborts in-flight CDP ops, detaches debugger, locks view). */
  async takeOverView(viewId: string, caller: BrowserCaller, signal?: AbortSignal): Promise<BrowserTakeoverStatus> {
    if (!viewId || !validBrowserViewId(viewId)) throw new Fail('invalid_view', 400, 'invalid viewId');
    const at = this.ctx.now();
    this.takenOverViews.set(viewId, { reason: 'explicit', at });
    this.ctx.approvals.cancelObject(viewId, 'browser_act:');
    const ops = this.activeBrowserOps.get(viewId);
    if (ops) {
      for (const ac of [...ops]) ac.abort(new Fail('user_takeover', 409, 'user took control of browser view'));
      this.activeBrowserOps.delete(viewId);
    }
    this.ctx.emit({ kind: 'browser_takeover', viewId, takenOver: true, reason: 'explicit', at });
    const res = await this.ctx.browserCdp.takeOver(viewId, { ...caller, reason: 'explicit', signal });
    return {
      ...res,
      viewId,
      takenOver: true,
      reason: res.reason ?? 'explicit',
      takenOverAt: res.takenOverAt ?? at,
    };
  }

  /** Explicit user re-authorization unlocking agent browser automation on `viewId`. */
  async reauthorizeView(viewId: string, caller: BrowserCaller, signal?: AbortSignal): Promise<BrowserTakeoverStatus> {
    if (!viewId || !validBrowserViewId(viewId)) throw new Fail('invalid_view', 400, 'invalid viewId');
    const res = await this.ctx.browserCdp.reauthorize(viewId, { ...caller, signal });
    if (res.status === 'ok' && !res.takenOver) {
      this.takenOverViews.delete(viewId);
      this.ctx.emit({ kind: 'browser_takeover', viewId, takenOver: false, reason: 'reauthorized', at: this.ctx.now() });
      return { ...res, viewId, takenOver: false };
    }
    const existing = this.takenOverViews.get(viewId);
    const takenOver = Boolean(res.takenOver || existing);
    const reason = res.reason ?? existing?.reason;
    const takenOverAt = res.takenOverAt ?? existing?.at;
    return {
      ...res,
      viewId,
      takenOver,
      ...(reason ? { reason } : {}),
      ...(takenOverAt !== undefined ? { takenOverAt } : {}),
    };
  }

  /** Queries current takeover status of `viewId` from desktop and backend cache. */
  async getTakeoverStatus(viewId: string, caller: BrowserCaller, signal?: AbortSignal): Promise<BrowserTakeoverStatus> {
    if (!viewId || !validBrowserViewId(viewId)) throw new Fail('invalid_view', 400, 'invalid viewId');
    const remote = await this.ctx.browserCdp.takeoverStatus(viewId, { ...caller, signal });
    const local = this.takenOverViews.get(viewId);
    if (remote.status === 'ok') {
      if (remote.takenOver && !local) {
        this.takenOverViews.set(viewId, { reason: remote.reason ?? 'user_input', at: remote.takenOverAt ?? this.ctx.now() });
      }
      return {
        ...remote,
        takenOver: Boolean(remote.takenOver || local),
        ...((remote.reason ?? local?.reason) ? { reason: remote.reason ?? local?.reason } : {}),
        ...((remote.takenOverAt ?? local?.at) ? { takenOverAt: remote.takenOverAt ?? local?.at } : {}),
      };
    }
    return {
      ...remote,
      takenOver: Boolean(local),
      ...(local?.reason ? { reason: local.reason } : {}),
      ...(local?.at ? { takenOverAt: local.at } : {}),
    };
  }

  isTakenOver(viewId: string): boolean {
    return this.takenOverViews.has(viewId);
  }

  markTakenOver(viewId: string, reason: 'user_input' | 'explicit' | 'devtools' = 'user_input'): void {
    this.takenOverViews.set(viewId, { reason, at: this.ctx.now() });
  }

  trackOp<T>(viewId: string, parentSignal: AbortSignal, fn: (opSignal: AbortSignal) => Promise<T>): Promise<T> {
    const ac = new AbortController();
    let set = this.activeBrowserOps.get(viewId);
    if (!set) {
      set = new Set();
      this.activeBrowserOps.set(viewId, set);
    }
    set.add(ac);
    const onParentAbort = () => ac.abort(parentSignal.reason);
    if (parentSignal.aborted) ac.abort(parentSignal.reason);
    else parentSignal.addEventListener('abort', onParentAbort, { once: true });

    return fn(ac.signal).finally(() => {
      parentSignal.removeEventListener('abort', onParentAbort);
      const cur = this.activeBrowserOps.get(viewId);
      if (cur) {
        cur.delete(ac);
        if (cur.size === 0) this.activeBrowserOps.delete(viewId);
      }
    });
  }

  disableAll(): void {
    this.unsubTakeover?.();
    for (const [viewId, set] of [...this.activeBrowserOps.entries()]) {
      for (const ac of [...set]) ac.abort(new Fail('collab_mcp_disabled', 403, 'collaboration MCP was disabled'));
      this.activeBrowserOps.delete(viewId);
    }
  }
}

export async function toolOpenBrowser(
  ctx: ServiceContext,
  session: CollabSession,
  args: Record<string, unknown>,
  approvalId: string | undefined,
  signal: AbortSignal,
) {
  const rawUrl = typeof args.url === 'string' ? args.url : '';
  if (!isSafeBrowserAutomationUrl(rawUrl, ctx.forbiddenBrowserOrigins)) {
    throw new Fail('invalid_url', 400, 'open_browser requires a safe external http(s) URL');
  }
  const safeUrl = sanitizeBrowserUrl(rawUrl, ctx.forbiddenBrowserOrigins);
  if (!safeUrl) throw new Fail('invalid_url', 400, 'open_browser requires a valid http(s) URL');
  const nodeId = typeof args.nodeId === 'string' && args.nodeId ? args.nodeId : session.nodeId;
  const workspaceId = typeof args.workspaceId === 'string' && args.workspaceId ? args.workspaceId : session.workspaceId;
  const focus = args.focus === true;
  // The page opens a browser pane of this id, whose view the desktop app
  // tracks as `<machine>|<pane id>` (what list_browser lists).
  const paneId = `bview_${randomBytes(8).toString('hex')}`;
  const viewId = `${nodeId}|${paneId}`;

  await ctx.enforcePolicy({
    session,
    targetNodeId: nodeId,
    targetWorkspaceId: workspaceId,
    objectId: viewId,
    objectKind: 'browser',
    action: 'open_browser',
    capability: 'uiActions',
    changesFocus: focus,
    approvalId,
    detail: { url: safeUrl, focus },
    signal,
  });

  ctx.store.bindObject({
    objectId: viewId,
    objectKind: 'browser',
    nodeId,
    workspaceId,
    owner: 'agent',
    createdBySession: session.sessionId,
    metadata: { url: safeUrl },
  });
  ctx.openings.add({ action: 'open_browser', nodeId, workspaceId, url: safeUrl, paneId, focus });
  return { ok: true, viewId, nodeId, workspaceId, url: safeUrl, focus };
}

export async function toolListBrowser(
  ctx: ServiceContext,
  session: CollabSession,
  args: Record<string, unknown>,
  caller: BrowserCaller,
  approvalId: string | undefined,
  signal: AbortSignal,
) {
  const nodeId = typeof args.nodeId === 'string' && args.nodeId ? args.nodeId : session.nodeId;
  const workspaceId = typeof args.workspaceId === 'string' && args.workspaceId ? args.workspaceId : session.workspaceId;
  await ctx.enforcePolicy({
    session,
    targetNodeId: nodeId,
    targetWorkspaceId: workspaceId,
    objectId: `browser:${nodeId}/${workspaceId}`,
    objectKind: 'browser',
    action: 'list_browser',
    capability: 'read',
    approvalId,
    signal,
  });
  const res = await ctx.browser.listViews({ ...caller, nodeId, workspaceId, signal });
  return {
    status: res.status,
    ...(res.code ? { code: res.code } : {}),
    views: res.views.map((v) => ({ ...v, url: sanitizeBrowserUrl(v.url, ctx.forbiddenBrowserOrigins) })).filter((v) => v.url !== ''),
  };
}

export async function toolReadBrowser(
  ctx: ServiceContext,
  session: CollabSession,
  args: Record<string, unknown>,
  caller: BrowserCaller,
  approvalId: string | undefined,
  signal: AbortSignal,
) {
  const viewId = typeof args.viewId === 'string' ? args.viewId : '';
  if (!viewId || !validBrowserViewId(viewId)) throw new Fail('invalid_view', 400, 'read_browser requires a valid viewId');
  const tracked = ctx.store.getObject(viewId);
  if (tracked && tracked.objectKind !== 'browser') {
    throw new Fail('invalid_view', 400, 'target object is not a browser view');
  }
  const nodeId = tracked?.nodeId ?? (typeof args.nodeId === 'string' && args.nodeId ? args.nodeId : session.nodeId);
  const workspaceId =
    tracked?.workspaceId ?? (typeof args.workspaceId === 'string' && args.workspaceId ? args.workspaceId : session.workspaceId);

  await ctx.enforcePolicy({
    session,
    targetNodeId: nodeId,
    targetWorkspaceId: workspaceId,
    objectId: viewId,
    objectKind: 'browser',
    action: 'read_browser',
    capability: 'read',
    targetObject: tracked,
    approvalId,
    detail: { viewId },
    signal,
  });

  const raw = await ctx.browser.readView(viewId, { ...caller, nodeId, workspaceId, signal });
  return sanitizeBrowserReadResult(raw);
}

function normalizeAndValidateBrowserAct(
  args: Record<string, unknown>,
  forbiddenBrowserOrigins: readonly string[],
): {
  viewId: string;
  action: BrowserCdpAction;
  params: Record<string, unknown>;
} {
  const viewId = typeof args.viewId === 'string' ? args.viewId : '';
  if (!viewId || !validBrowserViewId(viewId)) {
    throw new Fail('invalid_view', 400, 'browser_act requires a valid viewId');
  }
  const rawAction = typeof args.action === 'string' ? args.action : '';
  const mapped = rawAction === 'pressKey' ? 'press_key' : rawAction === 'waitForSelector' ? 'wait_for_selector' : rawAction;
  if (!(BROWSER_CDP_ACTIONS as readonly string[]).includes(mapped)) {
    throw new Fail('invalid_params', 400, `browser_act action must be one of: ${BROWSER_CDP_ACTIONS.join(', ')}`);
  }
  const action = mapped as BrowserCdpAction;
  const base =
    typeof args.params === 'object' && args.params !== null && !Array.isArray(args.params)
      ? { ...(args.params as Record<string, unknown>) }
      : {};
  for (const k of [
    'url',
    'selector',
    'ref',
    'text',
    'clear',
    'key',
    'modifiers',
    'x',
    'y',
    'button',
    'clickCount',
    'deltaX',
    'deltaY',
    'visible',
    'timeoutMs',
    'format',
    'quality',
    'fullPage',
    'maxElements',
    'maxBytes',
  ] as const) {
    if (args[k] !== undefined && base[k] === undefined) base[k] = args[k];
  }

  switch (action) {
    case 'navigate': {
      const url = typeof base.url === 'string' ? base.url : '';
      if (!isSafeBrowserAutomationUrl(url, forbiddenBrowserOrigins)) {
        throw new Fail('invalid_url', 400, 'navigate requires a safe external http(s) URL (Hub origins are forbidden)');
      }
      break;
    }
    case 'click': {
      const hasSel = typeof base.selector === 'string' && base.selector.trim().length > 0 && base.selector.length <= 512;
      const hasRef = typeof base.ref === 'string' && /^e\d{1,4}$/.test(base.ref.trim());
      const hasCoords =
        typeof base.x === 'number' &&
        typeof base.y === 'number' &&
        Number.isFinite(base.x) &&
        Number.isFinite(base.y) &&
        base.x >= 0 &&
        base.y >= 0;
      if (!hasSel && !hasRef && !hasCoords) {
        throw new Fail('invalid_params', 400, 'click requires selector, ref, or non-negative (x, y) coordinates');
      }
      break;
    }
    case 'type': {
      const text = typeof base.text === 'string' ? base.text : '';
      if (!text || Buffer.byteLength(text, 'utf8') > 16 * 1024) {
        throw new Fail('invalid_params', 400, 'type requires non-empty text (max 16 KiB)');
      }
      break;
    }
    case 'press_key': {
      const key = typeof base.key === 'string' ? base.key : '';
      if (!key || key.length > 32) {
        throw new Fail('invalid_params', 400, 'press_key requires a valid key string');
      }
      break;
    }
    case 'scroll': {
      const dx = base.deltaX === undefined ? 0 : base.deltaX;
      const dy = base.deltaY === undefined ? 300 : base.deltaY;
      if (
        typeof dx !== 'number' ||
        typeof dy !== 'number' ||
        !Number.isFinite(dx) ||
        !Number.isFinite(dy) ||
        Math.abs(dx) > 10_000 ||
        Math.abs(dy) > 10_000
      ) {
        throw new Fail('invalid_params', 400, 'scroll deltaX/deltaY must be finite within [-10000, 10000]');
      }
      break;
    }
    case 'wait_for_selector': {
      const sel = typeof base.selector === 'string' ? base.selector.trim() : '';
      if (!sel || sel.length > 512) {
        throw new Fail('invalid_params', 400, 'wait_for_selector requires a non-empty selector (max 512 chars)');
      }
      break;
    }
    case 'screenshot': {
      if (base.format !== undefined && base.format !== 'png' && base.format !== 'jpeg') {
        throw new Fail('invalid_params', 400, 'screenshot format must be png or jpeg');
      }
      if (base.quality !== undefined && (typeof base.quality !== 'number' || base.quality < 1 || base.quality > 100)) {
        throw new Fail('invalid_params', 400, 'screenshot quality must be between 1 and 100');
      }
      break;
    }
    case 'snapshot':
      break;
  }

  return { viewId, action, params: base };
}

export async function toolBrowserAct(
  ctx: ServiceContext,
  runtime: BrowserAutomationRuntime,
  session: CollabSession,
  args: Record<string, unknown>,
  caller: BrowserCaller,
  approvalId: string | undefined,
  signal: AbortSignal,
) {
  const { viewId, action, params } = normalizeAndValidateBrowserAct(args, ctx.forbiddenBrowserOrigins);
  const tracked = ctx.store.getObject(viewId);
  if (tracked && tracked.objectKind !== 'browser') {
    throw new Fail('invalid_view', 400, 'target object is not a browser view');
  }
  if (tracked && typeof tracked.metadata?.url === 'string' && tracked.metadata.url) {
    if (!isSafeBrowserAutomationUrl(tracked.metadata.url, ctx.forbiddenBrowserOrigins)) {
      throw new Fail('invalid_url', 403, 'refused automation on unsafe or Hub-origin view');
    }
  }
  if (!session.effectivePermissions.uiActions) {
    throw new Fail('permission_denied', 403, "session lacks 'uiActions' permission");
  }

  const nodeId = tracked?.nodeId ?? (typeof args.nodeId === 'string' && args.nodeId ? args.nodeId : session.nodeId);
  const workspaceId =
    tracked?.workspaceId ?? (typeof args.workspaceId === 'string' && args.workspaceId ? args.workspaceId : session.workspaceId);
  const approvalAction = `browser_act:${action}`;

  // If the view is already locked out by user takeover, still reject any mismatched
  // approvalId first, then return user_takeover immediately without nagging the user.
  if (runtime.isTakenOver(viewId)) {
    if (approvalId) {
      ctx.approvals.verifyAndConsume(approvalId, {
        agentSessionId: session.sessionId,
        objectId: viewId,
        action: approvalAction,
        workspaceKey: session.workspaceKey,
      });
    }
    return {
      status: 'user_takeover',
      code: 'user_takeover',
      message: 'user took control of browser view; re-authorization required',
      viewId,
      action,
    };
  }
  // A browser the session's calls do not reach (another's, or none
  // attached) asks nobody for an approval no one could give.
  if ((caller.client === 'desktop' || caller.viaNode) && ctx.browserCdp.decider && !ctx.browserCdp.decider(caller.origin)) {
    return { status: 'unavailable', code: 'unavailable', message: 'no desktop browser serves this session', viewId, action };
  }

  return runtime.trackOp(viewId, signal, async (opSignal) => {
    try {
      // Strict §10 + §9.2 per-action approval bound to (agentSessionId, viewId, browser_act:<action>).
      await ctx.enforcePolicy({
        session,
        targetNodeId: nodeId,
        targetWorkspaceId: workspaceId,
        objectId: viewId,
        objectKind: 'browser',
        action: approvalAction,
        capability: 'uiActions',
        targetObject: tracked,
        browserAutomation: true,
        approvalId,
        detail: {
          viewId,
          cdpAction: action,
          ...(action === 'navigate' && typeof params.url === 'string'
            ? { url: sanitizeBrowserUrl(params.url, ctx.forbiddenBrowserOrigins) }
            : {}),
        },
        signal: opSignal,
      });
    } catch (err) {
      if (
        runtime.isTakenOver(viewId) ||
        (opSignal.aborted && opSignal.reason instanceof Fail && opSignal.reason.code === 'user_takeover')
      ) {
        return {
          status: 'user_takeover',
          code: 'user_takeover',
          message: 'user took control of browser view',
          viewId,
          action,
        };
      }
      throw err;
    }

    if (!ctx.isWorkspaceMcpEnabled(session.nodeId, session.workspaceId)) {
      throw new Fail('collab_mcp_disabled', 403, 'collaboration MCP was disabled');
    }
    if (runtime.isTakenOver(viewId)) {
      return {
        status: 'user_takeover',
        code: 'user_takeover',
        message: 'user took control of browser view; re-authorization required',
        viewId,
        action,
      };
    }

    const raw = await ctx.browserCdp.act(
      { viewId, action, params, sessionId: session.sessionId },
      { ...caller, nodeId, workspaceId, signal: opSignal },
    );
    if (raw.status === 'user_takeover' || raw.code === 'user_takeover') {
      runtime.markTakenOver(viewId, 'user_input');
      return {
        status: 'user_takeover',
        code: 'user_takeover',
        message: raw.message ?? 'user took control of browser view',
        viewId,
        action,
      };
    }
    return sanitizeBrowserCdpResult(raw);
  });
}

export async function toolBrowserTakeoverStatus(
  ctx: ServiceContext,
  runtime: BrowserAutomationRuntime,
  session: CollabSession,
  args: Record<string, unknown>,
  caller: BrowserCaller,
  approvalId: string | undefined,
  signal: AbortSignal,
) {
  const viewId = typeof args.viewId === 'string' ? args.viewId : '';
  if (!viewId || !validBrowserViewId(viewId)) throw new Fail('invalid_view', 400, 'browser_takeover_status requires a valid viewId');
  const tracked = ctx.store.getObject(viewId);
  const nodeId = tracked?.nodeId ?? (typeof args.nodeId === 'string' && args.nodeId ? args.nodeId : session.nodeId);
  const workspaceId =
    tracked?.workspaceId ?? (typeof args.workspaceId === 'string' && args.workspaceId ? args.workspaceId : session.workspaceId);

  await ctx.enforcePolicy({
    session,
    targetNodeId: nodeId,
    targetWorkspaceId: workspaceId,
    objectId: viewId,
    objectKind: 'browser',
    action: 'browser_takeover_status',
    capability: 'read',
    targetObject: tracked,
    approvalId,
    detail: { viewId },
    signal,
  });
  return runtime.getTakeoverStatus(viewId, caller, signal);
}
