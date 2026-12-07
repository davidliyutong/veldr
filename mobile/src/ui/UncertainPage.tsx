// The actions whose outcome is unknown (the session ended before the Hub
// answered): never sent again by themselves, so that an approval or a
// command is not carried out twice. Each is sent again only when the user
// confirms it, or put aside.
import { useState } from 'react';
import { CircleHelp } from 'lucide-react';
import { Dialog } from '../../../web/src/ui/Dialog.tsx';
import { EmptyState } from '../../../web/src/ui/States.tsx';
import { ListRow } from '../../../web/src/ui/ListRow.tsx';
import { useApp } from '../app/context.ts';
import { navigateBack } from '../app/navigation.ts';
import { t } from '../i18n/index.ts';
import { useMobileStore } from '../state/mobileStore.ts';
import type { UncertainActionRecord } from '../storage/idb.ts';
import { AppBar, BackButton } from './AppBar.tsx';
import { errorText } from './errorText.ts';
import { Group, Note, Page, Rows } from './Page.tsx';

export function UncertainPage() {
  const { hub } = useApp();
  const items = useMobileStore((s) => s.uncertainActions);
  const connected = useMobileStore((s) => s.connectionStatus === 'connected');
  const [resend, setResend] = useState<UncertainActionRecord | null>(null);
  const [error, setError] = useState<string | null>(null);
  return (
    <Page layer label={t('uncertain.title')} bar={<AppBar leading={<BackButton onBack={navigateBack} />} title={t('uncertain.title')} />}>
      <p className="m-note">{t('uncertain.bannerBody')}</p>
      {items.length > 0 ? (
        <Group title={t('uncertain.bannerTitle', { count: items.length })}>
          <Rows label={t('uncertain.title')}>
            {items.map((item) => (
              <ListRow
                key={item.id}
                className="m-row-wrap m-uncertain"
                icon={<CircleHelp />}
                title={item.summary || t(`uncertain.kind.${item.kind}`)}
                meta={[t(`uncertain.kind.${item.kind}`), item.targetId].filter(Boolean).join(' · ')}
                actions={
                  <>
                    <button type="button" disabled={!connected} onClick={() => setResend(item)}>
                      {t('uncertain.retryExplicit')}
                    </button>
                    <button type="button" onClick={() => hub.opsRef.current?.dismissUncertainAction(item.id)}>
                      {t('uncertain.dismiss')}
                    </button>
                  </>
                }
                data-row={`uncertain:${item.id}`}
              />
            ))}
          </Rows>
          {error && <Note tone="error">{error}</Note>}
        </Group>
      ) : (
        <EmptyState>{t('uncertain.none')}</EmptyState>
      )}
      {resend && (
        <Dialog title={t('uncertain.confirmTitle')} onCancel={() => setResend(null)}>
          <div className="dialog-body">{t('uncertain.confirmBody', { what: resend.summary || t(`uncertain.kind.${resend.kind}`) })}</div>
          <div className="dialog-actions">
            <button type="button" onClick={() => setResend(null)}>
              {t('dialog.cancel')}
            </button>
            <button
              type="button"
              className="primary"
              onClick={() => {
                const id = resend.id;
                setResend(null);
                setError(null);
                try {
                  void hub.opsRef.current!.explicitlyResendUncertainAction(id).promise.catch(() => {});
                } catch (err) {
                  setError(errorText(err));
                }
              }}
            >
              {t('uncertain.retryExplicit')}
            </button>
          </div>
        </Dialog>
      )}
    </Page>
  );
}
