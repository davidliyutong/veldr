// Settings › Remote Access › Pairing (docs/features/46): how unknown
// devices may ask to pair (one-time codes, requests over SSH), the codes
// open now, every administrator's, and the requests waiting for a
// decision. The codes are the kit's Table (table.tsx): a claimed code's
// decision stays on its row, and a row's menu, the selection bar and
// Delete approve, reject or withdraw several after one question.
import { confirmDialog } from '../../dialog';
import type { MenuEntry } from '../../contextMenu';
import { copyWithFeedback, EmptyState, Switch, Tooltip, type CollectionTargets } from '../../ui';
import { useState } from 'react';
import { Check, Copy, Plus, RefreshCw, X } from 'lucide-react';
import { accessErrorText, type AccessAdminSnapshot } from '../../accessApi';
import { t, type MessageKey } from '../../i18n';
import { setSetting, useSettings } from '../../settings';
import { SettingItem } from '../settings/SettingItem';
import { deviceClassLabel, formatCountdown } from './labels';
import { PendingRequests } from './PendingRequests';
import { AccessTable, changeReason, eachAccess, namesOf, TableButton, useTableView } from './table';
import { useNow } from './ui';
import {
  approvePairCode,
  cancelPairCode,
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
  return (
    <SettingItem
      data-key={setting}
      title={label}
      description={desc}
      control={
        <Switch
          checked={on}
          aria-label={label}
          disabledReason={state?.locked === true ? { text: t('remote.lockedDesc') } : unavailable ? { text: unavailable } : undefined}
          onChange={(next) => void setSetting(setting, next).then(setError)}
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
  access: AccessAdminSnapshot | undefined;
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
        <PendingRequests
          requests={access.pendingPairRequests}
          users={access.users}
          readOnly={access.readOnly}
          onError={onError}
          onChanged={onChanged}
        />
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
const STATE_ORDER: readonly string[] = [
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
  const [busy, setBusy] = useState<string>();
  const reason = changeReason(false, busy !== undefined);
  const until = (c: PairCodeView) => (c.state === PairCodeState.Claimed && c.claim ? c.claim.decideBy : c.expiresAt);
  const view = useTableView(
    'codes',
    codes,
    null,
    (c) =>
      [
        t(`remote.code.state.${c.state}` as MessageKey),
        c.user,
        deviceClassLabel(c.deviceClass),
        c.issuedBy,
        c.claim?.deviceName ?? '',
      ].join(' '),
    {
      state: (c) => STATE_ORDER.indexOf(c.state),
      user: (c) => c.user,
      class: (c) => deviceClassLabel(c.deviceClass),
      issuedBy: (c) => c.issuedBy,
      device: (c) => c.claim?.deviceName ?? '',
      expires: (c) => (isLiveCode(c.state) ? until(c) : Number.MAX_SAFE_INTEGER),
    },
  );
  const run = async (id: string, op: () => ReturnType<typeof cancelPairCode>) => {
    if (busy) return;
    setBusy(id);
    const res = await op();
    setBusy(undefined);
    onError(res.ok ? undefined : accessErrorText(res.error));
    if (res.ok) onChanged();
  };
  // What a code can still have done to it: a claimed one approved or
  // rejected, an open one withdrawn.
  const claimedOf = (list: readonly PairCodeView[]) => list.filter((c) => c.state === PairCodeState.Claimed && c.claim);
  const openOf = (list: readonly PairCodeView[]) =>
    list.filter((c) => isLiveCode(c.state) && !(c.state === PairCodeState.Claimed && c.claim));

  /** Approves a claimed code after the question that names its device, key and user. */
  const approve = async (c: PairCodeView) => {
    const ok = await confirmDialog({
      title: t('access.pairing.approveTitle', { device: c.claim!.deviceName }),
      message: t('access.pairing.approveConfirm', { device: c.claim!.deviceName, key: c.claim!.fingerprint, user: c.user }),
      confirm: t('remote.pair.approve'),
    });
    if (ok) void run(c.id, () => approvePairCode(c.id));
  };

  /** Approves several claimed codes after one question naming each device,
   * its key and the user whose access it gets. */
  const approveMany = async (list: readonly PairCodeView[]) => {
    if (busy || !list.length) return;
    if (list.length === 1) return approve(list[0]!);
    const n = list.length;
    const ok = await confirmDialog({
      title: t('remote.pair.approveNTitle', { n }),
      message: t('remote.pair.approveNMessage', {
        n,
        names: namesOf(
          list.map((c) => t('remote.pair.deviceFor', { device: c.claim!.deviceName, key: c.claim!.fingerprint, user: c.user })),
        ),
      }),
      confirm: t('remote.pair.approveNConfirm', { n }),
    });
    if (!ok) return;
    setBusy('*');
    await eachAccess(list, (c) => approvePairCode(c.id), { onError, onChanged });
    setBusy(undefined);
  };

  /** Rejects several claimed codes, or withdraws several open ones, after
   * one question that says how many and names them. */
  const endMany = async (list: readonly PairCodeView[], how: 'reject' | 'withdraw') => {
    if (busy || !list.length) return;
    const n = list.length;
    const names = namesOf(list.map((c) => (c.claim ? c.claim.deviceName : t('remote.pair.codeFor', { user: c.user }))));
    const ok = await confirmDialog({
      title: t(how === 'reject' ? 'remote.pair.rejectNTitle' : 'remote.code.withdrawNTitle', { n }),
      message: t(how === 'reject' ? 'remote.pair.rejectNMessage' : 'remote.code.withdrawNMessage', { n, names }),
      confirm: t(how === 'reject' ? 'remote.pair.rejectNConfirm' : 'remote.code.withdrawNConfirm', { n }),
      danger: true,
    });
    if (!ok) return;
    setBusy('*');
    await eachAccess(list, (c) => cancelPairCode(c.id), { onError, onChanged });
    setBusy(undefined);
  };
  /** Ends one code at once (as its row's button did), several after a question. */
  const end = (list: readonly PairCodeView[], how: 'reject' | 'withdraw') =>
    list.length === 1 ? void run(list[0]!.id, () => cancelPairCode(list[0]!.id)) : void endMany(list, how);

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
    const prints = list.filter((x) => x.claim).map((x) => x.claim!.fingerprint);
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
    <AccessTable<PairCodeView, 'state' | 'user' | 'class' | 'issuedBy' | 'device' | 'expires'>
      id="codes"
      label={t('remote.pairing.codes')}
      view={view}
      filterLabel={t('remote.code.filter')}
      getKey={(c) => c.id}
      textValue={(c) => c.claim?.deviceName ?? c.user}
      onDelete={({ items: list }) => {
        if (claimedOf(list).length) void endMany(claimedOf(list), 'reject');
        else void endMany(openOf(list), 'withdraw');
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
          key: 'user',
          header: t('devices.col.user'),
          sortable: true,
          width: 'minmax(0, 0.8fr)',
          cell: (c) => <span className="remote-mono ellipsis">{c.user}</span>,
        },
        {
          key: 'class',
          header: t('devices.col.class'),
          sortable: true,
          width: 'minmax(0, 0.7fr)',
          cell: (c) => deviceClassLabel(c.deviceClass),
        },
        {
          key: 'issuedBy',
          header: t('remote.code.issuedBy'),
          sortable: true,
          width: 'minmax(0, 0.8fr)',
          cell: (c) => <span className="remote-mono ellipsis">{c.issuedBy}</span>,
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
          cell: (c) => (isLiveCode(c.state) ? formatCountdown(until(c) - now) : '—'),
        },
        {
          key: 'decide',
          header: t('access.actions'),
          width: 'max-content',
          cell: (c) =>
            c.state === PairCodeState.Claimed && c.claim ? (
              <div className="access-actions">
                {/* Granting a device a user's access asks first, naming both. */}
                <TableButton primary action="approve" label={t('remote.pair.approve')} reason={reason} onPress={() => void approve(c)} />
                <TableButton
                  danger
                  action="reject"
                  label={t('remote.pair.reject')}
                  reason={reason}
                  onPress={() => void run(c.id, () => cancelPairCode(c.id))}
                />
              </div>
            ) : null,
        },
      ]}
    />
  );
}
