// The frame of every screen: a page (the home list, a chat, a terminal) or a
// layer over one (the menu and its pages, the Hub switcher), each a bar and
// what scrolls under it, filling the shell to the screen's safe areas. A
// layer lies over its page, which stays as it was (a chat keeps its
// subscription while its menu is open).
import type { ReactNode } from 'react';
import { List } from '../../../web/src/ui/ListRow.tsx';
import { Section } from '../../../web/src/ui/Section.tsx';
import './page.css';

export function Page({
  bar,
  children,
  layer,
  scroll = true,
  className,
  label,
}: {
  readonly bar: ReactNode;
  readonly children: ReactNode;
  /** Over the page under it. */
  readonly layer?: boolean;
  /** The body scrolls (a list); else it lays its own parts out (a chat). */
  readonly scroll?: boolean;
  readonly className?: string;
  readonly label?: string;
}) {
  return (
    <div className={['m-page', layer && 'm-layer', className].filter(Boolean).join(' ')} aria-label={label}>
      {bar}
      {scroll ? (
        <main className="m-scroll">
          <div className="m-content">{children}</div>
        </main>
      ) : (
        <main className="m-body">{children}</main>
      )}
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

/** A group's rows: the kit's list without frames, a finger's height each. */
export function Rows({ label, children }: { readonly label?: string; readonly children: ReactNode }) {
  return (
    <List flush label={label} className="m-rows">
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
