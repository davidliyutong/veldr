// Reusable local-state file browser widget for attaching workspace files to a
// chat message (FilePickerProps in conversation/source.ts). Uses listDir,
// TreeRow, FileIcon and fuzzy match with self-contained React state so it
// never touches the Files sidebar panel's singleton useTree store.

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Eye, EyeOff, FolderRoot, RefreshCw, Search, X } from 'lucide-react';
import type { FilePickerEntry, FilePickerProps, FileSuggestion } from '../conversation/source';
import { FileIcon } from '../fileIcons';
import { t } from '../i18n';
import { errorText } from '../lib/api';
import { formatSize, listDir as defaultListDir } from '../lib/files';
import { match, type MatchRange } from '../lib/match';
import { join as joinPosix, normalizeDir, parentOf, relativePosix } from '../lib/paths';
import { useStore } from '../state/store';
import { usePersistentState } from '../lib/persistentState';
import { rangeOf } from '../ui/selection';
import { FileWatchService, useService } from '../plugins/platform';
import { PathBar, folderKey } from './PathBar';
import { TreeRow } from './tree/TreeRow';

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

export { relativePosix };

function sortPickerEntries(entries: readonly FilePickerEntry[]): FilePickerEntry[] {
  return [...entries].sort((a, b) => {
    if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1;
    return collator.compare(a.name, b.name);
  });
}

interface DirCache {
  entries?: FilePickerEntry[];
  loading?: boolean;
  error?: string;
}

interface FlatRow {
  path: string;
  name: string;
  depth: number;
  isDir: boolean;
  expanded: boolean;
  size?: number;
  ranges?: MatchRange[];
}

export function FilePicker({ m, rootDir, selected = [], onSelect, onClose, listDir = defaultListDir }: FilePickerProps) {
  const home = useStore((s) => s.machines[m]?.info?.home);
  const baseRoot = normalizeDir(rootDir);
  const [dir, setDir] = useState(baseRoot);
  const [dirs, setDirs] = useState<Record<string, DirCache>>({});
  const [expanded, setExpanded] = useState<Record<string, true>>({});
  // Hidden files shown or not, kept per machine in this browser.
  const [showHidden, setShowHidden] = usePersistentState('filePicker.hidden', false, { scope: m });
  const [filter, setFilter] = useState('');
  const [checked, setChecked] = useState<Map<string, FileSuggestion>>(() => {
    const map = new Map<string, FileSuggestion>();
    for (const path of selected) {
      if (path.startsWith('/')) map.set(path, { path, label: relativePosix(baseRoot, path) });
    }
    return map;
  });
  const filterRef = useRef<HTMLInputElement>(null);
  const live = useRef(true);
  const listDirRef = useRef(listDir);
  listDirRef.current = listDir;
  /** Directories already loaded or currently loading for the active machine;
   * checked synchronously outside setDirs so listDir is never fired twice. */
  const requestedRef = useRef<Set<string>>(new Set());
  const abortRef = useRef<AbortController | undefined>(undefined);

  useEffect(() => {
    live.current = true;
    const ac = new AbortController();
    abortRef.current = ac;
    requestedRef.current.clear();
    setDirs({});
    return () => {
      live.current = false;
      ac.abort();
      if (abortRef.current === ac) abortRef.current = undefined;
    };
  }, [m]);

  const loadDir = useCallback(
    (target: string, force = false) => {
      const clean = normalizeDir(target);
      if (!force && requestedRef.current.has(clean)) return;
      requestedRef.current.add(clean);
      setDirs((prev) => ({ ...prev, [clean]: prev[clean]?.entries ? prev[clean] : { loading: true } }));
      const ac = abortRef.current;
      const req = listDirRef.current === defaultListDir ? defaultListDir(m, clean, ac?.signal) : listDirRef.current(m, clean);
      req.then(
        (res) => {
          if (!live.current || ac?.signal.aborted) return;
          const entries = Array.isArray(res?.entries) ? sortPickerEntries(res.entries) : [];
          setDirs((prev) => ({ ...prev, [clean]: { entries } }));
        },
        (e: unknown) => {
          if (!live.current || ac?.signal.aborted) return;
          requestedRef.current.delete(clean);
          setDirs((prev) => ({ ...prev, [clean]: { error: errorText(e) } }));
        },
      );
    },
    [m],
  );

  const follow = useService(FileWatchService)?.followFile;
  const watchedPickerDirsKey = useMemo(() => [dir, ...Object.keys(expanded).sort()].join('\n'), [dir, expanded]);
  useEffect(() => {
    if (!m || !follow || listDirRef.current !== defaultListDir) return;
    const targets = watchedPickerDirsKey.split('\n').filter(Boolean);
    const offs = targets.map((d) => {
      let seen: string | undefined;
      return follow(m, d, (s) => {
        const v = s.exists ? `${s.size}:${s.mtime}:${s.rev ?? ''}` : 'gone';
        if (seen !== undefined && seen !== v && s.exists) loadDir(d, true);
        seen = v;
      });
    });
    return () => {
      for (const off of offs) off();
    };
  }, [m, follow, watchedPickerDirsKey, loadDir]);

  const refreshPicker = useCallback(() => {
    for (const d of [dir, ...Object.keys(expandedRef.current)]) loadDir(d, true);
  }, [dir, loadDir]);

  useEffect(() => {
    loadDir(dir);
  }, [dir, loadDir]);

  useEffect(() => {
    filterRef.current?.focus({ preventScroll: true });
  }, []);

  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;

  const toggleExpand = useCallback(
    (path: string) => {
      const opening = !expandedRef.current[path];
      setExpanded((prev) => {
        if (prev[path]) {
          const next = { ...prev };
          delete next[path];
          return next;
        }
        return { ...prev, [path]: true };
      });
      if (opening) loadDir(path);
    },
    [loadDir],
  );

  const anchorRef = useRef<string | undefined>(undefined);
  const shiftClickRef = useRef(false);
  const visibleFilePathsRef = useRef<string[]>([]);

  const toggleCheck = useCallback(
    (path: string, shift = false) => {
      setChecked((prev) => {
        const next = new Map(prev);
        if (shift && anchorRef.current) {
          const range = rangeOf(visibleFilePathsRef.current, anchorRef.current, path);
          const turnOn = !next.has(path);
          for (const p of range) {
            if (turnOn) next.set(p, { path: p, label: relativePosix(baseRoot, p) });
            else next.delete(p);
          }
          return next;
        }
        anchorRef.current = path;
        if (next.has(path)) next.delete(path);
        else next.set(path, { path, label: relativePosix(baseRoot, path) });
        return next;
      });
    },
    [baseRoot],
  );

  const navigate = (target: string) => {
    const clean = normalizeDir(target);
    setDir(clean);
    setExpanded({});
    setFilter('');
  };

  const rows = useMemo((): FlatRow[] => {
    const q = filter.trim();
    const out: FlatRow[] = [];
    const walk = (curDir: string, depth: number): FlatRow[] => {
      const cache = dirs[curDir];
      if (!cache?.entries) return [];
      const list: FlatRow[] = [];
      for (const e of cache.entries) {
        if (!e || typeof e.name !== 'string' || !e.name) continue;
        if (!showHidden && e.name.startsWith('.')) continue;
        const path = e.path && e.path.startsWith('/') ? normalizeDir(e.path) : joinPosix(curDir, e.name);
        const isOpen = !!expanded[path];
        if (e.is_dir) {
          const kids = isOpen ? walk(path, depth + 1) : [];
          const hit = q ? match(q, e.name) : { ranges: [] as MatchRange[] };
          if (!q || hit || kids.length > 0) {
            list.push({
              path,
              name: e.name,
              depth,
              isDir: true,
              expanded: isOpen,
              ranges: hit && q ? hit.ranges : undefined,
            });
            list.push(...kids);
          }
        } else {
          const hit = q ? match(q, e.name) : { ranges: [] as MatchRange[] };
          if (!q || hit) {
            list.push({
              path,
              name: e.name,
              depth,
              isDir: false,
              expanded: false,
              size: e.size,
              ranges: hit && q ? hit.ranges : undefined,
            });
          }
        }
      }
      return list;
    };
    out.push(...walk(dir, 0));
    return out;
  }, [dir, dirs, expanded, showHidden, filter]);

  const rootCache = dirs[dir];
  const visibleFiles = useMemo(() => rows.filter((r) => !r.isDir), [rows]);
  visibleFilePathsRef.current = visibleFiles.map((f) => f.path);
  const allVisibleChecked = visibleFiles.length > 0 && visibleFiles.every((r) => checked.has(r.path));
  const selectAllVisible = () =>
    setChecked((prev) => {
      const next = new Map(prev);
      for (const f of visibleFiles) next.set(f.path, { path: f.path, label: relativePosix(baseRoot, f.path) });
      return next;
    });
  const clearChecked = () => setChecked(new Map());
  const confirm = () => {
    onSelect([...checked.values()]);
    onClose();
  };

  return (
    <div
      className="file-picker"
      role="dialog"
      aria-label={t('conversation.filePicker.title')}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          if (filter) setFilter('');
          else onClose();
        } else if (folderKey(e.nativeEvent) === 'up') {
          e.preventDefault();
          navigate(parentOf(dir));
        }
      }}
    >
      <PathBar className="file-picker-head" path={dir} home={home} onGo={navigate}>
        {dir !== baseRoot && (
          <button
            type="button"
            className="ghost sm icon"
            aria-label={t('conversation.filePicker.home')}
            title={t('conversation.filePicker.home')}
            onClick={() => navigate(baseRoot)}
          >
            <FolderRoot aria-hidden />
          </button>
        )}
        <button type="button" className="ghost sm icon" aria-label={t('ui.refresh')} title={t('ui.refresh')} onClick={refreshPicker}>
          <RefreshCw aria-hidden />
        </button>
        <button
          type="button"
          className={`ghost sm icon${showHidden ? ' active' : ''}`}
          aria-label={t('conversation.filePicker.hidden')}
          aria-pressed={showHidden}
          title={t('conversation.filePicker.hidden')}
          onClick={() => setShowHidden((v) => !v)}
        >
          {showHidden ? <Eye aria-hidden /> : <EyeOff aria-hidden />}
        </button>
        <button type="button" className="ghost sm icon" aria-label={t('conversation.filePicker.cancel')} onClick={onClose}>
          <X aria-hidden />
        </button>
      </PathBar>
      <div className="file-picker-search">
        <Search className="file-picker-search-ic" aria-hidden />
        <input
          ref={filterRef}
          type="text"
          className="file-picker-filter"
          value={filter}
          placeholder={t('conversation.filePicker.filter')}
          aria-label={t('conversation.filePicker.filter')}
          spellCheck={false}
          onChange={(e) => setFilter(e.target.value)}
        />
        {filter && (
          <button type="button" className="ghost sm icon" aria-label={t('conversation.dismiss')} onClick={() => setFilter('')}>
            <X aria-hidden />
          </button>
        )}
      </div>
      <div className="file-picker-list" role="tree" aria-multiselectable="true" aria-label={dir}>
        {rootCache?.loading && <div className="file-picker-note muted">{t('conversation.filePicker.loading')}</div>}
        {rootCache?.error && (
          <div className="file-picker-note error">{t('conversation.filePicker.loadFailed', { dir, error: rootCache.error })}</div>
        )}
        {rootCache?.entries && rows.length === 0 && (
          <div className="file-picker-note muted">
            {t(rootCache.entries.length === 0 || !filter.trim() ? 'conversation.filePicker.empty' : 'conversation.filePicker.noMatch')}
          </div>
        )}
        {rows.map((r) => {
          const isChecked = checked.has(r.path);
          const subError = r.isDir && r.expanded ? dirs[r.path]?.error : undefined;
          return (
            <Fragment key={r.path}>
              <TreeRow
                depth={r.depth}
                expanded={r.isDir ? r.expanded : undefined}
                onToggle={r.isDir ? () => toggleExpand(r.path) : undefined}
                selected={isChecked}
                className="file-picker-row"
                data-path={r.path}
                icon={
                  <>
                    {!r.isDir && (
                      <input
                        type="checkbox"
                        className="file-picker-check"
                        checked={isChecked}
                        aria-label={r.name}
                        tabIndex={-1}
                        onClick={(e) => {
                          e.stopPropagation();
                          shiftClickRef.current = e.shiftKey;
                        }}
                        onChange={() => {
                          const shift = shiftClickRef.current;
                          shiftClickRef.current = false;
                          toggleCheck(r.path, shift);
                        }}
                      />
                    )}
                    <FileIcon name={r.name} kind={r.isDir ? 'dir' : 'file'} open={r.expanded} />
                  </>
                }
                label={r.name}
                highlight={r.ranges}
                description={!r.isDir && typeof r.size === 'number' ? formatSize(r.size) : undefined}
                title={r.path}
                onClick={(e) => (r.isDir ? toggleExpand(r.path) : toggleCheck(r.path, e.shiftKey))}
                onDoubleClick={() => r.isDir && navigate(r.path)}
              />
              {subError && (
                <div className="file-picker-note error" style={{ paddingLeft: `${(r.depth + 1) * 14 + 12}px` }}>
                  {t('conversation.filePicker.loadFailed', { dir: r.path, error: subError })}
                </div>
              )}
            </Fragment>
          );
        })}
      </div>
      <div className="file-picker-foot">
        <span className="muted small file-picker-count">
          {checked.size > 0 ? t('conversation.filePicker.selected', { n: checked.size }) : ''}
        </span>
        {visibleFiles.length > 0 && !allVisibleChecked && (
          <button type="button" className="ghost sm file-picker-select-all" onClick={selectAllVisible}>
            {t('conversation.filePicker.selectAll')}
          </button>
        )}
        {checked.size > 0 && (
          <button type="button" className="ghost sm" data-action="clear" onClick={clearChecked}>
            {t('conversation.filePicker.deselectAll')}
          </button>
        )}
        <button type="button" className="ghost sm" onClick={onClose}>
          {t('conversation.filePicker.cancel')}
        </button>
        <button type="button" className="primary sm" disabled={checked.size === 0} onClick={confirm}>
          {t('conversation.filePicker.attach')}
        </button>
      </div>
    </div>
  );
}
