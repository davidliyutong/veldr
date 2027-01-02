// The formula under the pointer, rendered by KaTeX, in the kit's hover card
// below its rows (above when there is no room below), with a button that
// copies its LaTeX source. The terminal says which formula the pointer
// rests on and when it moved on (vt/pane/hoverMath.ts: its rest, and its way
// to the card over the rows of other formulas); the card does the rest: it
// is anchored to the formula's box, the pointer may move onto it, and it
// closes when the pointer leaves it (the terminal then forgets the
// formula). Its Escape is its own only while the keyboard is in it, so the
// terminal keeps its Escape.
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { t } from '@host/i18n';
import { CopyButton } from '@workspace/ui/CopyButton';
import { HoverCard, type HoverCardHandle } from '@workspace/ui/HoverCard';
import type { ShownMath } from '@workspace/terminal/vt/pane';

interface Props {
  /** The formula shown; undefined once the pointer moved on. */
  math: ShownMath | undefined;
  /** CSS pixels per cell. */
  cw: number;
  ch: number;
  /** The terminal's host, whose top left the cells count from. */
  host: RefObject<HTMLElement | null>;
  /** The card closed by itself (the pointer left it, a press elsewhere). */
  onClosed(): void;
}

/** The formula's rows and columns in the window. */
function boxOf(math: ShownMath, cw: number, ch: number, host: HTMLElement) {
  const r = host.getBoundingClientRect();
  const offset = math.scrollOffset ?? 0;
  const top = Math.min(...math.cells.map((c) => c.y)) * ch - offset;
  const bottom = (Math.max(...math.cells.map((c) => c.y)) + 1) * ch - offset;
  const left = Math.min(...math.cells.map((c) => c.from)) * cw;
  const right = Math.max(...math.cells.map((c) => c.to)) * cw;
  const x = r.left + host.clientLeft + left;
  const y = r.top + host.clientTop + top;
  return { x, y, width: Math.max(0, right - left), height: bottom - top };
}

export function MathPopover({ math, cw, ch, host, onClosed }: Props) {
  const card = useRef<HoverCardHandle>(null);
  // What the card shows and where: the formula and its box, kept while the
  // card plays its exit; measured once the terminal is laid out (its
  // element is the parent's, set after this one's layout effects).
  const [shown, setShown] = useState<{ math: ShownMath; box: ReturnType<typeof boxOf> }>();
  useEffect(() => {
    const el = host.current;
    if (math && el) setShown({ math, box: boxOf(math, cw, ch, el) });
  }, [math, cw, ch, host]);
  const box = shown?.box;
  const boxRef = useRef(box);
  useLayoutEffect(() => {
    boxRef.current = box;
  }, [box]);
  const ready = !!shown;

  useEffect(() => {
    if (math && ready) card.current?.enter();
    else if (!math) card.current?.close();
  }, [math, ready]);

  // Back on the formula from the card, the card stays (the terminal still
  // has the formula and says nothing new).
  useEffect(() => {
    const el = host.current;
    if (!math || !el) return;
    const onMove = (e: PointerEvent) => {
      const b = boxRef.current;
      if (b && e.clientX >= b.x && e.clientX < b.x + b.width && e.clientY >= b.y && e.clientY < b.y + b.height) card.current?.enter();
    };
    el.addEventListener('pointermove', onMove, { passive: true });
    return () => el.removeEventListener('pointermove', onMove);
  }, [math, host]);

  if (!shown || !box) return null;
  return (
    <HoverCard
      anchor={box}
      handle={card}
      label={t('terminals.math.title')}
      className={`math-popover${shown.math.display ? ' display' : ''}`}
      onOpenChange={(open) => {
        if (!open) onClosed();
      }}
      content={
        <div className="math-card">
          {/* KaTeX's own markup; the formula is read with trust off (terminal/mathRender.ts). */}
          <div className="math-render" dangerouslySetInnerHTML={{ __html: shown.math.html }} />
          <CopyButton text={shown.math.tex} label={t('terminals.math.copy')} data-math-copy="" />
        </div>
      }
    />
  );
}
