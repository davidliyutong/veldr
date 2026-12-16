// The text field that takes a label's place while it is renamed, the same
// everywhere: every character selected at the start (or the name without
// its extension), Enter or leaving the field saves, Escape cancels, and a
// key an input method takes is its own. A save that waits for the hub
// (commit) keeps the field, busy, until it is done; one that fails leaves
// the field open with why.
import { useEffect, useRef, useState } from 'react';
import { imeKey } from '../ime';
import { Tooltip } from './Tooltip';

export interface InlineRenameProps {
  value: string;
  className?: string;
  /** Called once when the field closes: with the trimmed text to save, or
   * undefined when cancelled (Escape; with empty="cancel" an emptied name;
   * with unchanged="cancel" the name as it was). After a commit that
   * succeeded it is called with undefined: the name is saved already. */
  onDone(value: string | undefined): void;
  /** Called just before onDone with how the field closes: by a key (Enter,
   * Escape: the row may take the keyboard back) or by being left (the
   * keyboard is elsewhere already). */
  onClose?(by: 'key' | 'blur'): void;
  /** Saves the name itself; a rejection keeps the field open and its
   * message is shown (what failed, in the user's words). */
  commit?(value: string): void | Promise<void>;
  /** Why a name cannot be saved, or nothing; checked before saving. */
  validate?(value: string): string | undefined;
  /** An emptied field: saved as it is ('' asks for the automatic name
   * again, the default) or the same as cancelling. */
  empty?: 'save' | 'cancel';
  /** A name left as it was: saved again (the default) or cancelled. */
  unchanged?: 'save' | 'cancel';
  /** What is selected at the start: everything, or a file's name without
   * its extension. */
  select?: 'all' | 'stem';
  maxLength?: number;
  /** Shown in an empty field (the automatic name it would get). */
  placeholder?: string;
  /** The field's name for assistive technology. */
  label?: string;
}

/** Where a file name's extension starts: the last dot that is not the
 * first character; the whole name without one. */
export function stemEnd(name: string): number {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? dot : name.length;
}

export function InlineRename({
  value,
  className,
  onDone,
  commit,
  validate,
  empty = 'save',
  unchanged = 'save',
  select = 'all',
  maxLength,
  placeholder,
  label,
  onClose,
}: InlineRenameProps) {
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    if (select === 'stem') el.setSelectionRange(0, stemEnd(el.value));
    else el.select();
    // Only when the field appears.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const how = useRef<'key' | 'blur'>('blur');
  const close = (v: string | undefined) => {
    if (done.current) return;
    done.current = true;
    onClose?.(how.current);
    onDone(v);
  };
  const finish = (save: boolean, by: 'key' | 'blur') => {
    if (done.current || busy) return;
    how.current = by;
    if (!save) return close(undefined);
    const v = ref.current!.value.trim();
    if ((v === '' && empty === 'cancel') || (v === value && unchanged === 'cancel')) return close(undefined);
    const bad = validate?.(v);
    if (bad) return setError(bad);
    if (!commit) return close(v);
    let r: void | Promise<void>;
    try {
      r = commit(v);
    } catch (e) {
      return setError(e instanceof Error ? e.message : String(e));
    }
    if (!(r instanceof Promise)) return close(undefined);
    setBusy(true);
    setError(undefined);
    r.then(
      () => close(undefined),
      (e: unknown) => {
        setBusy(false);
        setError(e instanceof Error ? e.message : String(e));
        ref.current?.focus();
      },
    );
  };
  const stop = (e: React.SyntheticEvent) => e.stopPropagation();
  return (
    <>
      {/* The whole reason, also when the line beside is cut short. */}
      <Tooltip content={error}>
        <input
          ref={ref}
          className={`inline-edit ${className ?? ''}`}
          defaultValue={value}
          spellCheck={false}
          maxLength={maxLength}
          placeholder={placeholder}
          aria-label={label}
          aria-invalid={error ? true : undefined}
          aria-busy={busy || undefined}
          readOnly={busy}
          onChange={() => error && setError(undefined)}
          onKeyDown={(e) => {
            e.stopPropagation();
            // A key an input method takes (Enter commits the letters typed as
            // they are, Escape drops them) is its own, not the field's.
            if (imeKey(e.nativeEvent)) return;
            if (e.key === 'Enter') {
              e.preventDefault();
              finish(true, 'key');
            } else if (e.key === 'Escape') finish(false, 'key');
          }}
          // A field left with a name that cannot be saved closes unsaved: an
          // error nobody is looking at must not keep a row in edit mode.
          onBlur={() => (error ? close(undefined) : finish(true, 'blur'))}
          onClick={stop}
          onDoubleClick={stop}
          onMouseDown={stop}
          onPointerDown={stop}
          onContextMenu={stop}
        />
      </Tooltip>
      {error && (
        <span className="inline-edit-error" role="alert">
          {error}
        </span>
      )}
    </>
  );
}

/** Whether a double click on a label starts renaming it: a plain one (with
 * ⌘, Ctrl or Shift it is two selection clicks), not on a control inside
 * the label. */
export function renameClick(e: {
  shiftKey: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  target: EventTarget | null;
}): boolean {
  if (e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return false;
  const el = e.target as Element | null;
  return !(el && typeof el.closest === 'function' && el.closest('input, textarea, select, a[href]'));
}
