import type { ClaimedCode, LiveCode } from '@workspace/hub-contract/pairing';
import { confirmDialog } from '@workspace/ui/dialogState';
import type { MenuEntry } from '@workspace/ui/contextMenu';
import { copyWithFeedback, EmptyState, Switch, Tooltip, type CollectionTargets } from '@workspace/ui';
import { useEffect, useRef, useState } from 'react';
import { Check, Copy, Plus, RefreshCw, X } from 'lucide-react';
import { type PairingSnapshot } from './accessApi';
import { t, type MessageKey } from '@host/i18n';
import { setSetting, useSettings } from '@host/settings';
import { SettingItem } from '@host/settingItem';
import { deviceClassLabel, formatCountdown } from './labels';
import { PendingRequests } from './PendingRequests';
import { AccessTable, confirmPairing, useTableChanges, namesOf, TableButton, useTableView } from './table';
import { useNow } from './ui';
import { remoteWork, useRemoteWork } from './work';
import {
  approvePairCode,
  cancelPairCode,
  codeDeadline,
  isLiveCode,
  PairCodeState,
  RemoteSetting,
  type PairCodesSnapshot,
  type PairCodeView,
  type RemoteStatus,
} from './remoteApi';

/** A pairing mode's switch: the hub's setting, else what its status says. */
function ModeSwitch({
  setting,
  fallback,
  label,
  desc,
  unavailable,
}: {
  setting: RemoteSetting;
  fallback: boolean;
  label: string;
  desc: string;
  /** Why it cannot be turned on or off here (the hub cannot offer it). */
  unavailable?: string;
}) {
  const state = useSettings((s) => s.values[setting]);
  const on = typeof state?.value === 'boolean' ? state.value : fallback;
  const [error, setError] = useState<string>();
  const workKey = `pairing:setting:${setting}`;
  const workState = useRemoteWork(workKey);
  const busy = workState?.kind === 'running';
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const toggle = async (next: boolean) => {
    setError(undefined);
    const settled = await remoteWork.run(
      workKey,
      async () => {
        const e = await setSetting(setting, next);
        if (e) throw new Error(e);
      },
      { retain: 'none' },
    );
    if (mountedRef.current && settled?.kind === 'failed') setError(settled.error);
  };
  return (
    <SettingItem
      data-key={setting}
      title={label}
      description={desc}
      control={
        <Switch
          checked={on}
          aria-label={label}
          disabledReason={
            state?.locked === true ? { text: t('remote.lockedDesc') } : unavailable ? { text: unavailable } : busy ? 'running' : undefined
          }
          onChange={(next) => void toggle(next)}
        />
      }
    >
      {error && <div className="error small">{error}</div>}
    </SettingItem>
  );
}

export function PairingTab({
  status,
  codes,
  codesError,
  access,
  accessError,
  onPair,
  onError,
  onChanged,
}: {
  status: RemoteStatus | undefined;
  codes: PairCodesSnapshot | undefined;
  codesError?: string;
  access: PairingSnapshot | undefined;
  accessError?: string;
  onPair(): void;
  onError(msg: string | undefined): void;
  onChanged(): void;
}) {
  return (
    <div className="remote-tab">
      <section className="remote-card">
        <div className="remote-card-head">
          <h3>{t('remote.pairing.title')}</h3>
          <span className="spacer" />
          <button type="button" className="sm primary" data-action="pair" onClick={onPair}>
            <Plus aria-hidden /> {t('remote.pairing.pair')}
          </button>
        </div>
        <ModeSwitch
          setting={RemoteSetting.PairingCode}
          fallback={status?.pairing.code ?? false}
          label={t('remote.pairing.code')}
          desc={t('remote.pairing.codeDesc')}
        />
        <ModeSwitch
          setting={RemoteSetting.PairingRequests}
          fallback={status?.pairing.requests ?? false}
          label={t('remote.pairing.requests')}
          desc={t('remote.pairing.requestsDesc')}
          unavailable={status !== undefined && !status.ssh.supported ? t('remote.ssh.unsupported') : undefined}
        />
      </section>

      <h3 className="remote-heading">
        {t('remote.pairing.codes')}
        {codes && (
          <span className="muted">
            {' '}
            {t('remote.count', { n: codes.codes.filter((c) => isLiveCode(c.state)).length, max: codes.limits.max })}
          </span>
        )}
      </h3>
      {codesError && (
        <p className="error small" role="alert">
          {codesError}
        </p>
      )}
      {codes && <CodesTable codes={codes.codes} onPair={onPair} onError={onError} onChanged={onChanged} />}

      <h3 className="remote-heading">
        {t('remote.pairing.requestsTitle')}
        {access && access.pendingPairRequests.length > 0 && <span className="muted"> ({access.pendingPairRequests.length})</span>}
      </h3>
      {access ? (
        <PendingRequests requests={access.pendingPairRequests} readOnly={access.readOnly} onError={onError} onChanged={onChanged} />
      ) : accessError ? (
        <p className="error small" role="alert">
          {accessError}
        </p>
      ) : (
        <p className="muted small">{t('access.loading')}</p>
      )}
    </div>
  );
}

/** The order of a code's states: those waiting for something first. */
const STATE_ORDER: readonly PairCodeState[] = [
  PairCodeState.Claimed,
  PairCodeState.Waiting,
  PairCodeState.Approved,
  PairCodeState.Rejected,
  PairCodeState.Expired,
  PairCodeState.Cancelled,
  PairCodeState.Burned,
];

function CodesTable({
  codes,
  onPair,
  onError,
  onChanged,
}: {
  codes: readonly PairCodeView[];
  onPair(): void;
  onError(msg: string | undefined): void;
  onChanged(): void;
}) {
  const now = useNow(codes.some((c) => isLiveCode(c.state)));
  const { reason, run } = useTableChanges('pairing:codes', onError, onChanged);
  const view = useTableView(
    'codes',
    codes,
    null,
    (c) => [t(`remote.code.state.${c.state}` as MessageKey), deviceClassLabel(c.deviceClass), c.claim?.deviceName ?? ''].join(' '),
    {
      state: (c) => STATE_ORDER.indexOf(c.state),
      class: (c) => deviceClassLabel(c.deviceClass),
      device: (c) => c.claim?.deviceName ?? '',
      expires: (c) => (isLiveCode(c.state) ? codeDeadline(c) : Number.MAX_SAFE_INTEGER),
    },
  );
  // What a code can still have done to it: a claimed one approved or
  // rejected, an open one withdrawn.
  const claimedOf = (list: readonly PairCodeView[]) => list.filter((c) => c.state === PairCodeState.Claimed);
  const openOf = (list: readonly PairCodeView[]) => list.filter((c) => c.state === PairCodeState.Waiting);

  const approveMany = (list: readonly ClaimedCode[]) =>
    run(list, approvePairCode, (signal) =>
      confirmPairing(
        list.map(({ claim }) => ({ device: claim.deviceName, key: claim.fingerprint })),
        signal,
      ),
    );
  const endMany = (list: readonly LiveCode[], how: 'reject' | 'withdraw') =>
    run(list, cancelPairCode, (signal) => {
      const n = list.length;
      const names = namesOf(
        list.map((c) => (c.claim ? c.claim.deviceName : t('remote.pair.codeFor', { cls: deviceClassLabel(c.deviceClass) }))),
      );
      return confirmDialog(
        {
          title: t(how === 'reject' ? 'remote.pair.rejectNTitle' : 'remote.code.withdrawNTitle', { n }),
          message: t(how === 'reject' ? 'remote.pair.rejectNMessage' : 'remote.code.withdrawNMessage', { n, names }),
          confirm: t(how === 'reject' ? 'remote.pair.rejectNConfirm' : 'remote.code.withdrawNConfirm', { n }),
          danger: true,
        },
        signal,
      );
    });
  /** Ends one code at once (as its row's button did), several after a question. */
  const end = (list: readonly LiveCode[], how: 'reject' | 'withdraw') =>
    list.length === 1 ? void run(list, cancelPairCode) : void endMany(list, how);

  /** A code's menu; on a code of several selected, the menu of them all. */
  const codeMenu = ({ items: list }: CollectionTargets<PairCodeView>): MenuEntry[] => {
    const claimed = claimedOf(list);
    const open = openOf(list);
    const out: MenuEntry[] = [];
    if (claimed.length)
      out.push(
        {
          label: claimed.length > 1 ? t('remote.pair.approveN', { n: claimed.length }) : t('remote.pair.approve'),
          icon: <Check />,
          disabled: !!reason,
          disabledReason: reason,
          run: () => void approveMany(claimed),
        },
        {
          label: claimed.length > 1 ? t('remote.pair.rejectN', { n: claimed.length }) : t('remote.pair.reject'),
          icon: <X />,
          danger: true,
          disabled: !!reason,
          disabledReason: reason,
          run: () => end(claimed, 'reject'),
        },
      );
    if (open.length)
      out.push({
        label: open.length > 1 ? t('remote.code.withdrawN', { n: open.length }) : t('remote.code.cancel'),
        icon: <X />,
        danger: true,
        disabled: !!reason,
        disabledReason: reason,
        run: () => end(open, 'withdraw'),
      });
    const prints = list.flatMap((c) => (c.claim ? [c.claim.fingerprint] : []));
    if (prints.length)
      out.push('sep', {
        label: prints.length > 1 ? t('remote.pair.copyFingerprintsN', { n: prints.length }) : t('remote.pair.copyFingerprint'),
        icon: <Copy />,
        run: () => void copyWithFeedback(prints.join('\n')),
      });
    return out;
  };

  if (codes.length === 0) return <EmptyState>{t('remote.pairing.codesEmpty')}</EmptyState>;
  return (
    <AccessTable<PairCodeView, 'state' | 'class' | 'device' | 'expires'>
      id="codes"
      label={t('remote.pairing.codes')}
      view={view}
      filterLabel={t('remote.code.filter')}
      getKey={(c) => c.id}
      textValue={(c) => c.claim?.deviceName ?? deviceClassLabel(c.deviceClass)}
      onDelete={({ items }) => {
        const claimed = claimedOf(items);
        if (claimed.length) void endMany(claimed, 'reject');
        else void endMany(openOf(items), 'withdraw');
      }}
      rowMenu={codeMenu}
      blankMenu={() => [
        { label: t('remote.pairing.pair'), icon: <Plus />, run: onPair },
        'sep',
        { label: t('ui.refresh'), icon: <RefreshCw />, run: onChanged },
      ]}
      batchActions={({ items: list }) => {
        const claimed = claimedOf(list);
        const open = openOf(list);
        return (
          <>
            {claimed.length > 0 && (
              <>
                <TableButton
                  primary
                  label={claimed.length > 1 ? t('remote.pair.approveN', { n: claimed.length }) : t('remote.pair.approve')}
                  reason={reason}
                  onPress={() => void approveMany(claimed)}
                />
                <TableButton
                  danger
                  label={claimed.length > 1 ? t('remote.pair.rejectN', { n: claimed.length }) : t('remote.pair.reject')}
                  reason={reason}
                  onPress={() => void endMany(claimed, 'reject')}
                />
              </>
            )}
            {open.length > 0 && (
              <TableButton
                danger
                action="withdraw"
                label={open.length > 1 ? t('remote.code.withdrawN', { n: open.length }) : t('remote.code.cancel')}
                reason={reason}
                onPress={() => void endMany(open, 'withdraw')}
              />
            )}
          </>
        );
      }}
      columns={[
        {
          key: 'state',
          header: t('remote.code.state'),
          sortable: true,
          width: 'minmax(0, 0.8fr)',
          cell: (c) => (
            <span className={`access-badge remote-state-${c.state}`} data-state={c.state}>
              {t(`remote.code.state.${c.state}` as MessageKey)}
            </span>
          ),
        },
        {
          key: 'class',
          header: t('devices.col.class'),
          sortable: true,
          width: 'minmax(0, 0.7fr)',
          cell: (c) => deviceClassLabel(c.deviceClass),
        },
        {
          key: 'device',
          header: t('remote.code.device'),
          sortable: true,
          width: 'minmax(0, 1.2fr)',
          cell: (c) =>
            c.claim ? (
              <div className="access-who">
                <span className="access-who-name">{c.claim.deviceName}</span>
                <Tooltip content={t('remote.pair.fingerprint')}>
                  <span className="muted small remote-mono">{c.claim.fingerprint}</span>
                </Tooltip>
              </div>
            ) : (
              <span className="muted">—</span>
            ),
        },
        {
          key: 'expires',
          header: t('access.pairing.expires'),
          sortable: true,
          width: 'minmax(0, 0.6fr)',
          cell: (c) => (isLiveCode(c.state) ? formatCountdown(codeDeadline(c) - now) : '—'),
        },
        {
          key: 'decide',
          header: t('access.actions'),
          width: 'max-content',
          cell: (c) =>
            c.state === PairCodeState.Claimed ? (
              <div className="access-actions">
                <TableButton
                  primary
                  action="approve"
                  label={t('remote.pair.approve')}
                  reason={reason}
                  onPress={() => void approveMany([c])}
                />
                <TableButton
                  danger
                  action="reject"
                  label={t('remote.pair.reject')}
                  reason={reason}
                  onPress={() => void run([c], cancelPairCode)}
                />
              </div>
            ) : null,
        },
      ]}
    />
  );
}
