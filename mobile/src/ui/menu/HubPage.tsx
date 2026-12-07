// One paired Hub: its connection (connect, disconnect), its lock-screen
// notifications (for a Hub paired through the Cloud), the key this phone
// pinned for it, and removing the pairing, which asks first.
import { useEffect, useState } from 'react';
import { KeyRound, Trash2 } from 'lucide-react';
import { keyFingerprint } from '../../../../backend/shared/proto/hublink/pairing.ts';
import { base64UrlDecode } from '../../../../backend/shared/push/hpke.ts';
import { StatusDot } from '../../../../web/src/ui/Badge.tsx';
import { Dialog } from '../../../../web/src/ui/Dialog.tsx';
import { ListRow } from '../../../../web/src/ui/ListRow.tsx';
import { Switch } from '../../../../web/src/ui/Switch.tsx';
import { useApp } from '../../app/context.ts';
import { navigateBack } from '../../app/navigation.ts';
import { t } from '../../i18n/index.ts';
import { CONNECTION_STATUS } from '../../model/status.ts';
import { evaluatePushSupport } from '../../push/subscription.ts';
import { useMobileStore } from '../../state/mobileStore.ts';
import { formatKeyFingerprint, LOCAL_ACCOUNT_ID, type HubPairingRecord } from '../../storage/index.ts';
import { errorText } from '../errorText.ts';
import { Group, Note, Rows } from '../Page.tsx';
import { useHubState } from './HubsPage.tsx';
import { MenuFrame } from './MenuLayer.tsx';

/** A pinned Hub key as the Hub's own screen shows it. */
export function hubKeyFingerprint(pubkey: string): string {
  try {
    return keyFingerprint(base64UrlDecode(pubkey));
  } catch {
    return formatKeyFingerprint(pubkey);
  }
}

/** Lock-screen notifications of a Hub paired through the Cloud: on or off. */
export function PushSwitch({ pairing }: { readonly pairing: HubPairingRecord }) {
  const { auth } = useApp();
  const account = useMobileStore((s) => s.account);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const support = evaluatePushSupport();
  const usable = support === 'ready' && Boolean(auth.effectiveVapidPublicKey) && account?.id === pairing.accountId;
  return (
    <>
      <div className="m-setting">
        <span>{t('push.lockScreen')}</span>
        <Switch
          aria-label={t('push.lockScreenNamed', { hub: pairing.hubName })}
          checked={Boolean(pairing.pushRoutingId)}
          disabled={busy || (!pairing.pushRoutingId && !usable)}
          onChange={(on) => {
            setBusy(true);
            setError(null);
            void (on ? auth.handleEnablePush(pairing) : auth.handleDisablePush(pairing))
              .catch((err: unknown) => setError(errorText(err)))
              .finally(() => setBusy(false));
          }}
        />
      </div>
      {support === 'needs_ios_homescreen' && <Note>{t('push.iosHomeScreenHint')}</Note>}
      {support === 'permission_denied' && <Note>{t('push.denied')}</Note>}
      {support === 'unsupported' && <Note>{t('push.unsupported')}</Note>}
      {support === 'ready' && !auth.effectiveVapidPublicKey && <Note>{t('push.notConfigured')}</Note>}
      {error && <Note tone="error">{error}</Note>}
    </>
  );
}

/** A Countdown-free time left on the active Hub's Cloud lease, in minutes. */
function useLeaseMinutes(active: boolean): number | null {
  const lease = useMobileStore((s) => s.leaseExpiresAt);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active || !lease) return;
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [active, lease]);
  return active && lease && lease > now ? Math.max(1, Math.ceil((lease - now) / 60_000)) : null;
}

export function HubPage({ hubId }: { readonly hubId: string }) {
  const { hub, auth } = useApp();
  const pairing = useMobileStore((s) => s.pairings.find((p) => p.hubId === hubId) ?? null);
  const active = useMobileStore((s) => s.activeHubId === hubId);
  const transport = useMobileStore((s) => s.transportKind);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const leaseMinutes = useLeaseMinutes(active);
  const state = useHubState(pairing ?? ({ hubId, accountId: LOCAL_ACCOUNT_ID } as HubPairingRecord));
  if (!pairing) {
    return (
      <MenuFrame title={t('menu.hubs')}>
        <Note>{t('hubs.gone')}</Note>
      </MenuFrame>
    );
  }
  const direct = pairing.accountId === LOCAL_ACCOUNT_ID;
  const connected = active && state.status === 'connected';
  const busy = active && (state.status === 'connecting' || state.status === 'reconnecting');
  return (
    <MenuFrame title={pairing.hubName}>
      <Group title={t('hubs.connection')}>
        <Rows>
          <ListRow
            icon={<StatusDot status={CONNECTION_STATUS[state.status]} title={t(`status.${state.status}`)} />}
            title={t(`status.${state.status}`)}
            meta={[
              direct ? t('hubs.direct') : t('hubs.viaCloud'),
              connected && transport ? t(`status.transport.${transport}`) : null,
              leaseMinutes !== null ? t('hubs.leaseActive', { min: leaseMinutes }) : null,
            ]
              .filter(Boolean)
              .join(' · ')}
            actions={
              connected || busy ? (
                <button type="button" onClick={() => hub.disconnectActiveHub(true)}>
                  {t('hubs.disconnect')}
                </button>
              ) : (
                <button type="button" className="primary" onClick={() => void hub.connectToHub(pairing)}>
                  {t('hubs.connect')}
                </button>
              )
            }
            data-row="connection"
          />
        </Rows>
      </Group>

      <Group title={t('menu.notifications')}>{direct ? <Note>{t('push.directOnly')}</Note> : <PushSwitch pairing={pairing} />}</Group>

      <Group title={t('hubs.security')}>
        <Rows>
          <ListRow icon={<KeyRound />} title={t('hubs.pinnedKeyTitle')} meta={hubKeyFingerprint(pairing.hubPubkey)} data-row="key" />
        </Rows>
        {active && hub.namespaceAccountId && <Note>{t('hubs.namespace', { account: hub.namespaceAccountId, hub: hubId })}</Note>}
      </Group>

      <Group title={t('hubs.pairingGroup')}>
        <Rows>
          <ListRow
            className="m-row-danger"
            icon={<Trash2 />}
            title={t('hubs.remove')}
            meta={t('hubs.removeHint')}
            onOpen={() => setConfirmRemove(true)}
            data-row="remove"
          />
        </Rows>
      </Group>

      {confirmRemove && (
        <Dialog title={t('hubs.removeTitle', { hub: pairing.hubName })} onCancel={() => setConfirmRemove(false)}>
          <div className="dialog-body">{t('hubs.removeBody')}</div>
          <div className="dialog-actions">
            <button type="button" onClick={() => setConfirmRemove(false)}>
              {t('dialog.cancel')}
            </button>
            <button
              type="button"
              className="primary danger"
              onClick={() => {
                setConfirmRemove(false);
                void auth.handleRemovePairing(pairing).then(() => navigateBack());
              }}
            >
              {t('hubs.remove')}
            </button>
          </div>
        </Dialog>
      )}
    </MenuFrame>
  );
}
