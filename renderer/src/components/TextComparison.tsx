import type { ReactNode } from 'react';
import type { TextChange } from '@workspace/ui/dialogState';
import { diffSequences } from '../core/sequenceDiff';
import { t } from '../i18n';

// Preserve the actual text for copying. Whitespace markers are visual only.
const whitespace = new Map([
  [' ', '·'],
  ['\t', '→'],
  ['\u00a0', '⍽'],
  ['\r\n', '↵'],
  ['\n', '↲'],
  ['\r', '␍'],
]);
function visibleText(value: string) {
  return value.split(/(\r\n|\r|\n|\t| |\u00a0)/).map((part, i) => {
    const glyph = whitespace.get(part);
    return glyph ? (
      <span key={i} data-space={glyph} data-break={/[\r\n]/.test(part) || undefined}>
        {part}
      </span>
    ) : (
      part
    );
  });
}

export function TextComparison({ change }: { change: TextChange }) {
  if (change.kind === 'unchanged')
    return (
      <figure className="dialog-comparison">
        <figcaption>{t('dialog.diff.unchanged')}</figcaption>
        <pre>{visibleText(change.text)}</pre>
      </figure>
    );
  const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  const split = (text: string) => Array.from(segmenter.segment(text), (x) => x.segment);
  const before = split(change.before),
    after = split(change.after);
  // Reuse the editor's bounded diff. Large rewrites fall back to one range.
  const hunks = diffSequences(before, after, 128);
  const side = (text: string[], offset: 0 | 2) => {
    const Mark = offset === 0 ? 'del' : 'ins';
    const pieces: ReactNode[] = [];
    let start = 0;
    for (const h of hunks) {
      const left = h[offset],
        right = h[offset + 1];
      if (start < left) pieces.push(visibleText(text.slice(start, left).join('')));
      if (left < right) pieces.push(<Mark key={left}>{visibleText(text.slice(left, right).join(''))}</Mark>);
      start = right;
    }
    pieces.push(visibleText(text.slice(start).join('')));
    return pieces;
  };
  return (
    <div className="dialog-comparison">
      <figure>
        <figcaption>{t('dialog.diff.before')}</figcaption>
        <pre>{side(before, 0)}</pre>
      </figure>
      <figure>
        <figcaption>{t('dialog.diff.after')}</figcaption>
        {after.length ? <pre>{side(after, 2)}</pre> : <em>{t('dialog.diff.removed')}</em>}
      </figure>
    </div>
  );
}
