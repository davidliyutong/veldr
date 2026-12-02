// Pairing a device with a one-time code (docs/features/46-remote-mode.md):
// the administrator chooses the user and the device class, the hub issues
// a code (POST /api/access/pair-codes) shown here with its pairing offer's
// text (`<slug>-pair:…`) as a QR code and to copy; a device that enters
// either waits for the administrator, who
// compares the device key's fingerprint with the one the device shows and
// approves or rejects it. The code is followed live ({t: 'access', kind:
// 'pair_code'} on /ws); closing before a decision withdraws it (DELETE).
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { CheckCircle2, X, XCircle } from 'lucide-react';
import { subscribeAccessChanges, useAccess, type DeviceClass, type Level } from '../../access';
import { accessErrorText, createAccessUser, type AccessGrant, type AccessUser } from '../../accessApi';
import { useClosable } from '../../dialogClose';
import { t, type MessageKey } from '../../i18n';
import { setSetting } from '../../settings';
import { CopyButton } from './CopyButton';
import { deviceClassLabel, formatCountdown, levelLabel } from './labels';
import { QrCode } from './QrCode';
import { Callout, useNow } from './ui';
import {
  approvePairCode,
  cancelPairCode,
  fetchPairCode,
  formatPairingCode,
  isLiveCode,
  issuePairCode,
  OWNER_USER,
  PairCodeError,
  PairCodeState,
  RemoteSetting,
  type IssuedPairCode,
  type PairCodeView,
  type RemoteStatus,
} from './remoteApi';

const LEVELS: readonly Level[] = ['view', 'operate', 'admin'];
const DEVICE_CLASSES: readonly DeviceClass[] = ['desktop', 'mobile'];
/** The user select's item that creates a user. */
const NEW_USER = '\0new';

/** Where the dialog sends the administrator: the Publishing tab, or the grants. */
export const PairTarget = { Publishing: 'publishing', Grants: 'grants' } as const;
export type PairTarget = (typeof PairTarget)[keyof typeof PairTarget];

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
  if (!ssh && !wss) return Problem.NotPublished;
  if (cls !== 'mobile') return undefined;
  if (!wss) return Problem.MobileNoWss;
  if (status.wss.selfSigned) return Problem.MobileSelfSigned;
  return undefined;
}

/** An issued code and the hub's clock: its time minus ours when it was issued. */
interface Shown {
  issued: IssuedPairCode;
  code: PairCodeView;
  skew: number;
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
  /** Something the page shows changed (a user was created). */
  onChanged(): void;
}) {
  const [shown, setShown] = useState<Shown>();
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
  useClosable(onClose);

  const title = t('remote.pair.title');
  return (
    <div className="modal-backdrop" data-float="">
      <div
        className="modal dialog remote-pair-dialog"
        role="dialog"
        aria-label={title}
        data-testid="pair-dialog"
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Escape') onClose();
        }}
      >
        <div className="modal-head">
          <span className="modal-title">{title}</span>
          <span className="spacer" />
          <button className="icon" title={t('remote.pair.close')} aria-label={t('remote.pair.close')} onClick={onClose}>
            <X />
          </button>
        </div>
        {shown ? (
          <CodeStep
            shown={shown}
            onUpdate={(code) => setShown((s) => (s && s.code.id === code.id ? { ...s, code } : s))}
            onAnother={() => setShown(undefined)}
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
          />
        )}
      </div>
    </div>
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
}: {
  status: RemoteStatus | undefined;
  users: readonly AccessUser[];
  grants: readonly AccessGrant[];
  onGo(target: PairTarget): void;
  onCancel(): void;
  onChanged(): void;
  onIssued(issued: IssuedPairCode): void;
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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [saveError, setSaveError] = useState<string>();
  const [codesOn, setCodesOn] = useState(false);

  const creating = user === NEW_USER;
  const target = creating ? newId.trim() : user;
  const { level, tagged } = userLevel(target, users, grants);
  const problem = endpointProblem(status, cls);
  const blocked = problem !== undefined && NO_ENDPOINT.has(problem);
  const codesOff = status !== undefined && !status.pairing.code && !codesOn;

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
          <select value={user} autoFocus aria-label={t('remote.pair.user')} onChange={(e) => setUser(e.target.value)}>
            {choices.map((id) => {
              const u = active.find((x) => x.id === id);
              return (
                <option key={id} value={id}>
                  {u
                    ? u.name && u.name !== u.id
                      ? `${u.name} (${u.id})`
                      : u.id
                    : id === OWNER_USER
                      ? t('remote.pair.ownerNew', { id })
                      : id}
                </option>
              );
            })}
            <option value={NEW_USER}>{t('remote.pair.newUser')}</option>
          </select>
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
          <div className="segmented sm" role="radiogroup" aria-label={t('remote.pair.class')}>
            {DEVICE_CLASSES.map((c) => (
              <button
                key={c}
                type="button"
                role="radio"
                data-value={c}
                aria-checked={cls === c}
                className={cls === c ? 'on' : ''}
                onClick={() => setCls(c)}
              >
                {deviceClassLabel(c)}
              </button>
            ))}
          </div>
        </div>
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
        <button type="button" className="primary" data-action="issue" disabled={!target || busy || blocked} onClick={() => void issue()}>
          {t('remote.pair.issue')}
        </button>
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
      <div className="remote-pair-claim" data-testid="pair-claim">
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
            <button type="button" className="danger" data-action="reject" disabled={busy} onClick={() => void decide(false)}>
              {t('remote.pair.reject')}
            </button>
            <button type="button" className="primary" data-action="approve" disabled={busy} onClick={() => void decide(true)}>
              {t('remote.pair.approve')}
            </button>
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
