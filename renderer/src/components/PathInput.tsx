import { useWindow } from '@workspace/ui/window';
// A folder of a machine typed, the same wherever one is (a workspace's
// folder, the search's scope, the folder a file is saved in): "~" is the
// home; the folders that complete what is typed are offered under the field
// as it is typed (the kit's Combobox: ↓ ↑ choose one, Tab or Enter take it,
// so does a click; Enter without one chosen is onEnter's; Escape hides
// them). Folders used before (`recent`, newest first) are offered above
// them: all of them until the field is typed in, then those holding what is
// typed; each has a button that removes it (`onForgetRecent`), as
// Shift+Delete does on the one chosen. What the machine says of the typed folder, the folder it
// resolves to or why it cannot be used, is useFolderCheck's, shown by
// FolderCheckNote under the field; resolveFolder answers the same for a
// submit.
import { useEffect, useState, type InputHTMLAttributes, type RefObject } from 'react';
import { Folder, History, X } from 'lucide-react';
import { t, type MessageKey } from '../i18n';
import { FileCode, listDir } from '../lib/files';
import { ApiError } from '../lib/api';
import { completionParts, expandPath, folderProblem, parentOf, tildePath, type FolderProblem } from '../lib/paths';
import { useStore } from '../state/store';
import { FileWatchService, useService } from '../plugin-host/platform';
import { Combobox, type DropdownItem } from '@workspace/ui';

/** How long typing pauses before the machine is asked. */
const COMPLETE_MS = 120;
const CHECK_MS = 250;
/** How many folders are offered at most. */
const OFFERED = 8;

const folderMessage: Record<FolderProblem, MessageKey> = {
  missing: 'newWorkspace.missing',
  file: 'newWorkspace.notFolder',
  denied: 'newWorkspace.denied',
};

/** A typed folder without its trailing slashes ("/" stays). */
export const typedFolder = (value: string) => value.trim().replace(/(.)\/+$/, '$1');

// Keep the listing so an explorer can commit a checked destination without
// a second read, even when the machine resolves a relative or home path.
export async function listTypedFolder(m: string, value: string, signal?: AbortSignal) {
  const typed = typedFolder(value);
  const home = useStore.getState().machines[m]?.info?.home ?? '';
  const listing = await listDir(m, typed, signal);
  if (!listing.dir.is_dir) throw new ApiError(FileCode.NotDir);
  return { ...listing, path: listing.dir.path || expandPath(typed, home) };
}

/** What the machine says of a typed folder: the absolute folder it
 * resolves to, or why it cannot be used; undefined while unknown. */
export interface FolderCheck {
  path: string;
  resolved?: string;
  problem?: FolderProblem;
}

/** Asks machine m for the typed folder, while it is typed, and re-checks
 * automatically when a missing folder's parent directory changes or the window
 * regains focus (e.g. after running `mkdir -p` in a terminal). */
export function useFolderCheck(m: string, value: string): FolderCheck | undefined {
  const window = useWindow();

  const home = useStore((s) => s.machines[m]?.info?.home ?? '');
  const typed = typedFolder(value);
  const [check, setCheck] = useState<FolderCheck>();
  const [recheckTick, setRecheckTick] = useState(0);
  const follow = useService(FileWatchService)?.followFile;
  useEffect(() => {
    setCheck(undefined);
    if (!typed) return;
    const ac = new AbortController();
    const id = window.setTimeout(
      async () => {
        try {
          const { path: resolved } = await listTypedFolder(m, typed, ac.signal);
          if (ac.signal.aborted) return;
          setCheck({ path: typed, resolved });
        } catch (err) {
          const problem = folderProblem(err);
          if (!ac.signal.aborted && problem) setCheck({ path: typed, problem });
        }
      },
      recheckTick > 0 ? 0 : CHECK_MS,
    );
    return () => {
      ac.abort();
      window.clearTimeout(id);
    };
  }, [typed, m, home, recheckTick]);

  const missingTarget = check?.path === typed && check.problem === 'missing' ? expandPath(typed, home) : undefined;
  useEffect(() => {
    if (!missingTarget || !m) return;
    const bump = () => setRecheckTick((n) => n + 1);
    window.addEventListener('focus', bump);
    const parent = parentOf(missingTarget);
    let seen: string | undefined;
    const off = follow?.(m, parent, (s) => {
      const v = s.exists ? `${s.size}:${s.mtime}:${s.rev ?? ''}` : 'gone';
      if (seen !== undefined && seen !== v) bump();
      seen = v;
    });
    return () => {
      window.removeEventListener('focus', bump);
      off?.();
    };
  }, [m, missingTarget, follow]);

  return check?.path === typed ? check : undefined;
}

/** The absolute folder a typed one is on machine m; fails with its
 * problem ('missing' when the failure tells nothing). */
export async function resolveFolder(m: string, value: string): Promise<string> {
  try {
    return (await listTypedFolder(m, value)).path;
  } catch (err) {
    const problem = folderProblem(err) ?? 'missing';
    throw Object.assign(new Error(problem), { problem });
  }
}

/** The problem resolveFolder failed with. */
export const problemOf = (e: unknown): FolderProblem => (e as { problem?: FolderProblem }).problem ?? 'missing';

/** Why a typed folder cannot be used, as the user reads it. */
export const folderProblemText = (problem: FolderProblem): string => t(folderMessage[problem]);

/** What a check says, under the field. */
export function FolderCheckNote({ check, typed }: { check: FolderCheck | undefined; typed: string }) {
  if (check?.problem) return <div className="error small">{t(folderMessage[check.problem])}</div>;
  if (check?.resolved && check.resolved !== typedFolder(typed))
    return <div className="muted small">{t('newWorkspace.resolved', { path: check.resolved })}</div>;
  return null;
}

export interface PathInputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange'> {
  m: string;
  value: string;
  onChange(value: string): void;
  /** Enter without a folder offered chosen. */
  onEnter?(): void;
  /** The field's own class, besides path-input-field. */
  inputClassName?: string;
  /** Folders used before (absolute), newest first, offered above the
   * completions. */
  recent?: readonly string[];
  /** Removes a folder from those used before. */
  onForgetRecent?(dir: string): void;
  /** The field (a form that focuses it: ui/InlineForm.tsx). */
  inputRef?: RefObject<HTMLInputElement | null>;
}

/** A folder offered: one used before (r:<its path>), or one that completes
 * what is typed (d:<its name>). */
type Offer = `r:${string}` | `d:${string}`;

export function PathInput({
  m,
  value,
  onChange,
  onEnter,
  className,
  inputClassName,
  onKeyDown,
  recent,
  onForgetRecent,
  ...rest
}: PathInputProps) {
  const window = useWindow();

  const [dirs, setDirs] = useState<string[]>([]);
  // Typed in since it was shown: the folders used before are filtered.
  const [edited, setEdited] = useState(false);
  const home = useStore((s) => s.machines[m]?.info?.home);

  // The folders that complete what is typed, listed on the machine.
  useEffect(() => {
    const ac = new AbortController();
    const id = window.setTimeout(async () => {
      const [dir, prefix] = completionParts(value);
      try {
        const list = dir ? await listDir(m, dir, ac.signal) : undefined;
        if (ac.signal.aborted) return;
        const names = (list?.entries ?? [])
          .filter((e) => e.is_dir && e.name.startsWith(prefix) && (prefix.startsWith('.') || !e.name.startsWith('.')))
          .map((e) => e.name)
          .sort();
        setDirs(names.length === 1 && names[0] === prefix ? [] : names.slice(0, OFFERED));
      } catch {
        if (!ac.signal.aborted) setDirs([]);
      }
    }, COMPLETE_MS);
    return () => {
      ac.abort();
      window.clearTimeout(id);
    };
  }, [value, m]);

  /** Takes a folder offered: one used before as it is (the list closes),
   * a completion with a slash after it (its folders are offered next). */
  const take = (o: Offer): boolean => {
    if (o.startsWith('r:')) {
      onChange(o.slice(2));
      setEdited(false);
      return false;
    }
    const [dir] = completionParts(value);
    onChange(`${dir === '/' ? '' : dir}/${o.slice(2)}/`);
    return true;
  };
  const typed = typedFolder(value);
  const q = typed.toLowerCase();
  const used = (recent ?? [])
    .filter((d) => d !== typed && (!edited || !q || d.toLowerCase().includes(q) || tildePath(d, home).toLowerCase().includes(q)))
    .slice(0, OFFERED);
  const items: DropdownItem<Offer>[] = [
    ...used.map((d): DropdownItem<Offer> => ({
      value: `r:${d}`,
      label: tildePath(d, home),
      title: d,
      icon: <History />,
      action: onForgetRecent && { label: t('pathInput.forgetRecent'), icon: X, onPress: () => onForgetRecent(d) },
    })),
    ...dirs.map((name): DropdownItem<Offer> => ({ value: `d:${name}`, label: name, icon: <Folder /> })),
  ];
  return (
    <Combobox<Offer>
      {...rest}
      className={`path-input${className ? ` ${className}` : ''}`}
      inputClassName={`path-input-field${inputClassName ? ` ${inputClassName}` : ''}`}
      value={value}
      onChange={(v) => {
        setEdited(true);
        onChange(v);
      }}
      items={items}
      onPick={take}
      // Without its own, Enter is the form's (ui/InlineForm.tsx submits).
      onEnter={onEnter ? () => onEnter() : undefined}
      // Typed in, Tab completes the folder typed before it takes one used before.
      tabPick={() => (edited && dirs.length ? `d:${dirs[0]}` : items[0]?.value)}
      onKeyDown={(e, active) => {
        onKeyDown?.(e);
        if (e.defaultPrevented || e.key !== 'Delete' || !e.shiftKey || !active?.startsWith('r:') || !onForgetRecent) return;
        e.preventDefault();
        onForgetRecent(active.slice(2));
      }}
    />
  );
}
