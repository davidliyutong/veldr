// @state working-copies | Canonical resource URI and pane owners | baseline change or save conflict | reconcile versions before saving | retain dirty copies across unmount | Editor model and saved resource
import { paneKey } from '../core/paneKey';
import { within } from '../lib/paths';
import { publishDraft, documentGuard, type UnsavedGuard } from '../state/panes';
import { terms } from '../state/terms';
import { useStore } from '../state/store';
import {
  WorkingCopy,
  type ExternalFileSyncEvent,
  type FileBaseline,
  type WorkingCopyModel,
  type WorkingCopySpec,
} from '../core/workingCopy';

export function normalizePosix(p: string): string {
  const norm = p.replace(/\/+/g, '/');
  if (norm.length > 1 && norm.endsWith('/')) return norm.slice(0, -1);
  return norm || '/';
}

/** Canonical resource URI for a working-tree file on machine m. */
export function fileCopyUri(m: string, path: string): string {
  const clean = normalizePosix(path);
  const rel = clean.startsWith('/') ? clean : `/${clean}`;
  return `file://${encodeURIComponent(m)}${rel}`;
}

export interface ReleaseOptions {
  /** Per-pane state kept across unmount while dirty (e.g. diff left model). */
  detachedState?: unknown;
  /** Runs if the detached pane is dropped or saved clean without remounting. */
  detachedCleanup?: () => void;
}

export class WorkingCopyRegistry {
  private readonly copies = new Map<string, WorkingCopy>();
  private readonly replacements = new Map<string, { generation: number; listeners: Set<() => void> }>();
  onReplacement(uri: string, notify: () => void) {
    let r = this.replacements.get(uri);
    if (!r) this.replacements.set(uri, (r = { generation: 0, listeners: new Set() }));
    r.listeners.add(notify);
    return () => {
      r.listeners.delete(notify);
      if (!r.listeners.size) this.replacements.delete(uri);
    };
  }
  generation(uri: string) {
    return this.replacements.get(uri)?.generation ?? 0;
  }
  retire(copy: WorkingCopy) {
    if (this.get(copy.uri) !== copy) return;
    this.disposeCopy(copy);
    this.replaced(copy.uri);
  }
  private replaced(uri: string) {
    const r = this.replacements.get(uri);
    if (r) {
      r.generation++;
      for (const fn of [...r.listeners]) fn();
    }
  }
  filesUnder(m: string, paths: string[]) {
    return [...this.copies.values()].filter((c) => c.m === m && c.uri.startsWith('file://') && paths.some((p) => within(c.path, p)));
  }
  private readonly modelListeners = new Map<string, Set<() => void>>();

  /** Observe a model that may first appear after a project has already
   * read this URI from disk. Observing does not acquire or retain a copy. */
  onModel(uri: string, listener: () => void) {
    const listeners = this.modelListeners.get(uri) ?? new Set<() => void>();
    this.modelListeners.set(uri, listeners);
    const invoke = () => listener();
    listeners.add(invoke);
    return () => {
      listeners.delete(invoke);
      if (!listeners.size && this.modelListeners.get(uri) === listeners) this.modelListeners.delete(uri);
    };
  }

  private modelReady(copy: WorkingCopy) {
    const listeners = this.modelListeners.get(copy.uri);
    if (!listeners || copy.disposed || !copy.model || this.copies.get(copy.uri) !== copy) return;
    for (const fn of [...listeners]) if (listeners.has(fn)) fn();
  }

  private readonly externalFileListeners = new Set<(ev: ExternalFileSyncEvent) => void>();
  /** A later machine with the same id or a new repository at the same
   * path cannot acquire or save a retired target's text. */
  orphan(copy: WorkingCopy) {
    if (!copy.dirty || !this.canSave(copy) || this.get(copy.uri) !== copy) return;
    const old = copy.uri;
    this.copies.delete(old);
    copy.uri = 'unavailable:' + crypto.randomUUID();
    this.copies.set(copy.uri, copy);
    publishDraft(old);
    this.syncUnsaved(copy, false);
    this.replaced(old);
  }
  markUnavailable(m: string, root?: string) {
    for (const copy of [...this.copies.values()]) {
      if (copy.m === m && (!root || (copy.repo && within(copy.repo, root)))) this.orphan(copy);
    }
  }
  canSave(copy: WorkingCopy) {
    return !copy.uri.startsWith('unavailable:');
  }
  reviewRemoval(ids: readonly string[]) {
    const reviewed = [...this.copies.values()]
      .filter((copy) => copy.dirty && ids.includes(copy.m) && this.canSave(copy))
      .map((copy) => ({ copy, revision: copy.revision }));
    return {
      paths: reviewed.map(({ copy }) => (copy.repo ? copy.repo.replace(/\/$/, '') + '/' + copy.path : copy.path)),
      removed: (m: string) => {
        for (const { copy, revision } of reviewed) if (copy.m === m && copy.revision === revision) this.retire(copy);
      },
    };
  }
  private readonly schemes = new Map<string, (copy: WorkingCopy, force: boolean) => Promise<boolean>>();
  private readonly guards = new WeakMap<WorkingCopy, UnsavedGuard>();
  registerSave(scheme: string, save: (copy: WorkingCopy, force: boolean) => Promise<boolean>) {
    this.schemes.set(scheme, save);
    return () => {
      if (this.schemes.get(scheme) === save) this.schemes.delete(scheme);
    };
  }
  private writer(copy: WorkingCopy) {
    return this.schemes.get(copy.uri.split(':', 1)[0]);
  }
  private syncUnsaved(copy: WorkingCopy, pin = true) {
    if (copy.disposed) return;
    if (!copy.dirty) {
      if (documentGuard(copy.uri) === this.guards.get(copy)) publishDraft(copy.uri);
      return;
    }
    let guard = this.guards.get(copy);
    if (!guard) {
      guard = {
        get name() {
          return copy.name;
        },
        get resource() {
          return copy.uri;
        },
        revision: () => copy.revision,
        content: () => copy.model?.getValue() ?? copy.raw,
        save: async () => this.canSave(copy) && (await copy.save()) && !copy.dirty,
        discard: () => this.retire(copy),
        unavailable: () => {
          const s = useStore.getState();
          return !this.canSave(copy) || (s.machinesLoaded && !Object.hasOwn(s.machines, copy.m));
        },
      };
      this.guards.set(copy, guard);
    }
    const pane = copy.owners.values().next().value?.pane ?? '';
    const first = !documentGuard(copy.uri);
    publishDraft(copy.uri, { m: copy.m, pane, guard });
    if (first && pin) terms.pinDraft(copy.m, copy.uri);
  }

  private disposeCopy(copy: WorkingCopy): void {
    if (this.copies.get(copy.uri) === copy) this.copies.delete(copy.uri);
    if (documentGuard(copy.uri) === this.guards.get(copy)) publishDraft(copy.uri);
    copy.dispose();
  }

  /** Acquires (or creates) the resource WorkingCopy for (spec, pane) and marks
   * pane as an active holder and owner. */
  acquire(spec: WorkingCopySpec, pane: string) {
    let copy = this.copies.get(spec.uri);
    if (!copy || copy.disposed) {
      copy = new WorkingCopy(
        spec,
        (c) => this.syncUnsaved(c),
        (c) => this.disposeCopy(c),
        async (c, force) => (await this.writer(c)?.(c, force)) ?? false,
        (c) => this.modelReady(c),
      );
      this.copies.set(spec.uri, copy);
    } else {
      if (spec.name) copy.setName(spec.name);
    }
    const { m } = spec;
    const k = paneKey(m, pane);
    const unmount = copy.mount(m, pane);
    const existingOwner = copy.owners.get(k);
    if (existingOwner) {
      // Pane remounted: keep detachedState so caller can takeDetachedState(), clear cleanup.
      existingOwner.detachedCleanup = undefined;
    } else {
      copy.owners.set(k, { m: spec.m, pane });
    }
    this.syncUnsaved(copy);

    let released = false;
    const release = (opts?: ReleaseOptions) => {
      if (released) return;
      released = true;
      if (!unmount() || this.copies.get(copy.uri) !== copy) {
        opts?.detachedCleanup?.();
        return;
      }
      this.detach(copy, m, pane, opts);
    };
    return { copy, release };
  }

  private detach(copy: WorkingCopy, m: string, pane: string, opts?: ReleaseOptions) {
    const k = paneKey(m, pane);

    if (copy.dirty) {
      const owner = copy.owners.get(k) ?? { m, pane };
      owner.detachedState = opts?.detachedState;
      owner.detachedCleanup = opts?.detachedCleanup;
      copy.owners.set(k, owner);
      this.syncUnsaved(copy);

      return;
    }
    copy.dropOwner(m, pane);
    opts?.detachedCleanup?.();
    if (copy.holderCount) return this.syncUnsaved(copy);
    if (!copy.model) return this.disposeCopy(copy);
    // React releases the old view before mounting the same tab in the
    // other document. Let that commit keep a clean model's undo stack.
    queueMicrotask(() => {
      if (!copy.holderCount && !copy.dirty && this.get(copy.uri) === copy) this.disposeCopy(copy);
    });
  }

  get(uri: string): WorkingCopy | undefined {
    const copy = this.copies.get(uri);
    return copy && !copy.disposed ? copy : undefined;
  }

  isDirty(uri: string): boolean {
    const copy = this.copies.get(uri);
    return !!copy && !copy.disposed && copy.dirty;
  }

  /** A reused pane can still own an older detached draft. Only report a
   * currently mounted text model and never resolve a path supplied by a caller. */
  mountedTextDirty(m: string, pane: string): boolean | undefined {
    const key = paneKey(m, pane);
    let mounted: WorkingCopy | undefined;
    for (const copy of this.copies.values()) {
      if (copy.m !== m || copy.disposed || !copy.hasHolder(key)) continue;
      // During replacement two resources can briefly claim the same pane.
      if (mounted) return;
      mounted = copy;
    }
    if (mounted?.model && !mounted.model.isDisposed?.()) return mounted.dirty;
  }

  /** Returns the detached dirty WorkingCopy owned by (m, pane), if any. */
  detachedForPane(m: string, pane: string): WorkingCopy | undefined {
    for (const copy of this.copies.values()) {
      if (!copy.disposed && copy.isDetachedFor(m, pane)) return copy;
    }
    return undefined;
  }

  dirtyUnder(uriPrefix: string): WorkingCopy[] {
    return [...this.copies.values()].filter((copy) => !copy.disposed && copy.dirty && copy.uri.startsWith(uriPrefix));
  }

  /** A plugin supplies the new resource after its operation succeeds.
   * A reviewed target was already retired. Any draft still there wins. */
  relocate(copy: WorkingCopy, nextUri: string, nextPath: string): boolean {
    if (this.get(copy.uri) !== copy || copy.uri === nextUri) return false;
    const target = this.get(nextUri);
    if (target?.dirty) return false;
    if (target) this.retire(target);
    const oldUri = copy.uri;
    const from = copy.path;
    this.copies.delete(oldUri);
    copy.uri = nextUri;
    copy.path = nextPath;
    copy.name = nextPath.slice(nextPath.lastIndexOf('/') + 1) || nextPath;
    this.copies.set(nextUri, copy);
    publishDraft(oldUri);
    this.syncUnsaved(copy, false);
    copy.emit({ type: 'moved', from, to: nextPath });
    this.modelReady(copy);
    return true;
  }

  /** Subscribes to external file sync events (e.g. git writeIndex syncing worktree),
   * allowing files/fileCache to stay in sync without cross-plugin imports. */
  onExternalFileSync(fn: (ev: ExternalFileSyncEvent) => void): () => void {
    this.externalFileListeners.add(fn);
    return () => {
      this.externalFileListeners.delete(fn);
    };
  }

  /** Notifies both the matching file:// WorkingCopy and external listeners (fileCache)
   * when an operation like git writeIndex synchronized the working tree on disk. */
  notifyExternalFileSync(ev: ExternalFileSyncEvent, applyCleanModel?: (model: WorkingCopyModel, text: string) => void): void {
    if (ev.kind === 'written') {
      const hasBom = ev.text.startsWith('\ufeff');
      const cleanText = hasBom ? ev.text.slice(1) : ev.text;
      const nextVer: FileBaseline = { size: ev.stat.size, mtime: ev.stat.mtime, stamp: ev.stat.stamp, bom: ev.stat.bom ?? hasBom };
      const normalizedEv: ExternalFileSyncEvent = { kind: 'written', m: ev.m, path: ev.path, text: cleanText, stat: nextVer };
      for (const fn of [...this.externalFileListeners]) fn(normalizedEv);
      const copy = this.get(fileCopyUri(ev.m, ev.path));
      if (!copy) return;
      if (!copy.dirty) {
        if (copy.model && !applyCleanModel) {
          // Never advance baseline without updating the live model: trigger a clean disk re-read instead.
          copy.emit({ type: 'external-changed', stat: nextVer });
          return;
        }
        if (copy.model && applyCleanModel) {
          applyCleanModel(copy.model, cleanText);
        }
        copy.markLoaded({
          raw: cleanText,
          fileVersion: nextVer,
          savedAt: copy.model?.getAlternativeVersionId() ?? copy.savedAt,
          checkedAt: Date.now(),
        });
        copy.emit({ type: 'synced', stat: nextVer });
      } else {
        copy.emit({ type: 'external-changed', stat: nextVer });
      }
      return;
    }
    for (const fn of [...this.externalFileListeners]) fn(ev);
    const copy = this.get(fileCopyUri(ev.m, ev.path));
    if (!copy) return;
    copy.emit({ type: 'external-changed', stat: ev.stat });
  }

  /** Disposes every WorkingCopy (for test cleanup). */
  reset(): void {
    for (const copy of [...this.copies.values()]) this.disposeCopy(copy);
    this.copies.clear();
    this.modelListeners.clear();
  }
}

export const workingCopies = new WorkingCopyRegistry();
useStore.subscribe((next, prev) => {
  if (!next.machinesLoaded || next.machines === prev.machines) return;
  for (const m of Object.keys(prev.machines)) if (!Object.hasOwn(next.machines, m)) workingCopies.markUnavailable(m);
});
