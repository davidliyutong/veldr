// What a save or a delete found when the row had changed since it was
// read (409 conflict): the row as it is now, if it still is, to reload.
import { TriangleAlert } from 'lucide-react';
import { t } from '../../i18n';
import { selectScope } from '../../selectionScope';
import type { ConflictState } from './model';

export function ConflictNotice({ conflict, onReload, onDismiss }: { conflict: ConflictState; onReload(): void; onDismiss(): void }) {
  return (
    <div className="callout error db-conflict" role="alert">
      <TriangleAlert />
      <div className="db-conflict-body">
        <strong>{t('databases.conflict.title')}</strong>
        <span>{conflict.current ? t('databases.conflict.modified') : t('databases.conflict.deleted')}</span>
        {conflict.rows !== undefined && <span>{t('databases.conflict.noneDeleted', { n: conflict.rows })}</span>}
        {conflict.current && (
          <>
            <span className="db-conflict-label">{t('databases.conflict.currentValues')}</span>
            <pre className="db-conflict-values" {...selectScope}>
              {JSON.stringify(conflict.current, null, 2)}
            </pre>
          </>
        )}
        <div className="db-conflict-actions">
          <button type="button" className="sm primary" onClick={onReload}>
            {t('databases.conflict.reload')}
          </button>
          <button type="button" className="sm" onClick={onDismiss}>
            {t('databases.conflict.dismiss')}
          </button>
        </div>
      </div>
    </div>
  );
}
