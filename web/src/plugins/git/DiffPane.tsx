// The Git plugin's diff pane ({view: {plugin: 'git', kind: 'diff', repo,
// path, mode, …}}): a file's two versions in Monaco's diff editor, side by
// side or inline, unchanged regions folded (the settings the toolbar sets,
// diffPrefs.ts), with the previous and next change. Modes:
// worktree (the index left, the working tree right, editable: Cmd/Ctrl+S
// saves through the file explorer's save), staged
// (HEAD left, the index right), commit (the parent left, the commit right)
// and compare (one commit left, another right), chosen in the header (a
// dropdown: the commit's and the compare's once the pane has their
// revisions). Its header is one row (docs/features/31-git.md#the-diff-panes-header):
// the mode, the changes and their steps, Stage or Unstage File, then what
// folds first (AI review, inline, fold, wrap, reload, open file, save). The
// change the cursor is in, or the selected part of changes (patch.ts), is
// staged, unstaged or discarded from a small toolbar beside it (hunks.ts),
// from the editor's menu, and from the toolbar Monaco shows in the diff's
// gutter, next to its Revert (as VS Code's Source Control has them). A
// binary file is not compared as text: images and PDFs are shown as each
// version has them, any other binary file by its sizes (BinaryDiff.tsx);
// the whole file is staged, unstaged or discarded.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { saveHandlers } from '../saveKey';
import { APP_SLUG } from '../../brand';
import { ArrowDown, ArrowUp, Columns2, FileText, FoldVertical, Minus, Plus, RefreshCw, Rows2, Save, Undo2, WrapText } from 'lucide-react';
import type { MenuEntry } from '../../contextMenu';
import { useStore } from '../../state/store';
import { terms } from '../../state/terms';
import * as L from '../../term/layout';
import { fileCopyUri, gitIndexCopyUri, workingCopies, type WorkingCopy } from '../../editor/workingCopy';
import { confirmDialog, saveChangesDialog } from '../../dialog';
import { t } from '../../i18n';
import { isMac, keyLabel } from '../../keys';
import { mediaType } from '../../lib/mediaCache';
import { createViewScrollStore, isScrollOrigin, isScrollSnapshot, type ScrollSnapshot } from '../../lib/viewScroll';
import type { PaneViewProps } from '../api';
import { askUnsaved, keptEdit } from '../../unsaved';
import { eolName, hasLoneCR, isMixed, restoreEols, unifiedEol, useMixedLineEndings, type MixedLineEndings } from '../../eol';
import {
  addDiffGutterActions,
  createDiffEditor,
  setLanguage,
  type DiffEditor,
  type DiffGutterAction,
  type DiffGutterArg,
  type Monaco,
  type TextModel,
} from '../monaco';
import { applyText, BOM } from '../monacoBuffer';
import { monacoFindKey, useMonacoFind } from '../monacoFind';
import { addEditorMenuItems, watchEditor } from '../monacoMenu';
import { FileExplorerService, resolveService, serviceRegistry } from '../platform';
import { gitApi, errorText, isIndexConflict, writeIndexWithRetry, type Blob, type StatusFile } from './api';
import { baseName, diffOf, discard, dirtyDiffs, join, openFile, short, type DiffMode, type DiffView } from './ops';
import { BinaryNote, MediaDiff, binaryKind, type SideSpec, type Sides } from './BinaryDiff';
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
} from '../../ui';
import './git.css';

export { diffOf };

/** The title of a diff pane. */
export function diffTitle(d: DiffView): string {
  const name = baseName(d.path);
  switch (d.mode) {
    case 'worktree':
      return t('git.diff.worktreeTitle', { name });
    case 'staged':
      return t('git.diff.stagedTitle', { name });
    case 'commit':
      return `${name} (${short(d.rev ?? '')})`;
    default:
      return `${name} (${short(d.rev ?? '')} ↔ ${short(d.rev2 ?? '')})`;
  }
}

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

const EMPTY: Blob = { exists: false, text: '', size: 0 };
/** Matches backend MAX_BLOB (8 MiB): avoids downloading oversized worktree files when status already reports their size. */
const MAX_TEXT_BLOB_BYTES = 8 << 20;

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

/** The editor's options that follow the settings and the pane. */
const viewOptions = (o: { inline: boolean; fold: boolean; diffWordWrap: boolean; gutter: boolean }) => ({
  renderSideBySide: !o.inline,
  hideUnchangedRegions: { enabled: o.fold },
  diffWordWrap: (o.diffWordWrap ? 'on' : 'off') as 'on' | 'off',
  renderGutterMenu: o.gutter,
});

/** Whether path is a non-text image or PDF rendered by BinaryDiff via /file or
 * /raw (SVG is excluded because text SVGs are compared as text in Monaco). */
export function isBinaryMediaPath(path: string): boolean {
  const type = mediaType(path);
  return !!type && type !== 'image/svg+xml';
}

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

/** Where a diff's sides are read from: the index and the working tree
 * (nothing left of an untracked file), HEAD and the index, a commit's
 * parent and the commit, or two commits; the left side by the path it had
 * before a rename. */
export function sideSpecs(d: DiffView): { left?: SideSpec; right: SideSpec } {
  const left = d.orig ?? d.path;
  switch (d.mode) {
    case 'worktree':
      return { left: d.untracked ? undefined : { path: d.path, source: 'index' }, right: { path: d.path, source: 'worktree' } };
    case 'staged':
      return { left: { path: left, source: 'head' }, right: { path: d.path, source: 'index' } };
    case 'commit':
      return { left: { path: left, source: d.rev!, parent: d.parent ?? 1 }, right: { path: d.path, source: d.rev! } };
    default:
      return { left: { path: left, source: d.rev! }, right: { path: d.path, source: d.rev2! } };
  }
}

/** Both sides of a diff, with where they were read from. For known binary
 * images and PDFs in the working tree (or oversized non-media worktree files),
 * reuses size/mtime metadata from git status when available to avoid reading up
 * to 8 MiB through gitApi.blob. Optional `reuse` skips re-fetching unchanged
 * sides (e.g. working tree during hunk stage or HEAD during hunk unstage). */
export async function loadSides(
  m: string,
  d: DiffView,
  signal?: AbortSignal,
  statusFiles?: readonly StatusFile[],
  reuse?: { left?: Blob; right?: Blob },
): Promise<Sides> {
  const specs = sideSpecs(d);
  const mediaPair = isBinaryMediaPath(specs.right.path) && (!specs.left || isBinaryMediaPath(specs.left.path));
  const worktreeMeta = (): Blob | undefined => {
    if (!statusFiles || specs.right.source !== 'worktree') return undefined;
    const f = statusFiles.find((x) => x.path === specs.right.path);
    if (!f || f.submodule) return undefined;
    if (mediaPair) {
      if (f.y === 'D') return EMPTY;
      if (f.y !== '.' && typeof f.size === 'number' && f.size > 0) {
        return { exists: true, binary: true, text: '', size: f.size, mtime: f.mtime };
      }
      return undefined;
    }
    if (f.y !== '.' && f.y !== 'D' && typeof f.size === 'number' && f.size > MAX_TEXT_BLOB_BYTES) {
      return { exists: true, tooLarge: true, text: '', size: f.size, mtime: f.mtime };
    }
    return undefined;
  };
  const read = (s: SideSpec | undefined) => (s ? gitApi.blob(m, d.repo, s.path, s.source, s.parent, signal) : Promise.resolve(EMPTY));
  const rightMeta = reuse?.right ? undefined : worktreeMeta();
  const [left, right] = await Promise.all([
    reuse?.left ? Promise.resolve(reuse.left) : read(specs.left),
    reuse?.right ? Promise.resolve(reuse.right) : rightMeta ? Promise.resolve(rightMeta) : read(specs.right),
  ]);
  if (d.mode === 'worktree' && specs.left && !left.exists) {
    // A conflicted file has no entry of its own in the index: HEAD's.
    const head: SideSpec = { path: d.path, source: 'head' };
    return { left: await read(head), right, leftSpec: head, rightSpec: specs.right };
  }
  return { left, right, leftSpec: specs.left, rightSpec: specs.right };
}

/** What a diff of the working tree or the index follows: the repository's
 * version (its index and HEAD) and, for the working tree's side, the
 * file's entry in the status (letters, modification time, size). */
export function followed(version: number, d: DiffView, files: StatusFile[]): string {
  if (d.mode !== 'worktree') return String(version);
  const f = files?.find((x) => x.path === d.path);
  return `${version}\u0000${f ? `${f.x}${f.y}\u0000${f.mtime ?? ''}\u0000${f.size ?? ''}` : '-'}`;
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

export function DiffPane({ m, pane, view, focused }: PaneViewProps) {
  const d = diffOf(view);
  const viewOnly = useStore((s) => s.viewOnly);
  const eolMode = useMixedLineEndings();
  const st = useRepo(m, d.repo);
  const host = useRef<HTMLDivElement>(null);
  const ed = useRef<{ editor: DiffEditor; monaco: Monaco }>(undefined);
  const copyRef = useRef<WorkingCopy | undefined>(undefined);
  const sides = useRef<{ left: Blob; right: Blob }>({ left: EMPTY, right: EMPTY });
  const lastSide = useRef<Side>('modified');
  const savedAt = useRef(0);
  const originalShown = useRef(false);
  const modifiedShown = useRef(false);
  const discardOnRelease = useRef(false);
  const eolModeRef = useRef(eolMode);
  eolModeRef.current = eolMode;
  const [status, setStatus] = useState<Status>({ kind: 'loading' });
  const [conflict, setConflict] = useState<{ kind: 'index' | 'worktree'; detail?: string } | undefined>(undefined);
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
  // writable side; a viewer or submodule commit-pointer diff has neither.
  const gutter = !viewOnly && !isSubmodule;
  const shown = useRef({ inline, fold, diffWordWrap, gutter });
  shown.current = { inline, fold, diffWordWrap, gutter };
  const statusFilesRef = useRef(st?.status?.files);
  statusFilesRef.current = st?.status?.files;
  const statusHeadRef = useRef(st?.status?.head);
  statusHeadRef.current = st?.status?.head;
  const loadedSides = useRef(false);
  const loadedHead = useRef<string | undefined>(undefined);
  const scrollReady = useRef(false);
  const restoringScroll = useRef(false);
  const pendingScroll = useRef<ScrollSnapshot | undefined>(undefined);
  const selfActions = useRef(0);
  /** The text a save writes: each line's own ending kept (keep), else as
   * the editor has it. */
  const toSave = (text: string, right: Blob) => (eolMode === 'keep' ? restoreEols(right.text, text) : text);
  // Panes with unsaved edits keep their file when another one opens (ops.ts
  // openDiff), also while their edit is kept (unsaved.ts).
  useEffect(() => {
    if (dirty) dirtyDiffs.add(pane);
    else if (!keptEdit(m, pane)) dirtyDiffs.delete(pane);
    return () => {
      if (!keptEdit(m, pane)) dirtyDiffs.delete(pane);
    };
  }, [dirty, m, pane]);
  const fileStatus = st?.status?.files?.find((x) => x.path === d.path);
  const isSymlink = d.mode === 'staged' && rightMode === '120000';
  const isConflicted = fileStatus?.kind === 'unmerged';
  const editable =
    (d.mode === 'worktree' || d.mode === 'staged') &&
    !viewOnly &&
    rules.editable &&
    !isSubmodule &&
    !isSymlink &&
    !(d.mode === 'staged' && isConflicted);
  const key = `${d.repo}\u0000${d.path}\u0000${d.mode}\u0000${d.rev ?? ''}\u0000${d.rev2 ?? ''}\u0000${d.parent ?? ''}\u0000${d.orig ?? ''}`;
  const scrollKey = diffScrollKey(m, d);
  // The latest call of show and the file shown: an earlier call's answer
  // (another file's after a switch, an older version's) is dropped, and its
  // in-flight fetch is aborted so old git processes free machine slots.
  const shows = useRef(0);
  const showAbort = useRef<AbortController | undefined>(undefined);
  const keyNow = useRef(key);
  keyNow.current = key;
  useEffect(() => () => showAbort.current?.abort(), []);

  const show = useCallback(
    async (keepDirty = false, fresh = false, reuse?: { left?: Blob; right?: Blob }) => {
      showAbort.current?.abort();
      const ac = new AbortController();
      showAbort.current = ac;
      const call = ++shows.current;
      const stale = () => call !== shows.current || keyNow.current !== key || ac.signal.aborted;
      // Reuse an unchanged side when refreshing so staging/unstaging or index
      // updates never re-download huge unchanged working-tree or HEAD blobs.
      let effectiveReuse: { left?: Blob; right?: Blob } | undefined = reuse ? { ...reuse } : undefined;
      if (!fresh && loadedSides.current) {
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
          if (curHead && loadedHead.current === curHead && !curL.binary && !curL.tooLarge) {
            effectiveReuse = { ...effectiveReuse, left: curL };
          }
        }
      }
      let s: Sides;
      try {
        s = await loadSides(m, d, ac.signal, fresh ? undefined : statusFilesRef.current, fresh ? undefined : effectiveReuse);
      } catch (e) {
        if (!stale()) setStatus({ kind: 'error', message: errorText(e) });
        return;
      }
      if (stale()) return;
      loadedSides.current = true;
      loadedHead.current = statusHeadRef.current;
      const kind = binaryKind(s);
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
      if (keepDirty && d.mode === 'staged' && s.right.oid !== undefined && prevRight.oid !== undefined && s.right.oid !== prevRight.oid) {
        setConflict({ kind: 'index', detail: s.right.oid });
      }
      setRightMode(sides.current.right.mode);
      setIsSubmodule(!!(sides.current.left.submodule || sides.current.right.submodule));
      setTexts({ left: sides.current.left.text, right: sides.current.right.text });
      const c = ed.current;
      const model = c?.editor.getModel();
      const copy = copyRef.current;
      if (model && c) {
        if (scrollReady.current && !pendingScroll.current) {
          const mod = c.editor.getModifiedEditor();
          const curTop = mod.getScrollTop?.();
          if (typeof curTop === 'number' && curTop > 0) {
            const curLeft = Math.max(0, mod.getScrollLeft?.() ?? 0);
            pendingScroll.current = curLeft > 0 ? { scrollTop: curTop, scrollLeft: curLeft } : { scrollTop: curTop };
          }
        }
        restoringScroll.current = true;
        try {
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
                fileVersion: s.right.exists ? { size: s.right.size, mtime: s.right.mtime ?? 0, bom: hasBom } : undefined,
                savedAt: savedAt.current,
              });
            } else if (copy && d.mode === 'staged') {
              copy.markLoaded({
                raw: s.right.text,
                indexMeta: {
                  exists: s.right.exists,
                  oid: s.right.oid ?? '',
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
          if (pendingScroll.current) {
            const mod = c.editor.getModifiedEditor();
            mod.setScrollTop?.(pendingScroll.current.scrollTop);
            if (pendingScroll.current.scrollLeft) mod.setScrollLeft?.(pendingScroll.current.scrollLeft);
          }
        } finally {
          restoringScroll.current = false;
        }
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
      const r = sides.current.right;
      if (d.mode === 'staged') {
        const baseRaw = copy?.raw ?? r.text;
        const text = toSave(model.getValue(), { ...r, text: baseRaw });
        const expectedOid = force ? undefined : (copy?.indexMeta?.oid ?? r.oid);
        const modeVal = copy?.indexMeta?.mode ?? r.mode;
        const mode = modeVal === '100755' ? '100755' : modeVal === '100644' ? '100644' : undefined;
        try {
          const res = await writeIndexWithRetry(m, d.repo, d.path, { text, expectedOid, mode, force });
          const byteSize = new TextEncoder().encode(text).byteLength;
          sides.current.right = { ...r, exists: true, text, size: byteSize, oid: res.oid, mode: res.mode };
          setRightMode(res.mode);
          setTexts({ left: sides.current.left.text, right: text });
          setConflict(undefined);
          setSyncNotice(
            res.worktreeSync === 'index_only_overlap' || res.worktreeSync === 'index_only_changed' ? res.worktreeSync : undefined,
          );
          savedAt.current = at;
          copy?.markSaved({
            raw: text,
            savedAt: at,
            indexMeta: { exists: true, oid: res.oid, mode: res.mode, size: byteSize },
          });
          setDirty(model.getAlternativeVersionId() !== at);
          // Synchronize any open file:// EditorPane and fileCache when writeIndex updated disk.
          const absPath = join(d.repo, d.path);
          if (res.worktreeSync === 'synced_equal' && res.worktreeStat) {
            const monacoRef = c.monaco;
            workingCopies.notifyExternalFileSync(
              { kind: 'written', m, path: absPath, text, stat: res.worktreeStat },
              (fileModel, nextText) => applyText(monacoRef, fileModel as TextModel, nextText, true),
            );
          } else if (res.worktreeSync === 'synced_merged' && res.worktreeStat) {
            workingCopies.notifyExternalFileSync({ kind: 'changed', m, path: absPath, stat: res.worktreeStat });
          }
          void refresh(m, d.repo, { fresh: true });
          return true;
        } catch (e) {
          if (isIndexConflict(e)) {
            setConflict({ kind: 'index', detail: e.detail });
            return false;
          }
          useStore.getState().toast(t('git.diff.saveFailed', { error: errorText(e) }), undefined, undefined, 'error');
          return false;
        }
      }
      const baseRaw = copy?.raw ?? r.text;
      const bom = !!(copy?.fileVersion?.bom ?? r.text.startsWith(BOM));
      const body = toSave(model.getValue(), { ...r, text: baseRaw });
      const writeText = (bom ? BOM : '') + body;
      const explorer = serviceRegistry.get(FileExplorerService) ?? (await resolveService(FileExplorerService));
      if (!explorer) {
        useStore.getState().toast(t('git.diff.saveFailed', { error: t('error.plugin_disabled') }), undefined, undefined, 'error');
        return false;
      }
      const expect = force
        ? 'force'
        : copy?.fileVersion
          ? { mtime: copy.fileVersion.mtime, size: copy.fileVersion.size }
          : r.exists
            ? { mtime: r.mtime ?? 0, size: r.size }
            : 'new';
      try {
        const res = await explorer.write(m, join(d.repo, d.path), writeText, expect);
        const nextVer = res.entry ? { size: res.entry.size, mtime: res.entry.mtime, bom } : copy?.fileVersion;
        if (res.entry) sides.current.right = { ...r, exists: true, text: writeText, size: res.entry.size, mtime: res.entry.mtime };
        setTexts({ left: sides.current.left.text, right: writeText });
        setConflict(undefined);
        savedAt.current = at;
        copy?.markSaved({ raw: body, savedAt: at, fileVersion: nextVer });
        setDirty(model.getAlternativeVersionId() !== at);
        // Only the working tree changed: the status is read again.
        void refresh(m, d.repo, { fresh: true });
        return true;
      } catch (e) {
        if (explorer.isConflictError?.(e)) {
          setConflict({ kind: 'worktree' });
          useStore.getState().toast(t('git.diff.conflict', { name: baseName(d.path) }), {
            label: t('git.diff.reload'),
            run: () => void reloadRef.current(true),
          });
        } else {
          // A write that stopped partway changed the file: saving again
          // overwrites it, whatever it holds now.
          const again = explorer.isPartialWriteError?.(e)
            ? { label: t('files.saveAgain'), run: () => void saveRef.current(true) }
            : undefined;
          const msg = explorer.errorText?.(e) ?? errorText(e);
          useStore.getState().toast(t('git.diff.saveFailed', { error: msg }), again, undefined, 'error');
        }
        return false;
      }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    },
    [m, key, editable, show, eolMode],
  );
  const saveRef = useRef(save);
  saveRef.current = save;
  /** Reload: the sides read again. Unsaved text is never dropped without
   * asking (docs/features/28-file-explorer.md): it is saved first, given up
   * when the user says so, or the reload does not happen. */
  const reload = async (skipPrompt = false) => {
    if (dirty && !skipPrompt) {
      const name = baseName(d.path);
      const answer = await saveChangesDialog({
        title: t('git.diff.reloadTitle', { name }),
        message: t('git.diff.reloadUnsaved', { name }),
      });
      if (answer === 'cancel') return;
      if (answer === 'save' && !(await saveRef.current())) return;
    }
    setConflict(undefined);
    setSyncNotice(undefined);
    await show(false, true);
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
    loadedSides.current = false;
    loadedHead.current = undefined;
    originalShown.current = false;
    modifiedShown.current = false;
    discardOnRelease.current = false;
    scrollReady.current = false;
    pendingScroll.current = diffScrollStore.get(scrollKey);
    setConflict(undefined);
    setSyncNotice(undefined);
    setRightMode(undefined);
    setIsSubmodule(false);
    setStatus({ kind: 'loading' });

    const tracked = d.mode === 'worktree' || d.mode === 'staged';
    const absPath = join(d.repo, d.path);
    const copy = tracked
      ? workingCopies.acquire(
          d.mode === 'worktree'
            ? { uri: fileCopyUri(m, absPath), kind: 'file', m, path: absPath, name: baseName(d.path) }
            : { uri: gitIndexCopyUri(m, d.repo, d.path), kind: 'git-index', m, repo: d.repo, path: d.path, name: baseName(d.path) },
          pane,
        )
      : undefined;
    copyRef.current = copy;

    const backgroundSave = async (force = false): Promise<boolean> => {
      if (!copy?.model) return false;
      const model = copy.model;
      const at = model.getAlternativeVersionId();
      const keep = eolModeRef.current === 'keep';
      if (d.mode === 'staged') {
        const text = keep ? restoreEols(copy.raw, model.getValue()) : model.getValue();
        const modeVal = copy.indexMeta?.mode;
        const mode = modeVal === '100755' ? '100755' : modeVal === '100644' ? '100644' : undefined;
        try {
          const res = await writeIndexWithRetry(m, d.repo, d.path, {
            text,
            expectedOid: force ? undefined : copy.indexMeta?.oid,
            mode,
            force,
          });
          const byteSize = new TextEncoder().encode(text).byteLength;
          copy.markSaved({ raw: text, savedAt: at, indexMeta: { exists: true, oid: res.oid, mode: res.mode, size: byteSize } });
          if (res.worktreeSync === 'synced_equal' && res.worktreeStat) {
            const monacoRef = created?.monaco;
            workingCopies.notifyExternalFileSync(
              { kind: 'written', m, path: absPath, text, stat: res.worktreeStat },
              monacoRef ? (fileModel, nextText) => applyText(monacoRef, fileModel as TextModel, nextText, true) : undefined,
            );
          } else if (res.worktreeSync === 'synced_merged' && res.worktreeStat) {
            workingCopies.notifyExternalFileSync({ kind: 'changed', m, path: absPath, stat: res.worktreeStat });
          }
          void refresh(m, d.repo, { fresh: true });
          return true;
        } catch (e) {
          useStore.getState().toast(t('git.diff.saveFailed', { error: errorText(e) }), undefined, undefined, 'error');
          return false;
        }
      }
      const explorer = serviceRegistry.get(FileExplorerService) ?? (await resolveService(FileExplorerService));
      if (!explorer) {
        useStore.getState().toast(t('git.diff.saveFailed', { error: t('error.plugin_disabled') }), undefined, undefined, 'error');
        return false;
      }
      const body = keep ? restoreEols(copy.raw, model.getValue()) : model.getValue();
      const bom = !!copy.fileVersion?.bom;
      const expect = force ? 'force' : copy.fileVersion ? { mtime: copy.fileVersion.mtime, size: copy.fileVersion.size } : 'new';
      try {
        const res = await explorer.write(m, absPath, (bom ? BOM : '') + body, expect);
        const nextVer = res.entry ? { size: res.entry.size, mtime: res.entry.mtime, bom } : copy.fileVersion;
        copy.markSaved({ raw: body, savedAt: at, fileVersion: nextVer });
        void refresh(m, d.repo, { fresh: true });
        return true;
      } catch (e) {
        const msg = explorer.errorText?.(e) ?? errorText(e);
        useStore.getState().toast(t('git.diff.saveFailed', { error: msg }), undefined, undefined, 'error');
        return false;
      }
    };
    copy?.setHolderSaveAdapter(m, pane, (force) => saveRef.current(force));
    if (copy) {
      offCopy = copy.subscribe((ev) => {
        if (disposed) return;
        if (ev.type === 'content') {
          setDirty(copy.dirty);
          return;
        }
        if (ev.type === 'saved' || ev.type === 'synced') {
          savedAt.current = copy.savedAt;
          setDirty(copy.dirty);
          setConflict(undefined);
          if (d.mode === 'worktree') {
            const fullText = (copy.fileVersion?.bom ? BOM : '') + copy.raw;
            sides.current.right = {
              ...sides.current.right,
              exists: !!copy.fileVersion,
              text: fullText,
              size: copy.fileVersion?.size ?? fullText.length,
              mtime: copy.fileVersion?.mtime,
            };
            setTexts({ left: sides.current.left.text, right: fullText });
          } else if (d.mode === 'staged' && copy.indexMeta) {
            sides.current.right = {
              ...sides.current.right,
              exists: copy.indexMeta.exists,
              text: copy.raw,
              size: copy.indexMeta.size,
              oid: copy.indexMeta.oid,
              mode: copy.indexMeta.mode,
            };
            setRightMode(copy.indexMeta.mode);
            setTexts({ left: sides.current.left.text, right: copy.raw });
          }
        }
      });
    }

    (async () => {
      const el = host.current;
      if (!el) return;
      created = await createDiffEditor(el, { readOnly: !editable, originalEditable: false, ...viewOptions(shown.current) });
      if (disposed) return created.editor.dispose();
      void addDiffGutterActions(diffGutterActions());
      const { monaco, editor } = created;
      const origUri = monaco.Uri.from({
        scheme: scheme('l'),
        path: '/' + d.path,
        query: `m=${m}&pane=${pane}`,
        fragment: gutterActionOf(d) ?? '',
      });
      const modUri =
        d.mode === 'worktree'
          ? monaco.Uri.from({ scheme: 'file', path: absPath, query: `m=${m}` })
          : d.mode === 'staged'
            ? monaco.Uri.from({ scheme: 'git-index', path: '/' + d.path, query: `m=${m}&repo=${d.repo}` })
            : monaco.Uri.from({ scheme: scheme('r'), path: '/' + d.path, query: `m=${m}&pane=${pane}` });

      const rawDetached = copy?.takeDetachedState<DetachedDiffState>(m, pane);
      const detached = rawDetached && rawDetached.key === key ? rawDetached : undefined;
      if (rawDetached && !detached) rawDetached.original.dispose();

      const original = detached?.original ?? monaco.editor.getModel(origUri) ?? monaco.editor.createModel('', undefined, origUri);
      const existingMod = copy?.model && !copy.model.isDisposed?.() ? (copy.model as TextModel) : monaco.editor.getModel(modUri);
      const modified = existingMod ?? monaco.editor.createModel('', undefined, modUri);
      const hadDirtyBuffer = !!(copy && (copy.dirty || detached));
      if (detached) originalShown.current = true;
      if (copy && (copy.hydrated || existingMod)) modifiedShown.current = true;

      if (copy) {
        if (copy.model !== modified) {
          copy.attachModel(modified, copy.dirty ? copy.savedAt : modified.getAlternativeVersionId());
        }
        savedAt.current = copy.savedAt;
      } else {
        savedAt.current = modified.getAlternativeVersionId();
      }
      editor.setModel({ original, modified });
      ed.current = created;
      target = original.uri.toString();
      gutterTargets.set(target, onGutter);
      // A choice made while the editor was being made.
      editor.updateOptions(viewOptions(shown.current));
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
      const scrollSub = modEditor.onDidScrollChange?.((ev) => {
        if (!scrollReady.current || restoringScroll.current) return;
        pendingScroll.current = undefined;
        const scrollTop = Math.max(0, modEditor.getScrollTop?.() ?? ev.scrollTop ?? 0);
        const scrollLeft = Math.max(0, modEditor.getScrollLeft?.() ?? ev.scrollLeft ?? 0);
        diffScrollStore.set(scrollKey, scrollLeft > 0 ? { scrollTop, scrollLeft } : { scrollTop });
      });
      if (scrollSub) keys.push(scrollSub);
      if (!copy) {
        const s = modified.onDidChangeContent(() => setDirty(modified.getAlternativeVersionId() !== savedAt.current));
        if (s && typeof s.dispose === 'function') sub = s;
      }
      editor.onDidUpdateDiff(() => {
        setChanges(editor.getLineChanges()?.length ?? 0);
        setDiffVersion((v) => v + 1);
        const snap = pendingScroll.current;
        if (snap) {
          pendingScroll.current = undefined;
          restoringScroll.current = true;
          try {
            modEditor.setScrollTop?.(snap.scrollTop);
            if (snap.scrollLeft) modEditor.setScrollLeft?.(snap.scrollLeft);
          } finally {
            restoringScroll.current = false;
          }
        }
      });
      if (hadDirtyBuffer && copy) {
        const restoredRight: Blob =
          detached?.right ??
          (d.mode === 'worktree'
            ? {
                exists: !!copy.fileVersion,
                text: (copy.fileVersion?.bom ? BOM : '') + copy.raw,
                size: copy.fileVersion?.size ?? copy.raw.length,
                mtime: copy.fileVersion?.mtime,
              }
            : {
                exists: copy.indexMeta?.exists ?? true,
                text: copy.raw,
                size: copy.indexMeta?.size ?? copy.raw.length,
                oid: copy.indexMeta?.oid,
                mode: copy.indexMeta?.mode,
              });
        sides.current = { ...sides.current, right: restoredRight };
        setDirty(copy.dirty);
        await show(true);
        sides.current = { ...sides.current, right: restoredRight };
        setRightMode(restoredRight.mode);
        setTexts({ left: sides.current.left.text, right: restoredRight.text });
      } else {
        await show();
      }
      if (!disposed) {
        const snap = pendingScroll.current;
        if (snap) {
          restoringScroll.current = true;
          try {
            modEditor.setScrollTop?.(snap.scrollTop);
            if (snap.scrollLeft) modEditor.setScrollLeft?.(snap.scrollLeft);
          } finally {
            restoringScroll.current = false;
          }
        }
        scrollReady.current = true;
      }
      if (focused) modEditor.focus();
    })();
    return () => {
      disposed = true;
      showAbort.current?.abort();
      offCopy?.();
      if (target && gutterTargets.get(target) === onGutter) gutterTargets.delete(target);
      const c = created ?? ed.current;
      if (scrollReady.current && c) {
        const mod = c.editor.getModifiedEditor();
        const scrollTop = mod.getScrollTop?.();
        if (typeof scrollTop === 'number' && Number.isFinite(scrollTop)) {
          const scrollLeft = Math.max(0, mod.getScrollLeft?.() ?? 0);
          const clampedTop = Math.max(0, scrollTop);
          diffScrollStore.set(scrollKey, scrollLeft > 0 ? { scrollTop: clampedTop, scrollLeft } : { scrollTop: clampedTop });
          diffScrollStore.flush();
        }
      }
      scrollReady.current = false;
      pendingScroll.current = undefined;
      ed.current = undefined;
      sub?.dispose();
      keys.forEach((k) => k.dispose());
      const model = c?.editor.getModel();
      c?.editor.dispose();
      if (!copy) {
        model?.original.dispose();
        model?.modified.dispose();
        return;
      }
      if (copyRef.current === copy) copyRef.current = undefined;
      const keep = !discardOnRelease.current;
      if (copy.dirty && keep) dirtyDiffs.add(pane);
      workingCopies.release(copy.uri, m, pane, {
        keepIfDirty: keep,
        detachedSave: backgroundSave,
        detachedState: model ? ({ key, original: model.original, right: sides.current.right } satisfies DetachedDiffState) : undefined,
        detachedCleanup: () => {
          dirtyDiffs.delete(pane);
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
    if (focused) ed.current?.editor.getModifiedEditor().focus();
  }, [focused]);

  // What the sides come from changed: the index or HEAD (the repository's
  // version) and, for the working tree's side, the file (its entry in the
  // status: letters, modification time and size, so an edit of a file
  // already listed counts). Both sides are read again; unsaved text stays.
  // A commit's or a compare's sides never change.
  const follows =
    d.mode === 'worktree' || d.mode === 'staged' ? (st?.status ? followed(st.version, d, st.status.files) : undefined) : 'fixed';
  const seen = useRef<{ key: string; follows?: string }>(undefined);
  const syncSeen = () => {
    if (keyNow.current !== key || (d.mode !== 'worktree' && d.mode !== 'staged')) return;
    const stNow = useGit.getState().repos[repoKey(m, d.repo)];
    if (stNow?.status) seen.current = { key, follows: followed(stNow.version, d, stNow.status.files) };
  };
  useEffect(() => {
    const prev = seen.current;
    seen.current = { key, follows };
    // A new file is shown by the editor's own effect; an in-flight diff action
    // (applyPatch / wholeFile) refreshes the diff itself with side reuse once
    // runGit settles.
    if (
      selfActions.current > 0 ||
      !prev ||
      prev.key !== key ||
      prev.follows === undefined ||
      follows === undefined ||
      prev.follows === follows
    )
      return;
    if (status.kind !== 'loading' && status.kind !== 'error') void show(dirty);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, follows]);

  /** Whether the working tree's file is still the one the right side was
   * read from: staging or discarding ranges of an older version would act
   * on lines that are not there. Checks lightweight stat metadata first to
   * avoid re-downloading up-to-8-MiB blobs when unchanged; falls back to
   * reading the blob when stat metadata is unavailable. */
  const current = async (): Promise<boolean> => {
    if (d.mode !== 'worktree') return true;
    const r = sides.current.right;
    if (r.binary || r.tooLarge) return false;
    const notifyChanged = async (prefetchedRight?: Blob) => {
      const name = baseName(d.path);
      if (dirty) {
        useStore
          .getState()
          .toast(t('git.diff.changedUnsaved', { name }), { label: t('git.diff.reload'), run: () => void reloadRef.current() });
      } else {
        await show(false, !prefetchedRight, prefetchedRight ? { right: prefetchedRight } : undefined);
        useStore.getState().toast(t('git.diff.changedReloaded', { name }));
      }
      return false;
    };
    if (!r.exists || r.mtime !== undefined) {
      const explorer = serviceRegistry.get(FileExplorerService) ?? (await resolveService(FileExplorerService));
      if (explorer) {
        try {
          const [entry] = await explorer.stat(m, [join(d.repo, d.path)]);
          if (entry && !entry.error) {
            const unchanged =
              entry.exists === r.exists && !entry.is_dir && (!r.exists || (entry.size === r.size && entry.mtime === r.mtime));
            if (unchanged) return true;
            return await notifyChanged();
          }
        } catch {
          // Fall back to gitApi.blob when FileExplorerService.stat is unavailable.
        }
      }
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
    if (!rules.ranges) return useStore.getState().toast(t('git.diff.eol.noRanges'));
    if (what === 'discard' && dirty) return useStore.getState().toast(t('git.diff.saveFirst'));
    // In staged mode, save pending index edits first so the reverse patch
    // applies cleanly against the live index instead of failing on stale content.
    let stayedDirty = dirty;
    if (what === 'unstage' && d.mode === 'staged' && dirty) {
      if (!(await saveRef.current())) return;
      stayedDirty = false;
    }
    const patch = patchOf(what === 'stage' ? 'forward' : 'backward');
    if (!patch) return useStore.getState().toast(t('git.diff.noRanges'));
    if (what === 'discard') {
      const ok = await confirmDialog({
        title: t('git.discard.title'),
        message: t('git.diff.discardRanges'),
        confirm: t('git.discard'),
        danger: true,
      });
      if (!ok) return;
    }
    if (!(await current())) return;
    selfActions.current++;
    let ok = false;
    try {
      ok = await runGit(m, d.repo, 'applyPatch', { patch, cached: what !== 'discard' });
    } finally {
      selfActions.current--;
      if (ok) syncSeen();
    }
    if (ok) {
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
    let stayedDirty = dirty;
    if (((what === 'stage' && d.mode === 'worktree') || (what === 'unstage' && d.mode === 'staged')) && dirty) {
      if (!(await save())) return;
      stayedDirty = false;
    }
    // A rename is unstaged with its old path, or its deletion stays staged.
    const paths = what === 'unstage' && d.orig ? [d.path, d.orig] : [d.path];
    selfActions.current++;
    let ok = false;
    try {
      ok = await runGit(m, d.repo, what, { paths });
    } finally {
      selfActions.current--;
      if (ok) syncSeen();
    }
    if (ok) await show(stayedDirty, true);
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
    active: status.kind === 'ready',
  });
  const name = baseName(d.path);
  const canRanges = !viewOnly && status.kind === 'ready' && changes > 0 && rules.ranges && !isSubmodule;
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
   * forbid it, a submodule, a view-only page). */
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
    if (dirty) {
      const ok = await askUnsaved([{ name: baseName(d.path), save: () => saveRef.current() }]);
      if (!ok) return;
      if (copyRef.current?.dirty) discardOnRelease.current = true;
    }
    terms.mutate(m, (l) => L.setViewFields(l, pane, modeFields(mode, fileStatus, d)));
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
  if (!viewOnly && d.mode === 'worktree') {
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
  if (!viewOnly && d.mode === 'staged') {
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
      <PaneHeaderActions config={{ status: unsaved, actions }} label={t('pane.actions')} />
      {status.kind === 'ready' && conflict && (
        <NoticeBar
          tone="warning"
          data-notice="conflict"
          text={t(conflict.kind === 'index' ? 'git.diff.stagedConflict.banner' : 'git.diff.conflict', { name })}
          actions={[
            { label: t('git.diff.stagedConflict.reload'), onPress: () => void reload(true), 'data-action': 'reload' },
            ...(editable
              ? [{ label: t('git.diff.stagedConflict.overwrite'), onPress: () => void save(true), 'data-action': 'overwrite' }]
              : []),
            { label: t('git.diff.stagedConflict.keep'), onPress: () => setConflict(undefined), 'data-action': 'keep' },
          ]}
          onDismiss={() => setConflict(undefined)}
          dismissLabel={t('git.diff.stagedConflict.keep')}
        />
      )}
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
      <div ref={host} className="git-diff-host" hidden={status.kind !== 'ready'} />
      {focused && (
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
      {DiffOverlay && <DiffOverlay ctx={reviewCtx} />}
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
  const [, setTick] = useState(0);
  useEffect(() => {
    const f = () => setTick((n) => n + 1);
    moved.add(f);
    return () => void moved.delete(f);
  }, [moved]);
  const target = targetOf(side.current);
  const c = ed.current;
  const at = root.current;
  if (!target || !c || !at) return null;
  const e = target.side === 'modified' ? c.editor.getModifiedEditor() : c.editor.getOriginalEditor();
  const vis = e.getScrolledVisiblePosition?.({ lineNumber: target.line, column: 1 });
  const dom = e.getDomNode?.();
  if (!vis || !dom) return null;
  const box = dom.getBoundingClientRect();
  const pane = at.getBoundingClientRect();
  if (vis.top < 0 || vis.top + vis.height > box.height) return null;
  return (
    <div
      className="git-hunk-bar"
      role="toolbar"
      aria-label={t('git.diff.hunk')}
      data-hunk-bar=""
      style={{ top: box.top - pane.top + vis.top, right: Math.max(0, pane.right - box.right) + 16 }}
      // The editor keeps the keyboard and its selection.
      onMouseDown={(ev) => ev.preventDefault()}
    >
      {actions(target).map((a) => (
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
