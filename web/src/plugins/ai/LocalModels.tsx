// The local engine's page in Settings › AI › Providers (a provider panel,
// web/src/ai/panels.ts): whether the engine runs here and on what, and its
// models, each downloaded, verified and removed here. The completion
// models are marked for the hardware they suit. Removing what costs a
// download to get back asks first, naming its size and the purposes that
// use it; cancelling a download under way is held (the guards of
// docs/features/52-ui-components.md).

import { useEffect, useState } from 'react';
import { Download, Trash2, X } from 'lucide-react';
import { purposeTitle } from '../../ai/labels';
import { confirmDialog } from '../../dialog';
import { t, type MessageKey } from '../../i18n';
import { useSettings } from '../../settings';
import { LoadingState } from '../../ui';
import { HoldButton } from '../../ui/HoldButton';
import type { ProviderPanelProps } from '../../ai/panels';
import { usePluginOn } from '../registry';
import { aiApi, aiErrorText, formatBytes, reasonText, type RuntimeInstallStatus } from './api';
import { useAi } from './state';
import './ai.css';

type Engine = { available: boolean; activeBackend?: 'metal' | 'cuda' | 'cpu'; fallback?: boolean; reason?: string };

/** The purposes set to the local model id (`purpose.<id>` = `local/<model>`),
 * by their names. */
export function purposesUsing(model: string): string[] {
  const out: string[] = [];
  for (const [key, st] of Object.entries(useSettings.getState().values)) {
    if (!key.startsWith('purpose.') || st?.value !== `local/${model}`) continue;
    out.push(purposeTitle({ id: key.slice('purpose.'.length), needs: 'text' }));
  }
  return out;
}

/** Asks before removing what is downloaded again to be used. */
function confirmRemove(title: string, message: string): Promise<boolean> {
  return confirmDialog({ title, message, confirm: t('ai.models.remove'), danger: true });
}

function engineText(e: Engine | undefined): string {
  if (!e) return t('ai.status.unavailable');
  if (!e.available) return e.reason ? `${t('ai.status.unavailable')} · ${reasonText(e.reason)}` : t('ai.status.unavailable');
  const on = e.activeBackend === 'metal' ? 'Metal' : e.activeBackend === 'cuda' ? 'CUDA' : t('ai.engines.cpu');
  return e.fallback ? t('ai.engines.fallback', { on }) : t('ai.engines.runsOn', { on });
}

/** Hub-managed AI runtime control row (Install / Cancel / Remove + live download progress). */
export function AiRuntimeCard({ runtime, viewOnly }: { runtime: RuntimeInstallStatus; viewOnly: boolean }) {
  const refresh = useAi((s) => s.refreshStatus);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string>();

  const working = runtime.state === 'downloading' || runtime.state === 'verifying';
  const total = runtime.total && runtime.total > 0 ? runtime.total : (runtime.sizeBytes ?? 0);
  const received = runtime.received ?? 0;
  const pct = total > 0 ? Math.min(100, Math.round((received / total) * 100)) : 0;
  const meta = [runtime.platform, runtime.version, runtime.sizeBytes ? formatBytes(runtime.sizeBytes) : ''].filter(Boolean).join(' · ');
  const badgeCls = runtime.state === 'bundled' || runtime.state === 'installed' ? 'ok' : runtime.error ? 'err' : 'off';

  const run = async (fn: () => Promise<unknown>) => {
    if (viewOnly || busy) return;
    setBusy(true);
    setNotice(undefined);
    try {
      await fn();
      await refresh();
    } catch (e) {
      setNotice(aiErrorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="ai-model-card ai-runtime-card" data-ai-runtime="">
      <div className="ai-model-head">
        <div>
          <strong>{t('ai.runtime.title')}</strong>
          <span className="small muted">{meta ? `${t('ai.runtime.desc')} · ${meta}` : t('ai.runtime.desc')}</span>
        </div>
        <span className={`ai-badge ${badgeCls}`}>{t(`ai.runtime.state.${runtime.state}` as MessageKey)}</span>
        {working ? (
          <HoldButton
            className="sm"
            danger
            disabled={viewOnly || busy}
            hint={t('ai.download.cancelHold')}
            onConfirm={() => void run(() => aiApi.cancelRuntimeInstall())}
          >
            <X aria-hidden /> {t('ai.cancel')}
          </HoldButton>
        ) : runtime.canInstall ? (
          <button
            type="button"
            className="sm"
            disabled={viewOnly || busy}
            onClick={() =>
              void run(async () => {
                const next = await aiApi.installRuntime();
                const cur = useAi.getState().status;
                if (cur && next && typeof next.state === 'string') {
                  useAi.setState({ status: { ...cur, runtime: next } });
                }
              })
            }
          >
            <Download aria-hidden /> {t('ai.runtime.install')}
          </button>
        ) : runtime.canRemove ? (
          <button
            type="button"
            className="sm"
            disabled={viewOnly || busy}
            onClick={() =>
              void confirmRemove(
                t('ai.runtime.removeTitle'),
                t('ai.runtime.removeBody', { size: formatBytes(runtime.sizeBytes ?? total) }),
              ).then((ok) => {
                if (ok) void run(() => aiApi.removeRuntime());
              })
            }
          >
            <Trash2 aria-hidden /> {t('ai.runtime.remove')}
          </button>
        ) : null}
      </div>
      {working && (
        <div className="ai-model-progress-row">
          <div className="ai-model-progress">
            <div className="ai-model-progress-bar" style={{ width: `${runtime.state === 'verifying' ? 100 : pct}%` }} />
          </div>
          <span className="small muted">
            {runtime.state === 'verifying'
              ? t('ai.runtime.state.verifying')
              : total > 0
                ? `${pct}% · ${formatBytes(received)} / ${formatBytes(total)}`
                : formatBytes(received)}
          </span>
        </div>
      )}
      {(notice || runtime.error) && (
        <div className="small error" role="alert">
          {notice ?? reasonText(runtime.error)}
        </div>
      )}
    </div>
  );
}

export function LocalModelsPanel({ viewOnly }: ProviderPanelProps) {
  const aiOn = usePluginOn('ai');
  const status = useAi((s) => s.status);
  const refresh = useAi((s) => s.refreshStatus);
  const [busy, setBusy] = useState<string>();
  const [notice, setNotice] = useState<string>();
  useEffect(() => {
    if (aiOn) void refresh();
  }, [aiOn, refresh]);
  if (!aiOn) return <p className="muted small">{t('ai.local.pluginOff')}</p>;

  const act = async (id: string, f: () => Promise<unknown>) => {
    if (viewOnly || busy) return;
    setBusy(id);
    setNotice(undefined);
    try {
      await f();
      await refresh();
    } catch (e) {
      setNotice(aiErrorText(e));
    } finally {
      setBusy(undefined);
    }
  };
  if (!status) {
    return (
      <div className="setting ai-local-models">
        <div className="setting-title">{t('ai.local.title')}</div>
        <LoadingState />
      </div>
    );
  }
  const backend = status.engines.llama.activeBackend;
  const gpu = backend === 'metal' || backend === 'cuda';
  return (
    <div className="setting ai-local-models">
      <div className="setting-title">{t('ai.local.title')}</div>
      <div className="setting-desc">
        {t('ai.local.textEngine')}: {engineText(status?.engines.llama)} · {t('ai.local.speechEngine')}: {engineText(status?.engines.speech)}
      </div>
      {status?.runtime && <AiRuntimeCard runtime={status.runtime} viewOnly={viewOnly} />}
      {notice && (
        <p className="error small" role="alert">
          {notice}
        </p>
      )}
      <div className="ai-model-list">
        {/* The voice detection model is part of the speech model: the hub
            installs and removes it with that model, whose row shows the
            one download's progress. */}
        {(status?.models ?? [])
          .filter((m) => m.role !== 'vad')
          .map((m) => {
            const working = m.state === 'downloading' || m.state === 'verifying';
            const total = m.totalBytes && m.totalBytes > 0 ? m.totalBytes : m.sizeBytes;
            const pct = total > 0 ? Math.min(100, Math.round(((m.receivedBytes ?? 0) / total) * 100)) : 0;
            const recommended = m.recommendedFor && (m.recommendedFor === 'gpu') === gpu;
            return (
              <div key={m.id} className="ai-model-card" data-model={m.id}>
                <div className="ai-model-head">
                  <div>
                    <strong>{m.title}</strong>
                    <span className="small muted">
                      {t(`ai.local.role.${m.role}` as MessageKey)} · {formatBytes(m.sizeBytes)} · {m.license}
                      {recommended ? ` · ${t('ai.local.recommended')}` : ''}
                    </span>
                  </div>
                  <span className={`ai-badge ${m.state === 'installed' ? 'ok' : m.state === 'error' ? 'err' : 'off'}`}>
                    {t(`ai.models.state.${m.state}` as MessageKey)}
                  </span>
                  {working ? (
                    <HoldButton
                      className="sm"
                      danger
                      disabled={viewOnly || busy === m.id}
                      hint={t('ai.download.cancelHold')}
                      onConfirm={() => void act(m.id, () => aiApi.cancelModelInstall(m.id))}
                    >
                      <X aria-hidden /> {t('ai.cancel')}
                    </HoldButton>
                  ) : m.state === 'installed' ? (
                    <button
                      type="button"
                      className="sm"
                      disabled={viewOnly || busy === m.id}
                      onClick={() => {
                        const used = purposesUsing(m.id);
                        const size = formatBytes(m.sizeBytes);
                        void confirmRemove(
                          t('ai.models.removeTitle', { model: m.title }),
                          used.length
                            ? t('ai.models.removeUsed', { size, purposes: used.join(t('ai.models.listSeparator')) })
                            : t('ai.models.removeBody', { size }),
                        ).then((ok) => {
                          if (ok) void act(m.id, () => aiApi.removeModel(m.id));
                        });
                      }}
                    >
                      <Trash2 aria-hidden /> {t('ai.models.remove')}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="sm"
                      disabled={viewOnly || busy === m.id}
                      onClick={() => void act(m.id, () => aiApi.installModel(m.id))}
                    >
                      <Download aria-hidden /> {t('ai.models.download')}
                    </button>
                  )}
                </div>
                {working && (
                  <div className="ai-model-progress-row">
                    <div className="ai-model-progress">
                      <div className="ai-model-progress-bar" style={{ width: `${m.state === 'verifying' ? 100 : pct}%` }} />
                    </div>
                    <span className="small muted">
                      {m.state === 'verifying' ? t('ai.models.state.verifying') : `${pct}% · ${formatBytes(total)}`}
                    </span>
                  </div>
                )}
                {m.state === 'error' && m.error && <div className="small error">{reasonText(m.error)}</div>}
              </div>
            );
          })}
      </div>
    </div>
  );
}
