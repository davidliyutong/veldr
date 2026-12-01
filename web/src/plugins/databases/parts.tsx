// What the database viewer's parts draw alike: the icons of an engine, a
// kind of table and a key, the spinner, and what an empty place says (a
// prompt, the page being read, why it could not be read).
import type { ReactNode } from 'react';
import { Braces, Database, Eye, KeyRound, LoaderCircle, Table2, TriangleAlert, type LucideIcon } from 'lucide-react';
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

/** What is being read; label: its name for a screen reader. */
export const Spinner = ({ label }: { label?: string }) => <LoaderCircle className="db-spin" aria-label={label} />;

/** A toolbar button's label, hidden where the pane is narrow. */
export const ToolLabel = ({ children }: { children: ReactNode }) => <span className="db-label">{children}</span>;

/** What an empty place of the pane says, under its icon, with its action. */
export function EmptyState({ icon, text, alert, children }: { icon: ReactNode; text: string; alert?: boolean; children?: ReactNode }) {
  return (
    <div className="empty-note db-empty" role={alert ? 'alert' : undefined}>
      {icon}
      <span>{text}</span>
      {children}
    </div>
  );
}

/** The place of what is being read. */
export const LoadingState = () => <EmptyState icon={<Spinner />} text={t('databases.rows.loading')} />;

/** Why it could not be read, and Refresh. */
export const FailedState = ({ text, onRetry }: { text: string; onRetry(): void }) => (
  <EmptyState alert icon={<TriangleAlert className="db-empty-error" />} text={text}>
    <button type="button" onClick={onRetry}>
      {t('databases.refresh')}
    </button>
  </EmptyState>
);

/** A failure above what it concerns; className: where it is. */
export function ErrorNote({ text, className }: { text: string; className: string }) {
  return (
    <div className={`callout error ${className}`} role="alert">
      <TriangleAlert />
      <span>{text}</span>
    </div>
  );
}
