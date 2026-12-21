// What a save or a delete found when the row had changed since it was
// read (409 conflict): the kit's one-line notice says what happened, with
// Reload Latest Row and dismiss; the row as it is now, if it still is, is
// a block under it, since a notice is one line and the values are many
// (what the user compares an edit with before reloading it away). Not the
// kit's ConflictNotice: Reload is the one way on (the edit is made again on
// the row read anew; there is no Use Mine), and its words are another
// client's edit of what is edited here, not another session's write to the
// database.
import { GitCompare } from 'lucide-react';
import { t } from '@host/i18n';
import { selectScope } from '@workspace/session-views/selectionScope';
import { NoticeBar } from '@workspace/ui';
import type { ConflictState } from './model';

export function ConflictNotice({ conflict, onReload, onDismiss }: { conflict: ConflictState; onReload(): void; onDismiss(): void }) {
  const what = conflict.current ? t('databases.conflict.modified') : t('databases.conflict.deleted');
  const text = conflict.rows !== undefined ? `${what} ${t('databases.conflict.noneDeleted', { n: conflict.rows })}` : what;
  return (
    <div className="db-conflict">
      <NoticeBar
        tone="danger"
        icon={GitCompare}
        text={text}
        actions={[{ label: t('databases.conflict.reload'), onPress: onReload, primary: true, 'data-action': 'reload' }]}
        onDismiss={onDismiss}
        dismissLabel={t('databases.conflict.dismiss')}
        data-notice="conflict"
      />
      {conflict.current && (
        <section className="db-conflict-current" aria-label={t('databases.conflict.currentValues')}>
          <span className="db-conflict-label">{t('databases.conflict.currentValues')}</span>
          <pre className="db-conflict-values" {...selectScope}>
            {JSON.stringify(conflict.current, null, 2)}
          </pre>
        </section>
      )}
    </div>
  );
}
