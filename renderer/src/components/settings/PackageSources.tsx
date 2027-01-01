import { useEffect, useRef, useState } from 'react';
import type { SourcePackage } from '@workspace/hub-contract/plugins';
import { FolderOpen, Plus, RefreshCw } from 'lucide-react';
import { Badge, EmptyState, IconButton, StatusBadge, Segmented } from '@workspace/ui';
import { locale, t } from '../../i18n';
import { formatSize } from '../../lib/files';
import { pluginName } from '../../plugin-host/registry';
import { droppedItems } from '../../workbench/drop';
import { oneOf, useSettingsMemory } from './memory';
import { matchesText } from './helpers';
import { packageName, requirementText } from './PackageDetails';
import { installedSelection, type PackageManager } from './packageManager';
import { usePackageSelection, useRemovalSelection } from './PackageSelection';
import { SettingItem } from './SettingItem';

type MarketFilter = 'all' | 'installed' | 'uninstalled';
const marketFilter = oneOf<MarketFilter>(['all', 'installed', 'uninstalled']);
type Market = 'directory' | 'registry';
const marketMode = oneOf<Market>(['directory', 'registry']);
const keyOf = (p: SourcePackage) => p.source + '/' + p.digest;

export function PackageSources({ manager, query, remote }: { manager: PackageManager; query: string; remote: boolean }) {
  const [directory, setDirectory] = useState('');
  const [mode, setMode] = useSettingsMemory<Market>('plugins.market.mode', 'directory', marketMode);
  const [filter, setFilter] = useSettingsMemory<MarketFilter>('plugins.market.status', 'all', marketFilter);
  const { listing = [], busy, failed, data, operation } = manager;
  const registry = mode === 'registry';
  const locked = busy || failed;
  // Unavailable packages can leave storage without changing the live catalog.
  // Exclude volatile process and node status from the rescan decision.
  const revision = data && JSON.stringify([data.snapshot.catalogRevision, data.snapshot.plugins.map(installedSelection)]);
  const scanned = useRef<{ mode: Market; revision: string } | undefined>(undefined);
  useEffect(() => {
    if (failed || revision === undefined || operation.step !== 'idle') return;
    const prior = scanned.current;
    if (prior?.mode === mode && prior.revision === revision) return;
    scanned.current = { mode, revision };
    void manager.sources({ action: 'sources', registry: registry && prior?.mode !== mode });
  }, [failed, revision, operation.step, mode, registry, manager]);
  const installedById = new Map(data?.snapshot.plugins.map((p) => [p.id, p]));
  const sources = listing.filter((s) => s.kind === mode);
  function installSelection() {
    const [pack, ...rest] = selected;
    if (!pack) return;
    const location = sources.find((s) => s.id === pack.source)!.location;
    void manager.inspect({ pack, location, also: rest.length ? rest.map(({ source, digest }) => ({ source, digest })) : undefined });
  }
  const label = (p: SourcePackage) => (p.title ? packageName(p) : pluginName(p.id));
  const groups = sources
    .map((source) => ({
      ...source,
      packages: source.packages.filter(
        (p) =>
          (filter === 'all' || installedById.has(p.id) === (filter === 'installed')) &&
          matchesText(
            [p.id, p.version, label(p), p.description?.[locale], p.category && t(`plugins.sources.category.${p.category}`)],
            query,
          ),
      ),
    }))
    .sort((a, b) => Number(a.id === 'builtin') - Number(b.id === 'builtin'));
  const removing = filter === 'installed';
  const installable = groups.flatMap((s) => (s.unavailable ? [] : s.packages.filter((p) => !p.blocked && !installedById.has(p.id))));
  const installs = usePackageSelection(installable, keyOf, locked);
  const removals = useRemovalSelection(manager, removing ? groups.flatMap((s) => s.packages.map((p) => installedById.get(p.id)!)) : []);
  const { selected } = installs;
  const selecting = selected.length > 0 || removals.selected.length > 0;
  const filtered = !!query || filter !== 'all';
  return (
    <div className="package-sources" data-plugin-market="">
      <div className="package-source-heading package-filters">
        <Segmented<Market>
          aria-label={t('plugins.sources.title')}
          options={[
            { value: 'directory', label: t('plugins.market.folders') },
            { value: 'registry', label: t('plugins.pack.directory') },
          ]}
          value={mode}
          onChange={(next) => {
            setMode(next);
            installs.clear();
            removals.clear();
          }}
        />
        <Segmented<MarketFilter>
          aria-label={t('plugins.market.status')}
          options={[
            { value: 'all', label: t('plugins.market.all') },
            { value: 'installed', label: t('plugins.sources.installed') },
            { value: 'uninstalled', label: t('plugins.market.uninstalled') },
          ]}
          value={filter}
          onChange={setFilter}
        />
        <IconButton
          icon={RefreshCw}
          label={t('plugins.sources.refresh')}
          disabledReason={locked ? { text: t(failed ? 'plugins.pack.loadError' : 'plugins.sources.scanning') } : undefined}
          onPress={() => void manager.sources({ action: 'sources', registry })}
        />
      </div>
      {!registry && (
        <>
          <p className="small muted">{t(remote ? 'plugins.sources.remote' : 'plugins.sources.local')}</p>
          <form
            className="package-tools"
            onSubmit={(e) => {
              e.preventDefault();
              if (!directory.trim() || locked) return;
              void manager.sources({ action: 'addSource', directory: directory.trim() }).then((ok) => {
                if (ok) setDirectory('');
              });
            }}
          >
            <input
              className="settings-input"
              value={directory}
              onChange={(e) => setDirectory(e.target.value)}
              aria-label={t('plugins.sources.directory')}
              placeholder={t('plugins.sources.directory')}
              disabled={locked}
              onDragOver={(e) => {
                if (!remote && e.dataTransfer.types.includes('Files')) e.preventDefault();
              }}
              onDrop={(e) => {
                if (remote || !e.dataTransfer.types.includes('Files')) return;
                e.preventDefault();
                e.stopPropagation();
                const folder = droppedItems(e.dataTransfer.items).find((item) => item.folder && item.path);
                if (folder) setDirectory(folder.path);
              }}
            />
            <button type="submit" disabled={locked || !directory.trim()} data-source-add="">
              <Plus aria-hidden />
              {t('plugins.sources.add')}
            </button>
          </form>
        </>
      )}
      {operation.step === 'scanning' && !sources.length && (
        <p role="status" className="muted small">
          {t('plugins.sources.scanning')}
        </p>
      )}
      {removing
        ? removals.bar
        : installs.bar(
            <button type="button" className="sm primary" data-install-selected="" disabled={locked} onClick={installSelection}>
              {t('plugins.market.install', { n: selected.length })}
            </button>,
          )}
      {groups.map((source) => {
        const builtin = source.id === 'builtin';
        if (filtered && !source.packages.length && !source.unavailable && !source.rejected.length) return null;
        return (
          <section key={source.id} data-package-source={source.id}>
            <div className="package-source-heading">
              <h4>
                <FolderOpen aria-hidden />
                <bdi>{builtin ? t('plugins.sources.builtin') : source.location}</bdi>
              </h4>
              {!builtin && source.kind !== 'registry' && (
                <button
                  type="button"
                  className="sm"
                  disabled={locked}
                  data-source-remove=""
                  onClick={() => void manager.sources({ action: 'removeSource', source: source.id })}
                >
                  {t('plugins.sources.remove')}
                </button>
              )}
            </div>
            {builtin && <div className="muted small package-directory">{source.location}</div>}
            {source.unavailable ? (
              <p role="alert" className="error small">
                {t(source.kind === 'registry' ? 'plugins.sources.registryUnavailable' : 'plugins.sources.unavailable')}
              </p>
            ) : (
              !source.packages.length && !query && <p className="muted small">{t('plugins.sources.empty')}</p>
            )}
            {source.rejected.map((f) => (
              <p key={f.file} className="error small">
                <bdi>{f.file}</bdi> · {t(`plugins.pack.error.${f.issue}`)}
              </p>
            ))}
            {source.packages.map((p) => {
              const installed = installedById.get(p.id);
              const current = installed?.digest === p.digest || installed?.nextDigest === p.digest;
              const requires = requirementText(p);
              const title = label(p);
              const checkbox = removing && installed ? removals.checkbox(installed, title) : installs.checkbox(p, title);
              return (
                <SettingItem
                  key={p.digest}
                  className="package-item"
                  data-source-package={p.id}
                  title={
                    checkbox ? (
                      <label className="package-choice">
                        {checkbox}
                        <bdi>{title}</bdi>
                      </label>
                    ) : (
                      <bdi>{title}</bdi>
                    )
                  }
                  badges={
                    <>
                      <span className="muted small package-version">
                        {title !== p.id && <>{p.id} · </>}
                        {p.version}
                      </span>
                      {installed && !current && (
                        <Badge>
                          {t('plugins.sources.installed')} · {installed.version}
                        </Badge>
                      )}
                      {p.category && <Badge>{t(`plugins.sources.category.${p.category}`)}</Badge>}
                      {p.size && <span className="muted small">{formatSize(p.size)}</span>}
                      {p.defaultInstall && <Badge>{t('plugins.sources.default')}</Badge>}
                      {!builtin && !p.signer && <StatusBadge status="attention">{t('plugins.pack.unsigned')}</StatusBadge>}
                    </>
                  }
                  description={
                    <>
                      {p.description && <div>{p.description[locale] ?? p.description.en}</div>}
                      {requires && <div>{t('plugins.pack.requiresList', { plugins: requires })}</div>}
                      {!current && p.blocked === 'signer_changed' && <div className="error">{t('plugins.pack.error.signer_changed')}</div>}
                    </>
                  }
                  control={
                    current || p.blocked || source.unavailable ? (
                      <span className="muted small">
                        {t(
                          installed?.pending === 'remove'
                            ? 'plugins.restart.removing'
                            : current
                              ? 'plugins.sources.installed'
                              : 'plugins.sources.noUpdate',
                        )}
                      </span>
                    ) : selecting ? null : (
                      <button
                        type="button"
                        className="sm"
                        data-source-install=""
                        disabled={locked}
                        onClick={() => void manager.inspect({ pack: p, location: source.location })}
                      >
                        {t(installed ? 'plugins.pack.update' : 'plugins.pack.install')}
                      </button>
                    )
                  }
                />
              );
            })}
          </section>
        );
      })}
      {operation.step !== 'scanning' && filtered && !groups.some((s) => s.packages.length) && (
        <EmptyState>{t('plugins.page.noMatch')}</EmptyState>
      )}
    </div>
  );
}
