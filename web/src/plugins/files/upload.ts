// Uploads into the file explorer (docs/features/28-file-explorer.md):
// files and folders dropped from the computer or chosen with Upload Files…
// and Upload Folder…, into a folder of the machine, with the folders'
// structure. Names already taken there are asked about (replace, keep
// both, skip when other names go too, the answer for all of them with a
// box; cancel stops the whole upload); each file or folder
// dropped is one upload of the uploads panel (transfers.ts), with its
// progress and Cancel. In the desktop app, files of its own machine are
// copied where they are instead.

import { choiceDialog } from '../../dialog';
import { host } from '../../host';
import { t } from '../../i18n';
import { uploadName, type RemoteFile } from '../../lib/files';
import { shortPath } from '../../lib/machine';
import { useStore } from '../../state/store';
import { uploadPlaced, useTransfers, type PlacedUpload } from '../../transfers/transfers';
import { errorText, filesApi } from './api';
import { activeTree, inTree, join, reloadDirs, select } from './tree';

/** A file to upload (of this computer, or another machine's), or a
 * folder (no file): its path relative to the folder it goes into
 * ("photos/2024/a.jpg"). */
export interface Picked {
  rel: string;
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
    if (r instanceof File) {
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
    const input = document.createElement('input');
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
    document.body.appendChild(input);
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

/** Uploads picked files and folders into dir of machine m (from: another
 * machine they are copied from). A name taken
 * by an entry of the same kind is asked about: replaced (a file written
 * over as a save writes it; a folder merged, its files replacing those
 * of the same names), kept beside (a new name, name-1…) or skipped, or
 * the whole upload cancelled; one
 * taken by the other kind is kept beside. A folder's folders are made
 * first, then its files go one after the other as one upload. */
export async function uploadInto(m: string, dir: string, picked: readonly Picked[], o: { from?: string } = {}) {
  // The explorer it was asked from selects what came last.
  const tree = activeTree();
  if (picked.length > MAX_PICKED) return toast(t('files.upload.tooMany', { max: MAX_PICKED }));
  const tops = new Map<string, Picked[]>();
  for (const p of picked) {
    const top = topOf(p.rel);
    if (!top) continue;
    tops.set(top, [...(tops.get(top) ?? []), p]);
  }
  const names = [...tops.keys()];
  if (!names.length) return;
  const folder = (n: string) => tops.get(n)!.some((p) => p.rel !== n || !p.file);
  // What is there already.
  const there = new Map<string, boolean>();
  try {
    for (let i = 0; i < names.length; i += 200) {
      const chunk = names.slice(i, i + 200);
      const es = await filesApi.stat(
        m,
        chunk.map((n) => join(dir, n)),
      );
      es.forEach((e, k) => e.exists && there.set(chunk[k], !!e.is_dir));
    }
  } catch (e) {
    return toast(errorText(e));
  }
  const home = useStore.getState().machines[m]?.info?.home;
  const decision = await askConflicts(
    names.filter((n) => there.has(n) && there.get(n) === folder(n)),
    folder,
    shortPath(dir, home),
    names.length > 1,
  );
  if (!decision) return; // cancelled: nothing goes

  const items: PlacedUpload[] = [];
  for (const n of names) {
    const how = decision.get(n);
    if (how === 'skip') continue;
    const replace = how === 'replace';
    const parts = tops.get(n)!;
    if (!folder(n)) {
      const f = parts[0].file!;
      const path = join(dir, n);
      // A replaced file is where it was (the agent answers a link's target).
      items.push({
        name: n,
        dir,
        files: [f],
        path: replace ? path : undefined,
        send: (_k, o) => filesApi.upload(m, path, f, { ...o, replace }),
      });
      continue;
    }
    // A folder: made (under a free name unless merged), with its folders.
    let root = join(dir, n);
    try {
      if (!replace) root = (await filesApi.mkdir(m, root, { unique: true })).paths?.[0] ?? root;
      const inner = innerFolders(parts);
      for (let i = 0; i < inner.length; i += 1000)
        await filesApi.mkdirs(
          m,
          inner.slice(i, i + 1000).map((d) => join(root, d)),
        );
    } catch (e) {
      toast(errorText(e));
      continue;
    }
    const files = parts.filter((p) => p.file);
    const pathOf = (p: Picked) => join(root, p.rel.slice(n.length + 1));
    items.push({
      name: n,
      dir,
      files: files.map((p) => p.file!),
      path: root,
      send: (k, o) => filesApi.upload(m, pathOf(files[k]), files[k].file!, { ...o, replace }),
    });
  }
  if (!items.length) return;
  const s = useStore.getState();
  const count = items.reduce((c, it) => c + it.files.length, 0);
  const machine = s.machines[m]?.label ?? m;
  const into = shortPath(dir, home);
  const said = o.from
    ? t('files.copyAcross.copying', { n: count, from: s.machines[o.from]?.label ?? o.from, machine, dir: into })
    : t('surface.uploadingInto', { n: count, machine, dir: into });
  s.toast(said, {
    label: t('transfers.show'),
    run: () => useTransfers.getState().setPanel(true),
    ttl: 5000,
  });
  void reloadDirs([dir], m); // the folders made show at once
  const out = await uploadPlaced(m, items);
  void reloadDirs([dir], m);
  const last = out.filter((p): p is string => !!p).pop();
  if (last) inTree(tree, () => select(last));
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
