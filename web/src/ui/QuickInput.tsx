// Quick input (docs/features/52-ui-components.md): one line, with suggestions
// under it, for what takes one or two words (a new branch's name, a rename, a
// tag, a stash's message), where a dialog would be too much. It opens under
// the control that asked for it, or at the top of the window, centered, as
// the command palette does (and from the palette: an operation it starts asks
// with quickInput()). A second word is a second quickInput() after the first.
//
// It is a combo box (React Aria's useComboBox): typing filters the
// suggestions, the arrow keys move through them, a press on one takes it.
// Enter takes what is typed, or the suggestion the arrow keys are on; while
// validate says what is wrong it shows under the line and Enter waits.
// Escape, or a press outside, cancels. It lies in a popover of the overlay
// stack (Popover) and follows what it is under when that scrolls.
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactElement, type RefObject } from 'react';
import { createRoot } from 'react-dom/client';
import { useComboBox, useFilter, useListBox, useOption } from 'react-aria';
import { Item, useComboBoxState, type ComboBoxState } from 'react-stately';
import { t } from '../i18n/kit';
import { Popover, type PopoverAnchor } from './Popover';
import { exitDuration, PresenceContext } from './presence';
import { UiProvider } from './UiProvider';

/** Suggestions: a list the typing filters, or what to suggest for what is
 * typed (perhaps read from the hub). */
export type QuickInputSuggestions = readonly string[] | ((query: string) => readonly string[] | Promise<readonly string[]>);

export interface QuickInputOptions {
  /** What it asks ("New branch from main"): above the line, and its name. */
  title?: string;
  placeholder?: string;
  /** What is in the line when it opens (selected, so typing replaces it). */
  value?: string;
  suggestions?: QuickInputSuggestions;
  /** What is wrong with the text, if anything (Enter waits). */
  validate?(value: string): string | undefined;
  /** An empty line is an answer too (a tag's message, a stash's): Enter
   * takes it; otherwise one is required. */
  optional?: boolean;
}

export interface QuickInputProps extends QuickInputOptions {
  open: boolean;
  /** Under an element, or at a point; at the top of the window, centered,
   * when unset. */
  anchor?: PopoverAnchor;
  onSubmit(value: string): void;
  onCancel(): void;
}

/** Where a quick input with no anchor opens: centered, a little below the
 * window's top, as the palette. */
function topCenter(): { x: number; y: number } {
  const w = typeof window === 'undefined' ? 0 : window.innerWidth;
  const h = typeof window === 'undefined' ? 0 : window.innerHeight;
  return { x: Math.round(w / 2), y: Math.round(h * 0.12) };
}

/** A quick input (see the header). */
export function QuickInput({ open, anchor, onCancel, title, placeholder, ...rest }: QuickInputProps): ReactElement {
  const [at] = useState(() => anchor ?? topCenter());
  const centered = !anchor;
  return (
    <Popover
      open={open}
      anchor={anchor ?? at}
      placement={centered ? 'bottom' : 'bottom start'}
      role="dialog"
      label={title ?? placeholder ?? t('ui.quickInput.label')}
      focus="first"
      keepOnScroll
      className="ui-quick-input"
      data-centered={centered ? '' : undefined}
      onClose={() => onCancel()}
    >
      <Body {...rest} title={title} placeholder={placeholder} onCancel={onCancel} />
    </Popover>
  );
}

interface Suggestion {
  id: string;
}

function Body({
  title,
  placeholder,
  value = '',
  suggestions,
  validate,
  optional,
  onSubmit,
  onCancel,
}: Omit<QuickInputProps, 'open' | 'anchor'>) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState(value);
  const [tried, setTried] = useState(false);
  const fixed = Array.isArray(suggestions) ? (suggestions as readonly string[]) : undefined;
  const lookup = typeof suggestions === 'function' ? suggestions : undefined;
  const [found, setFound] = useState<readonly string[]>([]);
  const { contains } = useFilter({ sensitivity: 'base' });

  // Suggestions of what is typed, the latest answer winning.
  useEffect(() => {
    if (!lookup) return;
    let live = true;
    void Promise.resolve(lookup(query)).then(
      (r) => live && setFound(r),
      () => live && setFound([]),
    );
    return () => {
      live = false;
    };
  }, [lookup, query]);

  // The same list while its words are the same: the combo box's state
  // follows a new one.
  const words = fixed ?? found;
  const wordsKey = words.join('\n');
  const items = useMemo(
    () => words.filter((s, i, all) => all.indexOf(s) === i).map((s): Suggestion => ({ id: s })),
    [wordsKey], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const state = useComboBoxState<Suggestion>({
    ...(fixed ? { defaultItems: items, defaultFilter: contains } : { items }),
    children: (item: Suggestion) => <Item key={item.id}>{item.id}</Item>,
    inputValue: query,
    onInputChange: setQuery,
    allowsCustomValue: true,
    menuTrigger: 'focus',
    shouldCloseOnBlur: false,
    onSelectionChange: (key) => {
      // A suggestion pressed (or taken): it is the answer.
      if (key != null) finish(String(key));
    },
  });
  const { inputProps, listBoxProps } = useComboBox<Suggestion>(
    {
      inputRef: input,
      listBoxRef: list,
      popoverRef: box,
      'aria-label': title ?? placeholder ?? t('ui.quickInput.label'),
      placeholder,
      allowsCustomValue: true,
      menuTrigger: 'focus',
    },
    state,
  );

  const problem = (text: string) => (text.trim() ? validate?.(text) : optional ? undefined : t('ui.valid.required'));
  const message = tried || query ? problem(query) : undefined;

  function finish(text: string) {
    setTried(true);
    if (problem(text)) {
      setQuery(text);
      return;
    }
    onSubmit(text);
  }

  useEffect(() => {
    // What it opened with is selected: typing replaces it.
    input.current?.select();
  }, []);

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      const focused = state.isOpen ? state.selectionManager.focusedKey : null;
      finish(focused != null ? String(focused) : query);
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onCancel();
      return;
    }
    inputProps.onKeyDown?.(e);
  };

  const shown = state.isOpen && state.collection.size > 0;
  const messageId = `${id}-message`;
  return (
    <>
      {title && <div className="ui-quick-input-title">{title}</div>}
      <input
        {...inputProps}
        onKeyDown={onKeyDown}
        ref={input}
        className="ui-quick-input-field"
        aria-invalid={message ? true : undefined}
        aria-describedby={message ? messageId : undefined}
        spellCheck={false}
        autoComplete="off"
      />
      {message && (
        <div id={messageId} className="ui-field-message">
          {message}
        </div>
      )}
      <div ref={box} className="ui-quick-input-suggestions" hidden={!shown}>
        {shown && <Suggestions listBoxProps={listBoxProps} state={state} list={list} />}
      </div>
    </>
  );
}

function Suggestions({
  listBoxProps,
  state,
  list,
}: {
  listBoxProps: Parameters<typeof useListBox<Suggestion>>[0];
  state: ComboBoxState<Suggestion>;
  list: RefObject<HTMLUListElement | null>;
}) {
  const { listBoxProps: props } = useListBox<Suggestion>(
    { ...listBoxProps, shouldSelectOnPressUp: true, shouldFocusOnHover: true },
    state,
    list,
  );
  return (
    <ul {...props} ref={list} className="ui-quick-input-list">
      {[...state.collection].map((item) => (
        <Suggested key={item.key} itemKey={item.key} text={item.textValue} state={state} />
      ))}
    </ul>
  );
}

/** A suggestion's key in the combo box's collection. */
type ItemKey = NonNullable<ComboBoxState<Suggestion>['selectedKey']>;

function Suggested({ itemKey, text, state }: { itemKey: ItemKey; text: string; state: ComboBoxState<Suggestion> }) {
  const ref = useRef<HTMLLIElement>(null);
  const { optionProps, isFocused } = useOption({ key: itemKey }, state, ref);
  return (
    <li {...optionProps} ref={ref} className="ui-quick-input-option" data-focused={isFocused || undefined}>
      {text}
    </li>
  );
}

// ---- the imperative form ----

let openOne: (() => void) | undefined;

/** Asks for a line: resolves with what was entered, or undefined when
 * cancelled (Escape, a press outside, another quick input opened). Under
 * anchor (an element or a point), else at the top of the window, centered. */
export function quickInput(options: QuickInputOptions & { anchor?: Element | { x: number; y: number } }): Promise<string | undefined> {
  openOne?.();
  return new Promise((resolve) => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const { anchor: at, ...rest } = options;
    const anchor: PopoverAnchor | undefined = at === undefined ? undefined : 'x' in at && !(at instanceof Element) ? at : { current: at };
    let done = false;
    const view = (state: 'open' | 'closed') => (
      <UiProvider>
        <PresenceContext.Provider value={state}>
          <QuickInput {...rest} open anchor={anchor} onSubmit={(v) => settle(v)} onCancel={() => settle(undefined)} />
        </PresenceContext.Provider>
      </UiProvider>
    );
    const end = () => {
      root.unmount();
      host.remove();
    };
    function settle(r: string | undefined) {
      if (done) return;
      done = true;
      if (openOne === cancel) openOne = undefined;
      resolve(r);
      const ms = exitDuration();
      if (!ms) return void queueMicrotask(end);
      root.render(view('closed'));
      setTimeout(end, ms);
    }
    const cancel = () => settle(undefined);
    openOne = cancel;
    root.render(view('open'));
  });
}
