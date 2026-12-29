// @state statistics-scan | Machine and folder path | explicit cancel, replacement scan, plugin disable, machine loss or access change | keep active scans running across sidebar hides and retain completed counts per target | retire on plugin disable, machine loss or access change | Node project statistics scanner
// @state-input window-access | Identity changes retire active scans and cached results
// @state-input machine-list | Machine removal or replacement retires only that machine's scans
// @state-input plugin-activation | Disabling or unloading the plugin retires active scans
import { evidence } from '@host/diagnosticEvidence';
import { ApiError, answer, jsonInit, request } from '@host/http';
import { t } from '@host/i18n';
import { pluginHost, subscribeSuspendedPlugins } from '@host/lifecycle';
import { allPlugins, onHubActivation, pluginOn, usePluginList } from '@host/registry';
import { useSettings } from '@host/settings';
import { captureMachine } from '@host/writeContext';
import { bridgeTaskProgress, createWorkVisibility, machineOfWorkKey, toastUnhandledErrors, workKey, workOwner } from '@host/workOwner';

export interface Row {
  id: string;
  files: number;
  lines: number;
  code: number;
  comments: number;
  blank: number;
}

export interface Summary {
  status: 'complete' | 'partial' | 'timeout' | 'limit';
  languages: Row[];
  skipped: Record<'binary' | 'large' | 'ignored' | 'link' | 'generated' | 'vendored' | 'unreadable', number>;
}

export const scanKey = (m: string, dir: string) => workKey(m, dir);

function dirOfScanKey(key: string): string {
  const sep = key.indexOf('\0');
  return sep < 0 ? '' : key.slice(sep + 1);
}

export const scanWork = workOwner<string, Summary, string>({
  machineOf: machineOfWorkKey,
});
export const scanVisibility = createWorkVisibility<string>();

type EvidenceTask = ReturnType<typeof evidence.task>;
type CancelReason = 'user' | 'view-closed' | 'replaced';

const traceOwners = new Map<string, object>();
const activeCtls = new Map<string, EvidenceTask>();
const cancelReasons = new Map<string, CancelReason>();

function traceOwnerOf(key: string): object {
  let owner = traceOwners.get(key);
  if (!owner) {
    owner = {};
    traceOwners.set(key, owner);
  }
  return owner;
}

toastUnhandledErrors(scanWork, scanVisibility);

bridgeTaskProgress(scanWork, scanVisibility, (key) => ({
  id: 'statistics:' + key,
  title: t('statistics.scanning'),
  detail: dirOfScanKey(key),
  unit: 'items',
  cancel: { label: t('statistics.cancel') },
}));

function abortActive(match: (key: string) => boolean = () => true, reason: CancelReason = 'view-closed') {
  for (const [key, ctl] of activeCtls) {
    if (!match(key)) continue;
    cancelReasons.set(key, reason);
    activeCtls.delete(key);
    if (!ctl.signal.aborted) ctl.abort(reason);
  }
}

function bindLiveScanWork() {
  const ac = new AbortController();
  scanWork.bind(ac.signal, () => abortActive(() => true, 'view-closed'));
  return ac;
}

bindLiveScanWork();

let seenPluginLifetime = pluginHost.lifetime('statistics');
function syncPluginLifetime() {
  const currentLifetime = pluginHost.lifetime('statistics');
  const plugin = allPlugins().find((p) => p.id === 'statistics');
  if (seenPluginLifetime && currentLifetime !== seenPluginLifetime) {
    abortActive(() => true, 'view-closed');
    scanWork.retire();
  }
  seenPluginLifetime = currentLifetime;
  if (!plugin) return;
  const values = useSettings.getState().values;
  if (!pluginOn(plugin, values)) {
    abortActive(() => true, 'view-closed');
    scanWork.retire();
    return;
  }
  const match = (key: string) => {
    const machine = machineOfWorkKey(key);
    return !!machine && !pluginOn(plugin, values, machine);
  };
  abortActive(match, 'view-closed');
  scanWork.retire(match);
}

usePluginList.subscribe(syncPluginLifetime);
useSettings.subscribe((next, prev) => {
  if (next.values !== prev.values) syncPluginLifetime();
});
subscribeSuspendedPlugins(syncPluginLifetime);
onHubActivation('statistics', () => {
  abortActive(() => true, 'view-closed');
  scanWork.retire();
});

export function resetScanWork(): void {
  abortActive(() => true, 'view-closed');
  scanWork.retire();
  cancelReasons.clear();
  traceOwners.clear();
  seenPluginLifetime = pluginHost.lifetime('statistics');
  bindLiveScanWork();
}

if (import.meta.env?.MODE === 'test') globalThis.registerRendererReset?.('state', resetScanWork);

export function cancelScan(m: string, dir: string): void {
  const key = scanKey(m, dir);
  cancelReasons.set(key, 'user');
  scanWork.cancel(key);
}

export function startScan(m: string, dir: string) {
  const key = scanKey(m, dir);
  if (scanWork.isRunning(key)) cancelReasons.set(key, 'replaced');
  return scanWork.run(
    key,
    async ({ signal }) => {
      const ctl = evidence.task('project-scan', traceOwnerOf(key));
      activeCtls.set(key, ctl);
      ctl.stage('request');

      const onAbort = () => {
        const reason = cancelReasons.get(key) ?? (scanWork.get(key)?.kind === 'cancelled' ? 'user' : 'view-closed');
        cancelReasons.delete(key);
        if (!ctl.signal.aborted) ctl.abort(reason);
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });

      try {
        const response = await request('/api/m/' + encodeURIComponent(m) + '/p/statistics/scan', {
          ...jsonInit('POST', { dir }, ctl.headers()),
          signal: ctl.signal,
        });
        if (ctl.signal.aborted || signal.aborted) {
          void response.body?.cancel().catch(() => {});
          throw new DOMException('Aborted', 'AbortError');
        }
        ctl.stage('decode');
        const { execution, ...result } = await answer<Summary & { execution?: unknown }>(response);
        if (ctl.signal.aborted || signal.aborted) throw new DOMException('Aborted', 'AbortError');
        ctl.commit(execution);
        return result;
      } catch (e) {
        if (!ctl.signal.aborted && !signal.aborted) {
          ctl.fail(e instanceof ApiError ? e.code : 'unknown');
        }
        throw e;
      } finally {
        signal.removeEventListener('abort', onAbort);
        if (activeCtls.get(key) === ctl) activeCtls.delete(key);
      }
    },
    { mode: 'replace', cancellable: true, authority: captureMachine(m) },
  );
}
