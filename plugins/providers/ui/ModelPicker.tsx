import { isDomException } from '@workspace/client-core/window';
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

import { useEffect, useMemo, useRef } from 'react';
import { hasMessage, t, type MessageKey } from '@host/i18n';
import { Dropdown, type DisabledReason, type DropdownItem } from '@workspace/ui';
import { useActivePlugins } from '@host/registry';
import { ProviderLogo } from '@workspace/session-views/components/AgentIcon';
import { localMachine } from '@host/localMachine';
import { useStore } from '@host/windowState';
import { useWork } from '@host/workOwner';
import {
  MODEL_ID_RE,
  projectModels,
  LAST,
  parsePurpose,
  purposeValue,
  shows,
  type ModelInfo,
  type PurposeView,
} from '../shared/contract.ts';
import { providerCommands, sameProvider } from './commands';
import { useModelLists } from './discovery';
import { discoveredModels, isModelsUnavailable, modelKey, providerErrorText, useProviders } from '@host/owned/providers';
import { logoOf } from './labels';
import { nameOf } from '@host/aiLabels';
import { pickerWorkKey, providersVisibility, providersWork } from './work';

/** The machine whose chat host lists an agent's models: the hub's own. */
export const agentMachine = (): string | undefined => localMachine();

export function usePurposeMachine() {
  const chatOn = useActivePlugins().some((p) => p.machineModels);
  const machine = useStore(localMachine);
  return chatOn ? machine : undefined;
}

export interface ModelPickerProps {
  purpose: Pick<PurposeView, 'id' | 'needs' | 'allowDefault' | 'allowLast'>;
  value: string;
  onChange(value: string): void;
  disabled?: boolean;
  /** It cannot be changed now, and why (its hint); disabled. */
  disabledReason?: DisabledReason;
  /** Whether the user may add a typed model to a provider. */
  canAdd?: boolean;
  /** The words of the empty value, Off unless said (a backup's is None). */
  offLabel?: string;
  'aria-label'?: string;
}

export function ModelPicker(p: ModelPickerProps) {
  const providers = useProviders((s) => s.providers);
  const loaded = useProviders((s) => s.loaded);
  useEffect(() => {
    if (!loaded) void useProviders.getState().load();
  }, [loaded]);
  // An agent's models are a machine's when chats list them (Models in AiPage).
  const machine = usePurposeMachine();
  const entries = useMemo(() => providers.filter((e) => e.enabled && e.caps.includes(p.purpose.needs)), [providers, p.purpose.needs]);
  const { models, ready } = useModelLists(entries, machine);

  const items = useMemo(() => {
    const out: DropdownItem[] = [{ value: '', label: p.offLabel ?? t('providers.picker.off') }];
    for (const e of entries) {
      // Where it runs and how it is paid for, beside its name.
      const where = e.type === 'agent' || e.type === 'local' ? e.type : 'api';
      const group = `${nameOf(e)} · ${t(`providers.picker.where.${where}` as MessageKey)}`;
      const icon = <ProviderLogo provider={logoOf(e)} />;
      const note = e.status.available ? undefined : t('providers.picker.entryUnavailable', { why: reasonLabel(e.status.reason) });
      if (p.purpose.allowDefault && e.type === 'agent')
        out.push({ value: purposeValue(e.id, ''), label: t('providers.picker.default'), group, icon, description: note });
      if (p.purpose.allowLast && e.type === 'agent')
        out.push({ value: purposeValue(e.id, LAST), label: t('providers.picker.last'), group, icon, description: note });
      const list: ModelInfo[] = projectModels(e, discoveredModels(models[modelKey(e.id, e.type === 'agent' ? machine : undefined)]) ?? []);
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
          description: notInstalled ? t('providers.picker.notInstalled') : (note ?? (m.name && m.name !== m.id ? m.id : undefined)),
        });
      }
    }
    if (p.value && !out.some((i) => i.value === p.value)) {
      const v = parsePurpose(p.value);
      const e = v && providers.find((x) => x.id === v.provider);
      const listState = e ? models[modelKey(e.id, e.type === 'agent' ? machine : undefined)] : undefined;
      // Why the value is not among the offered ones.
      const why = !e
        ? t('providers.ready.removed')
        : !e.enabled
          ? t('providers.ready.providerOff', { provider: nameOf(e) })
          : !e.caps.includes(p.purpose.needs)
            ? t('providers.picker.cannot')
            : (e.type === 'agent' && !ready) || listState?.status === 'error' || isModelsUnavailable(listState)
              ? t('providers.ready.unavailable')
              : !discoveredModels(listState)
                ? t('providers.picker.loading')
                : t('providers.picker.unavailable');
      out.splice(1, 0, {
        value: p.value,
        label: v ? `${e ? nameOf(e) : v.provider} · ${v.model || t('providers.picker.default')}` : p.value,
        description: why,
      });
    }
    return out;
  }, [entries, models, machine, ready, p.purpose, p.value, p.offLabel, providers]);

  const current = parsePurpose(p.value);
  const target = (current && entries.find((e) => e.id === current.provider)) ?? (entries.length === 1 ? entries[0] : undefined);
  const pickerKey = pickerWorkKey(p.purpose.id, p['aria-label'] ?? p.offLabel ?? '');
  useWork(providersWork, pickerKey, { visibility: providersVisibility });

  // Supersede an in-flight manual addition when the mounted picker's own target
  // or value changes, but NEVER on unmount so closing Settings finishes saving.
  const prevChoice = useRef({ value: p.value, purpose: p.purpose.id, canAdd: p.canAdd, target: target?.id });
  useEffect(() => {
    const prev = prevChoice.current;
    prevChoice.current = { value: p.value, purpose: p.purpose.id, canAdd: p.canAdd, target: target?.id };
    if (prev.value !== p.value || prev.purpose !== p.purpose.id || prev.canAdd !== p.canAdd || prev.target !== target?.id) {
      providersWork.cancel(pickerKey);
    }
  }, [p.value, p.purpose.id, p.canAdd, target?.id, pickerKey]);

  return (
    <Dropdown
      items={items}
      value={p.value}
      keepOrder
      disabled={p.disabled && p.disabledReason === undefined}
      disabledReason={p.disabledReason}
      aria-label={p['aria-label']}
      placeholder={t('providers.picker.search')}
      emptyText={entries.length ? t('providers.picker.noMatch') : t('providers.picker.noProviders')}
      create={
        target && target.type !== 'local'
          ? (q) =>
              MODEL_ID_RE.test(q.trim())
                ? t(p.canAdd && !target.manualModels.includes(q.trim()) ? 'providers.picker.addUse' : 'providers.picker.use', {
                    model: q.trim(),
                    provider: nameOf(target),
                  })
                : undefined
          : undefined
      }
      onCreate={(q) => {
        if (!target) return;
        const model = q.trim();
        const entry = target;
        const nextValue = purposeValue(entry.id, model);
        const onChange = p.onChange;
        if (!p.canAdd || entry.manualModels.includes(model)) {
          providersWork.cancel(pickerKey);
          onChange(nextValue);
          return;
        }
        const manualModels = [...entry.manualModels, model];
        const visibleModels = entry.visibleModels.length ? [...entry.visibleModels, model] : [];
        void providersWork.run(
          pickerKey,
          async ({ permitted }) => {
            try {
              const saved = await providerCommands.update(entry, { manualModels, visibleModels });
              if (!permitted() || !sameProvider(saved)) return undefined;
              onChange(nextValue);
              return undefined;
            } catch (error) {
              if (isDomException(error, 'AbortError')) return undefined;
              if (permitted() && providersVisibility.isVisible(pickerKey)) {
                useProviders.setState({ error: providerErrorText(error) });
              }
              throw error;
            }
          },
          { mode: 'replace', retain: 'none' },
        );
      }}
      onChange={(v) => {
        providersWork.cancel(pickerKey);
        p.onChange(v);
      }}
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
      offLabel={decl.key === d.key ? undefined : t('providers.picker.none')}
      aria-label={d.key}
      onChange={onChange}
    />
  );
}
