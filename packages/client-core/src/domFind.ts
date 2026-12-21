// React-safe DOM text-node match highlighter shared by PreviewPane,
// EditorPane's Markdown preview, and Conversation find bars.

import { matchRanges } from './textFind';

interface DomHighlightRecord {
  anchor: Text;
  original: string;
  prefix: string;
  added: Node[];
}

/** Highlights regex matches inside `root` while keeping each original React
 * `Text` node attached in place so concurrent React updates never throw on
 * `removeChild`. Returns all inserted `<mark>` nodes and a cleanup function. */
export function highlightDomMatches(
  root: HTMLElement,
  re: RegExp,
  maxMatches = 2000,
): { marks: HTMLElement[]; clear(changes?: readonly MutationRecord[]): void } {
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const records: DomHighlightRecord[] = [];
  const marks: HTMLElement[] = [];
  let next = walker.nextNode();
  while (next && marks.length < maxMatches) {
    const node = next as Text;
    // Advance before inserting marks so the walker never enters its own
    // output. A large document can stop at the match limit.
    next = walker.nextNode();
    const parent = node.parentElement;
    if (!parent || parent.closest('script, style, .katex-mathml, .find-bar, mark.preview-find-mark')) continue;
    const original = node.nodeValue;
    if (!original) continue;
    const ranges = matchRanges(original, re, maxMatches - marks.length);
    if (!ranges.length) continue;
    const added: Node[] = [];
    const prefix = original.slice(0, ranges[0].start);
    node.nodeValue = prefix;
    let cursor = ranges[0].start;
    for (const { start, end } of ranges) {
      if (start > cursor) added.push(root.ownerDocument.createTextNode(original.slice(cursor, start)));
      const mark = root.ownerDocument.createElement('mark');
      mark.className = 'preview-find-mark';
      mark.textContent = original.slice(start, end);
      added.push(mark);
      marks.push(mark);
      cursor = end;
    }
    if (cursor < original.length) added.push(root.ownerDocument.createTextNode(original.slice(cursor)));
    node.after(...added);
    records.push({ anchor: node, original, prefix, added });
  }
  return {
    marks,
    clear(changes) {
      const edited = new Set(changes?.filter((change) => change.type === 'characterData').map((change) => change.target));
      for (const rec of records) {
        for (const n of rec.added) n.parentNode?.removeChild(n);
        // React may already have reused the anchor for updated content.
        if (rec.anchor.parentNode && !edited.has(rec.anchor) && rec.anchor.nodeValue === rec.prefix) rec.anchor.nodeValue = rec.original;
      }
    },
  };
}
