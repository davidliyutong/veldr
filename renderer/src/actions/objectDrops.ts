// What objects dropped or pasted on the core's targets do
// (docs/features/52-ui-components.md#drops-and-cut-and-paste): a terminal
// inserts paths, and files of another machine are copied over first,
// through the page, as uploads of the status bar's transfers.
//
// - A terminal of the files' own machine inserts their paths, shell-quoted,
//   where they are (as it pastes files dropped from the computer, drop.ts).
// - Files of another machine are copied into the terminal's directory
//   (else the machine's upload directory), never replacing a file there,
//   and their new paths inserted once they arrived. Folders are not copied
//   into a terminal, as folders from the computer are not: they are left
//   with a note (the explorer copies folders, ops.ts). Copying was chosen
//   over refusing: a terminal's program wants the file where it runs, and
//   the line before the drop says where it goes.
// - Another machine's files are read through the hub while they are sent
//   (lib/files.ts remoteFile), never whole in the page; a copy is an
//   upload of the status bar's transfers (progress, Cancel), so nothing of a
//   cancelled one stays at its destination.

import { droppedItems, droppedPaths, filesAreOn } from '../workbench/drop';
import { t } from '../i18n';
import { listDir, remoteFile, shellQuote, type RemoteFile } from '../lib/files';
import { shortPath } from '../lib/machine';
import { useStore } from '../state/store';
import { terms } from '../state/terms';
import { uploadFiles, showTransferPanel } from '../plugin-host/platform/transfers';
import type { DropVerdict, ObjectDrop } from '@workspace/ui/DropTarget';
import { pathRefs, type DragOffer } from '@workspace/ui/objectTransfer';

/** The most files and folders one copy from another machine takes. */
export const MAX_COPIED = 10_000;

/** A machine's name as the sidebar shows it. */
export function machineName(m: string): string {
  return useStore.getState().machines[m]?.label ?? m;
}

/** A folder of a machine, as a drop's line names it: "gpu-server:~/data". */
export function placeName(m: string, dir: string): string {
  return `${machineName(m)}:${shortPath(dir, useStore.getState().machines[m]?.info?.home)}`;
}

/** A file or folder of another machine to copy: its path relative to the
 * folder it goes into ("data/run-1/log.txt"), and a file's body. */
export interface CopiedEntry {
  rel: string;
  /** Set only on a top-level source whose listing was complete. */
  sourceRoot?: string;
  file?: RemoteFile;
}

const baseName = (p: string) => p.slice(p.lastIndexOf('/') + 1) || p;
const parentOf = (p: string) => p.slice(0, p.lastIndexOf('/')) || '/';
const join = (dir: string, name: string) => (dir.endsWith('/') ? dir + name : `${dir}/${name}`);

/** What paths of machine m hold, to copy them elsewhere: each file, and each
 * folder (dirs) with everything in it, listed on the machine, at most max +
 * 1 (the caller says when there were too many). Links to folders are not
 * followed (a link may lead back up); they and what could not be listed
 * are counted. */
export async function remoteEntries(
  m: string,
  paths: readonly string[],
  dirs: ReadonlySet<string>,
  max = MAX_COPIED,
): Promise<{ picked: CopiedEntry[]; unreadable: number }> {
  const picked: CopiedEntry[] = [];
  let unreadable = 0;
  // The files' sizes, from their folders' listings.
  const sizes = new Map<string, number>();
  for (const dir of new Set(paths.filter((p) => !dirs.has(p)).map(parentOf))) {
    try {
      for (const e of (await listDir(m, dir)).entries) if (!e.is_dir) sizes.set(join(dir, e.name), e.size);
    } catch {
      // Its files are counted below.
    }
  }
  const walk = async (dir: string, rel: string): Promise<void> => {
    if (picked.length > max) return;
    let entries;
    try {
      entries = (await listDir(m, dir)).entries;
    } catch {
      unreadable++;
      return;
    }
    picked.push({ rel });
    for (const e of entries) {
      if (picked.length > max) return;
      const path = join(dir, e.name);
      if (e.is_dir && e.is_link) unreadable++;
      else if (e.is_dir) await walk(path, `${rel}/${e.name}`);
      else picked.push({ rel: `${rel}/${e.name}`, file: remoteFile(m, path, e.size, e.name, e.mtime) });
    }
  };
  for (const p of paths) {
    if (picked.length > max) break;
    const start = picked.length;
    const missed = unreadable;
    if (dirs.has(p)) await walk(p, baseName(p));
    else if (sizes.has(p)) picked.push({ rel: baseName(p), file: remoteFile(m, p, sizes.get(p)!) });
    else unreadable++;
    if (unreadable === missed && picked.length <= max) picked[start].sourceRoot = p;
  }
  return { picked, unreadable };
}

const toast = (msg: string, kind: 'info' | 'error' = 'info') => useStore.getState().toast(msg, undefined, undefined, kind);

const showTransfers = () => ({ label: t('notify.show'), run: showTransferPanel, ttl: 5000 });

/** Shell-quoted paths as a terminal pastes them, a space after. */
export const pastedPaths = (paths: readonly string[]) => (paths.length ? paths.map(shellQuote).join(' ') + ' ' : undefined);

// ---- terminals ----

/** What releasing a drag on a terminal of machine m does (its line), or
 * why it does nothing. */
export function terminalDropVerdict(m: string, terminal: string, offer: DragOffer): DropVerdict {
  const dir = terms.directory(m, terminal);
  // Files of the computer: pasted where they are, or uploaded first.
  if (!offer.refs && !offer.kinds.size) {
    if (filesAreOn(m)) return t('drop.insertPaths');
    return dir ? t('drop.uploadInsert', { place: placeName(m, dir) }) : t('drop.uploadInsertUploads', { machine: machineName(m) });
  }
  // From another window: known at the drop.
  if (!offer.refs) return t('drop.insertPaths');
  const p = pathRefs(offer.refs);
  if (!p) return { refuse: t('drop.severalMachines') };
  if (p.m === m) return p.paths.length === 1 ? t('drop.insertPath') : t('drop.insertPathsN', { n: p.paths.length });
  const files = p.paths.filter((x) => !p.dirs.has(x)).length;
  if (!files) return { refuse: t('drop.noFoldersAcross', { machine: machineName(m) }) };
  return dir
    ? t('drop.copyInsert', { n: files, place: placeName(m, dir) })
    : t('drop.copyInsertUploads', { n: files, machine: machineName(m) });
}

/** The text a terminal of machine m pastes for what was dropped or pasted
 * on it: paths where they are; files of the computer or of another machine
 * once they arrived. It reads a drop's files at once (they are gone after
 * the drop event). Undefined when nothing arrived. */
export function terminalDropText(m: string, terminal: string, drop: ObjectDrop): Promise<string | undefined> {
  const dir = terms.directory(m, terminal);
  if (!drop.refs) return drop.dataTransfer ? droppedPaths(m, droppedItems(drop.dataTransfer.items), dir) : Promise.resolve(undefined);
  const p = pathRefs(drop.refs);
  if (!p) return Promise.resolve(undefined);
  if (p.m === m) return Promise.resolve(pastedPaths(p.paths));
  return copiedPaths(p.m, p.paths, p.dirs, m, dir);
}

/** Copies the files among paths of machine from into dir of machine m (else
 * its upload directory), names taken there kept (the copy gets a free
 * one), and resolves with the text to paste: their new paths. */
async function copiedPaths(from: string, paths: string[], dirs: ReadonlySet<string>, m: string, dir?: string): Promise<string | undefined> {
  const folders = paths.filter((x) => dirs.has(x)).length;
  if (folders) toast(t('surface.dropNoFolders', { n: folders }));
  const files = paths.filter((x) => !dirs.has(x));
  if (!files.length) return undefined;
  const { picked, unreadable } = await remoteEntries(from, files, new Set());
  if (unreadable) toast(t('drop.unreadable', { n: unreadable, machine: machineName(from) }), 'error');
  const sources = picked.flatMap((e) => (e.file ? [e.file] : []));
  if (!sources.length) return undefined;
  useStore
    .getState()
    .toast(
      t('drop.copying', { n: sources.length, from: machineName(from), place: dir ? placeName(m, dir) : machineName(m) }),
      showTransfers(),
    );
  const landed = await uploadFiles(m, sources, dir);
  return pastedPaths(landed.filter((x): x is string => !!x));
}
