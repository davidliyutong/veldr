// The body's classes while a drag lasts (styles/base.css, styles/drag.css): a
// resize of columns (col-resize cursor) or of rows (row-resize), or a drag of
// an item (grabbing). Each activates a fixed full-viewport body::after cursor
// shield so cursor override and pointer capture stay O(1) without universal *
// selectors, while user-select: none inherits across the document. Apart from
// drag.ts, whose drags need the app's store, for what drags without it (the
// terminal preview's curtain).
export const DragClass = {
  Resizing: 'resizing',
  ResizingRow: 'resizing-row',
  Dragging: 'dragging',
} as const;
