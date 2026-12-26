// Code colored by its language (highlighter.ts): the text shows at once,
// its colors when the grammar has loaded (or after 4ms async slices for cold
// large blocks, keeping identical `<pre><code>` geometry with 0 px CLS).

import { memo, startTransition, useEffect, useRef, useState } from 'react';
import {
  COLD_SYNC_MAX_CHARS,
  countIncrementalNewLines,
  highlightCached,
  highlightIncremental,
  highlightIncrementalSync,
  INCREMENTAL_SYNC_MAX_NEW_LINES,
  lookupStreamingHandoff,
  MAX_HIGHLIGHT,
  scheduleHighlightSliced,
  stashStreamingHandoff,
  type IncrementalHighlightState,
  type Piece,
} from './highlighter';
import { langOf } from './languages';
import './highlight.css';

/** The colored lines of text in language lang, or undefined until they are
 * known (and for good when the language is none of ours). Uses a byte-capped
 * content-keyed cache for instant remount hits, a separate streaming handoff
 * cache for fence-close / cross-block transitions, synchronous incremental
 * highlighting for small blocks or <= 40 new lines, and an abortable 4ms slice
 * queue for cold large blocks (> 4,000 chars). When `live` is true, transient
 * prefixes skip writing to the shared LRU cache so streaming does not evict
 * settled blocks. */
export function useHighlight(text: string, lang: string | undefined, live = false): Piece[][] | undefined {
  'use no memo';
  const incRef = useRef<IncrementalHighlightState | undefined>(undefined);
  const stashedKeyRef = useRef<{ lang: string; text: string } | undefined>(undefined);
  const latestRef = useRef({ text, lang, live });
  latestRef.current = { text, lang, live };

  const cache = !live;
  const cached = highlightCached(text, lang);
  const resolvedLang = lang ? langOf(lang)?.id : undefined;

  if (!cached && resolvedLang && incRef.current?.lang !== resolvedLang) {
    const handoff = lookupStreamingHandoff(text, lang);
    if (handoff) incRef.current = handoff;
  }

  const canSync =
    Boolean(lang) &&
    text.length <= MAX_HIGHLIGHT &&
    (text.length <= COLD_SYNC_MAX_CHARS || countIncrementalNewLines(text, lang, incRef.current) <= INCREMENTAL_SYNC_MAX_NEW_LINES);

  const syncInc = !cached && canSync && lang ? highlightIncrementalSync(text, lang, incRef.current, { cache }) : undefined;
  if (syncInc) {
    incRef.current = syncInc;
    if (live) {
      stashStreamingHandoff(text, syncInc.lang, syncInc, stashedKeyRef.current?.text, stashedKeyRef.current?.lang);
      stashedKeyRef.current = { lang: syncInc.lang, text };
    }
  }
  const syncLines = cached ?? syncInc?.lines;
  const [done, setDone] = useState<{
    text: string;
    lang: string | undefined;
    lines?: Piece[][];
  }>();

  // Stash live incremental state on unmount so a remounted settled block
  // (e.g. open fence closing or cross-block fallback) adopts prior rule stacks,
  // keying strictly under the state's own language and tokenized text.
  useEffect(() => {
    return () => {
      const cur = latestRef.current;
      const inc = incRef.current;
      if (!cur.live || !inc || !cur.lang) return;
      const curLang = langOf(cur.lang)?.id;
      if (!curLang || inc.lang !== curLang) return;
      const incText = inc.rawLines.join('\n');
      stashStreamingHandoff(incText, inc.lang, inc, stashedKeyRef.current?.text, stashedKeyRef.current?.lang);
      stashedKeyRef.current = { lang: inc.lang, text: incText };
    };
  }, []);

  useEffect(() => {
    if (!lang || syncLines || text.length > MAX_HIGHLIGHT) return;
    if (!canSync) {
      return scheduleHighlightSliced(text, lang, incRef.current, { cache }, (res) => {
        if (res) {
          incRef.current = res;
          if (live) {
            stashStreamingHandoff(text, res.lang, res, stashedKeyRef.current?.text, stashedKeyRef.current?.lang);
            stashedKeyRef.current = { lang: res.lang, text };
          }
          startTransition(() => setDone({ text, lang, lines: res.lines }));
        } else {
          startTransition(() => setDone({ text, lang, lines: undefined }));
        }
      });
    }
    let active = true;
    highlightIncremental(text, lang, incRef.current, { cache }).then(
      (res) => {
        if (!active) return;
        if (res) {
          incRef.current = res;
          if (live) {
            stashStreamingHandoff(text, res.lang, res, stashedKeyRef.current?.text, stashedKeyRef.current?.lang);
            stashedKeyRef.current = { lang: res.lang, text };
          }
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
  }, [text, lang, syncLines, cache, canSync, live]);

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
  const plainLarge = !lines && Boolean(lang) && text.length > COLD_SYNC_MAX_CHARS && text.length <= MAX_HIGHLIGHT;
  return (
    <pre className={className}>
      {lines ? (
        <code>
          <Pieces lines={lines} />
        </code>
      ) : (
        <code data-plain={plainLarge ? '' : undefined}>{text}</code>
      )}
    </pre>
  );
});
