// Code colored by its language (highlighter.ts): the text shows at once,
// its colors when the grammar has loaded.

import { Fragment, memo, useEffect, useRef, useState } from 'react';
import { highlightCached, highlightIncremental, highlightIncrementalSync, type IncrementalHighlightState, type Piece } from './highlighter';
import './highlight.css';

/** The colored lines of text in language lang, or undefined until they are
 * known (and for good when the language is none of ours). Uses a content-keyed
 * cache for instant remount hits and incremental line-prefix tokenization for
 * streaming code blocks. */
export function useHighlight(text: string, lang: string | undefined): Piece[][] | undefined {
  const incRef = useRef<IncrementalHighlightState | undefined>(undefined);
  const cached = highlightCached(text, lang);
  const syncInc = !cached && lang ? highlightIncrementalSync(text, lang, incRef.current) : undefined;
  if (syncInc) incRef.current = syncInc;
  const syncLines = cached ?? syncInc?.lines;
  const [done, setDone] = useState<{ text: string; lang: string | undefined; lines?: Piece[][] }>();
  useEffect(() => {
    let live = true;
    if (!lang || syncLines) return;
    highlightIncremental(text, lang, incRef.current).then(
      (res) => {
        if (!live) return;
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
      live = false;
    };
  }, [text, lang, syncLines]);
  if (syncLines) return syncLines;
  return done && done.text === text && done.lang === lang ? done.lines : undefined;
}

/** Lines of pieces as text with a span per role. */
export const Pieces = memo(function Pieces({ lines }: { lines: Piece[][] }) {
  return (
    <>
      {lines.map((line, i) => (
        <Fragment key={i}>
          {line.map((p, j) =>
            p.role ? (
              <span key={j} className={`syn-${p.role}`}>
                {p.text}
              </span>
            ) : (
              p.text
            ),
          )}
          {i < lines.length - 1 ? '\n' : ''}
        </Fragment>
      ))}
    </>
  );
});

/** A block of code in language lang (an id of languages.ts). */
export const Code = memo(function Code({ text, lang, className }: { text: string; lang?: string; className?: string }) {
  const lines = useHighlight(text, lang);
  return (
    <pre className={className}>
      <code>{lines ? <Pieces lines={lines} /> : text}</code>
    </pre>
  );
});
