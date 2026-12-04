// Reusable in-pane find bar (<PaneFindBar />) and the terminal's find bar
// (<FindBar />, docs/features/26-web-terminals.md). Supports query input,
// match counter ("n of total"), previous/next stepping, close, optional
// Case Sensitive / Whole Word / Regular Expression toggle buttons, and
// Enter / Shift+Enter / Escape / Cmd+F / Cmd+G keyboard handling.

import { useEffect, useRef } from 'react';
import { CaseSensitive, ChevronDown, ChevronUp, Regex, WholeWord, X } from 'lucide-react';
import { t } from '../i18n';
import { closeFind, findStep, setFindQuery, useFind } from '../vt/find';
import { paneHandle } from '../state/panes';
import { isCommandKey } from '../keymap';
import './findBar.css';

/** What the bar says about the matches. */
export function findCount(st: { query: string; total: number; selected?: number }): string {
  if (!st.query) return '';
  if (st.total === 0) return t('find.none');
  if (st.selected === undefined) return String(st.total);
  return t('find.count', { n: st.selected + 1, total: st.total });
}

export interface PaneFindBarProps {
  query: string;
  onQueryChange(query: string): void;
  total: number;
  /** Zero-based index of the current match, or undefined when none is selected. */
  selected?: number;
  /** Incrementing counter that focuses and selects the query input. */
  focusSeq: number;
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
}

export function PaneFindBar({
  query,
  onQueryChange,
  total,
  selected,
  focusSeq,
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
}: PaneFindBarProps) {
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    input.current?.focus({ preventScroll: true });
    input.current?.select();
  }, [focusSeq]);

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    e.stopPropagation();
    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (enterIsPrevious) {
        if (e.shiftKey) onNext();
        else onPrevious();
      } else {
        if (e.shiftKey) onPrevious();
        else onNext();
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (isCommandKey(e.nativeEvent, 'find.open')) {
      e.preventDefault();
      input.current?.focus({ preventScroll: true });
      input.current?.select();
    } else if (isCommandKey(e.nativeEvent, 'find.next')) {
      e.preventDefault();
      if (enterIsPrevious) onPrevious();
      else onNext();
    } else if (isCommandKey(e.nativeEvent, 'find.previous')) {
      e.preventDefault();
      if (enterIsPrevious) onNext();
      else onPrevious();
    }
  };

  const none = invalid || (!!query && total === 0);
  const count = statusText ?? (invalid ? t('find.invalidRegex') : findCount({ query, total, selected }));
  const prevTitle = previousLabel ?? t('find.previous');
  const nextTitle = nextLabel ?? t('find.next');
  const closeTitle = closeLabel ?? t('find.close');
  const ph = placeholder ?? t('find.placeholder');

  return (
    <div
      className={`find-bar${floating ? '' : ' inline'}${className ? ` ${className}` : ''}`}
      {...(floating ? { 'data-float': '' } : {})}
      role="search"
      aria-label={label ?? t('find.label')}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div className={`find-field ${none ? 'none' : ''}`}>
        <input
          ref={input}
          className="find-input"
          value={query}
          placeholder={ph}
          aria-label={ph}
          spellCheck={false}
          autoCapitalize="off"
          autoComplete="off"
          autoCorrect="off"
          onChange={(e) => onQueryChange(e.target.value)}
          onKeyDown={onKeyDown}
        />
        {onToggleCaseSensitive && (
          <button
            type="button"
            className={`icon find-opt${caseSensitive ? ' on' : ''}`}
            title={t('find.matchCase')}
            aria-label={t('find.matchCase')}
            aria-pressed={!!caseSensitive}
            onMouseDown={(e) => e.preventDefault()}
            onClick={onToggleCaseSensitive}
          >
            <CaseSensitive />
          </button>
        )}
        {onToggleWholeWord && (
          <button
            type="button"
            className={`icon find-opt${wholeWord ? ' on' : ''}`}
            title={t('find.wholeWord')}
            aria-label={t('find.wholeWord')}
            aria-pressed={!!wholeWord}
            onMouseDown={(e) => e.preventDefault()}
            onClick={onToggleWholeWord}
          >
            <WholeWord />
          </button>
        )}
        {onToggleRegex && (
          <button
            type="button"
            className={`icon find-opt${regex ? ' on' : ''}`}
            title={t('find.regex')}
            aria-label={t('find.regex')}
            aria-pressed={!!regex}
            onMouseDown={(e) => e.preventDefault()}
            onClick={onToggleRegex}
          >
            <Regex />
          </button>
        )}
      </div>
      <span className="find-count small muted" aria-live="polite">
        {count}
      </span>
      <button type="button" className="icon" title={prevTitle} aria-label={prevTitle} disabled={!total} onClick={onPrevious}>
        <ChevronUp />
      </button>
      <button type="button" className="icon" title={nextTitle} aria-label={nextTitle} disabled={!total} onClick={onNext}>
        <ChevronDown />
      </button>
      <button type="button" className="icon" title={closeTitle} aria-label={closeTitle} onClick={onClose}>
        <X />
      </button>
    </div>
  );
}

/** Terminal find bar: searches the terminal's screen and scrollback via
 * libghostty-vt (ASCII case-insensitive); Enter goes to the older match,
 * Shift+Enter to the newer one, Escape closes and returns focus. */
export function FindBar({ m, terminal }: { m: string; terminal: string }) {
  const st = useFind();

  const close = () => {
    closeFind();
    paneHandle(m, terminal)?.focus();
  };

  return (
    <PaneFindBar
      query={st.query}
      onQueryChange={setFindQuery}
      total={st.total}
      selected={st.selected}
      focusSeq={st.focusSeq}
      enterIsPrevious
      previousLabel={t('find.older')}
      nextLabel={t('find.newer')}
      onPrevious={() => findStep(true)}
      onNext={() => findStep(false)}
      onClose={close}
    />
  );
}
