import { isDomElement, useWindow } from '../window';
// The find bar (docs/features/52-ui-components.md): one for every surface
// that finds text (a terminal, an editor, a preview, a chat, the browser, a
// PDF, Markdown, the Git graph), floating at the top right of its pane; the
// browser's is a strip above the page, which a native view would cover
// (BrowserLayer.tsx, docs/features/32-browser-and-ports.md). It is drawn while find is open and leaves the page when it
// closes (Presence: it plays its exit, then is removed), so nothing hidden
// keeps a shadow or takes keys; the keyboard goes back to the pane.
//
// - Its query and its option toggles look like one field; the toggles (case,
//   whole word, regular expression) are IconButtons of the small size, as
//   inside a row, and a press on any of its buttons leaves the keyboard
//   where it was (in the field).
// - It says where the current match is ("3 of 12"), or that there is none;
//   previous, next and close are IconButtons with their keys in the hints.
// - Escape closes it from anywhere in it; Enter goes to the next match and
//   Shift+Enter to the previous (a terminal, whose newest match is at the
//   bottom, swaps them: enterIsPrevious), F3 and Shift+F3 too. The page's
//   own find keys (Find, Find Next, Find Previous) reach it through
//   keyCommand: the kit cannot read the keymap, which the Mobile PWA does
//   not have (workbench/FindBar.tsx gives the desktop UI's).
// - Where text can be edited (an editor) a second row
//   replaces: its field, Replace (Enter in it) and Replace All (⌘/Ctrl+Enter
//   in it). The row opens with its toggle at the bar's start or with the
//   editor's Replace key (⌘⌥F on macOS, Ctrl+H elsewhere).
import { useCallback, useEffect, useLayoutEffect, useRef, type ReactElement } from 'react';
import { CaseSensitive, ChevronDown, ChevronRight, ChevronUp, Regex, Replace, ReplaceAll, WholeWord, X } from 'lucide-react';
import { t } from '../i18n/kit';
import { isMac, keyLabel } from '@workspace/input/keys';
import type { DisabledReason } from './disabled';
import { IconButton, IconButtonSize } from './IconButton';
import { useFloatSurface } from './overlay';
import { Presence, type PresenceState } from './presence';

/** What the bar says about the matches: "3 of 12", "12" without a current
 * one, "No matches", nothing without a query. */
export function findCount(st: { query: string; total: number; selected?: number }): string {
  if (!st.query) return '';
  if (st.total === 0) return t('find.none');
  if (st.selected === undefined) return String(st.total);
  return t('find.count', { n: st.selected + 1, total: st.total });
}

/** Handlers passed to `useFindTarget`. */
export interface FindTargetHandlers {
  open(seed?: string): void;
  replace?(seed?: string): void;
  next?(): void;
  previous?(): void;
  close?(): void;
  priority?: number;
}

/** One of the page's find commands a key in the bar is bound to. */
export type FindKeyCommand = 'open' | 'next' | 'previous';

/** The second row, where text can be replaced. */
export interface FindReplaceProps {
  value: string;
  onChange(value: string): void;
  /** Replaces the current match (and goes to the next). */
  onReplace(): void;
  /** Replaces every match at once (one step to undo). */
  onReplaceAll(): void;
  /** Whether the row is shown; its toggle and the Replace key change it. */
  open: boolean;
  onOpenChange(open: boolean): void;
  /** Why nothing can be replaced now. */
  disabledReason?: DisabledReason;
}

export interface FindBarProps {
  /** Whether it is shown (default true): it mounts as it opens and leaves
   * the page after its exit as it closes. */
  open?: boolean;
  query: string;
  onQueryChange(query: string): void;
  total: number;
  /** Zero-based index of the current match, or undefined when none is selected. */
  selected?: number;
  /** Incrementing counter that focuses and selects the query field (or
   * the replace field, focusField). */
  focusSeq: number;
  /** The field focusSeq puts the keyboard in: the query's by default. */
  focusField?: 'find' | 'replace';
  onPrevious(): void;
  onNext(): void;
  onClose(): void;
  /** When true (terminals), Enter invokes `onPrevious` (older/up) and
   * Shift+Enter invokes `onNext` (newer/down). Default false (Enter = next). */
  enterIsPrevious?: boolean;
  caseSensitive?: boolean;
  onToggleCaseSensitive?(): void;
  wholeWord?: boolean;
  onToggleWholeWord?(): void;
  regex?: boolean;
  onToggleRegex?(): void;
  /** Marks the query field invalid (e.g. malformed regular expression). */
  invalid?: boolean;
  /** Optional custom status text overriding `findCount(...)`. */
  statusText?: string;
  label?: string;
  placeholder?: string;
  previousLabel?: string;
  nextLabel?: string;
  closeLabel?: string;
  /** True (default) for floating `[data-float]` corner overlay; false for
   * inline bars above native views (avoiding `[data-float]` occlusion). */
  floating?: boolean;
  className?: string;
  /** Replacing, where text can be edited: the second row. */
  replace?: FindReplaceProps;
  /** The page's find command a key pressed in the bar is bound to, if any:
   * Find puts the keyboard back in the query, Find Next and Find Previous
   * step as Enter and Shift+Enter do. */
  keyCommand?(ev: KeyboardEvent): FindKeyCommand | undefined;
}

/** The find bar of a pane (see the header). */
export function FindBar({ open = true, ...props }: FindBarProps): ReactElement {
  return <Presence value={open}>{(_, state) => <Bar {...props} state={state} />}</Presence>;
}

/** The editor's Replace key, as Monaco binds it: ⌘⌥F on macOS, Ctrl+H
 * elsewhere (by the physical key: Option changes the character). */
function isReplaceKey(ev: KeyboardEvent): boolean {
  if (ev.shiftKey) return false;
  return isMac
    ? ev.metaKey && ev.altKey && !ev.ctrlKey && ev.code === 'KeyF'
    : ev.ctrlKey && !ev.altKey && !ev.metaKey && ev.code === 'KeyH';
}

const composing = (ev: KeyboardEvent) => ev.isComposing || ev.keyCode === 229;

function Bar({
  state,
  query,
  onQueryChange,
  total,
  selected,
  focusSeq,
  focusField = 'find',
  onPrevious,
  onNext,
  onClose,
  enterIsPrevious = false,
  caseSensitive,
  onToggleCaseSensitive,
  wholeWord,
  onToggleWholeWord,
  regex,
  onToggleRegex,
  invalid = false,
  statusText,
  label,
  placeholder,
  previousLabel,
  nextLabel,
  closeLabel,
  floating = true,
  className,
  replace,
  keyCommand,
}: Omit<FindBarProps, 'open'> & { state: PresenceState }) {
  const document = useWindow()?.document;

  const root = useRef<HTMLDivElement>(null);
  const floatRef = useFloatSurface<HTMLDivElement>(floating);
  const setRoot = useCallback(
    (el: HTMLDivElement | null) => {
      root.current = el;
      floatRef(el);
    },
    [floatRef],
  );
  const input = useRef<HTMLInputElement>(null);
  const replaceInput = useRef<HTMLInputElement>(null);
  const replaceOpen = !!replace?.open;
  // The replace row opened by its key: the keyboard goes into it.
  const replaceFocus = useRef(false);

  const focusInput = (field: 'find' | 'replace') => {
    const el = field === 'replace' && replaceInput.current ? replaceInput.current : input.current;
    el?.focus({ preventScroll: true });
    el?.select();
  };

  useEffect(() => {
    focusInput(focusField);
    // The request is the counter; the field goes with it.
  }, [focusSeq]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!replaceOpen || !replaceFocus.current) return;
    replaceFocus.current = false;
    focusInput('replace');
  });

  // Closing with the keyboard in it (its exit makes it inert, and then it
  // leaves the page): the keyboard goes to the pane it is in, unless whoever
  // closed it put it somewhere already.
  useLayoutEffect(() => {
    const el = root.current;
    if (state !== 'closed' || !el) return;
    if (el.contains(document.activeElement)) returnFocus(el);
  }, [state]);
  useLayoutEffect(() => {
    const el = root.current;
    return () => {
      if (el?.contains(document.activeElement)) returnFocus(el);
    };
  }, []);

  /** Enter (forward) or Shift+Enter as the bar steps. */
  const step = (forward: boolean) => {
    if (enterIsPrevious === forward) onPrevious();
    else onNext();
  };

  const onKeyDown = (e: KeyboardEvent) => {
    // Its keys are its own: the pane's and the page's shortcuts stay out,
    // and so does an editor's keymap when the bar lies in the editor's
    // container (Monaco listens there).
    e.stopPropagation();
    if (composing(e)) return;
    const inQuery = e.target === input.current;
    const inReplace = e.target === replaceInput.current;
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (e.key === 'Enter' && inQuery) {
      e.preventDefault();
      step(!e.shiftKey);
    } else if (e.key === 'Enter' && inReplace && replace) {
      e.preventDefault();
      if (replace.disabledReason || !total) return;
      if (e.metaKey || e.ctrlKey) replace.onReplaceAll();
      else replace.onReplace();
    } else if (e.key === 'F3' && !e.altKey && !e.metaKey && !e.ctrlKey) {
      e.preventDefault();
      step(!e.shiftKey);
    } else if (replace && !replace.disabledReason && isReplaceKey(e)) {
      e.preventDefault();
      if (replace.open) focusInput('replace');
      else {
        replaceFocus.current = true;
        replace.onOpenChange(true);
      }
    } else {
      const command = keyCommand?.(e);
      if (!command) return;
      e.preventDefault();
      if (command === 'open') focusInput('find');
      else step(command === 'next');
    }
  };
  const keys = useRef(onKeyDown);
  keys.current = onKeyDown;
  // The element's own listener, not React's (which listens at the root):
  // it stops the keys before the editor's container sees them.
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    const fn = (e: KeyboardEvent) => keys.current(e);
    el.addEventListener('keydown', fn);
    return () => el.removeEventListener('keydown', fn);
  }, []);

  const none = invalid || (!!query && total === 0);
  const count = statusText ?? (invalid ? t('find.invalidRegex') : findCount({ query, total, selected }));
  const ph = placeholder ?? t('find.placeholder');
  const noMatch: DisabledReason | undefined = total ? undefined : { text: t('find.none') };
  const replaceReason = replace?.disabledReason ?? noMatch;
  const field = { spellCheck: false, autoCapitalize: 'off', autoComplete: 'off', autoCorrect: 'off' } as const;

  return (
    <div
      ref={setRoot}
      className={`find-bar${floating ? '' : ' inline'}${className ? ` ${className}` : ''}`}
      {...(floating ? { 'data-float': '' } : {})}
      data-state={state}
      inert={state === 'closed' || undefined}
      role="search"
      aria-label={label ?? t('find.label')}
      onMouseDown={(e) => {
        // The pane under it does not take this press (it would focus the
        // pane), and a button pressed leaves the keyboard in the field.
        e.stopPropagation();
        if (isDomElement(e.target) && e.target.closest('button')) e.preventDefault();
      }}
    >
      {replace && (
        <IconButton
          icon={replaceOpen ? ChevronDown : ChevronRight}
          label={t('find.toggleReplace')}
          expanded={replaceOpen}
          data-find-replace-toggle=""
          onPress={() => replace.onOpenChange(!replaceOpen)}
        />
      )}
      <div className="find-rows">
        <div className={`find-field${none ? ' none' : ''}`}>
          <input
            ref={input}
            className="find-input"
            value={query}
            placeholder={ph}
            aria-label={ph}
            aria-invalid={invalid || undefined}
            {...field}
            onChange={(e) => onQueryChange(e.target.value)}
          />
          <IconButtonSize.Provider value="sm">
            {onToggleCaseSensitive && (
              <IconButton icon={CaseSensitive} label={t('find.matchCase')} pressed={!!caseSensitive} onPress={onToggleCaseSensitive} />
            )}
            {onToggleWholeWord && (
              <IconButton icon={WholeWord} label={t('find.wholeWord')} pressed={!!wholeWord} onPress={onToggleWholeWord} />
            )}
            {onToggleRegex && <IconButton icon={Regex} label={t('find.regex')} pressed={!!regex} onPress={onToggleRegex} />}
          </IconButtonSize.Provider>
        </div>
        <div className="find-actions">
          <span className="find-count small muted" aria-live="polite">
            {count}
          </span>
          <IconButton
            icon={ChevronUp}
            label={previousLabel ?? t('find.previous')}
            shortcut={keyLabel(enterIsPrevious ? 'enter' : 'shift+enter')}
            disabledReason={noMatch}
            data-find-step="previous"
            onPress={onPrevious}
          />
          <IconButton
            icon={ChevronDown}
            label={nextLabel ?? t('find.next')}
            shortcut={keyLabel(enterIsPrevious ? 'shift+enter' : 'enter')}
            disabledReason={noMatch}
            data-find-step="next"
            onPress={onNext}
          />
          <IconButton icon={X} label={closeLabel ?? t('find.close')} shortcut={keyLabel('escape')} data-find-close="" onPress={onClose} />
        </div>
        {replace && replaceOpen && (
          <>
            <div className="find-field">
              <input
                ref={replaceInput}
                className="find-input"
                data-find-replace=""
                value={replace.value}
                placeholder={t('find.replacePlaceholder')}
                aria-label={t('find.replacePlaceholder')}
                {...field}
                onChange={(e) => replace.onChange(e.target.value)}
              />
            </div>
            <div className="find-actions">
              <IconButton
                icon={Replace}
                label={t('find.replace')}
                shortcut={keyLabel('enter')}
                disabledReason={replaceReason}
                data-find-replace-one=""
                onPress={replace.onReplace}
              />
              <IconButton
                icon={ReplaceAll}
                label={t('find.replaceAll')}
                shortcut={keyLabel(isMac ? 'cmd+enter' : 'ctrl+enter')}
                disabledReason={replaceReason}
                data-find-replace-all=""
                onPress={replace.onReplaceAll}
              />
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/** The pane a bar lies in: the nearest element around it that takes the
 * keyboard (a pane's body, an editor's root, which hands it on). */
function returnFocus(bar: HTMLElement) {
  const to = bar.parentElement?.closest<HTMLElement>('[tabindex]');
  to?.focus({ preventScroll: true });
}
