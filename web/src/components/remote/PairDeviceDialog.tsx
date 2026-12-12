// Pairing a device with a one-time code or Cloud QR session
// (docs/features/46-remote-mode.md): the administrator chooses the user and
// device class; for direct pairing the hub issues a code
// (POST /api/access/pair-codes) shown here with its pairing offer's text
// (`<slug>-pair:…`) as a QR code and to copy, followed live on /ws; for
// mobile devices when Cloud is published the hub opens a Cloud QR pairing
// session (POST /api/remote/cloud/pair), polls GET /api/remote/cloud/pair/:sid
// every 1500ms, shows the claimed device's name and key fingerprint, and
// confirms via POST /api/remote/cloud/pair/:sid/confirm.
//
// Approving lets a device in (a question about security,
// docs/features/52-ui-components.md#guards): when a claim arrives the
// keyboard goes to the claim (its device and fingerprint to compare), never
// to Approve, so Enter alone lets no device in. A button that cannot act
// says why in its tooltip.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { CheckCircle2, XCircle } from 'lucide-react';
import { Dialog, disabledTriggerProps, Segmented, Select, Tooltip, type DisabledReason } from '../../ui';
import { subscribeAccessChanges, useAccess, type DeviceClass, type Level } from '../../access';
import { accessErrorText, createAccessUser, type AccessGrant, type AccessUser } from '../../accessApi';
import { confirmDialog } from '../../dialog';
import { t, type MessageKey } from '../../i18n';
import { startVisiblePolling } from '../../lib/scheduler';
import { setSetting } from '../../settings';
import { CopyButton } from './CopyButton';
import { deviceClassLabel, formatCountdown, levelLabel } from './labels';
import { QrCode } from './QrCode';
import { Callout, useNow } from './ui';
import {
  approvePairCode,
  cancelPairCode,
  CloudPairState,
  confirmCloudPair,
  fetchCloudPair,
  fetchPairCode,
  formatPairingCode,
  isLiveCode,
  issuePairCode,
  OWNER_USER,
  PairCodeError,
  PairCodeState,
  RemoteSetting,
  startCloudPair,
  type CloudPairConfirmed,
  type CloudPairCreated,
  type CloudPairStatus,
  type IssuedPairCode,
  type PairCodeView,
  type RemoteStatus,
} from './remoteApi';

const LEVELS: readonly Level[] = ['view', 'operate', 'admin'];
const DEVICE_CLASSES: readonly DeviceClass[] = ['desktop', 'mobile'];
const MobileMethod = { Cloud: 'cloud', Wss: 'wss' } as const;
type MobileMethod = (typeof MobileMethod)[keyof typeof MobileMethod];
const MOBILE_METHODS: readonly MobileMethod[] = [MobileMethod.Cloud, MobileMethod.Wss];
const CLOUD_PAIR_POLL_MS = 1500;
/** The user select's item that creates a user. */
const NEW_USER = '\0new';

/** Where the dialog sends the administrator: the Publishing tab, or the grants. */
export const PairTarget = { Publishing: 'publishing', Grants: 'grants' } as const;
export type PairTarget = (typeof PairTarget)[keyof typeof PairTarget];

/** Whether Cloud publishing is active and ready to pair mobile devices. */
export function isCloudPublished(status: RemoteStatus | undefined): boolean {
  const c = status?.cloud;
  return Boolean(c && c.signedIn && c.publish && c.published);
}

/** Whether a trusted (non-self-signed) direct WSS endpoint is listening. */
function isTrustedWss(status: RemoteStatus | undefined): boolean {
  return Boolean(status?.wss.listening && !status.wss.selfSigned);
}

/** A user's level on every resource: the highest of their default level
 * and the grants on `*` of them and of every user; whether grants on tags
 * give them more somewhere. */
export function userLevel(
  uid: string,
  users: readonly AccessUser[],
  grants: readonly AccessGrant[],
): { level: Level | null; tagged: boolean } {
  const u = users.find((x) => x.id === uid);
  if (u?.disabled) return { level: null, tagged: false };
  let level = u?.defaultLevel ?? null;
  let tagged = false;
  for (const g of grants) {
    if (g.subject !== uid && g.subject !== '*') continue;
    if (g.tag !== '*') tagged = true;
    else if (!level || LEVELS.indexOf(g.level) > LEVELS.indexOf(level)) level = g.level;
  }
  return { level, tagged };
}

/** Whether the default grant (`*` admin on `*`) makes every user an administrator. */
export const defaultAdminGrant = (grants: readonly AccessGrant[]): boolean =>
  grants.some((g) => g.subject === '*' && g.tag === '*' && g.level === 'admin');

/** What may keep a device of a class from pairing, from the hub's status. */
const Problem = { NotPublished: 'notPublished', MobileNoWss: 'mobileNoWss', MobileSelfSigned: 'mobileSelfSigned' } as const;
type Problem = (typeof Problem)[keyof typeof Problem];

/** The problems by which no endpoint fits the class: the hub would refuse a
 * code (remote_not_published), so none is asked for. A self-signed
 * certificate only warns: an advertised URL (a proxy's) or a certificate
 * the phone was made to trust may still reach it. */
const NO_ENDPOINT: ReadonlySet<Problem> = new Set<Problem>([Problem.NotPublished, Problem.MobileNoWss]);

function endpointProblem(status: RemoteStatus | undefined, cls: DeviceClass): Problem | undefined {
  if (!status) return undefined;
  const ssh = status.ssh.enabled && status.ssh.listening;
  const wss = status.wss.listening;
  const cloud = isCloudPublished(status);
  if (cls === 'mobile') {
    if (cloud) return undefined;
    if (!ssh && !wss) return Problem.NotPublished;
    if (!wss) return Problem.MobileNoWss;
    if (status.wss.selfSigned) return Problem.MobileSelfSigned;
    return undefined;
  }
  if (!ssh && !wss) return Problem.NotPublished;
  return undefined;
}

/** A button of the dialog's foot that may not act now, saying why. */
function FootButton({
  reason,
  className,
  onPress,
  children,
  ...data
}: {
  reason?: DisabledReason;
  className?: string;
  onPress(): void;
  children: ReactNode;
} & Record<`data-${string}`, string>) {
  return (
    <Tooltip disabledReason={reason}>
      <button type="button" className={className} {...data} onClick={onPress} {...disabledTriggerProps(reason)}>
        {children}
      </button>
    </Tooltip>
  );
}

/** The keyboard goes to a claim as it arrives (see the header). */
function useClaimFocus(claimed: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (claimed) ref.current?.focus({ preventScroll: true });
  }, [claimed]);
  return ref;
}

/** An issued code and the hub's clock: its time minus ours when it was issued. */
interface Shown {
  issued: IssuedPairCode;
  code: PairCodeView;
  skew: number;
}

/** An open Cloud QR pairing session created by POST /api/remote/cloud/pair. */
interface CloudShown {
  created: CloudPairCreated;
  user: string;
  deviceClass: DeviceClass;
  level: Level | null;
  defaultGrant: boolean;
  status: CloudPairStatus;
  confirmed?: CloudPairConfirmed;
}

export function PairDeviceDialog({
  status,
  users,
  grants,
  onClose,
  onGo,
  onChanged,
}: {
  status: RemoteStatus | undefined;
  users: readonly AccessUser[];
  grants: readonly AccessGrant[];
  onClose(): void;
  /** Closes the dialog and shows a place of the page. */
  onGo(target: PairTarget): void;
  /** Something the page shows changed (a user was created or a Cloud device was paired). */
  onChanged(): void;
}) {
  const [shown, setShown] = useState<Shown>();
  const [cloudShown, setCloudShown] = useState<CloudShown>();
  // A code that may still be claimed is withdrawn when the dialog goes away.
  const live = useRef<string | undefined>(undefined);
  const liveId = shown && isLiveCode(shown.code.state) ? shown.code.id : undefined;
  useEffect(() => {
    live.current = liveId;
  }, [liveId]);
  useEffect(
    () => () => {
      if (live.current) void cancelPairCode(live.current);
    },
    [],
  );
  // A code a device has claimed waits for an approval here: closing would
  // withdraw it, so it asks first (the Pairing tab lists it meanwhile).
  const claimed = shown?.code.state === PairCodeState.Claimed;
  const close = async () => {
    if (
      claimed &&
      !(await confirmDialog({
        title: t('remote.pair.closeClaimedTitle'),
        message: t('remote.pair.closeClaimed', { device: shown?.code.claim?.deviceName ?? '' }),
        confirm: t('remote.pair.closeClaimedYes'),
        danger: true,
      }))
    )
      return;
    onClose();
  };

  const updateCloud = useCallback((next: CloudPairStatus) => {
    setCloudShown((prev) => (prev && prev.created.sessionId === next.sessionId ? { ...prev, status: next } : prev));
  }, []);

  const confirmCloud = useCallback((res: CloudPairConfirmed) => {
    setCloudShown((prev) =>
      prev && prev.created.sessionId === res.session.id
        ? {
            ...prev,
            confirmed: res,
            status: {
              ...prev.status,
              status: CloudPairState.Confirmed,
              deviceName: res.device.name || prev.status.deviceName,
              deviceClass: res.device.deviceClass,
            },
          }
        : prev,
    );
  }, []);

  // The kit's dialog: a portal over the window, Tab kept in it, Escape, the
  // backdrop and Close all close it (asking first while a code waits for
  // approval), and the keyboard goes back.
  return (
    <Dialog
      title={t('remote.pair.title')}
      className="remote-pair-dialog"
      closeLabel={t('remote.pair.close')}
      data-testid="pair-dialog"
      onCancel={() => void close()}
    >
      {shown ? (
        <CodeStep
          shown={shown}
          onUpdate={(code) => setShown((s) => (s && s.code.id === code.id ? { ...s, code } : s))}
          onAnother={() => setShown(undefined)}
          onClose={onClose}
        />
      ) : cloudShown ? (
        <CloudPairStep
          shown={cloudShown}
          onUpdate={updateCloud}
          onConfirmed={confirmCloud}
          onChanged={onChanged}
          onAnother={() => setCloudShown(undefined)}
          onClose={onClose}
        />
      ) : (
        <ChooseStep
          status={status}
          users={users}
          grants={grants}
          onGo={onGo}
          onCancel={onClose}
          onChanged={onChanged}
          onIssued={(issued) => setShown({ issued, code: issued.code, skew: issued.code.createdAt - Date.now() })}
          onCloudIssued={(created, user, level, defaultGrant) =>
            setCloudShown({
              created,
              user,
              deviceClass: 'mobile',
              level,
              defaultGrant,
              status: { sessionId: created.sessionId, status: CloudPairState.Open, expiresAt: created.expiresAt },
            })
          }
        />
      )}
    </Dialog>
  );
}

function ChooseStep({
  status,
  users,
  grants,
  onGo,
  onCancel,
  onChanged,
  onIssued,
  onCloudIssued,
}: {
  status: RemoteStatus | undefined;
  users: readonly AccessUser[];
  grants: readonly AccessGrant[];
  onGo(target: PairTarget): void;
  onCancel(): void;
  onChanged(): void;
  onIssued(issued: IssuedPairCode): void;
  onCloudIssued(created: CloudPairCreated, user: string, level: Level | null, defaultGrant: boolean): void;
}) {
  const me = useAccess((s) => s.capabilities?.user);
  const active = useMemo(() => users.filter((u) => !u.disabled), [users]);
  const [user, setUser] = useState(() => (me && active.some((u) => u.id === me) ? me : OWNER_USER));
  // The active users, owner (which the hub creates if need be) and one just made.
  const choices = useMemo(
    () => [...new Set([...active.map((u) => u.id), OWNER_USER, ...(user === NEW_USER ? [] : [user])])],
    [active, user],
  );
  const [newId, setNewId] = useState('');
  const [newName, setNewName] = useState('');
  const [cls, setCls] = useState<DeviceClass>('desktop');
  const [mobileMethod, setMobileMethod] = useState<MobileMethod>(MobileMethod.Cloud);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [saveError, setSaveError] = useState<string>();
  const [codesOn, setCodesOn] = useState(false);

  const creating = user === NEW_USER;
  const target = creating ? newId.trim() : user;
  const { level, tagged } = userLevel(target, users, grants);
  const cloudReady = isCloudPublished(status);
  const wssTrusted = isTrustedWss(status);
  const showMobileMethod = cls === 'mobile' && cloudReady && wssTrusted;
  const useCloud = cls === 'mobile' && cloudReady && (!wssTrusted || mobileMethod === MobileMethod.Cloud);
  const problem = endpointProblem(status, cls);
  const blocked = problem !== undefined && NO_ENDPOINT.has(problem);
  const codesOff = !useCloud && status !== undefined && !status.pairing.code && !codesOn;

  const issue = async () => {
    if (!target || busy || blocked) return;
    setBusy(true);
    setError(undefined);
    if (creating) {
      const made = await createAccessUser({ id: target, name: newName.trim() || undefined });
      if (!made.ok) {
        setBusy(false);
        setError(made.error);
        return;
      }
      // Made: chosen from the list from now on, so trying again does not make it twice.
      setUser(target);
      onChanged();
    }
    if (useCloud) {
      const res = await startCloudPair(target, 'mobile');
      setBusy(false);
      if (res.ok) onCloudIssued(res.data, target, level, defaultAdminGrant(grants));
      else setError(res.error);
      return;
    }
    const res = await issuePairCode(target, cls);
    setBusy(false);
    if (res.ok) onIssued(res.data);
    else setError(res.error);
  };

  const turnOnCodes = async () => {
    const e = await setSetting(RemoteSetting.PairingCode, true);
    setSaveError(e);
    setCodesOn(!e);
  };

  const toPublishing = (
    <button type="button" className="link" onClick={() => onGo(PairTarget.Publishing)}>
      {t('remote.pair.openPublishing')}
    </button>
  );

  return (
    <>
      <div className="dialog-body form remote-pair-choose">
        <label>
          <span>{t('remote.pair.user')}</span>
          <Select
            items={[
              ...choices.map((id) => {
                const u = active.find((x) => x.id === id);
                // The user's name, its id beside it when they differ.
                return u
                  ? { value: id, label: u.name || u.id, ...(u.name && u.name !== u.id ? { description: u.id } : {}) }
                  : { value: id, label: id === OWNER_USER ? t('remote.pair.ownerNew', { id }) : id };
              }),
              { value: NEW_USER, label: t('remote.pair.newUser') },
            ]}
            value={user}
            aria-label={t('remote.pair.user')}
            onChange={setUser}
          />
        </label>
        {creating && (
          <div className="remote-inline">
            <label>
              <span>{t('access.users.id')}</span>
              <input
                value={newId}
                placeholder={t('access.users.idPlaceholder')}
                aria-label={t('access.users.id')}
                onChange={(e) => setNewId(e.target.value)}
              />
            </label>
            <label>
              <span>{t('access.users.name')}</span>
              <input
                value={newName}
                placeholder={t('access.users.namePlaceholder')}
                aria-label={t('access.users.name')}
                onChange={(e) => setNewName(e.target.value)}
              />
            </label>
          </div>
        )}
        <div className="remote-row">
          <span className="remote-label">{t('remote.pair.class')}</span>
          <Segmented<DeviceClass>
            size="sm"
            options={DEVICE_CLASSES.map((c) => ({ value: c, label: deviceClassLabel(c) }))}
            value={cls}
            aria-label={t('remote.pair.class')}
            onChange={setCls}
          />
        </div>
        {showMobileMethod && (
          <div className="remote-row" data-testid="pair-mobile-method">
            <span className="remote-label">{t('remote.pair.method')}</span>
            <Segmented<MobileMethod>
              size="sm"
              options={MOBILE_METHODS.map((m) => ({ value: m, label: t(`remote.pair.method.${m}` as MessageKey) }))}
              value={mobileMethod}
              aria-label={t('remote.pair.method')}
              onChange={setMobileMethod}
            />
          </div>
        )}
        {target && (
          <p className="setting-desc" data-testid="pair-level">
            {t(tagged ? 'remote.pair.levelTagged' : 'remote.pair.level', { level: levelLabel(level) })}
          </p>
        )}
        {defaultAdminGrant(grants) && (
          <Callout kind="warning">
            {t('remote.pair.defaultGrant')}{' '}
            <button type="button" className="link" onClick={() => onGo(PairTarget.Grants)}>
              {t('remote.pair.toGrants')}
            </button>
          </Callout>
        )}
        {useCloud && status?.cloud && !status.cloud.rtcAvailable && <Callout kind="warning">{t('remote.cloud.rtcUnavailable')}</Callout>}
        {problem && !(problem === Problem.NotPublished && error === PairCodeError.NotPublished) && (
          <Callout kind="warning">
            {problem === Problem.NotPublished ? t('error.remote_not_published') : t(`remote.pair.${problem}` as MessageKey)} {toPublishing}
          </Callout>
        )}
        {codesOff && (
          <Callout kind="warning">
            {t('remote.pair.codesOff')}{' '}
            <button type="button" className="link" onClick={() => void turnOnCodes()}>
              {t('remote.pair.turnOn')}
            </button>
            {saveError && <div className="error small">{saveError}</div>}
          </Callout>
        )}
        {error && (
          <Callout kind="error">
            <span data-error={error}>{accessErrorText(error)}</span> {error === PairCodeError.NotPublished && toPublishing}
          </Callout>
        )}
      </div>
      <div className="dialog-actions">
        <button type="button" onClick={onCancel}>
          {t('dialog.cancel')}
        </button>
        <FootButton
          className="primary"
          data-action="issue"
          reason={
            busy
              ? 'running'
              : !target
                ? { text: t('remote.pair.userFirst') }
                : blocked
                  ? { text: problem === Problem.NotPublished ? t('error.remote_not_published') : t(`remote.pair.${problem}` as MessageKey) }
                  : undefined
          }
          onPress={() => void issue()}
        >
          {t(useCloud ? 'remote.pair.issueCloud' : 'remote.pair.issue')}
        </FootButton>
      </div>
    </>
  );
}

function CodeStep({
  shown,
  onUpdate,
  onAnother,
  onClose,
}: {
  shown: Shown;
  onUpdate(code: PairCodeView): void;
  onAnother(): void;
  onClose(): void;
}) {
  const { issued, code, skew } = shown;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const now = useNow(isLiveCode(code.state)) + skew;

  // The code as the hub has it now, on each change of pairing codes.
  const refresh = async () => {
    const res = await fetchPairCode(code.id);
    if (res.ok) onUpdate(res.data.code);
  };
  const latest = useRef(refresh);
  useEffect(() => {
    latest.current = refresh;
  });
  useEffect(
    () =>
      subscribeAccessChanges((ev) => {
        if (!ev.kind || ev.kind === 'pair_code' || ev.kind === 'reload') void latest.current();
      }),
    [],
  );

  // Past its time on our clock: ask the hub, which expires it.
  const lapsed =
    code.state === PairCodeState.Waiting
      ? now >= code.expiresAt
      : code.state === PairCodeState.Claimed && !!code.claim && now >= code.claim.decideBy;
  useEffect(() => {
    if (lapsed) void latest.current();
  }, [lapsed]);

  const decide = async (approve: boolean) => {
    setBusy(true);
    setError(undefined);
    const res = approve ? await approvePairCode(code.id) : await cancelPairCode(code.id);
    setBusy(false);
    if (!res.ok) {
      setError(res.error);
      return;
    }
    if (!approve) onUpdate({ ...code, state: code.state === PairCodeState.Claimed ? PairCodeState.Rejected : PairCodeState.Cancelled });
    await refresh();
  };

  const level = issued.level !== undefined ? issued.level : null;
  const claimRef = useClaimFocus(code.state === PairCodeState.Claimed && !lapsed);
  const head = (
    <p className="setting-desc remote-pair-for">
      {t('remote.pair.for', { user: code.user, cls: deviceClassLabel(code.deviceClass) })}
      {issued.level !== undefined && ` · ${levelLabel(level)}`}
    </p>
  );

  let body: ReactNode;
  if (code.state === PairCodeState.Waiting && !lapsed) {
    const formatted = formatPairingCode(issued.secret);
    body = (
      <div className="remote-pair-code">
        <p>{t('remote.pair.enterCode', { user: code.user })}</p>
        <div className="remote-pair-secret">
          <code data-testid="pair-code">{formatted}</code>
          <CopyButton text={formatted} label={t('remote.pair.copyCode')} />
        </div>
        <QrCode text={issued.offer} label={t('remote.pair.qr')} />
        <div className="remote-inline">
          <CopyButton text={issued.offer} label={t('remote.pair.copyOffer')} withText />
          <span className="muted small" data-testid="pair-countdown">
            {t('remote.pair.expiresIn', { time: formatCountdown(code.expiresAt - now) })}
          </span>
        </div>
        <p className="muted small">{t('remote.pair.waiting')}</p>
      </div>
    );
  } else if (code.state === PairCodeState.Claimed && code.claim && !lapsed) {
    const c = code.claim;
    body = (
      <div
        ref={claimRef}
        className="remote-pair-claim"
        data-testid="pair-claim"
        tabIndex={-1}
        role="group"
        aria-label={t('remote.pair.claimed', { device: c.deviceName })}
      >
        <p>
          <strong>{t('remote.pair.claimed', { device: c.deviceName })}</strong>
        </p>
        <Callout kind="warning">{t('remote.pair.compare')}</Callout>
        <div className="remote-fields">
          <span className="remote-label">{t('remote.pair.fingerprint')}</span>
          <code className="remote-fingerprint" data-testid="pair-fingerprint">
            {c.fingerprint}
          </code>
          <span className="remote-label">{t('remote.pair.transport')}</span>
          <span>{t(`remote.pair.transport.${c.transport}` as MessageKey)}</span>
          {c.remote && (
            <>
              <span className="remote-label">{t('remote.pair.remote')}</span>
              <span className="remote-mono">{c.remote}</span>
            </>
          )}
        </div>
        <span className="muted small">{t('remote.pair.decideIn', { time: formatCountdown(c.decideBy - now) })}</span>
      </div>
    );
  } else {
    const state = lapsed ? PairCodeState.Expired : code.state;
    const ok = state === PairCodeState.Approved;
    body = (
      <div className={`remote-pair-result ${ok ? 'ok' : ''}`} data-testid="pair-result" data-state={state}>
        {ok ? <CheckCircle2 aria-hidden /> : <XCircle aria-hidden />}
        <span>{t(`remote.pair.result.${state}` as MessageKey, { device: code.claim?.deviceName ?? '', user: code.user })}</span>
      </div>
    );
  }

  const claimed = code.state === PairCodeState.Claimed && !lapsed;
  const final = !isLiveCode(code.state) || lapsed;
  return (
    <>
      <div className="dialog-body remote-pair-step">
        {head}
        {issued.defaultGrant && <Callout kind="warning">{t('remote.pair.defaultGrant')}</Callout>}
        {body}
        {error && <Callout kind="error">{accessErrorText(error)}</Callout>}
      </div>
      <div className="dialog-actions">
        {final ? (
          <>
            <button type="button" onClick={onAnother}>
              {t('remote.pair.another')}
            </button>
            <button type="button" className="primary" onClick={onClose}>
              {t('remote.pair.done')}
            </button>
          </>
        ) : claimed ? (
          <>
            <FootButton className="danger" data-action="reject" reason={busy ? 'running' : undefined} onPress={() => void decide(false)}>
              {t('remote.pair.reject')}
            </FootButton>
            <FootButton className="primary" data-action="approve" reason={busy ? 'running' : undefined} onPress={() => void decide(true)}>
              {t('remote.pair.approve')}
            </FootButton>
          </>
        ) : (
          <button type="button" onClick={onClose}>
            {t('dialog.cancel')}
          </button>
        )}
      </div>
    </>
  );
}

function CloudPairStep({
  shown,
  onUpdate,
  onConfirmed,
  onChanged,
  onAnother,
  onClose,
}: {
  shown: CloudShown;
  onUpdate(status: CloudPairStatus): void;
  onConfirmed(res: CloudPairConfirmed): void;
  onChanged(): void;
  onAnother(): void;
  onClose(): void;
}) {
  const { created, user, deviceClass, level, defaultGrant, status, confirmed } = shown;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const confirmingRef = useRef(false);
  const notifiedRef = useRef(false);
  const onChangedRef = useRef(onChanged);
  useEffect(() => {
    onChangedRef.current = onChanged;
  }, [onChanged]);
  const notifyConfirmed = useCallback(() => {
    if (!notifiedRef.current) {
      notifiedRef.current = true;
      onChangedRef.current();
    }
  }, []);

  const isPending = !confirmed && (status.status === CloudPairState.Open || status.status === CloudPairState.Claimed);
  const now = useNow(isPending);
  const lapsed = isPending && now >= status.expiresAt;
  const live = isPending && !lapsed;

  useEffect(() => {
    if (!live) return;
    let active = true;
    let inFlight = false;
    const poll = async () => {
      if (!active || inFlight || confirmingRef.current) return;
      inFlight = true;
      try {
        const res = await fetchCloudPair(created.sessionId);
        if (!active) return;
        if (res.ok) {
          setError(undefined);
          onUpdate(res.data);
          if (res.data.status === CloudPairState.Confirmed) notifyConfirmed();
        } else {
          setError(res.error);
        }
      } finally {
        inFlight = false;
      }
    };
    // The session was just created (status Open); wait CLOUD_PAIR_POLL_MS for
    // the first poll while visible, and poll at once when returning from hidden.
    const stop = startVisiblePolling(CLOUD_PAIR_POLL_MS, poll, {
      maxBackoffMs: CLOUD_PAIR_POLL_MS,
      immediate: false,
      runOnShow: true,
    });
    return () => {
      active = false;
      stop();
    };
  }, [live, created.sessionId, onUpdate, notifyConfirmed]);

  const approve = async () => {
    if (busy || confirmingRef.current) return;
    confirmingRef.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const res = await confirmCloudPair(created.sessionId, {
        user,
        deviceClass,
        expectedDevicePubkey: status.devicePubkey,
      });
      if (res.ok) {
        onConfirmed(res.data);
        notifyConfirmed();
      } else {
        setError(res.error);
      }
    } finally {
      confirmingRef.current = false;
      setBusy(false);
    }
  };

  const head = (
    <p className="setting-desc remote-pair-for">
      {t('remote.pair.for', { user, cls: deviceClassLabel(deviceClass) })}
      {` · ${levelLabel(level)}`}
    </p>
  );

  const claimed = status.status === CloudPairState.Claimed && !lapsed && !confirmed;
  const classMismatch = claimed && Boolean(status.deviceClass && status.deviceClass !== deviceClass);
  const claimRef = useClaimFocus(claimed);
  const final = !live;
  let body: ReactNode;
  if (status.status === CloudPairState.Open && !lapsed && !confirmed) {
    body = (
      <div className="remote-pair-code" data-testid="cloud-pair-qr">
        <p>{t('remote.pair.cloud.scan', { user })}</p>
        <QrCode text={created.qrText} label={t('remote.pair.cloud.qr')} />
        <div className="remote-inline">
          <CopyButton text={created.qrText} label={t('remote.pair.cloud.copyPayload')} withText />
          <span className="muted small" data-testid="cloud-pair-countdown">
            {t('remote.pair.expiresIn', { time: formatCountdown(status.expiresAt - now) })}
          </span>
        </div>
        <p className="muted small">{t('remote.pair.waiting')}</p>
      </div>
    );
  } else if (claimed) {
    const deviceLabel = status.deviceName || t('remote.pair.cloud.unknownDevice');
    body = (
      <div
        ref={claimRef}
        className="remote-pair-claim"
        data-testid="cloud-pair-claim"
        tabIndex={-1}
        role="group"
        aria-label={t('remote.pair.cloud.claimed', { device: deviceLabel })}
      >
        <p>
          <strong>{t('remote.pair.cloud.claimed', { device: deviceLabel })}</strong>
        </p>
        {classMismatch ? (
          <Callout kind="warning">
            <span data-testid="cloud-pair-class-mismatch">
              {t('remote.pair.cloud.classMismatch', {
                claimed: deviceClassLabel(status.deviceClass!),
                expected: deviceClassLabel(deviceClass),
              })}
            </span>
          </Callout>
        ) : (
          <Callout kind="warning">{t('remote.pair.compare')}</Callout>
        )}
        <div className="remote-fields">
          <span className="remote-label">{t('remote.pair.fingerprint')}</span>
          <code className="remote-fingerprint" data-testid="cloud-pair-fingerprint">
            {status.fingerprint ?? '—'}
          </code>
          <span className="remote-label">{t('remote.pair.class')}</span>
          <span data-testid="cloud-pair-device-class">{deviceClassLabel(status.deviceClass ?? deviceClass)}</span>
          <span className="remote-label">{t('remote.pair.transport')}</span>
          <span>{t('remote.pair.transport.cloud')}</span>
        </div>
        <span className="muted small" data-testid="cloud-pair-countdown">
          {t('remote.pair.expiresIn', { time: formatCountdown(status.expiresAt - now) })}
        </span>
      </div>
    );
  } else {
    const finalState =
      confirmed || status.status === CloudPairState.Confirmed ? CloudPairState.Confirmed : lapsed ? CloudPairState.Expired : status.status;
    const ok = finalState === CloudPairState.Confirmed;
    const deviceLabel = confirmed?.device.name || status.deviceName || t('remote.pair.cloud.unknownDevice');
    const resultText = ok
      ? t('remote.pair.result.approved', { device: deviceLabel, user: confirmed?.device.user ?? user })
      : finalState === CloudPairState.Cancelled
        ? t('remote.pair.cloud.result.cancelled')
        : t('remote.pair.cloud.result.expired');
    body = (
      <div className={`remote-pair-result ${ok ? 'ok' : ''}`} data-testid="cloud-pair-result" data-state={finalState}>
        {ok ? <CheckCircle2 aria-hidden /> : <XCircle aria-hidden />}
        <span>{resultText}</span>
      </div>
    );
  }

  return (
    <>
      <div className="dialog-body remote-pair-step">
        {head}
        {defaultGrant && <Callout kind="warning">{t('remote.pair.defaultGrant')}</Callout>}
        {body}
        {error && <Callout kind="error">{accessErrorText(error)}</Callout>}
      </div>
      <div className="dialog-actions">
        {final ? (
          <>
            <button type="button" onClick={onAnother}>
              {t('remote.pair.another')}
            </button>
            <button type="button" className="primary" onClick={onClose}>
              {t('remote.pair.done')}
            </button>
          </>
        ) : claimed ? (
          <>
            <FootButton reason={busy ? 'running' : undefined} onPress={onClose}>
              {t('dialog.cancel')}
            </FootButton>
            <FootButton
              className="primary"
              data-action="approve"
              reason={
                busy
                  ? 'running'
                  : classMismatch
                    ? {
                        text: t('remote.pair.cloud.classMismatch', {
                          claimed: deviceClassLabel(status.deviceClass!),
                          expected: deviceClassLabel(deviceClass),
                        }),
                      }
                    : undefined
              }
              onPress={() => void approve()}
            >
              {t('remote.pair.approve')}
            </FootButton>
          </>
        ) : (
          <button type="button" onClick={onClose}>
            {t('dialog.cancel')}
          </button>
        )}
      </div>
    </>
  );
}
