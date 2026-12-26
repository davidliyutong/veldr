// The local engine's page in Settings › AI › Providers (a provider panel,
// renderer/src/ai/panels.ts): whether the engine runs here and on what, and its
// models, each downloaded, verified and removed here. The completion
// models are marked for the hardware they suit. Removing what costs a
// download to get back asks first, naming its size and the purposes that
// use it; cancelling a download under way is held (the guards of
// docs/features/52-ui-components.md).

import { useEffect, useState, type ReactNode } from 'react';
import { Download, Trash2, X } from 'lucide-react';
import { purposeTitle } from '@host/aiLabels';
import { SettingItem } from '@host/settingItem';
import { confirmDialog } from '@workspace/ui/dialogState';
import { t, type MessageKey } from '@host/i18n';
import { useSettings } from '@host/settings';
import {
  Card,
  disabledTriggerProps,
  HoldButton,
  LoadingState,
  StatusBadge,
  Tooltip,
  type DisabledReason,
  type Status,
} from '@workspace/ui';
import type { ProviderPanelProps } from '@host/providerPanels';
import { usePluginOn } from '@host/registry';
import { aiApi, aiErrorText, formatBytes, reasonText } from './api';
import type { RuntimeInstallStatus } from '../shared/contract.ts';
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

/** What a download's state means (ui/status.ts): ready once it is here,
 * busy while it comes, an error when it failed, off otherwise. */
function installStatus(state: string, failed?: boolean): Status {
  if (state === 'installed' || state === 'bundled') return 'ready';
  if (state === 'downloading' || state === 'verifying') return 'busy';
  if (state === 'error' || failed) return 'error';
  return 'off';
}

/** A button of a model's or the runtime's row that cannot act now says why. */
function ActButton({ reason, onPress, children }: { reason: DisabledReason | undefined; onPress(): void; children: ReactNode }) {
  return (
    <Tooltip disabledReason={reason}>
      <button type="button" className="sm" onClick={onPress} {...disabledTriggerProps(reason)}>
        {children}
      </button>
    </Tooltip>
  );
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
export function AiRuntimeCard({ runtime }: { runtime: RuntimeInstallStatus }) {
  const refresh = useAi((s) => s.refreshStatus);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string>();

  const working = runtime.state === 'downloading' || runtime.state === 'verifying';
  const total = runtime.total && runtime.total > 0 ? runtime.total : (runtime.sizeBytes ?? 0);
  const received = runtime.received ?? 0;
  const rawPct = total > 0 ? Math.round((received / total) * 100) : 0;
  const pct = Number.isFinite(rawPct) ? Math.max(0, Math.min(100, rawPct)) : 0;
  const meta = [runtime.platform, runtime.version, runtime.sizeBytes ? formatBytes(runtime.sizeBytes) : ''].filter(Boolean).join(' · ');
  const reason: DisabledReason | undefined = busy ? 'running' : undefined;

  const run = async (fn: () => Promise<unknown>) => {
    if (busy) return;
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
    <Card data-ai-runtime="">
      <div className="ai-model-head">
        <div className="ai-model-name">
          <strong className="ellipsis">{t('ai.runtime.title')}</strong>
          <span className="small muted ellipsis">{meta ? `${t('ai.runtime.desc')} · ${meta}` : t('ai.runtime.desc')}</span>
        </div>
        <StatusBadge status={installStatus(runtime.state, !!runtime.error)}>
          {t(`ai.runtime.state.${runtime.state}` as MessageKey)}
        </StatusBadge>
        {working ? (
          <HoldButton
            className="sm"
            danger
            disabled={busy}
            hint={t('ai.download.cancelHold')}
            onConfirm={() => void run(() => aiApi.cancelRuntimeInstall())}
          >
            <X aria-hidden /> {t('ai.cancel')}
          </HoldButton>
        ) : runtime.canInstall ? (
          <ActButton
            reason={reason}
            onPress={() =>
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
          </ActButton>
        ) : runtime.canRemove ? (
          <ActButton
            reason={reason}
            onPress={() =>
              void confirmRemove(
                t('ai.runtime.removeTitle'),
                t('ai.runtime.removeBody', { size: formatBytes(runtime.sizeBytes ?? total) }),
              ).then((ok) => {
                if (ok) void run(() => aiApi.removeRuntime());
              })
            }
          >
            <Trash2 aria-hidden /> {t('ai.runtime.remove')}
          </ActButton>
        ) : null}
      </div>
      {working && (
        <div className="ai-model-progress-row">
          <div className="ai-model-progress">
            <div className="ai-model-progress-bar" style={{ transform: `scaleX(${(runtime.state === 'verifying' ? 100 : pct) / 100})` }} />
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
    </Card>
  );
}

export function LocalModelsPanel(_props: ProviderPanelProps) {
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
    if (busy) return;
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
  if (!status) return <SettingItem data-ai-local-models="" title={t('ai.local.title')} wide={<LoadingState />} />;
  const backend = status.engines.llama.activeBackend;
  const gpu = backend === 'metal' || backend === 'cuda';
  return (
    <SettingItem
      data-ai-local-models=""
      title={t('ai.local.title')}
      description={
        <>
          {t('ai.local.textEngine')}: {engineText(status?.engines.llama)} · {t('ai.local.speechEngine')}:{' '}
          {engineText(status?.engines.speech)}
        </>
      }
    >
      {status?.runtime && <AiRuntimeCard runtime={status.runtime} />}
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
            const rawPct = total > 0 ? Math.round(((m.receivedBytes ?? 0) / total) * 100) : 0;
            const pct = Number.isFinite(rawPct) ? Math.max(0, Math.min(100, rawPct)) : 0;
            const recommended = m.recommendedFor && (m.recommendedFor === 'gpu') === gpu;
            const reason: DisabledReason | undefined = busy === m.id ? 'running' : undefined;
            return (
              <Card key={m.id} data-model={m.id}>
                <div className="ai-model-head">
                  <div className="ai-model-name">
                    <strong className="ellipsis">{m.title}</strong>
                    <span className="small muted ellipsis">
                      {t(`ai.local.role.${m.role}` as MessageKey)} · {formatBytes(m.sizeBytes)} · {m.license}
                      {recommended ? ` · ${t('ai.local.recommended')}` : ''}
                    </span>
                  </div>
                  <StatusBadge status={installStatus(m.state)}>{t(`ai.models.state.${m.state}` as MessageKey)}</StatusBadge>
                  {working ? (
                    <HoldButton
                      className="sm"
                      danger
                      disabled={busy === m.id}
                      hint={t('ai.download.cancelHold')}
                      onConfirm={() => void act(m.id, () => aiApi.cancelModelInstall(m.id))}
                    >
                      <X aria-hidden /> {t('ai.cancel')}
                    </HoldButton>
                  ) : m.state === 'installed' ? (
                    <ActButton
                      reason={reason}
                      onPress={() => {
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
                    </ActButton>
                  ) : (
                    <ActButton reason={reason} onPress={() => void act(m.id, () => aiApi.installModel(m.id))}>
                      <Download aria-hidden /> {t('ai.models.download')}
                    </ActButton>
                  )}
                </div>
                {working && (
                  <div className="ai-model-progress-row">
                    <div className="ai-model-progress">
                      <div
                        className="ai-model-progress-bar"
                        style={{ transform: `scaleX(${(m.state === 'verifying' ? 100 : pct) / 100})` }}
                      />
                    </div>
                    <span className="small muted">
                      {m.state === 'verifying' ? t('ai.models.state.verifying') : `${pct}% · ${formatBytes(total)}`}
                    </span>
                  </div>
                )}
                {m.state === 'error' && m.error && <div className="small error">{reasonText(m.error)}</div>}
              </Card>
            );
          })}
      </div>
    </SettingItem>
  );
}
