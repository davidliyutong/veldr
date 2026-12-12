// The one control that chooses what a purpose uses: a searchable list of
// the models every provider that can serve it shows, grouped by provider,
// with Off first (and an agent's own default and the model chosen last
// where the purpose takes them). Choosing writes provider and model
// together (purpose.<id> = "<provider>/<model>"), so another provider
// never keeps the previous one's model. A value no longer offered stays
// listed, marked with why (its provider off or gone, its list still
// loading, the model withdrawn), until something else is chosen. Each
// provider's group says where it runs and how it is paid for. A model typed
// in is offered as an explicit item, "Add “x” to <provider> and use it",
// never added silently.

import { useEffect, useMemo } from 'react';
import { hasMessage, t, type MessageKey } from '../i18n';
import { Dropdown, type DisabledReason, type DropdownItem } from '../ui';
import { usePluginOn } from '../plugins/registry';
import { ProviderLogo } from '../components/AgentIcon';
import { localMachine } from '../fullDiskAccess';
import { LAST, parsePurpose, purposeValue, shows, type PurposeView } from './types';
import { providersApi, useProviders } from './providers';
import { logoOf, nameOf } from './labels';

const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;

/** The machine whose chat host lists an agent's models: the hub's own. */
export const agentMachine = (): string | undefined => localMachine();

export interface ModelPickerProps {
  purpose: Pick<PurposeView, 'id' | 'needs' | 'allowDefault' | 'allowLast'>;
  value: string;
  onChange(value: string): void;
  disabled?: boolean;
  /** It cannot be changed now, and why (its hint); disabled. */
  disabledReason?: DisabledReason;
  /** Whether the user may add a typed model to a provider (operate). */
  canAdd?: boolean;
  /** The words of the empty value, Off unless said (a backup's is None). */
  offLabel?: string;
  'aria-label'?: string;
}

export function ModelPicker(p: ModelPickerProps) {
  const providers = useProviders((s) => s.providers);
  const models = useProviders((s) => s.models);
  const loaded = useProviders((s) => s.loaded);
  useEffect(() => {
    if (!loaded) void useProviders.getState().load();
  }, [loaded]);
  // An agent's models are a machine's when chats list them (Models in AiPage).
  const chatOn = usePluginOn('chat');
  const machine = chatOn ? agentMachine() : undefined;
  const entries = useMemo(() => providers.filter((e) => e.enabled && e.caps.includes(p.purpose.needs)), [providers, p.purpose.needs]);
  useEffect(() => {
    for (const e of entries) useProviders.getState().ensureModels(e.id, e.type === 'agent' ? machine : undefined);
  }, [entries, machine, models]);

  const items = useMemo(() => {
    const out: DropdownItem[] = [{ value: '', label: p.offLabel ?? t('aiProviders.picker.off') }];
    for (const e of entries) {
      // Where it runs and how it is paid for, beside its name.
      const where = e.type === 'agent' || e.type === 'local' ? e.type : 'api';
      const group = `${nameOf(e)} · ${t(`aiProviders.picker.where.${where}` as MessageKey)}`;
      const icon = <ProviderLogo provider={logoOf(e)} />;
      const note = e.status.available ? undefined : t('aiProviders.picker.entryUnavailable', { why: reasonLabel(e.status.reason) });
      if (p.purpose.allowDefault && e.type === 'agent')
        out.push({ value: purposeValue(e.id, ''), label: t('aiProviders.picker.default'), group, icon, description: note });
      if (p.purpose.allowLast && e.type === 'agent')
        out.push({ value: purposeValue(e.id, LAST), label: t('aiProviders.picker.last'), group, icon, description: note });
      const list = models[e.type === 'agent' && machine ? `${e.id}\n${machine}` : e.id]?.models ?? [];
      for (const m of list) {
        if (!shows(e, m.id)) continue;
        if (m.caps && !m.caps.includes(p.purpose.needs)) continue;
        const notInstalled = e.type === 'local' && m.installed === false;
        out.push({
          value: purposeValue(e.id, m.id),
          label: m.name ?? m.id,
          group,
          icon,
          keywords: `${m.id} ${group}`,
          description: notInstalled ? t('aiProviders.picker.notInstalled') : (note ?? (m.name && m.name !== m.id ? m.id : undefined)),
        });
      }
    }
    if (p.value && !out.some((i) => i.value === p.value)) {
      const v = parsePurpose(p.value);
      const e = v && providers.find((x) => x.id === v.provider);
      const listKey = e && (e.type === 'agent' && machine ? `${e.id}\n${machine}` : e.id);
      // Why the value is not among the offered ones.
      const why = !e
        ? t('aiProviders.ready.removed')
        : !e.enabled
          ? t('aiProviders.ready.providerOff', { provider: nameOf(e) })
          : !e.caps.includes(p.purpose.needs)
            ? t('aiProviders.picker.cannot')
            : listKey && !models[listKey]?.models
              ? t('aiProviders.picker.loading')
              : t('aiProviders.picker.unavailable');
      out.splice(1, 0, {
        value: p.value,
        label: v ? `${e ? nameOf(e) : v.provider} · ${v.model || t('aiProviders.picker.default')}` : p.value,
        description: why,
      });
    }
    return out;
  }, [entries, models, machine, p.purpose, p.value, providers]);

  const current = parsePurpose(p.value);
  const target = (current && entries.find((e) => e.id === current.provider)) ?? (entries.length === 1 ? entries[0] : undefined);

  return (
    <Dropdown
      items={items}
      value={p.value}
      keepOrder
      disabled={p.disabled && p.disabledReason === undefined}
      disabledReason={p.disabledReason}
      aria-label={p['aria-label']}
      placeholder={t('aiProviders.picker.search')}
      emptyText={entries.length ? t('aiProviders.picker.noMatch') : t('aiProviders.picker.noProviders')}
      create={
        target && target.type !== 'local'
          ? (q) =>
              MODEL_RE.test(q.trim())
                ? t(p.canAdd && !target.manualModels.includes(q.trim()) ? 'aiProviders.picker.addUse' : 'aiProviders.picker.use', {
                    model: q.trim(),
                    provider: nameOf(target),
                  })
                : undefined
          : undefined
      }
      onCreate={(q) => {
        if (!target) return;
        const model = q.trim();
        p.onChange(purposeValue(target.id, model));
        if (p.canAdd && !target.manualModels.includes(model)) {
          const manualModels = [...target.manualModels, model];
          const visibleModels = target.visibleModels.length ? [...target.visibleModels, model] : [];
          void providersApi
            .update(target.id, { manualModels, visibleModels })
            .then((v) => useProviders.getState().put(v))
            .catch(() => {});
        }
      }}
      onChange={(v) => p.onChange(v)}
    />
  );
}

/** The text of an entry's reason it cannot be used. */
export function reasonLabel(code: string | undefined): string {
  if (!code) return '';
  const k = `aiProviders.error.${code}`;
  return hasMessage(k) ? t(k as MessageKey) : code;
}

/** The settings' control of a purpose (purpose.<id>) or its backup's
 * (purpose.<id>.fallback), wherever its row is shown (the search's
 * results): the same picker. */
export function PurposeControl({
  d,
  value,
  disabled,
  onChange,
}: {
  d: { key: string };
  value: unknown;
  disabled: boolean;
  onChange(v: string): void;
}) {
  const decl = useProviders((s) => s.purposes.find((p) => p.key === d.key || p.fallback?.key === d.key));
  const loaded = useProviders((s) => s.loaded);
  useEffect(() => {
    if (!loaded) void useProviders.getState().load();
  }, [loaded]);
  if (!decl) return <span className="muted small">{String(value ?? '')}</span>;
  return (
    <ModelPicker
      purpose={decl}
      value={String(value ?? '')}
      disabled={disabled}
      canAdd={!disabled}
      offLabel={decl.key === d.key ? undefined : t('aiProviders.picker.none')}
      aria-label={d.key}
      onChange={onChange}
    />
  );
}
