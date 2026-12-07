// One setting row: its title and state, its description, its control, and
// what the user needs to know about it (what it requires, when it
// applies, how to reset it, where else it is set). One control per type in
// both scopes: a machine shows the value it follows from the user's
// settings, marked so, until it gets its own (docs/features/13).

import { Suspense, useEffect, useId, useRef, useState } from 'react';
import { Ellipsis, Info, Lock, Minus, Plus, TriangleAlert, X } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { useAccess } from '../../access';
import { openMenu, type MenuEntry } from '../../contextMenu';
import { hasMessage, t } from '../../i18n';
import type { MachineState } from '../../lib/machine';
import { useLocalOverride } from '../../localOverrides';
import { notificationPermission, onPermissionChange, requestNotifyPermission } from '../../notify';
import { PluginSettingsBoundary, usePluginList } from '../../plugins/registry';
import {
  builtinSettingOwners,
  resetSetting,
  setSetting,
  useSettings,
  type Requirement,
  type SettingDef,
  type SettingProblem,
  type SettingState,
  type SettingValue,
} from '../../settings';
import { useStore } from '../../state/store';
import { Badge, copyWithFeedback, Segmented, Select, Switch, undoToast } from '../../ui';
import { Picker } from '../Picker';
import { FontPicker, type FontPickerKind } from './FontPicker';
import {
  desc,
  effectiveValue,
  enumControl,
  formatNumber,
  maybe,
  optionDetail,
  optionLabel,
  problemText,
  requirementText,
  settingLabel,
  stopEscape,
  unmet,
  valueLabel,
} from './helpers';
import { useCoreControls } from './pages';
import { ThemePicker } from './ThemePicker';

/** How long "Saved" stays after a change was saved. */
const SAVED_MS = 2000;

/** How long a row opened at (openSettings({row})) stays marked. */
const ASKED_MS = 3000;

/** A description longer than this shows its first sentence, the rest on
 * demand. */
const LONG_DESCRIPTION = 140;

/** One setting in a scope: in the user's, its global value (the default
 * until set); in a machine's, the machine's own value, or the user's value
 * it follows until set. pageOwner: where most settings of the page are
 * saved (said once at its top); a row saved elsewhere says so. */
export function SettingRow({
  d,
  state,
  problems,
  machine,
  viewOnly,
  onSaved,
  pageOwner,
  requirementAbove,
}: {
  d: SettingDef;
  state?: SettingState;
  problems: SettingProblem[];
  machine?: MachineState;
  viewOnly: boolean;
  onSaved?: (key: string) => void;
  /** Its requirement is said once above it and the rows around it that
   * wait on the same setting (SectionView): the row only greys out. */
  requirementAbove?: boolean;
  pageOwner?: 'ui' | 'backend';
}) {
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState<'saving' | 'saved'>();
  const savedTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(savedTimer.current), []);
  const titleId = useId();
  const descId = useId();
  // Opened at this row (openSettings({row: key})): it is brought into view.
  const asked = useStore((s) => s.settingsTab?.view.row === d.key);
  const rowRef = useRef<HTMLDivElement>(null);
  // Brought into view and marked for a moment, not for good.
  useEffect(() => {
    if (!asked) return;
    rowRef.current?.scrollIntoView?.({ block: 'center' });
    const id = setTimeout(() => {
      if (useStore.getState().settingsTab?.view.row === d.key) useStore.getState().setSettingsView({ row: undefined });
    }, ASKED_MS);
    return () => clearTimeout(id);
  }, [asked, d.key]);
  // What its requirements and its "inherit" option read, kept current.
  useSettings(
    useShallow((s) =>
      [...(d.requires ?? []), ...Object.values(d.optionRequires ?? {}).flat()]
        .map((r) => s.values[r.key])
        .concat(d.inheritsFrom ? [s.values[d.inheritsFrom]] : []),
    ),
  );
  const own = machine ? state?.machines?.[machine.id] : undefined;
  const global = state?.value ?? d.default;
  const value = machine ? (own ?? global) : global;
  const inherited = !!machine && own === undefined;
  const locked = !!state?.locked;
  const modified = machine ? own !== undefined : state?.source === 'global';
  // A setting of the hub's administrators (remote.*), wherever it is shown.
  const isAdmin = useAccess((s) => s.capabilities?.canAdmin === true);
  const adminOnly = d.admin === true && !isAdmin;
  const needs = unmet(d.requires, machine?.id);
  const disabled = viewOnly || locked || adminOnly;
  // A panel's button that sets it over in this browser (localOverrides.ts).
  const local = useLocalOverride(d.key, machine ? undefined : value);
  const otherMachines = useStore(
    useShallow((s) =>
      machine
        ? []
        : Object.keys(state?.machines ?? {})
            .map((id) => s.machines[id])
            .filter(Boolean),
    ),
  );
  const done = (err: string | undefined) => {
    clearTimeout(savedTimer.current);
    if (err) {
      setSaving(undefined);
      setError(err);
      return;
    }
    setSaving('saved');
    savedTimer.current = setTimeout(() => setSaving(undefined), SAVED_MS);
    onSaved?.(d.key);
    // The language is read once, when the page starts.
    if (d.key === 'appearance.language') location.reload();
  };
  const save = async (v: SettingValue | undefined) => {
    setError(undefined);
    if (v !== undefined && JSON.stringify(v) === JSON.stringify(machine ? own : value)) return;
    setSaving('saving');
    if (v === undefined) return done(await resetSetting(d.key, machine?.id));
    const err = await setSetting(d.key, v, machine?.id);
    done(err);
    if (!err && d.key === 'notifications.system' && v === true) void requestNotifyPermission({ force: true });
  };
  const reset = () => void save(undefined);
  // Reset asked for (the menu, the row's link): at once, with Undo that
  // sets the value it had again (docs/features/52-ui-components.md).
  const resetWithUndo = async () => {
    const before = machine ? own : value;
    if (before === undefined) return;
    setError(undefined);
    setSaving('saving');
    const err = await resetSetting(d.key, machine?.id);
    done(err);
    if (err) return;
    undoToast(t('settings.resetDone', { setting: settingLabel(d.key) }), async () => {
      const again = await setSetting(d.key, before, machine?.id);
      if (again) throw new Error(again);
    });
  };
  const goTo = (key: string) => {
    const other = useSettings.getState().defs.find((x) => x.key === key);
    useStore.getState().openSettings({ page: other?.section ?? d.section, row: key, ...(machine ? { machine: machine.id } : {}) });
  };
  const menu = (): MenuEntry[] => [
    { label: t('settings.reset'), disabled: disabled || !modified, run: () => void resetWithUndo() },
    'sep',
    { label: t('settings.copyId'), run: () => void copyWithFeedback(d.key) },
    { label: t('settings.copyJson'), run: () => void copyWithFeedback(`"${d.key}": ${JSON.stringify(value)}`) },
  ];
  const description = desc(d.key);
  const owner = d.owner ?? builtinSettingOwners[d.key];
  // The value chosen needs another setting it does not have ("Full access"
  // while full access is not allowed): it is not in effect.
  const valueNeeds = d.type === 'enum' ? unmet(d.optionRequires?.[String(value)], machine?.id) : undefined;
  const control = (
    <Control
      d={d}
      value={value}
      inherited={inherited}
      machine={machine?.id}
      disabled={disabled || !!needs}
      onChange={(v) => void save(v)}
      onReset={reset}
    />
  );
  return (
    <div
      className={`setting ${d.type === 'bool' ? 'bool' : ''} ${modified ? 'modified' : ''} ${asked ? 'asked' : ''} ${needs ? 'unmet' : ''}`}
      data-key={d.key}
      ref={rowRef}
      onContextMenu={(e) => !(e.target as HTMLElement).closest('input, select, textarea') && openMenu(e, menu())}
    >
      <div className="setting-head">
        <span className="setting-title" id={titleId}>
          {settingLabel(d.key)}
        </span>
        {owner && pageOwner && owner !== pageOwner && (
          <span title={t(owner === 'ui' ? 'settings.owner.uiHint' : 'settings.owner.backendHint')} data-owner={owner}>
            <Badge>{t(owner === 'ui' ? 'settings.owner.ui' : 'settings.owner.backend')}</Badge>
          </span>
        )}
        {machine ? (
          <Badge tone={inherited ? 'neutral' : 'accent'}>{t(inherited ? 'settings.inheritedFromUser' : 'settings.ownValue')}</Badge>
        ) : (
          modified && <Badge>{t('settings.modified')}</Badge>
        )}
        {saving && (
          <span className="setting-saving small muted" role="status">
            {t(saving === 'saving' ? 'settings.saving' : 'settings.saved')}
          </span>
        )}
        {d.type === 'bool' && <span className="setting-switch">{control}</span>}
        <button
          className="icon setting-more"
          title={t('settings.more')}
          aria-label={t('settings.more')}
          onClick={(e) => openMenu(e, menu())}
        >
          <Ellipsis />
        </button>
      </div>
      {description && <Description id={descId} text={description} />}
      {d.type !== 'bool' && <div className="setting-control">{control}</div>}
      {needs && !requirementAbove && <RequirementNote requirement={needs} onGo={goTo} />}
      {!needs && valueNeeds && (
        <div className="setting-note warning small" role="note">
          <TriangleAlert />
          <span>
            {t('settings.notInEffect', { option: optionLabel(d.key, String(value), machine?.id), setting: settingLabel(valueNeeds.key) })}
          </span>
          <button className="link" onClick={() => goTo(valueNeeds.key)}>
            {t('settings.goTo')}
          </button>
        </div>
      )}
      {!machine && local && (
        <div className="setting-note small" role="note" data-local-override="">
          <Info />
          <span>{t('settings.localOverride', { value: valueLabel(d, local.value) })}</span>
          <button className="link" onClick={local.reset}>
            {t('settings.localOverride.reset')}
          </button>
        </div>
      )}
      {!machine && d.key === 'notifications.system' && <NotificationPermissionStatus enabled={value === true} />}
      {locked && (
        <div className="settings-locked small">
          <Lock /> {t('settings.lockedByFlag', { flag: `--${d.flag ?? d.key}` })}
        </div>
      )}
      {adminOnly && !locked && (
        <div className="settings-locked small" data-admin-only="">
          <Lock /> {t('settings.adminOnly')}
        </div>
      )}
      <Foot
        d={d}
        machine={machine}
        modified={modified}
        disabled={disabled}
        otherMachines={otherMachines}
        onReset={() => void resetWithUndo()}
      />
      {problems.map((p, i) => (
        <div key={i} className="error small">
          {t('settings.problemInFile', { problem: problemText({ ...p, key: undefined, machine: undefined }) })}
        </div>
      ))}
      {error && (
        <div className="error small" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}

/** A description: in full when short, else its first sentence and the
 * rest on demand. */
function Description({ id, text }: { id: string; text: string }) {
  const [open, setOpen] = useState(false);
  const split = text.length > LONG_DESCRIPTION ? /^(.+?[。.!?！？])\s*(\S[\s\S]*)$/.exec(text) : null;
  if (!split)
    return (
      <div className="setting-desc" id={id}>
        {text}
      </div>
    );
  return (
    <div className="setting-desc" id={id}>
      {open ? text : split[1]}{' '}
      <button className="link setting-desc-more" aria-expanded={open} onClick={() => setOpen(!open)}>
        {t(open ? 'settings.lessDetails' : 'settings.details')}
      </button>
    </div>
  );
}

/** What a setting needs of another to matter, and a way there. */
export function RequirementNote({ requirement, onGo }: { requirement: Requirement; onGo(key: string): void }) {
  return (
    <div className="setting-note small" role="note">
      <Info />
      <span>{requirementText(requirement)}</span>
      <button className="link" onClick={() => onGo(requirement.key)}>
        {t('settings.goTo')}
      </button>
    </div>
  );
}

/** The row's last line: when a change applies, how to go back to the
 * default (or to the user's value), and the machines with values of their
 * own. */
function Foot({
  d,
  machine,
  modified,
  disabled,
  otherMachines,
  onReset,
}: {
  d: SettingDef;
  machine?: MachineState;
  modified: boolean;
  disabled: boolean;
  otherMachines: MachineState[];
  onReset(): void;
}) {
  const effect = d.effect ? maybe(`settings.effect.${d.effect}`) : undefined;
  const canReset = modified && !disabled;
  if (!effect && !canReset && !otherMachines.length) return null;
  return (
    <div className="setting-foot small muted">
      {effect && <span>{effect}</span>}
      {canReset && (
        <button className="link" onClick={onReset}>
          {machine ? t('settings.followUser') : t('settings.resetTo', { value: shortValue(d, d.default) })}
        </button>
      )}
      {otherMachines.length > 0 && (
        <button
          className="link"
          onClick={(e) =>
            openMenu(
              e,
              otherMachines.map((m) => ({
                label: m.label,
                run: () => useStore.getState().openSettings({ machine: m.id, page: d.section, row: d.key }),
              })),
            )
          }
        >
          {t('settings.alsoSetOn', { n: otherMachines.length })}
        </button>
      )}
    </div>
  );
}

/** A value short enough for a link's text. */
function shortValue(d: SettingDef, v: SettingValue): string {
  const text = valueLabel(d, v);
  if (d.type === 'list') return text ? `${(v as string[]).length}` : t('settings.empty');
  if (!text) return t('settings.empty');
  return text.length > 40 ? `${text.slice(0, 39)}…` : text;
}

const FONT_KIND: Record<string, FontPickerKind> = {
  'terminal.fontFamily': 'terminal',
  'terminal.cjkFontFamily': 'terminal-cjk',
  'appearance.uiFontFamily': 'ui',
  'appearance.uiCjkFontFamily': 'ui-cjk',
};

/** The setting's control, the same in both scopes. inherited: the value
 * shown is the user's, which the machine follows: drawn quieter, and
 * choosing a value (that one too) makes it the machine's own. */
function Control({
  d,
  value,
  inherited,
  machine,
  disabled,
  onChange,
  onReset,
}: {
  d: SettingDef;
  value: SettingValue;
  inherited: boolean;
  machine?: string;
  disabled: boolean;
  onChange(v: SettingValue): void;
  onReset(): void;
}) {
  // The app's own control for the setting (pages.ts registerCoreControl),
  // else a plugin's (PluginSettingsDef.controls); the user's scope only.
  const plugins = usePluginList((s) => s.list);
  const CoreControl = useCoreControls((s) => s.list.find((c) => c.matches(d.key))?.component);
  const label = settingLabel(d.key);
  if (!machine && CoreControl)
    return (
      <Suspense fallback={null}>
        <CoreControl d={d} value={value} disabled={disabled} onChange={onChange} />
      </Suspense>
    );
  const ownerPlugin = machine ? undefined : plugins.find((p) => p.settings?.controls?.[d.key]);
  const PluginControl = ownerPlugin?.settings?.controls?.[d.key];
  if (ownerPlugin && PluginControl)
    return (
      <PluginSettingsBoundary plugin={t(ownerPlugin.title)} pluginId={ownerPlugin.id} resetKey={`control:${d.key}`}>
        <PluginControl d={d} value={value} disabled={disabled} onChange={onChange} />
      </PluginSettingsBoundary>
    );
  switch (d.type) {
    case 'bool':
      return <Switch checked={value === true} disabled={disabled} aria-label={label} onChange={onChange} />;
    case 'enum': {
      if (d.key === 'appearance.colorTheme' && !machine)
        return <ThemePicker value={String(value)} disabled={disabled} onChange={(id) => onChange(id)} />;
      const options = (d.enum ?? []).map((o) => {
        const needs = unmet(d.optionRequires?.[o], machine);
        return { value: o, label: optionLabel(d.key, o, machine), needs, ...optionDetail(d.key, o) };
      });
      if (enumControl(d) === 'segmented')
        return (
          <Segmented
            options={options.map((o) => ({
              value: o.value,
              label: o.label,
              title: o.needs ? t('settings.optionNeeds', { setting: settingLabel(o.needs.key) }) : (o.detail ?? o.description),
              disabled: !!o.needs && o.value !== value,
            }))}
            value={String(value)}
            inherited={inherited}
            disabled={disabled}
            aria-label={label}
            onChange={onChange}
          />
        );
      return (
        <Select
          items={options.map((o) => ({
            value: o.value,
            label: o.label,
            description: o.needs ? t('settings.optionNeeds', { setting: settingLabel(o.needs.key) }) : o.description,
            detail: o.detail,
            disabled: !!o.needs && o.value !== value,
          }))}
          value={String(value)}
          inherited={inherited}
          disabled={disabled}
          aria-label={label}
          onChange={onChange}
        />
      );
    }
    case 'number':
      return <NumberInput d={d} value={value as number} inherited={inherited} machine={machine} disabled={disabled} onChange={onChange} />;
    case 'color':
      return (
        <input
          type="color"
          className={`settings-color ${inherited ? 'inherited' : ''}`}
          value={String(value)}
          disabled={disabled}
          aria-label={label}
          onChange={(e) => onChange(e.target.value)}
        />
      );
    case 'list':
      return <ListEditor d={d} value={value as string[]} disabled={disabled} onChange={onChange} />;
    default: {
      if (FONT_KIND[d.key] && !machine)
        return <FontPicker kind={FONT_KIND[d.key]} value={String(value)} disabled={disabled} onChange={onChange} />;
      // A machine following the user's text shows it as the placeholder;
      // emptying the machine's own follows the user's again.
      return machine ? (
        <TextInput
          d={d}
          value={inherited ? '' : String(value)}
          placeholder={String(value) || (maybe(`settings.${d.key}.placeholder`) ?? t('settings.empty'))}
          disabled={disabled}
          onChange={(v) => (v === '' ? onReset() : onChange(v))}
        />
      ) : (
        <TextInput d={d} value={String(value)} disabled={disabled} onChange={onChange} />
      );
    }
  }
}

/** A text field that saves on Enter or blur; Escape restores the value. */
function TextInput({
  d,
  value,
  placeholder,
  disabled,
  onChange,
}: {
  d: SettingDef;
  value: string;
  placeholder?: string;
  disabled: boolean;
  onChange(v: string): void;
}) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const save = () => draft.trim() !== value && onChange(draft.trim());
  const ph = `settings.${d.key}.placeholder`;
  // Several lines: Enter starts a line, Cmd/Ctrl+Enter or leaving saves.
  if (d.multiline)
    return (
      <textarea
        className="settings-input settings-textarea"
        value={draft}
        disabled={disabled}
        spellCheck={false}
        rows={5}
        aria-label={settingLabel(d.key)}
        placeholder={placeholder ?? (hasMessage(ph) ? t(ph) : String(d.default))}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) save();
          if (e.key === 'Escape') {
            stopEscape(e);
            setDraft(value);
          }
        }}
        onBlur={save}
      />
    );
  return (
    <input
      className="settings-input"
      value={draft}
      disabled={disabled}
      spellCheck={false}
      aria-label={settingLabel(d.key)}
      placeholder={placeholder ?? (hasMessage(ph) ? t(ph) : String(d.default))}
      onChange={(e) => setDraft(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') save();
        if (e.key === 'Escape') {
          stopEscape(e);
          setDraft(value);
        }
      }}
      onBlur={save}
    />
  );
}

/** A number with − and + buttons of the definition's step, its unit and its
 * range; typed values are saved on Enter or blur, out-of-range ones are
 * brought into the range. */
function NumberInput({
  d,
  value,
  inherited,
  machine,
  disabled,
  onChange,
}: {
  d: SettingDef;
  value: number;
  inherited?: boolean;
  machine?: string;
  disabled: boolean;
  onChange(v: number): void;
}) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);
  const step = d.step ?? 1;
  // Limits between two settings (atMost): this one's value at most the
  // other's, and at least that of any setting at most this one.
  const defs = useSettings((s) => s.defs);
  useSettings((s) => s.values);
  const ceiling = d.atMost ? effectiveValue(d.atMost, machine) : undefined;
  const floorOf = defs.filter((x) => x.atMost === d.key).map((x) => ({ key: x.key, value: effectiveValue(x.key, machine) }));
  const floor = floorOf.find((f) => typeof f.value === 'number' && f.value > (d.min ?? -Infinity));
  const max = typeof ceiling === 'number' ? Math.min(ceiling, d.max ?? Infinity) : (d.max ?? Infinity);
  const min = floor ? Math.max(floor.value as number, d.min ?? -Infinity) : (d.min ?? -Infinity);
  const clamp = (n: number) => {
    const r = Math.min(max, Math.max(min, n));
    return d.integer ? Math.round(r) : Math.round(r * 1000) / 1000;
  };
  const save = (n: number) => {
    const v = clamp(n);
    setDraft(String(v));
    if (v !== value || inherited) onChange(v);
  };
  const commit = () => {
    // Leaving the field unchanged keeps the value where it comes from.
    if (draft === String(value)) return;
    const n = Number(draft.replace(/[\s,]/g, ''));
    if (draft.trim() === '' || !Number.isFinite(n)) setDraft(String(value));
    else save(n);
  };
  const unitKey = `settings.${d.key}.unit`;
  const unit = hasMessage(unitKey) ? t(unitKey) : '';
  const range =
    d.min !== undefined && d.max !== undefined ? t('settings.range', { min: formatNumber(d.min), max: formatNumber(d.max) }) : '';
  return (
    <div className={`stepper ${inherited ? 'inherited' : ''}`} title={range}>
      <button className="icon" disabled={disabled || value <= min} aria-label={t('settings.decrease')} onClick={() => save(value - step)}>
        <Minus />
      </button>
      <input
        className="settings-input stepper-value"
        inputMode="decimal"
        value={draft}
        disabled={disabled}
        aria-label={settingLabel(d.key)}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit();
          else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
            e.preventDefault();
            save(value + (e.key === 'ArrowUp' ? step : -step));
          } else if (e.key === 'Escape') {
            stopEscape(e);
            setDraft(String(value));
          }
        }}
        onBlur={commit}
      />
      <button className="icon" disabled={disabled || value >= max} aria-label={t('settings.increase')} onClick={() => save(value + step)}>
        <Plus />
      </button>
      {unit && <span className="muted small">{unit}</span>}
      {range && <span className="muted small stepper-range">{range}</span>}
      {d.atMost && typeof ceiling === 'number' && ceiling < (d.max ?? Infinity) && (
        <span className="muted small stepper-range">
          {t('settings.atMostOf', { setting: settingLabel(d.atMost), value: formatNumber(ceiling) })}
        </span>
      )}
    </div>
  );
}

/** A list of strings: with offered values, a searchable list of them with
 * check boxes that also adds any other value typed; without, a field that
 * adds one. Every value is a removable chip. */
function ListEditor({ d, value, disabled, onChange }: { d: SettingDef; value: string[]; disabled: boolean; onChange(v: string[]): void }) {
  const [draft, setDraft] = useState('');
  const options = d.options ?? [];
  const add = (raw: string) => {
    const v = raw.trim();
    if (v && !value.includes(v)) onChange([...value, v]);
  };
  const others = value.filter((v) => !options.includes(v));
  return (
    <div className="list-editor">
      {options.length > 0 && (
        <Picker
          multiple
          items={[...options, ...others].map((o) => ({ value: o, label: o }))}
          value={value}
          disabled={disabled}
          keepOrder
          noneLabel={t('settings.list.none')}
          placeholder={t('settings.list.search')}
          label={settingLabel(d.key)}
          aria-label={settingLabel(d.key)}
          create={(q) => (value.includes(q.trim()) ? undefined : t('settings.list.addValue', { value: q.trim() }))}
          onCreate={add}
          onChange={onChange}
        />
      )}
      <div className="list-items">
        {value.map((v) => (
          <span key={v} className="list-chip" title={v}>
            <span className="ellipsis">{v}</span>
            {!disabled && (
              <button
                className="icon"
                title={t('settings.list.remove', { item: v })}
                aria-label={t('settings.list.remove', { item: v })}
                onClick={() => onChange(value.filter((x) => x !== v))}
              >
                <X />
              </button>
            )}
          </span>
        ))}
        {!disabled && !options.length && (
          <span className="list-add">
            <input
              className="settings-input"
              value={draft}
              placeholder={maybe(`settings.${d.key}.placeholder`) ?? t('settings.list.addPlaceholder')}
              aria-label={t('settings.list.add')}
              spellCheck={false}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  add(draft);
                  setDraft('');
                }
                if (e.key === 'Escape' && draft) {
                  stopEscape(e);
                  setDraft('');
                }
              }}
            />
            <button
              disabled={!draft.trim()}
              onClick={() => {
                add(draft);
                setDraft('');
              }}
            >
              {t('settings.list.add')}
            </button>
          </span>
        )}
      </div>
    </div>
  );
}

/** Shows the page's Notification permission status and an explicit grant action when needed. */
function NotificationPermissionStatus({ enabled }: { enabled: boolean }) {
  const [, setTick] = useState(0);
  useEffect(() => onPermissionChange(() => setTick((n) => n + 1)), []);
  const perm = notificationPermission();
  if (perm === 'desktop' || perm === 'granted') return null;
  if (perm === 'unsupported') return <div className="setting-desc">{t('settings.notifications.permission.unavailable')}</div>;
  if (perm === 'denied') return <div className="error small">{t('settings.notifications.permission.denied')}</div>;
  if (!enabled) return null;
  return (
    <div className="setting-control">
      <button type="button" onClick={() => void requestNotifyPermission({ force: true })}>
        {t('settings.notifications.permission.allow')}
      </button>
    </div>
  );
}
