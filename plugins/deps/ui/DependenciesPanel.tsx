import { pricingEvidence } from '@host/pricingEvidence';
// Standalone settings panel for managed external dependency update channels,
// manual version overrides with rollback, and Dependency Doctor diagnostics
// (/api/p/deps/*), each a kit Card: the channel with its actions (an
// ActionBar, one line), the dependencies and the machines in the kit's
// Table. An override is set in a dialog (ui/Dialog) opened from its
// dependency's row (its button or its menu); an action the user cannot take
// says why (offline, no mirror). Statuses,
// sources, failure codes and the machines' states are said in words (a code
// a newer hub sends that this UI does not know is said generically, the code
// only in its tooltip), and times as how long ago, the exact time in their
// tooltip.
//
import { confirmDialog } from '@workspace/ui/dialogState';
import { useLayoutEffect, useState, useRef } from 'react';
import { useReport } from './useReport';
import { AlertTriangle, CheckCircle2, RefreshCw, RotateCcw, ShieldAlert, SlidersHorizontal } from 'lucide-react';
import { providerName, useProviders } from '@host/providers';
import { agentKind } from '@workspace/client-core/agents';
import { ApiError, errorText, knownCodeText } from '@host/http';
import {
  checkPricing,
  applyPricing,
  pricingStatus,
  stagePricing,
  checkDepsUpdates,
  getDepsDoctor,
  rollbackDepOverride,
  setDepOverride,
  type DepHealthStatus,
  type DepsChannel,
  type DepsCheckResponse,
  type DepsOverrideRequest,
  type HubProviderDoctorItem,
  type MachineDepDoctorItem,
  type ManagedDepDoctorItem,
  type ManagedDepId,
  type PinSource,
} from './api';
import { hasMessage, locale, t } from '@host/i18n';
import { coreVersion } from '@host/machine';
import { useStore } from '@host/windowState';
import {
  ActionBar,
  Card,
  Dialog,
  disabledTriggerProps,
  IconButton,
  since,
  StatusBadge,
  Table,
  Tooltip,
  type DisabledReason,
  type Status,
  type TableColumn,
} from '@workspace/ui';
import type { MessageKey } from '@host/i18n';
type DepsMessageKey = Extract<MessageKey, `deps.${string}`>;

function dt(key: DepsMessageKey, vars?: Record<string, string | number>): string {
  return t(key, vars);
}

/** A word of a vocabulary the hub sends, or the vocabulary's generic word
 * for a value this UI does not know (a newer hub's). */
function word(prefix: string, value: string, fallback: DepsMessageKey): string {
  const k = `${prefix}.${value}` as DepsMessageKey;
  return hasMessage(k) ? dt(k) : dt(fallback);
}

function depsErrorText(e: unknown): string {
  if (e instanceof ApiError) {
    const k = `deps.error.${e.code}` as DepsMessageKey;
    if (hasMessage(k)) return dt(k);
  }
  return errorText(e);
}

/** What a failure code of the hub (a machine's SDK, a provider's) means, in
 * words: its own text, else a generic one. */
const codeWords = (code: string, fallback: DepsMessageKey): string => knownCodeText(code) ?? dt(fallback);

const DEP_LABEL_KEY: Record<ManagedDepId, DepsMessageKey> = {
  'claude-agent-sdk': 'deps.dep.claude-agent-sdk',
  'subscription-gates': 'deps.dep.subscription-gates',
  'code-server': 'deps.dep.code-server',
  'ai-runtime': 'deps.dep.ai-runtime',
  'model-catalog': 'deps.dep.model-catalog',
};

const depLabel = (id: ManagedDepId): string => (DEP_LABEL_KEY[id] ? dt(DEP_LABEL_KEY[id]) : dt('deps.dep.other'));
const channelName = (c: DepsChannel | string): string => word('deps.channel.name', c, 'deps.channel.name.other');
const sourceLabel = (s: PinSource): string => word('deps.source', s, 'deps.source.other');
const statusLabel = (s: DepHealthStatus): string => word('deps.status', s, 'deps.status.other');

/** What a dependency's state means to the user (ui/status.ts): a newer
 * version is news, a version pinned by hand asks to be remembered, a
 * degraded one failed. */
function depStatus(status: DepHealthStatus): Status {
  switch (status) {
    case 'ok':
      return 'ready';
    case 'update_available':
      return 'busy';
    case 'overridden':
      return 'attention';
    case 'degraded':
      return 'error';
    default:
      return 'unavailable';
  }
}

/** A machine's connection as the user reads it. */
function machineStatus(status: string): Status {
  switch (status) {
    case 'ready':
      return 'running';
    case 'connecting':
      return 'busy';
    case 'auth_required':
      return 'attention';
    case 'error':
      return 'error';
    case 'disabled':
      return 'off';
    default:
      return 'unavailable';
  }
}

/** A machine's connection in words (the machines list's), or a generic one. */
function connectionLabel(status: string): string {
  const k = `machine.${status}`;
  return hasMessage(k) ? t(k) : dt('deps.doctor.connection.other');
}

const SDK_STATUS: Record<MachineDepDoctorItem['sdk']['state'], Status> = { ready: 'ready', failed: 'error', unknown: 'unavailable' };

/** A provider of the hub as the user reads it: off when turned off, asking
 * for a sign-in, else unavailable. */
function providerStatus(p: HubProviderDoctorItem): Status {
  if (p.available) return 'ready';
  if (!p.enabled || p.reason === 'provider_disabled') return 'off';
  return p.reason === 'auth_required' ? 'attention' : 'unavailable';
}

/** A time (ISO) as how long ago it was, the exact time in its tooltip;
 * nothing for a time that cannot be read. */
function When({ iso, words }: { iso: string; words?: (when: string) => string }) {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return null;
  const when = since(ms);
  return (
    <Tooltip content={new Date(ms).toLocaleString(locale)}>
      <time dateTime={iso}>{words ? words(when) : when}</time>
    </Tooltip>
  );
}

/** The versions the built-in pin, the manifest and an override name, beside
 * the one in use, when they differ from it. */
function OtherVersions({ dep }: { dep: ManagedDepDoctorItem }) {
  const others = (
    [
      ['compiled', dep.compiledVersion],
      ['manifest', dep.manifestVersion],
      ['override', dep.overrideVersion],
    ] as const
  ).filter(([source, v]) => v && source !== dep.source && v !== dep.effectiveVersion);
  if (!others.length) return null;
  return <div className="muted small">{others.map(([source, v]) => `${sourceLabel(source)} ${v}`).join(' · ')}</div>;
}

/** A hub provider's name for people: an agent's title, a registry entry's
 * name (as the AI providers' page has them), never its id when either is
 * known. */
function providerLabel(p: HubProviderDoctorItem, names: ReadonlyMap<string, string>): string {
  if (p.type === 'agent' && p.id.startsWith('sub_')) {
    const kind = p.id.slice(4);
    return agentKind(kind)?.title ?? kind;
  }
  return names.get(p.id) ?? (p.type === 'local' ? dt('deps.doctor.provider.local') : p.id);
}

interface OverrideFormState {
  version: string;
  integrity: string;
  entrySha256: string;
  sha256: string;
  minVersion: string;
  reason: string;
  resolveFromRegistry: boolean;
  confirmUnverifiedPin: boolean;
}

const EMPTY_FORM: OverrideFormState = {
  version: '',
  integrity: '',
  entrySha256: '',
  sha256: '',
  minVersion: '',
  reason: '',
  resolveFromRegistry: false,
  confirmUnverifiedPin: false,
};

/** The request an override form makes for its dependency: the fields that
 * dependency takes. */
function overrideRequest(dep: ManagedDepId, form: OverrideFormState): DepsOverrideRequest {
  const payload: DepsOverrideRequest = {
    id: dep,
    ...(form.version.trim() ? { version: form.version.trim() } : {}),
    ...(form.reason.trim() ? { reason: form.reason.trim() } : {}),
  };
  if (dep === 'claude-agent-sdk') {
    if (form.resolveFromRegistry) {
      payload.resolveFromRegistry = true;
      payload.confirmUnverifiedPin = form.confirmUnverifiedPin;
    } else {
      if (form.integrity.trim()) payload.integrity = form.integrity.trim();
      if (form.entrySha256.trim()) payload.entrySha256 = form.entrySha256.trim();
    }
  } else if (dep === 'subscription-gates') {
    if (form.minVersion.trim()) payload.minVersion = form.minVersion.trim();
  } else if (form.sha256.trim()) {
    payload.sha256 = form.sha256.trim();
  }
  return payload;
}

/** Pins a dependency to a version by hand: what it takes, in a dialog. */
function OverrideDialog({
  lifetime,
  expectedRevision,
  dep,
  offline,
  onCancel,
  onSaved,
}: {
  dep: ManagedDepDoctorItem;
  lifetime: AbortSignal;
  expectedRevision?: string;
  offline: boolean;
  onCancel(): void;
  onSaved(): void;
}) {
  const [form, setForm] = useState<OverrideFormState>({ ...EMPTY_FORM, version: dep.overrideVersion ?? dep.effectiveVersion });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = (patch: Partial<OverrideFormState>) => setForm((prev) => ({ ...prev, ...patch }));

  const request = useRef<AbortController | undefined>(undefined);
  useLayoutEffect(
    () => () => {
      request.current?.abort();
    },
    [],
  );
  const onSubmit = async () => {
    if (request.current || lifetime.aborted) return;
    const owner = new AbortController();
    request.current = owner;
    const signal = AbortSignal.any([owner.signal, lifetime]);
    setSaving(true);
    setError(null);
    try {
      await setDepOverride({ ...overrideRequest(dep.id, form), expectedRevision }, signal);
      if (!signal.aborted) onSaved();
    } catch (err) {
      if (signal.aborted) return;
      request.current = undefined;
      setError(depsErrorText(err));
      setSaving(false);
    }
  };

  return (
    <Dialog
      title={dt('deps.override.title', { dep: depLabel(dep.id) })}
      onCancel={onCancel}
      onSubmit={() => void onSubmit()}
      data-dep-override-form={dep.id}
    >
      <div className="dialog-body form">
        <div className="muted small">{dt('deps.override.inUse', { version: dep.effectiveVersion, source: sourceLabel(dep.source) })}</div>
        <div className="callout warning" role="note" data-dep-override-warning>
          <AlertTriangle />
          <span>{dt('deps.override.warning')}</span>
        </div>
        <label>
          <span>{dt('deps.override.version')}</span>
          <input
            className="mono"
            name="version"
            autoFocus
            spellCheck={false}
            value={form.version}
            onChange={(ev) => set({ version: ev.target.value })}
            required={dep.id !== 'subscription-gates'}
          />
        </label>

        {dep.id === 'claude-agent-sdk' && !form.resolveFromRegistry && (
          <>
            <label>
              <span>{dt('deps.override.integrity')}</span>
              <input
                className="mono"
                name="integrity"
                spellCheck={false}
                value={form.integrity}
                onChange={(ev) => set({ integrity: ev.target.value })}
                required
              />
            </label>
            <label>
              <span>{dt('deps.override.entrySha256')}</span>
              <input
                className="mono"
                name="entrySha256"
                spellCheck={false}
                value={form.entrySha256}
                onChange={(ev) => set({ entrySha256: ev.target.value })}
                required
              />
            </label>
          </>
        )}

        {dep.id === 'subscription-gates' && (
          <label>
            <span>{dt('deps.override.minVersion')}</span>
            <input
              className="mono"
              name="minVersion"
              spellCheck={false}
              value={form.minVersion}
              onChange={(ev) => set({ minVersion: ev.target.value })}
              required
            />
          </label>
        )}

        {dep.id !== 'claude-agent-sdk' && dep.id !== 'subscription-gates' && (
          <label>
            <span>{dt('deps.override.sha256')}</span>
            <input
              className="mono"
              name="sha256"
              spellCheck={false}
              value={form.sha256}
              onChange={(ev) => set({ sha256: ev.target.value })}
            />
          </label>
        )}

        <label>
          <span>{dt('deps.override.reason')}</span>
          <input name="reason" value={form.reason} onChange={(ev) => set({ reason: ev.target.value })} />
        </label>

        {dep.id === 'claude-agent-sdk' && !offline && (
          <>
            <label className="row dialog-check">
              <input
                type="checkbox"
                name="resolveFromRegistry"
                checked={form.resolveFromRegistry}
                onChange={(ev) =>
                  set({
                    resolveFromRegistry: ev.target.checked,
                    confirmUnverifiedPin: ev.target.checked ? form.confirmUnverifiedPin : false,
                  })
                }
              />
              <span>{dt('deps.override.resolveFromRegistry')}</span>
            </label>
            {form.resolveFromRegistry && (
              <label className="row dialog-check">
                <input
                  type="checkbox"
                  name="confirmUnverifiedPin"
                  checked={form.confirmUnverifiedPin}
                  onChange={(ev) => set({ confirmUnverifiedPin: ev.target.checked })}
                />
                <span>{dt('deps.override.confirmUnverified')}</span>
              </label>
            )}
          </>
        )}

        {error && (
          <div className="callout error" role="alert" data-dep-override-error>
            <AlertTriangle />
            <span>{error}</span>
          </div>
        )}
      </div>
      <div className="dialog-actions">
        <button type="button" data-dep-override-cancel onClick={onCancel}>
          {dt('deps.override.cancel')}
        </button>
        <Tooltip disabledReason={saving ? 'running' : undefined}>
          <button
            type="submit"
            className="primary"
            data-dep-override-save={dep.id}
            {...disabledTriggerProps(saving ? 'running' : undefined)}
          >
            {saving ? dt('deps.override.saving') : dt('deps.override.save')}
          </button>
        </Tooltip>
      </div>
    </Dialog>
  );
}

async function readPrices(signal: AbortSignal) {
  const observer = pricingEvidence.capture();
  const status = await pricingStatus(signal);
  return { observer, status };
}

function Prices() {
  const report = useReport(readPrices);
  const status = report.value?.status;
  const [writing, setWriting] = useState(false);
  const [failure, setFailure] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  useLayoutEffect(() => {
    setWriting(false);
    setFailure('');
    setFiles([]);
  }, [report.access]);
  const busy = writing || report.pending;
  const error =
    failure || (report.error && !(report.error instanceof ApiError && report.error.status === 404) ? depsErrorText(report.error) : '');
  useLayoutEffect(() => {
    report.value?.observer.status(report.value.status);
  }, [report.value]);
  const run = async (task?: (signal: AbortSignal) => Promise<unknown>) => {
    const signal = report.signal();
    if (!signal || signal.aborted || writing) return;
    setFailure('');
    if (!task) {
      report.refresh();
      return;
    }

    setWriting(true);
    try {
      await task(signal);
      if (!signal.aborted) report.refresh();
    } catch (error) {
      if (!signal.aborted) setFailure(depsErrorText(error));
    } finally {
      if (!signal.aborted) setWriting(false);
    }
  };
  const stage = async (signal: AbortSignal) => {
    const doc = files.find((f) => /\.json$/i.test(f.name));
    const sig = files.find((f) => /\.sig$/i.test(f.name));
    if (files.length !== 2 || !doc || !sig || doc.size > 512 << 10 || sig.size > 1024) throw new Error(dt('deps.price.files'));
    const decode = async (file: File) => new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(await file.arrayBuffer());
    const [raw, signature] = await Promise.all([decode(doc), decode(sig)]);
    signal.throwIfAborted();
    return stagePricing(raw, signature, signal);
  };
  const apply = async (revision: string) => {
    const ctl = report.signal();
    if (!ctl || ctl.aborted || busy) return;
    const name = revision === 'bundled' ? dt('deps.price.bundled') : '#' + status?.available?.sequence;
    if (
      (await confirmDialog({
        title: dt('deps.price.confirm'),
        message: dt('deps.price.message', { name }),
        confirm: dt('deps.price.apply'),
      })) &&
      !ctl.aborted
    )
      await run((signal) => applyPricing(revision, signal));
  };
  if (!status && !error) return null;
  const next = status?.available;
  return (
    <Card className="deps-card" data-deps-prices="">
      <div className="deps-card-head">
        <h4 className="settings-group">{dt('deps.price.title')}</h4>
        <button className="btn sm" disabled={busy} onClick={() => void run()}>
          {dt('deps.doctor.refresh')}
        </button>
      </div>
      {error && (
        <div role="alert" className="callout error">
          {error}
        </div>
      )}
      {status && (
        <>
          <dl className="perf-facts">
            <dt>{dt('deps.price.active')}</dt>
            <dd>
              {status.active ? '#' + status.active.sequence : dt('deps.price.bundled')} ·{' '}
              <span className="mono">{status.version.slice(0, 12)}</span>
            </dd>
            {status.attemptedAt && (
              <>
                <dt>{dt('deps.price.attempt')}</dt>
                <dd>
                  <When iso={status.attemptedAt} />
                </dd>
              </>
            )}
            {status.checkedAt && (
              <>
                <dt>{dt('deps.price.success')}</dt>
                <dd>
                  <When iso={status.checkedAt} />
                </dd>
              </>
            )}
            {next && (
              <>
                <dt>{dt('deps.price.available')}</dt>
                <dd>
                  #{next.sequence} · {next.signer} · <span className="mono">{next.version.slice(0, 12)}</span>
                </dd>
                <dt>{dt('deps.price.verified')}</dt>
                <dd>
                  <When iso={next.verifiedAt} />
                </dd>
                <dt>{dt('deps.price.expires')}</dt>
                <dd>
                  <When iso={next.expiresAt} />
                </dd>
              </>
            )}
          </dl>
          {status.automatic && status.configured && !status.offline && <div className="setting-desc">{dt('deps.price.scheduled')}</div>}
          {status.failure && !error && <div className="callout error">{depsErrorText(new ApiError(status.failure))}</div>}
          {status.configured && !status.offline && (
            <button className="btn sm" disabled={busy} onClick={() => void run(checkPricing)}>
              {dt('deps.price.check')}
            </button>
          )}
          {status.unavailable?.active && <div className="callout warning">{dt('deps.price.lostSelection')}</div>}
          {status.unavailable?.available && <div className="callout warning">{dt('deps.price.lostCandidate')}</div>}
          {status.stale && <div className="callout warning">{dt('deps.price.stale')}</div>}
          {
            <>
              <div className="setting-desc">{dt('deps.price.files')}</div>
              <input
                type="file"
                multiple
                accept=".json,.sig"
                aria-label={dt('deps.price.files')}
                disabled={busy}
                onChange={(e) => setFiles(Array.from(e.currentTarget.files ?? []))}
              />
              <button className="btn sm" disabled={busy || !files.length} onClick={() => void run(stage)}>
                {dt('deps.price.verify')}
              </button>
              {next && next.revision !== status.active?.revision && (
                <button className="btn sm" disabled={busy} onClick={() => void apply(next.revision)}>
                  {dt('deps.price.apply')}
                </button>
              )}
              {(status.active || status.unavailable?.active) && (
                <button className="btn sm" disabled={busy} onClick={() => void apply('bundled')}>
                  {dt('deps.price.reset')}
                </button>
              )}
            </>
          }
        </>
      )}
    </Card>
  );
}

export function DependenciesPanel() {
  const [checking, setChecking] = useState(false);
  const [rollingBackId, setRollingBackId] = useState<ManagedDepId | null>(null);
  const [editing, setEditing] = useState<{ dep: ManagedDepDoctorItem; revision?: string; lifetime: AbortSignal } | null>(null);
  const [checkResult, setCheckResult] = useState<DepsCheckResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The registry's entries name the hub's providers (read, not loaded, here:
  // the AI providers' page and the model pickers load them).
  const providers = useProviders((s) => s.providers);
  const providersRev = useProviders((s) => s.rev);
  const machinesSig = useStore((s) => s.order.map((id) => `${id}:${s.machines[id]?.status ?? ''}`).join(','));
  const providerNames = new Map(providers.map((p) => [p.id, providerName(p, (kind) => agentKind(kind)?.title)]));

  const report = useReport(getDepsDoctor, JSON.stringify([providersRev, machinesSig]));
  useLayoutEffect(() => {
    setChecking(false);
    setRollingBackId(null);
    setEditing(null);
    setCheckResult(null);
    setError(null);
  }, [report.access]);
  const doctor = report.value;
  const overridesInvalid = doctor?.overridesInvalid;
  const refreshing = report.pending;
  const loading = refreshing && !doctor;
  const issue = error || (report.error ? depsErrorText(report.error) : null);

  const onRefresh = () => {
    setError(null);
    report.refresh();
  };
  const onCheckUpdates = async () => {
    const signal = report.signal();
    if (!signal || signal.aborted || checking) return;
    setChecking(true);
    setError(null);
    setCheckResult(null);
    try {
      const result = await checkDepsUpdates(undefined, signal);
      if (signal.aborted) return;
      setCheckResult(result);
      report.refresh();
    } catch (error) {
      if (!signal.aborted) setError(depsErrorText(error));
    } finally {
      if (!signal.aborted) setChecking(false);
    }
  };
  const onSaved = () => {
    setEditing(null);
    setError(null);
    report.refresh();
  };

  if (loading) {
    return (
      <div className="muted small" data-deps-loading>
        {dt('deps.doctor.loading')}
      </div>
    );
  }

  // Why a change cannot be made, and why updates cannot be checked for.

  const mutateReason: DisabledReason | undefined = overridesInvalid ? { text: dt('deps.error.overrides_invalid') } : undefined;
  const checkReason: DisabledReason | undefined =
    doctor?.manifestCacheIssue === 'invalid'
      ? { text: dt('deps.error.manifest_cache_invalid') }
      : doctor?.offline
        ? { text: dt('deps.channel.offlineNote') }
        : doctor?.channel === 'pinned' && !doctor?.manifestUrl
          ? { text: dt('deps.channel.airgapNote') }
          : undefined;
  const override = (dep: ManagedDepDoctorItem) => {
    const lifetime = report.signal();
    if (!lifetime || overridesInvalid) return;
    setError(null);
    setEditing({ dep, revision: doctor?.overrideRevision, lifetime });
  };
  const rollback = async (dep: ManagedDepDoctorItem) => {
    const pinned = dep.override;
    const signal = report.signal();
    if (!signal || signal.aborted || rollingBackId || !pinned) return;
    // The pin, who made it and why are lost: said first.
    const ok = await confirmDialog({
      title: dt('deps.override.rollbackTitle', { dep: depLabel(dep.id) }),
      message: dt('deps.override.rollbackConfirm', {
        dep: depLabel(dep.id),
        version: dep.effectiveVersion,
        by: pinned.pinnedBy,
        reason: pinned.reason ? ` (${pinned.reason})` : '',
      }),
      confirm: dt('deps.override.rollback'),
      danger: true,
    });
    if (!ok || signal.aborted) return;
    setRollingBackId(dep.id);
    setError(null);
    try {
      await rollbackDepOverride(dep.id, { expectedRevision: doctor?.overrideRevision, signal });
      if (!signal.aborted) report.refresh();
    } catch (error) {
      if (!signal.aborted) setError(depsErrorText(error));
    } finally {
      if (!signal.aborted) setRollingBackId(null);
    }
  };

  const depColumns: TableColumn<ManagedDepDoctorItem>[] = [
    {
      key: 'dep',
      header: dt('deps.table.dep'),
      width: 'minmax(10rem, 1.4fr)',
      cell: (dep) => (
        <div className="deps-cell">
          <span className="ellipsis">{depLabel(dep.id)}</span>
          {dep.override && (
            <span className="muted small ellipsis" data-dep-pinned>
              <When iso={dep.override.pinnedAt} words={(when) => dt('deps.override.pinnedMeta', { by: dep.override!.pinnedBy, when })} />
              {dep.override.reason ? ` · ${dep.override.reason}` : ''}
            </span>
          )}
        </div>
      ),
    },
    {
      key: 'active',
      header: dt('deps.table.active'),
      width: 'minmax(9rem, 1.2fr)',
      cell: (dep) => (
        <div className="deps-cell">
          <span className="ellipsis">
            <span className="mono">{dep.effectiveVersion}</span> <span className="muted small">({sourceLabel(dep.source)})</span>
          </span>
          {/* Where else a version comes from, when it is another one. */}
          <OtherVersions dep={dep} />
        </div>
      ),
    },
    {
      key: 'status',
      header: dt('deps.table.status'),
      width: 'minmax(7rem, 1fr)',
      cell: (dep) => (
        <span data-dep-status={dep.status}>
          <StatusBadge status={depStatus(dep.status)}>{statusLabel(dep.status)}</StatusBadge>
        </span>
      ),
    },
    {
      key: 'actions',
      header: dt('deps.table.actions'),
      width: 'max-content',
      cell: (dep) => {
        const isRollingBack = rollingBackId === dep.id;
        return (
          <span className="deps-actions">
            <IconButton
              icon={SlidersHorizontal}
              label={dt('deps.override.button')}
              hasPopup="dialog"
              data-dep-override-btn={dep.id}
              disabledReason={mutateReason}
              onPress={() => override(dep)}
            />
            {dep.override && (
              <IconButton
                icon={RotateCcw}
                label={isRollingBack ? dt('deps.override.rollingBack') : dt('deps.override.rollback')}
                busy={isRollingBack}
                data-dep-rollback-btn={dep.id}
                disabledReason={mutateReason ?? (isRollingBack ? 'running' : undefined)}
                onPress={() => void rollback(dep)}
              />
            )}
          </span>
        );
      },
    },
  ];

  const machineColumns: TableColumn<MachineDepDoctorItem>[] = [
    {
      key: 'machine',
      header: dt('deps.doctor.machine'),
      width: 'minmax(7rem, 1.2fr)',
      compare: (a, b) => a.label.localeCompare(b.label),
      cell: (m) => <span className="ellipsis">{m.label}</span>,
    },
    {
      key: 'connection',
      header: dt('deps.doctor.connection'),
      width: 'minmax(6rem, 1fr)',
      cell: (m) => (
        <span data-doctor-connection={m.status}>
          <StatusBadge status={machineStatus(m.status)}>{connectionLabel(m.status)}</StatusBadge>
        </span>
      ),
    },
    {
      key: 'platform',
      header: dt('deps.doctor.platform'),
      width: 'minmax(5rem, 0.8fr)',
      cell: (m) => <span className="mono ellipsis">{m.platform ?? '–'}</span>,
    },
    {
      key: 'core',
      header: dt('deps.doctor.core'),
      width: 'minmax(6rem, 1fr)',
      cell: (m) => (
        <span className="ellipsis" data-doctor-core={m.core?.kind ?? ''}>
          {m.core
            ? `${t(m.core.kind === 'internal' ? 'core.kind.internal' : 'core.kind.herdrCore')} ${coreVersion(m.core.version)}`.trim()
            : '–'}
        </span>
      ),
    },
    {
      key: 'sdk',
      header: dt('deps.doctor.sdk'),
      width: 'minmax(8rem, 1.2fr)',
      cell: (m) => (
        <div className="deps-cell" data-doctor-sdk={m.sdk.state}>
          <StatusBadge status={SDK_STATUS[m.sdk.state] ?? 'unavailable'}>
            {word('deps.doctor.sdk', m.sdk.state, 'deps.doctor.sdk.unknown')}
            {m.sdk.version ? ` ${m.sdk.version}` : ''}
          </StatusBadge>
          {m.sdk.errorCode && (
            <Tooltip content={dt('deps.doctor.errorCode', { code: m.sdk.errorCode })}>
              <span className="muted small ellipsis" data-doctor-sdk-error data-code={m.sdk.errorCode}>
                {codeWords(m.sdk.errorCode, 'deps.doctor.sdk.errorOther')}
              </span>
            </Tooltip>
          )}
          {m.sdk.checkedAt && (
            <span className="muted small ellipsis">
              <When iso={m.sdk.checkedAt} words={(when) => dt('deps.doctor.checkedAt', { when })} />
            </span>
          )}
        </div>
      ),
    },
    {
      key: 'clis',
      header: dt('deps.doctor.clis'),
      width: 'minmax(8rem, 1.4fr)',
      cell: (m) => (
        <span className="small ellipsis" data-doctor-clis>
          {m.clis.length > 0
            ? m.clis
                .map((c) => {
                  const name = agentKind(c.kind)?.title ?? c.kind;
                  if (c.version) return dt('deps.doctor.cliVersion', { name, version: c.version });
                  return c.available ? name : dt('deps.doctor.cliMissing', { name });
                })
                .join(', ')
            : '–'}
        </span>
      ),
    },
  ];

  return (
    <div className="deps-panel" data-deps-panel>
      {overridesInvalid && (
        <div className="callout warning">
          <AlertTriangle />
          <span>{dt('deps.error.overrides_invalid')}</span>
        </div>
      )}

      {issue && (
        <div className="callout error" role="alert" data-deps-error>
          <AlertTriangle />
          <span>{issue}</span>
        </div>
      )}

      {checkResult && doctor?.manifest.seq === checkResult.seq && doctor.manifest.channel === checkResult.channel && (
        <div className="callout" role="status" data-deps-check-result>
          <CheckCircle2 className="deps-done" />
          <span>
            {checkResult.changed.length === 0
              ? dt('deps.channel.upToDate', { seq: checkResult.seq, channel: channelName(checkResult.channel) })
              : dt('deps.channel.updated', {
                  seq: checkResult.seq,
                  channel: channelName(checkResult.channel),
                  count: checkResult.changed.length,
                })}
          </span>
        </div>
      )}

      {/* 1. Update Channel Summary */}
      <Card className="deps-card" data-deps-channel-summary="">
        <div className="deps-card-head">
          <h4 className="settings-group">{dt('deps.channel.title')}</h4>
          <ActionBar
            label={dt('deps.channel.title')}
            items={[
              {
                id: 'refresh',
                label: dt('deps.doctor.refresh'),
                icon: RefreshCw,
                kind: 'text',
                priority: 1,
                busy: refreshing,
                onPress: () => void onRefresh(),
              },
              {
                id: 'check',
                label: checking ? dt('deps.channel.checking') : dt('deps.channel.checkButton'),
                icon: RefreshCw,
                kind: 'text',
                priority: 2,
                busy: checking,
                disabledReason: checkReason,
                onPress: () => void onCheckUpdates(),
              },
            ]}
          />
        </div>

        {doctor && (
          <>
            <dl className="perf-facts">
              <dt>{dt('deps.channel.current')}</dt>
              <dd data-deps-channel-value>
                <span className="tag">{channelName(doctor.channel)}</span>{' '}
                <span className="muted small">{doctor.autoCheck ? dt('deps.channel.autoCheckOn') : dt('deps.channel.autoCheckOff')}</span>
              </dd>
              <dt>{dt('deps.channel.manifestSeq')}</dt>
              <dd className="mono" data-deps-manifest-seq>
                {doctor.manifest.seq > 0 ? `#${doctor.manifest.seq}` : '–'}
              </dd>
              <dt>{dt('deps.channel.lastChecked')}</dt>
              <dd data-deps-last-checked>
                {doctor.manifest.checkedAt ? <When iso={doctor.manifest.checkedAt} /> : dt('deps.channel.neverChecked')}
              </dd>
              {doctor.manifestUrl && (
                <>
                  <dt>{dt('deps.channel.mirror')}</dt>
                  <dd className="mono">{doctor.manifestUrl}</dd>
                </>
              )}
            </dl>
            {doctor.manifestCacheIssue && (
              <div className="callout warning">
                <AlertTriangle />
                <span>
                  {dt(doctor.manifestCacheIssue === 'invalid' ? 'deps.error.manifest_cache_invalid' : 'deps.channel.cacheUnverified')}
                </span>
              </div>
            )}
            {doctor.offline && (
              <div className="callout warning" data-deps-offline-note>
                <AlertTriangle />
                <span>{dt('deps.channel.offlineNote')}</span>
              </div>
            )}
            {!doctor.offline && doctor.channel === 'pinned' && !doctor.manifestUrl && (
              <div className="callout" data-deps-airgap-note>
                <ShieldAlert />
                <span>{dt('deps.channel.airgapNote')}</span>
              </div>
            )}
          </>
        )}
      </Card>

      <Prices />

      {/* 2. Managed Dependencies: the version in use, its state, and an override (in a dialog) or its rollback. */}
      <Card className="deps-card" data-deps-table-section="">
        <h4 className="settings-group">{dt('deps.table.title')}</h4>
        <div className="deps-table" data-deps-table>
          <Table<ManagedDepDoctorItem>
            label={dt('deps.table.title')}
            items={doctor?.dependencies ?? []}
            getKey={(dep) => dep.id}
            textValue={(dep) => depLabel(dep.id)}
            columns={depColumns}
            rowMenu={({ items: [dep] }) =>
              dep
                ? [
                    {
                      label: dt('deps.override.button'),
                      icon: <SlidersHorizontal />,
                      disabled: !!mutateReason,
                      disabledReason: mutateReason,
                      run: () => override(dep),
                    },
                    ...(dep.override
                      ? [
                          {
                            label: dt('deps.override.rollback'),
                            icon: <RotateCcw />,
                            disabled: !!mutateReason || rollingBackId === dep.id,
                            disabledReason: mutateReason,
                            run: () => void rollback(dep),
                          },
                        ]
                      : []),
                  ]
                : []
            }
          />
        </div>
      </Card>

      {editing && !overridesInvalid && (
        <OverrideDialog
          lifetime={editing.lifetime}
          dep={editing.dep}
          expectedRevision={editing.revision}
          offline={Boolean(doctor?.offline)}
          onCancel={() => setEditing(null)}
          onSaved={onSaved}
        />
      )}

      {/* 3. Dependency Doctor Matrix (Hub Providers & Machines) */}
      {doctor && (
        <Card className="deps-card" data-deps-doctor-section="">
          <h4 className="settings-group">{dt('deps.doctor.title')}</h4>
          <p className="setting-desc">{dt('deps.doctor.note')}</p>

          {doctor.hubProviders.length > 0 && (
            <div className="deps-providers" data-deps-doctor-providers>
              <span className="muted small">{dt('deps.doctor.hubProviders')}:</span>
              {doctor.hubProviders.map((p) => {
                const isolation = p.isolation ? word('deps.doctor.isolation', p.isolation, 'deps.doctor.isolation.other') : undefined;
                const label = isolation
                  ? dt('deps.doctor.provider.withIsolation', { name: providerLabel(p, providerNames), isolation })
                  : undefined;
                return (
                  <span key={p.id} data-doctor-provider={p.id}>
                    <StatusBadge
                      status={providerStatus(p)}
                      title={
                        p.available ? dt('deps.doctor.provider.available') : codeWords(p.reason ?? '', 'deps.doctor.provider.unavailable')
                      }
                    >
                      {label ?? providerLabel(p, providerNames)}
                    </StatusBadge>
                  </span>
                );
              })}
            </div>
          )}

          {doctor.machines.length === 0 ? (
            <div className="muted small">{dt('deps.doctor.noMachines')}</div>
          ) : (
            <div className="deps-table" data-deps-doctor-machines>
              <Table<MachineDepDoctorItem>
                label={dt('deps.doctor.title')}
                items={doctor.machines}
                getKey={(m) => m.id}
                textValue={(m) => m.label}
                columns={machineColumns}
              />
            </div>
          )}
        </Card>
      )}
    </div>
  );
}
