// A detached window can own both kinds of native views, including hidden
// popups and entries which have not materialized yet. Move the native children
// first. Keep both owners unchanged until every attachment succeeds.
import { hidden, type NativeEntry, type NativeView, type NativeWindow } from './viewLifecycle';
import type { BrowserHost } from './browserHost';
import type { VscodeHost } from './vscodeHost';

type Step = () => void;
function attempt(step: Step) {
  try {
    step();
  } catch {
    // Closing windows can reject individual cleanup calls. Continue restoring the others.
  }
}

export class NativeDock {
  private readonly attachments: Array<(undo: Step[]) => void> = [];
  private readonly ready: Array<() => boolean> = [];
  private readonly updates: Step[] = [];
  private readonly notifications: Step[] = [];

  stage<V extends NativeView, E extends NativeEntry<V>>(
    entries: E[],
    registry: Map<string, E>,
    source: NativeWindow<V> | undefined,
    target: NativeWindow<V>,
    now: number,
    sweep: Step,
    notify?: (entry: E) => void,
  ) {
    const targetId = target.id;
    this.ready.push(() => !target.isDestroyed());
    for (const entry of entries) {
      const { windowId, viewId, life } = entry;
      const { view, bounds } = life;
      this.ready.push(() => registry.get(viewId) === entry && entry.windowId === windowId && entry.life.view === view);
      if (view && !view.webContents.isDestroyed()) {
        this.attachments.push((undo) => {
          // Register compensation before the native call. Electron may have
          // already moved the child when its adapter throws.
          undo.push(() => view.setVisible(life.kind === 'visible'));
          if (bounds) undo.push(() => view.setBounds(bounds));
          view.setVisible(false);
          if (source && !source.isDestroyed()) {
            undo.push(() => source.addChildView(view));
            source.removeChildView(view);
          }
          undo.push(() => target.removeChildView(view));
          target.addChildView(view);
          view.setVisible(false);
        });
      }
      this.updates.push(() => {
        entry.windowId = targetId;
        entry.life = hidden(entry.life, now, true);
      });
      if (notify) this.notifications.push(() => notify(entry));
    }
    this.notifications.push(sweep);
  }

  commit() {
    const undo: Step[] = [];
    try {
      for (const attach of this.attachments) attach(undo);
      // Native callbacks can close a view or window synchronously.
      if (!this.ready.every((current) => current())) throw new Error('Native view changed while docking');
    } catch {
      for (const rollback of undo.reverse()) attempt(rollback);
      return false;
    }
    for (const update of this.updates) update();
    // A closed event recipient cannot undo a completed transfer.
    for (const send of this.notifications) attempt(send);
    return true;
  }
}

export function dockNativeViews(source: string, target: string, hosts: readonly (BrowserHost | VscodeHost | undefined)[]): boolean {
  if (source === target) return true;
  const dock = new NativeDock();
  try {
    for (const host of new Set(hosts)) {
      if (host && !host.prepareDock(source, target, dock)) return false;
    }
  } catch {
    return false;
  }
  return dock.commit();
}
