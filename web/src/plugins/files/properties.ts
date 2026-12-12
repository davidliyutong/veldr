// The explorer's selection count and Properties
// (docs/features/28-file-explorer.md): how many files and folders the rows
// selected are, and, asked from the context menu, what paths hold on their
// machine: how many files and folders and how many bytes, walked there only
// then (POST …/usage, bounded on the machine, partial beyond), stopped when
// it closes. PropertiesDialog.tsx shows it, in a popover anchored on the row
// it is about (or where it was asked from).

import { create } from 'zustand';
import { formatSize } from '../../lib/files';
import { locale, t } from '../../i18n';
import { errorText, filesApi, FilesError, type Usage, type UsageItem } from './api';
import { baseName, parentOf } from './tree';

/** How many of paths are folders and files; a path the tree does not show
 * (in a collapsed folder) is left out. */
export function selectionCounts(paths: readonly string[], kinds: ReadonlyMap<string, boolean>): { files: number; folders: number } {
  let files = 0;
  let folders = 0;
  for (const p of paths) {
    const dir = kinds.get(p);
    if (dir === true) folders++;
    else if (dir === false) files++;
  }
  return { files, folders };
}

type Noun = 'file' | 'folder' | 'link' | 'other';

/** n with its noun: "1 file", "3 files". */
export function countText(noun: Noun, n: number): string {
  const one = { file: 'files.count.file', folder: 'files.count.folder', link: 'files.count.link', other: 'files.count.other' } as const;
  const many = {
    file: 'files.count.files',
    folder: 'files.count.folders',
    link: 'files.count.links',
    other: 'files.count.others',
  } as const;
  return t(n === 1 ? one[noun] : many[noun], { n: n.toLocaleString(locale) });
}

/** Counts of several nouns, those that are 0 left out ("Nothing" when all
 * are). */
export function countsText(c: Partial<Record<Noun, number>>): string {
  const parts = (['file', 'folder', 'link', 'other'] as const).filter((k) => (c[k] ?? 0) > 0).map((k) => countText(k, c[k]!));
  return parts.length ? parts.join(', ') : t('files.props.empty');
}

/** The selection count under the tree: "3 selected · 2 files, 1 folder". */
export function selectionText(c: { files: number; folders: number }): string {
  const parts: string[] = [];
  if (c.files) parts.push(countText('file', c.files));
  if (c.folders) parts.push(countText('folder', c.folders));
  return `${t('files.selected', { n: (c.files + c.folders).toLocaleString(locale) })} · ${parts.join(', ')}`;
}

/** A size as people read it, with its bytes: "1.2 MB (1,234,567 bytes)". */
export function sizeText(n: number): string {
  if (n < 1024) return formatSize(n);
  return t('files.props.sizeValue', { size: formatSize(n), bytes: n.toLocaleString(locale) });
}

/** Permission bits as ls shows them, with their octal: "rwxr-xr-x (755)". */
export function modeText(mode: number): string {
  const bit = (b: number, c: string) => (mode & b ? c : '-');
  let s = '';
  for (const shift of [6, 3, 0]) s += bit(4 << shift, 'r') + bit(2 << shift, 'w') + bit(1 << shift, 'x');
  const chars = s.split('');
  if (mode & 0o4000) chars[2] = chars[2] === 'x' ? 's' : 'S';
  if (mode & 0o2000) chars[5] = chars[5] === 'x' ? 's' : 'S';
  if (mode & 0o1000) chars[8] = chars[8] === 'x' ? 't' : 'T';
  return `${chars.join('')} (${(mode & 0o7777).toString(8).padStart(3, '0')})`;
}

/** Properties asked for: of paths on machine m, with what the tree knows
 * of them until the machine answers (dirs: those it shows as folders). */
export interface PropertiesRequest {
  m: string;
  paths: string[];
  dirs: string[];
  /** What it is shown at: the row (or the button) it was asked from, a
   * point; at the top of the window when none. */
  anchor?: Element | { x: number; y: number };
  usage?: Usage;
  error?: string;
}

export const useProperties = create<{ req?: PropertiesRequest }>(() => ({}));

let running: AbortController | undefined;

/** Closes Properties; the walk on the machine stops with its request. */
export function closeProperties() {
  running?.abort();
  running = undefined;
  if (useProperties.getState().req) useProperties.setState({ req: undefined });
}

/** Reloads the Properties shown in place: it stays open where it is while
 * the machine counts again. */
export async function refreshProperties(): Promise<void> {
  const cur = useProperties.getState().req;
  if (!cur) return;
  running?.abort();
  await ask({ m: cur.m, paths: cur.paths, dirs: cur.dirs, anchor: cur.anchor });
}

/** Shows the Properties of paths on machine m (a selection, or the tree's
 * root), at anchor, and asks the machine what they hold. */
export async function showProperties(
  m: string,
  paths: readonly string[],
  isDir: (p: string) => boolean,
  anchor?: PropertiesRequest['anchor'],
): Promise<void> {
  closeProperties();
  if (!paths.length) return;
  await ask({ m, paths: [...paths], dirs: paths.filter(isDir), anchor });
}

/** Shows req and asks its machine what its paths hold. */
async function ask(req: PropertiesRequest): Promise<void> {
  const { m } = req;
  const ac = new AbortController();
  running = ac;
  useProperties.setState({ req });
  let next: Partial<PropertiesRequest>;
  try {
    next = { usage: await filesApi.usage(m, req.paths, ac.signal) };
  } catch (e) {
    if (ac.signal.aborted) return;
    next = { error: e instanceof FilesError && e.code === 'busy' ? t('files.props.busy') : errorText(e) };
  }
  if (running !== ac) return;
  running = undefined;
  useProperties.setState({ req: { ...req, ...next } });
}

/** A row of the dialog: its label and value. */
export interface PropertyRow {
  key: string;
  label: string;
  value: string;
}

/** What one path is (u: what it holds, itself included). */
function kindOf(item: UsageItem | undefined, dir: boolean, u: Usage | undefined): string {
  if (!item) return t(dir ? 'files.props.kind.folder' : 'files.props.kind.file');
  if (!item.exists) return t(item.error ? 'files.props.kind.unknown' : 'files.props.kind.missing');
  if (item.is_link) return t('files.props.kind.link');
  if (item.is_dir) return t('files.props.kind.folder');
  // Neither a folder nor a link: a regular file, unless the totals say a
  // special one (a FIFO, a socket, a device).
  return t(u?.others && !u.files ? 'files.props.kind.other' : 'files.props.kind.file');
}

/** The title of the dialog's head: the path's name, or how many. */
export function propertiesName(req: PropertiesRequest): string {
  return req.paths.length === 1 ? baseName(req.paths[0]) || req.paths[0] : t('files.items', { n: req.paths.length.toLocaleString(locale) });
}

/** The dialog's rows for req: for one path what it is, where, its size
 * (with what a folder holds), when it changed and its permissions; for
 * several what they are, where when they share a folder, what they hold in
 * total and its size. Totals the machine stopped counting read "at least";
 * those not there yet read "Counting…". */
export function propertyRows(req: PropertiesRequest): PropertyRow[] {
  const u = req.usage;
  const counting = t('files.props.counting');
  const atLeast = (v: string) => (u?.partial ? t('files.props.atLeast', { value: v }) : v);
  const pending = (f: (u: Usage) => string) => (u ? atLeast(f(u)) : req.error ? '—' : counting);
  const rows: PropertyRow[] = [];
  const add = (key: string, label: string, value: string) => rows.push({ key, label, value });
  const isDir = (i: number) => u?.items[i]?.is_dir ?? req.dirs.includes(req.paths[i]);

  if (req.paths.length === 1) {
    const item = u?.items[0];
    const dir = isDir(0);
    add('kind', t('files.props.kind'), kindOf(item, dir, u));
    add('location', t('files.props.location'), parentOf(item?.path ?? req.paths[0]));
    if (item && !item.exists) return rows;
    if (dir)
      add(
        'contains',
        t('files.props.contains'),
        pending((x) => countsText({ file: x.files, folder: Math.max(0, x.dirs - 1), link: x.links, other: x.others })),
      );
    add(
      'size',
      t('files.props.size'),
      pending((x) => sizeText(x.size)),
    );
    add(
      'disk',
      t('files.props.disk'),
      pending((x) => sizeText(x.disk)),
    );
    if (item) {
      add('modified', t('files.props.modified'), new Date(item.mtime).toLocaleString(locale));
      if (item.mode !== undefined) add('permissions', t('files.props.permissions'), modeText(item.mode));
    }
    return rows;
  }

  const items = req.paths.map((p, i) => ({ p, dir: isDir(i), item: u?.items[i] }));
  const sel = { file: 0, folder: 0, link: 0, other: 0 };
  for (const x of items) {
    if (x.item && !x.item.exists) continue;
    if (x.item?.is_link) sel.link++;
    else if (x.dir) sel.folder++;
    else sel.file++;
  }
  add('selected', t('files.props.selected'), countsText(sel));
  const parents = new Set(req.paths.map(parentOf));
  if (parents.size === 1) add('location', t('files.props.location'), [...parents][0]);
  add(
    'total',
    t('files.props.total'),
    pending((x) => countsText({ file: x.files, folder: x.dirs, link: x.links, other: x.others })),
  );
  add(
    'size',
    t('files.props.size'),
    pending((x) => sizeText(x.size)),
  );
  add(
    'disk',
    t('files.props.disk'),
    pending((x) => sizeText(x.disk)),
  );
  return rows;
}

/** The notes under the rows: why the totals are partial, what was not
 * counted, or why nothing came. */
export function propertyNotes(req: PropertiesRequest): string[] {
  if (req.error) return [req.error];
  const u = req.usage;
  if (!u) return [];
  const notes: string[] = [];
  if (u.partial === 'entries') notes.push(t('files.props.partial.entries'));
  else if (u.partial === 'time') notes.push(t('files.props.partial.time'));
  else if (u.partial) notes.push(t('files.props.partial.other'));
  if (u.unreadable) notes.push(t('files.props.unreadable', { n: u.unreadable.toLocaleString(locale) }));
  if (u.skipped) notes.push(t('files.props.skipped', { n: u.skipped.toLocaleString(locale) }));
  return notes;
}
