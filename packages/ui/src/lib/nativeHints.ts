// Native views sit above the renderer. Passive hints yield to them, while
// interactive overlays still take precedence over a native view.
type ViewRect = Pick<DOMRectReadOnly, 'x' | 'y' | 'width' | 'height'>;

type Listener = (views: readonly ViewRect[]) => void;
const listeners = new WeakMap<Document, Set<Listener>>();
const placements = new WeakMap<Document, readonly ViewRect[]>();

export function publishNativeRects(doc: Document, views: readonly ViewRect[]): void {
  placements.set(doc, views);
  listeners.get(doc)?.forEach((update) => update(views));
}

/** Keep a mounted hint clear of the native views in its own window. */
export function positionNativeHint(el: HTMLElement, trigger: HTMLElement): () => void {
  const doc = el.ownerDocument;
  const update: Listener = (views) => fitHint(el, trigger, views);
  let set = listeners.get(doc);
  if (!set) listeners.set(doc, (set = new Set()));
  set.add(update);
  update(placements.get(doc) ?? []);
  return () => {
    set.delete(update);
  };
}

/** Keep the preferred position when possible. For a sidebar beside a
 * native view, wrap within the sidebar and show above or below the row.
 * Translate independently of React Aria's top/bottom/left coordinates. */
function fitHint(el: HTMLElement, trigger: HTMLElement, views: readonly ViewRect[]) {
  const { style } = el;
  // Short-circuit when no native views are mounted so tooltips never mutate
  // inline styles or force synchronous clientHeight/scrollHeight reads.
  if (!views.length) {
    if (style.translate) style.translate = '';
    if (style.maxWidth) style.maxWidth = '';
    if (style.visibility) style.visibility = '';
    return;
  }
  if (style.translate) style.translate = '';
  if (style.maxWidth) style.maxWidth = '';
  if (style.visibility) style.visibility = '';
  // React Aria constrains the overlay box. Its text can still be taller
  // than the box when a trigger sits in the middle of a narrow viewport.
  if (el.clientHeight > 0 && (el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1)) {
    style.visibility = 'hidden';
    return;
  }
  const overlaps = (x: number, y: number, w: number, h: number) =>
    views.some((r) => x < r.x + r.width && x + w > r.x && y < r.y + r.height && y + h > r.y);
  let box = el.getBoundingClientRect();
  if (!overlaps(box.left, box.top, box.width, box.height)) return;

  const anchor = trigger.getBoundingClientRect();
  const win = el.ownerDocument.defaultView;
  if (!win) return;
  const gap = 6;
  let left = 8;
  let right = win.innerWidth - 8;
  for (const r of views) {
    if (r.x >= anchor.right) right = Math.min(right, r.x - gap);
    if (r.x + r.width <= anchor.left) left = Math.max(left, r.x + r.width + gap);
  }
  if (box.width > right - left && right > left) {
    style.maxWidth = `${right - left}px`;
    box = el.getBoundingClientRect();
  }
  const { width, height } = box;
  // An unbreakable shortcut or a tall, wrapped label can overflow its box.
  if (el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight) {
    style.visibility = 'hidden';
    return;
  }
  const x = Math.max(left, Math.min(right - width, (anchor.left + anchor.right - width) / 2));
  for (const y of [anchor.top - gap - height, anchor.bottom + gap]) {
    if (x + width > right || y < 8 || y + height > win.innerHeight - 8 || overlaps(x, y, width, height)) continue;
    style.translate = `${x - box.left}px ${y - box.top}px`;
    return;
  }
  style.visibility = 'hidden';
}
