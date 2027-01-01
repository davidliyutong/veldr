import { isDomException } from '@workspace/client-core/window';
import { useWindow } from '@workspace/ui/window';
// @state provider-settings | Current settings visit and displayed entry | deep link, provider edit or session change | reopen the current catalog row | discard local forms and confirmations, keep only navigation preferences | Provider settings and endpoint drafts
// @state-input models | Discovery follows the provider source, edits follow the entry revision
// @state-input persistent-ui | A requested settings row takes precedence over the remembered location
// @state-input write-context | Confirmation and undo are bound to the initiating session

import { Fragment, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { KeyRound, PlugZap, Trash2 } from 'lucide-react';
import { t, type MessageKey } from '@host/i18n';
import { openMenu, type MenuEntry } from '@workspace/ui/contextMenu';
import { confirmDialog } from '@workspace/ui/dialogState';
import {
  disabledTriggerProps,
  Select,
  showToast,
  StatusBadge,
  Switch,
  TabPanel,
  Tabs,
  Tooltip,
  undoToast,
  type DisabledReason,
  type Status,
} from '@workspace/ui';
import { setSetting, useSettings } from '@host/settings';
import { useStore } from '@host/windowState';
import { confirmWork, useWork, useWorkVisibility, type WorkRetain, type WorkRunContext } from '@host/workOwner';
import { pluginSwitch, usePluginList, useActivePlugins } from '@host/registry';
import { ProviderLogo } from '@workspace/session-views/components/AgentIcon';
import { agentMachine, ModelPicker, reasonLabel, usePurposeMachine } from './ModelPicker';
import { ModelChecklist } from './ModelChecklist';
import { ProviderPageHead, ProviderRows, type ProviderRow } from '@host/providerRows';
import { capsLabel, logoOf, purposeDescription, typeLabel } from './labels';
import { agentTitle, nameOf, purposeTitle } from '@host/aiLabels';
import { ProviderPanels } from './ProviderPanels';
import { providerCommands, sameProvider } from './commands';
import { captureWrite } from '@host/writeContext';
import {
  discoveredModels,
  invalidateProviderModels,
  isModelsUnavailable,
  modelKey,
  providerErrorText,
  useProviders,
} from '@host/owned/providers';
import { useModelLists } from './discovery';
import {
  projectModels,
  DEFAULT_BASE_URLS,
  FIM_STYLES,
  isApiType,
  parsePurpose,
  purposeKey,
  shows,
  LAST,
  type ModelInfo,
  type Addable,
  type ApiType,
  type FimStyle,
  type ProviderView,
  type PurposeView,
} from '../shared/contract.ts';
import { anyString, oneOf, useSettingsMemory } from '@host/settingsMemory';
import type { CorePageProps } from '@host/settingsPages';
import { SettingItem } from '@host/settingItem';
import {
  ADD_PROVIDER_WORK_KEY,
  AI_PAGE_WORK_KEY,
  endpointWorkKey,
  providersVisibility,
  providersWork,
  removeProviderWorkKey,
  type ProviderWorkResult,
} from './work';

import { AI_PAGE } from './pages';
export { AI_PAGE };
type Tab = 'providers' | 'purposes';
const TABS: readonly Tab[] = ['providers', 'purposes'];

/** Where a row of openSettings({page: 'aiproviders', row}) is. */
function placeOf(row: string | undefined): { tab: Tab; provider?: string } | undefined {
  if (!row) return undefined;
  if (row.startsWith('purpose.')) return { tab: 'purposes' };
  if (row.startsWith('provider:')) return { tab: 'providers', provider: row.slice('provider:'.length) };
  return undefined;
}

export function AiPage({ visit }: CorePageProps) {
  useWorkVisibility(providersVisibility, AI_PAGE_WORK_KEY);
  const row = useStore((s) => s.settingsTab?.view.row);
  const asked = placeOf(row);
  // The tab and provider shown last are shown again (settings/memory.ts),
  // unless asked for a place; a provider removed since is not.
  const [tab, setTab] = useSettingsMemory<Tab>('ai.tab', 'providers', oneOf(TABS), asked?.tab);
  const [remembered, setOpen] = useSettingsMemory<string>('ai.provider', '', anyString, asked?.provider);
  const gone = useProviders((s) => s.loaded && !!remembered && !s.providers.some((x) => x.id === remembered));
  const open = remembered && !(gone && remembered !== asked?.provider) ? remembered : undefined;
  const [intent, setIntent] = useState<{ kind: 'add'; type: ApiType } | { kind: 'return'; purpose: string }>();
  const from = intent?.kind === 'return' ? intent.purpose : undefined;
  const loaded = useProviders((s) => s.loaded);
  const error = useProviders((s) => s.error);

  useEffect(() => {
    void useProviders.getState().load();
  }, []);
  // Chosen in the navigation again: the first page of the tab.
  const seen = useRef(visit);
  useEffect(() => {
    if (seen.current !== visit) setOpen(asked?.provider ?? '');
    seen.current = visit;
    setIntent(undefined);
  }, [visit, row]);

  return (
    <div className="providers-page">
      <h2 className="settings-page-title">{t('settings.section.aiproviders')}</h2>
      <Tabs<Tab>
        idBase="ai-page"
        tabs={TABS.map((id) => ({ value: id, label: t(`providers.tab.${id}` as MessageKey) }))}
        value={tab}
        aria-label={t('settings.section.aiproviders')}
        onChange={(id) => {
          setTab(id);
          setOpen('');
          setIntent(undefined);
        }}
      />
      {error && (
        <p className="error small" role="alert">
          {error}
        </p>
      )}
      <TabPanel idBase="ai-page" value={tab}>
        {!loaded ? (
          <p className="muted small">{t('providers.loading')}</p>
        ) : tab === 'purposes' ? (
          <PurposesTab
            back={from}
            onOpenProvider={(id, purpose) => {
              setIntent({ kind: 'return', purpose });
              setTab('providers');
              setOpen(id);
            }}
          />
        ) : intent?.kind === 'add' ? (
          <AddApiProvider type={intent.type} onDone={(id) => (setIntent(undefined), setOpen(id))} onCancel={() => setIntent(undefined)} />
        ) : open ? (
          <ProviderPage
            key={open}
            id={open}
            backLabel={from ? t('providers.purposes.backTo') : undefined}
            onBack={() => {
              setOpen('');
              if (from) setTab('purposes');
            }}
            onPurposes={() => setTab('purposes')}
          />
        ) : (
          <ProvidersTab onOpen={setOpen} onAddApi={(type) => setIntent({ kind: 'add', type })} />
        )}
      </TabPanel>
    </div>
  );
}

// ---- providers ----

function ProvidersTab({ onOpen, onAddApi }: { onOpen(id: string): void; onAddApi(t: ApiType): void }) {
  const providers = useProviders((s) => s.providers);
  const addable = useProviders((s) => s.addable);
  const problems = useProviders((s) => s.problems);
  const groupOf = (p: ProviderView) => (p.type === 'agent' ? 0 : isApiType(p.type) ? 1 : 2);
  const sorted = [...providers].sort((a, b) => groupOf(a) - groupOf(b) || (groupOf(a) === 1 ? nameOf(a).localeCompare(nameOf(b)) : 0));
  const rows: ProviderRow[] = sorted.map((p) => ({
    id: p.id,
    group: t(`providers.group.${['agent', 'api', 'local'][groupOf(p)]}` as MessageKey),
    logo: logoOf(p),
    name: nameOf(p),
    summary: [typeLabel(p.type), capsLabel(p.caps)].filter(Boolean).join(' · '),
    note: p.enabled && !p.status.available ? reasonLabel(p.status.reason) : undefined,
    status: <ProviderPanels compact provider={p} />,
    on: p.enabled,
    locked: false,
    modified: p.visibleModels.length > 0 || p.manualModels.length > 0,
  }));
  const add = (e: MouseEvent<HTMLButtonElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    openMenu(
      { clientX: r.left, clientY: r.bottom, preventDefault: () => {}, stopPropagation: () => {} },
      addMenu(addable, onAddApi, onOpen),
    );
  };
  return (
    <>
      <p className="setting-desc providers-page-intro">{t('providers.intro')}</p>
      {problems.length > 0 && (
        <div className="settings-problems small">
          {problems.map((p, i) => (
            <div key={i} className="muted">
              {p}
            </div>
          ))}
        </div>
      )}
      <ProviderRows
        rows={rows}
        onOpen={onOpen}
        onToggle={(id, on) =>
          void toggle(
            providers.find((row) => row.id === id),
            on,
          )
        }
        toggleLabel={(r) => t('providers.toggle', { provider: r.name })}
        onAdd={add}
        addLabel={t('providers.add')}
        menu={(r) => {
          const p = providers.find((x) => x.id === r.id);
          return p ? [{ label: t('providers.remove'), danger: true, run: () => void removeProvider(p) }] : [];
        }}
      />
    </>
  );
}

/** The purposes and backups that use a provider: each choice's setting and
 * name. */
function choicesUsing(
  provider: string,
  purposes: readonly PurposeView[],
  values: ReturnType<typeof useSettings.getState>['values'],
): { key: string; title: string }[] {
  const uses = (key: string, value: string) => parsePurpose(String(values[key]?.value ?? value))?.provider === provider;
  return purposes.flatMap((pp) => [
    ...(uses(pp.key, pp.value) ? [{ key: pp.key, title: purposeTitle(pp) }] : []),
    ...(pp.fallback && uses(pp.fallback.key, pp.fallback.value)
      ? [{ key: pp.fallback.key, title: t('providers.purposes.backupOf', { purpose: purposeTitle(pp) }) }]
      : []),
  ]);
}

function reportFailure(error: unknown) {
  if (!isDomException(error, 'AbortError')) useProviders.setState({ error: providerErrorText(error) });
}

function confirmProviderWork(
  workKeyId: string,
  p: ProviderView,
  options: Parameters<typeof confirmDialog>[0],
  exec: (ctx: WorkRunContext) => Promise<ProviderWorkResult>,
  opts?: { retain?: WorkRetain },
) {
  if (!sameProvider(p)) {
    useProviders.setState({ error: t('providers.changed') });
    return Promise.resolve(undefined);
  }
  return confirmWork(
    providersWork,
    workKeyId,
    async (signal) => {
      if (!sameProvider(p)) {
        useProviders.setState({ error: t('providers.changed') });
        return false;
      }
      const ok = await confirmDialog(options, signal);
      if (!ok || signal.aborted) return false;
      if (!sameProvider(p)) {
        if (providersVisibility.isVisible(workKeyId) || providersVisibility.isVisible(AI_PAGE_WORK_KEY)) {
          useProviders.setState({ error: t('providers.changed') });
        } else {
          showToast(t('providers.changed'), 'error');
        }
        return false;
      }
      return true;
    },
    exec,
    opts,
  );
}

/** Removes a provider after asking, naming the purposes and backups that
 * use it; then done (its page goes back to the list). */
function removeProvider(p: ProviderView, done: () => void = () => {}) {
  const used = choicesUsing(p.id, useProviders.getState().purposes, useSettings.getState().values).map((c) => c.title);
  return confirmProviderWork(
    removeProviderWorkKey(p.id),
    p,
    {
      title: t('providers.remove.title', { provider: nameOf(p) }),
      message: used.length ? t('providers.remove.messageUsed', { purposes: used.join(', ') }) : t('providers.remove.message'),
      confirm: t('providers.remove'),
      danger: true,
    },
    async () => {
      try {
        await providerCommands.remove(p);
        done();
        return undefined;
      } catch (error) {
        if (isDomException(error, 'AbortError')) return undefined;
        if (providersVisibility.isVisible(AI_PAGE_WORK_KEY)) {
          useProviders.setState({ error: providerErrorText(error) });
          return undefined;
        }
        throw error;
      }
    },
    { retain: 'none' },
  );
}

async function toggle(p: ProviderView | undefined, enabled: boolean) {
  if (p) await providerCommands.update(p, { enabled }).catch(reportFailure);
}

function addMenu(addable: readonly Addable[], onAddApi: (t: ApiType) => void, onOpen: (id: string) => void): MenuEntry[] {
  const api = addable.filter((a) => isApiType(a.type));
  const agents = addable.filter((a) => a.type === 'agent');
  const local = addable.filter((a) => a.type === 'local');
  const create = async (a: Addable) => {
    const saved = await providerCommands.create({ type: a.type, kind: a.kind }).catch(reportFailure);
    if (saved && sameProvider(saved)) onOpen(saved.id);
  };
  return [
    ...api.map((a): MenuEntry => ({
      label: typeLabel(a.type),
      icon: <ProviderLogo provider={logoOf({ type: a.type, name: '' })} />,
      run: () => onAddApi(a.type as ApiType),
    })),
    'sep',
    ...agents.map((a): MenuEntry => ({
      label: agentTitle(a.kind!),
      hint: a.exists ? t('providers.add.exists') : undefined,
      icon: <ProviderLogo provider={logoOf({ type: 'agent', kind: a.kind, name: '' })} />,
      disabled: a.exists,
      run: () => void create(a),
    })),
    'sep',
    ...local.map((a): MenuEntry => ({
      label: t('aiProviders.type.local'),
      hint: a.exists ? t('providers.add.exists') : undefined,
      disabled: a.exists,
      run: () => void create(a),
    })),
  ];
}

function AddApiProvider({ type, onDone, onCancel }: { type: ApiType; onDone(id: string): void; onCancel(): void }) {
  const [name, setName] = useState('');
  const [baseUrl, setBaseUrl] = useState(type === 'openai-compatible' ? '' : DEFAULT_BASE_URLS[type]);
  const [apiKey, setApiKey] = useState('');
  const [fim, setFim] = useState<FimStyle | ''>('');
  const work = useWork(providersWork, ADD_PROVIDER_WORK_KEY, { visibility: providersVisibility });
  const busy = work?.kind === 'running';
  const error = work?.kind === 'failed' ? work.error : undefined;
  const mountedRef = useRef(true);
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    providersWork.dismiss(ADD_PROVIDER_WORK_KEY);
  }, [type]);
  const submit = () =>
    providersWork.run(ADD_PROVIDER_WORK_KEY, async ({ permitted }) => {
      try {
        const saved = await providerCommands.create({
          type,
          name: name.trim() || undefined,
          baseUrl: baseUrl.trim() || undefined,
          apiKey: apiKey.trim() || undefined,
          fim: fim || undefined,
        });
        if (!permitted() || !sameProvider(saved)) return undefined;
        // Refresh models even if the form closed before creation settled; only navigate while mounted.
        void providerCommands.refreshModels(saved);
        if (mountedRef.current) onDoneRef.current(saved.id);
        return { kind: 'created' as const, id: saved.id };
      } catch (e) {
        if (isDomException(e, 'AbortError')) return undefined;
        throw e;
      }
    });
  // Why Add cannot act yet: it is adding, or a compatible endpoint has no address.
  const blocked: DisabledReason | undefined = busy
    ? 'running'
    : type === 'openai-compatible' && !baseUrl.trim()
      ? { text: t('ui.form.fill', { field: t('providers.field.baseUrl') }) }
      : undefined;
  return (
    <form
      className="providers-provider-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!blocked) void submit();
      }}
    >
      <ProviderPageHead logo={logoOf({ type, name: '' })} name={t('providers.addTitle', { type: typeLabel(type) })} onBack={onCancel} />
      <Field label={t('providers.field.name')}>
        <input
          className="settings-input"
          value={name}
          placeholder={typeLabel(type)}
          aria-label={t('providers.field.name')}
          onChange={(e) => setName(e.target.value)}
        />
      </Field>
      <Field
        label={t('providers.field.baseUrl')}
        desc={t(`providers.field.baseUrl.${type === 'openai-compatible' ? 'compatible' : 'official'}` as MessageKey)}
      >
        <input
          className="settings-input"
          value={baseUrl}
          required={type === 'openai-compatible'}
          placeholder="https://…/v1"
          spellCheck={false}
          aria-label={t('providers.field.baseUrl')}
          onChange={(e) => setBaseUrl(e.target.value)}
        />
      </Field>
      <Field
        label={t('providers.field.apiKey')}
        desc={t(type === 'openai-compatible' ? 'providers.field.apiKey.optional' : 'providers.field.apiKey.desc')}
      >
        <input
          className="settings-input"
          type="password"
          autoComplete="new-password"
          data-1p-ignore=""
          data-lpignore="true"
          value={apiKey}
          aria-label={t('providers.field.apiKey')}
          onChange={(e) => setApiKey(e.target.value)}
        />
      </Field>
      {type === 'openai-compatible' && <FimField value={fim} onChange={setFim} />}
      <p className="muted small">{t('providers.privacy')}</p>
      {error && (
        <p className="error small" role="alert">
          {error}
        </p>
      )}
      <div className="row">
        <Tooltip disabledReason={blocked}>
          <button type="submit" className="primary" {...disabledTriggerProps(blocked)}>
            {t('providers.addSubmit')}
          </button>
        </Tooltip>
        <button type="button" onClick={onCancel}>
          {t('providers.cancel')}
        </button>
      </div>
    </form>
  );
}

/** A field of a provider as a settings row: its name and what it is for
 * on the left, its control on the right. */
function Field({ label, desc, children, className }: { label: string; desc?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <SettingItem
      className={['providers-provider-field', className].filter(Boolean).join(' ')}
      title={label}
      description={desc}
      control={children}
    />
  );
}

function FimField({
  value,
  onChange,
  disabledReason,
}: {
  value: FimStyle | '';
  onChange(v: FimStyle | ''): void;
  disabledReason?: DisabledReason;
}) {
  return (
    <Field label={t('providers.field.fim')} desc={t('providers.field.fim.desc')}>
      <Select<FimStyle | 'none'>
        items={[
          { value: 'none', label: t('providers.fim.none') },
          ...FIM_STYLES.map((s) => ({ value: s, label: t(`providers.fim.${s}` as MessageKey) })),
        ]}
        value={value || 'none'}
        disabledReason={disabledReason}
        aria-label={t('providers.field.fim')}
        onChange={(v) => onChange(v === 'none' ? '' : v)}
      />
    </Field>
  );
}

/** One provider's page. */
function ProviderPage({
  id,
  backLabel,
  onBack,
  onPurposes,
}: {
  id: string;

  /** Where Back goes, when not the list (the purpose it was opened from). */
  backLabel?: string;
  onBack(): void;
  onPurposes(): void;
}) {
  const p = useProviders((s) => s.providers.find((x) => x.id === id));
  const mountedRef = useRef(true);
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  if (!p) {
    return (
      <>
        <ProviderPageHead logo="openai-compatible" name={id} onBack={onBack} backLabel={backLabel} />
        <p className="muted">{t('providers.gone')}</p>
      </>
    );
  }
  const remove = () =>
    removeProvider(p, () => {
      if (mountedRef.current) onBackRef.current();
    });
  return (
    <div data-provider-page={p.id}>
      <ProviderPageHead
        logo={logoOf(p)}
        name={nameOf(p)}
        onBack={onBack}
        backLabel={backLabel}
        actions={
          <button type="button" className="sm danger" onClick={() => void remove()}>
            <Trash2 aria-hidden /> {t('providers.remove')}
          </button>
        }
      />
      <SettingItem
        className="bool"
        data-provider-enabled=""
        title={t('providers.enabled')}
        description={
          <>
            {[typeLabel(p.type), capsLabel(p.caps)].filter(Boolean).join(' · ')}
            {p.enabled && !p.status.available && <span className="providers-provider-why"> — {reasonLabel(p.status.reason)}</span>}
          </>
        }
        control={
          <Switch checked={p.enabled} aria-label={t('providers.toggle', { provider: nameOf(p) })} onChange={(on) => void toggle(p, on)} />
        }
      />
      <UsedBy provider={p} onPurposes={onPurposes} />
      {isApiType(p.type) && <Endpoint provider={p} />}
      <ProviderPanels provider={p}>
        <Models key="models" provider={p} />
      </ProviderPanels>
    </div>
  );
}

/** The purposes and backups that use the provider, each a link to its row. */
function UsedBy({ provider, onPurposes }: { provider: ProviderView; onPurposes(): void }) {
  const purposes = useProviders((s) => s.purposes);
  const values = useSettings((s) => s.values);
  const used = choicesUsing(provider.id, purposes, values);
  if (!used.length) return null;
  return (
    <SettingItem
      title={t('providers.usedBy')}
      data-provider-used-by=""
      wide={
        <div className="ui-flow providers-chips">
          {used.map((c) => (
            <button
              key={c.key}
              type="button"
              className="ghost sm providers-chip"
              onClick={() => {
                useStore.getState().setSettingsView({ row: c.key });
                onPurposes();
              }}
            >
              {c.title}
            </button>
          ))}
        </div>
      }
    />
  );
}

type EndpointAction =
  | { kind: 'test' }
  | { kind: 'setKey'; key: string }
  | { kind: 'removeKey' }
  | { kind: 'update'; patch: Parameters<typeof providerCommands.update>[1] };

async function execEndpoint(entry: ProviderView, action: EndpointAction): Promise<ProviderWorkResult> {
  try {
    switch (action.kind) {
      case 'test': {
        const r = await providerCommands.test(entry);
        if (!sameProvider(entry)) return undefined;
        invalidateProviderModels(entry.id);
        return { kind: 'endpoint', revision: entry.editRevision, text: t('providers.test.ok', { ms: r.latencyMs, n: r.models }) };
      }
      case 'setKey': {
        const saved = await providerCommands.setKey(entry, action.key);
        if (!sameProvider(saved)) return undefined;
        void providerCommands.refreshModels(saved);
        return { kind: 'endpoint', revision: saved.editRevision, text: t('providers.key.saved') };
      }
      case 'removeKey':
        await providerCommands.deleteKey(entry);
        return undefined;
      case 'update': {
        const saved = await providerCommands.update(entry, action.patch);
        return { kind: 'endpoint', revision: saved.editRevision, text: t('providers.saved') };
      }
    }
  } catch (e) {
    if (isDomException(e, 'AbortError')) return undefined;
    throw e;
  }
}

function Endpoint({ provider: p }: { provider: ProviderView }) {
  const [name, setName] = useState(p.name);
  const [baseUrl, setBaseUrl] = useState(p.baseUrl ?? '');
  // Undefined keeps the saved-key hint visible. Even an empty string is a replacement draft.
  const [key, setKey] = useState<string>();
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  useEffect(() => setName(p.name), [p.name]);
  useEffect(() => setBaseUrl(p.baseUrl ?? ''), [p.baseUrl]);
  useEffect(() => setKey(undefined), [p.modelRevision]);
  const endpointKey = endpointWorkKey(p.id);
  const work = useWork(providersWork, endpointKey, { visibility: providersVisibility });
  const busy = work?.kind === 'running';
  const error = work?.kind === 'failed' ? work.error : undefined;
  const notice = work?.kind === 'done' && work.value?.kind === 'endpoint' ? work.value : undefined;
  const run = async (action: EndpointAction) => {
    const entry = p;
    const outcome = await providersWork.run(endpointKey, () => execEndpoint(entry, action));
    if (action.kind === 'setKey' && outcome?.kind === 'done' && mountedRef.current) setKey(undefined);
  };
  const message = error ?? (notice?.revision === p.editRevision ? notice.text : undefined);
  const save = (patch: Parameters<typeof providerCommands.update>[1]) => run({ kind: 'update', patch });
  const urlChanged = !!baseUrl.trim() && baseUrl.trim() !== (p.baseUrl ?? '');
  // A key belongs to its endpoint: another address drops it, which is said
  // before rather than found after.
  const saveUrl = async () => {
    if (busy) return;
    const nextUrl = baseUrl.trim();
    const entry = p;
    if (entry.key?.set) {
      await confirmProviderWork(
        endpointKey,
        entry,
        {
          title: t('providers.baseUrl.title'),
          message: t('providers.baseUrl.dropsKey'),
          confirm: t('providers.baseUrl.save'),
          danger: true,
        },
        () => execEndpoint(entry, { kind: 'update', patch: { baseUrl: nextUrl } }),
      );
      return;
    }
    await save({ baseUrl: nextUrl });
  };
  const removeKey = () =>
    confirmProviderWork(
      endpointKey,
      p,
      {
        title: t('providers.key.removeTitle', { provider: nameOf(p) }),
        message: t('providers.key.removeMessage'),
        confirm: t('providers.key.remove'),
        danger: true,
      },
      () => execEndpoint(p, { kind: 'removeKey' }),
    );
  const busyReason: DisabledReason | undefined = busy ? 'running' : undefined;
  const keyReason: DisabledReason | undefined =
    busyReason ?? (key?.trim() ? undefined : { text: t('ui.form.fill', { field: t('providers.field.apiKey') }) });
  return (
    <div data-provider-endpoint="">
      <Field label={t('providers.field.name')}>
        <input
          className="settings-input"
          value={name}
          aria-label={t('providers.field.name')}
          onChange={(e) => setName(e.target.value)}
          onBlur={() => name.trim() && name.trim() !== p.name && void save({ name: name.trim() })}
        />
      </Field>
      <Field label={t('providers.field.baseUrl')}>
        <span className="row">
          <input
            className="settings-input"
            value={baseUrl}
            spellCheck={false}
            aria-label={t('providers.field.baseUrl')}
            onChange={(e) => setBaseUrl(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && urlChanged) void saveUrl();
              if (e.key === 'Escape') setBaseUrl(p.baseUrl ?? '');
            }}
          />
          {urlChanged && (
            <>
              <Tooltip disabledReason={busyReason}>
                <button type="button" className="sm" onClick={() => void saveUrl()} {...disabledTriggerProps(busyReason)}>
                  {t('providers.baseUrl.save')}
                </button>
              </Tooltip>
              <button type="button" className="sm ghost" onClick={() => setBaseUrl(p.baseUrl ?? '')}>
                {t('providers.cancel')}
              </button>
            </>
          )}
        </span>
      </Field>
      <Field label={t('providers.field.apiKey')} desc={t('providers.key.where')}>
        {p.key?.set && key === undefined ? (
          <div className="row">
            <KeyRound aria-hidden className="muted" />
            <code>{p.key.hint ?? t('providers.key.set')}</code>
            <button type="button" className="sm" onClick={() => setKey('')}>
              {t('providers.key.replace')}
            </button>
            <Tooltip disabledReason={busyReason}>
              <button type="button" className="sm danger" {...disabledTriggerProps(busyReason)} onClick={() => void removeKey()}>
                {t('providers.key.remove')}
              </button>
            </Tooltip>
          </div>
        ) : (
          <form
            className="row"
            onSubmit={(e) => {
              e.preventDefault();
              if (key?.trim()) void run({ kind: 'setKey', key: key.trim() });
            }}
          >
            <input
              className="settings-input"
              type="password"
              autoComplete="new-password"
              data-1p-ignore=""
              data-lpignore="true"
              disabled={busy}
              value={key ?? ''}
              aria-label={t('providers.field.apiKey')}
              placeholder={t(p.type === 'openai-compatible' ? 'providers.field.apiKey.optional' : 'providers.field.apiKey.desc')}
              onChange={(e) => setKey(e.target.value)}
            />
            <Tooltip disabledReason={keyReason}>
              <button type="submit" className="sm" {...disabledTriggerProps(keyReason)}>
                {t('providers.key.save')}
              </button>
            </Tooltip>
          </form>
        )}
      </Field>
      {p.type === 'openai-compatible' && (
        <FimField disabledReason={busyReason} value={p.fim ?? ''} onChange={(v) => void save({ fim: v || null })} />
      )}
      <div className="row providers-provider-test">
        <Tooltip disabledReason={busyReason}>
          <button type="button" className="sm" {...disabledTriggerProps(busyReason)} onClick={() => void run({ kind: 'test' })}>
            <PlugZap aria-hidden /> {t('providers.test')}
          </button>
        </Tooltip>
      </div>
      {!busy && message && (
        <p className={`providers-provider-notice ${error ? 'error small' : 'muted small'}`} role={error ? 'alert' : 'status'}>
          {message}
        </p>
      )}
    </div>
  );
}

/** The provider's models and which of them are shown. */
function Models({ provider: p }: { provider: ProviderView }) {
  const machines = useStore((s) => s.machines);
  const order = useStore((s) => s.order);
  const ready = useMemo(() => order.map((id) => machines[id]).filter((m) => m && m.status === 'ready'), [order, machines]);
  const [selected, setMachine] = useState<string>();
  const machine = ready.find((m) => m?.id === selected)?.id ?? ready.find((m) => m?.kind === 'local')?.id ?? ready[0]?.id ?? agentMachine();
  // Chats ask the chosen machine's chat host; without them the hub's host
  // asks the agent itself, so there is no machine to choose.
  const perMachine = useActivePlugins().some((p) => p.machineModels);
  const m = p.type === 'agent' && perMachine ? machine : undefined;
  const discovery = useModelLists([p], m);
  const catalog = discovery.models[modelKey(p.id, m)];
  const models = useMemo(() => projectModels(p, discoveredModels(catalog) ?? []), [p, catalog]);
  const patch = (body: Parameters<typeof providerCommands.update>[1]) => providerCommands.update(p, body).catch(reportFailure);
  return (
    <div data-provider-models="">
      <ModelChecklist
        models={models}
        catalog={catalog}
        visible={p.visibleModels}
        manual={p.manualModels}
        onChange={(visibleModels) => void patch({ visibleModels })}
        onAddManual={(id) =>
          void patch({
            manualModels: [...p.manualModels, id],
            ...(p.visibleModels.length ? { visibleModels: [...p.visibleModels, id] } : {}),
          })
        }
        onRemoveManual={(id) => {
          const current = captureWrite();
          const manualModels = p.manualModels.filter((x) => x !== id);
          const visibleModels = p.visibleModels.filter((x) => x !== id);
          void patch({ manualModels, visibleModels }).then((saved) => {
            if (!saved || !current()) return;
            undoToast(t('providers.models.removedManual', { model: id }), async () => {
              if (!current() || !sameProvider(saved)) throw new Error(t('providers.changed'));
              await providerCommands.update(saved, { manualModels: p.manualModels, visibleModels: p.visibleModels });
            });
          });
        }}
        onRefresh={() => void providerCommands.refreshModels(p, m)}
        empty={t(
          !discovery.ready ? 'providers.ready.unavailable' : p.type === 'agent' ? 'providers.models.noneAgent' : 'providers.models.noneApi',
        )}
        tools={
          p.type === 'agent' &&
          perMachine &&
          ready.length > 1 && (
            <Select
              items={ready.map((x) => ({ value: x!.id, label: x!.label || x!.id }))}
              value={machine}
              aria-label={t('providers.models.machine')}
              onChange={setMachine}
            />
          )
        }
      />
    </div>
  );
}

// ---- purposes ----

/** Whether a purpose's choice can run now, and if not, why, in the words
 * of ui/status.ts: off is a choice (neutral); what the user can fix asks
 * for attention. */
export function purposeReadiness(
  value: string,
  providers: readonly ProviderView[],
  models: ReturnType<typeof useProviders.getState>['models'],
  machine?: string,
): { status: Status; label: string } {
  const v = parsePurpose(value);
  if (!v) return { status: 'off', label: t('providers.ready.off') };
  const e = providers.find((x) => x.id === v.provider);
  if (!e) return { status: 'attention', label: t('providers.ready.removed') };
  if (!e.enabled) return { status: 'attention', label: t('providers.ready.providerOff', { provider: nameOf(e) }) };
  if (!e.status.available) return { status: 'attention', label: reasonLabel(e.status.reason) || t('providers.ready.unavailable') };
  if (v.model && v.model !== LAST) {
    const state = models[modelKey(e.id, e.type === 'agent' ? machine : undefined)];
    const discovered = discoveredModels(state);
    const listed: ModelInfo[] | undefined = discovered && projectModels(e, discovered);
    const m = listed?.find((x) => x.id === v.model);
    if (!m && (state?.status === 'error' || isModelsUnavailable(state)))
      return { status: 'attention', label: t('providers.ready.unavailable') };
    if (e.type === 'local' && m?.installed === false) return { status: 'attention', label: t('providers.picker.notInstalled') };
    if (listed && !m && !e.manualModels.includes(v.model)) return { status: 'attention', label: t('providers.picker.unavailable') };
    if (m && !shows(e, m.id)) return { status: 'attention', label: t('providers.ready.hidden') };
  }
  return { status: 'ready', label: t('providers.ready.ready') };
}

/** Whether a purpose's backup would stand in, in the words of ui/status.ts:
 * in use while the own choice cannot run; what would keep it from running
 * otherwise; attention when it is the own choice again (no backup at all). */
export function backupReadiness(
  backup: string,
  own: string,
  ownStatus: Status,
  providers: readonly ProviderView[],
  models: ReturnType<typeof useProviders.getState>['models'],
  machine?: string,
): { status: Status; label: string } {
  if (!backup) return { status: 'off', label: t('providers.picker.none') };
  if (backup.trim() === own.trim()) return { status: 'attention', label: t('providers.ready.backupSame') };
  const ready = purposeReadiness(backup, providers, models, machine);
  if (ready.status === 'ready' && ownStatus === 'attention') return { status: 'ready', label: t('providers.ready.backupInUse') };
  return ready;
}

function PurposesTab({
  back,
  onOpenProvider,
}: {
  /** The purpose to show again (Back from a provider opened from it). */
  back?: string;
  onOpenProvider(id: string, purpose: string): void;
}) {
  const document = useWindow()?.document;

  const purposes = useProviders((s) => s.purposes);
  const providers = useProviders((s) => s.providers);
  const machine = usePurposeMachine();
  const models = useProviders((s) => s.models);
  const providerLabel = (id: string) => {
    const p = providers.find((x) => x.id === id);
    return p ? nameOf(p) : id;
  };
  const plugins = usePluginList((s) => s.list);
  const values = useSettings((s) => s.values);
  const asked = useStore((s) => s.settingsTab?.view.row);
  const groups = useMemo(() => {
    const out: { plugin: string; title: string; list: PurposeView[] }[] = [];
    for (const pp of purposes) {
      const def = plugins.find((x) => x.id === pp.plugin);
      if (def && !pluginSwitch(def, values)) continue;
      let g = out.find((x) => x.plugin === pp.plugin);
      if (!g) out.push((g = { plugin: pp.plugin, title: def ? t(def.title) : pp.plugin, list: [] }));
      g.list.push(pp);
    }
    return out;
  }, [purposes, plugins, values]);
  const focus = back ?? asked;
  useEffect(() => {
    if (!focus?.startsWith('purpose.')) return;
    document.querySelector<HTMLElement>(`.providers-purpose[data-key="${CSS.escape(focus)}"]`)?.scrollIntoView?.({ block: 'center' });
  }, [focus, groups.length]);
  if (!groups.length) return <p className="muted">{t('providers.purposes.none')}</p>;
  return (
    <>
      <p className="setting-desc providers-page-intro">{t('providers.purposes.intro')}</p>
      {groups.map((g) => (
        <section key={g.plugin} data-purpose-group={g.plugin}>
          <h4 className="settings-group">{g.title}</h4>
          {g.list.map((pp) => {
            const value = String(values[purposeKey(pp.id)]?.value ?? pp.value);
            const desc = purposeDescription(pp);
            const v = parsePurpose(value);
            const ready = purposeReadiness(value, providers, models, machine);
            const providerLink = (id: string | undefined, from: string) =>
              id &&
              providers.some((x) => x.id === id) && (
                <button type="button" className="link providers-purpose-provider" onClick={() => onOpenProvider(id, from)}>
                  {t('providers.purposes.openProviderNamed', { provider: providerLabel(id) })}
                </button>
              );
            return (
              <Fragment key={pp.id}>
                <SettingItem
                  className={`providers-purpose ${focus === pp.key ? 'asked' : ''}`}
                  data-key={pp.key}
                  data-ready={ready.status}
                  title={purposeTitle(pp)}
                  description={desc}
                  control={
                    <ModelPicker
                      purpose={pp}
                      value={value}

                      canAdd
                      aria-label={purposeTitle(pp)}
                      onChange={(next) => void setSetting(pp.key, next)}
                    />
                  }
                >
                  <div className="providers-purpose-foot small">
                    <StatusBadge status={ready.status}>{ready.label}</StatusBadge>
                    {providerLink(v?.provider, pp.key)}
                  </div>
                </SettingItem>
                {pp.fallback &&
                  (() => {
                    const fb = pp.fallback;
                    const backup = String(values[fb.key]?.value ?? fb.value);
                    const state = backupReadiness(backup, value, ready.status, providers, models, machine);
                    return (
                      <SettingItem
                        className={`providers-purpose ${focus === fb.key ? 'asked' : ''}`}
                        data-key={fb.key}
                        data-ready={state.status}
                        title={t('providers.purposes.backup')}
                        description={t('providers.purposes.backupDesc')}
                        control={
                          <ModelPicker
                            purpose={pp}
                            value={backup}
                            offLabel={t('providers.picker.none')}
                            disabledReason={!v && !backup ? { text: t('providers.purposes.backupNeedsOwn') } : undefined}
                            canAdd
                            aria-label={t('providers.purposes.backupOf', { purpose: purposeTitle(pp) })}
                            onChange={(next) => void setSetting(fb.key, next)}
                          />
                        }
                      >
                        {backup && (
                          <div className="providers-purpose-foot small">
                            <StatusBadge status={state.status}>{state.label}</StatusBadge>
                            {providerLink(parsePurpose(backup)?.provider, fb.key)}
                          </div>
                        )}
                      </SettingItem>
                    );
                  })()}
              </Fragment>
            );
          })}
        </section>
      ))}
    </>
  );
}
