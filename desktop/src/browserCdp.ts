// @state browser-automation | Desktop browser view and original WebContents | input, DevTools, closure or timeout | require explicit reauthorization after takeover | release only the owning operation and discard closed view references | BrowserHost and user control
import { BrowserOperation } from './browser/operation';
import type { BrowserHostAutomationEvent, BrowserWebContentsLike } from './browserHost';
import { runCdpAction, type CdpActionContext } from './browser/cdpActions';
import {
  CDP_ACTIONS,
  CDP_ISOLATED_WORLD_NAME,
  CDP_PROTOCOL_VERSION,
  CdpOpError,
  DEFAULT_CDP_ACTION_TIMEOUT_MS,
  DEFAULT_CDP_WAIT_POLL_MS,
  DEFAULT_CDP_WAIT_TIMEOUT_MS,
  MAX_CDP_ACTION_TIMEOUT_MS,
  MAX_CDP_WAIT_TIMEOUT_MS,
  MAX_SCREENSHOT_BYTES,
  MAX_SCROLL_DELTA,
  MAX_SELECTOR_LEN,
  MAX_SNAPSHOT_TEXT_BYTES,
  MAX_TYPE_BYTES,
  normalizeCdpAction,
  TakeoverAbortError,
  USER_KEY_EVENTS,
  USER_POINTER_EVENTS,
  type ActiveCdpOp,
  type BrowserCdpControllerOptions,
  type BrowserCdpHostLike,
  type CdpActionInputName,
  type CdpActionName,
  type CdpActionResult,
  type CdpErrorCode,
  type CdpTakeoverEvent,
  type CdpTakeoverState,
  type CdpTakeoverStatusResult,
  type SyntheticInputKind,
  type TakeoverReason,
} from './browser/cdpTypes';
import { safeWebUrl } from './policy';

export {
  CDP_ACTIONS,
  CDP_ISOLATED_WORLD_NAME,
  CDP_PROTOCOL_VERSION,
  DEFAULT_CDP_ACTION_TIMEOUT_MS,
  DEFAULT_CDP_WAIT_POLL_MS,
  DEFAULT_CDP_WAIT_TIMEOUT_MS,
  MAX_CDP_ACTION_TIMEOUT_MS,
  MAX_CDP_WAIT_TIMEOUT_MS,
  MAX_SCREENSHOT_BYTES,
  MAX_SCROLL_DELTA,
  MAX_SELECTOR_LEN,
  MAX_SNAPSHOT_TEXT_BYTES,
  MAX_TYPE_BYTES,
  normalizeCdpAction,
  type BrowserCdpControllerOptions,
  type BrowserCdpHostLike,
  type CdpActionInputName,
  type CdpActionName,
  type CdpActionResult,
  type CdpErrorCode,
  type CdpTakeoverEvent,
  type CdpTakeoverState,
  type CdpTakeoverStatusResult,
  type TakeoverReason,
};

type ViewControl =
  | { kind: 'user'; lock: CdpTakeoverState }
  | { kind: 'idle'; wc: BrowserWebContentsLike; refs?: Map<string, string> }
  | { kind: 'active'; op: ActiveCdpOp; operation: BrowserOperation };

/** Manages on-demand CDP 1.3 automation and immediate user takeover across
 * BrowserHost-owned WebContentsViews. */
export class BrowserCdpController {
  private readonly now: () => number;
  private readonly defaultActionTimeoutMs: number;
  private readonly waitPollIntervalMs: number;
  private readonly controls = new Map<string, ViewControl>();
  private disposed = false;
  private readonly eventListeners = new Set<(ev: CdpTakeoverEvent) => void>();
  private readonly unsubHost: () => void;

  constructor(private readonly opts: BrowserCdpControllerOptions) {
    this.now = opts.now ?? Date.now;
    this.defaultActionTimeoutMs = Math.min(MAX_CDP_ACTION_TIMEOUT_MS, Math.max(200, opts.actionTimeoutMs ?? DEFAULT_CDP_ACTION_TIMEOUT_MS));
    this.waitPollIntervalMs = Math.max(5, opts.waitPollIntervalMs ?? DEFAULT_CDP_WAIT_POLL_MS);
    this.unsubHost = opts.host.onAutomationEvent((ev) => this.handleHostEvent(ev));
  }

  /** Subscribes to takeover, re-authorization, and view-close events. */
  onEvent(listener: (ev: CdpTakeoverEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  private emitEvent(ev: CdpTakeoverEvent): void {
    for (const fn of [...this.eventListeners]) {
      try {
        fn(ev);
      } catch {
        // listener errors never disrupt takeover enforcement
      }
    }
  }

  // Publish the next owner before detaching. Host cleanup can itself
  // close a view or trigger another operation in the same turn.
  private transition(viewId: string, next?: ViewControl, reason?: Error) {
    const old = this.controls.get(viewId);
    if (next) this.controls.set(viewId, next);
    else this.controls.delete(viewId);
    if (old?.kind === 'active') old.operation.close(reason);
  }

  private handleHostEvent(ev: BrowserHostAutomationEvent): void {
    const control = this.controls.get(ev.viewId);
    if (!control || this.disposed) return;
    if (ev.kind === 'view_destroyed') {
      this.transition(ev.viewId, undefined, new CdpOpError('not_found', 'browser view closed'));
      this.emitEvent({ kind: 'view_closed', viewId: ev.viewId, reason: 'destroyed', at: this.now() });
      return;
    }
    if (control.kind === 'user') return;
    if (ev.kind === 'devtools_opened') {
      this.takeOver(ev.viewId, 'devtools');
      return;
    }
    if (ev.kind === 'before_input') {
      if (!USER_KEY_EVENTS.has(ev.inputType)) return;
      if (control.kind === 'active' && this.consumeExpectedSynthetic(control.op, ev.inputType === 'char' ? 'char' : 'keyDown', ev.key))
        return;
    } else {
      if (!USER_POINTER_EVENTS.has(ev.inputType)) return;
      if (
        control.kind === 'active' &&
        (ev.inputType === 'mouseDown' || ev.inputType === 'mouseUp' || ev.inputType === 'mouseWheel') &&
        this.consumeExpectedSynthetic(control.op, ev.inputType)
      )
        return;
    }
    this.takeOver(ev.viewId, 'user_input');
  }

  private expectSynthetic(op: ActiveCdpOp, kind: SyntheticInputKind, count = 1): void {
    op.expectedSynthetic.set(kind, (op.expectedSynthetic.get(kind) ?? 0) + count);
  }

  private clearSynthetic(op: ActiveCdpOp, kind: SyntheticInputKind): void {
    op.expectedSynthetic.delete(kind);
  }

  private consumeExpectedSynthetic(op: ActiveCdpOp, kind: SyntheticInputKind, key?: string): boolean {
    const remaining = op.expectedSynthetic.get(kind) ?? 0;
    if (remaining <= 0) return false;
    if (kind === 'keyDown' && op.expectedSyntheticKey !== undefined && key !== op.expectedSyntheticKey) {
      return false;
    }
    if (remaining === 1) op.expectedSynthetic.delete(kind);
    else op.expectedSynthetic.set(kind, remaining - 1);
    return true;
  }

  /** A user lock survives the operation that prompted it. */
  takeOver(viewId: string, reason: TakeoverReason = 'explicit'): CdpTakeoverState {
    const current = this.controls.get(viewId);
    if (current?.kind === 'user') return current.lock;
    const at = this.now();
    const lock = { viewId, takenOver: true, reason, takenOverAt: at };
    if (!this.disposed) {
      this.transition(viewId, { kind: 'user', lock }, new TakeoverAbortError(viewId, reason));
      this.emitEvent({ kind: 'user_takeover', viewId, reason, at });
    }
    return lock;
  }

  reauthorize(viewId: string): CdpTakeoverStatusResult {
    const tracked = this.opts.host.getTrackedView(viewId);
    if (tracked && this.controls.get(viewId)?.kind === 'user') {
      const wc = tracked.webContents;
      this.transition(viewId, wc ? { kind: 'idle', wc } : undefined);
      this.emitEvent({ kind: 'takeover_cleared', viewId, reason: 'reauthorized', at: this.now() });
    }
    return this.takeoverStatus(viewId);
  }

  takeoverStatus(viewId: string): CdpTakeoverStatusResult {
    const control = this.controls.get(viewId);
    const state = control?.kind === 'user' ? control.lock : { viewId, takenOver: false };
    if (this.disposed || !this.opts.host.getTrackedView(viewId)) {
      return { status: 'unavailable', code: this.disposed ? 'unavailable' : 'not_found', ...state };
    }
    return { status: 'ok', ...state, ...(control?.kind === 'active' ? { activeAction: control.op.action } : {}) };
  }

  /** Executes a single structured CDP automation action on a BrowserHost-tracked view. */
  async act(
    viewId: string,
    rawAction: CdpActionInputName | string,
    params: Record<string, unknown> = {},
    opts?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<CdpActionResult> {
    const action = normalizeCdpAction(rawAction);
    if (!action) {
      return {
        status: 'error',
        code: 'invalid_params',
        message: `unsupported CDP action: ${String(rawAction)}`,
        viewId,
        action: 'snapshot',
      };
    }
    if (!viewId || typeof viewId !== 'string') {
      return { status: 'error', code: 'not_found', message: 'invalid viewId', viewId: String(viewId ?? ''), action };
    }

    const failure = (code: CdpErrorCode, message: string): CdpActionResult => ({
      status: code === 'user_takeover' ? 'user_takeover' : 'error',
      code,
      message,
      viewId,
      action,
    });
    if (this.disposed) return failure('unavailable', 'desktop browser controller disposed');
    const previous = this.controls.get(viewId);
    if (previous?.kind === 'user') return failure('user_takeover', 'user took control of browser view; re-authorization required');
    if (action === 'navigate' && !safeWebUrl(typeof params.url === 'string' ? params.url : '', this.opts.origin))
      return failure('invalid_url', 'navigate requires a safe external http(s) URL');
    const tracked = this.opts.host.getTrackedView(viewId);
    if (!tracked) return failure('not_found', 'browser view is not tracked by BrowserHost');
    if (previous?.kind === 'active') return failure('view_busy', 'another CDP action is already running on this view');

    const timeout =
      action === 'wait_for_selector' && typeof params.timeoutMs === 'number' && Number.isFinite(params.timeoutMs)
        ? Math.min(MAX_CDP_WAIT_TIMEOUT_MS, Math.max(50, Math.round(params.timeoutMs)))
        : typeof opts?.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs)
          ? Math.min(MAX_CDP_ACTION_TIMEOUT_MS, Math.max(50, Math.round(opts.timeoutMs)))
          : this.defaultActionTimeoutMs;

    let active: Extract<ViewControl, { kind: 'active' }> | undefined;
    let idle = previous;
    try {
      const operation = new BrowserOperation(this.opts.host, tracked, timeout, opts?.signal);
      const { wc, abortController } = operation;
      const op: ActiveCdpOp = { viewId, action, wc, abortController, expectedSynthetic: new Map() };
      active = { kind: 'active', op, operation };
      this.controls.set(viewId, active);
      if (tracked.state === 'frozen') await operation.resume();
      const live = operation.current();
      const url = wc.getURL() || live.url;
      if (url && !safeWebUrl(url, this.opts.origin)) return failure('invalid_url', 'refused automation on unsafe or Hub-origin view');

      // Publish a snapshot's selectors only if its operation completes.
      const ctx = this.actionContext(operation, previous?.wc === wc ? previous.refs : undefined);
      idle = { kind: 'idle', wc, refs: action === 'navigate' ? undefined : ctx.snapshotRefs };
      operation.attach((_event, reason) => {
        if (this.controls.get(viewId) !== active) return;
        if (reason === 'replaced_with_devtools' || reason === 'canceled_by_user')
          this.takeOver(viewId, reason === 'replaced_with_devtools' ? 'devtools' : 'user_input');
        else abortController.abort(new CdpOpError('action_failed', 'debugger detached'));
      });
      const data = await runCdpAction(ctx, op, action, params, timeout);
      operation.current();
      idle.refs = ctx.snapshotRefs;
      return { status: 'ok', viewId, action, data };
    } catch (error) {
      const reason = active?.operation.abortController.signal.reason ?? error;
      if (reason instanceof TakeoverAbortError || reason instanceof CdpOpError) return failure(reason.code, reason.message);
      return failure('action_failed', reason instanceof Error ? reason.message : 'browser operation failed');
    } finally {
      if (active && this.controls.get(viewId) === active) this.transition(viewId, active.operation.live() ? idle : undefined);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubHost();
    for (const viewId of this.controls.keys())
      this.transition(viewId, undefined, new CdpOpError('unavailable', 'desktop browser controller disposed'));
    this.eventListeners.clear();
  }

  private actionContext(operation: BrowserOperation, snapshotRefs: CdpActionContext['snapshotRefs']): CdpActionContext {
    return {
      origin: this.opts.origin,
      now: this.now,
      waitPollIntervalMs: this.waitPollIntervalMs,
      snapshotRefs,
      sendCdp: (_op, method, params) => operation.send(method, params),
      evalIsolated: (_op, expr) => operation.evaluate(CDP_ISOLATED_WORLD_NAME, expr),
      expectSynthetic: (op, kind, count) => this.expectSynthetic(op, kind, count),
      clearSynthetic: (op, kind) => this.clearSynthetic(op, kind),
    };
  }
}
