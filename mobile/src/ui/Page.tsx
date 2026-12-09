// The frame of every screen: a page (the home list, a chat, a terminal) or a
// layer over one (the menu and its pages, the Hub switcher), each a bar and
// what scrolls under it, filling the shell to the screen's safe areas. A
// layer lies over its page, which stays as it was (a chat keeps its
// subscription while its menu is open). A page that keeps its place
// (`keepScroll`) is shown again where it was left, while the app runs: the
// home list after a chat opened from it, Chats not open after one of its
// chats.
import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { List } from '../../../web/src/ui/ListRow.tsx';
import { Section } from '../../../web/src/ui/Section.tsx';
import './page.css';

/** Where each page that keeps its place was left (scrollTop), by its key
 * (which names the Hub: one entry per page and Hub). */
const scrolled = new Map<string, number>();

export function Page({
  bar,
  children,
  foot,
  layer,
  scroll = true,
  className,
  label,
  keepScroll,
}: {
  readonly bar: ReactNode;
  readonly children: ReactNode;
  /** Under the body, at the page's foot (the actions on the rows selected). */
  readonly foot?: ReactNode;
  /** Over the page under it. */
  readonly layer?: boolean;
  /** The body scrolls (a list); else it lays its own parts out (a chat). */
  readonly scroll?: boolean;
  readonly className?: string;
  readonly label?: string;
  /** The key under which the page keeps where it was scrolled. */
  readonly keepScroll?: string;
}) {
  const main = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const el = main.current;
    if (!el || !keepScroll) return;
    const top = scrolled.get(keepScroll);
    if (top) el.scrollTop = top;
    const save = () => scrolled.set(keepScroll, el.scrollTop);
    el.addEventListener('scroll', save, { passive: true });
    return () => el.removeEventListener('scroll', save);
  }, [keepScroll]);
  return (
    <div className={['m-page', layer && 'm-layer', className].filter(Boolean).join(' ')} aria-label={label}>
      {bar}
      {scroll ? (
        <main className="m-scroll" ref={main}>
          <div className="m-content">{children}</div>
        </main>
      ) : (
        <main className="m-body">{children}</main>
      )}
      {foot}
    </div>
  );
}

/** A group of a page: a small heading above its rows (the kit's Section). */
export function Group({
  title,
  actions,
  children,
  className,
}: {
  readonly title: ReactNode;
  readonly actions?: ReactNode;
  readonly children: ReactNode;
  readonly className?: string;
}) {
  return (
    <Section title={title} actions={actions} className={['m-group', className].filter(Boolean).join(' ')}>
      {children}
    </Section>
  );
}

/** A group's rows: the kit's list without frames, a finger's height each;
 * a listbox while its rows are selected together. */
export function Rows({
  label,
  children,
  multiselectable,
}: {
  readonly label?: string;
  readonly children: ReactNode;
  readonly multiselectable?: boolean;
}) {
  return (
    <List flush label={label} className="m-rows" multiselectable={multiselectable}>
      {children}
    </List>
  );
}

/** A note under a group's rows, in the muted text. */
export function Note({ children, tone }: { readonly children: ReactNode; readonly tone?: 'error' }) {
  return (
    <p className={`m-note ${tone === 'error' ? 'error' : ''}`.trim()} role={tone === 'error' ? 'alert' : undefined}>
      {children}
    </p>
  );
}
