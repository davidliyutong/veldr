import { useEffect, useLayoutEffect, useMemo, useState, type RefObject } from 'react';
import { highlightDomMatches } from '@workspace/client-core/domFind';
import { paneFindKey, useFindTarget } from '../workbench/findTarget';
import { compileFindQuery, matchRanges } from '@workspace/client-core/textFind';

type ElementRef = RefObject<HTMLElement | null>;
interface DocumentFindOptions {
  m: string;
  pane: string;
  path: string;
  shown: boolean;
  text: string | undefined;
  // In split view only the rendered side may capture the find command.
  scope: ElementRef;
  focus: ElementRef;
  rendered?: ElementRef;
  plain?: ElementRef;
  // React may replace a renderer without changing the file or its text.
  provider?: object;
}

const empty: HTMLElement[] = [];

export function useDocumentFind({ m, pane, path, shown, text, scope, focus, rendered, plain, provider }: DocumentFindOptions) {
  const [finding, setFinding] = useState(false);
  const [query, setQuery] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [regex, setRegex] = useState(false);
  const [focusSeq, setFocusSeq] = useState(0);
  const [marks, setMarks] = useState(empty);
  const [index, setIndex] = useState(0);
  const active = shown && text !== undefined;
  const compiled = useMemo(
    () => (finding && query ? compileFindQuery(query, { caseSensitive, wholeWord, regex }) : {}),
    [finding, query, caseSensitive, wholeWord, regex],
  );
  const plainMatches = useMemo(() => {
    if (rendered || !active || text === undefined || !compiled.re) return [];
    return matchRanges(text, compiled.re, 2000);
  }, [rendered, active, text, compiled.re]);
  const total = rendered ? marks.length : plainMatches.length;
  const selected = total ? Math.min(index, total - 1) : undefined;
  useEffect(() => {
    if (text === undefined) setFinding(false);
  }, [text]);
  useLayoutEffect(() => {
    setIndex(0);
  }, [compiled.re, path, text, rendered]);
  useLayoutEffect(() => {
    const root = rendered?.current;
    const re = compiled.re;
    if (!root || !active || !re) {
      setMarks(empty);
      return;
    }
    // The lazy document can replace its placeholder after the parent
    // committed. Observe only while searching and never observe our marks.
    let current = highlightDomMatches(root, re);
    setMarks(current.marks);
    const options = { childList: true, subtree: true, characterData: true };
    const observer = new MutationObserver((changes) => {
      observer.disconnect();
      current.clear(changes);
      current = highlightDomMatches(root, re);
      setMarks(current.marks);
      observer.observe(root, options);
    });
    observer.observe(root, options);
    return () => {
      const pending = observer.takeRecords();
      observer.disconnect();
      current.clear(pending);
    };
  }, [active, rendered, compiled.re, path, text, provider]);

  useEffect(() => {
    if (selected === undefined) return;
    if (rendered) marks.forEach((el, i) => el.classList.toggle('current', i === selected));
    const hit = rendered ? marks[selected] : plain?.current?.querySelector<HTMLElement>('.preview-find-mark.current');
    hit?.scrollIntoView?.({ block: 'center', inline: 'nearest' });
  }, [marks, rendered, plain, selected, plainMatches]);

  function open(seed?: string) {
    if (!active) return;
    setFinding(true);
    setFocusSeq((n) => n + 1);
    if (seed) setQuery(seed);
  }
  function step(dir: 1 | -1) {
    if (!finding || !query) return open();
    if (total) setIndex((i) => (Math.min(i, total - 1) + dir + total) % total);
  }
  function close() {
    setFinding(false);
    setIndex(0);
    focus.current?.focus({ preventScroll: true });
  }
  const next = () => step(1);
  const previous = () => step(-1);
  useFindTarget(paneFindKey(m, pane), scope, { open, next, previous, close }, active);
  const bar =
    finding && text !== undefined
      ? {
          query,
          onQueryChange: setQuery,
          total,
          selected,
          focusSeq,
          onPrevious: previous,
          onNext: next,
          onClose: close,
          caseSensitive,
          onToggleCaseSensitive: () => setCaseSensitive((v) => !v),
          wholeWord,
          onToggleWholeWord: () => setWholeWord((v) => !v),
          regex,
          onToggleRegex: () => setRegex((v) => !v),
          invalid: !!compiled.error,
        }
      : undefined;
  return { bar, open, plainMatches, selected };
}
