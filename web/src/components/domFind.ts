// React-safe DOM text-node match highlighter shared by PreviewPane,
// EditorPane's Markdown preview, and Conversation find bars.

interface DomHighlightRecord {
  anchor: Text;
  original: string;
  added: Node[];
}

/** Highlights regex matches inside `root` while keeping each original React
 * `Text` node attached in place so concurrent React updates never throw on
 * `removeChild`. Returns all inserted `<mark>` nodes and a cleanup function. */
export function highlightDomMatches(root: HTMLElement, re: RegExp, maxMatches = 2000): { marks: HTMLElement[]; clear(): void } {
  const nodes: Text[] = [];
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let cur: Node | null;
  while ((cur = walker.nextNode())) {
    const parent = cur.parentElement;
    if (!parent || parent.closest('script, style, .katex-mathml, .find-bar, mark.preview-find-mark')) continue;
    if (cur.nodeValue) nodes.push(cur as Text);
  }
  const records: DomHighlightRecord[] = [];
  const marks: HTMLElement[] = [];
  for (const node of nodes) {
    if (marks.length >= maxMatches) break;
    const original = node.nodeValue ?? '';
    re.lastIndex = 0;
    const ranges: Array<[number, number]> = [];
    let m: RegExpExecArray | null;
    while ((m = re.exec(original)) !== null) {
      if (m[0].length === 0) {
        re.lastIndex += 1;
        if (re.lastIndex > original.length) break;
        continue;
      }
      ranges.push([m.index, m.index + m[0].length]);
      if (marks.length + ranges.length >= maxMatches) break;
    }
    if (!ranges.length) continue;
    const added: Node[] = [];
    node.nodeValue = original.slice(0, ranges[0][0]);
    let cursor = ranges[0][0];
    for (const [start, end] of ranges) {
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
    records.push({ anchor: node, original, added });
  }
  return {
    marks,
    clear() {
      for (const rec of records) {
        for (const n of rec.added) n.parentNode?.removeChild(n);
        if (rec.anchor.parentNode) rec.anchor.nodeValue = rec.original;
      }
    },
  };
}
