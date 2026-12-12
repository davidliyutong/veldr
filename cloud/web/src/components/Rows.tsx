// A list of things of the account (sessions, devices, Hubs, users) in the
// layout of the window:
//
// - wide: the kit's Table, as the desktop app's settings draw theirs:
//   columns that sort by their header, the row's main command shown under
//   the pointer (and on keyboard focus, and always on a touch screen), the
//   row's menu on a right click, Shift+F10, the menu key or its "⋯";
// - narrow: the kit's rows, as the phone's: the name with a second line of
//   what it is, its state's dot at its start; a tap, a long press or its
//   "⋯" opens the sheet of its commands.
//
// Both offer the same commands (lib/commands.tsx).
import type { ReactNode } from 'react';
import { Ellipsis } from 'lucide-react';
import { Table, type TableColumn } from '../../../../web/src/ui/Collection.tsx';
import type { SortDescriptor } from '../../../../web/src/ui/collectionRows.ts';
import { IconButton } from '../../../../web/src/ui/IconButton.tsx';
import { List, ListRow } from '../../../../web/src/ui/ListRow.tsx';
import { EmptyState, ErrorState, LoadingState } from '../../../../web/src/ui/States.tsx';
import { StatusDot } from '../../../../web/src/ui/Badge.tsx';
import type { Status } from '../../../../web/src/ui/status.ts';
import { Tooltip } from '../../../../web/src/ui/Tooltip.tsx';
import { disabledTriggerProps } from '../../../../web/src/ui/disabled.ts';
import { useContextMenuTrigger } from '../../../../web/src/ui/useContextMenuTrigger.ts';
import { useI18n } from '../i18n/index.tsx';
import { menuEntries, useActions, type Command, type CommandEntry } from '../lib/commands.tsx';
import { useLayout } from '../lib/layout.tsx';

/** A state as a dot and its name, never a color alone. */
export function StatusText({ status, children }: { status: Status; children: ReactNode }) {
  return (
    <span className="portal-status" data-status={status}>
      <StatusDot status={status} />
      <span>{children}</span>
    </span>
  );
}

export interface RowsColumn<T> {
  key: string;
  header: string;
  cell(item: T): ReactNode;
  /** Its track ('8rem', 'minmax(0, 2fr)'); an equal share by default. */
  width?: string;
  align?: 'start' | 'end';
  /** Sorts by it (its header). */
  compare?(a: T, b: T): number;
}

export interface RowsProps<T> {
  /** The list's accessible name. */
  label: string;
  items: readonly T[] | null;
  loading: boolean;
  /** Why the list could not be read (said with Retry). */
  error?: string | null;
  onRetry(): void;
  /** What an empty list says. */
  empty: string;
  getKey(item: T): string;
  /** Its name as shown: a row's title, its sheet's title, what letters
   * typed on the table jump to. */
  title(item: T): string;
  /** The narrow row's second line. */
  meta(item: T): string;
  /** The state at the narrow row's start. */
  status?(item: T): { status: Status; label: string };
  /** More after the narrow row's title (a "Current" badge). */
  badge?(item: T): ReactNode;
  columns: readonly RowsColumn<T>[];
  defaultSort?: SortDescriptor;
  commands(item: T): readonly CommandEntry[];
  /** The command the wide row shows under the pointer, if any now. */
  primary?(item: T): Command | undefined;
}

export function Rows<T>(props: RowsProps<T>) {
  return useLayout() === 'wide' ? <WideRows {...props} /> : <NarrowRows {...props} />;
}

function PrimaryAction({ command }: { command: Command }) {
  return (
    <span className="portal-row-primary">
      <Tooltip disabledReason={command.disabledReason}>
        <button
          type="button"
          className={command.danger ? 'sm ghost danger' : 'sm ghost'}
          data-primary={command.id}
          onClick={() => void command.run()}
          {...disabledTriggerProps(command.disabledReason)}
        >
          {command.label}
        </button>
      </Tooltip>
    </span>
  );
}

function WideRows<T>(p: RowsProps<T>) {
  const columns: TableColumn<T>[] = p.columns.map((c) => ({
    key: c.key,
    header: c.header,
    width: c.width,
    align: c.align,
    compare: c.compare,
    cell: (item) => c.cell(item),
  }));
  if (p.primary)
    columns.push({
      key: 'primary',
      header: '',
      width: '8rem',
      align: 'end',
      cell: (item) => {
        const command = p.primary!(item);
        return command ? <PrimaryAction command={command} /> : null;
      },
    });
  return (
    <div className="portal-rows" data-rows="wide">
      <Table<T>
        label={p.label}
        items={p.items ?? []}
        getKey={p.getKey}
        textValue={p.title}
        columns={columns}
        defaultSort={p.defaultSort}
        loading={p.loading && !p.items}
        error={p.error ?? undefined}
        onRetry={p.onRetry}
        empty={p.empty}
        rowMenu={(targets) => menuEntries(p.commands(targets.items[0]!))}
      />
    </div>
  );
}

function NarrowRows<T>(p: RowsProps<T>) {
  if (p.error) return <ErrorState onRetry={p.onRetry}>{p.error}</ErrorState>;
  if (!p.items) return p.loading ? <LoadingState /> : null;
  if (!p.items.length) return <EmptyState>{p.empty}</EmptyState>;
  return (
    <List flush label={p.label} className="portal-list" data-rows="narrow">
      {p.items.map((item) => (
        <NarrowRow key={p.getKey(item)} item={item} {...p} />
      ))}
    </List>
  );
}

function NarrowRow<T>({ item, ...p }: RowsProps<T> & { item: T }) {
  const { t } = useI18n();
  const open = useActions();
  const title = p.title(item);
  const commands = () => p.commands(item);
  const trigger = useContextMenuTrigger<HTMLDivElement>((at) => open(title, commands(), at));
  const state = p.status?.(item);
  return (
    <ListRow
      {...trigger}
      icon={state && <StatusDot status={state.status} title={state.label} />}
      title={title}
      badge={p.badge?.(item)}
      meta={p.meta(item)}
      onOpen={(e) => open(title, commands(), e.currentTarget)}
      openProps={{ 'aria-haspopup': 'menu' }}
      actions={
        // A press on the "⋯" is its own, never also the row's long press.
        <span className="portal-row-more" onPointerDown={(e) => e.stopPropagation()}>
          <IconButton
            icon={<Ellipsis aria-hidden />}
            label={t('row.actions', { name: title })}
            hasPopup="menu"
            onPress={(e) => open(title, commands(), e.currentTarget)}
            data-row-menu=""
          />
        </span>
      }
      data-row={p.getKey(item)}
    />
  );
}
