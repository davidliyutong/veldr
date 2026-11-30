// A folder of a machine typed, the same wherever one is (a workspace's
// folder, the search's scope, the folder a file is saved in): "~" is the
// home; the folders that complete what is typed are offered under the field
// as it is typed (↓ ↑ choose one, Tab or Enter take it, so does a click;
// Enter without one chosen is onEnter's; Escape hides them). What the
// machine says of the typed folder, the folder it resolves to or why it
// cannot be used, is useFolderCheck's, shown by FolderCheckNote under the
// field; resolveFolder answers the same for a submit.
import { useEffect, useState, type InputHTMLAttributes } from 'react';
import { Folder } from 'lucide-react';
import { t, type MessageKey } from '../i18n';
import { listDir } from '../lib/files';
import { completionParts, expandPath, folderProblem, type FolderProblem } from '../lib/paths';
import { useStore } from '../state/store';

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

/** What the machine says of a typed folder: the absolute folder it
 * resolves to, or why it cannot be used; undefined while unknown. */
export interface FolderCheck {
  path: string;
  resolved?: string;
  problem?: FolderProblem;
}

/** Asks machine m for the typed folder, while it is typed. */
export function useFolderCheck(m: string, value: string): FolderCheck | undefined {
  const home = useStore((s) => s.machines[m]?.info?.home ?? '');
  const typed = typedFolder(value);
  const [check, setCheck] = useState<FolderCheck>();
  useEffect(() => {
    setCheck(undefined);
    if (!typed) return;
    const ac = new AbortController();
    const id = window.setTimeout(async () => {
      try {
        const d = await listDir(m, typed, ac.signal);
        if (ac.signal.aborted) return;
        setCheck(d.dir.is_dir ? { path: typed, resolved: d.dir.path || expandPath(typed, home) } : { path: typed, problem: 'file' });
      } catch (err) {
        const problem = folderProblem(err);
        if (!ac.signal.aborted && problem) setCheck({ path: typed, problem });
      }
    }, CHECK_MS);
    return () => {
      ac.abort();
      window.clearTimeout(id);
    };
  }, [typed, m, home]);
  return check?.path === typed ? check : undefined;
}

/** The absolute folder a typed one is on machine m; fails with its
 * problem ('missing' when the failure tells nothing). */
export async function resolveFolder(m: string, value: string): Promise<string> {
  const typed = typedFolder(value);
  const home = useStore.getState().machines[m]?.info?.home ?? '';
  let problem: FolderProblem;
  try {
    const d = await listDir(m, typed);
    if (d.dir.is_dir) return d.dir.path || expandPath(typed, home);
    problem = 'file';
  } catch (err) {
    problem = folderProblem(err) ?? 'missing';
  }
  throw Object.assign(new Error(problem), { problem });
}

/** The problem resolveFolder failed with. */
export const problemOf = (e: unknown): FolderProblem => (e as { problem?: FolderProblem }).problem ?? 'missing';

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
}

export function PathInput({ m, value, onChange, onEnter, className, inputClassName, onKeyDown, ...rest }: PathInputProps) {
  const [dirs, setDirs] = useState<string[]>([]);
  const [sel, setSel] = useState(-1);
  const [open, setOpen] = useState(true);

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
      if (!ac.signal.aborted) setSel(-1);
    }, COMPLETE_MS);
    return () => {
      ac.abort();
      window.clearTimeout(id);
    };
  }, [value, m]);

  const complete = (name: string) => {
    const [dir] = completionParts(value);
    onChange(`${dir === '/' ? '' : dir}/${name}/`);
    setOpen(true);
  };
  const offered = open ? dirs : [];
  return (
    <div className={`path-input${className ? ` ${className}` : ''}`}>
      <input
        spellCheck={false}
        autoComplete="off"
        {...rest}
        className={`path-input-field${inputClassName ? ` ${inputClassName}` : ''}`}
        value={value}
        role="combobox"
        aria-expanded={offered.length > 0}
        aria-autocomplete="list"
        onChange={(e) => {
          setOpen(true);
          onChange(e.target.value);
        }}
        onBlur={() => setOpen(false)}
        onFocus={() => setOpen(true)}
        onKeyDown={(e) => {
          onKeyDown?.(e);
          if (e.defaultPrevented || e.nativeEvent.isComposing) return;
          if (e.key === 'ArrowDown' && offered.length) {
            e.preventDefault();
            setSel((sel + 1) % offered.length);
          } else if (e.key === 'ArrowUp' && offered.length) {
            e.preventDefault();
            setSel((sel - 1 + offered.length) % offered.length);
          } else if (e.key === 'Tab' && offered.length && !e.shiftKey) {
            e.preventDefault();
            complete(offered[Math.max(sel, 0)]);
          } else if (e.key === 'Escape' && offered.length) {
            // The offers go first; the dialog closes with the next Escape.
            e.preventDefault();
            e.stopPropagation();
            setOpen(false);
          } else if (e.key === 'Enter') {
            e.preventDefault();
            if (sel >= 0 && offered[sel]) complete(offered[sel]);
            else onEnter?.();
          }
        }}
      />
      {offered.length > 0 && (
        <div className="path-input-menu" data-float="" role="listbox">
          {offered.map((d, i) => (
            <div
              key={d}
              role="option"
              aria-selected={i === sel}
              className={`path-input-option${i === sel ? ' sel' : ''}`}
              onMouseDown={(e) => (e.preventDefault(), complete(d))}
            >
              <Folder /> <span className="ellipsis">{d}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
