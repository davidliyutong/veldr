// @state git-diff-view | Mounted editor and comparison | File change, refresh or model replacement | Reload the latest pair and restore its viewport | Abort reads and flush the viewport on disposal | Git blobs and editable working copy
// @state-input working-copies | Preserve dirty text across a diff refresh
// @state-input view-scroll | Restore the modified side after Monaco computes the diff
import { gitIndexCopyUri, indexBaseline, loadIndexCopy } from './indexCopy';
// The index and worktree are independently editable. Commit and comparison
// views have no working copy. Hunk commands use the displayed pair of blobs.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { saveHandlers } from '@host/saveKey';
import { capturePlacement, withReviewedClose } from '@host/actionContext';
import { captureWrite } from '@host/writeContext';
import { useWork } from '@host/workOwner';
import { ApiError } from '@host/http';
import { APP_SLUG } from '@workspace/client-core/brand';
import { ArrowDown, ArrowUp, Columns2, FileText, FoldVertical, Minus, Plus, RefreshCw, Rows2, Save, Undo2, WrapText } from 'lucide-react';
import type { MenuEntry } from '@workspace/ui/contextMenu';
import { useStore } from '@host/windowState';
import { terms } from '@host/terminals';
import * as L from '@host/layout';
import { changeFiles, reserveSave, fileCopyUri, workingCopies, type WorkingCopy } from '@host/documents';
import { confirmDialog, saveChangesDialog } from '@workspace/ui/dialogState';
import { t } from '@host/i18n';
import { isMac, keyLabel } from '@workspace/input/keys';
import { EMPTY, loadSides } from './diffSides';
import { createViewScrollStore, isScrollOrigin, isScrollSnapshot, type ScrollSnapshot } from '@host/viewScroll';
import type { PaneViewProps } from '@host/contributions';
import {
  eolName,
  hasLoneCR,
  isMixed,
  mixedLineEndings,
  restoreEols,
  unifiedEol,
  useMixedLineEndings,
  type MixedLineEndings,
} from '@host/eol';
import {
  addDiffGutterActions,
  createDiffEditor,
  setLanguage,
  type DiffEditor,
  type DiffGutterAction,
  type DiffGutterArg,
  type Monaco,
  type TextModel,
} from '@host/editor';
import { applyText, attachTextModel, BOM } from '@host/buffer';
import { monacoFindKey, useMonacoFind } from '@host/editorFind';
import { addEditorMenuItems, watchEditor } from '@host/editorMenu';
import { FileExplorerService, serviceRegistry, type FileExplorerApi } from '@host/services';
import { saveIndex, recoverIndex } from './indexSave';
import { diffWorkKey, gitWork, gitWorkVisibility } from './gitWork';
import { gitApi, errorText, isIndexConflict, type Blob, type StatusFile } from './api';
import { baseName, diffIdentity, diffOf, discard, join, openFile, short, type DiffMode, type DiffView } from './ops';
import { BinaryNote, MediaDiff, binaryKind, type Sides } from './BinaryDiff';
import { changePatch, lineChangeOf, rangePatch, type Direction, type LineChange, type LineRange, type Side } from './patch';
import { refresh, repoKey, runGit, useGit, useRepo } from './state';
import { useGitAiHooks, type GitDiffReviewContext } from './aiHooks';
import { setDiffPref, toggleDiffWordWrap, useDiffPrefs } from './diffPrefs';
import { hunkTarget, type HunkTarget } from './hunks';
import {
  Dropdown,
  EmptyState,
  ErrorState,
  LoadingState,
  NoticeBar,
  PaneHeaderActions,
  Tooltip,
  type ActionBarItem,
  type DropdownItem,
} from '@workspace/ui';
import './git.css';

export { diffOf };

/** The title of a diff pane. */
export { diffTitle } from './manifest';

/** The modes a diff pane switches between in its header: the working tree
 * against the index, the index against HEAD, a commit against its parent,
 * two commits. A fixed set of four that may grow, so a dropdown. */
export const DIFF_MODES: readonly DiffMode[] = ['worktree', 'staged', 'commit', 'compare'];

/** The mode dropdown's items: a commit's and a compare's need the
 * revisions the pane was opened with (kept when it switches away). */
export function modeItems(d: DiffView): DropdownItem<DiffMode>[] {
  return DIFF_MODES.map((mode): DropdownItem<DiffMode> => {
    const item: DropdownItem<DiffMode> = { value: mode, label: t(`git.diff.mode.${mode}`) };
    if (mode === 'commit') {
      if (d.rev) item.description = short(d.rev);
      else item.disabledReason = { text: t('git.diff.mode.needsCommit') };
    } else if (mode === 'compare') {
      if (d.rev && d.rev2) item.description = `${short(d.rev)} ↔ ${short(d.rev2)}`;
      else item.disabledReason = { text: t('git.diff.mode.needsTwo') };
    }
    return item;
  });
}

const ofRevisions = (mode: DiffMode) => mode === 'commit' || mode === 'compare';

/** The view's fields for another mode (from the view d shows now): its
 * revisions stay, and so does their rename's left path (kept aside as
 * revOrig while the working tree or the index shows), to come back to
 * them; for the working tree and the index, what the status says of the
 * file (untracked, the old path of a staged rename). */
export function modeFields(mode: DiffMode, f?: StatusFile, d?: Pick<DiffView, 'mode' | 'orig' | 'revOrig'>): Record<string, unknown> {
  // The revisions' rename: the left path a commit or compare shows, else the one kept aside.
  const revOrig = d && ofRevisions(d.mode) ? d.orig : d?.revOrig;
  if (ofRevisions(mode)) return { mode, untracked: undefined, orig: revOrig, revOrig: undefined };
  const kept = { revOrig };
  if (mode === 'worktree') return { mode, untracked: f?.kind === 'untracked' || undefined, orig: undefined, ...kept };
  return { mode, untracked: undefined, orig: f?.x === 'R' && f.orig ? f.orig : undefined, ...kept };
}

/** How long the diff's actions stay as its header narrows, against the
 * pane's own (split 20, maximize 30, move 40): Save with edits, the mode,
 * Stage or Unstage File, the change's steps and count; then what folds
 * first, in this order: Discard File, AI review, inline, fold, wrap,
 * reload, open file (the pane's menu has the file's commands too). */
export const DIFF_PRIORITY = {
  saveDirty: 49,
  mode: 48,
  file: 47,
  step: 44,
  count: 41,
  discardFile: 9,
  review: 8,
  inline: 7,
  fold: 6,
  wrap: 5,
  reload: 4,
  open: 3,
  save: 2,
} as const;

/** Per-(machine, repo, path, mode) bounded LRU scroll store backed by sessionStorage. */
export const diffScrollStore = createViewScrollStore<ScrollSnapshot>({
  namespace: 'git-diff',
  maxEntries: 100,
  backing: 'session',
  validate: isScrollSnapshot,
  isEmpty: isScrollOrigin,
});

/** Scroll persistence key per (machine, repo, path, mode). */
export const diffScrollKey = (m: string, d: Pick<DiffView, 'repo' | 'path' | 'mode'>) =>
  `${m}\u0000${d.repo}\u0000${d.path}\u0000${d.mode}`;

// Monaco can reset scroll both during a model edit and when the diff arrives.
// Only the latter consumes the saved position. User scrolling supersedes it.
function diffViewport(editor: DiffEditor, key: string) {
  const side = editor.getModifiedEditor();
  let phase: 'loading' | 'applying' | 'ready' = 'loading';
  let pending = diffScrollStore.get(key);
  function position(): ScrollSnapshot | undefined {
    const top = side.getScrollTop?.();
    if (!Number.isFinite(top)) return;
    const scrollTop = Math.max(0, top);
    const scrollLeft = Math.max(0, side.getScrollLeft?.() ?? 0);
    return scrollLeft ? { scrollTop, scrollLeft } : { scrollTop };
  }
  function apply(edit?: () => void) {
    const previous = phase;
    phase = 'applying';
    try {
      edit?.();
      if (pending) {
        side.setScrollTop?.(pending.scrollTop);
        side.setScrollLeft?.(pending.scrollLeft ?? 0);
      }
    } finally {
      phase = previous;
    }
  }
  function remember() {
    if (phase !== 'ready') return;
    const snapshot = position();
    if (!snapshot) return;
    pending = undefined;
    diffScrollStore.set(key, snapshot);
  }
  const listener = side.onDidScrollChange?.(remember);
  return {
    edit(change: () => void) {
      if (phase === 'ready') pending ??= position();
      apply(change);
    },
    ready() {
      apply();
      phase = 'ready';
    },
    computed() {
      if (pending) apply();
      pending = undefined;
    },
    dispose() {
      listener?.dispose();
      remember();
      diffScrollStore.flush();
    },
  };
}

/** The editor's options that follow the settings and the pane. */
const viewOptions = (o: { inline: boolean; fold: boolean; diffWordWrap: boolean; gutter: boolean }) => ({
  renderSideBySide: !o.inline,
  hideUnchangedRegions: { enabled: o.fold },
  diffWordWrap: (o.diffWordWrap ? 'on' : 'off') as 'on' | 'off',
  renderGutterMenu: o.gutter,
});

/** The URI scheme of a diff's models: git-l the left side, git-r the right. */
const scheme = (side: 'l' | 'r') => `git-${side}`;

/** What the diff's gutter offers beside a change: the fragment of its
 * models' URIs, which the gutter's commands show by. */
type GutterAction = 'stage' | 'unstage';

/** Stage in a diff of the working tree (not of an untracked file, which
 * the index does not have: Stage File), Unstage in the index's. */
export function gutterActionOf(d: DiffView): GutterAction | undefined {
  if (d.mode === 'worktree') return d.untracked ? undefined : 'stage';
  return d.mode === 'staged' ? 'unstage' : undefined;
}

/** The open diffs by their left side's URI (unique per pane), for the gutter's commands. */
const gutterTargets = new Map<string, (what: GutterAction, arg: DiffGutterArg, selection: boolean) => void>();

/** Stage and Unstage in the diff's gutter: beside each change, and beside
 * the selected changes. Matched via diffEditorOriginalUri so the modified side
 * can share canonical file:// and git-index:// models across panes. */
export function diffGutterActions(): DiffGutterAction[] {
  const run = (what: GutterAction, selection: boolean) => (arg: DiffGutterArg) =>
    (gutterTargets.get(arg.originalUri.toString()) ?? gutterTargets.get(arg.modifiedUri.toString()))?.(what, arg, selection);
  const action = (what: GutterAction, selection: boolean): DiffGutterAction => ({
    id: `${APP_SLUG}.git.${what}${selection ? 'Selection' : 'Change'}`,
    title: t(`git.diff.${what}${selection ? 'Ranges' : 'Change'}`),
    icon: what === 'stage' ? 'add' : 'remove',
    menu: selection ? 'selection' : 'hunk',
    originalUri: new RegExp(`^${scheme('l')}:.*#${what}$`),
    // After Monaco's Revert, as VS Code's Source Control has it.
    order: 10,
    run: run(what, selection),
  });
  return [action('stage', false), action('unstage', false), action('stage', true), action('unstage', true)];
}

/** What a diff of the working tree or the index follows: the repository's
 * version (its index and HEAD) and, for the working tree's side, the
 * file's entry in the status (letters, modification time, size). */
export function followed(version: number, d: DiffView, files: StatusFile[]): string {
  if (d.mode !== 'worktree') return String(version);
  const f = files?.find((x) => x.path === d.path);
  return `${version}\u0000${f ? `${f.x}${f.y}\u0000${f.mtime ?? ''}\u0000${f.size ?? ''}${f.stamp ? `\u0000${f.stamp}` : ''}` : '-'}`;
}

/** The lines of selections (a selection ending at a line's start does
 * not take that line). */
export function selectedLines(sels: { startLineNumber: number; endLineNumber: number; endColumn: number }[]): LineRange[] {
  return sels.map((s) => ({
    startLine: s.startLineNumber,
    endLine: s.endLineNumber > s.startLineNumber && s.endColumn === 1 ? s.endLineNumber - 1 : s.endLineNumber,
  }));
}

/** What the pane shows: the texts in the editor (ready), images or PDFs
 * (media) or another binary file's sizes (binary), both sides with them. */
type Status =
  | { kind: 'loading' }
  | { kind: 'draft'; message?: string }
  | { kind: 'ready' }
  | { kind: 'media' | 'binary'; sides: Sides }
  | { kind: 'tooLarge' }
  | { kind: 'error'; message: string };

/** What a diff of files that mix line endings (eol.ts) can do, by the
 * setting git.mixedLineEndings: keep saves each line's own ending and
 * makes range patches of the files' bytes (not with a lone CR, which git
 * does not take for a line's end); unify saves and patches Monaco's text
 * (every ending alike: patches may not apply); readOnly edits nothing and
 * acts on whole files only. */
export function mixedRules(mode: MixedLineEndings, left: string, right: string) {
  const mixed = isMixed(left) || isMixed(right);
  const loneCR = hasLoneCR(left) || hasLoneCR(right);
  return {
    mixed,
    editable: !mixed || mode !== 'readOnly',
    ranges: !mixed || mode === 'unify' || (mode === 'keep' && !loneCR),
    /** Patches and saves from the files' bytes. */
    bytes: mixed && mode === 'keep',
  };
}

/** Per-pane state kept on a WorkingCopy while a dirty diff pane is unmounted. */
interface DetachedDiffState {
  key: string;
  original: TextModel;
  right: Blob;
}

function savedSide(copy: WorkingCopy, worktree: boolean): Blob {
  if (worktree) {
    const v = copy.fileVersion;
    const text = (v?.bom ? BOM : '') + copy.raw;
    return { exists: !!v, text, size: v?.size ?? text.length, mtime: v?.mtime, ...(v?.stamp ? { stamp: v.stamp } : {}) };
  }
  const index = indexBaseline(copy);
  return { exists: index?.exists ?? true, text: copy.raw, size: index?.size ?? copy.raw.length, oid: index?.oid, mode: index?.mode };
}

// Mounted and detached panes share the index baseline and the decision
// about what can be applied to an open working-tree editor.
const editors = new WeakMap<WorkingCopy, Monaco>();
export function registerIndexWriter() {
  return workingCopies.registerSave('git-index', async (copy, force) => {
    if (!copy.repo) return false;
    try {
      return !!(await saveStaged(copy, { repo: copy.repo, path: copy.path, mode: 'staged' }, force, editors.get(copy))) && !copy.dirty;
    } catch (e) {
      const key = diffWorkKey(copy.m, copy.repo, copy.path, 'staged');
      if (!copy.holderCount || !gitWorkVisibility.isVisible(key)) {
        if (isIndexConflict(e)) {
          useStore.getState().toast(t('git.diff.stagedConflict.banner', { name: baseName(copy.path) }), undefined, undefined, 'error');
        } else {
          useStore.getState().toast(t('git.diff.saveFailed', { error: errorText(e) }), undefined, undefined, 'error');
        }
      }
      throw e;
    }
  });
}
async function saveStaged(copy: WorkingCopy, { repo, path }: DiffView, force: boolean, monaco?: Monaco) {
  const { m, model, raw } = copy;
  const mode = mixedLineEndings();
  if (!model || model.isDisposed?.() || (mode === 'readOnly' && isMixed(raw))) return;
  const at = model.getAlternativeVersionId();
  const value = model.getValue();
  const text = mode === 'keep' ? restoreEols(raw, value) : value;
  const absPath = join(repo, path);
  const baseline = indexBaseline(copy);
  return reserveSave(
    copy,
    absPath,
    async () => {
      if (indexBaseline(copy) !== baseline) return;
      const res = await saveIndex(copy, m, repo, path, text, at, force);
      if (!res) return;
      if (res.worktreeSync === 'synced_equal' && res.worktreeStat) {
        workingCopies.notifyExternalFileSync(
          { kind: 'written', m, path: absPath, text, stat: res.worktreeStat },
          monaco ? (fileModel, nextText) => applyText(monaco, fileModel as TextModel, nextText, true) : undefined,
        );
      } else if (res.worktreeSync === 'synced_merged' && res.worktreeStat) {
        workingCopies.notifyExternalFileSync({ kind: 'changed', m, path: absPath, stat: res.worktreeStat });
      }
      void refresh(m, repo, { fresh: true });
      return res;
    },
    undefined,
  );
}

// A mounted diff and a detached close dialog submit the same model
// snapshot. Write authority is bound to the target machine and WorkingCopy
// identity (never foreground placement or editor mount state), so switching
// machines or unmounting never aborts the write chain or swallows failures.
async function saveWorktree(
  copy: WorkingCopy,
  { repo, path }: DiffView,
  force: boolean,
  view?: { mounted: () => boolean; conflict: (kind: 'changed' | 'saveAs') => void; retry: () => void },
) {
  const { m, model, uri } = copy;
  if (!model || copy.disposed) return false;
  const permitted = captureWrite(m);
  const baseline = copy.fileVersion;
  const revision = copy.revision;
  const at = model.getAlternativeVersionId();
  const same = () => !copy.disposed && copy.model === model && copy.fileVersion === baseline && workingCopies.get(uri) === copy;
  const binding = serviceRegistry.binding(FileExplorerService) ?? (await serviceRegistry.resolveBinding(FileExplorerService));
  const authorized = () => binding === serviceRegistry.binding(FileExplorerService) && permitted();
  const current = () => same() && authorized();
  const unchanged = () => current() && copy.revision === revision && model.getAlternativeVersionId() === at;
  const explorer = binding?.impl;
  if (!unchanged()) return false;
  if (!explorer) {
    useStore.getState().toast(t('git.diff.saveFailed', { error: t('error.plugin_disabled') }), undefined, undefined, 'error');
    return false;
  }
  try {
    if (!(await explorer.saveCopy(copy, join(repo, path), force))) return false;
    void refresh(m, repo, { fresh: true });
    return authorized() && !copy.dirty;
  } catch (e) {
    if (!current()) return false;
    const issue = explorer.saveIssue?.(e);
    if (issue) {
      if (view?.mounted()) view.conflict(issue.kind);
      else {
        useStore
          .getState()
          .toast(
            t(issue.kind === 'saveAs' ? 'git.diff.unavailable' : 'git.diff.conflict', { name: baseName(path) }),
            undefined,
            undefined,
            'error',
          );
      }
      return false;
    }
    const again =
      view?.mounted() && explorer.isPartialWriteError?.(e)
        ? {
            label: t('git.saveAgain'),
            run: () => {
              if (unchanged() && view.mounted()) view.retry();
            },
          }
        : undefined;
    const msg = explorer.errorText?.(e) ?? errorText(e);
    if (e instanceof ApiError && e.code === 'write_unconfirmed') useStore.getState().toast(msg, undefined, undefined, 'warning');
    else useStore.getState().toast(t('git.diff.saveFailed', { error: msg }), again, undefined, 'error');
    return false;
  }
}

export function DiffPane({ m, pane, view, focused, shown: paneShown = true }: PaneViewProps) {
  const d = diffOf(view);

  const eolMode = useMixedLineEndings();
  const liveDiff = d.mode === 'worktree' || d.mode === 'staged';
  const st = useRepo(liveDiff ? m : undefined, liveDiff ? d.repo : undefined, paneShown);
  const host = useRef<HTMLDivElement>(null);
  const ed = useRef<{ editor: DiffEditor; monaco: Monaco; viewport: ReturnType<typeof diffViewport> }>(undefined);
  const copyRef = useRef<WorkingCopy | undefined>(undefined);
  const sides = useRef<{ left: Blob; right: Blob }>({ left: EMPTY, right: EMPTY });
  const lastSide = useRef<Side>('modified');
  const savedAt = useRef(0);
  const originalShown = useRef(false);
  const modifiedShown = useRef(false);
  const [status, setStatus] = useState<Status>({ kind: 'loading' });
  const [conflict, setConflict] = useState<{ kind: 'index'; detail?: string } | { kind: 'changed' | 'saveAs' } | undefined>(undefined);
  const [syncNotice, setSyncNotice] = useState<'index_only_overlap' | 'index_only_changed' | undefined>(undefined);
  const [rightMode, setRightMode] = useState<Blob['mode']>(undefined);
  // How the diff is shown, as chosen for every diff (diffPrefs.ts); the
  // editor, made asynchronously, takes what holds once it is made.
  const { inline, fold, diffWordWrap } = useDiffPrefs();
  const [dirty, setDirty] = useState(false);
  const [isSubmodule, setIsSubmodule] = useState(false);
  const [changes, setChanges] = useState(0);
  const [diffVersion, setDiffVersion] = useState(0);
  // Bumped whenever the sides are read again: the media shown are verified.
  const [mediaReload, setMediaReload] = useState(0);
  // Told as the cursor, the selection or what either side shows moves: the
  // hunk toolbar follows (hunks.ts), drawn again alone (HunkBar).
  const hunkMoved = useRef(new Set<() => void>());
  const rootRef = useRef<HTMLDivElement>(null);
  /** The hunk's items of an editor's menu, of the side it is on. */
  const hunkMenu = useRef<(side: Side) => MenuEntry[]>(() => []);
  const DiffToolbarAction = useGitAiHooks((s) => s.diffToolbarAction);
  const DiffOverlay = useGitAiHooks((s) => s.diffOverlay);
  // The sides' texts as read (the files' bytes): whether they mix line
  // endings (eol.ts).
  const [texts, setTexts] = useState({ left: '', right: '' });
  const rules = mixedRules(eolMode, texts.left, texts.right);
  // The gutter beside changes: its Stage and Unstage, and Revert in a
  // writable side; a submodule commit-pointer diff has neither.
  const held = L.isHeld(pane);
  const gutter = !held && !isSubmodule;
  const viewOpts = useRef({ inline, fold, diffWordWrap, gutter });
  viewOpts.current = { inline, fold, diffWordWrap, gutter };
  const paneShownRef = useRef(paneShown);
  paneShownRef.current = paneShown;
  const statusFilesRef = useRef(st?.status?.files);
  statusFilesRef.current = st?.status?.files;
  const statusHeadRef = useRef(st?.status?.head);
  statusHeadRef.current = st?.status?.head;
  const loaded = useRef<{ head?: string }>(undefined);
  const selfActions = useRef(0);
  const fileStatus = st?.status?.files?.find((x) => x.path === d.path);
  const isSymlink = d.mode === 'staged' && rightMode === '120000';
  const isConflicted = fileStatus?.kind === 'unmerged';
  const editable =
    (d.mode === 'worktree' || d.mode === 'staged') &&
    rules.editable &&
    !isSubmodule &&
    !isSymlink &&
    !(d.mode === 'staged' && isConflicted);
  const key = diffIdentity(d);
  const workKey = diffWorkKey(m, d.repo, d.path, d.mode);
  useWork(gitWork, workKey, { visibility: gitWorkVisibility, shown: paneShown });
  const scrollKey = diffScrollKey(m, d);
  // The latest call of show and the file shown: an earlier call's answer
  // (another file's after a switch, an older version's) is dropped, and its
  // in-flight fetch is aborted so old git processes free machine slots.
  const showAbort = useRef<AbortController | undefined>(undefined);
  const keyNow = useRef(key);
  keyNow.current = key;

  // View-bound capture for pane-local navigation (mode switch, reload UI):
  // requires foreground placement and the same mounted editor instance.
  const captureDiffView = () => {
    const owner = ed.current;
    const copy = copyRef.current;
    const revision = copy?.revision;
    const baseline = copy?.fileVersion;
    const index = indexBaseline(copy);
    const placed = capturePlacement(m);
    const current = () => placed() && keyNow.current === key && ed.current === owner && copyRef.current === copy && !copy?.disposed;
    const unchanged = () => current() && copy?.revision === revision && copy?.fileVersion === baseline && indexBaseline(copy) === index;
    return { current, unchanged };
  };

  // Write-authority capture for save and Git mutation chains (saveWorktree,
  // saveStaged, applyPatch, wholeFile): bound to captureWrite(m) and
  // WorkingCopy identity, never foreground placement or editor mount state.
  const captureDiffWrite = () => {
    const owner = ed.current;
    const copy = copyRef.current;
    const model = copy?.model;
    const uri = copy?.uri;
    const gen = uri ? workingCopies.generation(uri) : 0;
    const revision = copy?.revision;
    const baseline = copy?.fileVersion;
    const index = indexBaseline(copy);
    const permitted = captureWrite(m);
    const copyValid = () => {
      if (!copy) return true;
      if (!copy.disposed) return copy.model === model && workingCopies.get(uri!) === copy;
      // A detached dirty copy auto-disposes when its save succeeds cleanly
      // (holderCount === 0 && !dirty) without bumping replacement generation.
      return !copy.dirty && workingCopies.generation(uri!) === gen && !workingCopies.get(uri!);
    };
    const writeValid = () => permitted() && copyValid();
    const writeUnchanged = () =>
      writeValid() &&
      (!copy || copy.disposed || (copy.revision === revision && copy.fileVersion === baseline && indexBaseline(copy) === index));
    const viewMounted = () => permitted() && keyNow.current === key && ed.current === owner && copyRef.current === copy && !copy?.disposed;
    return { permitted, copy, uri, writeValid, writeUnchanged, viewMounted };
  };

  const show = useCallback(
    async (keepDirty = false, fresh = false, reuse?: { left?: Blob; right?: Blob }, discard = false) => {
      showAbort.current?.abort();
      const ac = new AbortController();
      showAbort.current = ac;
      const source = copyRef.current;
      const revision = source?.revision;
      const fileBase = source?.fileVersion;
      const indexBase = indexBaseline(source);
      if (source?.dirty && !discard) keepDirty = true;
      const stale = () =>
        keyNow.current !== key ||
        ac.signal.aborted ||
        copyRef.current !== source ||
        (d.mode === 'staged' && indexBase !== indexBaseline(copyRef.current));
      // Reuse an unchanged side when refreshing so staging/unstaging or index
      // updates never re-download huge unchanged working-tree or HEAD blobs.
      let effectiveReuse: { left?: Blob; right?: Blob } | undefined = reuse ? { ...reuse } : undefined;
      if (!fresh && loaded.current) {
        if (!effectiveReuse?.right && d.mode === 'worktree' && !keepDirty) {
          const f = statusFilesRef.current?.find((x) => x.path === d.path);
          const curR = sides.current.right;
          if (
            f &&
            !f.submodule &&
            f.y !== '.' &&
            f.y !== 'D' &&
            curR.exists &&
            !curR.binary &&
            !curR.tooLarge &&
            curR.stamp &&
            f.stamp &&
            curR.stamp === f.stamp &&
            curR.mtime !== undefined &&
            f.mtime === curR.mtime &&
            f.size === curR.size
          ) {
            effectiveReuse = { ...effectiveReuse, right: curR };
          }
        }
        if (!effectiveReuse?.left && d.mode === 'staged') {
          const curHead = statusHeadRef.current;
          const curL = sides.current.left;
          if (curHead && loaded.current.head === curHead && !curL.binary && !curL.tooLarge) {
            effectiveReuse = { ...effectiveReuse, left: curL };
          }
        }
      }
      let s: Sides;
      try {
        s = await loadSides(m, d, ac.signal, fresh ? undefined : { statusFiles: statusFilesRef.current, reuse: effectiveReuse });
      } catch (e) {
        if (!stale()) setStatus({ kind: source?.dirty ? 'draft' : 'error', message: errorText(e) });
        return;
      }
      if (stale()) return;
      // A delayed read may update the comparison side, but it cannot
      // replace text entered in another split or after a discard decision.
      if (source && (revision !== source.revision || source.fileVersion !== fileBase)) keepDirty = true;
      loaded.current = { head: statusHeadRef.current };
      const kind = binaryKind(s);
      if (keepDirty && source?.dirty && (kind || s.left.tooLarge || s.right.tooLarge)) {
        setConflict({ kind: d.mode === 'staged' ? 'index' : 'changed' });
        setStatus({ kind: 'ready' });
        return;
      }
      if (kind) {
        setIsSubmodule(false);
        setMediaReload((n) => n + 1);
        return setStatus({ kind, sides: s });
      }
      if (s.left.tooLarge || s.right.tooLarge) {
        setIsSubmodule(false);
        return setStatus({ kind: 'tooLarge' });
      }
      // Unsaved text keeps the right side it was edited from (its size/mtime
      // or index oid): saving it then refuses to overwrite external changes.
      const prevRight = sides.current.right;
      sides.current = keepDirty ? { left: s.left, right: prevRight } : s;
      if (
        keepDirty &&
        d.mode === 'staged' &&
        (s.right.exists !== prevRight.exists ||
          (s.right.oid !== undefined && prevRight.oid !== undefined && s.right.oid !== prevRight.oid) ||
          (s.right.mode && prevRight.mode && s.right.mode !== prevRight.mode))
      ) {
        setConflict({ kind: 'index', detail: s.right.oid });
      }
      setRightMode(sides.current.right.mode);
      setIsSubmodule(!!(sides.current.left.submodule || sides.current.right.submodule));
      setTexts({ left: sides.current.left.text, right: sides.current.right.text });
      const c = ed.current;
      const model = c?.editor.getModel();
      const copy = copyRef.current;
      if (model && c) {
        c.viewport.edit(() => {
          // Use minimal-diff applyText instead of model.setValue so Cmd+Z undo
          // history survives reloads and hunk staging/unstaging.
          applyText(c.monaco, model.original, s.left.text, originalShown.current);
          originalShown.current = true;
          if (!keepDirty) {
            const hasBom = d.mode === 'worktree' && s.right.text.startsWith(BOM);
            const displayRight = hasBom ? s.right.text.slice(1) : s.right.text;
            applyText(c.monaco, model.modified, displayRight, modifiedShown.current);
            modifiedShown.current = true;
            savedAt.current = model.modified.getAlternativeVersionId();
            setDirty(false);
            if (copy && d.mode === 'worktree') {
              copy.markLoaded({
                raw: displayRight,
                fileVersion: s.right.exists
                  ? { size: s.right.size, mtime: s.right.mtime ?? 0, ...(s.right.stamp ? { stamp: s.right.stamp } : {}), bom: hasBom }
                  : undefined,
                savedAt: savedAt.current,
              });
            } else if (copy && d.mode === 'staged') {
              loadIndexCopy(copy, {
                raw: s.right.text,
                indexMeta: {
                  exists: s.right.exists,
                  oid: s.right.oid,
                  mode: s.right.mode,
                  size: s.right.size,
                  binary: s.right.binary,
                  tooLarge: s.right.tooLarge,
                  submodule: s.right.submodule,
                  commit: s.right.commit,
                },
                savedAt: savedAt.current,
              });
            }
          }
          for (const side of [model.original, model.modified]) setLanguage(c.monaco, side, d.path);
        });
      }
      setStatus({ kind: 'ready' });
    },
    // The view's fields are in key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [m, key],
  );

  const save = useCallback(
    async (force = false) => {
      const c = ed.current;
      if (!c || !editable) return false;
      const model = c.editor.getModel()!.modified;
      const at = model.getAlternativeVersionId();
      const copy = copyRef.current;
      if (!copy || copy.model !== model) return false;
      const uri = copy.uri;
      const target = captureDiffWrite();
      if (!target.writeValid()) return false;
      if (d.mode === 'staged') {
        try {
          const res = await saveStaged(copy, d, force, c.monaco);
          if (!res || !target.writeValid()) return false;
          if (target.viewMounted()) {
            setSyncNotice(
              res.worktreeSync === 'index_only_overlap' || res.worktreeSync === 'index_only_changed' ? res.worktreeSync : undefined,
            );
          }
          return !copy.dirty && (copy.disposed ? !workingCopies.get(uri) : copy.model === model && model.getAlternativeVersionId() === at);
        } catch (e) {
          if (!target.writeValid()) return false;
          if (isIndexConflict(e)) {
            if (target.viewMounted()) setConflict({ kind: 'index', detail: e.detail });
            if (!target.viewMounted() || !gitWorkVisibility.isVisible(workKey)) {
              useStore.getState().toast(t('git.diff.stagedConflict.banner', { name: baseName(d.path) }), undefined, undefined, 'error');
            }
            return false;
          }
          useStore.getState().toast(t('git.diff.saveFailed', { error: errorText(e) }), undefined, undefined, 'error');
          return false;
        }
      }
      return saveWorktree(copy, d, force, {
        mounted: target.viewMounted,
        conflict: (kind) => {
          setConflict({ kind });
          if (kind === 'saveAs') return;
          useStore.getState().toast(
            t('git.diff.conflict', { name: baseName(d.path) }),
            {
              label: t('git.diff.reload'),
              run: () => {
                if (target.viewMounted() && target.writeUnchanged()) void reloadRef.current(true);
              },
            },
            undefined,
            !gitWorkVisibility.isVisible(workKey) ? 'error' : undefined,
          );
        },
        retry: () => void saveRef.current(true),
      });
      // eslint-disable-next-line react-hooks/exhaustive-deps
    },
    [m, key, workKey, editable, show, eolMode],
  );
  const saveRef = useRef(save);
  saveRef.current = save;
  /** Reload: the sides read again. Unsaved text is never dropped without
   * asking (docs/features/28-file-explorer.md): it is saved first, given up
   * when the user says so, or the reload does not happen. */
  const reload = async (skipPrompt = false) => {
    const target = captureDiffView();
    if ((copyRef.current?.dirty ?? dirty) && !skipPrompt) {
      const name = baseName(d.path);
      const answer = await saveChangesDialog({
        title: t('git.diff.reloadTitle', { name }),
        message: t('git.diff.reloadUnsaved', { name }),
      });
      if (answer === 'cancel' || !target.unchanged()) return;
      if (answer === 'save' && !(await saveRef.current())) return;
    }
    if (!target.current()) return;
    setConflict(undefined);
    setSyncNotice(undefined);
    await show(false, true, undefined, true);
  };
  const reloadRef = useRef(reload);
  reloadRef.current = reload;
  const gutterRef = useRef<(what: GutterAction, arg: DiffGutterArg, selection: boolean) => void>(() => {});
  const saveKeys = useMemo(() => saveHandlers(() => saveRef.current()), []);

  // The editor, once per file and mode. Editable modes (worktree and staged)
  // bind to resource-level WorkingCopies so split views and EditorPane share
  // one canonical ITextModel, baseline, and unmounted save adapter.
  useEffect(() => {
    let disposed = false;
    let created: { editor: DiffEditor; monaco: Monaco } | undefined;
    let sub: { dispose(): void } | undefined;
    let offCopy: (() => void) | undefined;
    let keys: Array<{ dispose(): void }> = [];
    let target: string | undefined;
    const onGutter = (what: GutterAction, arg: DiffGutterArg, selection: boolean) => gutterRef.current(what, arg, selection);
    loaded.current = undefined;
    originalShown.current = false;
    modifiedShown.current = false;
    setConflict(undefined);
    setSyncNotice(undefined);
    setRightMode(undefined);
    setIsSubmodule(false);
    setStatus({ kind: 'loading' });

    const tracked = d.mode === 'worktree' || d.mode === 'staged';
    const absPath = join(d.repo, d.path);
    const holder = tracked
      ? workingCopies.acquire(
          d.mode === 'worktree'
            ? { uri: fileCopyUri(m, absPath), m, path: absPath, name: baseName(d.path) }
            : { uri: gitIndexCopyUri(m, d.repo, d.path), m, repo: d.repo, path: d.path, name: baseName(d.path) },
          pane,
        )
      : undefined;
    const copy = holder?.copy;
    copyRef.current = copy;

    if (copy) {
      offCopy = copy.subscribe((ev) => {
        if (disposed) return;
        if (ev.type === 'save-failed') {
          const explorer = serviceRegistry.binding(FileExplorerService)?.impl;
          const issue = explorer?.saveIssue?.(ev.error);
          if (issue) setConflict({ kind: issue.kind });
          else if (isIndexConflict(ev.error)) setConflict({ kind: 'index', detail: ev.error.detail });
          return;
        }
        if (ev.type === 'content') {
          setDirty(copy.dirty);
          return;
        }
        if (ev.type === 'saved' || ev.type === 'synced' || ev.type === 'loaded') {
          savedAt.current = copy.savedAt;
          setDirty(copy.dirty);
          setConflict(undefined);
          const right = savedSide(copy, d.mode === 'worktree');
          sides.current.right = { ...sides.current.right, ...right };
          if (d.mode === 'staged') {
            setSyncNotice(undefined);
            setRightMode(right.mode);
          }
          setTexts({ left: sides.current.left.text, right: right.text });
        }
      });
    }

    (async () => {
      const el = host.current;
      if (!el) return;
      created = await createDiffEditor(el, { readOnly: !editable, originalEditable: false, ...viewOptions(viewOpts.current) });
      if (disposed) return created.editor.dispose();
      void addDiffGutterActions(diffGutterActions());
      const { monaco, editor } = created;
      if (copy) editors.set(copy, monaco);
      const origUri = monaco.Uri.from({
        scheme: scheme('l'),
        path: '/' + d.path,
        query: `m=${m}&pane=${pane}`,
        fragment: held ? '' : (gutterActionOf(d) ?? ''),
      });
      const resource =
        d.mode === 'worktree'
          ? { scheme: 'file', path: absPath, query: `m=${m}` }
          : { scheme: 'git-index', path: '/' + d.path, query: `m=${m}&repo=${d.repo}` };

      const rawDetached = copy?.takeDetachedState<DetachedDiffState>(m, pane);
      const detached = rawDetached && rawDetached.key === key ? rawDetached : undefined;
      if (rawDetached && !detached) rawDetached.original.dispose();

      // A locally held presentation gets a new pane key. Keep its last
      // comparison visible offline, with a separate read-only model so a
      // later reuse of the shared key cannot change this side.
      const priorPane = L.viewKey(view.id);
      let left = '';
      if (held && !detached && copy?.isDetachedFor(m, priorPane)) {
        const prior = copy.takeDetachedState<DetachedDiffState>(m, priorPane);
        if (prior?.key === key) left = prior.original.getValue();
        prior?.original.dispose();
        copy.dropOwner(m, priorPane);
      }
      const original = detached?.original ?? monaco.editor.getModel(origUri) ?? monaco.editor.createModel(left, undefined, origUri);
      const hadDirtyBuffer = !!(copy && (copy.dirty || detached));
      if (detached || left) originalShown.current = true;
      if (copy && (copy.hydrated || copy.model)) modifiedShown.current = true;
      const modified = copy
        ? attachTextModel(copy, monaco, resource)
        : monaco.editor.createModel(
            '',
            undefined,
            monaco.Uri.from({ scheme: scheme('r'), path: '/' + d.path, query: `m=${m}&pane=${pane}` }),
          );
      savedAt.current = copy?.savedAt ?? modified.getAlternativeVersionId();
      editor.setModel({ original, modified });
      const viewport = diffViewport(editor, scrollKey);
      ed.current = { ...created, viewport };
      target = original.uri.toString();
      gutterTargets.set(target, onGutter);
      // A choice made while the editor was being made.
      editor.updateOptions(viewOptions(viewOpts.current));
      const chord = monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS;
      // The read-only left side saves the right side too.
      keys = [editor.getModifiedEditor(), editor.getOriginalEditor()].map((side) => side.onKeyDown((e) => saveKeys.editor(e, chord)));
      // Alt+Z toggles soft-wrap from either side of the diff, matching EditorPane.
      if (monaco.KeyMod?.Alt && monaco.KeyCode?.KeyZ) {
        for (const side of [editor.getModifiedEditor(), editor.getOriginalEditor()]) {
          const wrapAction = side.addAction?.({
            id: `${APP_SLUG}.git.toggleDiffWordWrap`,
            label: t('git.diff.wordWrap'),
            keybindings: [monaco.KeyMod.Alt | monaco.KeyCode.KeyZ],
            run: () => void toggleDiffWordWrap(),
          });
          if (wrapAction) keys.push(wrapAction);
        }
      }
      const modEditor = editor.getModifiedEditor();
      // The hunk toolbar follows the cursor, the selection and the scroll of
      // either side and acts on the side focused last; each side's menu has
      // its actions too.
      const bump = () => hunkMoved.current.forEach((f) => f());
      modEditor.onDidFocusEditorText(() => ((lastSide.current = 'modified'), bump()));
      editor.getOriginalEditor().onDidFocusEditorText(() => ((lastSide.current = 'original'), bump()));
      for (const [side, e] of [
        ['modified', modEditor],
        ['original', editor.getOriginalEditor()],
      ] as const) {
        for (const off of [watchEditor(e, bump), addEditorMenuItems(e, () => hunkMenu.current(side))]) keys.push({ dispose: off });
      }
      if (!copy) {
        const s = modified.onDidChangeContent(() => setDirty(modified.getAlternativeVersionId() !== savedAt.current));
        if (s && typeof s.dispose === 'function') sub = s;
      }
      editor.onDidUpdateDiff(() => {
        setChanges(editor.getLineChanges()?.length ?? 0);
        setDiffVersion((v) => v + 1);
        viewport.computed();
      });
      if (hadDirtyBuffer && copy) {
        sides.current.right = detached?.right ?? savedSide(copy, d.mode === 'worktree');
        setDirty(copy.dirty);
        setStatus({ kind: 'draft' });
        await show(true);
        if (!disposed && d.mode === 'staged') void recoverIndex(copy);
      } else {
        await show();
      }
      if (disposed) return;
      viewport.ready();
      if (focused && paneShownRef.current) modEditor.focus();
    })();
    return () => {
      disposed = true;
      showAbort.current?.abort();
      offCopy?.();
      if (target && gutterTargets.get(target) === onGutter) gutterTargets.delete(target);
      const c = created ?? ed.current;
      ed.current?.viewport.dispose();
      ed.current = undefined;
      sub?.dispose();
      keys.forEach((k) => k.dispose());
      const model = c?.editor.getModel();
      c?.editor.dispose();
      if (!holder || !copy) {
        model?.original.dispose();
        model?.modified.dispose();
        return;
      }
      if (copyRef.current === copy) copyRef.current = undefined;
      holder.release({
        detachedState: model ? ({ key, original: model.original, right: sides.current.right } satisfies DetachedDiffState) : undefined,
        detachedCleanup: () => {
          model?.original.dispose();
        },
      });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [m, key]);

  useEffect(() => {
    ed.current?.editor.updateOptions(viewOptions({ inline, fold, diffWordWrap, gutter }));
  }, [inline, fold, diffWordWrap, gutter]);
  useEffect(() => {
    ed.current?.editor.getModifiedEditor().updateOptions({ readOnly: !editable });
  }, [editable]);
  useEffect(() => {
    if (focused && paneShown) ed.current?.editor.getModifiedEditor().focus();
  }, [focused, paneShown]);

  // Re-measure the diff editor when a kept hidden tab becomes visible again.
  const wasShownRef = useRef(paneShown);
  useLayoutEffect(() => {
    const becameShown = paneShown && !wasShownRef.current;
    wasShownRef.current = paneShown;
    if (becameShown) ed.current?.editor.layout?.();
  }, [paneShown]);

  // What the sides come from changed: the index or HEAD (the repository's
  // version) and, for the working tree's side, the file (its entry in the
  // status: letters, modification time and size, so an edit of a file
  // already listed counts). Both sides are read again; unsaved text stays.
  // A commit's or a compare's sides never change. Hidden kept panes pause
  // background blob fetches and perform a single stale refresh when shown again.
  const follows =
    d.mode === 'worktree' || d.mode === 'staged' ? (st?.status ? followed(st.version, d, st.status.files) : undefined) : 'fixed';
  const seen = useRef<{ key: string; follows?: string }>(undefined);
  const syncSeen = () => {
    if (keyNow.current !== key || (d.mode !== 'worktree' && d.mode !== 'staged')) return;
    const stNow = useGit.getState().repos[repoKey(m, d.repo)];
    if (stNow?.status) seen.current = { key, follows: followed(stNow.version, d, stNow.status.files) };
  };
  const prevShownRef = useRef(paneShown);
  useEffect(() => {
    const becameShown = paneShown && !prevShownRef.current;
    prevShownRef.current = paneShown;
    const prev = seen.current;
    if (!paneShown) {
      if (!prev || prev.key !== key || prev.follows === undefined) seen.current = { key, follows };
      return;
    }
    seen.current = { key, follows };
    // A new file is shown by the editor's own effect; an in-flight diff action
    // (applyPatch / wholeFile) refreshes the diff itself with side reuse once
    // runGit settles. On returning from hidden for worktree/staged diffs, run
    // one lightweight revalidation so index-only changes (e.g. `git add`) made
    // while watches were paused are caught immediately.
    if (selfActions.current > 0 || status.kind === 'loading' || status.kind === 'error') return;
    const followsChanged = !!prev && prev.key === key && prev.follows !== undefined && follows !== undefined && prev.follows !== follows;
    const revalidateOnShow = becameShown && liveDiff && !!loaded.current;
    if (!followsChanged && !revalidateOnShow) return;
    void show(dirty, revalidateOnShow);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, follows, paneShown]);

  /** Whether the working tree's file is still the one the right side was
   * read from: staging or discarding ranges of an older version would act
   * on lines that are not there. Checks lightweight stat metadata first to
   * avoid re-downloading up-to-8-MiB blobs when unchanged; falls back to
   * reading the blob when stat metadata is unavailable. */
  const current = async (valid: () => boolean, viewMounted: () => boolean, r: Blob, explorer?: FileExplorerApi): Promise<boolean> => {
    if (d.mode !== 'worktree') return true;
    if (r.binary || r.tooLarge) return false;
    const notifyChanged = async (prefetchedRight?: Blob) => {
      if (!valid()) return false;
      const name = baseName(d.path);
      if (dirty) {
        useStore.getState().toast(
          t('git.diff.changedUnsaved', { name }),
          viewMounted()
            ? {
                label: t('git.diff.reload'),
                run: () => {
                  if (valid() && viewMounted()) void reloadRef.current();
                },
              }
            : undefined,
        );
      } else {
        if (viewMounted()) await show(false, !prefetchedRight, prefetchedRight ? { right: prefetchedRight } : undefined);
        useStore.getState().toast(t('git.diff.changedReloaded', { name }));
      }
      return false;
    };
    if (explorer) {
      try {
        const [entry] = await explorer.stat(m, [join(d.repo, d.path)]);
        if (entry && !entry.error) {
          if (entry.exists !== r.exists || entry.is_dir) return await notifyChanged();
          if (!r.exists) return true;
          if (entry.size !== r.size || entry.mtime !== r.mtime) return await notifyChanged();
          if (entry.stamp && r.stamp) {
            if (entry.stamp === r.stamp) return true;
            return await notifyChanged();
          }
          // Older node omitted stamp: fall through to verify bytes via gitApi.blob.
        }
      } catch {
        // Fall back to gitApi.blob when FileExplorerService.stat is unavailable.
      }
      if (!valid()) return false;
    }
    let now: Blob;
    try {
      now = await gitApi.blob(m, d.repo, d.path, 'worktree');
    } catch {
      // The change itself says what is wrong.
      return true;
    }
    if (now.exists === r.exists && now.size === r.size && now.mtime === r.mtime && now.text === r.text) return true;
    return await notifyChanged(now);
  };

  /** The texts patches are made of. A file that mixes line endings (keep):
   * the lines of its bytes, which Monaco's line numbers count alike (no
   * lone CR); unsaved text as a save would write it. */
  const patchTexts = (c: { editor: DiffEditor }) => {
    const model = c.editor.getModel()!;
    const s = sides.current;
    const original = rules.bytes ? s.left.text : model.original.getValue();
    const modified = rules.bytes
      ? dirty
        ? restoreEols(s.right.text, model.modified.getValue())
        : s.right.text
      : model.modified.getValue();
    return { original, modified };
  };

  /** The patch of the selected ranges of a side (the one focused last):
   * staging goes forward from the index; unstaging (from the index) and
   * discarding (from the working tree) go backward from the right side. */
  const patchFor = (direction: Direction, side = lastSide.current): string | undefined => {
    const c = ed.current;
    if (!c) return undefined;
    const e = side === 'modified' ? c.editor.getModifiedEditor() : c.editor.getOriginalEditor();
    const sel = selectedLines(e.getSelections() ?? []);
    const { original, modified } = patchTexts(c);
    return rangePatch(d.path, original, modified, c.editor.getLineChanges() ?? [], sel, side, direction);
  };

  /** The patch of one whole change, in the same directions. */
  const changeFor = (change: LineChange, direction: Direction): string | undefined => {
    const c = ed.current;
    if (!c) return undefined;
    const { original, modified } = patchTexts(c);
    return changePatch(d.path, original, modified, change, direction);
  };

  /** Stages, unstages or discards what a patch of the sides holds. */
  const applyPatch = async (what: 'stage' | 'unstage' | 'discard', patchOf: (direction: Direction) => string | undefined) => {
    const owner = captureDiffWrite();
    if (!owner.writeValid()) return;
    if (!rules.ranges) return useStore.getState().toast(t('git.diff.eol.noRanges'));
    if (what === 'discard' && dirty) return useStore.getState().toast(t('git.diff.saveFirst'));
    // Compute the patch and snapshot the right-side blob before any await so
    // unmounting the editor during save or confirmation cannot drop the patch.
    const patch = patchOf(what === 'stage' ? 'forward' : 'backward');
    if (!patch) return useStore.getState().toast(t('git.diff.noRanges'));
    const right = sides.current.right;
    // In staged mode, save pending index edits first so the reverse patch
    // applies cleanly against the live index instead of failing on stale content.
    let stayedDirty = dirty;
    if (what === 'unstage' && d.mode === 'staged' && dirty) {
      const preSaveRev = owner.copy?.revision;
      if (!(await saveRef.current())) return;
      stayedDirty = false;
      if (!owner.writeValid()) return;
      if (owner.copy && !owner.copy.disposed && owner.copy.revision !== preSaveRev) return;
    }
    if (!owner.writeValid()) return;
    const postCopy = owner.copy;
    const postRev = postCopy && !postCopy.disposed ? postCopy.revision : undefined;
    const postBase = postCopy && !postCopy.disposed ? postCopy.fileVersion : undefined;
    const postIndex = postCopy && !postCopy.disposed ? indexBaseline(postCopy) : undefined;
    // A stat result may authorize a patch. The files plugin publishes
    // the same API object again on activation, so retain its registration.
    const needsStat = d.mode === 'worktree' && (!right.exists || right.mtime !== undefined);
    let binding = needsStat ? serviceRegistry.binding(FileExplorerService) : undefined;
    const valid = () =>
      owner.writeValid() &&
      (!postCopy ||
        postCopy.disposed ||
        (postCopy.revision === postRev && postCopy.fileVersion === postBase && indexBaseline(postCopy) === postIndex)) &&
      (!binding || binding === serviceRegistry.binding(FileExplorerService));
    if (what === 'discard') {
      const ok = await confirmDialog(
        {
          title: t('git.discard.title'),
          message: t('git.diff.discardRanges'),
          confirm: t('git.discard'),
          danger: true,
        },
        gitWork.authoritySignal(workKey),
      );
      if (!ok) return;
    }
    if (!valid()) return;
    if (needsStat && !binding) binding = await serviceRegistry.resolveBinding(FileExplorerService);
    if (!valid() || !(await current(valid, owner.viewMounted, right, binding?.impl)) || !valid()) return;
    selfActions.current++;
    let ok = false;
    try {
      const apply = () => valid() && runGit(m, d.repo, 'applyPatch', { patch, cached: what !== 'discard' });
      ok = what === 'discard' ? !!(await changeFiles(m, [], [join(d.repo, d.path)], async () => await apply())) : await apply();
    } finally {
      selfActions.current--;
      if (ok && owner.viewMounted()) syncSeen();
    }
    if (ok && owner.viewMounted()) {
      const reuse =
        what === 'stage' && d.mode === 'worktree'
          ? { right: sides.current.right }
          : what === 'unstage' && d.mode === 'staged'
            ? { left: sides.current.left }
            : undefined;
      await show(what !== 'discard' && stayedDirty, false, reuse);
    }
  };

  const applyRanges = (what: 'stage' | 'unstage' | 'discard', side?: Side) => applyPatch(what, (dir) => patchFor(dir, side));

  // The gutter's Stage and Unstage: of the change it is beside, or of the
  // selected ranges of the right side (the selection it is beside).
  gutterRef.current = (what, arg, selection) =>
    void (selection ? applyRanges(what, 'modified') : applyPatch(what, (dir) => changeFor(lineChangeOf(arg.mapping), dir)));

  const wholeFile = async (what: 'stage' | 'unstage') => {
    const owner = captureDiffWrite();
    if (!owner.writeValid()) return;
    let stayedDirty = dirty;
    if (((what === 'stage' && d.mode === 'worktree') || (what === 'unstage' && d.mode === 'staged')) && dirty) {
      if (!(await save())) return;
      stayedDirty = false;
    }
    if (!owner.writeValid()) return;
    // A rename is unstaged with its old path, or its deletion stays staged.
    const paths = what === 'unstage' && d.orig ? [d.path, d.orig] : [d.path];
    selfActions.current++;
    let ok = false;
    try {
      ok = await runGit(m, d.repo, what, { paths });
    } finally {
      selfActions.current--;
      if (ok && owner.viewMounted()) syncSeen();
    }
    if (ok && owner.viewMounted()) await show(stayedDirty, true);
  };

  /** Discards the working tree's changes of the whole file (a binary
   * file's, which has no ranges), after asking. */
  const discardFile = () => {
    const f = st?.status?.files.find((x) => x.path === d.path);
    void discard(m, d.repo, [f ?? { path: d.path, x: '.', y: 'M', kind: d.untracked ? 'untracked' : 'changed' }]);
  };

  const go = (dir: 'next' | 'previous') => ed.current?.editor.goToDiff(dir);
  // Find in either side (the app's find bar, not Monaco's).
  const find = useMonacoFind({
    id: monacoFindKey(m, pane),
    container: host,
    source: () => {
      const c = ed.current;
      return c ? { monaco: c.monaco, editors: [c.editor.getModifiedEditor(), c.editor.getOriginalEditor()] } : undefined;
    },
    active: status.kind === 'ready' && paneShown,
  });
  const name = baseName(d.path);
  const canRanges = !held && status.kind === 'ready' && changes > 0 && rules.ranges && !isSubmodule;
  // A binary file: no text, so no changes to go through, fold or stage.
  const binary = status.kind === 'media' || status.kind === 'binary';

  const reviewCtx: GitDiffReviewContext = useMemo(
    () => ({
      machine: m,
      pane,
      repo: d.repo,
      path: d.path,
      mode: d.mode,
      rev: d.rev,
      rev2: d.rev2,
      orig: d.orig,
      parent: d.parent,
      binary,
      tooLarge: status.kind === 'tooLarge',
      ready: status.kind === 'ready',
      inline,
      fold,
      leftText: texts.left,
      rightText: texts.right,
      monaco: ed.current?.monaco,
      editor: ed.current?.editor,
      diffVersion,
    }),
    [
      m,
      pane,
      d.repo,
      d.path,
      d.mode,
      d.rev,
      d.rev2,
      d.orig,
      d.parent,
      status.kind,
      binary,
      inline,
      fold,
      texts.left,
      texts.right,
      diffVersion,
    ],
  );

  // ---- the hunk toolbar and the editors' menus (hunks.ts) ----
  /** What they act on, on a side: the selected lines that touch a change,
   * else the change the cursor is in; nothing where ranges cannot be
   * staged (a commit's diff, an untracked file, a file whose line endings
   * forbid it, a submodule). */
  const targetOf = (side: Side): HunkTarget | undefined => {
    const c = ed.current;
    if (!canRanges || !c || (d.mode !== 'worktree' && d.mode !== 'staged') || d.untracked) return undefined;
    const e = side === 'modified' ? c.editor.getModifiedEditor() : c.editor.getOriginalEditor();
    const sels = (e.getSelections?.() ?? []).map((sel) => ({
      ranges: selectedLines([sel])[0],
      empty: sel.startLineNumber === sel.endLineNumber && sel.startColumn === sel.endColumn,
    }));
    return hunkTarget(c.editor.getLineChanges() ?? [], side, sels);
  };
  const hunkActions = (h: HunkTarget): { id: 'stage' | 'unstage' | 'discard'; label: string; run(): void }[] => {
    const apply = (what: 'stage' | 'unstage' | 'discard') => () =>
      void (h.ranges ? applyRanges(what, h.side) : applyPatch(what, (dir) => changeFor(h.change, dir)));
    if (d.mode === 'staged')
      return [{ id: 'unstage', label: t(h.ranges ? 'git.diff.unstageRanges' : 'git.diff.unstageChange'), run: apply('unstage') }];
    return [
      { id: 'stage', label: t(h.ranges ? 'git.diff.stageRanges' : 'git.diff.stageChange'), run: apply('stage') },
      { id: 'discard', label: t(h.ranges ? 'git.diff.discardRanges.button' : 'git.diff.discardChange'), run: apply('discard') },
    ];
  };
  hunkMenu.current = (side) => {
    const h = targetOf(side);
    if (!h) return [];
    const icon = { stage: <Plus />, unstage: <Minus />, discard: <Undo2 /> };
    return ['sep', ...hunkActions(h).map((a): MenuEntry => ({ label: a.label, icon: icon[a.id], danger: a.id === 'discard', run: a.run }))];
  };
  // ---- the pane's header (one row) ----
  const switchMode = async (mode: DiffMode) => {
    if (mode === d.mode) return;
    const target = captureDiffView();
    if (L.isHeld(pane)) return;
    return withReviewedClose([[m, [pane]]], { bulk: false }, async () => {
      if (!target.current()) return;
      await terms.closePresentations(m, [pane], [], (l) => {
        const leaf = L.findLeaf(l, pane);
        if (
          !leaf ||
          !L.isPluginLeaf(leaf) ||
          leaf.view.plugin !== view.plugin ||
          leaf.view.kind !== view.kind ||
          diffIdentity(diffOf(leaf.view)) !== key
        )
          return l;
        const latestFileStatus = useGit.getState().repos[repoKey(m, d.repo)]?.status?.files?.find((x) => x.path === d.path) ?? fileStatus;
        return L.setViewFields(l, pane, modeFields(mode, latestFileStatus, d));
      });
    });
  };
  const actions: ActionBarItem[] = [
    {
      id: 'git.diff.mode',
      kind: 'custom',
      label: t('git.diff.mode'),
      priority: DIFF_PRIORITY.mode,
      render: () => (
        <Dropdown<DiffMode>
          aria-label={t('git.diff.mode')}
          className="git-diff-mode"
          items={modeItems(d)}
          value={d.mode}
          onChange={(mode) => void switchMode(mode)}
        />
      ),
    },
  ];
  if (!binary) {
    actions.push(
      {
        id: 'git.diff.count',
        kind: 'custom',
        label: t('git.diff.changes', { n: changes }),
        priority: DIFF_PRIORITY.count,
        render: () => <span className="git-diff-count">{t('git.diff.changes', { n: changes })}</span>,
      },
      {
        id: 'git.diff.previous',
        label: t('git.diff.previous'),
        icon: ArrowUp,
        priority: DIFF_PRIORITY.step,
        onPress: () => go('previous'),
      },
      { id: 'git.diff.next', label: t('git.diff.next'), icon: ArrowDown, priority: DIFF_PRIORITY.step, onPress: () => go('next') },
    );
  }
  if (d.mode === 'worktree') {
    actions.push({
      id: 'git.diff.stageFile',
      kind: 'text',
      label: t('git.diff.stageFile'),
      icon: Plus,
      priority: DIFF_PRIORITY.file,
      onPress: () => void wholeFile('stage'),
    });
    if (binary) {
      actions.push({
        id: 'git.diff.discardFile',
        kind: 'text',
        label: t('git.diff.discardFile'),
        icon: Undo2,
        danger: true,
        priority: DIFF_PRIORITY.discardFile,
        onPress: discardFile,
      });
    }
  }
  if (d.mode === 'staged') {
    actions.push({
      id: 'git.diff.unstageFile',
      kind: 'text',
      label: t('git.diff.unstageFile'),
      icon: Minus,
      priority: DIFF_PRIORITY.file,
      onPress: () => void wholeFile('unstage'),
    });
  }
  if (DiffToolbarAction) {
    actions.push({
      id: 'git.diff.review',
      kind: 'custom',
      label: t('git.diff.review'),
      priority: DIFF_PRIORITY.review,
      render: () => <DiffToolbarAction ctx={reviewCtx} />,
    });
  }
  if (status.kind !== 'binary') {
    actions.push({
      id: 'git.diff.inline',
      label: t(inline ? 'git.diff.sideBySide' : 'git.diff.inline'),
      icon: inline ? Columns2 : Rows2,
      priority: DIFF_PRIORITY.inline,
      onPress: () => setDiffPref('inline', !inline),
    });
  }
  if (!binary) {
    actions.push(
      {
        id: 'git.diff.fold',
        label: t('git.diff.fold'),
        icon: FoldVertical,
        pressed: fold,
        priority: DIFF_PRIORITY.fold,
        onPress: () => setDiffPref('fold', !fold),
      },
      {
        id: 'git.diff.wrap',
        label: t('git.diff.wordWrap'),
        icon: WrapText,
        pressed: diffWordWrap,
        shortcut: keyLabel('alt+z'),
        priority: DIFF_PRIORITY.wrap,
        onPress: () => void toggleDiffWordWrap(),
      },
    );
  }
  actions.push({
    id: 'git.diff.reload',
    label: t('git.diff.reload'),
    icon: RefreshCw,
    priority: DIFF_PRIORITY.reload,
    onPress: () => void reload(),
  });
  if (d.mode === 'worktree') {
    actions.push({
      id: 'git.openFile',
      label: t('git.openFile'),
      icon: FileText,
      priority: DIFF_PRIORITY.open,
      onPress: () => void openFile(m, d.repo, d.path),
    });
  }
  if (editable && !binary) {
    actions.push({
      id: 'git.diff.save',
      label: t('git.diff.save'),
      icon: Save,
      shortcut: keyLabel(isMac ? 'cmd+s' : 'ctrl+s'),
      // Saved, it waits in the "⋯"; with edits it stays.
      priority: dirty ? DIFF_PRIORITY.saveDirty : DIFF_PRIORITY.save,
      disabledReason: dirty ? undefined : { text: t('git.diff.saveNothing') },
      onPress: () => void save(),
    });
  }
  const unsaved = dirty ? (
    <Tooltip content={t('git.diff.unsaved')}>
      <span className="git-dirty" role="img" aria-label={t('git.diff.unsaved')}>
        ●
      </span>
    </Tooltip>
  ) : undefined;

  return (
    <div
      ref={rootRef}
      className="git-diff"
      data-autofocus
      tabIndex={-1}
      onFocus={(e) => {
        if (e.target === e.currentTarget) ed.current?.editor.getModifiedEditor().focus();
      }}
      onKeyDown={saveKeys.root}
    >
      <PaneHeaderActions
        config={{ status: unsaved, actions: held ? actions.filter((a) => a.id === 'git.diff.save') : actions }}
        label={t('pane.actions')}
      />
      {status.kind === 'draft' && status.message && (
        <NoticeBar
          tone="warning"
          text={status.message}
          actions={[{ label: t('git.diff.reload'), onPress: () => void show(false, true) }]}
        />
      )}
      {(status.kind === 'ready' || status.kind === 'draft') &&
        conflict &&
        (conflict.kind === 'saveAs' ? (
          <NoticeBar
            tone="warning"
            data-notice="conflict"
            text={t('git.diff.unavailable', { name })}
            actions={
              editable
                ? [
                    {
                      label: t('git.diff.saveAs'),
                      onPress: () => {
                        const copy = copyRef.current;
                        if (copy) void serviceRegistry.binding(FileExplorerService)?.impl.saveAs(copy);
                      },
                      'data-action': 'save-as',
                    },
                  ]
                : []
            }
            onDismiss={() => setConflict(undefined)}
            dismissLabel={t('git.diff.stagedConflict.keep')}
          />
        ) : (
          <NoticeBar
            tone="warning"
            data-notice="conflict"
            text={t(conflict.kind === 'index' ? 'git.diff.stagedConflict.banner' : 'git.diff.conflict', { name })}
            actions={[
              { label: t('git.diff.stagedConflict.reload'), onPress: () => void reload(true), 'data-action': 'reload' },
              ...(editable
                ? [
                    {
                      label: t('git.diff.stagedConflict.overwrite'),
                      onPress: () => void save(true),
                      'data-action': 'overwrite',
                    },
                  ]
                : []),
              { label: t('git.diff.stagedConflict.keep'), onPress: () => setConflict(undefined), 'data-action': 'keep' },
            ]}
            onDismiss={() => setConflict(undefined)}
            dismissLabel={t('git.diff.stagedConflict.keep')}
          />
        ))}
      {status.kind === 'ready' && syncNotice && (
        <NoticeBar
          tone="neutral"
          data-notice="worktree-sync"
          text={t(syncNotice === 'index_only_overlap' ? 'git.diff.worktreeSync.overlap' : 'git.diff.worktreeSync.changed', { name })}
          onDismiss={() => setSyncNotice(undefined)}
          dismissLabel={t('git.diff.worktreeSync.dismiss')}
        />
      )}
      {status.kind === 'ready' && isSubmodule && <NoticeBar text={t('git.diff.submoduleNote')} data-notice="submodule" />}
      {status.kind === 'ready' && isSymlink && <NoticeBar text={t('git.diff.symlinkNote')} data-notice="symlink" />}
      {status.kind === 'ready' && rules.mixed && (
        <NoticeBar text={eolNote(eolMode, name, texts.left, texts.right, d.mode === 'worktree' || d.mode === 'staged')} data-notice="eol" />
      )}
      {status.kind === 'media' && <MediaDiff m={m} repo={d.repo} sides={status.sides} inline={inline} reload={mediaReload} />}
      {status.kind === 'binary' && <BinaryNote m={m} repo={d.repo} name={name} sides={status.sides} />}
      {status.kind === 'tooLarge' && <EmptyState>{t('git.diff.tooLarge', { name })}</EmptyState>}
      {status.kind === 'error' && <ErrorState onRetry={() => void show(false, true)}>{status.message}</ErrorState>}
      {status.kind === 'loading' && <LoadingState>{t('git.loading')}</LoadingState>}
      <div ref={host} className="git-diff-host" hidden={status.kind !== 'ready' && status.kind !== 'draft'} />
      {focused && paneShown && (
        <HunkBar
          ed={ed}
          root={rootRef}
          side={lastSide}
          moved={hunkMoved.current}
          targetOf={targetOf}
          actions={hunkActions}
          version={diffVersion}
        />
      )}
      {!held && DiffOverlay && <DiffOverlay ctx={reviewCtx} />}
      {find}
    </div>
  );
}

/** The toolbar beside the selected change (hunks.ts), at its first line's
 * end, while that line is in view; drawn again alone as the cursor, the
 * selection or the scroll moves (moved), not the whole pane. */
function HunkBar({
  ed,
  root,
  side,
  moved,
  targetOf,
  actions,
  version,
}: {
  ed: { current: { editor: DiffEditor } | undefined };
  root: { current: HTMLDivElement | null };
  side: { current: Side };
  moved: Set<() => void>;
  targetOf(side: Side): HunkTarget | undefined;
  actions(h: HunkTarget): { id: 'stage' | 'unstage' | 'discard'; label: string; run(): void }[];
  /** The diff's version: what changed under the cursor. */
  version: number;
}) {
  const [bar, setBar] = useState<{ target: HunkTarget; top: number; right: number } | null>(null);
  useLayoutEffect(() => {
    const update = () => {
      const target = targetOf(side.current);
      const c = ed.current;
      const at = root.current;
      if (!target || !c || !at) {
        setBar(null);
        return;
      }
      const e = target.side === 'modified' ? c.editor.getModifiedEditor() : c.editor.getOriginalEditor();
      const vis = e.getScrolledVisiblePosition?.({ lineNumber: target.line, column: 1 });
      const dom = e.getDomNode?.();
      if (!vis || !dom) {
        setBar(null);
        return;
      }
      const box = dom.getBoundingClientRect();
      const pane = at.getBoundingClientRect();
      if (vis.top < 0 || vis.top + vis.height > box.height) {
        setBar(null);
        return;
      }
      setBar({ target, top: box.top - pane.top + vis.top, right: Math.max(0, pane.right - box.right) + 16 });
    };
    update();
    moved.add(update);
    return () => void moved.delete(update);
  }, [ed, root, side, moved, targetOf, version]);
  if (!bar) return null;
  return (
    <div
      className="git-hunk-bar"
      role="toolbar"
      aria-label={t('git.diff.hunk')}
      data-hunk-bar=""
      style={{ top: bar.top, right: bar.right }}
      // The editor keeps the keyboard and its selection.
      onMouseDown={(ev) => ev.preventDefault()}
    >
      {actions(bar.target).map((a) => (
        <button key={a.id} type="button" className={a.id === 'discard' ? 'sm danger' : 'sm'} data-hunk={a.id} onClick={a.run}>
          {a.label}
        </button>
      ))}
    </div>
  );
}

/** What the diff says about a file that mixes line endings. */
function eolNote(mode: MixedLineEndings, name: string, left: string, right: string, worktree: boolean): string {
  if (mode === 'readOnly') return t('git.diff.eol.readOnly', { name });
  if (mode === 'unify')
    return t(worktree ? 'git.diff.eol.unify' : 'git.diff.eol.unifyPatch', {
      name,
      eol: eolName(unifiedEol(isMixed(right) ? right : left)),
    });
  if (!mixedRules(mode, left, right).ranges) return t('git.diff.eol.loneCR', { name });
  return t('git.diff.eol.keep', { name });
}
