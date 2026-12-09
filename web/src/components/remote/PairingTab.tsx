// Settings › Remote Access › Pairing (docs/features/46): how unknown
// devices may ask to pair (one-time codes, requests over SSH), the codes
// open now, every administrator's, and the requests waiting for a
// decision. Codes are selected together (table.tsx): the bar and a row's
// menu approve, reject or withdraw several after one question.
import { confirmDialog } from '../../dialog';
import { openMenu, type MenuEntry } from '../../contextMenu';
import { copyWithFeedback, Switch, useSelection } from '../../ui';
import { useMemo, useState } from 'react';
import { Check, Copy, Plus, X } from 'lucide-react';
import { accessErrorText, type AccessAdminSnapshot } from '../../accessApi';
import { t, type MessageKey } from '../../i18n';
import { setSetting, useSettings } from '../../settings';
import { deviceClassLabel, formatCountdown } from './labels';
import { PendingRequests } from './PendingRequests';
import { eachAccess, namesOf, SelectableTable, selectableRow } from './table';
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
  disabled,
}: {
  setting: RemoteSetting;
  fallback: boolean;
  label: string;
  desc: string;
  disabled?: boolean;
}) {
  const state = useSettings((s) => s.values[setting]);
  const on = typeof state?.value === 'boolean' ? state.value : fallback;
  const [error, setError] = useState<string>();
  return (
    <div className="setting" data-key={setting}>
      <div className="setting-head">
        <span className="setting-title">{label}</span>
        <span className="spacer" />
        <Switch
          checked={on}
          aria-label={label}
          disabled={disabled || state?.locked === true}
          onChange={(next) => void setSetting(setting, next).then(setError)}
        />
      </div>
      <div className="setting-desc">{desc}</div>
      {error && <div className="error small">{error}</div>}
    </div>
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
          disabled={status !== undefined && !status.ssh.supported}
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
      {codes && <CodesTable codes={codes.codes} onError={onError} onChanged={onChanged} />}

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

function CodesTable({
  codes,
  onError,
  onChanged,
}: {
  codes: readonly PairCodeView[];
  onError(msg: string | undefined): void;
  onChanged(): void;
}) {
  const now = useNow(codes.some((c) => isLiveCode(c.state)));
  const [busy, setBusy] = useState<string>();
  const run = async (id: string, op: () => ReturnType<typeof cancelPairCode>) => {
    if (busy) return;
    setBusy(id);
    const res = await op();
    setBusy(undefined);
    onError(res.ok ? undefined : accessErrorText(res.error));
    if (res.ok) onChanged();
  };
  const idsKey = codes.map((c) => c.id).join('\n');
  const ids = useMemo(() => (idsKey ? idsKey.split('\n') : []), [idsKey]);
  const codesOf = (picked: readonly string[]) => codes.filter((c) => picked.includes(c.id));
  // What a code can still have done to it: a claimed one approved or
  // rejected, an open one withdrawn.
  const claimedOf = (list: readonly PairCodeView[]) => list.filter((c) => c.state === PairCodeState.Claimed && c.claim);
  const openOf = (list: readonly PairCodeView[]) =>
    list.filter((c) => isLiveCode(c.state) && !(c.state === PairCodeState.Claimed && c.claim));
  const sel = useSelection({
    ids,
    selectOnClick: true,
    onDelete: (picked) => {
      const list = codesOf(picked);
      if (claimedOf(list).length) void endMany(claimedOf(list), 'reject');
      else void endMany(openOf(list), 'withdraw');
    },
  });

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
  const approveMany = async (list: PairCodeView[]) => {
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
  const endMany = async (list: PairCodeView[], how: 'reject' | 'withdraw') => {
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

  /** A code's menu; on a code of several selected, the menu of them all. */
  const codeMenu = (c: PairCodeView): MenuEntry[] => {
    const picked = sel.menu(c.id);
    const list = picked.length > 1 ? codesOf(picked) : [c];
    const claimed = claimedOf(list);
    const open = openOf(list);
    const out: MenuEntry[] = [];
    if (claimed.length)
      out.push(
        {
          label: claimed.length > 1 ? t('remote.pair.approveN', { n: claimed.length }) : t('remote.pair.approve'),
          icon: <Check />,
          disabled: busy !== undefined,
          run: () => void approveMany(claimed),
        },
        {
          label: claimed.length > 1 ? t('remote.pair.rejectN', { n: claimed.length }) : t('remote.pair.reject'),
          icon: <X />,
          danger: true,
          disabled: busy !== undefined,
          run: () =>
            claimed.length > 1 ? void endMany(claimed, 'reject') : void run(claimed[0]!.id, () => cancelPairCode(claimed[0]!.id)),
        },
      );
    if (open.length)
      out.push({
        label: open.length > 1 ? t('remote.code.withdrawN', { n: open.length }) : t('remote.code.cancel'),
        icon: <X />,
        danger: true,
        disabled: busy !== undefined,
        run: () => (open.length > 1 ? void endMany(open, 'withdraw') : void run(open[0]!.id, () => cancelPairCode(open[0]!.id))),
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

  if (codes.length === 0) return <p className="muted small">{t('remote.pairing.codesEmpty')}</p>;
  const picked = codesOf(sel.selected);
  const pickedClaimed = claimedOf(picked);
  const pickedOpen = openOf(picked);
  return (
    <SelectableTable
      sel={sel}
      actions={
        <>
          {pickedClaimed.length > 0 && (
            <>
              <button type="button" className="sm primary" disabled={busy !== undefined} onClick={() => void approveMany(pickedClaimed)}>
                {pickedClaimed.length > 1 ? t('remote.pair.approveN', { n: pickedClaimed.length }) : t('remote.pair.approve')}
              </button>
              <button
                type="button"
                className="sm danger"
                disabled={busy !== undefined}
                onClick={() => void endMany(pickedClaimed, 'reject')}
              >
                {pickedClaimed.length > 1 ? t('remote.pair.rejectN', { n: pickedClaimed.length }) : t('remote.pair.reject')}
              </button>
            </>
          )}
          {pickedOpen.length > 0 && (
            <button type="button" className="sm danger" disabled={busy !== undefined} onClick={() => void endMany(pickedOpen, 'withdraw')}>
              {pickedOpen.length > 1 ? t('remote.code.withdrawN', { n: pickedOpen.length }) : t('remote.code.cancel')}
            </button>
          )}
        </>
      }
    >
      <table className="access-table" data-table="codes" role="grid" aria-multiselectable>
        <thead>
          <tr>
            <th>{t('remote.code.state')}</th>
            <th>{t('devices.col.user')}</th>
            <th>{t('devices.col.class')}</th>
            <th>{t('remote.code.issuedBy')}</th>
            <th>{t('remote.code.device')}</th>
            <th>{t('access.pairing.expires')}</th>
            <th>{t('access.actions')}</th>
          </tr>
        </thead>
        <tbody>
          {codes.map((c) => {
            const claimed = c.state === PairCodeState.Claimed && c.claim;
            const until = claimed ? c.claim!.decideBy : c.expiresAt;
            return (
              <tr
                key={c.id}
                data-pair-code-row={c.id}
                data-state={c.state}
                {...selectableRow(sel, c.id)}
                onContextMenu={(e) => openMenu(e, codeMenu(c))}
              >
                <td>
                  <span className={`access-badge remote-state-${c.state}`}>{t(`remote.code.state.${c.state}` as MessageKey)}</span>
                </td>
                <td className="remote-mono">{c.user}</td>
                <td>{deviceClassLabel(c.deviceClass)}</td>
                <td className="remote-mono">{c.issuedBy}</td>
                <td>
                  {c.claim ? (
                    <>
                      {c.claim.deviceName}
                      <div className="muted small remote-mono" title={t('remote.pair.fingerprint')}>
                        {c.claim.fingerprint}
                      </div>
                    </>
                  ) : (
                    <span className="muted">—</span>
                  )}
                </td>
                <td>{isLiveCode(c.state) ? formatCountdown(until - now) : '—'}</td>
                <td>
                  <div className="access-actions">
                    {claimed && (
                      <button
                        type="button"
                        className="sm primary"
                        data-action="approve"
                        disabled={busy !== undefined}
                        // Granting a device a user's access asks first, naming both.
                        onClick={() => void approve(c)}
                      >
                        {t('remote.pair.approve')}
                      </button>
                    )}
                    {isLiveCode(c.state) && (
                      <button
                        type="button"
                        className="sm danger"
                        data-action="cancel"
                        disabled={busy !== undefined}
                        onClick={() => void run(c.id, () => cancelPairCode(c.id))}
                      >
                        {claimed ? t('remote.pair.reject') : t('remote.code.cancel')}
                      </button>
                    )}
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </SelectableTable>
  );
}
