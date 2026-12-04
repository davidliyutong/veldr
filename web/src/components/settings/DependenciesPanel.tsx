// Standalone settings panel for managed external dependency update channels,
// manual version overrides with rollback, offline ACP fallback policy, and
// Dependency Doctor diagnostics (/api/p/deps/*).
//
// Uses canonical CSS design tokens only (zero hardcoded hex/rgb colors) and
// resolves labels via hasMessage(k) ? t(k) : depsEn[k] so it works both before
// and after depsEn/depsZhCN are spread into web/src/i18n/{en,zh-CN}.ts.
import { useCallback, useEffect, useState, type CSSProperties, type FormEvent } from 'react';
import { AlertTriangle, CheckCircle2, RefreshCw, RotateCcw, ShieldAlert, SlidersHorizontal } from 'lucide-react';
import { ApiError, errorText } from '../../lib/api';
import {
  checkDepsUpdates,
  getDepsDoctor,
  getDepsStatus,
  rollbackDepOverride,
  setDepOverride,
  type DepHealthStatus,
  type DependencyDoctorReport,
  type DepsChannel,
  type DepsCheckResponse,
  type DepsOverrideRequest,
  type DepsStatusResponse,
  type ManagedDepDoctorItem,
  type ManagedDepId,
  type PinSource,
} from '../../lib/depsApi';
import { hasMessage, t } from '../../i18n';
import { depsEn, type DepsMessageKey } from '../../i18n/deps.en';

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

function depsErrorText(e: unknown): string {
  if (e instanceof ApiError) {
    const k = `deps.error.${e.code}` as DepsMessageKey;
    if (k in depsEn) return dt(k);
  }
  return errorText(e);
}

const CHANNEL_LABEL_KEY: Record<DepsChannel, DepsMessageKey> = {
  pinned: 'settings.deps.channel.pinned',
  stable: 'settings.deps.channel.stable',
  beta: 'settings.deps.channel.beta',
};

const DEP_LABEL_KEY: Record<ManagedDepId, DepsMessageKey> = {
  'claude-agent-sdk': 'deps.dep.claude-agent-sdk',
  'subscription-gates': 'deps.dep.subscription-gates',
  'code-server': 'deps.dep.code-server',
  'ai-runtime': 'deps.dep.ai-runtime',
  'model-catalog': 'deps.dep.model-catalog',
};

const SOURCE_LABEL_KEY: Record<PinSource, DepsMessageKey> = {
  compiled: 'deps.source.compiled',
  manifest: 'deps.source.manifest',
  override: 'deps.source.override',
};

const STATUS_LABEL_KEY: Record<DepHealthStatus, DepsMessageKey> = {
  ok: 'deps.status.ok',
  update_available: 'deps.status.update_available',
  overridden: 'deps.status.overridden',
  degraded: 'deps.status.degraded',
};

const SDK_STATE_KEY: Record<'ready' | 'failed' | 'unknown', DepsMessageKey> = {
  ready: 'deps.doctor.sdk.ready',
  failed: 'deps.doctor.sdk.failed',
  unknown: 'deps.doctor.sdk.unknown',
};

function statusBadgeStyle(status: DepHealthStatus): CSSProperties {
  const colorVar =
    status === 'ok'
      ? 'var(--done)'
      : status === 'update_available'
        ? 'var(--accent)'
        : status === 'overridden'
          ? 'var(--warning)'
          : 'var(--error)';
  return {
    borderColor: colorVar,
    color: colorVar,
  };
}

const panelWrapStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: '14px',
};

const cardStyle: CSSProperties = {
  border: '1px solid var(--line)',
  borderRadius: 'var(--radius)',
  background: 'var(--bg-1)',
  padding: '12px 14px',
  display: 'flex',
  flexDirection: 'column',
  gap: '10px',
};

const headerRowStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: '8px',
  flexWrap: 'wrap',
};

const actionsRowStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: '6px',
  flexWrap: 'wrap',
};

const tableStyle: CSSProperties = {
  width: '100%',
  borderCollapse: 'collapse',
  fontSize: 'var(--fs-md)',
  fontVariantNumeric: 'tabular-nums',
};

const thStyle: CSSProperties = {
  textAlign: 'left',
  padding: '6px 10px 6px 0',
  color: 'var(--fg-dim)',
  borderBottom: '1px solid var(--line)',
  fontWeight: 500,
  fontSize: 'var(--fs-sm)',
};

const tdStyle: CSSProperties = {
  padding: '8px 10px 8px 0',
  borderBottom: '1px solid var(--line)',
  verticalAlign: 'top',
};

const formBoxStyle: CSSProperties = {
  marginTop: '6px',
  padding: '10px 12px',
  border: '1px solid var(--line-2)',
  borderRadius: 'var(--radius)',
  background: 'var(--bg-2)',
  display: 'flex',
  flexDirection: 'column',
  gap: '8px',
};

const formGridStyle: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(14rem, 1fr))',
  gap: '8px',
};

const fieldLabelStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: '4px',
  fontSize: 'var(--fs-sm)',
  color: 'var(--fg-dim)',
};

const checkLabelStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: '6px',
  fontSize: 'var(--fs-sm)',
  color: 'var(--fg)',
};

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

export function DependenciesPanel({ viewOnly = false, isAdmin = !viewOnly }: DependenciesPanelProps) {
  const [status, setStatus] = useState<DepsStatusResponse | null>(null);
  const [doctor, setDoctor] = useState<DependencyDoctorReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [checking, setChecking] = useState(false);
  const [savingId, setSavingId] = useState<ManagedDepId | null>(null);
  const [rollingBackId, setRollingBackId] = useState<ManagedDepId | null>(null);
  const [editingId, setEditingId] = useState<ManagedDepId | null>(null);
  const [form, setForm] = useState<OverrideFormState>(EMPTY_FORM);
  const [checkResult, setCheckResult] = useState<DepsCheckResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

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
  }, [loadAll]);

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

  const openOverrideForm = useCallback((dep: ManagedDepDoctorItem) => {
    setEditingId((cur) => (cur === dep.id ? null : dep.id));
    setForm({
      ...EMPTY_FORM,
      version: dep.overrideVersion ?? dep.effectiveVersion,
    });
    setError(null);
  }, []);

  const onSubmitOverride = useCallback(
    async (e: FormEvent, depId: ManagedDepId) => {
      e.preventDefault();
      if (!canMutate || savingId) return;
      setSavingId(depId);
      setError(null);
      try {
        const payload: DepsOverrideRequest = {
          id: depId,
          ...(form.version.trim() ? { version: form.version.trim() } : {}),
          ...(form.reason.trim() ? { reason: form.reason.trim() } : {}),
        };
        if (depId === 'claude-agent-sdk') {
          if (form.resolveFromRegistry) {
            payload.resolveFromRegistry = true;
            payload.confirmUnverifiedPin = form.confirmUnverifiedPin;
          } else {
            if (form.integrity.trim()) payload.integrity = form.integrity.trim();
            if (form.entrySha256.trim()) payload.entrySha256 = form.entrySha256.trim();
          }
        } else if (depId === 'subscription-gates') {
          if (form.minVersion.trim()) payload.minVersion = form.minVersion.trim();
        } else {
          if (form.sha256.trim()) payload.sha256 = form.sha256.trim();
        }
        const res = await setDepOverride(payload);
        setStatus(res.status);
        setEditingId(null);
        setForm(EMPTY_FORM);
        const doc = await getDepsDoctor();
        setDoctor(doc);
      } catch (err) {
        setError(depsErrorText(err));
      } finally {
        setSavingId(null);
      }
    },
    [canMutate, form, savingId],
  );

  const onRollback = useCallback(
    async (depId: ManagedDepId) => {
      if (!canMutate || rollingBackId) return;
      setRollingBackId(depId);
      setError(null);
      try {
        const res = await rollbackDepOverride(depId);
        setStatus(res.status);
        if (editingId === depId) setEditingId(null);
        const doc = await getDepsDoctor();
        setDoctor(doc);
      } catch (err) {
        setError(depsErrorText(err));
      } finally {
        setRollingBackId(null);
      }
    },
    [canMutate, editingId, rollingBackId],
  );

  if (loading) {
    return (
      <div className="muted small" data-deps-loading>
        {dt('deps.doctor.loading')}
      </div>
    );
  }

  const checkDisabled = !canMutate || checking || Boolean(status?.offline) || (status?.channel === 'pinned' && !status?.manifestUrl);

  return (
    <div style={panelWrapStyle} data-deps-panel>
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
          <CheckCircle2 style={{ color: 'var(--done)' }} />
          <span>
            {checkResult.changed.length === 0
              ? dt('deps.channel.upToDate', { seq: checkResult.seq, channel: checkResult.channel })
              : dt('deps.channel.updated', {
                  seq: checkResult.seq,
                  channel: checkResult.channel,
                  count: checkResult.changed.length,
                })}
          </span>
        </div>
      )}

      {/* 1. Update Channel Summary */}
      <section style={cardStyle} data-deps-channel-summary>
        <div style={headerRowStyle}>
          <h4 className="settings-group" style={{ margin: 0 }}>
            {dt('deps.channel.title')}
          </h4>
          <div style={actionsRowStyle}>
            <button type="button" className="sm" disabled={checkDisabled} data-deps-check-btn onClick={() => void onCheckUpdates()}>
              <RefreshCw /> {checking ? dt('deps.channel.checking') : dt('deps.channel.checkButton')}
            </button>
            <button type="button" className="ghost sm" data-deps-refresh-btn onClick={() => void loadAll()}>
              {dt('deps.channel.refreshButton')}
            </button>
          </div>
        </div>

        {status && (
          <>
            <dl className="perf-facts">
              <dt>{dt('deps.channel.current')}</dt>
              <dd data-deps-channel-value>
                <span className="tag">{dt(CHANNEL_LABEL_KEY[status.channel])}</span>{' '}
                <span className="muted small">{status.autoCheck ? dt('deps.channel.autoCheckOn') : dt('deps.channel.autoCheckOff')}</span>
              </dd>
              <dt>{dt('deps.channel.manifestSeq')}</dt>
              <dd className="mono" data-deps-manifest-seq>
                {status.manifestSeq > 0 ? `#${status.manifestSeq}` : '–'}
              </dd>
              <dt>{dt('deps.channel.lastChecked')}</dt>
              <dd className="mono">{status.lastCheckedAt ?? dt('deps.channel.neverChecked')}</dd>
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
      </section>

      {/* 2. Managed Dependencies Table + Inline Override Form + Rollback */}
      <section style={cardStyle} data-deps-table-section>
        <h4 className="settings-group" style={{ margin: 0 }}>
          {dt('deps.table.title')}
        </h4>
        <table style={tableStyle} data-deps-table>
          <thead>
            <tr>
              <th scope="col" style={thStyle}>
                {dt('deps.table.dep')}
              </th>
              <th scope="col" style={thStyle}>
                {dt('deps.table.compiled')}
              </th>
              <th scope="col" style={thStyle}>
                {dt('deps.table.manifest')}
              </th>
              <th scope="col" style={thStyle}>
                {dt('deps.table.override')}
              </th>
              <th scope="col" style={thStyle}>
                {dt('deps.table.active')}
              </th>
              <th scope="col" style={thStyle}>
                {dt('deps.table.status')}
              </th>
              <th scope="col" style={thStyle}>
                {dt('deps.table.actions')}
              </th>
            </tr>
          </thead>
          <tbody>
            {(doctor?.dependencies ?? []).map((dep) => {
              const isEditing = editingId === dep.id;
              const isRollingBack = rollingBackId === dep.id;
              const isSaving = savingId === dep.id;
              return (
                <tr key={dep.id} data-dep-row={dep.id}>
                  <td style={tdStyle}>
                    <div>{dt(DEP_LABEL_KEY[dep.id])}</div>
                    {dep.override && (
                      <div className="muted small">
                        {dt('deps.override.pinnedMeta', { by: dep.override.pinnedBy, at: dep.override.pinnedAt })}
                        {dep.override.reason ? ` · ${dep.override.reason}` : ''}
                      </div>
                    )}
                    {isEditing && (
                      <form style={formBoxStyle} data-dep-override-form={dep.id} onSubmit={(ev) => void onSubmitOverride(ev, dep.id)}>
                        <div className="callout warning" role="note" data-dep-override-warning>
                          <AlertTriangle />
                          <span>{dt('deps.override.warning')}</span>
                        </div>
                        <div style={formGridStyle}>
                          <label style={fieldLabelStyle}>
                            <span>{dt('deps.override.version')}</span>
                            <input
                              className="input mono"
                              name="version"
                              value={form.version}
                              onChange={(ev) => setForm((prev) => ({ ...prev, version: ev.target.value }))}
                              required={dep.id !== 'subscription-gates'}
                            />
                          </label>

                          {dep.id === 'claude-agent-sdk' && !form.resolveFromRegistry && (
                            <>
                              <label style={fieldLabelStyle}>
                                <span>{dt('deps.override.integrity')}</span>
                                <input
                                  className="input mono"
                                  name="integrity"
                                  value={form.integrity}
                                  onChange={(ev) => setForm((prev) => ({ ...prev, integrity: ev.target.value }))}
                                  required
                                />
                              </label>
                              <label style={fieldLabelStyle}>
                                <span>{dt('deps.override.entrySha256')}</span>
                                <input
                                  className="input mono"
                                  name="entrySha256"
                                  value={form.entrySha256}
                                  onChange={(ev) => setForm((prev) => ({ ...prev, entrySha256: ev.target.value }))}
                                  required
                                />
                              </label>
                            </>
                          )}

                          {dep.id === 'subscription-gates' && (
                            <label style={fieldLabelStyle}>
                              <span>{dt('deps.override.minVersion')}</span>
                              <input
                                className="input mono"
                                name="minVersion"
                                value={form.minVersion}
                                onChange={(ev) => setForm((prev) => ({ ...prev, minVersion: ev.target.value }))}
                                required
                              />
                            </label>
                          )}

                          {dep.id !== 'claude-agent-sdk' && dep.id !== 'subscription-gates' && (
                            <label style={fieldLabelStyle}>
                              <span>{dt('deps.override.sha256')}</span>
                              <input
                                className="input mono"
                                name="sha256"
                                value={form.sha256}
                                onChange={(ev) => setForm((prev) => ({ ...prev, sha256: ev.target.value }))}
                              />
                            </label>
                          )}

                          <label style={fieldLabelStyle}>
                            <span>{dt('deps.override.reason')}</span>
                            <input
                              className="input"
                              name="reason"
                              value={form.reason}
                              onChange={(ev) => setForm((prev) => ({ ...prev, reason: ev.target.value }))}
                            />
                          </label>
                        </div>

                        {dep.id === 'claude-agent-sdk' && !status?.offline && (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                            <label style={checkLabelStyle}>
                              <input
                                type="checkbox"
                                checked={form.resolveFromRegistry}
                                onChange={(ev) =>
                                  setForm((prev) => ({
                                    ...prev,
                                    resolveFromRegistry: ev.target.checked,
                                    confirmUnverifiedPin: ev.target.checked ? prev.confirmUnverifiedPin : false,
                                  }))
                                }
                              />
                              <span>{dt('deps.override.resolveFromRegistry')}</span>
                            </label>
                            {form.resolveFromRegistry && (
                              <label style={checkLabelStyle}>
                                <input
                                  type="checkbox"
                                  checked={form.confirmUnverifiedPin}
                                  onChange={(ev) => setForm((prev) => ({ ...prev, confirmUnverifiedPin: ev.target.checked }))}
                                />
                                <span>{dt('deps.override.confirmUnverified')}</span>
                              </label>
                            )}
                          </div>
                        )}

                        <div style={actionsRowStyle}>
                          <button type="submit" className="sm" disabled={isSaving} data-dep-override-save={dep.id}>
                            {isSaving ? dt('deps.override.saving') : dt('deps.override.save')}
                          </button>
                          <button type="button" className="ghost sm" onClick={() => setEditingId(null)}>
                            {dt('deps.override.cancel')}
                          </button>
                        </div>
                      </form>
                    )}
                  </td>
                  <td style={tdStyle} className="mono">
                    {dep.compiledVersion}
                  </td>
                  <td style={tdStyle} className="mono">
                    {dep.manifestVersion ?? '–'}
                  </td>
                  <td style={tdStyle} className="mono">
                    {dep.overrideVersion ?? '–'}
                  </td>
                  <td style={tdStyle}>
                    <span className="mono">{dep.effectiveVersion}</span>{' '}
                    <span className="muted small">({dt(SOURCE_LABEL_KEY[dep.source])})</span>
                  </td>
                  <td style={tdStyle}>
                    <span className="tag" style={statusBadgeStyle(dep.status)} data-dep-status={dep.status}>
                      {dt(STATUS_LABEL_KEY[dep.status])}
                    </span>
                  </td>
                  <td style={tdStyle}>
                    <div style={actionsRowStyle}>
                      <button
                        type="button"
                        className="ghost sm"
                        disabled={!canMutate}
                        data-dep-override-btn={dep.id}
                        onClick={() => openOverrideForm(dep)}
                      >
                        <SlidersHorizontal /> {dt('deps.override.button')}
                      </button>
                      {dep.override && (
                        <button
                          type="button"
                          className="ghost sm"
                          disabled={!canMutate || isRollingBack}
                          data-dep-rollback-btn={dep.id}
                          onClick={() => void onRollback(dep.id)}
                        >
                          <RotateCcw /> {isRollingBack ? dt('deps.override.rollingBack') : dt('deps.override.rollback')}
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>

      {/* 3. Offline / Network-Failure Fallback Policy */}
      {status && (
        <section style={cardStyle} data-deps-fallback-section>
          <h4 className="settings-group" style={{ margin: 0 }}>
            {dt('deps.fallback.title')}
          </h4>
          <dl className="perf-facts">
            <dt>{dt('deps.fallback.policy')}</dt>
            <dd data-deps-fallback-enabled>{status.fallback.enabled ? dt('deps.fallback.enabled') : dt('deps.fallback.disabled')}</dd>
            <dt>{dt('deps.fallback.preferred')}</dt>
            <dd className="mono">{status.fallback.preferred || dt('deps.fallback.auto')}</dd>
            <dt>{dt('deps.fallback.recommended')}</dt>
            <dd className="mono" data-deps-fallback-recommended>
              {status.fallback.recommended ?? dt('deps.fallback.none')}
            </dd>
            <dt>{dt('deps.fallback.candidates')}</dt>
            <dd className="mono">
              {status.fallback.candidates.length > 0 ? status.fallback.candidates.join(', ') : dt('deps.fallback.none')}
            </dd>
          </dl>
        </section>
      )}

      {/* 4. Dependency Doctor Matrix (Hub Providers & Machines) */}
      {doctor && (
        <section style={cardStyle} data-deps-doctor-section>
          <h4 className="settings-group" style={{ margin: 0 }}>
            {dt('deps.doctor.title')}
          </h4>
          <p className="setting-desc" style={{ margin: 0 }}>
            {dt('deps.doctor.note')}
          </p>

          {doctor.hubProviders.length > 0 && (
            <div style={actionsRowStyle} data-deps-doctor-providers>
              <span className="muted small">{dt('deps.doctor.hubProviders')}:</span>
              {doctor.hubProviders.map((p) => (
                <span
                  key={p.id}
                  className="tag mono"
                  style={{ borderColor: p.available ? 'var(--done)' : 'var(--line-2)', color: p.available ? 'var(--fg)' : 'var(--fg-dim)' }}
                >
                  {p.id}
                  {p.isolation ? ` (${p.isolation})` : ''}
                </span>
              ))}
            </div>
          )}

          {doctor.machines.length === 0 ? (
            <div className="muted small">{dt('deps.doctor.noMachines')}</div>
          ) : (
            <table style={tableStyle} data-deps-doctor-machines>
              <thead>
                <tr>
                  <th scope="col" style={thStyle}>
                    {dt('deps.doctor.machine')}
                  </th>
                  <th scope="col" style={thStyle}>
                    {dt('deps.doctor.connection')}
                  </th>
                  <th scope="col" style={thStyle}>
                    {dt('deps.doctor.platform')}
                  </th>
                  <th scope="col" style={thStyle}>
                    {dt('deps.doctor.sdk')}
                  </th>
                  <th scope="col" style={thStyle}>
                    {dt('deps.doctor.clis')}
                  </th>
                </tr>
              </thead>
              <tbody>
                {doctor.machines.map((m) => (
                  <tr key={m.id} data-doctor-machine={m.id}>
                    <td style={tdStyle}>{m.label}</td>
                    <td style={tdStyle} className="mono">
                      {m.status}
                    </td>
                    <td style={tdStyle} className="mono">
                      {m.platform ?? '–'}
                    </td>
                    <td style={tdStyle}>
                      <span
                        className="tag"
                        style={{
                          borderColor:
                            m.sdk.state === 'ready' ? 'var(--done)' : m.sdk.state === 'failed' ? 'var(--error)' : 'var(--line-2)',
                          color: m.sdk.state === 'ready' ? 'var(--done)' : m.sdk.state === 'failed' ? 'var(--error)' : 'var(--fg-dim)',
                        }}
                      >
                        {dt(SDK_STATE_KEY[m.sdk.state])}
                        {m.sdk.version ? ` ${m.sdk.version}` : ''}
                      </span>
                      {m.sdk.errorCode && <span className="muted small mono"> ({m.sdk.errorCode})</span>}
                    </td>
                    <td style={tdStyle} className="mono small">
                      {m.clis.length > 0
                        ? m.clis.map((c) => `${c.kind}${c.version ? `@${c.version}` : c.available ? '' : ' (missing)'}`).join(', ')
                        : '–'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      )}
    </div>
  );
}
