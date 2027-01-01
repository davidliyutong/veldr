import { useState } from 'react';
import type { SourcePackage } from '@workspace/hub-contract/plugins';
import { FolderOpen, Plus, RefreshCw } from 'lucide-react';
import { Badge, EmptyState, IconButton, StatusBadge } from '@workspace/ui';
import { locale, t } from '../../i18n';
import { formatSize } from '../../lib/files';
import { pluginName } from '../../plugin-host/registry';
import { droppedItems } from '../../workbench/drop';
import { matchesText } from './helpers';
import { packageName, requirementText } from './PackageDetails';
import type { PackageManager } from './packageManager';
import { SettingItem } from './SettingItem';

export function PackageSources({ manager, query, remote }: { manager: PackageManager; query: string; remote: boolean }) {
  const [directory, setDirectory] = useState('');
  const { listing = [], busy, failed, data } = manager;
  const locked = busy || failed;
  const label = (p: SourcePackage) => (p.title ? packageName(p) : pluginName(p.id));
  const groups = listing
    .map((source) => ({
      ...source,
      packages: source.packages.filter((p) =>
        matchesText([p.id, p.version, label(p), p.description?.[locale], p.category && t(`plugins.sources.category.${p.category}`)], query),
      ),
    }))
    .sort((a, b) => Number(a.id === 'builtin') - Number(b.id === 'builtin'));
  return (
    <div className="package-sources">
      <div className="package-source-heading">
        <h3>{t('plugins.sources.title')}</h3>
        <IconButton
          icon={RefreshCw}
          label={t('plugins.sources.refresh')}
          disabledReason={locked ? { text: t(failed ? 'plugins.pack.loadError' : 'plugins.sources.scanning') } : undefined}
          onPress={() => void manager.sources({ action: 'sources', registry: listing.some((s) => s.kind === 'registry') })}
        />
      </div>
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
      {groups.map((source) => {
        const builtin = source.id === 'builtin';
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
              const installed = data?.snapshot.plugins.find((entry) => entry.id === p.id);
              const current = installed?.digest === p.digest || installed?.nextDigest === p.digest;
              const requires = requirementText(p);
              const title = label(p);
              return (
                <SettingItem
                  key={p.digest}
                  className="package-item"
                  data-source-package={p.id}
                  title={<bdi>{title}</bdi>}
                  badges={
                    <>
                      <span className="muted small package-version">
                        {title !== p.id && <>{p.id} · </>}
                        {p.version}
                      </span>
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
                      <span className="muted small">{t(current ? 'plugins.sources.installed' : 'plugins.sources.noUpdate')}</span>
                    ) : (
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
      {!!query && !groups.some((s) => s.packages.length) && <EmptyState>{t('plugins.page.noMatch')}</EmptyState>}
    </div>
  );
}
