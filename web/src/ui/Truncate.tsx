// A text kept to one line: cut with an ellipsis where its place ends, and
// then shown whole in a Tooltip (and only then: a text that fits needs no
// hint). It is measured when it is drawn and whenever its box changes.
import { useLayoutEffect, useRef, useState } from 'react';
import { Tooltip } from './Tooltip';

/** Whether an element's text is cut by its box. */
export function isTruncated(el: HTMLElement): boolean {
  return el.scrollWidth > el.clientWidth + 1;
}

export function Truncate({ text, className }: { text: string; className?: string }) {
  const ref = useRef<HTMLSpanElement | null>(null);
  const [cut, setCut] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setCut(isTruncated(el));
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    return () => watch.disconnect();
  }, [text]);
  return (
    <Tooltip content={cut ? text : undefined}>
      <span ref={ref} className={className ? `ui-truncate ${className}` : 'ui-truncate'} data-truncated={cut || undefined}>
        {text}
      </span>
    </Tooltip>
  );
}
