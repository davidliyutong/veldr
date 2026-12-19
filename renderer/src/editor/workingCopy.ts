// @state working-copies | Canonical resource URI and pane owners | baseline change or save conflict | reconcile versions before saving | retain dirty copies across unmount | Editor model and saved resource
// @state-input pane-retention | Detached dirty owners stay until their removal is confirmed
// The canonical URI identifies the document across split panes. Only file
// URIs follow explorer renames. Plugins own the other schemes and baselines.
// Detached dirty copies keep their save adapter and quit guards until saved,
// discarded or removed with their final pane.

import { paneKey } from '../core/paneKey';
import { within } from '../lib/paths';
import { getUnsaved, setUnsaved } from '../state/panes';
import { followPaneRemoval, isPaneGone } from '../state/paneRetention';

import {
  WorkingCopy,
  type ExternalFileSyncEvent,
  type FileBaseline,
  type SaveAdapter,
  type WorkingCopyModel,
  type WorkingCopySpec,
} from '../core/workingCopy';

function clearGuard(m: string, pane: string, uri: string) {
  if (getUnsaved(m, pane)?.resource === uri) setUnsaved(m, pane, undefined);
}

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
  /** Fallback save adapter used once no holders remain mounted. */
  detachedSave?: SaveAdapter;
  /** Whether to retain a dirty copy after the last holder unmounts (default true). */
  keepIfDirty?: boolean;
}

export class WorkingCopyRegistry {
  private readonly copies = new Map<string, WorkingCopy>();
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
  private unfollow?: () => void;

  private followLayouts(): void {
    if (this.copies.size) this.unfollow ??= followPaneRemoval(() => this.dropGone());
    else {
      this.unfollow?.();
      this.unfollow = undefined;
    }
  }

  private syncUnsaved(copy: WorkingCopy): void {
    if (copy.disposed) return;
    for (const owner of copy.owners.values()) {
      if (copy.dirty) {
        setUnsaved(owner.m, owner.pane, {
          name: copy.name,
          resource: copy.uri,
          revision: () => copy.revision,
          // The adapter confirms the submitted revision. Closing requires
          // the current revision to be clean as well.
          save: async () => (await copy.save(false)) && !copy.dirty,
        });
      } else {
        clearGuard(owner.m, owner.pane, copy.uri);
      }
    }
  }

  private disposeCopy(copy: WorkingCopy): void {
    if (this.copies.get(copy.uri) === copy) this.copies.delete(copy.uri);
    copy.dispose();
    this.followLayouts();
  }

  /** Acquires (or creates) the resource WorkingCopy for (spec, pane) and marks
   * pane as an active holder and owner. */
  acquire(spec: WorkingCopySpec, pane: string, save?: SaveAdapter) {
    let copy = this.copies.get(spec.uri);
    if (!copy || copy.disposed) {
      copy = new WorkingCopy(
        spec,
        (c) => this.syncUnsaved(c),
        (c) => this.disposeCopy(c),
        clearGuard,
        (c) => this.modelReady(c),
      );
      this.copies.set(spec.uri, copy);
    } else {
      if (spec.name) copy.setName(spec.name);
    }
    const { m } = spec;
    const k = paneKey(m, pane);
    const unmount = copy.mount(m, pane, save);
    const existingOwner = copy.owners.get(k);
    if (existingOwner) {
      // Pane remounted: keep detachedState so caller can takeDetachedState(), clear cleanup.
      existingOwner.detachedCleanup = undefined;
    } else {
      copy.owners.set(k, { m: spec.m, pane });
    }
    this.syncUnsaved(copy);
    this.followLayouts();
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
    if (opts?.detachedSave) copy.setDetachedSaveAdapter(opts.detachedSave);
    const keep = copy.dirty && (opts?.keepIfDirty ?? true) && !isPaneGone(m, pane);
    if (keep) {
      const owner = copy.owners.get(k) ?? { m, pane };
      owner.detachedState = opts?.detachedState;
      owner.detachedCleanup = opts?.detachedCleanup;
      copy.owners.set(k, owner);
      this.syncUnsaved(copy);
      this.followLayouts();
      return;
    }
    copy.dropOwner(m, pane);
    opts?.detachedCleanup?.();
    if (copy.holderCount || (copy.dirty && copy.owners.size)) {
      this.syncUnsaved(copy);
      this.followLayouts();
      return;
    }
    if (copy.dirty || !copy.model) return this.disposeCopy(copy);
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

  /** Drops (m, pane) from every WorkingCopy it owns (e.g. after tab detach or test teardown). */
  dropPane(m: string, pane: string): void {
    const k = paneKey(m, pane);
    for (const copy of [...this.copies.values()]) {
      if (copy.disposed) continue;
      if (!copy.owners.has(k) && !copy.hasHolder(k)) continue;
      copy.dropOwner(m, pane);
      if (copy.holderCount === 0 && (!copy.dirty || copy.owners.size === 0)) {
        this.disposeCopy(copy);
      } else {
        this.syncUnsaved(copy);
      }
    }
    this.followLayouts();
  }

  /** Prunes owners whose panes have left their machine's layout. */
  dropGone(): void {
    for (const copy of [...this.copies.values()]) {
      if (copy.disposed) continue;
      let changed = false;
      for (const owner of [...copy.owners.values()]) {
        if (copy.hasHolder(paneKey(owner.m, owner.pane))) continue;
        if (isPaneGone(owner.m, owner.pane)) {
          copy.dropOwner(owner.m, owner.pane);
          changed = true;
        }
      }
      if (changed && copy.holderCount === 0 && (!copy.dirty || copy.owners.size === 0)) {
        this.disposeCopy(copy);
      } else if (changed) {
        this.syncUnsaved(copy);
      }
    }
    this.followLayouts();
  }

  /** Re-keys file:// WorkingCopies under `from` to `to` after a rename/move in the explorer. */
  moveFilePrefix(m: string, from: string, to: string): void {
    const cleanFrom = normalizePosix(from);
    const cleanTo = normalizePosix(to);
    if (!cleanFrom || !cleanTo || cleanFrom === cleanTo) return;
    for (const copy of [...this.copies.values()]) {
      if (copy.disposed || copy.m !== m || !copy.uri.startsWith('file://')) continue;
      if (!within(copy.path, cleanFrom)) continue;
      const nextPath = cleanTo + copy.path.slice(cleanFrom.length);
      const nextUri = fileCopyUri(m, nextPath);
      if (nextUri === copy.uri) continue;
      const oldUri = copy.uri;
      const prevPath = copy.path;
      this.copies.delete(oldUri);
      // Update any existing unsaved guards pointing at oldUri before mutating uri.
      for (const owner of copy.owners.values()) {
        clearGuard(owner.m, owner.pane, oldUri);
      }
      copy.uri = nextUri;
      copy.path = nextPath;
      copy.name = nextPath.slice(nextPath.lastIndexOf('/') + 1) || nextPath;
      this.copies.set(nextUri, copy);
      this.syncUnsaved(copy);
      copy.emit({ type: 'moved', from: prevPath, to: nextPath });
      this.modelReady(copy);
    }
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
    this.followLayouts();
  }
}

export const workingCopies = new WorkingCopyRegistry();
