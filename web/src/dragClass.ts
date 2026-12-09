// The body's classes while a drag lasts (styles/base.css): a resize of
// columns (col-resize cursor) or of rows (row-resize), or a drag of an item;
// no text is selected and no iframe takes the pointer meanwhile. Apart from
// drag.ts, whose drags need the app's store, for what drags without it (the
// terminal preview's curtain).
export const DragClass = {
  Resizing: 'resizing',
  ResizingRow: 'resizing-row',
  Dragging: 'dragging',
} as const;
