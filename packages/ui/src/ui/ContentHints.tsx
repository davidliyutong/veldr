// The hints of rendered content: a transcript, a Markdown document
// (docs/features/52-ui-components.md). Where a link goes, a path whole,
// when a message was sent, what a count means: each element of the content
// says its hint in `data-tip`, and one TooltipTargets for the record shows
// it with a Tooltip's timing, when the pointer rests on the element or the
// keyboard comes to it. With `data-tip-cut` as well, the hint shows only
// while the element's text is cut (an ellipsis, a clamp of lines), its
// whole text being the hint.
//
// Not a Tooltip each: a record has thousands of such elements (a document's
// links, the paths of a tool's output), and a windowed transcript mounts
// them again as it scrolls. Not on a long press: in content a long press
// selects text, or opens the element's own menu (a path's, an image's).
// A record drawn inside another (a message's Markdown in a transcript)
// leaves its hints to the outer one, so one listener serves them all.
import { createContext, useContext, type ReactNode, type RefObject } from 'react';
import { TooltipTargets } from './Tooltip';
import { isTruncated } from './Truncate';

const Inside = createContext(false);

const SELECTOR = '[data-tip]';

/** Whether an element's text is cut: an ellipsis, or a clamp of lines. */
function cut(el: HTMLElement): boolean {
  return isTruncated(el) || el.scrollHeight > el.clientHeight + 1;
}

/** An element's hint as content gives it. */
function hintOf(el: HTMLElement): string | undefined {
  const tip = el.getAttribute('data-tip');
  if (!tip) return undefined;
  if (el.hasAttribute('data-tip-cut') && !cut(el)) return undefined;
  return tip;
}

export interface ContentHintsProps {
  /** The record's element, which children draw. */
  container: RefObject<HTMLElement | null>;
  children: ReactNode;
}

/** Shows the `data-tip` hints of the content container holds (see the
 * header). */
export function ContentHints({ container, children }: ContentHintsProps) {
  const outer = useContext(Inside);
  return (
    <Inside.Provider value={true}>
      {children}
      {!outer && <TooltipTargets container={container} selector={SELECTOR} content={hintOf} longPress={false} />}
    </Inside.Provider>
  );
}
