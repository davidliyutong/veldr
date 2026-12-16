// One deadline and native target for both browser reads and actions. A view
// id can be reused while the original page is waking or a command is pending.
import { waitForResult } from '../../../backend/shared/lib/wait';
import { CDP_PROTOCOL_VERSION, CdpOpError, type BrowserCdpHostLike } from './cdpTypes';
import type { BrowserWebContentsLike, TrackedBrowserViewHandle } from './hostTypes';

type Host = Pick<BrowserCdpHostLike, 'getTrackedView'> & Partial<Pick<BrowserCdpHostLike, 'onAutomationEvent' | 'setAutomationActive'>>;
type Detach = (event: unknown, reason: string) => void;

export class BrowserOperation {
  readonly wc: BrowserWebContentsLike;
  readonly abortController = new AbortController();
  private contextId?: number;
  private release?: () => void;
  private detach?: () => void;

  constructor(
    private readonly host: Host,
    private readonly view: TrackedBrowserViewHandle,
    timeoutMs: number,
    external?: AbortSignal,
  ) {
    external?.throwIfAborted();
    const { webContents: wc, viewId } = view;
    if (!wc || wc.isDestroyed()) throw new CdpOpError('not_found', 'browser view has no live WebContents');
    this.wc = wc;
    const abort = () => this.abortController.abort(external?.reason);
    const timer = setTimeout(() => this.abortController.abort(new CdpOpError('timeout', 'browser operation timed out')), timeoutMs);
    external?.addEventListener('abort', abort, { once: true });
    const stop = host.onAutomationEvent?.((event) => {
      if (event.kind === 'view_destroyed' && event.viewId === viewId)
        this.abortController.abort(new CdpOpError('not_found', 'browser view closed'));
    });
    this.release = () => {
      clearTimeout(timer);
      external?.removeEventListener('abort', abort);
      stop?.();
      this.detach?.();
      if (host.getTrackedView(viewId)?.webContents === wc) host.setAutomationActive?.(viewId, false);
    };
    host.setAutomationActive?.(viewId, true);
  }

  live() {
    const live = this.host.getTrackedView(this.view.viewId);
    if (live?.webContents === this.wc && live.windowId === this.view.windowId && !this.wc.isDestroyed()) return live;
  }

  current() {
    this.abortController.signal.throwIfAborted();
    const live = this.live();
    if (!live) throw new CdpOpError('not_found', 'browser view closed or replaced');
    return live;
  }

  async wait<T>(result: Promise<T>): Promise<T> {
    const value = await waitForResult(result, this.abortController.signal);
    this.current();
    return value;
  }

  resume() {
    return this.wait(this.view.ensureUnfrozen(this.abortController.signal));
  }

  attach(onDetach?: Detach) {
    const wc = this.wc;
    this.current();
    if (wc.debugger.isAttached()) throw new CdpOpError('view_busy', 'browser debugger is in use');
    try {
      wc.debugger.attach(CDP_PROTOCOL_VERSION);
      const detached: Detach = (event, reason) => {
        this.detach = undefined;
        wc.debugger.off?.('detach', detached);
        if (onDetach) onDetach(event, reason);
        else this.abortController.abort(new CdpOpError('action_failed', 'debugger detached'));
      };
      this.detach = () => {
        try {
          wc.debugger.off?.('detach', detached);
          if (!wc.isDestroyed() && wc.debugger.isAttached()) wc.debugger.detach();
        } catch {
          // Electron may already have released the debugger.
        }
      };
      wc.debugger.on?.('detach', detached);
    } catch {
      throw new CdpOpError('debugger_attach_failed', 'failed to attach CDP debugger');
    }
  }

  async send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>): Promise<T> {
    this.current();
    return ((await this.wait(this.wc.debugger.sendCommand(method, params))) ?? {}) as T;
  }

  async evaluate<T>(worldName: string, expression: string): Promise<T> {
    if (this.contextId === undefined) {
      const tree = await this.send<{ frameTree?: { frame?: { id?: string } } }>('Page.getFrameTree');
      const frameId = tree.frameTree?.frame?.id;
      if (!frameId) throw new CdpOpError('action_failed', 'unable to resolve main frame id');
      const world = await this.send<{ executionContextId?: number }>('Page.createIsolatedWorld', {
        frameId,
        worldName,
        grantUniveralAccess: false,
      });
      if (typeof world.executionContextId !== 'number') throw new CdpOpError('action_failed', 'isolated world creation failed');
      this.contextId = world.executionContextId;
    }
    const response = await this.send<{ result?: { value?: T }; exceptionDetails?: unknown }>('Runtime.evaluate', {
      contextId: this.contextId,
      expression,
      returnByValue: true,
      awaitPromise: false,
      userGesture: false,
    });
    if (response.exceptionDetails) throw new CdpOpError('action_failed', 'isolated script evaluation failed');
    return response.result?.value as T;
  }

  close(reason?: Error) {
    const release = this.release;
    if (!release) return;
    this.release = undefined;
    if (reason) this.abortController.abort(reason);
    release();
  }
}
