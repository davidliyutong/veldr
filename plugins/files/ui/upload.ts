import { commandWindow } from '@workspace/ui/window';
// @state upload-selection | Source group and destination | replacement decision or connection change | choose sources again | drop pending choices without replaying the upload | User selection and remote directory
// @state-input write-context | Changed connections require a fresh conflict decision
// Uploads into the file explorer (docs/features/28-file-explorer.md):
// files and folders dropped from the computer or chosen with Upload Files…
// and Upload Folder…, into a folder of the machine, with the folders'
// structure. Names already taken there are asked about (replace, keep
// both, skip when other names go too, the answer for all of them with a
// box; cancel stops the whole upload); each file or folder
// dropped is one upload of the uploads panel (transfers.ts), with its
// progress and Cancel. In the desktop app, files of its own machine are
// copied where they are instead.

import { choiceDialog } from '@workspace/ui/dialogState';
import { changeFiles, workingCopies, type FileChange } from '@host/documents';
import { host } from '@host/desktop';
import { t } from '@host/i18n';
import { uploadName, type RemoteFile } from '@host/files';
import { shortPath } from '@host/machine';
import { captureMachine, captureWrite } from '@host/writeContext';
import { useStore } from '@host/windowState';
import { capturePlacement, showTransferPanel, type PlacedUpload } from '@host/transfers';
import { errorText, filesApi, FilesError } from './api';
import { dropCachedFile } from './fileCache';
import { activeTree, inTree, join, reloadDirs, select, within } from './tree';

/** A file to upload (of this computer, or another machine's), or a
 * folder (no file): its path relative to the folder it goes into
 * ("photos/2024/a.jpg"). */
export interface Picked {
  rel: string;
  /** Complete remote source, when this item starts a tree or is a top-level file. */
  sourceRoot?: string;
  file?: File | RemoteFile;
}

/** What to do with a name taken in the folder uploaded into. */
export type Conflict = 'replace' | 'keep' | 'skip';

/** The most files and folders one drop or choice uploads. */
export const MAX_PICKED = 10_000;

const toast = (msg: string, kind: 'error' | 'info' = 'error') => useStore.getState().toast(msg, undefined, undefined, kind);

// ---- what was dropped or chosen ----

/** What a drop from the computer holds: its files, and its folders with
 * everything in them. The entries are taken during the drop event (they
 * are gone after it), the folders read after; items that could not be
 * read are counted. */
export function droppedEntries(items: ArrayLike<DataTransferItem>): Promise<{ picked: Picked[]; unreadable: number }> {
  return readEntries(itemRoots(items));
}

/** Extracts FileSystemEntry or File roots synchronously from DataTransferItemList. */
export function itemRoots(items: ArrayLike<DataTransferItem>): Array<FileSystemEntry | File> {
  const roots: Array<FileSystemEntry | File> = [];
  for (const item of Array.from(items)) {
    if (item.kind !== 'file') continue;
    const entry = item.webkitGetAsEntry?.();
    const file = entry ? undefined : item.getAsFile();
    if (entry) roots.push(entry);
    else if (file) roots.push(file);
  }
  return roots;
}

/** Extracts FileSystemEntry or File roots synchronously from a clipboard
 * DataTransfer, checking `items` first and falling back to `files`. */
export function clipboardRoots(data: Pick<DataTransfer, 'items' | 'files'>): Array<FileSystemEntry | File> {
  const fromItems = data.items?.length ? itemRoots(data.items) : [];
  if (fromItems.length) return fromItems;
  return Array.from(data.files ?? []);
}

/** Whether clipboard DataTransfer carries any files or file items. */
export function hasClipboardFiles(data: Pick<DataTransfer, 'items' | 'files'> | null | undefined): boolean {
  if (!data) return false;
  if (data.files && data.files.length > 0) return true;
  if (data.items) {
    for (const item of Array.from(data.items)) if (item.kind === 'file') return true;
  }
  return false;
}

/** Separates clipboard items into local disk paths (when the desktop app
 * knows them) and fallback FileSystemEntry/File items (e.g. clipboard images). */
export function clipboardLocalPaths(data: Pick<DataTransfer, 'items' | 'files'>): {
  paths: string[];
  fallback: Array<FileSystemEntry | File>;
} {
  const paths: string[] = [];
  const seen = new Set<string>();
  const fallback: Array<FileSystemEntry | File> = [];
  const takeFile = (f: File) => {
    const p = host().fileDrop.pathForFile(f);
    if (p) {
      if (!seen.has(p)) {
        seen.add(p);
        paths.push(p);
      }
      return true;
    }
    return false;
  };
  if (data.items?.length) {
    for (const item of Array.from(data.items)) {
      if (item.kind !== 'file') continue;
      const entry = item.webkitGetAsEntry?.();
      const file = item.getAsFile();
      if (file && takeFile(file)) continue;
      if (entry) fallback.push(entry);
      else if (file) fallback.push(file);
    }
  }
  if (!paths.length && !fallback.length && data.files?.length) {
    for (const f of Array.from(data.files)) if (!takeFile(f)) fallback.push(f);
  }
  return { paths, fallback };
}

/** Reads entries (files, folders with their contents) into Picked, at
 * most MAX_PICKED + 1 (the caller says when there were too many). */
export async function readEntries(roots: Array<FileSystemEntry | File>): Promise<{ picked: Picked[]; unreadable: number }> {
  const picked: Picked[] = [];
  let unreadable = 0;
  const walk = async (e: FileSystemEntry, rel: string): Promise<void> => {
    if (picked.length > MAX_PICKED) return;
    if (e.isFile) {
      try {
        picked.push({ rel, file: await new Promise<File>((resolve, reject) => (e as FileSystemFileEntry).file(resolve, reject)) });
      } catch {
        unreadable++;
      }
      return;
    }
    if (!e.isDirectory) return;
    picked.push({ rel });
    let children: FileSystemEntry[];
    try {
      children = await readAll((e as FileSystemDirectoryEntry).createReader());
    } catch {
      unreadable++;
      return;
    }
    for (const c of children) await walk(c, `${rel}/${c.name}`);
  };
  for (const r of roots) {
    if (picked.length > MAX_PICKED) break;
    if (!('isFile' in r)) {
      // Chromium/Electron may expose a copied directory as a 0-byte File when
      // webkitGetAsEntry() is null; slicing rejects for unreadable handles.
      if (r.size === 0 && !r.type && typeof r.slice === 'function') {
        try {
          const slice = r.slice(0, 1);
          if (typeof slice?.arrayBuffer === 'function') await slice.arrayBuffer();
        } catch {
          unreadable++;
          continue;
        }
      }
      picked.push({ rel: uploadName(r), file: r });
    } else await walk(r, r.name);
  }
  return { picked, unreadable };
}

/** A folder's entries: a reader answers in batches until an empty one. */
async function readAll(reader: FileSystemDirectoryReader): Promise<FileSystemEntry[]> {
  const out: FileSystemEntry[] = [];
  for (;;) {
    const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
    if (!batch.length) return out;
    out.push(...batch);
  }
}

/** Files chosen in the browser's dialog: a folder's carry their path in it
 * (webkitRelativePath, "photos/2024/a.jpg"); its empty folders are not
 * told. */
export function pickedFiles(files: readonly File[]): Picked[] {
  return files.map((file) => ({ rel: file.webkitRelativePath || file.name, file }));
}

/** Asks the browser for files, or for a folder with everything in it;
 * resolves with none when the dialog is cancelled. */
export function chooseFiles(folder: boolean): Promise<File[]> {
  return new Promise((resolve) => {
    const input = commandWindow()?.document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    if (folder) input.webkitdirectory = true;
    input.style.display = 'none';
    const done = (files: File[]) => {
      input.remove();
      resolve(files);
    };
    input.addEventListener('change', () => done(Array.from(input.files ?? [])));
    input.addEventListener('cancel', () => done([]));
    commandWindow()?.document.body.appendChild(input);
    input.click();
  });
}

// ---- uploading ----

/** The first name of a relative path. */
const topOf = (rel: string) => rel.split('/')[0];

/** The folders below the top folder that hold the picked entries, as
 * paths relative to it: only the deepest ones (making them makes those
 * above). */
export function innerFolders(parts: readonly Picked[]): string[] {
  const dirs = new Set<string>();
  for (const p of parts) {
    const rest = p.rel.split('/').slice(1);
    const dir = p.file ? rest.slice(0, -1) : rest;
    if (dir.length) dirs.add(dir.join('/'));
  }
  const all = [...dirs];
  return all.filter((d) => !all.some((o) => o.startsWith(d + '/'))).sort();
}

/** Asks what to do with each name taken; with the box ticked, the answer
 * holds for the rest. Cancel (Escape) stops the whole upload (or move or
 * copy, placing): undefined. Skip is offered when it holds other names
 * (others). An upload replaces a folder by merging it, a move or copy
 * puts what is there into the trash. */
export async function askConflicts(
  names: readonly string[],
  folder: (n: string) => boolean,
  dir: string,
  others = names.length > 1,
  placing = false,
): Promise<Map<string, Conflict> | undefined> {
  const exists = (n: string) =>
    placing
      ? t(folder(n) ? 'files.place.folderExists' : 'files.place.fileExists', { name: n, dir })
      : t(folder(n) ? 'files.upload.folderExists' : 'files.upload.fileExists', { name: n, dir });
  const out = new Map<string, Conflict>();
  let all: Conflict | undefined;
  for (let k = 0; k < names.length; k++) {
    const n = names[k];
    if (all) {
      out.set(n, all);
      continue;
    }
    const left = names.length - k - 1;
    const r = await choiceDialog({
      title: t('files.upload.conflictTitle'),
      message: exists(n),
      confirm: t('files.upload.replace'),
      alt: t('files.upload.keepBoth'),
      extra: others ? t('files.upload.skip') : undefined,
      check: left ? t('files.upload.applyAll', { n: left }) : undefined,
    });
    if (r.answer === 'cancel') return undefined;
    const c: Conflict = r.answer === 'confirm' ? 'replace' : r.answer === 'alt' ? 'keep' : 'skip';
    out.set(n, c);
    if (r.checked) all = c;
  }
  return out;
}

export async function chooseSources(groups: { name: string; folder?: boolean; how?: Conflict }[]) {
  // Choosing between sources is distinct from replacing a destination.
  // In particular we cannot promise to merge two picked directory trees.
  const first = new Map<string, number>();
  for (const [index, group] of groups.entries()) {
    const id = JSON.stringify([group.name, group.folder]);
    const prior = first.get(id);
    if (prior === undefined) {
      first.set(id, index);
      continue;
    }
    const { answer } = await choiceDialog({
      title: t('files.upload.duplicateTitle'),
      message: t('files.upload.duplicateSource', { name: group.name, first: prior + 1, next: index + 1 }),
      confirm: t('files.upload.chooseSource', { n: index + 1 }),
      alt: t('files.upload.keepBoth'),
      extra: t('files.upload.skipSource', { n: index + 1 }),
    });
    if (answer === 'cancel') return;
    if (answer === 'confirm') {
      groups[prior].how = 'skip';
      first.set(id, index);
    } else group.how = answer === 'alt' ? 'keep' : 'skip';
  }
  return [...first.values()];
}

// Capture before reading the clipboard, traversing a directory or showing a picker.
export function captureUpload(m: string, from?: string) {
  const write = captureWrite();
  const destination = captureMachine(m);
  const source = from && captureMachine(from);
  const writable = () => write() && destination() && (!source || source());
  return { m, from, writable, ...capturePlacement(writable) };
}

/** Uploads picked files and folders into dir of machine m (from: another
 * machine they are copied from). A name taken
 * by an entry of the same kind is asked about: replaced (a file written
 * over as a save writes it; a folder merged, its files replacing those
 * of the same names), kept beside (a new name, name-1…) or skipped, or
 * the whole upload cancelled; one
 * taken by the other kind is kept beside. A folder's folders are made
 * first, then its files go one after the other as one upload. */
export async function uploadInto(
  target: string | ReturnType<typeof captureUpload>,
  dir: string,
  picked: readonly Picked[],
): Promise<Set<string> | undefined> {
  const placement = typeof target === 'string' ? captureUpload(target) : target;
  const { m, from, current: permitted } = placement;
  if (!permitted()) return;
  // The explorer it was asked from selects what came last.
  const tree = activeTree();
  if (picked.length > MAX_PICKED) return void toast(t('files.upload.tooMany', { max: MAX_PICKED }));
  // Top-level files are individual sources even if two pickers supplied
  // the same basename. A directory entry starts a new tree of that name.
  const groups: { name: string; parts: Picked[]; folder: boolean; how?: Conflict }[] = [];
  const directories = new Map<string, Picked[]>();
  for (const p of picked) {
    const name = topOf(p.rel);
    if (!name) continue;
    if (p.rel === name && p.file) {
      groups.push({ name, parts: [p], folder: false });
      continue;
    }
    let parts = directories.get(name);
    if (!parts || p.rel === name) {
      parts = [];
      directories.set(name, parts);
      groups.push({ name, parts, folder: true });
    }
    parts.push(p);
  }
  const names = [...new Set(groups.map((g) => g.name))];
  if (!names.length) return;
  // What is there already.
  const there = new Map<string, boolean>();
  try {
    for (let i = 0; i < names.length; i += 200) {
      if (!permitted()) return;
      const chunk = names.slice(i, i + 200);
      const es = await filesApi.stat(
        m,
        chunk.map((n) => join(dir, n)),
      );
      es.forEach((e, k) => e.exists && there.set(chunk[k], !!e.is_dir));
    }
  } catch (e) {
    return void toast(errorText(e));
  }
  if (!permitted()) return;
  const home = useStore.getState().machines[m]?.info?.home;
  const selected = await chooseSources(groups);
  if (!selected || !permitted()) return;
  const existing = selected.map((i) => groups[i]).filter((g) => there.get(g.name) === g.folder);
  const decision = await askConflicts(
    existing.map((g) => g.name),
    (n) => there.get(n) === true,
    shortPath(dir, home),
    groups.length > 1,
  );
  if (!decision || !permitted()) return;
  const targets: string[] = [];
  let batch: FileChange | undefined;
  const sendFile = async (path: string, replace: boolean, send: () => Promise<string>) => {
    const deliver = async (change: FileChange) => {
      if (!permitted() || !change.current()) return;
      const landed = await send();
      if (!change.current()) return;
      dropCachedFile(m, landed);
      if (landed !== path) {
        // A replaced link can report its resolved target. Only the
        // selected path has a reviewed revision.
        workingCopies.notifyExternalFileSync({ kind: 'changed', m, path: landed });
        if (replace) dropCachedFile(m, path);
      }
      if (replace || path === landed) change.replaced(path);
      return landed;
    };
    // A transfer retried from the panel has outlived the original review.
    const result = await (batch ? deliver(batch) : changeFiles(m, [], [path], deliver));
    if (!result) throw new DOMException('Cancelled', 'AbortError');
    return result;
  };
  const items: (PlacedUpload & { sourceRoot?: string; incompletePrep?: boolean })[] = [];
  let skipped = 0;
  for (const { name: n, parts, folder, how: batch } of groups) {
    if (!permitted()) return;
    const how = batch ?? (there.get(n) === folder ? decision.get(n) : undefined);
    if (how === 'skip') {
      skipped++;
      continue;
    }
    const replace = how === 'replace';
    if (!folder) {
      const f = parts[0].file!;
      const path = join(dir, n);
      if (replace || !there.has(n)) targets.push(path);
      // A replaced file is where it was (the agent answers a link's target).
      items.push({
        sourceRoot: parts[0].sourceRoot,
        name: n,
        dir,
        files: [f],
        path: replace ? path : undefined,
        send: async (_k, o) => {
          return sendFile(path, replace, () => filesApi.upload(m, path, f, { ...o, replace }));
        },
      });
      continue;
    }
    // A folder: made (under a free name unless merged), with its folders.
    let root = join(dir, n);
    const failedDirs = new Map<string, string>();
    try {
      if (!replace) root = (await filesApi.mkdir(m, root, { unique: true })).paths?.[0] ?? root;
      const inner = innerFolders(parts);
      for (let i = 0; i < inner.length; i += 1000) {
        if (!permitted()) return;
        const r = await filesApi.mkdirs(
          m,
          inner.slice(i, i + 1000).map((d) => join(root, d)),
        );
        for (const [failedPath, code] of Object.entries(r.failed ?? {})) failedDirs.set(failedPath, code);
      }
    } catch (e) {
      toast(errorText(e));
      continue;
    }
    const files = parts.filter((p) => p.file);
    const pathOf = (p: Picked) => join(root, p.rel.slice(n.length + 1));
    const failedDirCode = (dest: string): string | undefined => {
      for (const [failedDir, code] of failedDirs) {
        if (within(dest, failedDir)) return code;
      }
      return undefined;
    };
    targets.push(...files.map(pathOf).filter((path) => !failedDirCode(path)));
    const coveredFailedDirs = new Set<string>();
    for (const p of files) {
      const dest = pathOf(p);
      for (const failedDir of failedDirs.keys()) {
        if (within(dest, failedDir)) coveredFailedDirs.add(failedDir);
      }
    }
    const uncoveredDirError = [...failedDirs.entries()].find(([d]) => !coveredFailedDirs.has(d));
    if (uncoveredDirError) toast(errorText(new FilesError(uncoveredDirError[1], uncoveredDirError[1])));
    if (!files.length && failedDirs.size) continue;
    items.push({
      sourceRoot: parts[0].sourceRoot,
      incompletePrep: failedDirs.size > 0,
      name: n,
      dir,
      files: files.map((p) => p.file!),
      path: root,
      send: async (k, o) => {
        const dest = pathOf(files[k]);
        const blocked = failedDirCode(dest);
        if (blocked !== undefined) throw new FilesError(blocked, blocked);
        return sendFile(dest, replace, () => filesApi.upload(m, dest, files[k].file!, { ...o, replace }));
      },
    });
  }
  if (!permitted()) return;
  if (skipped) toast(t('files.upload.skippedSources', { skipped, total: groups.length }), 'info');
  if (!items.length) return;
  const s = useStore.getState();
  const count = items.reduce((c, it) => c + it.files.length, 0);
  const machine = s.machines[m]?.label ?? m;
  const into = shortPath(dir, home);
  const said = from
    ? t('files.copyAcross.copying', { n: count, from: s.machines[from]?.label ?? from, machine, dir: into })
    : t('surface.uploadingInto', { n: count, machine, dir: into });
  s.toast(said, {
    label: t('notify.show'),
    run: showTransferPanel,
    ttl: 5000,
  });
  void reloadDirs([dir], m); // the folders made show at once
  const out = await changeFiles(m, [], targets, async (change) => {
    if (!permitted()) return;
    batch = change;
    try {
      return await placement.upload(m, items);
    } finally {
      batch = undefined;
    }
  });
  if (!out || !permitted()) return;
  void reloadDirs([dir], m);
  const last = out.filter((p): p is string => !!p).pop();
  if (last) inTree(tree, () => select(last));
  const completed = new Set<string>();
  for (const [i, item] of items.entries()) {
    if (out[i] && item.sourceRoot && !item.incompletePrep) completed.add(item.sourceRoot);
  }
  return completed;
}

/** The paths on this computer of files chosen in the desktop app: a
 * folder's (one per folder chosen), else each file's; empty when the app
 * cannot tell. */
export function localPaths(files: readonly File[]): string[] {
  const out = new Set<string>();
  for (const f of files) {
    const p = host().fileDrop.pathForFile(f);
    if (!p) return [];
    const rel = f.webkitRelativePath;
    // photos/2024/a.jpg at /Users/me/photos/2024/a.jpg: /Users/me/photos.
    out.add(rel ? p.slice(0, p.length - rel.length) + topOf(rel) : p);
  }
  return [...out];
}
