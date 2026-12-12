// Standalone settings panel for managed external dependency update channels,
// manual version overrides with rollback, and Dependency Doctor diagnostics
// (/api/p/deps/*), each a kit Card: the channel with its actions (an
// ActionBar, one line), the dependencies and the machines in the kit's
// Table. An override is set in a dialog (ui/Dialog) opened from its
// dependency's row (its button or its menu); an action the user cannot take
// says why (view only, not an administrator, offline, no mirror). Statuses,
// sources, failure codes and the machines' states are said in words (a code
// a newer hub sends that this UI does not know is said generically, the code
// only in its tooltip), and times as how long ago, the exact time in their
// tooltip.
//
// Styles are settings.css's deps-* rules (no inline styles), and labels
// resolve via hasMessage(k) ? t(k) : depsEn[k] so it works both before and
// after depsEn/depsZhCN are spread into web/src/i18n/{en,zh-CN}.ts.
import { confirmDialog } from '../../dialog';
import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, RefreshCw, RotateCcw, ShieldAlert, SlidersHorizontal } from 'lucide-react';
import { providerName, useProviders } from '../../ai/providers';
import { agentKind } from '../../conversation/kinds';
import { ApiError, errorText, knownCodeText } from '../../lib/api';
import {
  checkDepsUpdates,
  getDepsDoctor,
  getDepsStatus,
  onDepsChanged,
  rollbackDepOverride,
  setDepOverride,
  type DepHealthStatus,
  type DependencyDoctorReport,
  type DepsChannel,
  type DepsCheckResponse,
  type DepsOverrideRequest,
  type DepsStatusResponse,
  type HubProviderDoctorItem,
  type MachineDepDoctorItem,
  type ManagedDepDoctorItem,
  type ManagedDepId,
  type PinSource,
} from '../../lib/depsApi';
import { hasMessage, locale, t } from '../../i18n';
import { coreVersion } from '../../lib/machine';
import { useStore } from '../../state/store';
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
} from '../../ui';
import { depsEn, type DepsMessageKey } from '../../i18n/deps.en';
import { registerPageItems } from './pages';

export interface DependenciesPanelProps {
  /** Read-only viewer mode (disables mutating controls). */
  viewOnly?: boolean;
  /** Whether the caller has administrator access for channel checks and pin overrides. */
  isAdmin?: boolean;
}

function dt(key: DepsMessageKey, vars?: Record<string, string | number>): string {
  if (hasMessage(key)) return t(key, vars);
  let s: string = depsEn[key];
  if (vars) {
    for (const [k, v] of Object.entries(vars)) s = s.split(`{${k}}`).join(String(v));
  }
  return s;
}

/** A word of a vocabulary the hub sends, or the vocabulary's generic word
 * for a value this UI does not know (a newer hub's). */
function word(prefix: string, value: string, fallback: DepsMessageKey): string {
  const k = `${prefix}.${value}` as DepsMessageKey;
  return k in depsEn ? dt(k) : dt(fallback);
}

function depsErrorText(e: unknown): string {
  if (e instanceof ApiError) {
    const k = `deps.error.${e.code}` as DepsMessageKey;
    if (k in depsEn) return dt(k);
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
  dep,
  offline,
  onCancel,
  onSaved,
}: {
  dep: ManagedDepDoctorItem;
  offline: boolean;
  onCancel(): void;
  onSaved(status: DepsStatusResponse): void;
}) {
  const [form, setForm] = useState<OverrideFormState>({ ...EMPTY_FORM, version: dep.overrideVersion ?? dep.effectiveVersion });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = (patch: Partial<OverrideFormState>) => setForm((prev) => ({ ...prev, ...patch }));

  const onSubmit = async () => {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const res = await setDepOverride(overrideRequest(dep.id, form));
      onSaved(res.status);
    } catch (err) {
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

export function DependenciesPanel({ viewOnly = false, isAdmin = !viewOnly }: DependenciesPanelProps) {
  const [status, setStatus] = useState<DepsStatusResponse | null>(null);
  const [doctor, setDoctor] = useState<DependencyDoctorReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [checking, setChecking] = useState(false);
  const [rollingBackId, setRollingBackId] = useState<ManagedDepId | null>(null);
  const [editing, setEditing] = useState<ManagedDepDoctorItem | null>(null);
  const [checkResult, setCheckResult] = useState<DepsCheckResponse | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The registry's entries name the hub's providers (read, not loaded, here:
  // the AI providers' page and the model pickers load them).
  const providers = useProviders((s) => s.providers);
  const providersRev = useProviders((s) => s.rev);
  const machinesSig = useStore((s) => s.order.map((id) => `${id}:${s.machines[id]?.status ?? ''}`).join(','));
  const providerNames = new Map(providers.map((p) => [p.id, providerName(p, (kind) => agentKind(kind)?.title)]));

  const canMutate = !viewOnly && isAdmin;

  const loadAll = useCallback(async (signal?: AbortSignal) => {
    setError(null);
    try {
      const [st, doc] = await Promise.all([getDepsStatus(signal), getDepsDoctor(signal)]);
      if (signal?.aborted) return;
      setStatus(st);
      setDoctor(doc);
    } catch (e) {
      if (signal?.aborted) return;
      setError(depsErrorText(e));
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const ac = new AbortController();
    void loadAll(ac.signal);
    return () => ac.abort();
  }, [loadAll, providersRev, machinesSig]);

  useEffect(() => {
    let ac: AbortController | undefined;
    const off = onDepsChanged(() => {
      ac?.abort();
      ac = new AbortController();
      void loadAll(ac.signal);
    });
    return () => {
      off();
      ac?.abort();
    };
  }, [loadAll]);

  const onRefresh = useCallback(async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await loadAll();
    } finally {
      setRefreshing(false);
    }
  }, [refreshing, loadAll]);

  const onCheckUpdates = useCallback(async () => {
    if (!canMutate || checking) return;
    setChecking(true);
    setError(null);
    setCheckResult(null);
    try {
      const res = await checkDepsUpdates();
      setCheckResult(res);
      setStatus(res.status);
      const doc = await getDepsDoctor();
      setDoctor(doc);
    } catch (e) {
      setError(depsErrorText(e));
    } finally {
      setChecking(false);
    }
  }, [canMutate, checking]);

  const onSaved = useCallback(async (st: DepsStatusResponse) => {
    setStatus(st);
    setEditing(null);
    setError(null);
    try {
      setDoctor(await getDepsDoctor());
    } catch (e) {
      setError(depsErrorText(e));
    }
  }, []);

  const onRollback = useCallback(
    async (depId: ManagedDepId) => {
      if (!canMutate || rollingBackId) return;
      setRollingBackId(depId);
      setError(null);
      try {
        const res = await rollbackDepOverride(depId);
        setStatus(res.status);
        const doc = await getDepsDoctor();
        setDoctor(doc);
      } catch (err) {
        setError(depsErrorText(err));
      } finally {
        setRollingBackId(null);
      }
    },
    [canMutate, rollingBackId],
  );

  if (loading) {
    return (
      <div className="muted small" data-deps-loading>
        {dt('deps.doctor.loading')}
      </div>
    );
  }

  // Why a change cannot be made, and why updates cannot be checked for.
  const mutateReason: DisabledReason | undefined = canMutate ? undefined : viewOnly ? 'viewOnly' : 'noPermission';
  const checkReason: DisabledReason | undefined =
    mutateReason ??
    (status?.offline
      ? { text: dt('deps.channel.offlineNote') }
      : status?.channel === 'pinned' && !status?.manifestUrl
        ? { text: dt('deps.channel.airgapNote') }
        : undefined);
  const override = (dep: ManagedDepDoctorItem) => {
    setError(null);
    setEditing(dep);
  };
  const rollback = async (dep: ManagedDepDoctorItem) => {
    const pinned = dep.override;
    if (!pinned) return;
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
    if (ok) void onRollback(dep.id);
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
      {!canMutate && (
        <div className="callout" role="note" data-deps-admin-note>
          <ShieldAlert />
          <span>{dt('deps.override.adminRequired')}</span>
        </div>
      )}

      {error && (
        <div className="callout error" role="alert" data-deps-error>
          <AlertTriangle />
          <span>{error}</span>
        </div>
      )}

      {checkResult && (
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

        {status && (
          <>
            <dl className="perf-facts">
              <dt>{dt('deps.channel.current')}</dt>
              <dd data-deps-channel-value>
                <span className="tag">{channelName(status.channel)}</span>{' '}
                <span className="muted small">{status.autoCheck ? dt('deps.channel.autoCheckOn') : dt('deps.channel.autoCheckOff')}</span>
              </dd>
              <dt>{dt('deps.channel.manifestSeq')}</dt>
              <dd className="mono" data-deps-manifest-seq>
                {status.manifestSeq > 0 ? `#${status.manifestSeq}` : '–'}
              </dd>
              <dt>{dt('deps.channel.lastChecked')}</dt>
              <dd data-deps-last-checked>{status.lastCheckedAt ? <When iso={status.lastCheckedAt} /> : dt('deps.channel.neverChecked')}</dd>
              {status.manifestUrl && (
                <>
                  <dt>{dt('deps.channel.mirror')}</dt>
                  <dd className="mono">{status.manifestUrl}</dd>
                </>
              )}
            </dl>
            {status.offline && (
              <div className="callout warning" data-deps-offline-note>
                <AlertTriangle />
                <span>{dt('deps.channel.offlineNote')}</span>
              </div>
            )}
            {!status.offline && status.channel === 'pinned' && !status.manifestUrl && (
              <div className="callout" data-deps-airgap-note>
                <ShieldAlert />
                <span>{dt('deps.channel.airgapNote')}</span>
              </div>
            )}
          </>
        )}
      </Card>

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

      {editing && canMutate && (
        <OverrideDialog
          dep={editing}
          offline={Boolean(status?.offline)}
          onCancel={() => setEditing(null)}
          onSaved={(st) => void onSaved(st)}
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

// What the panel shows on the Dependencies page, for the settings' search.
registerPageItems('deps', [
  { label: 'deps.channel.title', keywords: ['manifest', 'mirror'] },
  { label: 'deps.table.title', keywords: ['pin', 'rollback', 'override'] },
  { label: 'deps.doctor.title', keywords: ['doctor'] },
]);
