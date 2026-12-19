// One paired Hub: its name (the user's on this phone, else the Hub's own),
// its connection (connect, disconnect), its lock-screen notifications (for
// a Hub paired through the Cloud), the key this phone pinned for it, and
// removing the pairing, which asks first.
import { isSelected, pairingIdentity } from '../../state/pairing.ts';
import { useEffect, useState } from 'react';
import { KeyRound, Pencil, Trash2 } from 'lucide-react';
import { useMinuteClock } from '@workspace/ui/scheduler';
import { StatusDot } from '@workspace/ui/Badge';
import { ConfirmDialog, Dialog } from '@workspace/ui/Dialog';
import { ListRow } from '@workspace/ui/ListRow';
import { Switch } from '@workspace/ui/Switch';
import { useApp } from '../../app/context.ts';
import { writeLastChosenHubId } from '../../app/helpers.ts';
import { navigateBack } from '../../app/navigation.ts';
import { t } from '../../i18n/index.ts';
import { hubKeyFingerprint, hubLabel, ownHubName, shortHubFingerprint } from '../../model/hubName.ts';
import { CONNECTION_STATUS, connectionStatusLabel } from '../../model/status.ts';
import { evaluatePushSupport } from '../../push/subscription.ts';
import { useMobileStore } from '../../state/mobileStore.ts';
import { LOCAL_ACCOUNT_ID, type HubPairingRecord } from '../../storage/index.ts';
import { errorText } from '../errorText.ts';
import { Group, Note, Rows } from '../Page.tsx';
import { useHubState } from './HubsPage.tsx';
import { MenuFrame } from './MenuFrame.tsx';

/** Naming the Hub on this phone: empty shows the Hub's own name again. */
function RenameDialog({ pairing, onDone }: { readonly pairing: HubPairingRecord; readonly onDone: () => void }) {
  const { auth } = useApp();
  const [name, setName] = useState(pairing.customName ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const own = ownHubName(pairing) ?? t('hubs.unnamed', { fingerprint: shortHubFingerprint(pairing.hubPubkey) });
  return (
    <Dialog
      title={t('hubs.renameTitle', { hub: hubLabel(pairing) })}
      onCancel={onDone}
      onSubmit={() => {
        setBusy(true);
        setError(null);
        void auth
          .handleRenameHub(pairing, name)
          .then(onDone)
          .catch((err: unknown) => {
            setError(errorText(err));
            setBusy(false);
          });
      }}
      data-dialog="rename-hub"
    >
      <div className="dialog-body form">
        <label>
          <span>{t('hubs.nameLabel')}</span>
          <input
            className="input"
            autoFocus
            spellCheck={false}
            autoComplete="off"
            maxLength={64}
            value={name}
            placeholder={own}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <span className="small">{t('hubs.nameHint')}</span>
        {error && (
          <span className="error small" role="alert">
            {error}
          </span>
        )}
      </div>
      <div className="dialog-actions">
        <button type="button" onClick={onDone}>
          {t('dialog.cancel')}
        </button>
        <button type="submit" className="primary" disabled={busy}>
          {t('ui.save')}
        </button>
      </div>
    </Dialog>
  );
}

/** Lock-screen notifications of a Hub paired through the Cloud: on or off. */
export function PushSwitch({ pairing }: { readonly pairing: HubPairingRecord }) {
  const { auth } = useApp();
  const account = useMobileStore((s) => s.account);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const support = evaluatePushSupport();
  const refused = useMobileStore((s) => s.pushRefusals[pairing.nsKey]);
  const usable = support === 'ready' && Boolean(auth.effectiveVapidPublicKey) && account?.id === pairing.accountId;
  return (
    <>
      <div className="m-setting">
        <span>{t('push.lockScreen')}</span>
        <Switch
          aria-label={t('push.lockScreenNamed', { hub: hubLabel(pairing) })}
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
      {pairing.pushRoutingId && refused && <Note tone="error">{t('push.hubRefused', { reason: errorText(refused) })}</Note>}
      {error && <Note tone="error">{error}</Note>}
    </>
  );
}

/** A Countdown-free time left on the active Hub's Cloud lease, in minutes. */
function useLeaseMinutes(active: boolean): number | null {
  const lease = useMobileStore((s) => s.leaseExpiresAt);
  const now = useMinuteClock(active && Boolean(lease), 30_000);
  return active && lease && lease > now ? Math.max(1, Math.ceil((lease - now) / 60_000)) : null;
}

export function HubPage({ hubId, pairingKey }: { readonly hubId: string; readonly pairingKey?: string }) {
  const pairing = useMobileStore((s) => s.pairings.find((p) => p.hubId === hubId && (!pairingKey || p.nsKey === pairingKey)) ?? null);
  return <PairingPage key={pairing ? pairingIdentity(pairing) : hubId} hubId={hubId} pairing={pairing} />;
}

function PairingPage({ hubId, pairing }: { hubId: string; pairing: HubPairingRecord | null }) {
  const { hub, auth } = useApp();
  const active = useMobileStore((s) => !!pairing && isSelected(s, pairing));
  const transport = useMobileStore((s) => s.transportKind);
  const [removal, setRemoval] = useState<'closed' | 'confirm' | 'busy' | 'unconfirmed' | 'failed'>('closed');
  const [renaming, setRenaming] = useState(false);
  const [keyCopy, setKeyCopy] = useState<'copied' | 'failed' | null>(null);
  useEffect(() => {
    if (!keyCopy) return;
    const timer = setTimeout(() => setKeyCopy(null), 1500);
    return () => clearTimeout(timer);
  }, [keyCopy]);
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
  const remove = (localOnly = false) => {
    setRemoval('busy');
    void auth.handleRemovePairing(pairing, localOnly).then(
      (outcome) => {
        if (outcome === 'unconfirmed') setRemoval('unconfirmed');
        else navigateBack();
      },
      () => setRemoval('failed'),
    );
  };
  const connected = active && state.status === 'connected';
  const busy = active && (state.status === 'connecting' || state.status === 'reconnecting');
  const own = ownHubName(pairing);
  return (
    <MenuFrame title={hubLabel(pairing)}>
      <Group title={t('hubs.name')}>
        <Rows>
          <ListRow
            icon={<Pencil />}
            title={hubLabel(pairing)}
            meta={[pairing.customName && own ? t('hubs.ownName', { name: own }) : null, shortHubFingerprint(pairing.hubPubkey)]
              .filter(Boolean)
              .join(' · ')}
            actions={
              <button type="button" onClick={() => setRenaming(true)}>
                {t('hubs.rename')}
              </button>
            }
            data-row="name"
          />
        </Rows>
      </Group>

      <Group title={t('hubs.connection')}>
        <Rows>
          <ListRow
            icon={<StatusDot status={CONNECTION_STATUS[state.status]} title={connectionStatusLabel(state.status)} />}
            title={connectionStatusLabel(state.status)}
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
                <button
                  type="button"
                  className="primary"
                  onClick={() => {
                    writeLastChosenHubId(pairing.hubId, pairing.nsKey);
                    void hub.connectToHub(pairing);
                  }}
                >
                  {t('hubs.connect')}
                </button>
              )
            }
            className="m-hub-detail"
            data-row="connection"
          />
        </Rows>
      </Group>

      <Group title={t('menu.notifications')}>{direct ? <Note>{t('push.directOnly')}</Note> : <PushSwitch pairing={pairing} />}</Group>

      <Group title={t('hubs.security')}>
        <Rows>
          <ListRow
            icon={<KeyRound />}
            title={t('hubs.pinnedKeyTitle')}
            meta={keyCopy === 'copied' ? t('ui.copied') : keyCopy === 'failed' ? t('ui.copyFailed') : hubKeyFingerprint(pairing.hubPubkey)}
            onOpen={() => {
              const fp = hubKeyFingerprint(pairing.hubPubkey);
              if (!navigator.clipboard?.writeText) {
                setKeyCopy('failed');
                return;
              }
              void navigator.clipboard.writeText(fp).then(
                () => setKeyCopy('copied'),
                () => setKeyCopy('failed'),
              );
            }}
            data-row="key"
          />
        </Rows>
      </Group>

      <Group title={t('hubs.pairingGroup')}>
        <Rows>
          <ListRow
            className="m-row-danger m-hub-detail"
            icon={<Trash2 />}
            title={t('hubs.remove')}
            meta={t(direct ? 'hubs.removeHint' : 'hubs.cloudRemoveHint')}
            onOpen={() => setRemoval('confirm')}
            data-row="remove"
          />
        </Rows>
      </Group>

      {removal !== 'closed' && (
        <ConfirmDialog
          title={t('hubs.removeTitle', { hub: hubLabel(pairing) })}
          body={
            removal === 'unconfirmed' ? (
              <>
                <p role="alert">{t('hubs.revokeFailed')}</p>
                <button type="button" onClick={() => remove(true)}>
                  {t('hubs.forgetLocal')}
                </button>
              </>
            ) : (
              t(direct ? 'hubs.removeBody' : 'hubs.cloudRemoveBody')
            )
          }
          busy={removal === 'busy'}
          error={removal === 'failed' ? <p role="alert">{t('hubs.removeFailed')}</p> : undefined}
          confirm={t(removal === 'unconfirmed' ? 'ui.retry' : 'hubs.remove')}
          danger
          onCancel={() => setRemoval('closed')}
          onConfirm={() => remove()}
        />
      )}
      {renaming && <RenameDialog pairing={pairing} onDone={() => setRenaming(false)} />}
    </MenuFrame>
  );
}
