// Settings › AI (docs/features/44-ai-providers.md): every way the product
// reaches a model, in one place. Providers lists the entries (API
// endpoints, the coding agents, the local engine), each with its switch
// and its own page (its endpoint and key, its models and which of them are
// shown, the purposes that use it); admins add and remove them. Purposes
// lists what each feature that is on uses: one picker per purpose that
// chooses provider and model together, and under it the backup's where the
// purpose takes one. Opened at a row (openSettings {page: 'aiproviders',
// row}), it shows that purpose (purpose.<id>), its backup
// (purpose.<id>.fallback) or provider (provider:<id>).

import { Fragment, Suspense, useEffect, useMemo, useRef, useState, type InputHTMLAttributes, type MouseEvent, type ReactNode } from 'react';
import { KeyRound, PlugZap, Trash2 } from 'lucide-react';
import { t, type MessageKey } from '../i18n';
import { openMenu, type MenuEntry } from '../contextMenu';
import { confirmDialog } from '../dialog';
import {
  disabledReasonText,
  disabledTriggerProps,
  Select,
  StatusBadge,
  Switch,
  TabPanel,
  Tabs,
  Tooltip,
  undoToast,
  type DisabledReason,
  type Status,
} from '../ui';
import { setSetting, useSettings } from '../settings';
import { useStore } from '../state/store';
import { pluginSwitch, usePluginList, usePluginOn } from '../plugins/registry';
import { ProviderLogo } from '../components/AgentIcon';
import { agentMachine, ModelPicker, reasonLabel } from './ModelPicker';
import { ModelChecklist } from './ModelChecklist';
import { ProviderPageHead, ProviderRows, type ProviderRow } from './ProviderRows';
import { agentTitle, capsLabel, logoOf, nameOf, purposeDescription, purposeTitle, typeLabel } from './labels';
import { ProviderRowStatus, useProviderPanels } from './panels';
import { providerErrorText, providersApi, useModels, useProviders } from './providers';
import {
  DEFAULT_BASE_URLS,
  FIM_STYLES,
  isApiType,
  parsePurpose,
  purposeKey,
  shows,
  LAST,
  type Addable,
  type ApiType,
  type FimStyle,
  type ProviderView,
  type PurposeView,
} from './types';
import { anyString, oneOf, useSettingsMemory } from '../components/settings/memory';
import type { CorePageProps } from '../components/settings/pages';
import { SettingItem } from '../components/settings/SettingItem';

export const AI_PAGE = 'aiproviders';
type Tab = 'providers' | 'purposes';
const TABS: readonly Tab[] = ['providers', 'purposes'];

/** Where a row of openSettings({page: 'aiproviders', row}) is. */
function placeOf(row: string | undefined): { tab: Tab; provider?: string } | undefined {
  if (!row) return undefined;
  if (row.startsWith('purpose.')) return { tab: 'purposes' };
  if (row.startsWith('provider:')) return { tab: 'providers', provider: row.slice('provider:'.length) };
  return undefined;
}

export function AiPage({ viewOnly, visit }: CorePageProps) {
  const asked = useStore((s) => s.settingsTab?.view.row);
  // The tab and provider shown last are shown again (settings/memory.ts),
  // unless asked for a place; a provider removed since is not.
  const [tab, setTab] = useSettingsMemory<Tab>('ai.tab', 'providers', oneOf(TABS), placeOf(asked)?.tab);
  const [remembered, setOpen] = useSettingsMemory<string>('ai.provider', '', anyString, placeOf(asked)?.provider);
  const gone = useProviders((s) => s.loaded && !!remembered && !s.providers.some((x) => x.id === remembered));
  const open = remembered && !(gone && remembered !== placeOf(asked)?.provider) ? remembered : undefined;
  const [draft, setDraft] = useState<ApiType>();
  // The purpose a provider was opened from: Back returns to it.
  const [from, setFrom] = useState<string>();
  const loaded = useProviders((s) => s.loaded);
  const error = useProviders((s) => s.error);

  useEffect(() => {
    void useProviders.getState().load();
  }, []);
  useEffect(() => {
    const p = placeOf(asked);
    if (!p) return;
    setTab(p.tab);
    if (p.provider) setOpen(p.provider);
  }, [asked]);
  // Chosen in the navigation again: the first page of the tab.
  const seen = useRef(visit);
  useEffect(() => {
    if (seen.current !== visit) {
      setOpen('');
      setDraft(undefined);
    }
    seen.current = visit;
  }, [visit]);

  return (
    <div>
      <h2 className="settings-page-title">{t('settings.section.aiproviders')}</h2>
      <Tabs<Tab>
        idBase="ai-page"
        tabs={(['providers', 'purposes'] as const).map((id) => ({ value: id, label: t(`aiProviders.tab.${id}` as MessageKey) }))}
        value={tab}
        aria-label={t('settings.section.aiproviders')}
        onChange={(id) => {
          setTab(id);
          setOpen('');
          setDraft(undefined);
          setFrom(undefined);
        }}
      />
      {error && (
        <p className="error small" role="alert">
          {error}
        </p>
      )}
      <TabPanel idBase="ai-page" value={tab}>
        {!loaded ? (
          <p className="muted small">{t('aiProviders.loading')}</p>
        ) : tab === 'purposes' ? (
          <PurposesTab
            viewOnly={viewOnly}
            back={from}
            onOpenProvider={(id, purpose) => {
              setFrom(purpose);
              setTab('providers');
              setOpen(id);
            }}
          />
        ) : draft ? (
          <AddApiProvider type={draft} onDone={(id) => (setDraft(undefined), setOpen(id))} onCancel={() => setDraft(undefined)} />
        ) : open ? (
          <ProviderPage
            id={open}
            viewOnly={viewOnly}
            backLabel={from ? t('aiProviders.purposes.backTo') : undefined}
            onBack={() => {
              setOpen('');
              if (from) setTab('purposes');
            }}
            onPurposes={() => setTab('purposes')}
          />
        ) : (
          <ProvidersTab viewOnly={viewOnly} onOpen={setOpen} onAddApi={setDraft} />
        )}
      </TabPanel>
    </div>
  );
}

// ---- providers ----

function ProvidersTab({ viewOnly, onOpen, onAddApi }: { viewOnly: boolean; onOpen(id: string): void; onAddApi(t: ApiType): void }) {
  const providers = useProviders((s) => s.providers);
  const addable = useProviders((s) => s.addable);
  const problems = useProviders((s) => s.problems);
  const level = useSettings((s) => s.level);
  const admin = level === 'admin' && !viewOnly;
  const groupOf = (p: ProviderView) => (p.type === 'agent' ? 0 : isApiType(p.type) ? 1 : 2);
  const sorted = [...providers].sort((a, b) => groupOf(a) - groupOf(b) || (groupOf(a) === 1 ? nameOf(a).localeCompare(nameOf(b)) : 0));
  const rows: ProviderRow[] = sorted.map((p) => ({
    id: p.id,
    group: t(`aiProviders.group.${['agent', 'api', 'local'][groupOf(p)]}` as MessageKey),
    logo: logoOf(p),
    name: nameOf(p),
    summary: [typeLabel(p.type), capsLabel(p.caps)].filter(Boolean).join(' · '),
    note: p.enabled && !p.status.available ? reasonLabel(p.status.reason) : undefined,
    status: <ProviderRowStatus provider={p} viewOnly={viewOnly} />,
    on: p.enabled,
    locked: viewOnly,
    lockedReason: viewOnly ? 'viewOnly' : undefined,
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
      <p className="setting-desc ai-page-intro">{t('aiProviders.providers.intro')}</p>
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
        onToggle={viewOnly ? undefined : (id, on) => void toggle(id, on)}
        toggleLabel={(r) => t('aiProviders.toggle', { provider: r.name })}
        onAdd={admin ? add : undefined}
        addLabel={t('aiProviders.add')}
        // Removing is the administrators', as adding is.
        menu={(r) => {
          const p = providers.find((x) => x.id === r.id);
          return admin && p ? [{ label: t('aiProviders.remove'), danger: true, run: () => void removeProvider(p) }] : [];
        }}
      />
      {!admin && !viewOnly && <p className="muted small">{t('aiProviders.adminOnly')}</p>}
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
      ? [{ key: pp.fallback.key, title: t('aiProviders.purposes.backupOf', { purpose: purposeTitle(pp) }) }]
      : []),
  ]);
}

/** Removes a provider after asking, naming the purposes and backups that
 * use it; then done (its page goes back to the list). */
async function removeProvider(p: ProviderView, done: () => void = () => {}) {
  const used = choicesUsing(p.id, useProviders.getState().purposes, useSettings.getState().values).map((c) => c.title);
  if (
    !(await confirmDialog({
      title: t('aiProviders.remove.title', { provider: nameOf(p) }),
      message: used.length ? t('aiProviders.remove.messageUsed', { purposes: used.join(', ') }) : t('aiProviders.remove.message'),
      confirm: t('aiProviders.remove'),
      danger: true,
    }))
  )
    return;
  try {
    await providersApi.remove(p.id);
    useProviders.setState((s) => ({ providers: s.providers.filter((x) => x.id !== p.id) }));
    done();
  } catch (e) {
    useProviders.setState({ error: providerErrorText(e) });
  }
}

async function toggle(id: string, enabled: boolean) {
  try {
    useProviders.getState().put(await providersApi.update(id, { enabled }));
  } catch (e) {
    useProviders.setState({ error: providerErrorText(e) });
  }
}

function addMenu(addable: readonly Addable[], onAddApi: (t: ApiType) => void, onOpen: (id: string) => void): MenuEntry[] {
  const api = addable.filter((a) => isApiType(a.type));
  const agents = addable.filter((a) => a.type === 'agent');
  const local = addable.filter((a) => a.type === 'local');
  const create = async (a: Addable) => {
    try {
      const v = await providersApi.create({ type: a.type, kind: a.kind });
      useProviders.getState().put(v);
      onOpen(v.id);
    } catch (e) {
      useProviders.setState({ error: providerErrorText(e) });
    }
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
      hint: a.exists ? t('aiProviders.add.exists') : undefined,
      icon: <ProviderLogo provider={logoOf({ type: 'agent', kind: a.kind, name: '' })} />,
      disabled: a.exists,
      run: () => void create(a),
    })),
    'sep',
    ...local.map((a): MenuEntry => ({
      label: t('aiProviders.type.local'),
      hint: a.exists ? t('aiProviders.add.exists') : undefined,
      disabled: a.exists,
      run: () => void create(a),
    })),
  ];
}

/** The form that adds an API endpoint: its name, base URL, key and (for a
 * compatible one) how it completes code. It stays a page of its own, its
 * fields laid out as the settings' rows, rather than the kit's InlineForm:
 * each field says what it is for, a compatible endpoint has a fourth (how
 * it completes code, chosen from a list) and the page says where the key
 * goes, none of which an inline form of up to three fields has. */
function AddApiProvider({ type, onDone, onCancel }: { type: ApiType; onDone(id: string): void; onCancel(): void }) {
  const [name, setName] = useState('');
  const [baseUrl, setBaseUrl] = useState(type === 'openai-compatible' ? '' : DEFAULT_BASE_URLS[type]);
  const [apiKey, setApiKey] = useState('');
  const [fim, setFim] = useState<FimStyle | ''>('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  // Why Add cannot act yet: it is adding, or a compatible endpoint has no address.
  const blocked: DisabledReason | undefined = busy
    ? 'running'
    : type === 'openai-compatible' && !baseUrl.trim()
      ? { text: t('ui.form.fill', { field: t('aiProviders.field.baseUrl') }) }
      : undefined;
  const submit = async () => {
    if (blocked) return;
    setBusy(true);
    setError(undefined);
    try {
      const v = await providersApi.create({
        type,
        name: name.trim() || undefined,
        baseUrl: baseUrl.trim() || undefined,
        apiKey: apiKey.trim() || undefined,
        fim: fim || undefined,
      });
      useProviders.getState().put(v);
      // Its models, at once rather than on the first Refresh.
      void useProviders.getState().refreshModels(v.id);
      onDone(v.id);
    } catch (e) {
      setError(providerErrorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="ai-provider-form"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <ProviderPageHead logo={logoOf({ type, name: '' })} name={t('aiProviders.addTitle', { type: typeLabel(type) })} onBack={onCancel} />
      <Field label={t('aiProviders.field.name')}>
        <input
          className="settings-input"
          value={name}
          placeholder={typeLabel(type)}
          aria-label={t('aiProviders.field.name')}
          onChange={(e) => setName(e.target.value)}
        />
      </Field>
      <Field
        label={t('aiProviders.field.baseUrl')}
        desc={t(`aiProviders.field.baseUrl.${type === 'openai-compatible' ? 'compatible' : 'official'}` as MessageKey)}
      >
        <input
          className="settings-input"
          value={baseUrl}
          required={type === 'openai-compatible'}
          placeholder="https://…/v1"
          spellCheck={false}
          aria-label={t('aiProviders.field.baseUrl')}
          onChange={(e) => setBaseUrl(e.target.value)}
        />
      </Field>
      <Field
        label={t('aiProviders.field.apiKey')}
        desc={t(type === 'openai-compatible' ? 'aiProviders.field.apiKey.optional' : 'aiProviders.field.apiKey.desc')}
      >
        <input
          className="settings-input"
          type="password"
          autoComplete="new-password"
          data-1p-ignore=""
          data-lpignore="true"
          value={apiKey}
          aria-label={t('aiProviders.field.apiKey')}
          onChange={(e) => setApiKey(e.target.value)}
        />
      </Field>
      {type === 'openai-compatible' && <FimField value={fim} onChange={setFim} />}
      <p className="muted small">{t('aiProviders.privacy')}</p>
      {error && (
        <p className="error small" role="alert">
          {error}
        </p>
      )}
      <div className="row">
        <Tooltip disabledReason={blocked}>
          <button type="submit" className="primary" {...disabledTriggerProps(blocked)}>
            {t('aiProviders.addSubmit')}
          </button>
        </Tooltip>
        <button type="button" onClick={onCancel}>
          {t('aiProviders.cancel')}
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
      className={['ai-provider-field', className].filter(Boolean).join(' ')}
      title={label}
      description={desc}
      control={children}
    />
  );
}

/** A text field of a provider's page that the user cannot change now: read
 * only, its hint saying why (view only, or not the hub's administrator). */
function LockedInput({ reason, ...props }: { reason: DisabledReason | undefined } & InputHTMLAttributes<HTMLInputElement>) {
  if (reason === undefined) return <input {...props} />;
  return (
    <Tooltip disabledReason={reason}>
      <input {...props} readOnly aria-disabled />
    </Tooltip>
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
    <Field label={t('aiProviders.field.fim')} desc={t('aiProviders.field.fim.desc')}>
      <Select<FimStyle | 'none'>
        items={[
          { value: 'none', label: t('aiProviders.fim.none') },
          ...FIM_STYLES.map((s) => ({ value: s, label: t(`aiProviders.fim.${s}` as MessageKey) })),
        ]}
        value={value || 'none'}
        disabledReason={disabledReason}
        aria-label={t('aiProviders.field.fim')}
        onChange={(v) => onChange(v === 'none' ? '' : v)}
      />
    </Field>
  );
}

/** One provider's page. */
function ProviderPage({
  id,
  viewOnly,
  backLabel,
  onBack,
  onPurposes,
}: {
  id: string;
  viewOnly: boolean;
  /** Where Back goes, when not the list (the purpose it was opened from). */
  backLabel?: string;
  onBack(): void;
  onPurposes(): void;
}) {
  const p = useProviders((s) => s.providers.find((x) => x.id === id));
  const level = useSettings((s) => s.level);
  const admin = level === 'admin' && !viewOnly;
  // Why the endpoint cannot be changed here: view only, or an operator
  // (the hub's administrators set endpoints and keys).
  const editReason: DisabledReason | undefined = viewOnly ? 'viewOnly' : admin ? undefined : 'noPermission';
  const panels = useProviderPanels((s) => s.list);
  if (!p) {
    return (
      <>
        <ProviderPageHead logo="openai-compatible" name={id} onBack={onBack} backLabel={backLabel} />
        <p className="muted">{t('aiProviders.gone')}</p>
      </>
    );
  }
  const own = panels.filter((x) => x.type === p.type);
  const remove = () => removeProvider(p, onBack);
  return (
    <div data-provider-page={p.id}>
      <ProviderPageHead
        logo={logoOf(p)}
        name={nameOf(p)}
        onBack={onBack}
        backLabel={backLabel}
        actions={
          admin && (
            <button type="button" className="sm danger" onClick={() => void remove()}>
              <Trash2 aria-hidden /> {t('aiProviders.remove')}
            </button>
          )
        }
      />
      <SettingItem
        className="bool"
        data-provider-enabled=""
        title={t('aiProviders.enabled')}
        description={
          <>
            {[typeLabel(p.type), capsLabel(p.caps)].filter(Boolean).join(' · ')}
            {p.enabled && !p.status.available && <span className="ai-provider-why"> — {reasonLabel(p.status.reason)}</span>}
          </>
        }
        control={
          <Switch
            checked={p.enabled}
            aria-label={t('aiProviders.toggle', { provider: nameOf(p) })}
            disabled={viewOnly}
            title={viewOnly ? disabledReasonText('viewOnly') : undefined}
            onChange={(on) => void toggle(p.id, on)}
          />
        }
      />
      <UsedBy provider={p} onPurposes={onPurposes} />
      {isApiType(p.type) && <Endpoint provider={p} reason={editReason} />}
      <Suspense fallback={null}>
        {own.map((x) => (
          <x.component key={x.id} provider={p} viewOnly={viewOnly} />
        ))}
      </Suspense>
      {!own.some((x) => x.replacesModels) && <Models provider={p} viewOnly={viewOnly} />}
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
      title={t('aiProviders.usedBy')}
      data-provider-used-by=""
      wide={
        <div className="ui-flow ai-chips">
          {used.map((c) => (
            <button
              key={c.key}
              type="button"
              className="ghost sm ai-chip"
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

/** An API provider's name, base URL, key and code completion; reason says
 * why they cannot be changed here (view only, not an administrator). */
function Endpoint({ provider: p, reason }: { provider: ProviderView; reason: DisabledReason | undefined }) {
  const admin = reason === undefined;
  const [name, setName] = useState(p.name);
  const [baseUrl, setBaseUrl] = useState(p.baseUrl ?? '');
  const [key, setKey] = useState('');
  const [replacing, setReplacing] = useState(!p.key?.set);
  const [notice, setNotice] = useState<{ ok: boolean; text: string }>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setName(p.name);
    setBaseUrl(p.baseUrl ?? '');
    setReplacing(!p.key?.set);
  }, [p.id, p.name, p.baseUrl, p.key?.set]);
  const run = async (f: () => Promise<ProviderView | void>, ok?: string) => {
    setBusy(true);
    setNotice(undefined);
    try {
      const v = await f();
      if (v) useProviders.getState().put(v);
      if (ok) setNotice({ ok: true, text: ok });
    } catch (e) {
      setNotice({ ok: false, text: providerErrorText(e, { names: (id) => (id === p.id ? nameOf(p) : id) }) });
    } finally {
      setBusy(false);
    }
  };
  const save = (patch: Parameters<typeof providersApi.update>[1], ok?: string) => run(() => providersApi.update(p.id, patch), ok);
  const urlChanged = !!baseUrl.trim() && baseUrl.trim() !== (p.baseUrl ?? '');
  // A key belongs to its endpoint: another address drops it, which is said
  // before rather than found after.
  const saveUrl = async () => {
    if (
      p.key?.set &&
      !(await confirmDialog({
        title: t('aiProviders.baseUrl.title'),
        message: t('aiProviders.baseUrl.dropsKey'),
        confirm: t('aiProviders.baseUrl.save'),
        danger: true,
      }))
    )
      return;
    await save({ baseUrl: baseUrl.trim() }, t('aiProviders.saved'));
  };
  const busyReason: DisabledReason | undefined = busy ? 'running' : undefined;
  const keyReason: DisabledReason | undefined =
    busyReason ?? (key.trim() ? undefined : { text: t('ui.form.fill', { field: t('aiProviders.field.apiKey') }) });
  return (
    <div data-provider-endpoint="">
      <Field label={t('aiProviders.field.name')}>
        <LockedInput
          reason={reason}
          className="settings-input"
          value={name}
          aria-label={t('aiProviders.field.name')}
          onChange={(e) => setName(e.target.value)}
          onBlur={() => admin && name.trim() && name.trim() !== p.name && void save({ name: name.trim() }, t('aiProviders.saved'))}
        />
      </Field>
      <Field label={t('aiProviders.field.baseUrl')}>
        <span className="row">
          <LockedInput
            reason={reason}
            className="settings-input"
            value={baseUrl}
            spellCheck={false}
            aria-label={t('aiProviders.field.baseUrl')}
            onChange={(e) => setBaseUrl(e.target.value)}
            onKeyDown={(e) => {
              if (!admin) return;
              if (e.key === 'Enter' && urlChanged) void saveUrl();
              if (e.key === 'Escape') setBaseUrl(p.baseUrl ?? '');
            }}
          />
          {admin && urlChanged && (
            <>
              <Tooltip disabledReason={busyReason}>
                <button type="button" className="sm" onClick={() => void saveUrl()} {...disabledTriggerProps(busyReason)}>
                  {t('aiProviders.baseUrl.save')}
                </button>
              </Tooltip>
              <button type="button" className="sm ghost" onClick={() => setBaseUrl(p.baseUrl ?? '')}>
                {t('aiProviders.cancel')}
              </button>
            </>
          )}
        </span>
      </Field>
      <Field label={t('aiProviders.field.apiKey')} desc={t('aiProviders.key.where')}>
        {p.key?.set && !replacing ? (
          <div className="row">
            <KeyRound aria-hidden className="muted" />
            <code>{p.key.hint ?? t('aiProviders.key.set')}</code>
            {admin && (
              <>
                <button type="button" className="sm" onClick={() => setReplacing(true)}>
                  {t('aiProviders.key.replace')}
                </button>
                <Tooltip disabledReason={busyReason}>
                  <button
                    type="button"
                    className="sm danger"
                    {...disabledTriggerProps(busyReason)}
                    onClick={async () => {
                      if (
                        await confirmDialog({
                          title: t('aiProviders.key.removeTitle', { provider: nameOf(p) }),
                          message: t('aiProviders.key.removeMessage'),
                          confirm: t('aiProviders.key.remove'),
                          danger: true,
                        })
                      )
                        void run(() => providersApi.deleteKey(p.id));
                    }}
                  >
                    {t('aiProviders.key.remove')}
                  </button>
                </Tooltip>
              </>
            )}
          </div>
        ) : admin ? (
          <form
            className="row"
            onSubmit={(e) => {
              e.preventDefault();
              if (key.trim() && !busy)
                void run(() => providersApi.setKey(p.id, key.trim()), t('aiProviders.key.saved')).then(() => {
                  setKey('');
                  // Its models, at once rather than on the first Refresh.
                  void useProviders.getState().refreshModels(p.id);
                });
            }}
          >
            <input
              className="settings-input"
              type="password"
              autoComplete="new-password"
              data-1p-ignore=""
              data-lpignore="true"
              value={key}
              aria-label={t('aiProviders.field.apiKey')}
              placeholder={t(p.type === 'openai-compatible' ? 'aiProviders.field.apiKey.optional' : 'aiProviders.field.apiKey.desc')}
              onChange={(e) => setKey(e.target.value)}
            />
            <Tooltip disabledReason={keyReason}>
              <button type="submit" className="sm" {...disabledTriggerProps(keyReason)}>
                {t('aiProviders.key.save')}
              </button>
            </Tooltip>
          </form>
        ) : (
          <span className="muted small">{t(p.key?.set ? 'aiProviders.key.set' : 'aiProviders.key.none')}</span>
        )}
      </Field>
      {p.type === 'openai-compatible' && (
        <FimField value={p.fim ?? ''} disabledReason={reason} onChange={(v) => void save({ fim: v || null })} />
      )}
      {admin && (
        <div className="row ai-provider-test">
          <Tooltip disabledReason={busyReason}>
            <button
              type="button"
              className="sm"
              {...disabledTriggerProps(busyReason)}
              onClick={() =>
                void run(async () => {
                  const r = await providersApi.test(p.id);
                  setNotice({ ok: true, text: t('aiProviders.test.ok', { ms: r.latencyMs, n: r.models }) });
                  useProviders.setState((s) => ({ models: Object.fromEntries(Object.entries(s.models).filter(([k]) => k !== p.id)) }));
                })
              }
            >
              <PlugZap aria-hidden /> {t(busy ? 'aiProviders.testing' : 'aiProviders.test')}
            </button>
          </Tooltip>
        </div>
      )}
      {notice && (
        <p className={`ai-provider-notice ${notice.ok ? 'muted small' : 'error small'}`} role={notice.ok ? 'status' : 'alert'}>
          {notice.text}
        </p>
      )}
    </div>
  );
}

/** The provider's models and which of them are shown. */
function Models({ provider: p, viewOnly }: { provider: ProviderView; viewOnly: boolean }) {
  const machines = useStore((s) => s.machines);
  const order = useStore((s) => s.order);
  const ready = useMemo(() => order.map((id) => machines[id]).filter((m) => m && m.status === 'ready'), [order, machines]);
  const [machine, setMachine] = useState<string | undefined>(() => (p.type === 'agent' ? agentMachine() : undefined));
  useEffect(() => {
    if (p.type !== 'agent') return;
    if (!machine || !ready.some((m) => m!.id === machine)) setMachine(agentMachine() ?? ready[0]?.id);
  }, [p.type, ready, machine]);
  // Chats ask the chosen machine's chat host; without them the hub's host
  // asks the agent itself, so there is no machine to choose.
  const perMachine = usePluginOn('chat');
  const m = p.type === 'agent' && perMachine ? machine : undefined;
  const state = useModels(p.id, m);
  // Asked again when forgotten (the entry's endpoint changed).
  const known = state !== undefined;
  useEffect(() => {
    if (!known) useProviders.getState().ensureModels(p.id, m);
  }, [p.id, m, known]);
  const patch = async (body: Parameters<typeof providersApi.update>[1]): Promise<boolean> => {
    try {
      useProviders.getState().put(await providersApi.update(p.id, body));
      return true;
    } catch (e) {
      useProviders.setState({ error: providerErrorText(e) });
      return false;
    }
  };
  return (
    <div data-provider-models="">
      <ModelChecklist
        models={state?.models ?? []}
        visible={p.visibleModels}
        manual={p.manualModels}
        disabledReason={viewOnly ? 'viewOnly' : undefined}
        loading={state?.loading}
        refreshing={state?.refreshing}
        fetchedAt={state?.fetchedAt}
        error={state?.error}
        onChange={(visibleModels) => void patch({ visibleModels })}
        onAddManual={(id) =>
          void patch({
            manualModels: [...p.manualModels, id],
            ...(p.visibleModels.length ? { visibleModels: [...p.visibleModels, id] } : {}),
          })
        }
        onRemoveManual={(id) => {
          const prevManual = p.manualModels;
          const prevVisible = p.visibleModels;
          void patch({
            manualModels: prevManual.filter((x) => x !== id),
            visibleModels: prevVisible.filter((x) => x !== id),
          }).then((ok) => {
            if (ok) {
              undoToast(t('aiProviders.models.removedManual', { model: id }), async () => {
                await patch({ manualModels: prevManual, visibleModels: prevVisible });
              });
            }
          });
        }}
        onRefresh={() => void useProviders.getState().refreshModels(p.id, m)}
        empty={t(p.type === 'agent' ? 'aiProviders.models.noneAgent' : 'aiProviders.models.noneApi')}
        tools={
          p.type === 'agent' &&
          perMachine &&
          ready.length > 1 && (
            <Select
              items={ready.map((x) => ({ value: x!.id, label: x!.label || x!.id }))}
              value={machine}
              aria-label={t('aiProviders.models.machine')}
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
): { status: Status; label: string } {
  const v = parsePurpose(value);
  if (!v) return { status: 'off', label: t('aiProviders.ready.off') };
  const e = providers.find((x) => x.id === v.provider);
  if (!e) return { status: 'attention', label: t('aiProviders.ready.removed') };
  if (!e.enabled) return { status: 'attention', label: t('aiProviders.ready.providerOff', { provider: nameOf(e) }) };
  if (!e.status.available) return { status: 'attention', label: reasonLabel(e.status.reason) || t('aiProviders.ready.unavailable') };
  if (v.model && v.model !== LAST) {
    const listed = Object.entries(models).find(([k]) => k === e.id || k.startsWith(`${e.id}\n`))?.[1]?.models;
    const m = listed?.find((x) => x.id === v.model);
    if (e.type === 'local' && m?.installed === false) return { status: 'attention', label: t('aiProviders.picker.notInstalled') };
    if (listed && !m && !e.manualModels.includes(v.model)) return { status: 'attention', label: t('aiProviders.picker.unavailable') };
    if (m && !shows(e, m.id)) return { status: 'attention', label: t('aiProviders.ready.hidden') };
  }
  return { status: 'ready', label: t('aiProviders.ready.ready') };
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
): { status: Status; label: string } {
  if (!backup) return { status: 'off', label: t('aiProviders.picker.none') };
  if (backup.trim() === own.trim()) return { status: 'attention', label: t('aiProviders.ready.backupSame') };
  const ready = purposeReadiness(backup, providers, models);
  if (ready.status === 'ready' && ownStatus === 'attention') return { status: 'ready', label: t('aiProviders.ready.backupInUse') };
  return ready;
}

function PurposesTab({
  viewOnly,
  back,
  onOpenProvider,
}: {
  viewOnly: boolean;
  /** The purpose to show again (Back from a provider opened from it). */
  back?: string;
  onOpenProvider(id: string, purpose: string): void;
}) {
  const purposes = useProviders((s) => s.purposes);
  const providers = useProviders((s) => s.providers);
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
    document.querySelector<HTMLElement>(`.ai-purpose[data-key="${CSS.escape(focus)}"]`)?.scrollIntoView?.({ block: 'center' });
  }, [focus, groups.length]);
  if (!groups.length) return <p className="muted">{t('aiProviders.purposes.none')}</p>;
  return (
    <>
      <p className="setting-desc ai-page-intro">{t('aiProviders.purposes.intro')}</p>
      {groups.map((g) => (
        <section key={g.plugin} data-purpose-group={g.plugin}>
          <h4 className="settings-group">{g.title}</h4>
          {g.list.map((pp) => {
            const value = String(values[purposeKey(pp.id)]?.value ?? pp.value);
            const desc = purposeDescription(pp);
            const v = parsePurpose(value);
            const ready = purposeReadiness(value, providers, models);
            const providerLink = (id: string | undefined, from: string) =>
              id &&
              providers.some((x) => x.id === id) && (
                <button type="button" className="link ai-purpose-provider" onClick={() => onOpenProvider(id, from)}>
                  {t('aiProviders.purposes.openProviderNamed', { provider: providerLabel(id) })}
                </button>
              );
            return (
              <Fragment key={pp.id}>
                <SettingItem
                  className={`ai-purpose ${focus === pp.key ? 'asked' : ''}`}
                  data-key={pp.key}
                  data-ready={ready.status}
                  title={purposeTitle(pp)}
                  description={desc}
                  control={
                    <ModelPicker
                      purpose={pp}
                      value={value}
                      disabledReason={viewOnly ? 'viewOnly' : undefined}
                      canAdd={!viewOnly}
                      aria-label={purposeTitle(pp)}
                      onChange={(next) => void setSetting(pp.key, next)}
                    />
                  }
                >
                  <div className="ai-purpose-foot small">
                    <StatusBadge status={ready.status}>{ready.label}</StatusBadge>
                    {providerLink(v?.provider, pp.key)}
                  </div>
                </SettingItem>
                {pp.fallback &&
                  (() => {
                    const fb = pp.fallback;
                    const backup = String(values[fb.key]?.value ?? fb.value);
                    const state = backupReadiness(backup, value, ready.status, providers, models);
                    return (
                      <SettingItem
                        className={`ai-purpose ${focus === fb.key ? 'asked' : ''}`}
                        data-key={fb.key}
                        data-ready={state.status}
                        title={t('aiProviders.purposes.backup')}
                        description={t('aiProviders.purposes.backupDesc')}
                        control={
                          <ModelPicker
                            purpose={pp}
                            value={backup}
                            offLabel={t('aiProviders.picker.none')}
                            disabledReason={
                              viewOnly ? 'viewOnly' : !v && !backup ? { text: t('aiProviders.purposes.backupNeedsOwn') } : undefined
                            }
                            canAdd={!viewOnly}
                            aria-label={t('aiProviders.purposes.backupOf', { purpose: purposeTitle(pp) })}
                            onChange={(next) => void setSetting(fb.key, next)}
                          />
                        }
                      >
                        {backup && (
                          <div className="ai-purpose-foot small">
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
