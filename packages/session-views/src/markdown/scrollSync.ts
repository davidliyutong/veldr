import type { SyncAnchor } from '../editor/scrollSync';

/** Measures `[data-src-line]` DOM block anchors inside `container`, deduplicated
 * by starting line (preferring tighter inner blocks like `<li>`/`<tr>` over outer
 * wrappers) and normalized to monotonically non-decreasing vertical offsets. */
export function collectSyncAnchors(container: HTMLElement): SyncAnchor[] {
  const containerRect = container.getBoundingClientRect();
  const baseTop = containerRect.top - container.scrollTop;
  const byLine = new Map<number, SyncAnchor>();

  const nodes = container.querySelectorAll<HTMLElement>('[data-src-line]');
  for (let i = 0; i < nodes.length; i++) {
    const el = nodes[i];
    const line = Number.parseInt(el.getAttribute('data-src-line') ?? '', 10);
    if (!Number.isInteger(line) || line < 1) continue;
    const rawEnd = Number.parseInt(el.getAttribute('data-src-line-end') ?? '', 10);
    const endLine = Number.isInteger(rawEnd) && rawEnd >= line ? rawEnd : line;
    const rect = el.getBoundingClientRect();
    if (!Number.isFinite(rect.top) || !Number.isFinite(rect.height)) continue;
    const top = Math.max(0, rect.top - baseTop);
    const bottom = Math.max(top, top + Math.max(0, rect.height));
    const existing = byLine.get(line);
    if (!existing) {
      byLine.set(line, { line, endLine, top, bottom });
    } else {
      const existingSpan = existing.endLine - existing.line;
      const nextSpan = endLine - line;
      if (nextSpan < existingSpan || (nextSpan === existingSpan && top < existing.top)) {
        byLine.set(line, { line, endLine, top, bottom });
      }
    }
  }

  const sorted = [...byLine.values()].sort((a, b) => a.line - b.line);
  let lastTop = 0;
  for (const anchor of sorted) {
    if (anchor.top < lastTop) {
      const height = Math.max(0, anchor.bottom - anchor.top);
      anchor.top = lastTop;
      anchor.bottom = lastTop + height;
    }
    lastTop = anchor.top;
  }
  return sorted;
}
