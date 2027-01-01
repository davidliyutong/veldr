import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowLeft, ChevronDown, ChevronUp, FileUp, FolderOpen, Puzzle, Search, Settings as SettingsIcon } from 'lucide-react';
import { useSettings, type Section, type SettingDef, type SettingState } from '../../core/settings';
import { enableSetting, enabledOn, pluginSwitch, pluginName, usePluginList } from '../../plugin-host/registry';
import type { PluginDef } from '../../plugin-host/api';
import { useStore } from '../../state/store';
import { editSetting } from '../../plugin-host/switch';
import { t } from '../../i18n';
import { EmptyState, IconButton, Segmented, Switch } from '@workspace/ui';
import { matchesText, useSettingAvailability } from './helpers';
import { anyString, useSettingsMemory } from './memory';
import { pluginSettingsPage } from '../../plugin-host/settingsCatalog';
import { localParts } from '../../core/hubPlugins.gen';
import { hasHubPlugin, pluginRow, useHubPlugins } from '../../core/hubPlugins';
import { PluginRestart } from './PluginRestart';
import { SettingItem } from './SettingItem';
import type { InstalledPackage } from '@workspace/hub-contract/plugins';
import { hostMode } from '../../host';
import { usePackageManager, type Target, type PackageManager, type Inventory } from './packageManager';
import { PackageSources } from './PackageSources';
import { PackageReview } from './PackageReview';
import { LinkedProcesses, NodeSummary, PackageBadges, PackageDetails, packageName } from './PackageDetails';

/** A plugin's switch (its enable setting), or "Always on". */
function PluginSwitch(props: ({ p: PluginDef } | { pack: InstalledPackage }) & { onError(e: string | undefined): void }) {
  const { onError } = props;
  const target = 'p' in props ? props.p : props.pack;
  const values = useSettings((s) => s.values);
  const key = enableSetting(target);
  const def = useSettings((s) => s.defs.find((d) => d.key === key));
  const managed = 'pack' in props || hasHubPlugin(props.p);
  const row = useHubPlugins((s) => (managed ? pluginRow(target.id, s) : undefined));
  const known = !managed || !!row;
  const locked =
    row?.desired && row.requiredBy?.length
      ? { text: t('plugins.pack.disableBlocked', { plugins: row.requiredBy.map((id) => pluginName(id)).join(', ') }) }
      : undefined;
  const attempt = useRef(0);
  useEffect(
    () => () => {
      attempt.current++;
    },
    ['p' in props ? props.p : props.pack.digest],
  );
  const state = key ? values[key] : undefined;
  const { controlReason } = useSettingAvailability(def, state);
  // A workspace-only package has no renderer registration. Offer its
  // standard switch only when the Hub has actually declared the setting.
  if ('pack' in props && (!def || def.section !== 'plugins' || row?.digest !== props.pack.digest)) return null;
  if (row?.pending === 'remove') return <span className="muted small">{t('plugins.restart.removing')}</span>;
  if (!key) return <span className="muted small">{t('plugins.page.always')}</span>;
  return (
    <Switch
      checked={'p' in props ? pluginSwitch(props.p, values) : !!row?.desired}
      disabledReason={locked ?? controlReason ?? (!known || !def || !state ? { text: t('settings.error.scope') } : undefined)}
      aria-label={'p' in props ? t(props.p.title) : packageName(props.pack)}
      onChange={async (on) => {
        if (!def) return;
        const id = ++attempt.current;
        const current = () => attempt.current === id;
        onError(undefined);
        const result = await editSetting(key, state, { kind: 'user', value: on }, current);
        if (current() && result.kind === 'failed') onError(result.error);
      }}
    />
  );
}

/** What a plugin's row says besides its description: a switch of the
 * User value (per machine). */
function SwitchNotes({ p }: { p: PluginDef }) {
  const defs = useSettings((s) => s.defs);
  const key = enableSetting(p);
  const perMachine = !!key && defs.some((d) => d.key === key && d.scope !== 'app');
  const row = useHubPlugins((s) => (hasHubPlugin(p) ? pluginRow(p.id, s) : undefined));
  const state = row?.state;
  return (
    <>
      {perMachine && <div className="muted small plugin-per-machine">{t('plugins.page.perMachine')}</div>}
      {row?.reload && row.pending !== 'remove' && row.desired !== row.applied && (
        <div className="small">{t(row.applied ? 'plugins.restart.stillOn' : 'plugins.restart.stillOff')}</div>
      )}
      {!!row?.desired && !!row.requiredBy?.length && key && (
        <div className="muted small">
          {t('plugins.pack.requiredBy', { plugins: row.requiredBy.map((id) => pluginName(id)).join(', ') })}
        </div>
      )}
      {state?.kind === 'failed' && (
        <div className="small error">{t(row?.reload ? 'error.plugin_failed' : 'plugins.restart.hotFailed')}</div>
      )}
      {state?.kind === 'blocked' && (
        <div className="small error">
          {state.by === 'hubRestart'
            ? t('plugins.restart.blocked')
            : t('plugins.restart.requires', { plugin: pluginName(state.by.plugin) })}
        </div>
      )}
    </>
  );
}

/** A plugin as a row of the settings (SettingItem): its icon and name,
 * what it does, and its controls at the end. */
function PluginItem({ p, notes, control }: { p: PluginDef; notes?: ReactNode; control?: ReactNode }) {
  const Icon = p.icon;
  return (
    <SettingItem
      className="plugin-item"
      data-plugin={p.id}
      title={
        <>
          <Icon className="plugin-icon" aria-hidden />
          {t(p.title)}
        </>
      }
      description={
        (p.description || notes) && (
          <>
            {p.description && <div>{t(p.description)}</div>}
            {notes}
          </>
        )
      }
      control={control}
    />
  );
}

function pluginHeaderActive(p: PluginDef, machine: string | undefined, values: Record<string, SettingState>, _row: unknown) {
  return machine ? enabledOn(p, machine, values) : pluginSwitch(p, values);
}

/** The plugin, its description and switch: the top of its settings page;
 * says when it is off. */
export function PluginHeader({ p, machine, withSwitch = true }: { p: PluginDef; machine?: string; withSwitch?: boolean }) {
  const values = useSettings((s) => s.values);
  const [error, setError] = useState<string>();
  const row = useHubPlugins((s) => pluginRow(p.id, s));
  const on = pluginHeaderActive(p, machine, values, row);
  const key = enableSetting(p);
  const exceptions = !machine && key && Object.values(values[key]?.machines ?? {}).includes(true);
  return (
    <div className={`plugin-header ${on ? '' : 'off'}`} data-plugin={p.id}>
      <PluginItem p={p} notes={withSwitch && <SwitchNotes p={p} />} control={withSwitch && <PluginSwitch p={p} onError={setError} />} />
      {!on && (
        <p className="callout warning small" data-plugin-off="">
          {t(exceptions ? 'plugins.page.offDefault' : 'plugins.page.off', { plugin: t(p.title) })}
        </p>
      )}
      {error && <p className="error small">{error}</p>}
    </div>
  );
}

export function matchingPluginRows(plugins: readonly PluginDef[], query: string) {
  return plugins.filter(
    (p) => !localParts.has(p.id) && matchesText([t(p.title), p.description ? t(p.description) : undefined, p.id], query),
  );
}

interface RowControls {
  sections: readonly Section[];
  defs: readonly SettingDef[];
  open(page: string): void;
}
function PluginControls({ p, controls, onError }: { p: PluginDef; controls: RowControls; onError(e: string | undefined): void }) {
  const page = pluginSettingsPage(p, controls.sections, controls.defs);
  return (
    <>
      {page && (
        <IconButton
          icon={SettingsIcon}
          label={t('plugins.page.settings', { plugin: t(p.title) })}
          data-plugin-settings=""
          onPress={() => controls.open(page)}
        />
      )}
      <PluginSwitch p={p} onError={onError} />
    </>
  );
}

export function PluginRows({ plugins, inventory, ...controls }: RowControls & { plugins: readonly PluginDef[]; inventory?: Inventory }) {
  const [error, setError] = useState<string>();
  return (
    <>
      {error && <p className="error small">{error}</p>}
      {plugins.map((p) => (
        <PluginItem
          key={p.id}
          p={p}
          notes={
            <>
              <SwitchNotes p={p} />
              {inventory && <LinkedProcesses id={p.id} inventory={inventory} />}
            </>
          }
          control={<PluginControls p={p} controls={controls} onError={setError} />}
        />
      ))}
    </>
  );
}

function PackageRow({
  pack,
  p,
  controls,
  manager,
  expanded,
  toggle,
}: {
  pack: InstalledPackage;
  p?: PluginDef;
  controls: RowControls;
  manager: PackageManager;
  expanded: boolean;
  toggle(): void;
}) {
  const [error, setError] = useState<string>();
  const workspace = manager.target === 'workspace';
  const Icon = p?.icon ?? Puzzle;
  const title = p ? t(p.title) : packageName(pack);
  return (
    <SettingItem
      className="plugin-item package-item"
      data-plugin={pack.id}
      data-package={pack.id}
      title={
        <>
          <Icon className="plugin-icon" aria-hidden />
          <bdi>{title}</bdi>
        </>
      }
      badges={<PackageBadges pack={pack} />}
      description={
        <>
          {p?.description && <div>{t(p.description)}</div>}
          {workspace && p && <SwitchNotes p={p} />}
          {pack.pending === 'replace' && <div>{t('plugins.pack.pending', { version: pack.nextVersion ?? '' })}</div>}
          {pack.pending === 'remove' && (!workspace || !p) && <div>{t('plugins.restart.removing')}</div>}
          {error && (
            <div className="error small" role="alert">
              {error}
            </div>
          )}
        </>
      }
      control={
        <>
          <button
            type="button"
            className="sm package-expand"
            data-package-expand=""
            aria-expanded={expanded}
            aria-label={t('plugins.pack.expand', { plugin: title })}
            onClick={toggle}
          >
            {t('plugins.pack.details')}
            {expanded ? <ChevronUp aria-hidden /> : <ChevronDown aria-hidden />}
          </button>
          {workspace && p && <PluginControls p={p} controls={controls} onError={setError} />}
          {workspace && !p && pack.pending !== 'remove' && pack.entries.includes('hub') && <PluginSwitch pack={pack} onError={setError} />}
        </>
      }
      wide={expanded && <PackageDetails manager={manager} pack={pack} />}
    />
  );
}

export function PluginsPage({ onOpen }: { onOpen?(page: string): void }) {
  const remote = hostMode() === 'remote';
  const [target, setTarget] = useState<Target>('workspace');
  return (
    <div className="settings-section" data-plugins-page="">
      <h2 className="settings-page-title">{t('settings.section.plugins')}</h2>
      {remote && (
        <Segmented<Target>
          aria-label={t('plugins.pack.target')}
          data-package-target=""
          options={[
            { value: 'workspace', label: t('plugins.pack.workspace') },
            { value: 'device', label: t('plugins.pack.device') },
          ]}
          value={target}
          onChange={setTarget}
        />
      )}
      <Catalog key={target} target={target} remote={remote} onOpen={onOpen} />
    </div>
  );
}

function Catalog({ target, remote, onOpen }: { target: Target; remote: boolean; onOpen?(page: string): void }) {
  const list = usePluginList((s) => s.list);
  const local = useHubPlugins((s) => s.local?.packages);
  const defs = useSettings((s) => s.defs);
  const sections = useSettings((s) => s.sections);
  const [query, setQuery] = useSettingsMemory<string>('plugins.filter', '', anyString);
  // A plugin restart briefly disconnects the catalog. Keep the selected
  // package visible through that gap, including after the version changes.
  const [expanded, setExpanded] = useSettingsMemory<string>('plugins.expanded.' + target, '', anyString);
  const open = onOpen ?? ((page: string) => useStore.getState().openSettings({ page }));
  const controls = { defs, sections, open };
  const manager = usePackageManager(target);
  const { data, failed, busy, operation } = manager;
  const snapshot = data?.snapshot;
  const packages = snapshot?.plugins ?? [];
  const defsById = new Map(list.map((p) => [p.id, p]));
  const localById = new Map(local?.map((p) => [p.id, p]));
  const installed = packages.flatMap((pack) => {
    const p = localById.get(pack.id)?.digest === pack.digest ? defsById.get(pack.id) : undefined;
    if (!matchesText([pack.id, pack.version, packageName(pack), p && t(p.title), p?.description && t(p.description)], query)) return [];
    return [{ pack, p }];
  });
  const linked =
    target === 'device'
      ? []
      : matchingPluginRows(list, query).filter((p) => !localById.has(p.id) && !packages.some((pack) => pack.id === p.id));
  const workspace = target === 'workspace';
  return (
    <>
      {workspace && <PluginRestart />}
      {!workspace && packages.some((p) => p.pending) && <p className="callout warning small">{t('plugins.pack.deviceRestart')}</p>}
      <div className="package-tools">
        <label className="plugins-filter">
          <Search aria-hidden />
          <input
            className="settings-input"
            value={query}
            placeholder={t('plugins.page.filter')}
            aria-label={t('plugins.page.filter')}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        {snapshot?.canChange && (
          <button
            type="button"
            data-plugin-sources=""
            aria-expanded={!!manager.listing}
            onClick={() => (manager.listing ? manager.hideSources() : void manager.sources())}
            disabled={busy || failed}
          >
            {manager.listing ? <ArrowLeft aria-hidden /> : <FolderOpen aria-hidden />}
            {t(manager.listing ? 'plugins.sources.back' : 'plugins.sources.title')}
          </button>
        )}
        {snapshot?.canChange && !manager.listing && (
          <button type="button" disabled={busy || failed} onClick={() => void manager.sources({ action: 'sources', registry: true })}>
            {t('plugins.sources.registry')}
          </button>
        )}
        {snapshot?.canChange && (
          <button type="button" className="primary" data-plugin-install="" disabled={busy || failed} onClick={() => manager.pick()}>
            <FileUp aria-hidden />
            {t(operation.step === 'checking' ? 'plugins.pack.checking' : 'plugins.pack.installZip')}
          </button>
        )}
        <input
          hidden
          type="file"
          ref={manager.file}
          accept=".zip,application/zip"
          data-plugin-zip=""
          onChange={(e) => {
            const picked = e.target.files?.[0];
            e.target.value = '';
            if (picked) void manager.inspect(picked);
          }}
        />
      </div>
      {failed ? (
        <div className="callout warning small package-load" role="alert">
          {t('plugins.pack.loadError')}
          <button type="button" className="sm" onClick={manager.reload}>
            {t('plugins.pack.retry')}
          </button>
        </div>
      ) : !snapshot ? (
        <p className="muted small" role="status">
          {t('plugins.pack.loading')}
        </p>
      ) : !snapshot.canChange ? (
        <p className="muted small">{t('plugins.pack.readOnly')}</p>
      ) : (
        remote && <p className="muted small">{t(workspace ? 'plugins.pack.remoteHint' : 'plugins.pack.deviceHint')}</p>
      )}
      {operation.step === 'scanning' && (
        <p className="muted small" role="status">
          {t('plugins.sources.scanning')}
        </p>
      )}
      {manager.listing ? (
        <PackageSources manager={manager} query={query} remote={remote && workspace} />
      ) : (
        <>
          {snapshot && <NodeSummary nodes={snapshot.nodes} />}
          {installed.length > 0 && (
            <>
              <h3>{t('plugins.pack.installed', { n: installed.length })}</h3>
              {installed.map(({ pack, p }) => (
                <PackageRow
                  key={pack.id}
                  pack={pack}
                  p={p}
                  controls={controls}
                  manager={manager}
                  expanded={expanded === pack.id}
                  toggle={() => setExpanded(expanded === pack.id ? '' : pack.id)}
                />
              ))}
            </>
          )}
          {snapshot && !packages.length && !query && <p className="muted">{t('plugins.pack.empty')}</p>}
          {linked.length > 0 && (
            <>
              {snapshot && <h3>{t('plugins.pack.builtin')}</h3>}
              <PluginRows plugins={linked} inventory={data} {...controls} />
            </>
          )}
          {!linked.length && !installed.length && query && <EmptyState>{t('plugins.page.noMatch')}</EmptyState>}
        </>
      )}
      <PackageReview manager={manager} remote={remote && workspace} />
    </>
  );
}
