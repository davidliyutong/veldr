// Where an element folded into a toolbar's "⋯" is on screen. ActionBar keeps
// a custom item mounted while it is folded (a plugin's buttons, a status
// item with its hover card), out of the flow and hidden at the bar's start
// edge, so its buttons stay the "⋯" menu's items; what such a button opens
// at itself (a popover, a hover card, a menu) opens at that "⋯", where the
// user just chose it, rather than at an invisible spot at the bar's edge.

/** The element el stands for on screen: the "⋯" of the toolbar el is folded
 * into, else el itself. */
export function shownAs<T extends Element>(el: T): T | HTMLElement;
export function shownAs<T extends Element>(el: T | null): T | HTMLElement | null;
export function shownAs<T extends Element>(el: T | null): T | HTMLElement | null {
  const folded = el?.closest('.ui-action-custom[data-folded]');
  const bar = folded?.parentElement?.closest('.ui-action-bar');
  if (!bar) return el;
  // The bar's own "⋯", not one of a toolbar inside an item of it; that
  // bar may be folded into another's in turn.
  const more = [...bar.querySelectorAll<HTMLElement>('[data-action-more]')].find((b) => b.closest('.ui-action-bar') === bar);
  return more ? shownAs(more) : el;
}
