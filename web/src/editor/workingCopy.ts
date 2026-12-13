// Resource-level WorkingCopy registry keyed by canonical resource URI:
//   - file://<m>/<path>              shared by split EditorPanes and DiffPane(mode: 'worktree')
//   - git-index://<m>/<repo>/<path>  shared by DiffPane(mode: 'staged') views of a staged blob
//   - whiteboard://<boardId>         shared by WhiteboardPane views (retains dirty scene across unmount)
//
// Each resource owns a single text model (or whiteboard scene state), version/OID
// baseline, EOL raw snapshot, dirty flag, reference-counted pane holders, and an
// unmounted save adapter. Split panes share one ITextModel and baseline so saving
// in one pane immediately clears dirty state and refreshes baselines in every other
// pane without 409 self-conflicts; unmounted dirty copies stay retained (with active
// unsaved/quit guards) until remounted, saved, or their owning panes leave the layout.

import { within } from '../lib/paths';
import { getUnsaved, setUnsaved } from '../state/panes';
import { useStore } from '../state/store';
import { useTerms } from '../state/terms';
import * as L from '../workbench/layout';

export type WorkingCopyKind = 'file' | 'git-index' | 'whiteboard';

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

export interface FileBaseline {
  size: number;
  mtime: number;
  bom?: boolean;
}

export interface GitIndexBaseline {
  exists: boolean;
  oid: string;
  mode?: '100644' | '100755' | '120000';
  size: number;
  binary?: boolean;
  tooLarge?: boolean;
  submodule?: boolean;
  commit?: string;
}

export interface WhiteboardPendingState {
  data: unknown;
  fingerprint: string;
  savedFingerprint: string;
  version: number;
  conflict?: { serverVersion: number; updatedAt?: number };
  saving?: boolean;
}

export type WorkingCopyEvent =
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

const paneKey = (m: string, pane: string) => `${m}\n${pane}`;

function normalizePosix(p: string): string {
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

/** Canonical resource URI for a staged Git index entry (stage 0) in repo on machine m. */
export function gitIndexCopyUri(m: string, repo: string, path: string): string {
  const cleanRepo = normalizePosix(repo);
  const cleanPath = path.replace(/^\/+/, '');
  return `git-index://${encodeURIComponent(m)}/${encodeURIComponent(cleanRepo)}/${cleanPath}`;
}

/** Canonical resource URI for a hub whiteboard document. */
export function whiteboardCopyUri(boardId: string): string {
  return `whiteboard://${encodeURIComponent(boardId)}`;
}

/** Whether a pane is gone for good from its machine's layout (closed, or its
 * machine was removed). Panes in hidden tabs/workspaces or machines whose
 * layout is not loaded yet are NOT gone. */
export function isPaneGone(m: string, pane: string, machines = useTerms.getState().machines): boolean {
  const known = useStore.getState().machines;
  if (!known[m] && Object.keys(known).length > 0) return true;
  const layout = machines[m]?.layout;
  return !!layout && !layout.workspaces.some((ws) => ws.tabs.some((tb) => L.tabPanes(tb).includes(pane)));
}

export interface WorkingCopySpec {
  uri: string;
  kind: WorkingCopyKind;
  m: string;
  path: string;
  repo?: string;
  name: string;
}

export class WorkingCopy {
  uri: string;
  readonly kind: WorkingCopyKind;
  m: string;
  path: string;
  repo?: string;
  name: string;

  model?: WorkingCopyModel;
  private modelSub?: { dispose(): void };
  savedAt = 0;
  raw = '';
  dirty = false;
  hydrated = false;
  lastCheckedAt = 0;
  fileVersion?: FileBaseline;
  indexMeta?: GitIndexBaseline;
  whiteboard?: WhiteboardPendingState;
  disposed = false;

  readonly holders = new Set<string>();
  readonly owners = new Map<string, OwnerEntry>();
  private readonly holderSavers = new Map<string, SaveAdapter>();
  private detachedSaveAdapter?: SaveAdapter;
  private readonly listeners = new Set<(ev: WorkingCopyEvent) => void>();
  private readonly onSyncUnsaved: (copy: WorkingCopy) => void;
  private readonly onDisposeCopy: (copy: WorkingCopy) => void;

  constructor(spec: WorkingCopySpec, onSyncUnsaved: (copy: WorkingCopy) => void, onDisposeCopy: (copy: WorkingCopy) => void) {
    this.uri = spec.uri;
    this.kind = spec.kind;
    this.m = spec.m;
    this.path = spec.path;
    this.repo = spec.repo;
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

  /** Registers (or removes) a mounted holder's save adapter keyed by (m, pane). */
  setHolderSaveAdapter(m: string, pane: string, adapter: SaveAdapter | undefined): void {
    const k = paneKey(m, pane);
    if (adapter) this.holderSavers.set(k, adapter);
    else this.holderSavers.delete(k);
  }

  /** Registers (or clears) the fallback save adapter used when no holder is mounted. */
  setDetachedSaveAdapter(adapter: SaveAdapter | undefined): void {
    this.detachedSaveAdapter = adapter;
  }

  /** Sets the fallback save adapter (used by detached callers and tests). */
  setSaveAdapter(adapter: SaveAdapter | undefined): void {
    this.detachedSaveAdapter = adapter;
  }

  /** Attaches the canonical Monaco ITextModel to this working copy and wires a
   * single content-change listener that updates dirty state for all holders. */
  attachModel(model: WorkingCopyModel, initialSavedAt?: number): void {
    if (this.model === model) return;
    this.modelSub?.dispose?.();
    this.modelSub = undefined;
    this.model = model;
    this.savedAt = initialSavedAt ?? model.getAlternativeVersionId();
    this.dirty = model.getAlternativeVersionId() !== this.savedAt;
    const sub = model.onDidChangeContent(() => {
      if (this.disposed || this.model !== model) return;
      const nextDirty = model.getAlternativeVersionId() !== this.savedAt;
      const changed = nextDirty !== this.dirty;
      this.dirty = nextDirty;
      if (changed) this.onSyncUnsaved(this);
      this.emit({ type: 'content' });
    });
    if (sub && typeof sub.dispose === 'function') this.modelSub = sub;
    this.onSyncUnsaved(this);
  }

  /** Updates baseline metadata after loading from disk/index. */
  markLoaded(opts: {
    raw: string;
    fileVersion?: FileBaseline;
    indexMeta?: GitIndexBaseline;
    savedAt?: number;
    preserveDirty?: boolean;
    checkedAt?: number;
  }): void {
    this.raw = opts.raw;
    if ('fileVersion' in opts) this.fileVersion = opts.fileVersion;
    if ('indexMeta' in opts) this.indexMeta = opts.indexMeta;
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
  markSaved(opts: { raw: string; savedAt: number; fileVersion?: FileBaseline; indexMeta?: GitIndexBaseline; checkedAt?: number }): void {
    this.raw = opts.raw;
    this.savedAt = opts.savedAt;
    if ('fileVersion' in opts) this.fileVersion = opts.fileVersion;
    if ('indexMeta' in opts) this.indexMeta = opts.indexMeta;
    this.hydrated = true;
    this.lastCheckedAt = opts.checkedAt ?? Date.now();
    this.dirty = this.model ? this.model.getAlternativeVersionId() !== opts.savedAt : false;
    this.onSyncUnsaved(this);
    this.emit({ type: 'saved' });
    if (!this.dirty && this.holders.size === 0) {
      this.onDisposeCopy(this);
    }
  }

  /** Updates whiteboard pending state and dirty flag. */
  setWhiteboardState(state: WhiteboardPendingState | undefined, dirty: boolean, name?: string): void {
    this.whiteboard = state;
    this.hydrated = state !== undefined;
    if (name) this.name = name;
    this.dirty = dirty;
    this.onSyncUnsaved(this);
    this.emit({ type: 'content' });
    if (!this.dirty && this.holders.size === 0) {
      this.onDisposeCopy(this);
    }
  }

  /** Runs a live mounted holder's save adapter when mounted, or falls back to
   * the detached save adapter when no holder is mounted. */
  async save(force = false): Promise<boolean> {
    let adapter: SaveAdapter | undefined;
    for (const k of this.holders) {
      const h = this.holderSavers.get(k);
      if (h) {
        adapter = h;
        break;
      }
    }
    adapter ??= this.detachedSaveAdapter;
    if (!adapter) return false;
    const ok = await adapter(force);
    if (ok && !this.dirty && this.holders.size === 0 && !this.disposed) {
      this.onDisposeCopy(this);
    }
    return ok;
  }

  /** True when (m, pane) owns a detached (unmounted) dirty working copy. */
  isDetachedFor(m: string, pane: string): boolean {
    const k = paneKey(m, pane);
    return this.dirty && !this.holders.has(k) && this.owners.has(k);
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
    this.holders.delete(k);
    this.holderSavers.delete(k);
    const guard = getUnsaved(m, pane);
    if (guard?.resource === this.uri) setUnsaved(m, pane, undefined);
    entry?.detachedCleanup?.();
  }

  /** Disposes the working copy, its shared model, and every detached cleanup callback. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.modelSub?.dispose?.();
    this.modelSub = undefined;
    this.holderSavers.clear();
    this.detachedSaveAdapter = undefined;
    for (const entry of this.owners.values()) {
      const guard = getUnsaved(entry.m, entry.pane);
      if (guard?.resource === this.uri) setUnsaved(entry.m, entry.pane, undefined);
      entry.detachedCleanup?.();
    }
    this.owners.clear();
    this.holders.clear();
    const model = this.model;
    this.model = undefined;
    this.whiteboard = undefined;
    this.emit({ type: 'disposed' });
    this.listeners.clear();
    if (model && !model.isDisposed?.()) model.dispose();
  }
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
  /** Optional background save triggered immediately when unmounting dirty (e.g. whiteboard). */
  flushSave?: () => Promise<boolean>;
}

export class WorkingCopyRegistry {
  private readonly copies = new Map<string, WorkingCopy>();
  private readonly externalFileListeners = new Set<(ev: ExternalFileSyncEvent) => void>();
  private unfollowTerms?: () => void;
  private unfollowStore?: () => void;

  private followLayouts(): void {
    if (this.copies.size === 0) {
      this.unfollowTerms?.();
      this.unfollowTerms = undefined;
      this.unfollowStore?.();
      this.unfollowStore = undefined;
      return;
    }
    this.unfollowTerms ??= useTerms.subscribe((s) => this.dropGone(s.machines));
    this.unfollowStore ??= useStore.subscribe(() => this.dropGone());
  }

  private syncUnsaved(copy: WorkingCopy): void {
    if (copy.disposed) return;
    for (const owner of copy.owners.values()) {
      if (copy.dirty) {
        setUnsaved(owner.m, owner.pane, {
          name: copy.name,
          resource: copy.uri,
          save: () => copy.save(false),
        });
      } else {
        const cur = getUnsaved(owner.m, owner.pane);
        if (cur?.resource === copy.uri) setUnsaved(owner.m, owner.pane, undefined);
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
  acquire(spec: WorkingCopySpec, pane: string): WorkingCopy {
    let copy = this.copies.get(spec.uri);
    if (!copy || copy.disposed) {
      copy = new WorkingCopy(
        spec,
        (c) => this.syncUnsaved(c),
        (c) => this.disposeCopy(c),
      );
      this.copies.set(spec.uri, copy);
    } else {
      if (spec.name) copy.setName(spec.name);
      if (spec.repo && !copy.repo) copy.repo = spec.repo;
    }
    const k = paneKey(spec.m, pane);
    copy.holders.add(k);
    const existingOwner = copy.owners.get(k);
    if (existingOwner) {
      // Pane remounted: keep detachedState so caller can takeDetachedState(), clear cleanup.
      existingOwner.detachedCleanup = undefined;
    } else {
      copy.owners.set(k, { m: spec.m, pane });
    }
    this.syncUnsaved(copy);
    this.followLayouts();
    return copy;
  }

  /** Releases (m, pane) as an active holder. Retains the WorkingCopy (and its
   * unsaved guard) when dirty and the pane still exists in the layout; otherwise
   * drops the owner and disposes the copy once no holders or dirty owners remain. */
  release(uri: string, m: string, pane: string, opts?: ReleaseOptions): void {
    const copy = this.copies.get(uri);
    if (!copy || copy.disposed) {
      opts?.detachedCleanup?.();
      return;
    }
    const k = paneKey(m, pane);
    copy.holders.delete(k);
    copy.setHolderSaveAdapter(m, pane, undefined);
    if (opts?.detachedSave) copy.setDetachedSaveAdapter(opts.detachedSave);
    const keep = copy.dirty && (opts?.keepIfDirty ?? true) && !isPaneGone(m, pane);
    if (keep) {
      const owner = copy.owners.get(k) ?? { m, pane };
      owner.detachedState = opts?.detachedState;
      owner.detachedCleanup = opts?.detachedCleanup;
      copy.owners.set(k, owner);
      this.syncUnsaved(copy);
      this.followLayouts();
      if (opts?.flushSave && copy.holders.size === 0) {
        void opts.flushSave();
      }
      return;
    }
    copy.dropOwner(m, pane);
    opts?.detachedCleanup?.();
    if (copy.holders.size === 0 && (!copy.dirty || copy.owners.size === 0)) {
      this.disposeCopy(copy);
    } else {
      this.syncUnsaved(copy);
      this.followLayouts();
    }
  }

  get(uri: string): WorkingCopy | undefined {
    const copy = this.copies.get(uri);
    return copy && !copy.disposed ? copy : undefined;
  }

  isDirty(uri: string): boolean {
    const copy = this.copies.get(uri);
    return !!copy && !copy.disposed && copy.dirty;
  }

  /** Returns the detached dirty WorkingCopy owned by (m, pane), if any. */
  detachedForPane(m: string, pane: string): WorkingCopy | undefined {
    for (const copy of this.copies.values()) {
      if (!copy.disposed && copy.isDetachedFor(m, pane)) return copy;
    }
    return undefined;
  }

  /** Returns any dirty WorkingCopy of kind 'git-index' in (m, repo). */
  dirtyGitIndexCopies(m: string, repo: string): WorkingCopy[] {
    const cleanRepo = normalizePosix(repo);
    const out: WorkingCopy[] = [];
    for (const copy of this.copies.values()) {
      if (copy.disposed || copy.kind !== 'git-index' || !copy.dirty) continue;
      if (copy.m === m && copy.repo && normalizePosix(copy.repo) === cleanRepo) out.push(copy);
    }
    return out;
  }

  /** Whether a file or staged index resource in (m, repo, relPath) has unsaved edits. */
  hasDirtyGitResource(m: string, repo: string, relPath: string, mode?: 'worktree' | 'staged'): boolean {
    const cleanRepo = normalizePosix(repo);
    const cleanRel = relPath.replace(/^\/+/, '');
    if (mode !== 'staged') {
      const fullPath = cleanRepo === '/' ? `/${cleanRel}` : `${cleanRepo}/${cleanRel}`;
      if (this.isDirty(fileCopyUri(m, fullPath))) return true;
    }
    if (mode !== 'worktree') {
      if (this.isDirty(gitIndexCopyUri(m, cleanRepo, cleanRel))) return true;
    }
    return false;
  }

  /** Drops (m, pane) from every WorkingCopy it owns (e.g. after tab detach or test teardown). */
  dropPane(m: string, pane: string): void {
    const k = paneKey(m, pane);
    for (const copy of [...this.copies.values()]) {
      if (copy.disposed) continue;
      if (!copy.owners.has(k) && !copy.holders.has(k)) continue;
      copy.dropOwner(m, pane);
      if (copy.holders.size === 0 && (!copy.dirty || copy.owners.size === 0)) {
        this.disposeCopy(copy);
      } else {
        this.syncUnsaved(copy);
      }
    }
    this.followLayouts();
  }

  /** Prunes owners whose panes have left their machine's layout. */
  dropGone(machines = useTerms.getState().machines): void {
    for (const copy of [...this.copies.values()]) {
      if (copy.disposed) continue;
      let changed = false;
      for (const owner of [...copy.owners.values()]) {
        if (copy.holders.has(paneKey(owner.m, owner.pane))) continue;
        if (isPaneGone(owner.m, owner.pane, machines)) {
          copy.dropOwner(owner.m, owner.pane);
          changed = true;
        }
      }
      if (changed && copy.holders.size === 0 && (!copy.dirty || copy.owners.size === 0)) {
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
      if (copy.disposed || copy.kind !== 'file' || copy.m !== m) continue;
      if (!within(copy.path, cleanFrom)) continue;
      const nextPath = cleanTo + copy.path.slice(cleanFrom.length);
      const nextUri = fileCopyUri(m, nextPath);
      if (nextUri === copy.uri) continue;
      const oldUri = copy.uri;
      const prevPath = copy.path;
      this.copies.delete(oldUri);
      // Update any existing unsaved guards pointing at oldUri before mutating uri.
      for (const owner of copy.owners.values()) {
        const g = getUnsaved(owner.m, owner.pane);
        if (g?.resource === oldUri) setUnsaved(owner.m, owner.pane, undefined);
      }
      copy.uri = nextUri;
      copy.path = nextPath;
      copy.name = nextPath.slice(nextPath.lastIndexOf('/') + 1) || nextPath;
      this.copies.set(nextUri, copy);
      this.syncUnsaved(copy);
      copy.emit({ type: 'moved', from: prevPath, to: nextPath });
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
      const nextVer: FileBaseline = { size: ev.stat.size, mtime: ev.stat.mtime, bom: ev.stat.bom ?? hasBom };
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
    this.followLayouts();
  }
}

export const workingCopies = new WorkingCopyRegistry();
