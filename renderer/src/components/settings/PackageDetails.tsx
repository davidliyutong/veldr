import { useState, useSyncExternalStore } from 'react';
import { Boxes, ChevronDown, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react';
import { Badge, CopyButton, StatusBadge, StatusText, type Status } from '@workspace/ui';
import type { InstalledPackage, PluginNode, PluginSide, PluginRequirement } from '@workspace/hub-contract/plugins';
import { useHubPlugins, usePackageMounts } from '../../core/hubPlugins';
import { pluginHost } from '../../plugin-host/platform';
import { locale, t } from '../../i18n';
import type { Inventory, PackageManager } from './packageManager';

export function requirementText(pack: PluginRequirement) {
  return Object.entries(pack.dependencies ?? {})
    .map(([id, range]) => (range === '*' ? id : id + ' ' + range))
    .join(', ');
}
export const packageName = (pack: Pick<InstalledPackage, 'id' | 'title'>) => pack.title?.[locale] ?? pack.title?.en ?? pack.id;
export const entryName = (side: PluginSide) => t(`plugins.pack.side.${side}`);

export function PackageBadges({ pack }: { pack: InstalledPackage }) {
  return (
    <>
      {pack.version && <span className="muted small package-version">{pack.version}</span>}
      {pack.revoked ? (
        <StatusBadge status="error">{t('plugins.pack.revoked')}</StatusBadge>
      ) : pack.state === 'unavailable' ? (
        <StatusBadge status="error">{t('plugins.pack.unavailable')}</StatusBadge>
      ) : pack.signer ? (
        <Badge>
          <ShieldCheck aria-hidden />
          {t('plugins.pack.signed')}
        </Badge>
      ) : (
        <StatusBadge status={pack.shipped ? 'off' : 'attention'}>{t('plugins.pack.unsigned')}</StatusBadge>
      )}
    </>
  );
}

const subscribe = (notify: () => void) => pluginHost.subscribeState(notify);
export function LinkedProcesses({ id, inventory }: { id: string; inventory: Inventory }) {
  const { snapshot, desktop } = inventory;
  const hub = snapshot.processes.find((p) => p.id === id);
  const extension = desktop?.extensions.find((p) => p.id === id && !p.digest);
  const life = useSyncExternalStore(subscribe, () => pluginHost.getState(id));
  const name = (title: string, pid: number) => title + ' · ' + t('plugins.pack.pid', { pid });
  const rows = [
    hub && name(hub.host === 'hub' ? t('plugins.pack.core') : entryName('hub'), hub.pid),
    extension && name(entryName('extension'), extension.pid),
    desktop && life === 'active' && name(entryName('ui'), desktop.renderer),
  ].filter(Boolean);
  return rows.length ? <div className="muted small">{rows.join(' / ')}</div> : null;
}
function Processes({ pack, inventory }: { pack: InstalledPackage; inventory: Inventory }) {
  const { snapshot, desktop } = inventory;
  const { id, digest, entries } = pack;
  const hub = snapshot.processes.find((p) => p.id === id);
  const extension = desktop?.extensions.find((p) => p.id === id && p.digest === digest);
  const mount = usePackageMounts((s) => s.entries.get(id));
  const local = useHubPlugins((s) => s.local?.packages?.find((p) => p.id === id));
  const life = useSyncExternalStore(subscribe, () => pluginHost.getState(id));
  const running = (pid: number) => <StatusText status="running">{t('plugins.pack.pid', { pid })}</StatusText>;
  const workbench = () => {
    if (!digest || digest !== local?.digest) return t('plugins.pack.otherDevice');
    if (digest !== mount?.digest) return t('plugins.pack.waiting');
    if (mount.state === 'failed' || life === 'suspended') return <StatusText status="error">{t('plugins.pack.failed')}</StatusText>;
    if (life && life !== 'active') return t(life === 'activating' ? 'plugins.pack.activating' : 'plugins.pack.lazy');
    return desktop ? running(desktop.renderer) : t('plugins.pack.mounted');
  };
  return (
    <>
      {entries.includes('hub') && (
        <>
          <dt>{t(hub?.host === 'hub' ? 'plugins.pack.core' : 'plugins.pack.side.hub')}</dt>
          <dd>{hub ? running(hub.pid) : t(`plugins.pack.${pack.state}`)}</dd>
        </>
      )}
      {entries.includes('ui') && (
        <>
          <dt>{entryName('ui')}</dt>
          <dd>{workbench()}</dd>
        </>
      )}
      {entries.includes('extension') && (
        <>
          <dt>{entryName('extension')}</dt>
          <dd>{extension ? running(extension.pid) : digest !== local?.digest ? t('plugins.pack.otherDevice') : t('plugins.pack.lazy')}</dd>
        </>
      )}
    </>
  );
}

const nodeStatus: Record<PluginNode['status'], Status> = {
  syncing: 'busy',
  synced: 'ready',
  retrying: 'attention',
  offline: 'offline',
  disabled: 'off',
};
function NodeState({ node, pack }: { node: PluginNode; pack?: InstalledPackage }) {
  if (!('installed' in node)) return <StatusText status={nodeStatus[node.status]}>{t(`plugins.pack.node.${node.status}`)}</StatusText>;
  if (!pack) return <StatusText status={nodeStatus[node.status]}>{t(`plugins.pack.node.${node.status}`)}</StatusText>;
  const old = node.installed.find((p) => p.id === pack.id);
  if (pack.applied && old && old.digest === pack.digest)
    return <StatusText status="ready">{t('plugins.pack.node.current', { version: old.version })}</StatusText>;
  if (!old && !pack.applied) return <StatusText status="off">{t('plugins.pack.node.inactive')}</StatusText>;
  return (
    <>
      {old && <span>{old.version} · </span>}
      {node.status === 'retrying' ? (
        <StatusText status="attention">{t('plugins.pack.node.retrying')}</StatusText>
      ) : (
        <StatusText status="busy">{t(pack.applied ? 'plugins.pack.node.syncing' : 'plugins.pack.node.withdrawing')}</StatusText>
      )}
    </>
  );
}

function NodeList({ nodes, pack }: { nodes: PluginNode[]; pack?: InstalledPackage }) {
  if (!nodes.length) return <p className="muted small">{t('plugins.pack.node.none')}</p>;
  return (
    <ul className="package-nodes">
      {nodes.map((node) => (
        <li key={node.id} data-node-sync={node.id}>
          <div className="package-node">
            <span>
              <bdi>{node.label || node.id}</bdi>
              {'pid' in node && node.pid && <span className="muted small"> · {t('plugins.pack.pid', { pid: node.pid })}</span>}
            </span>
            <span>
              <NodeState node={node} pack={pack} />
            </span>
          </div>
          {!pack && 'installed' in node && (
            <div className="muted small">
              {node.installed.map((p) => p.id + ' ' + p.version).join(' · ') || t('plugins.pack.node.empty')}
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}

export function NodeSummary({ nodes }: { nodes: PluginNode[] }) {
  const [open, setOpen] = useState(false);
  const total = nodes.filter((n) => n.status !== 'disabled').length;
  const synced = nodes.filter((n) => n.status === 'synced').length;
  if (!nodes.length) return null;
  return (
    <div className="package-node-summary">
      <button type="button" className="sm" data-plugin-nodes="" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Boxes aria-hidden />
        {t('plugins.pack.node.title', { synced, total })}
        <ChevronDown aria-hidden />
      </button>
      {open && <NodeList nodes={nodes} />}
    </div>
  );
}

export function PackageHashes({ signer, digest }: { signer: string | null; digest?: string }) {
  const row = (label: string, text: string) => (
    <>
      <dt>{label}</dt>
      <dd className="package-digest">
        <code>{text}</code>
        <CopyButton text={text} label={t('plugins.pack.copy', { label })} />
      </dd>
    </>
  );
  return (
    <>
      {signer && row(t('plugins.pack.fingerprint'), signer)}
      {digest && row(t('plugins.pack.hash'), digest)}
    </>
  );
}

export function PackageDetails({ pack, manager }: { pack: InstalledPackage; manager: PackageManager }) {
  const { data, busy, failed } = manager;
  if (!data) return null;
  const { snapshot } = data;
  return (
    <div className="package-detail" data-package-details={pack.id}>
      <dl className="settings-facts">
        <dt>{t('plugins.pack.id')}</dt>
        <dd>{pack.id}</dd>
        {requirementText(pack) && (
          <>
            <dt>{t('plugins.pack.requires')}</dt>
            <dd>{requirementText(pack)}</dd>
          </>
        )}
        {!!pack.requiredBy?.length && (
          <>
            <dt>{t('plugins.pack.dependents')}</dt>
            <dd>{pack.requiredBy.join(', ')}</dd>
          </>
        )}
        {pack.source && (
          <>
            <dt>{t('plugins.sources.origin')}</dt>
            <dd>
              {t(
                pack.source === 'builtin'
                  ? 'plugins.sources.builtin'
                  : pack.source === 'registry'
                    ? 'plugins.pack.directory'
                    : 'plugins.sources.directorySource',
              )}
            </dd>
          </>
        )}
        <Processes pack={pack} inventory={data} />
        <PackageHashes signer={pack.signer} digest={pack.digest} />
      </dl>
      {pack.pending === 'replace' && pack.nextDigest && (
        <>
          <h4>{t('plugins.pack.afterRestart', { version: pack.nextVersion ?? '' })}</h4>
          <dl className="settings-facts">
            <PackageHashes signer={pack.nextSigner ?? null} digest={pack.nextDigest} />
          </dl>
        </>
      )}
      {pack.entries.includes('machine') && (
        <>
          <h4>{t('plugins.pack.node.header')}</h4>
          <NodeList pack={pack} nodes={snapshot.nodes} />
        </>
      )}
      {snapshot.canChange && !!pack.requiredBy?.length && (
        <p className="small muted">{t('plugins.pack.uninstallBlocked', { plugins: pack.requiredBy.join(', ') })}</p>
      )}
      {snapshot.canChange && (
        <div className="package-actions">
          <button type="button" className="sm" disabled={busy || failed} data-package-update="" onClick={() => manager.pick(pack.id)}>
            <RefreshCw aria-hidden />
            {t('plugins.pack.updateZip')}
          </button>
          {pack.pending !== 'remove' && (
            <button
              type="button"
              className="sm danger"
              data-package-uninstall=""
              disabled={busy || failed || !!pack.requiredBy?.length}
              onClick={() => manager.uninstall(pack)}
            >
              <Trash2 aria-hidden />
              {t('plugins.pack.uninstall')}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
