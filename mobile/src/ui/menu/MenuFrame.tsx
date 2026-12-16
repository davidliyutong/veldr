import type { ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import { ListRow } from '@workspace/ui/ListRow';
import { navigateBack } from '../../app/navigation.ts';
import { AppBar, BackButton } from '../AppBar.tsx';
import { UndoNotice } from '../Notices.tsx';
import { Page } from '../Page.tsx';
import './menu.css';

/** A page of the menu: its bar, with the way back, over its body. */
export function MenuFrame({
  title,
  children,
  actions,
  keepScroll,
  bar,
  foot,
}: {
  readonly title: string;
  readonly children: ReactNode;
  readonly actions?: ReactNode;
  /** Where the page keeps the place it was scrolled to (Page). */
  readonly keepScroll?: string;
  /** In place of its bar (a list selecting its rows). */
  readonly bar?: ReactNode;
  /** At its foot (the actions on the rows selected). */
  readonly foot?: ReactNode;
}) {
  return (
    <Page
      layer
      label={title}
      {...(keepScroll ? { keepScroll } : {})}
      bar={bar ?? <AppBar leading={<BackButton onBack={navigateBack} />} title={title} actions={actions} below={<UndoNotice />} />}
      foot={foot}
    >
      {children}
    </Page>
  );
}

/** A row that opens a page of the menu. */
export function MenuRow({
  icon,
  title,
  meta,
  onOpen,
  row,
}: {
  readonly icon: ReactNode;
  readonly title: string;
  readonly meta?: string;
  readonly onOpen: () => void;
  readonly row: string;
}) {
  return (
    <ListRow
      icon={icon}
      title={title}
      meta={meta}
      badge={<ChevronRight className="m-chevron" aria-hidden />}
      onOpen={onOpen}
      data-row={row}
    />
  );
}
