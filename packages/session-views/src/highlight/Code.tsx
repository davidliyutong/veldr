// Code colored by its language (highlighter.ts): the text shows at once,
// its colors when the grammar has loaded.

import { memo, useEffect, useRef, useState } from 'react';
import { highlightCached, highlightIncremental, highlightIncrementalSync, type IncrementalHighlightState, type Piece } from './highlighter';
import './highlight.css';

/** The colored lines of text in language lang, or undefined until they are
 * known (and for good when the language is none of ours). Uses a content-keyed
 * cache for instant remount hits and incremental line-prefix tokenization for
 * streaming code blocks. When `live` is true, transient prefixes skip writing
 * to the shared LRU cache so streaming does not evict settled blocks. */
export function useHighlight(text: string, lang: string | undefined, live = false): Piece[][] | undefined {
  const incRef = useRef<IncrementalHighlightState | undefined>(undefined);
  const cache = !live;
  const cached = highlightCached(text, lang);
  const syncInc = !cached && lang ? highlightIncrementalSync(text, lang, incRef.current, { cache }) : undefined;
  if (syncInc) incRef.current = syncInc;
  const syncLines = cached ?? syncInc?.lines;
  const [done, setDone] = useState<{ text: string; lang: string | undefined; lines?: Piece[][] }>();
  useEffect(() => {
    let active = true;
    if (!lang || syncLines) return;
    highlightIncremental(text, lang, incRef.current, { cache }).then(
      (res) => {
        if (!active) return;
        if (res) {
          incRef.current = res;
          setDone({ text, lang, lines: res.lines });
        } else {
          setDone({ text, lang, lines: undefined });
        }
      },
      () => {},
    );
    return () => {
      active = false;
    };
  }, [text, lang, syncLines, cache]);
  if (syncLines) return syncLines;
  return done && done.text === text && done.lang === lang ? done.lines : undefined;
}

/** One syntax-highlighted line; memoized so unchanged prefix lines returned
 * by incremental tokenization skip DOM reconciliation on streaming frames. */
const CodeLine = memo(function CodeLine({ line, newline }: { line: Piece[]; newline: boolean }) {
  return (
    <>
      {line.map((p, j) =>
        p.role ? (
          <span key={j} className={`syn-${p.role}`}>
            {p.text}
          </span>
        ) : (
          p.text
        ),
      )}
      {newline ? '\n' : ''}
    </>
  );
});

/** Lines of pieces as text with a span per role. */
export const Pieces = memo(function Pieces({ lines }: { lines: Piece[][] }) {
  const last = lines.length - 1;
  return (
    <>
      {lines.map((line, i) => (
        <CodeLine key={i} line={line} newline={i < last} />
      ))}
    </>
  );
});

/** A block of code in language lang (an id of languages.ts). */
export const Code = memo(function Code({
  text,
  lang,
  className,
  live,
}: {
  text: string;
  lang?: string;
  className?: string;
  live?: boolean;
}) {
  const lines = useHighlight(text, lang, live);
  return (
    <pre className={className}>
      <code>{lines ? <Pieces lines={lines} /> : text}</code>
    </pre>
  );
});
