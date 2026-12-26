// Native view ids are unique within each host. The entry is the only owner
// record, including while a detached window is transferring its children.
import type { ViewRect } from '@workspace/desktop-contract';
import { NativeDock } from './nativeDock';
import {
  defaultSetTimer,
  evaluateLifecycle,
  freezeWebContents,
  hidden,
  mounted,
  scaleBounds,
  unfreezeWebContents,
  type LifecycleWebContentsLike,
  type NativeEntry,
  type NativeView,
  type NativeWindow,
  type TimerScheduler,
} from './viewLifecycle';

interface HostOptions<W> {
  getWindow(id: string): W | undefined;
  now?: () => number;
  setTimer?: TimerScheduler;
}

type Timer = { kind: 'idle' | 'disposed' } | { kind: 'scheduled'; cancel(): void };

export abstract class NativeViewHost<V extends NativeView, W extends NativeWindow<V>, E extends NativeEntry<V>> {
  protected readonly byViewId = new Map<string, E>();
  protected readonly byWebContents = new WeakMap<LifecycleWebContentsLike, E>();
  protected readonly now: () => number;
  private timer: Timer = { kind: 'idle' };

  protected constructor(
    private readonly options: HostOptions<W>,
    private readonly limit: number,
  ) {
    this.now = options.now ?? Date.now;
  }

  protected abstract materialize(entry: E, win: W): V | undefined;
  protected busy?(entry: E): boolean;
  protected released?(entry: E): void;
  protected docked?(entry: E): void;

  protected owned(windowId: string, viewId: string): E | undefined {
    const entry = this.byViewId.get(viewId);
    return entry?.windowId === windowId ? entry : undefined;
  }

  protected countForWindow(windowId: string): number {
    let n = 0;
    for (const e of this.byViewId.values()) if (e.windowId === windowId) n++;
    return n;
  }

  protected mount(entry: E, view: V, win: W, wire: () => void) {
    const activity = { playingAudio: false, devtoolsOpen: false, downloads: 0 };
    entry.life = { kind: 'hidden', view, hiddenAt: this.now(), lastShownAt: 0, activity };
    const wc = view.webContents;
    this.byWebContents.set(wc, entry);
    const changed = (key: 'playingAudio' | 'devtoolsOpen', active: boolean) => {
      if (entry.life.view !== view) return;
      activity[key] = active;
      if (active) void this.unfreezeEntry(entry);
      else this.sweepLifecycle();
    };
    wc.on('media-started-playing', () => changed('playingAudio', true));
    wc.on('media-paused', () => changed('playingAudio', false));
    wc.on('devtools-opened', () => changed('devtoolsOpen', true));
    wc.on('devtools-closed', () => changed('devtoolsOpen', false));
    wire();
    win.addChildView(view);
    view.setVisible(false);
  }

  protected readonly trackDownload = (item: { once(event: 'done', listener: () => void): void }, wc: LifecycleWebContentsLike) => {
    const entry = this.byWebContents.get(wc);
    if (!entry || !mounted(entry.life) || entry.life.view.webContents !== wc) return;
    const { activity } = entry.life;
    activity.downloads++;
    void this.unfreezeEntry(entry);
    item.once('done', () => {
      activity.downloads--;
      this.sweepLifecycle();
    });
  };

  place(windowId: string, viewId: string, rect: ViewRect | null): boolean {
    const entry = this.owned(windowId, viewId);
    const win = this.options.getWindow(windowId);
    if (!entry || !win || win.isDestroyed()) return false;
    if (!rect || !(rect.width > 0 && rect.height > 0)) {
      if (entry.life.kind === 'visible') {
        const { view } = entry.life;
        if (!view.webContents.isDestroyed()) view.setVisible(false);
        entry.life = hidden(entry.life, this.now());
        this.sweepLifecycle();
      }
      return true;
    }
    if (!entry.life.view || entry.life.view.webContents.isDestroyed()) {
      if (!this.materialize(entry, win)) return false;
    }
    const prior = entry.life;
    if (!mounted(prior)) return false;
    const bounds = scaleBounds(rect, win.getScaleFactor());
    if (prior.kind === 'visible') {
      const old = prior.bounds;
      if (old.x === bounds.x && old.y === bounds.y && old.width === bounds.width && old.height === bounds.height) return true;
      entry.life = { ...prior, bounds };
      prior.view.setBounds(bounds);
      return true;
    }
    const { view, bounds: old, activity } = prior;
    entry.life = { kind: 'visible', view, activity, bounds, lastShownAt: this.now() };
    if (!old || old.x !== bounds.x || old.y !== bounds.y || old.width !== bounds.width || old.height !== bounds.height)
      view.setBounds(bounds);
    if (prior.kind === 'frozen') {
      void unfreezeWebContents(view.webContents).then(() => {
        if (entry.life.kind === 'visible' && entry.life.view === view && !view.webContents.isDestroyed()) view.setVisible(true);
      });
    } else view.setVisible(true);
    this.sweepLifecycle();
    return true;
  }

  focus(windowId: string, viewId: string): boolean {
    const life = this.owned(windowId, viewId)?.life;
    if (life?.kind !== 'visible' || life.view.webContents.isDestroyed()) return false;
    life.view.webContents.focus();
    return true;
  }

  applyBackgroundColor(color: string): void {
    for (const { life } of this.byViewId.values()) {
      if (life.view && !life.view.webContents.isDestroyed()) life.view.setBackgroundColor?.(color);
    }
  }

  prepareDock(source: string, target: string, dock: NativeDock): boolean {
    const entries = this.ownedBy(source);
    if (!entries.length) return true;
    const win = this.options.getWindow(target);
    if (!win || win.isDestroyed() || this.countForWindow(target) + entries.length > this.limit) return false;
    this.stage(dock, entries, win);
    return true;
  }

  private stage(dock: NativeDock, entries: E[], target: W) {
    dock.stage<V, E>(
      entries,
      this.byViewId,
      this.options.getWindow(entries[0]!.windowId),
      target,
      this.now(),
      () => this.sweepLifecycle(),
      this.docked?.bind(this),
    );
  }

  protected transfer(entry: E, target: W): 'limit_reached' | 'window_closed' | undefined {
    if (entry.windowId === target.id) return;
    if (this.countForWindow(target.id) >= this.limit) return 'limit_reached';
    const dock = new NativeDock();
    this.stage(dock, [entry], target);
    if (!dock.commit()) return 'window_closed';
  }

  private ownedBy(windowId: string) {
    return [...this.byViewId.values()].filter((e) => e.windowId === windowId);
  }

  destroy(windowId: string, viewId: string): boolean {
    const entry = this.owned(windowId, viewId);
    if (!entry) return false;
    this.release(entry, 'close');
    this.sweepLifecycle();
    return true;
  }

  destroyWindow(windowId: string): void {
    for (const entry of this.ownedBy(windowId)) this.release(entry, 'close');
    this.sweepLifecycle();
  }

  protected release(entry: E, reason: 'unload' | 'close' | 'guest-closed') {
    const { view } = entry.life;
    entry.life = { kind: 'unloaded' };
    // The bridge resolves the owning hub during the close notification.
    // Forget the registration afterwards, before Electron can report destruction.
    this.released?.(entry);
    if (reason !== 'unload' && this.byViewId.get(entry.viewId) === entry) this.byViewId.delete(entry.viewId);
    if (!view) return;
    const wc = view.webContents;
    this.byWebContents.delete(wc);
    const win = this.options.getWindow(entry.windowId);
    if (win && !win.isDestroyed()) win.removeChildView(view);
    if (reason !== 'guest-closed' && !wc.isDestroyed()) {
      try {
        if (wc.debugger.isAttached()) wc.debugger.detach();
      } catch {
        // Electron may have detached during shutdown.
      }
      wc.close();
    }
  }

  private async freezeEntry(entry: E) {
    const prior = entry.life;
    if (prior.kind !== 'hidden' || prior.view.webContents.isDestroyed()) return;
    const frozen = (entry.life = { ...prior, kind: 'frozen' });
    if (!(await freezeWebContents(prior.view.webContents)) && entry.life === frozen && !prior.view.webContents.isDestroyed())
      entry.life = prior;
  }

  protected async unfreezeEntry(entry: E, signal?: AbortSignal) {
    const life = entry.life;
    if (life.kind !== 'frozen') return;
    entry.life = { ...life, kind: 'hidden' };
    await unfreezeWebContents(life.view.webContents, signal);
  }

  sweepLifecycle(): void {
    if (this.timer.kind === 'disposed') return;
    if (this.timer.kind === 'scheduled') this.timer.cancel();
    this.timer = { kind: 'idle' };
    const { freeze, unload, nextWakeMs } = evaluateLifecycle(this.byViewId.values(), this.now(), (e) => !!this.busy?.(e));
    for (const entry of unload) this.release(entry, 'unload');
    for (const entry of freeze) void this.freezeEntry(entry);
    if (this.timer.kind === 'idle' && nextWakeMs !== undefined) {
      const cancel = (this.options.setTimer ?? defaultSetTimer)(() => {
        if (this.timer.kind !== 'scheduled' || this.timer.cancel !== cancel) return;
        this.timer = { kind: 'idle' };
        this.sweepLifecycle();
      }, nextWakeMs);
      this.timer = { kind: 'scheduled', cancel };
    }
  }

  dispose(): void {
    if (this.timer.kind === 'scheduled') this.timer.cancel();
    this.timer = { kind: 'disposed' };
    for (const entry of [...this.byViewId.values()]) this.release(entry, 'close');
  }
}
