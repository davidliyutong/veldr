import { expect, it } from 'vitest';
import { outline, citationText, citationIndex, hasKey } from '../model';

it('reads unsaved sections and reports matching line numbers for duplicate labels and unmatched environments', () => {
  const preview = outline(String.raw`% \begin{ignored}
\section{结果}
\begin{figure}
\label{p}
\label{p}
\end{itemize}
\bibliography{文献}`);
  expect(preview.bibliographies).toEqual(['文献.bib']);
  expect(preview.notes).toEqual([
    { line: 2, kind: 'section', name: '结果' },
    { line: 3, kind: 'missingEnd', name: 'figure' },
    { line: 5, kind: 'duplicate', name: 'p' },
    { line: 6, kind: 'unexpectedEnd', name: 'itemize' },
  ]);
  expect(outline(String.raw`\begin{x} \end{x} \bibliography{../outer}`).notes).toEqual([]);
  expect(outline(String.raw`\bibliography{../outer}`).bibliographies).toEqual([]);
});

it('accepts only plain citation keys and flags duplicates across entry kinds', () => {
  const bib = outline('@article{Ada:2024,\n@book(Ada:2024,\n@comment{ignored,\n@string{name,', true);
  expect([...bib.keys]).toEqual([['Ada:2024', 1]]);
  expect(bib.notes.at(-1)?.kind).toBe('duplicate');
  expect(citationText('Ada:2024')).toBe('\\cite{Ada:2024}');
  for (const k of ['', 'c,d', 'unsafe}\\input{file', 'a%b', '&', 'a\nb']) expect(citationText(k)).toBeUndefined();
});

it('indexes sibling lists, multiline keys and duplicates consistently with reference import', () => {
  const doc = outline('\\bibliography{one, 二.bib, one}\\addbibresource{three.bib}\\addbibresource{../outside.bib}');
  expect(doc.bibliographies).toEqual(['one.bib', '二.bib', 'three.bib']);
  const text = '% @article{ignored,}\n@book{\n A:1, title={Book}} @misc(Another, year=2004)\n@string{macro,}';
  const entries = citationIndex(
    new Map([
      ['one.bib', text],
      ['二.bib', '@misc{a:1, title={Second}}'],
    ]),
  );
  expect(entries).toEqual([
    { file: 'one.bib', line: 2, name: 'A:1', duplicate: { file: '二.bib', line: 1 } },
    { file: 'one.bib', line: 3, name: 'Another' },
  ]);
  expect(hasKey(text, 'a:1')).toBe(true);
  expect(hasKey(text, 'ignored')).toBe(false);
});
