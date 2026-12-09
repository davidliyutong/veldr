// Settings › Machines › Known Hosts: the keys the hub's own ssh trusts
// (its known_hosts, apart from the user's: docs/features/02), for an
// administrator. A key is added by trusting it in a machine's sign-in; one
// is removed here, so that a machine whose key changed on purpose is asked
// about again.
import { useCallback, useEffect, useState } from 'react';
import { KeyRound, Trash2 } from 'lucide-react';
import { confirmDialog } from '../../dialog';
import { t } from '../../i18n';
import { answer, errorText, request } from '../../lib/api';
import { Badge, EmptyState, List, ListRow, LoadingState } from '../../ui';

interface KnownHost {
  id: string;
  hosts: string[];
  hashed: boolean;
  marker?: 'cert-authority' | 'revoked';
  keyType: string;
  fingerprint: string;
}

const URL = '/api/machines/known-hosts';

export function KnownHosts({ viewOnly }: { viewOnly: boolean }) {
  const [data, setData] = useState<{ file: string; hosts: KnownHost[] }>();
  const [error, setError] = useState<string>();
  const load = useCallback(async () => {
    try {
      setData(await answer<{ file: string; hosts: KnownHost[] }>(await request(URL, { cache: 'no-store' })));
      setError(undefined);
    } catch (e) {
      setError(errorText(e));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const remove = async (h: KnownHost) => {
    const names = h.hashed ? t('settings.knownHosts.hashed') : h.hosts.join(', ');
    const ok = await confirmDialog({
      title: t('settings.knownHosts.removeTitle', { names }),
      message: t('settings.knownHosts.removeMessage'),
      confirm: t('settings.knownHosts.remove'),
      danger: true,
    });
    if (!ok) return;
    try {
      await answer(await request(`${URL}/${h.id}`, { method: 'DELETE' }));
    } catch (e) {
      setError(errorText(e));
    }
    await load();
  };

  return (
    <div className="setting known-hosts" data-row="known-hosts">
      <div className="setting-head">
        <span className="setting-title">{t('settings.knownHosts.title')}</span>
      </div>
      <div className="setting-desc">{t('settings.knownHosts.desc', { file: data?.file || '' })}</div>
      {error ? (
        <div className="error small" role="alert">
          {error}
        </div>
      ) : !data ? (
        <LoadingState />
      ) : data.hosts.length === 0 ? (
        <EmptyState>{t('settings.knownHosts.none')}</EmptyState>
      ) : (
        <List flush label={t('settings.knownHosts.title')}>
          {data.hosts.map((h) => (
            <ListRow
              key={h.id}
              data-known-host={h.id}
              icon={<KeyRound />}
              title={h.hashed ? t('settings.knownHosts.hashed') : h.hosts.join(', ')}
              meta={
                <>
                  {h.marker && (
                    <Badge tone="warning">{h.marker === 'revoked' ? t('settings.knownHosts.revoked') : t('settings.knownHosts.ca')}</Badge>
                  )}
                  <span className="known-hosts-fp">
                    {h.keyType} {h.fingerprint}
                  </span>
                </>
              }
              actions={
                !viewOnly && (
                  <button
                    type="button"
                    className="icon sm"
                    title={t('settings.knownHosts.remove')}
                    aria-label={t('settings.knownHosts.remove')}
                    onClick={() => void remove(h)}
                  >
                    <Trash2 />
                  </button>
                )
              }
            />
          ))}
        </List>
      )}
    </div>
  );
}
