// Settings › Machines › Known Hosts: the keys the hub's own ssh trusts
// (its known_hosts, apart from the user's: docs/features/02). A key is added by trusting it in a machine's sign-in; one
// is removed here, so that a machine whose key changed on purpose is asked
// about again.
import { useSshList } from './useSshList';
import { KeyRound, Trash2 } from 'lucide-react';
import { t } from '@host/i18n';
import { answer, request } from '@host/http';
import { Badge, EmptyState, IconButton, List, ListRow, LoadingState } from '@workspace/ui';
import { SettingItem } from '@host/settingItem';

interface KnownHost {
  id: string;
  hosts: string[];
  hashed: boolean;
  marker?: 'cert-authority' | 'revoked';
  keyType: string;
  fingerprint: string;
}

const URL = '/api/machines/known-hosts';

async function readHosts(signal: AbortSignal) {
  return answer<{ file: string; hosts: KnownHost[] }>(await request(URL, { cache: 'no-store', signal }));
}

export function KnownHosts() {
  const { state, remove } = useSshList(readHosts);
  const data = 'data' in state ? state.data : undefined;
  const forget = (h: KnownHost) => {
    const names = h.hashed ? t('settings.machines.knownHosts.hashed') : h.hosts.join(', ');
    return remove(
      {
        title: t('settings.machines.knownHosts.removeTitle', { names }),
        message: t('settings.machines.knownHosts.removeMessage'),
        confirm: t('settings.machines.knownHosts.remove'),
      },
      async (_, signal) => {
        await answer(await request(`${URL}/${h.id}`, { method: 'DELETE' }));
        return readHosts(signal);
      },
    );
  };

  return (
    <SettingItem
      data-row="known-hosts"
      title={t('settings.machines.knownHosts.title')}
      description={t('settings.machines.knownHosts.desc', {
        file: data?.file || '',
      })}
      wide={
        state.kind === 'failed' ? (
          <div className="error small" role="alert">
            {state.error}
          </div>
        ) : !data ? (
          <LoadingState />
        ) : data.hosts.length === 0 ? (
          <EmptyState>{t('settings.machines.knownHosts.none')}</EmptyState>
        ) : (
          <List flush label={t('settings.machines.knownHosts.title')}>
            {data.hosts.map((h) => (
              <ListRow
                key={h.id}
                data-known-host={h.id}
                icon={<KeyRound />}
                title={h.hashed ? t('settings.machines.knownHosts.hashed') : h.hosts.join(', ')}
                meta={
                  <>
                    {h.marker && (
                      <Badge tone="warning">
                        {h.marker === 'revoked' ? t('settings.machines.knownHosts.revoked') : t('settings.machines.knownHosts.ca')}
                      </Badge>
                    )}
                    <span className="known-hosts-fp">
                      {h.keyType} {h.fingerprint}
                    </span>
                  </>
                }
                actions={
                  <IconButton
                    icon={Trash2}
                    label={t('settings.machines.knownHosts.remove')}
                    danger
                    disabledReason={state.kind === 'removing' ? 'running' : undefined}
                    onPress={() => void forget(h)}
                  />
                }
              />
            ))}
          </List>
        )
      }
    />
  );
}
