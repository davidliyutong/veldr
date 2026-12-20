import { useState } from 'react';
import { confirmDialog } from '@workspace/ui/dialogState';
import { restartRequest, type PluginsDocument } from '@workspace/client-core/plugins';
import { refreshPlugins, useHubPlugins } from '../../core/hubPlugins';
import { hostMode } from '../../host';
import { t } from '../../i18n';
import { codeText, failureCode, jsonBody, jsonInit, request } from '../../lib/api';
import { allPlugins, pluginName } from '../../plugin-host/registry';
import { affectedPanes } from '../../plugin-host/switch';
import { useStore } from '../../state/store';
import { captureWrite } from '../../state/writeContext';

function pending(doc: PluginsDocument) {
  return doc.plugins.filter((p) => p.reload && (p.pending || p.desired !== p.applied));
}

const names = (rows: readonly { id: string }[]) => rows.map((row) => pluginName(row.id)).join(', ');

function consequences(doc: PluginsDocument) {
  const changes = pending(doc);
  const on = changes.filter((p) => p.desired && !p.applied);
  const off = changes.filter((p) => !p.desired && p.pending !== 'remove');
  const removed = changes.filter((p) => p.pending === 'remove');
  const updated = changes.filter((p) => p.pending === 'replace');
  const disabledPanes = new Set<string>();
  const removedPanes = new Set<string>();
  const disabled = new Map(changes.filter((p) => !p.desired).map((p) => [p.id, p]));
  const notices: string[] = [];
  for (const plugin of allPlugins()) {
    if (plugin.releaseNotice) notices.push(t(plugin.releaseNotice));
    const change = disabled.get(plugin.id);
    if (!change) continue;
    const panes = change.pending === 'remove' ? removedPanes : disabledPanes;
    for (const pane of affectedPanes(plugin, { value: true, source: 'global' }, false)) panes.add(JSON.stringify([plugin.id, pane]));
  }
  const message = [
    t(hostMode() === 'local' ? 'plugins.restart.local' : 'plugins.restart.remote'),
    t('plugins.restart.connections'),
    ...notices,
    on.length && t('plugins.restart.turnOn', { names: names(on) }),
    off.length && t('plugins.restart.turnOff', { names: names(off), n: disabledPanes.size }),
    removed.length && t('plugins.restart.remove', { names: names(removed), n: removedPanes.size }),
    updated.length && t('plugins.restart.replace', { names: names(updated) }),
  ]
    .filter(Boolean)
    .join('\n\n');
  return { panes: new Set([...disabledPanes, ...removedPanes]), message };
}

function sameValues(a: Readonly<Record<string, boolean>>, b: Readonly<Record<string, boolean>>) {
  return Object.keys(a).length === Object.keys(b).length && Object.keys(a).every((key) => a[key] === b[key]);
}

async function confirmRestart(doc: PluginsDocument): Promise<string | undefined> {
  const valid = captureWrite();
  const snapshot = restartRequest(doc);
  const { panes, message } = consequences(doc);
  if (!(await confirmDialog({ title: t('plugins.restart.title'), message, confirm: t('plugins.restart.action'), danger: true }))) return;
  const live = useHubPlugins.getState().document;
  if (
    !valid() ||
    !live ||
    !useStore.getState().connected ||
    live.hubId !== doc.hubId ||
    live.bootId !== doc.bootId ||
    live.generation !== doc.generation ||
    live.catalogRevision !== doc.catalogRevision ||
    live.hubRestartRequired ||
    !sameValues(snapshot.applied, restartRequest(live).applied) ||
    [...consequences(live).panes].some((key) => !panes.has(key))
  )
    return t('error.plugins_changed');
  try {
    const response = await request('/api/plugins/restart', { ...jsonInit('POST', snapshot), signal: AbortSignal.timeout(10_000) });
    const answer = await jsonBody(response);
    if (!valid()) return;
    if (!response.ok) {
      refreshPlugins(answer.document);
      return codeText(failureCode(response, answer));
    }
    // Never replace newer progress with a delayed acceptance.
    if (response.status === 202 && typeof answer.restart === 'string') return;
  } catch {
    // Only a fresh document can disambiguate a lost reply.
  }
  if (!valid()) return;
  try {
    const response = await request('/api/plugins', { cache: 'no-store', signal: AbortSignal.timeout(10_000) });
    if (response.ok) {
      const document: unknown = await response.json();
      if (valid()) refreshPlugins(document);
    }
  } catch {
    // The next connection obtains its own snapshot.
  }
  const transaction = useHubPlugins.getState().document?.restart?.request;
  if (
    valid() &&
    (!transaction ||
      transaction.generation !== snapshot.generation ||
      transaction.catalogRevision !== snapshot.catalogRevision ||
      transaction.bootId !== snapshot.bootId ||
      !sameValues(transaction.applied, snapshot.applied))
  )
    return t('plugins.restart.unknown');
}

// Only this interactive settings action offers a generation change. A
// delegated switch may update intent but cannot submit that intent.
export function PluginRestart() {
  const doc = useHubPlugins((s) => s.document);
  const connected = useStore((s) => s.connected);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string>();
  if (!doc) return null;
  if (doc.hubRestartRequired)
    return (
      <p className="callout warning" role="status">
        {t(hostMode() === 'local' ? 'plugins.restart.reopen' : 'plugins.restart.operator')}
      </p>
    );
  if (doc.restart && doc.restart.phase !== 'finished')
    return (
      <p className="callout" role="status">
        {t('plugins.restart.working')}
      </p>
    );
  const failed = doc.plugins.filter((p) => p.reload && p.state.kind === 'failed');
  const changes = pending(doc);
  if (!failed.length && !changes.length) return null;
  const retry = !changes.length && failed.length && doc.restart && sameValues(doc.restart.request.applied, restartRequest(doc).applied);
  return (
    <div className="callout warning" data-plugin-restart="">
      {failed.length > 0 && <p>{t('plugins.restart.failed', { names: names(failed) })}</p>}
      {changes.length > 0 && <p>{t('plugins.restart.pending', { names: names(changes) })}</p>}
      {error && (
        <p className="error small" role="alert">
          {error}
        </p>
      )}
      <button
        type="button"
        className="btn"
        disabled={confirming || !connected}
        onClick={async () => {
          setConfirming(true);
          setError(undefined);
          try {
            setError(await confirmRestart(doc));
          } finally {
            setConfirming(false);
          }
        }}
      >
        {t(retry ? 'plugins.restart.retry' : 'plugins.restart.action')}
      </button>
    </div>
  );
}
