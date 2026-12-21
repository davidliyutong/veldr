// @state pairing-dialog | Window and pairing request | Code rotation, claim, expiry or close | Reload the active code or poll the same Cloud session | Release polls and retire outstanding requests on exit | Hub or Cloud pairing session
// @state-input remote-settings | The published endpoints determine available pairing methods
// @state-input write-context | Retire decisions for a previous Hub connection
// Approving lets a device in (a question about security,
// docs/features/52-ui-components.md#guards): when a claim arrives the
// keyboard goes to the claim (its device and fingerprint to compare), never
// to Approve, so Enter alone lets no device in. A button that cannot act
// says why in its tooltip.
import { useEffect, useEffectEvent, useReducer, useRef, useState, type ReactNode } from 'react';
import { DEVICE_CLASSES, normalizeX25519Pubkey } from '@workspace/hub-contract/pairing';
import { CheckCircle2, XCircle } from 'lucide-react';
import { Dialog, disabledTriggerProps, Segmented, Tooltip, useAsyncAction, type DisabledReason } from '@workspace/ui';
import { listReader } from '@host/listReader';
import { subscribeAccessChanges, type DeviceClass } from '@host/access';
import { accessErrorText } from './accessApi';
import { confirmDialog } from '@workspace/ui/dialogState';
import { t, type MessageKey } from '@host/i18n';
import { startVisiblePolling } from '@workspace/ui/scheduler';
import { setSetting } from '@host/settings';
import { CopyButton } from './CopyButton';
import { deviceClassLabel, formatCountdown } from './labels';
import { QrCode } from './QrCode';
import { Callout, useNow, useRemoteTarget, useRemoteValue } from './ui';
import {
  openCloudWindow,
  readCloudWindow,
  closeCloudWindow,
  decideCloudWindow,
  type CloudPairingWindow,
  approvePairCode,
  cancelPairCode,
  CloudPairState,
  confirmCloudPair,
  fetchCloudPair,
  fetchPairCode,
  formatPairingCode,
  isLiveCode,
  issuePairCode,
  codeDeadline,
  PairCodeError,
  PairCodeState,
  RemoteSetting,
  startCloudPair,
  type ConfirmCloudPairResult,
  type StartCloudPairResult,
  type CloudPairStatusResult,
  type IssuedPairCode,
  type PairCodeView,
  type RemoteStatus,
} from './remoteApi';

const MobileMethod = { Cloud: 'cloud', Wss: 'wss' } as const;
type MobileMethod = (typeof MobileMethod)[keyof typeof MobileMethod];
const MOBILE_METHODS: readonly MobileMethod[] = [MobileMethod.Cloud, MobileMethod.Wss];
const CLOUD_PAIR_POLL_MS = 1500;

/** Whether Cloud publishing is active and ready to pair mobile devices. */
export function isCloudPublished(status: RemoteStatus | undefined): boolean {
  const c = status?.cloud;
  return Boolean(c && c.signedIn && c.publish && c.published);
}

/** Whether a trusted (non-self-signed) direct WSS endpoint is listening. */
function isTrustedWss(status: RemoteStatus | undefined): boolean {
  return Boolean(status?.wss.listening && !status.wss.selfSigned);
}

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

/** An issued code and the hub's clock: its time minus ours when it was issued. */
type Shown = Omit<IssuedPairCode, 'code'> & { kind: 'direct'; code: PairCodeView; skew: number };
type CodeReply = Pick<Shown, 'rev' | 'code'>;
type CloudShown = { kind: 'cloud'; created: StartCloudPairResult; status: CloudPairStatusResult };
type CloudOutcome = { kind: 'confirmed'; receipt: ConfirmCloudPairResult } | { kind: 'unconfirmed'; error?: string };
type WindowStep = { kind: 'directory'; opened: CloudPairingWindow };
type Step = Shown | CloudShown | CloudOutcome | WindowStep | { kind: 'choose' };
type Change =
  | WindowStep
  | { kind: 'choose' }
  | { kind: 'issued'; issued: IssuedPairCode; now: number }
  | { kind: 'cloud'; created: StartCloudPairResult }
  | { kind: 'update'; data: CodeReply }
  | { kind: 'poll'; status: CloudPairStatusResult }
  | { kind: 'finish'; sessionId: string; outcome: CloudOutcome };

function pendingCloud(status: CloudPairState) {
  return status === CloudPairState.Open || status === CloudPairState.Claimed;
}

function transition(step: Step, change: Change): Step {
  switch (change.kind) {
    case 'choose':
    case 'directory':
      return change;
    case 'issued': {
      const { issued, now } = change;
      return { kind: 'direct', ...issued, skew: issued.code.createdAt - now };
    }
    case 'cloud': {
      const { created } = change;
      return {
        kind: 'cloud',
        created,
        status: { sessionId: created.sessionId, status: CloudPairState.Open, expiresAt: created.expiresAt },
      };
    }
    case 'update': {
      const { rev, code } = change.data;
      if (step.kind !== 'direct' || step.code.id !== code.id || !isLiveCode(step.code.state) || rev < step.rev) return step;
      return { ...step, rev, code };
    }
    case 'poll':
      return step.kind === 'cloud' && pendingCloud(step.status.status) && change.status.sessionId === step.created.sessionId
        ? { ...step, status: change.status }
        : step;
    case 'finish':
      return step.kind === 'cloud' && change.sessionId === step.created.sessionId ? change.outcome : step;
  }
}

export function PairDeviceDialog({
  status,
  onClose,
  onPublishing,
  onChanged,
}: {
  status: RemoteStatus | undefined;
  onClose(): void;
  onPublishing(): void;
  onChanged(): void;
}) {
  const [step, dispatch] = useReducer(transition, { kind: 'choose' });
  const shown = step.kind === 'direct' ? step : undefined;
  const again = () => dispatch({ kind: 'choose' });
  const windowId = step.kind === 'directory' ? step.opened.windowId : undefined;
  useEffect(
    () => () => {
      if (windowId) void closeCloudWindow(windowId);
    },
    [windowId],
  );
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
  const capture = useRemoteTarget(status?.hubId, liveId, shown?.code.state);
  const close = async () => {
    const { signal, current } = capture();
    if (
      shown?.code.state === PairCodeState.Claimed &&
      !(await confirmDialog(
        {
          title: t('remote.pair.closeClaimedTitle'),
          message: t('remote.pair.closeClaimed', { device: shown.code.claim.deviceName }),
          confirm: t('remote.pair.closeClaimedYes'),
          danger: true,
        },
        signal,
      ))
    )
      return;
    if (current()) onClose();
  };

  const actions = { onClose, onAnother: again };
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
        <CodeStep shown={shown} dispatch={dispatch} {...actions} />
      ) : step.kind === 'directory' ? (
        <DirectoryStep opened={step.opened} onChanged={onChanged} {...actions} />
      ) : step.kind === 'cloud' ? (
        <CloudPairStep shown={step} dispatch={dispatch} onChanged={onChanged} {...actions} />
      ) : step.kind === 'confirmed' || step.kind === 'unconfirmed' ? (
        <PairStep deviceClass="mobile" final {...actions} error={step.kind === 'unconfirmed' ? step.error : undefined}>
          {step.kind === 'confirmed' ? (
            <Result
              cloud
              state={CloudPairState.Confirmed}
              text={t('remote.pair.result.approved', { device: step.receipt.device.name || t('remote.pair.cloud.unknownDevice') })}
            />
          ) : (
            <Callout kind="warning">
              <span data-testid="cloud-pair-unconfirmed">{t('remote.pair.cloud.unconfirmed')}</span>
            </Callout>
          )}
        </PairStep>
      ) : (
        <ChooseStep
          status={status}
          onPublishing={onPublishing}
          onCancel={onClose}
          onIssued={(issued) => dispatch({ kind: 'issued', issued, now: Date.now() })}
          onOpened={(opened) => dispatch({ kind: 'directory', opened })}
          onCloudIssued={(created) => dispatch({ kind: 'cloud', created })}
        />
      )}
    </Dialog>
  );
}

function ChooseStep({
  status,
  onPublishing,
  onCancel,
  onIssued,
  onCloudIssued,
  onOpened,
}: {
  status: RemoteStatus | undefined;
  onPublishing(): void;
  onCancel(): void;
  onIssued(issued: IssuedPairCode): void;
  onCloudIssued(created: StartCloudPairResult): void;
  onOpened(opened: CloudPairingWindow): void;
}) {
  const [chosen, setCls] = useState<DeviceClass>('desktop');
  const [mobileMethod, setMobileMethod] = useState<MobileMethod>(MobileMethod.Cloud);
  const cloudReady = isCloudPublished(status);
  const cloudOnly = cloudReady && endpointProblem(status, 'desktop') === Problem.NotPublished;
  const cls = cloudOnly ? 'mobile' : chosen;
  const wssTrusted = isTrustedWss(status);
  const showMobileMethod = cls === 'mobile' && cloudReady && wssTrusted;
  const useCloud = cls === 'mobile' && cloudReady && (!wssTrusted || mobileMethod === MobileMethod.Cloud);
  const problem = endpointProblem(status, cls);
  const blocked = problem !== undefined && NO_ENDPOINT.has(problem);
  // A request belongs to the selected endpoint. Closing or switching retires
  // it, but a code already issued by the Hub still needs withdrawing.
  type Task = DeviceClass | 'cloud' | 'enable' | 'directory';
  const target = useCloud ? 'cloud' : cls;
  const [task, setTask] = useState<Task>();
  const capture = useRemoteTarget(status?.hubId, target, status?.cloud.url, status?.cloud.user?.id, cloudReady);
  const [submit, { busy, error: failure }] = useAsyncAction(async (next: Task) => {
    setTask(next);
    if (next === 'enable') {
      const e = await setSetting(RemoteSetting.PairingCode, true);
      if (e) throw e;
      return;
    }
    const { current } = capture();
    if (next === 'directory') {
      const open = await openCloudWindow();
      if (!open.ok) throw open.error;
      if (!current() || open.data.hubId !== status?.hubId) void closeCloudWindow(open.data.windowId);
      else onOpened(open.data);
      return;
    }
    const res = next === 'cloud' ? await startCloudPair('mobile') : await issuePairCode(next);
    if (!current()) {
      if (res.ok && 'code' in res.data) void cancelPairCode(res.data.code.id);
      return;
    }
    if (!res.ok) throw res.error;
    if ('code' in res.data) onIssued(res.data);
    else onCloudIssued(res.data);
  }, String);
  const error = task === target || task === 'directory' ? failure : undefined;
  const codes = useRemoteValue<boolean>(RemoteSetting.PairingCode, status?.pairing.code ?? true, true);
  const codesOff = !useCloud && status && !codes.value;

  const toPublishing = (
    <button type="button" className="link" onClick={onPublishing}>
      {t('remote.pair.openPublishing')}
    </button>
  );

  return (
    <>
      <div className="dialog-body form remote-pair-choose">
        {cloudReady && (
          <div className="remote-fields">
            <span className="setting-desc">{t('remote.pair.directory.about')}</span>
            <div>
              <button type="button" className="primary" data-action="directory" disabled={busy} onClick={() => void submit('directory')}>
                {t('remote.pair.directory.open')}
              </button>
            </div>
            <strong>{t(cloudOnly ? 'remote.pair.directory.qr' : 'remote.pair.directory.other')}</strong>
          </div>
        )}
        {!cloudOnly && (
          <div className="remote-row">
            <span className="remote-label">{t('remote.pair.class')}</span>
            <Segmented<DeviceClass>
              size="sm"
              options={DEVICE_CLASSES.map((c) => ({ value: c, label: deviceClassLabel(c) }))}
              value={cls}
              aria-label={t('remote.pair.class')}
              disabledReason={busy ? 'running' : undefined}
              onChange={setCls}
            />
          </div>
        )}
        {showMobileMethod && (
          <div className="remote-row" data-testid="pair-mobile-method">
            <span className="remote-label">{t('remote.pair.method')}</span>
            <Segmented<MobileMethod>
              size="sm"
              options={MOBILE_METHODS.map((m) => ({ value: m, label: t(`remote.pair.method.${m}` as MessageKey) }))}
              value={mobileMethod}
              aria-label={t('remote.pair.method')}
              disabledReason={busy ? 'running' : undefined}
              onChange={setMobileMethod}
            />
          </div>
        )}
        <Callout kind="warning">{t('remote.pair.fullControl')}</Callout>
        {cloudReady && status?.cloud && !status.cloud.rtcAvailable && <Callout kind="warning">{t('remote.cloud.rtcUnavailable')}</Callout>}
        {problem && !(problem === Problem.NotPublished && error === PairCodeError.NotPublished) && (
          <Callout kind="warning">
            {problem === Problem.NotPublished ? t('error.remote_not_published') : t(`remote.pair.${problem}` as MessageKey)} {toPublishing}
          </Callout>
        )}
        {codesOff && (
          <Callout kind="warning">
            {t('remote.pair.codesOff')}{' '}
            <button type="button" className="link" disabled={busy} onClick={() => void submit('enable')}>
              {t('remote.pair.turnOn')}
            </button>
            {task === 'enable' && failure && <div className="error small">{failure}</div>}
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
              : blocked
                ? { text: problem === Problem.NotPublished ? t('error.remote_not_published') : t(`remote.pair.${problem}` as MessageKey) }
                : undefined
          }
          onPress={() => void submit(target)}
        >
          {t(useCloud ? 'remote.pair.issueCloud' : 'remote.pair.issue')}
        </FootButton>
      </div>
    </>
  );
}

type StepActions = { onAnother(): void; onClose(): void };
type StepProps<T> = StepActions & { shown: T; dispatch(change: Change): void };

function Result({ state, text, cloud = false }: { state: PairCodeState | CloudPairState; text: string; cloud?: boolean }) {
  const ok = state === PairCodeState.Approved || state === CloudPairState.Confirmed;
  return (
    <div className={`remote-pair-result ${ok ? 'ok' : ''}`} data-testid={cloud ? 'cloud-pair-result' : 'pair-result'} data-state={state}>
      {ok ? <CheckCircle2 aria-hidden /> : <XCircle aria-hidden />}
      <span>{text}</span>
    </div>
  );
}

function PairStep({
  deviceClass,
  final,
  error,
  children,
  controls,
  onAnother,
  onClose,
}: StepActions & {
  deviceClass?: DeviceClass;
  final: boolean;
  error?: string;
  children: ReactNode;
  controls?: ReactNode;
}) {
  return (
    <>
      <div className="dialog-body remote-pair-step">
        {deviceClass && <p className="setting-desc remote-pair-for">{deviceClassLabel(deviceClass)}</p>}
        {!final && <Callout kind="warning">{t('remote.pair.fullControl')}</Callout>}
        {children}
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
        ) : (
          (controls ?? (
            <button type="button" onClick={onClose}>
              {t('dialog.cancel')}
            </button>
          ))
        )}
      </div>
    </>
  );
}

function Waiting({ payload, secret, remaining }: { payload: string; secret?: string; remaining: number }) {
  const cloud = secret === undefined;
  const formatted = cloud ? undefined : formatPairingCode(secret);
  return (
    <div className="remote-pair-code" data-testid={cloud ? 'cloud-pair-qr' : undefined}>
      <p>{t(cloud ? 'remote.pair.cloud.scan' : 'remote.pair.enterCode')}</p>
      {formatted && (
        <div className="remote-pair-secret">
          <code data-testid="pair-code">{formatted}</code>
          <CopyButton text={formatted} label={t('remote.pair.copyCode')} />
        </div>
      )}
      <QrCode text={payload} label={t(cloud ? 'remote.pair.cloud.qr' : 'remote.pair.qr')} />
      <div className="remote-inline">
        <CopyButton text={payload} label={t(cloud ? 'remote.pair.cloud.copyPayload' : 'remote.pair.copyOffer')} withText />
        <span className="muted small" data-testid={cloud ? 'cloud-pair-countdown' : 'pair-countdown'}>
          {t('remote.pair.expiresIn', { time: formatCountdown(remaining) })}
        </span>
      </div>
      <p className="muted small">{t('remote.pair.waiting')}</p>
    </div>
  );
}

/** Focus the claim to compare, never the button that admits a device. */
function Claim({
  device,
  fingerprint,
  remaining,
  cloud = false,
  directory = false,
  warning,
  children,
}: {
  device: string;
  fingerprint: string;
  remaining: number;
  cloud?: boolean;
  directory?: boolean;
  warning?: ReactNode;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const title = t(directory ? 'remote.pair.directory.claimed' : cloud ? 'remote.pair.cloud.claimed' : 'remote.pair.claimed', { device });
  useEffect(() => {
    ref.current?.focus({ preventScroll: true });
  }, [fingerprint, device]);
  return (
    <div
      ref={ref}
      className="remote-pair-claim"
      data-testid={cloud ? 'cloud-pair-claim' : 'pair-claim'}
      tabIndex={-1}
      role="group"
      aria-label={title}
    >
      <p>
        <strong>{title}</strong>
      </p>
      <Callout kind="warning">{warning ?? t('remote.pair.compare')}</Callout>
      <div className="remote-fields">
        <span className="remote-label">{t('remote.pair.fingerprint')}</span>
        <code className="remote-fingerprint" data-testid={cloud ? 'cloud-pair-fingerprint' : 'pair-fingerprint'}>
          {fingerprint}
        </code>
        {children}
      </div>
      <span className="muted small" data-testid={cloud ? 'cloud-pair-countdown' : undefined}>
        {t(cloud ? 'remote.pair.expiresIn' : 'remote.pair.decideIn', { time: formatCountdown(remaining) })}
      </span>
    </div>
  );
}

function CodeStep({ shown, dispatch, ...actions }: StepProps<Shown>) {
  const { code, skew, offer, secret } = shown;
  const [readError, setReadError] = useState<string>();
  const live = isLiveCode(code.state);
  const now = useNow(live) + skew;
  const lapsed = live && now >= codeDeadline(code);
  const claimed = code.state === PairCodeState.Claimed && !lapsed;
  // The countdown can prompt a read. Only the Hub decides the outcome.
  useEffect(() => {
    if (!live) return;
    const requests = listReader(
      (signal) => fetchPairCode(code.id, signal),
      (res) => {
        if (res.ok) {
          setReadError(undefined);
          dispatch({ kind: 'update', data: res.data });
        } else if (lapsed) setReadError(res.error);
      },
      () => {},
    ); // Failures are returned as ApiResult.
    const refresh = () => requests.load(true);
    const stop = subscribeAccessChanges(({ kind }) => {
      if (!kind || kind === 'pair_code' || kind === 'reload') void refresh();
    });
    // A device may already have claimed the code while it was being issued.
    void refresh();
    const stopPolling = lapsed ? startVisiblePolling(2000, refresh) : undefined;
    return () => {
      stop();
      stopPolling?.();
      requests.reset();
    };
  }, [live, lapsed, code.id, dispatch]);
  const [decide, { busy, error }] = useAsyncAction(async (approve: boolean) => {
    if (!claimed) return;
    const res = approve ? await approvePairCode(code.id) : await cancelPairCode(code.id);
    if (!res.ok) throw res.error;
    dispatch({ kind: 'update', data: res.data });
  }, String);
  let body: ReactNode;
  if (lapsed) body = <p>{t('remote.loading')}</p>;
  else if (code.state === PairCodeState.Waiting) body = <Waiting payload={offer} secret={secret} remaining={code.expiresAt - now} />;
  else if (code.state === PairCodeState.Claimed) {
    const c = code.claim;
    body = (
      <Claim device={c.deviceName} fingerprint={c.fingerprint} remaining={c.decideBy - now}>
        <span className="remote-label">{t('remote.pair.transport')}</span>
        <span>{t(`remote.pair.transport.${c.transport}` as MessageKey)}</span>
        {c.remote && (
          <>
            <span className="remote-label">{t('remote.pair.remote')}</span>
            <span className="remote-mono">{c.remote}</span>
          </>
        )}
      </Claim>
    );
  } else {
    body = (
      <Result
        state={code.state}
        text={
          code.state === PairCodeState.Approved
            ? t('remote.pair.result.approved', { device: code.claim.deviceName })
            : t(`remote.pair.result.${code.state}` as MessageKey)
        }
      />
    );
  }
  return (
    <PairStep
      {...actions}
      deviceClass={code.deviceClass}
      final={!live}
      error={claimed ? error : lapsed ? readError : undefined}
      controls={
        claimed ? (
          <>
            <FootButton className="danger" data-action="reject" reason={busy ? 'running' : undefined} onPress={() => void decide(false)}>
              {t('remote.pair.reject')}
            </FootButton>
            <FootButton className="primary" data-action="approve" reason={busy ? 'running' : undefined} onPress={() => void decide(true)}>
              {t('remote.pair.approve')}
            </FootButton>
          </>
        ) : undefined
      }
    >
      {body}
    </PairStep>
  );
}

function DirectoryStep({ opened, onChanged, ...actions }: StepActions & { opened: CloudPairingWindow; onChanged(): void }) {
  const [view, setView] = useState(opened);
  const [error, setError] = useState<string>();
  const [result, setResult] = useState<'approved' | 'rejected' | 'unknown'>();
  const { claim, windowId } = view;
  const now = useNow(!result);
  const remaining = Math.min(view.expiresAt, claim?.expiresAt ?? Infinity) - now;
  const expired = remaining <= 0;
  const capture = useRemoteTarget(opened.hubId, windowId, claim);
  // Freeze the displayed claim. Approval must name exactly that device.
  useEffect(() => {
    if (claim || expired) return;
    const ac = new AbortController();
    const stop = startVisiblePolling(CLOUD_PAIR_POLL_MS, async () => {
      const res = await readCloudWindow(windowId, ac.signal);
      if (ac.signal.aborted) return;
      if (!res.ok) return setError(res.error);
      if (res.data.windowId !== windowId || res.data.hubId !== opened.hubId || res.data.fingerprint !== opened.fingerprint)
        return setError('conflict');
      setError(undefined);
      setView(res.data);
    });
    return () => {
      ac.abort();
      stop();
    };
  }, [windowId, opened, claim, expired]);
  const [decide, { busy }] = useAsyncAction(async (approve: boolean) => {
    if (!claim || expired || result) return;
    const { current } = capture();
    const reply = await decideCloudWindow(windowId, claim.sessionId, claim.devicePubkey, approve);
    if (!current()) return;
    setResult(!reply.ok ? 'unknown' : approve ? 'approved' : 'rejected');
    if (!reply.ok) setError(reply.error);
    onChanged();
  }, String);
  const final = !!result || (expired && !busy);
  const reason = busy ? ('running' as const) : undefined;
  return (
    <PairStep
      {...actions}
      deviceClass={claim?.deviceClass}
      final={final}
      error={error}
      controls={
        claim && (
          <>
            <FootButton reason={reason} onPress={() => void decide(false)} data-action="reject">
              {t('remote.pair.reject')}
            </FootButton>
            <FootButton reason={reason} className="primary" data-action="approve" onPress={() => void decide(true)}>
              {t('remote.pair.approve')}
            </FootButton>
          </>
        )
      }
    >
      {final ? (
        result === 'unknown' ? (
          <Callout kind="warning">{t('remote.pair.cloud.unconfirmed')}</Callout>
        ) : result === 'approved' ? (
          <Result
            cloud
            state={CloudPairState.Confirmed}
            text={t('remote.pair.result.approved', { device: claim?.deviceName || deviceClassLabel(claim!.deviceClass) })}
          />
        ) : (
          <Result
            cloud
            state={CloudPairState.Cancelled}
            text={t(result === 'rejected' ? 'remote.pair.cloud.result.cancelled' : 'remote.pair.cloud.result.expired')}
          />
        )
      ) : (
        <>
          <div className="remote-fields">
            <span className="remote-label">{t('remote.pair.directory.hub')}</span>
            <code className="remote-fingerprint">{view.fingerprint}</code>
          </div>
          {claim ? (
            <Claim
              cloud
              directory
              fingerprint={claim.fingerprint}
              device={claim.deviceName || deviceClassLabel(claim.deviceClass)}
              remaining={remaining}
              warning={t('remote.pair.directory.compare')}
            >
              {null}
            </Claim>
          ) : (
            <>
              <p>{t('remote.pair.directory.waiting')}</p>
              <span className="muted small">{t('remote.pair.expiresIn', { time: formatCountdown(remaining) })}</span>
            </>
          )}
        </>
      )}
    </PairStep>
  );
}

function CloudPairStep({ shown, dispatch, onChanged, ...actions }: StepProps<CloudShown> & { onChanged(): void }) {
  const { created, status } = shown;
  const deviceClass = 'mobile';
  const [readError, setReadError] = useState<string>();
  const live = pendingCloud(status.status);
  const now = useNow(live);
  const lapsed = live && now >= status.expiresAt;
  const polling = useRef<AbortController | undefined>(undefined);
  const finish = (outcome: CloudOutcome) => {
    dispatch({ kind: 'finish', sessionId: created.sessionId, outcome });
    onChanged();
  };
  const unconfirmed = useEffectEvent(() => finish({ kind: 'unconfirmed' }));
  useEffect(() => {
    if (!live) return;
    const controller = (polling.current = new AbortController());
    const { signal } = controller;
    const stop = startVisiblePolling(CLOUD_PAIR_POLL_MS, async () => {
      const res = await fetchCloudPair(created.sessionId, signal);
      if (signal.aborted) return;
      if (!res.ok) return setReadError(res.error);
      if (res.data?.sessionId !== created.sessionId) return;
      setReadError(undefined);
      if (res.data.status === CloudPairState.Confirmed) unconfirmed();
      else dispatch({ kind: 'poll', status: res.data });
    });
    signal.addEventListener('abort', stop, { once: true });
    return () => controller.abort();
  }, [live, created.sessionId, dispatch]);
  const [approve, { busy }] = useAsyncAction(async (claim: Extract<CloudPairStatusResult, { status: 'claimed' }>, key: string) => {
    // Retire the timer and any GET already in flight before submitting.
    polling.current?.abort();
    setReadError(undefined);
    const res = await confirmCloudPair(created.sessionId, {
      deviceClass,
      expectedDevicePubkey: claim.devicePubkey,
    });
    const receipt = res.ok ? res.data : undefined;
    if (
      receipt?.session?.id === created.sessionId &&
      receipt.session.hubId === created.qrPayload.hubId &&
      receipt.session.status === CloudPairState.Confirmed &&
      receipt.session.claimedPopVerified === true &&
      (receipt.session.claimedDeviceClass ?? 'mobile') === deviceClass &&
      normalizeX25519Pubkey(receipt.session.claimedDevicePubkey) === key &&
      typeof receipt.session.confirmedDeviceId === 'string' &&
      receipt.session.confirmedDeviceId.trim() &&
      typeof receipt.device?.id === 'string' &&
      receipt.device.id.trim() &&
      receipt.device.deviceClass === deviceClass &&
      normalizeX25519Pubkey(receipt.device.pubkey) === key
    )
      finish({ kind: 'confirmed', receipt });
    else finish({ kind: 'unconfirmed', error: res.ok ? undefined : res.error });
  }, String);
  const claim = status.status === CloudPairState.Claimed && (!lapsed || busy) ? status : undefined;
  const key = claim && normalizeX25519Pubkey(claim.devicePubkey);
  const mismatch =
    claim && claim.deviceClass && claim.deviceClass !== deviceClass
      ? t('remote.pair.cloud.classMismatch', { claimed: deviceClassLabel(claim.deviceClass), expected: deviceClassLabel(deviceClass) })
      : undefined;
  const warning =
    mismatch ?? (claim && (!key || !claim.fingerprint?.trim() || !claim.deviceClass) ? t('remote.pair.cloud.noFingerprint') : undefined);
  const reason: DisabledReason | undefined = busy ? 'running' : warning ? { text: warning } : undefined;
  let body: ReactNode;
  if (lapsed && !busy) body = <p>{t('remote.loading')}</p>;
  else if (status.status === CloudPairState.Open) body = <Waiting payload={created.qrText} remaining={status.expiresAt - now} />;
  else if (claim) {
    body = (
      <Claim
        cloud
        device={claim.deviceName || t('remote.pair.cloud.unknownDevice')}
        fingerprint={claim.fingerprint}
        remaining={status.expiresAt - now}
        warning={warning ? <span data-testid={mismatch ? 'cloud-pair-class-mismatch' : undefined}>{warning}</span> : undefined}
      >
        <span className="remote-label">{t('remote.pair.class')}</span>
        <span data-testid="cloud-pair-device-class">{claim.deviceClass && deviceClassLabel(claim.deviceClass)}</span>
        <span className="remote-label">{t('remote.pair.transport')}</span>
        <span>{t('remote.pair.transport.cloud')}</span>
      </Claim>
    );
  } else {
    body = (
      <Result
        cloud
        state={status.status}
        text={t(status.status === CloudPairState.Cancelled ? 'remote.pair.cloud.result.cancelled' : 'remote.pair.cloud.result.expired')}
      />
    );
  }
  return (
    <PairStep
      {...actions}
      deviceClass={deviceClass}
      final={!live}
      error={readError}
      controls={
        claim ? (
          <>
            <FootButton reason={busy ? 'running' : undefined} onPress={actions.onClose}>
              {t('dialog.cancel')}
            </FootButton>
            <FootButton
              className="primary"
              data-action="approve"
              reason={reason}
              onPress={() => {
                if (!reason && key) void approve(claim, key);
              }}
            >
              {t('remote.pair.approve')}
            </FootButton>
          </>
        ) : undefined
      }
    >
      {body}
    </PairStep>
  );
}
