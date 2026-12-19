import { isHtmlElement, isDomElement, useWindow } from '@workspace/ui/window';
// A machine directory, shared by the explorer, pickers and folder preview.
// The explorer opts into editing and owns the navigation history.
import {
  Fragment,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ReactNode,
  type Ref,
} from 'react';
import { ArrowLeft, ArrowRight, ArrowUp, Copy } from 'lucide-react';
import { openMenu } from '@workspace/ui/contextMenu';
import { IconButton } from '@workspace/ui/IconButton';
import { copyWithFeedback } from '@workspace/ui/toast';
import { Tooltip } from '@workspace/ui/Tooltip';
import { t } from '../i18n';
import { isMac } from '@workspace/input/keys';
import { errorText } from '../lib/api';
import { listDir, type RemoteStat } from '../lib/files';
import { crumbs, normalizeDir, parentOf } from '../lib/paths';
import { FileWatchService, useService } from '../plugin-host/platform';

export interface PathBarProps {
  /** The folder shown (absolute). */
  path: string;
  /** The machine's home, shown as "~". */
  home?: string;
  onGo(path: string): void;
  navigation?: {
    back?: () => void;
    forward?: () => void;
    editPath?: Ref<() => void>;
    /** The owner resolves the path on its machine. Errors leave the current folder unchanged. */
    submit(value: string, signal: AbortSignal): Promise<string | undefined>;
  };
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

export function pathEditKey(e: React.KeyboardEvent) {
  return !e.altKey && !e.shiftKey && (isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) && e.key.toLowerCase() === 'l';
}

type Address = { kind: 'crumbs' } | { kind: 'editing'; error?: string } | { kind: 'opening'; request: AbortController };

export function PathBar(props: PathBarProps) {
  const document = useWindow()?.document;

  const { path, children, className, navigation } = props;
  const previousFocus = useRef<HTMLElement | null>(null);
  const [address, setAddress] = useState<Address>({ kind: 'crumbs' });
  const field = useRef<HTMLInputElement>(null);
  const errorId = useId();
  const editing = navigation && address.kind !== 'crumbs';
  const edit = () => {
    if (field.current) field.current.select();
    else {
      previousFocus.current = isHtmlElement(document.activeElement) ? document.activeElement : null;
      setAddress({ kind: 'editing' });
    }
  };
  useImperativeHandle(navigation?.editPath, () => edit, []);
  useLayoutEffect(() => {
    if (editing) {
      field.current?.focus();
      field.current?.select();
    } else if (previousFocus.current?.isConnected) previousFocus.current.focus();
  }, [editing]);
  useLayoutEffect(() => {
    if (address.kind === 'opening') return () => address.request.abort();
  }, [address]);
  const dismiss = () => {
    if (address.kind === 'opening') address.request.abort();
    setAddress({ kind: 'crumbs' });
  };
  const open = async (value: string) => {
    if (!navigation || address.kind !== 'editing') return;
    const request = new AbortController();
    setAddress({ kind: 'opening', request });
    const error = await navigation.submit(value, request.signal).catch(errorText);
    if (!request.signal.aborted) setAddress(error ? { kind: 'editing', error } : { kind: 'crumbs' });
  };
  const error = address.kind === 'editing' && address.error;
  return (
    <div
      className={`path-bar${className ? ` ${className}` : ''}`}
      onKeyDown={(e) => {
        if (navigation && pathEditKey(e)) {
          e.preventDefault();
          e.stopPropagation();
          edit();
        }
      }}
    >
      {editing ? (
        <div className="path-bar-editor">
          <input
            className="input"
            aria-label={t('path.address')}
            ref={field}
            defaultValue={path}
            autoComplete="off"
            spellCheck={false}
            aria-busy={address.kind === 'opening'}
            readOnly={address.kind === 'opening'}
            aria-invalid={!!error}
            aria-describedby={error ? errorId : undefined}
            onInput={() => {
              if (error) setAddress({ kind: 'editing' });
            }}
            onBlur={() => {
              previousFocus.current = null;
              dismiss();
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || (e.key !== 'Escape' && e.key !== 'Enter')) return;
              e.preventDefault();
              e.stopPropagation();
              if (e.key === 'Escape') dismiss();
              else void open(e.currentTarget.value);
            }}
          />
          {error && (
            <span id={errorId} className="error small" role="alert">
              {error}
            </span>
          )}
        </div>
      ) : (
        <PathTrail {...props} edit={edit} />
      )}
      {children}
    </div>
  );
}

function PathTrail({ path, home, navigation, up = true, onGo, label, crumb, edit }: PathBarProps & { edit: () => void }) {
  const list = crumbs(path, home);
  const nav = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const el = nav.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [path, home]);
  const top = normalizeDir(path) === '/';
  return (
    <>
      {navigation && (
        <>
          <IconButton
            icon={ArrowLeft}
            label={t('path.back')}
            onPress={navigation.back}
            disabledReason={navigation.back ? undefined : { text: t('path.noBack') }}
          />
          <IconButton
            icon={ArrowRight}
            label={t('path.forward')}
            onPress={navigation.forward}
            disabledReason={navigation.forward ? undefined : { text: t('path.noForward') }}
          />
        </>
      )}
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
      <nav
        ref={nav}
        className="path-bar-crumbs"
        data-editable={navigation ? '' : undefined}
        onClick={(e) => {
          if (navigation && e.target === e.currentTarget) edit();
        }}
        aria-label={label ?? t('path.crumbs')}
      >
        {list.map(([p, name], i) => (
          <Fragment key={p}>
            {i > 0 && list[i - 1][1] !== '/' && <span className="path-bar-sep">/</span>}
            <Tooltip content={p}>
              <button
                type="button"
                className="path-bar-crumb"
                data-path={p}
                aria-current={i === list.length - 1 ? 'location' : undefined}
                onClick={navigation && i === list.length - 1 ? edit : () => onGo(p)}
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
    </>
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
  const field = isDomElement(e.target) && !!e.target.closest('input, textarea, [contenteditable]');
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
