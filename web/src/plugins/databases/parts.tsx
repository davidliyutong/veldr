// What the database viewer's parts draw alike: the icons of an engine, a
// kind of table and a key, a toolbar's labels and a failure's note (what an
// empty place says is the kit's: EmptyState, LoadingState, ErrorState).
import type { ReactNode } from 'react';
import { Braces, Database, Eye, KeyRound, Table2, TriangleAlert, type LucideIcon } from 'lucide-react';
import { t } from '../../i18n';
import { ObjectKind, type DbEngine } from './api';

/** A database's icon, in its engine's color. */
export const EngineIcon = ({ engine }: { engine: DbEngine }) => <Database className={`db-engine ${engine}`} />;

const KIND_ICONS: Readonly<Record<ObjectKind, LucideIcon>> = {
  [ObjectKind.Table]: Table2,
  [ObjectKind.View]: Eye,
  [ObjectKind.Collection]: Braces,
};

/** A table's, a view's or a collection's icon. */
export function KindIcon({ kind }: { kind: ObjectKind }) {
  const Icon = KIND_ICONS[kind] ?? Table2;
  return <Icon className="db-kind" />;
}

/** A primary key column's mark; named for a screen reader where nothing
 * else says it (labelled). */
export const KeyIcon = ({ labelled }: { labelled?: boolean }) => (
  <KeyRound className="db-pk" aria-label={labelled ? t('databases.primaryKey') : undefined} />
);

/** A toolbar button's label, hidden where the pane is narrow. */
export const ToolLabel = ({ children }: { children: ReactNode }) => <span className="db-label">{children}</span>;

/** A failure above what it concerns, which it does not replace (the
 * kit's ErrorState replaces what failed); className: where it is. */
export function ErrorNote({ text, className }: { text: string; className: string }) {
  return (
    <div className={`callout error ${className}`} role="alert">
      <TriangleAlert />
      <span>{text}</span>
    </div>
  );
}
