// The folder shown, the same wherever a folder of a machine is browsed (the
// file explorer, the chat's file picker, the download and save dialogs, a
// folder's preview): Up, then the folders from the root, or from the home
// ("~"), to it, each a button that goes there, the last one the folder
// shown. A long path loses its start, not the folder shown; each crumb's
// hint is its path (the kit's Tooltip). useFolder lists
// a folder for the controls that show its entries; folderKey goes up and
// into folders from a list's keys.
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { ArrowUp, Copy } from 'lucide-react';
import { openMenu } from '../contextMenu';
import { IconButton } from '../ui/IconButton';
import { copyWithFeedback } from '../ui/toast';
import { Tooltip } from '../ui/Tooltip';
import { t } from '../i18n';
import { isMac } from '../commands/keys';
import { errorText } from '../lib/api';
import { listDir, type RemoteStat } from '../lib/files';
import { crumbs, normalizeDir, parentOf } from '../lib/paths';
import { FileWatchService, useService } from '../plugins/platform';

export interface PathBarProps {
  /** The folder shown (absolute). */
  path: string;
  /** The machine's home, shown as "~". */
  home?: string;
  onGo(path: string): void;
  /** Whether Up is offered (default true). */
  up?: boolean;
  /** The crumbs' name for assistive technologies. */
  label?: string;
  /** More of each crumb's button (a drop target). */
  crumb?(path: string): ButtonHTMLAttributes<HTMLButtonElement>;
  /** Buttons after the crumbs. */
  children?: ReactNode;
  className?: string;
}

export function PathBar({ path, home, onGo, up = true, label, crumb, children, className }: PathBarProps) {
  const list = crumbs(path, home);
  const nav = useRef<HTMLElement>(null);
  // The folder shown stays in view: the crumbs scroll to their end.
  useLayoutEffect(() => {
    const el = nav.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [path, home]);
  const top = normalizeDir(path) === '/';
  return (
    <div className={`path-bar${className ? ` ${className}` : ''}`}>
      {up && (
        <IconButton
          icon={ArrowUp}
          label={t('path.up')}
          shortcut={isMac ? '⌘↑' : 'Alt+↑'}
          disabledReason={top ? { text: t('path.atTop') } : undefined}
          onPress={() => onGo(parentOf(path))}
          data-path-up=""
        />
      )}
      <nav ref={nav} className="path-bar-crumbs" aria-label={label ?? t('path.crumbs')}>
        {list.map(([p, name], i) => (
          <Fragment key={p}>
            {i > 0 && list[i - 1][1] !== '/' && <span className="path-bar-sep">/</span>}
            <Tooltip content={p}>
              <button
                type="button"
                className="path-bar-crumb"
                data-path={p}
                aria-current={i === list.length - 1 ? 'location' : undefined}
                onClick={() => onGo(p)}
                // Each folder of the path can be copied (a caller's own
                // menu, given by `crumb`, takes its place).
                onContextMenu={(e) =>
                  openMenu(e, [
                    {
                      label: t('menu.copyPath'),
                      icon: <Copy />,
                      run: () => void copyWithFeedback(p, { done: t('pane.pathCopied', { path: p }) }),
                    },
                  ])
                }
                {...crumb?.(p)}
              >
                {name}
              </button>
            </Tooltip>
          </Fragment>
        ))}
      </nav>
      {children}
    </div>
  );
}

/** What a list of a folder's entries does with a key: up to the parent
 * (⌘↑ on macOS, Alt+↑ elsewhere, as file managers go up; Backspace outside
 * a field), into the folder of the row (⌘↓, Alt+↓); nothing for the
 * others. */
export function folderKey(
  e: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'target'>,
): 'up' | 'into' | undefined {
  const mod = isMac ? e.metaKey && !e.altKey : e.altKey && !e.metaKey;
  if (mod && !e.ctrlKey && !e.shiftKey && e.key === 'ArrowUp') return 'up';
  if (mod && !e.ctrlKey && !e.shiftKey && e.key === 'ArrowDown') return 'into';
  const field = e.target instanceof Element && !!e.target.closest('input, textarea, [contenteditable]');
  if (e.key === 'Backspace' && !field && !e.metaKey && !e.ctrlKey && !e.altKey) return 'up';
  return undefined;
}

/** A folder of a machine as listed: its path as the machine resolved it,
 * its entries (folders first, then by name), or why it could not be
 * listed; nothing while it is listed. */
export interface Folder {
  path: string;
  entries?: RemoteStat[];
  error?: string;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/** Lists dir on machine m whenever it changes (again when reload changes or
 * when a live file watch reports directory changes). */
export function useFolder(m: string, dir: string, reload = 0): Folder {
  const [folder, setFolder] = useState<Folder>({ path: dir });
  const [watchTick, setWatchTick] = useState(0);
  const follow = useService(FileWatchService)?.followFile;
  useEffect(() => {
    if (!m || !dir || !follow) return;
    let seen: string | undefined;
    return follow(m, dir, (s) => {
      const v = s.exists ? `${s.size}:${s.mtime}:${s.rev ?? ''}` : 'gone';
      if (seen !== undefined && seen !== v) setWatchTick((n) => n + 1);
      seen = v;
    });
  }, [m, dir, follow]);
  useEffect(() => {
    if (!dir) return setFolder({ path: dir, entries: [] });
    const ac = new AbortController();
    setFolder((prev) => (prev.path === dir && prev.entries ? prev : { path: dir }));
    listDir(m, dir, ac.signal)
      .then((d) => {
        if (ac.signal.aborted) return;
        const entries = [...d.entries].sort((a, b) => (a.is_dir !== b.is_dir ? (a.is_dir ? -1 : 1) : collator.compare(a.name, b.name)));
        setFolder({ path: d.dir.path || dir, entries });
      })
      .catch((e: unknown) => !ac.signal.aborted && setFolder({ path: dir, error: errorText(e) }));
    return () => ac.abort();
  }, [m, dir, reload, watchTick]);
  return folder;
}
