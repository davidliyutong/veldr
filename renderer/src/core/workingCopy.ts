import type { FileVersion } from '../lib/files';
import { paneKey } from './paneKey';

/** Minimal structural interface satisfied by Monaco's ITextModel and unit-test fakes. */
export interface WorkingCopyModel {
  uri?: { toString(): string };
  getValue(): string;
  getAlternativeVersionId(): number;
  getVersionId?(): number;
  getEOL?(): string;
  isDisposed?(): boolean;
  onDidChangeContent(listener: () => void): { dispose(): void } | void;
  dispose(): void;
}

export interface FileBaseline extends FileVersion {
  bom?: boolean;
}

export type WorkingCopyEvent =
  | { type: 'model' }
  | { type: 'content' }
  | { type: 'loaded' }
  | { type: 'saved' }
  | { type: 'synced'; stat?: FileBaseline }
  | { type: 'external-changed'; stat?: FileBaseline }
  | { type: 'moved'; from: string; to: string }
  | { type: 'disposed' };

export type ExternalFileSyncEvent =
  | { kind: 'written'; m: string; path: string; text: string; stat: FileBaseline }
  | { kind: 'changed'; m: string; path: string; stat?: FileBaseline };

export type SaveAdapter = (force?: boolean) => Promise<boolean>;

interface OwnerEntry {
  m: string;
  pane: string;
  detachedState?: unknown;
  detachedCleanup?: () => void;
}

export interface WorkingCopySpec {
  uri: string;
  m: string;
  path: string;
  name: string;
}

export class WorkingCopy {
  uri: string;
  m: string;
  path: string;
  name: string;

  model?: WorkingCopyModel;
  private updateModel?: (text: string) => void;
  private modelSub?: { dispose(): void };
  savedAt = 0;
  raw = '';
  dirty = false;
  private editRevision = 0;
  get revision() {
    return this.editRevision;
  }
  hydrated = false;
  lastCheckedAt = 0;
  fileVersion?: FileBaseline;

  disposed = false;

  private readonly mounts = new Map<string, { save?: SaveAdapter }>();
  get holderCount() {
    return this.mounts.size;
  }
  hasHolder(key: string) {
    return this.mounts.has(key);
  }
  readonly owners = new Map<string, OwnerEntry>();
  private detachedSaveAdapter?: SaveAdapter;
  private readonly listeners = new Set<(ev: WorkingCopyEvent) => void>();
  private readonly onSyncUnsaved: (copy: WorkingCopy) => void;
  private readonly onDisposeCopy: (copy: WorkingCopy) => void;

  constructor(
    spec: WorkingCopySpec,
    onSyncUnsaved: (copy: WorkingCopy) => void,
    onDisposeCopy: (copy: WorkingCopy) => void,
    private readonly clearGuard: (m: string, pane: string, uri: string) => void,
    private readonly onModelReady: (copy: WorkingCopy) => void,
  ) {
    this.uri = spec.uri;
    this.m = spec.m;
    this.path = spec.path;
    this.name = spec.name;
    this.onSyncUnsaved = onSyncUnsaved;
    this.onDisposeCopy = onDisposeCopy;
  }

  subscribe(fn: (ev: WorkingCopyEvent) => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  emit(ev: WorkingCopyEvent): void {
    for (const fn of [...this.listeners]) fn(ev);
  }

  setName(name: string): void {
    if (!name || this.name === name) return;
    this.name = name;
    if (this.dirty) this.onSyncUnsaved(this);
  }

  // The same pane may mount again before the previous view releases
  // its resources. Only the current registration can detach this holder.
  mount(m: string, pane: string, save?: SaveAdapter) {
    const key = paneKey(m, pane);
    const registration = { save };
    this.mounts.set(key, registration);
    return () => {
      if (this.mounts.get(key) !== registration) return false;
      this.mounts.delete(key);
      return true;
    };
  }

  /** Registers (or clears) the fallback save adapter used when no holder is mounted. */
  setDetachedSaveAdapter(adapter: SaveAdapter | undefined): void {
    this.detachedSaveAdapter = adapter;
  }

  /** Attaches the canonical Monaco ITextModel to this working copy and wires a
   * single content-change listener that updates dirty state for all holders. */
  attachModel(model: WorkingCopyModel, initialSavedAt?: number, updateModel?: (text: string) => void): void {
    if (this.model === model) {
      if (updateModel) this.updateModel = updateModel;
      return;
    }
    this.updateModel = updateModel;
    this.modelSub?.dispose?.();
    this.modelSub = undefined;
    this.model = model;
    this.editRevision++;
    this.savedAt = initialSavedAt ?? model.getAlternativeVersionId();
    this.dirty = model.getAlternativeVersionId() !== this.savedAt;
    const sub = model.onDidChangeContent(() => {
      if (this.disposed || this.model !== model) return;
      this.editRevision++;
      const nextDirty = model.getAlternativeVersionId() !== this.savedAt;
      const changed = nextDirty !== this.dirty;
      this.dirty = nextDirty;
      if (changed) this.onSyncUnsaved(this);
      this.emit({ type: 'content' });
    });
    if (sub && typeof sub.dispose === 'function') this.modelSub = sub;
    this.onSyncUnsaved(this);
    this.emit({ type: 'model' });
    this.onModelReady(this);
  }

  // A preview may reload the resource without having an editor of its
  // own. Never advance its baseline over a live model we cannot update.
  loadFileText(raw: string, fileVersion: FileBaseline | undefined, checkedAt: number): boolean {
    if (this.disposed) return false;
    const model = this.model;
    if (model) {
      if (model.isDisposed?.() || !this.updateModel) return false;
      this.updateModel(raw);
      if (this.disposed || this.model !== model) return false;
    }
    this.markLoaded({ raw, fileVersion, checkedAt });
    return true;
  }

  /** Updates baseline metadata after loading from disk/index. */
  markLoaded(opts: {
    raw: string;
    fileVersion?: FileBaseline;

    savedAt?: number;
    preserveDirty?: boolean;
    checkedAt?: number;
  }): void {
    this.raw = opts.raw;
    if ('fileVersion' in opts) this.fileVersion = opts.fileVersion;
    this.hydrated = true;
    this.lastCheckedAt = opts.checkedAt ?? Date.now();
    if (!opts.preserveDirty) {
      this.savedAt = opts.savedAt ?? this.model?.getAlternativeVersionId() ?? 0;
      this.dirty = false;
      this.onSyncUnsaved(this);
    }
    this.emit({ type: 'loaded' });
  }

  /** Updates baseline and dirty flag after a successful save in any holder or background. */
  markSaved(opts: { raw: string; savedAt: number; fileVersion?: FileBaseline; checkedAt?: number }): void {
    this.raw = opts.raw;
    this.savedAt = opts.savedAt;
    if ('fileVersion' in opts) this.fileVersion = opts.fileVersion;
    this.hydrated = true;
    this.lastCheckedAt = opts.checkedAt ?? Date.now();
    this.dirty = this.model ? this.model.getAlternativeVersionId() !== opts.savedAt : false;
    this.onSyncUnsaved(this);
    this.emit({ type: 'saved' });
    if (!this.dirty && this.holderCount === 0) {
      this.onDisposeCopy(this);
    }
  }

  /** Publish a change to plugin-owned content without a text model. */
  updateContent({ dirty, hydrated, name }: { dirty: boolean; hydrated: boolean; name?: string }): void {
    if (this.disposed) return;
    this.editRevision++;
    this.hydrated = hydrated;
    if (name) this.name = name;
    this.dirty = dirty;
    this.onSyncUnsaved(this);
    this.emit({ type: 'content' });
    if (!this.dirty && this.holderCount === 0) {
      this.onDisposeCopy(this);
    }
  }

  /** Runs a live mounted holder's save adapter when mounted, or falls back to
   * the detached save adapter when no holder is mounted. */
  async save(force = false): Promise<boolean> {
    let adapter: SaveAdapter | undefined;
    for (const { save: h } of this.mounts.values()) {
      if (h) {
        adapter = h;
        break;
      }
    }
    adapter ??= this.detachedSaveAdapter;
    if (!adapter) return false;
    const ok = await adapter(force);
    if (ok && !this.dirty && this.holderCount === 0 && !this.disposed) {
      this.onDisposeCopy(this);
    }
    return ok;
  }

  /** True when (m, pane) owns a detached (unmounted) dirty working copy. */
  isDetachedFor(m: string, pane: string): boolean {
    const k = paneKey(m, pane);
    return this.dirty && !this.hasHolder(k) && this.owners.has(k);
  }

  /** Retrieves and clears any per-pane detached state stored on release (e.g. diff left model). */
  takeDetachedState<T>(m: string, pane: string): T | undefined {
    const entry = this.owners.get(paneKey(m, pane));
    if (!entry) return undefined;
    const state = entry.detachedState as T | undefined;
    entry.detachedState = undefined;
    entry.detachedCleanup = undefined;
    return state;
  }

  /** Runs cleanup for a single owner entry without touching the shared model. */
  dropOwner(m: string, pane: string): void {
    const k = paneKey(m, pane);
    const entry = this.owners.get(k);
    this.owners.delete(k);
    this.mounts.delete(k);
    this.clearGuard(m, pane, this.uri);
    entry?.detachedCleanup?.();
  }

  /** Disposes the working copy, its shared model, and every detached cleanup callback. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.modelSub?.dispose?.();
    this.modelSub = undefined;
    this.mounts.clear();
    this.detachedSaveAdapter = undefined;
    for (const entry of this.owners.values()) {
      this.clearGuard(entry.m, entry.pane, this.uri);
      entry.detachedCleanup?.();
    }
    this.owners.clear();
    const model = this.model;
    this.model = undefined;
    this.updateModel = undefined;
    this.emit({ type: 'disposed' });
    this.listeners.clear();
    if (model && !model.isDisposed?.()) model.dispose();
  }
}

// A plugin owns its typed state for the lifetime of a document, across
// all pane mounts. Dispose eagerly even if an async request retains the copy.
export function workingCopyState<T>() {
  const slots = new WeakMap<WorkingCopy, { value?: T }>();
  return {
    get(copy: WorkingCopy | undefined) {
      return copy && !copy.disposed ? slots.get(copy)?.value : undefined;
    },
    set(copy: WorkingCopy, value: T | undefined) {
      if (copy.disposed) return;
      let slot = slots.get(copy);
      if (!slot && value !== undefined) {
        slot = {};
        slots.set(copy, slot);
        copy.subscribe((event) => {
          if (event.type === 'disposed') slots.delete(copy);
        });
      }
      if (slot) slot.value = value;
    },
  };
}
