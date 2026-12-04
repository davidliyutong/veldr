// One setting row and its type-specific controls (boolean, enum, number,
// color, list, text, font, theme, and machine-scoped override controls).

import { Suspense, useEffect, useRef, useState } from 'react';
import { Ellipsis, Lock, Minus, Plus, X } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { useAccess } from '../../access';
import { openMenu, type MenuEntry } from '../../contextMenu';
import { hasMessage, t } from '../../i18n';
import type { MachineState } from '../../lib/machine';
import { notificationPermission, onPermissionChange, requestNotifyPermission } from '../../notify';
import { PluginSettingsBoundary, usePluginList } from '../../plugins/registry';
import {
  builtinSettingOwners,
  resetSetting,
  setSetting,
  type SettingDef,
  type SettingProblem,
  type SettingState,
  type SettingValue,
} from '../../settings';
import { useStore } from '../../state/store';
import { Picker } from '../Picker';
import { FontPicker, type FontPickerKind } from './FontPicker';
import { desc, formatNumber, maybe, optionLabel, problemText, SEGMENTS, settingLabel, stopEscape, valueLabel } from './helpers';
import { useCoreControls } from './pages';
import { ThemePicker } from './ThemePicker';

/** One setting in a scope: in the user's, its global value (the default
 * until set); in a machine's, the machine's own value, or the user's value
 * it follows until set. */
export function SettingRow({
  d,
  state,
  problems,
  machine,
  viewOnly,
  onSaved,
}: {
  d: SettingDef;
  state?: SettingState;
  problems: SettingProblem[];
  machine?: MachineState;
  viewOnly: boolean;
  onSaved?: (key: string) => void;
}) {
  const [error, setError] = useState<string>();
  // Opened at this row (openSettings({row: key})): it is brought into view.
  const asked = useStore((s) => s.settingsTab?.view.row === d.key);
  const rowRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (asked) rowRef.current?.scrollIntoView?.({ block: 'center' });
  }, [asked]);
  const own = machine ? state?.machines?.[machine.id] : undefined;
  const global = state?.value ?? d.default;
  const value = machine ? (own ?? global) : global;
  const locked = !!state?.locked;
  const modified = machine ? own !== undefined : state?.source === 'global';
  // A setting of the hub's administrators (remote.*), wherever it is shown.
  const isAdmin = useAccess((s) => s.capabilities?.canAdmin === true);
  const adminOnly = d.admin === true && !isAdmin;
  const disabled = viewOnly || locked || adminOnly;
  const otherMachines = useStore(
    useShallow((s) =>
      machine
        ? []
        : Object.keys(state?.machines ?? {})
            .map((id) => s.machines[id])
            .filter(Boolean),
    ),
  );
  // The language is read once, when the page starts.
  const done = (err: string | undefined) => {
    if (err) setError(err);
    else {
      onSaved?.(d.key);
      if (d.key === 'appearance.language') location.reload();
    }
  };
  const save = async (v: SettingValue | undefined) => {
    setError(undefined);
    if (v === undefined) return done(await resetSetting(d.key, machine?.id));
    if (JSON.stringify(v) === JSON.stringify(machine ? own : value)) return;
    const err = await setSetting(d.key, v, machine?.id);
    done(err);
    if (!err && d.key === 'notifications.system' && v === true) void requestNotifyPermission({ force: true });
  };
  const reset = () => void save(undefined);
  const menu = (): MenuEntry[] => [
    { label: t('settings.reset'), disabled: disabled || !modified, run: reset },
    'sep',
    { label: t('settings.copyId'), run: () => void navigator.clipboard?.writeText(d.key).catch(() => {}) },
    {
      label: t('settings.copyJson'),
      run: () => void navigator.clipboard?.writeText(`"${d.key}": ${JSON.stringify(value)}`).catch(() => {}),
    },
  ];
  const description = desc(d.key);
  const owner = d.owner ?? builtinSettingOwners[d.key];
  return (
    <div
      className={`setting ${modified ? 'modified' : ''} ${asked ? 'asked' : ''}`}
      data-key={d.key}
      ref={rowRef}
      onContextMenu={(e) => !(e.target as HTMLElement).closest('input, select') && openMenu(e, menu())}
    >
      <div className="setting-head">
        <span className="setting-title">{settingLabel(d.key)}</span>
        {owner && (
          <span
            className={`setting-scope-badge setting-scope-${owner}`}
            data-owner={owner}
            title={t(owner === 'ui' ? 'settings.owner.uiHint' : 'settings.owner.backendHint')}
          >
            {t(owner === 'ui' ? 'settings.owner.ui' : 'settings.owner.backend')}
          </span>
        )}
        {modified && <span className="setting-badge">{t(machine ? 'settings.ownValue' : 'settings.modified')}</span>}
        <button
          className="icon setting-more"
          title={t('settings.more')}
          aria-label={t('settings.more')}
          onClick={(e) => openMenu(e, menu())}
        >
          <Ellipsis />
        </button>
      </div>
      {description && d.type !== 'bool' && <div className="setting-desc">{description}</div>}
      <div className="setting-control">
        {machine ? (
          <MachineControl d={d} own={own} inherited={global} disabled={disabled} onChange={save} />
        ) : (
          <Control d={d} value={value} disabled={disabled} onChange={save} />
        )}
      </div>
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
      {otherMachines.length > 0 && (
        <div className="muted small">
          {t('settings.alsoModifiedIn')}{' '}
          {otherMachines.map((m, i) => (
            <span key={m.id}>
              {i > 0 && ', '}
              <button className="link" onClick={() => useStore.getState().openSettings({ machine: m.id, page: d.section })}>
                {m.label}
              </button>
            </span>
          ))}
        </div>
      )}
      {problems.map((p, i) => (
        <div key={i} className="error small">
          {t('settings.problemInFile', { problem: problemText({ ...p, key: undefined, machine: undefined }) })}
        </div>
      ))}
      {error && <div className="error small">{error}</div>}
    </div>
  );
}

function Control({
  d,
  value,
  disabled,
  onChange,
}: {
  d: SettingDef;
  value: SettingValue;
  disabled: boolean;
  onChange(v: SettingValue): void;
}) {
  // The app's own control for the setting (pages.ts registerCoreControl),
  // else a plugin's (PluginSettingsDef.controls).
  const plugins = usePluginList((s) => s.list);
  const CoreControl = useCoreControls((s) => s.list.find((c) => c.matches(d.key))?.component);
  if (CoreControl)
    return (
      <Suspense fallback={null}>
        <CoreControl d={d} value={value} disabled={disabled} onChange={onChange} />
      </Suspense>
    );
  const ownerPlugin = plugins.find((p) => p.settings?.controls?.[d.key]);
  const PluginControl = ownerPlugin?.settings?.controls?.[d.key];
  if (ownerPlugin && PluginControl)
    return (
      <PluginSettingsBoundary plugin={t(ownerPlugin.title)} pluginId={ownerPlugin.id} resetKey={`control:${d.key}`}>
        <PluginControl d={d} value={value} disabled={disabled} onChange={onChange} />
      </PluginSettingsBoundary>
    );
  switch (d.type) {
    case 'bool':
      return (
        <label className="setting-check">
          <input type="checkbox" checked={value === true} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
          <span>{desc(d.key) ?? settingLabel(d.key)}</span>
        </label>
      );
    case 'enum':
      if (d.key === 'appearance.colorTheme')
        return <ThemePicker value={String(value)} disabled={disabled} onChange={(id) => onChange(id)} />;
      return (d.enum ?? []).length > SEGMENTS ? (
        <Picker
          items={(d.enum ?? []).map((o) => ({ value: o, label: optionLabel(d.key, o) }))}
          value={String(value)}
          disabled={disabled}
          keepOrder
          label={settingLabel(d.key)}
          aria-label={settingLabel(d.key)}
          onChange={(v) => onChange(v)}
        />
      ) : (
        <div className="segmented" role="radiogroup" aria-label={settingLabel(d.key)}>
          {(d.enum ?? []).map((o) => (
            <button
              key={o}
              role="radio"
              aria-checked={o === value}
              className={o === value ? 'on' : ''}
              disabled={disabled}
              onClick={() => onChange(o)}
            >
              {optionLabel(d.key, o)}
            </button>
          ))}
        </div>
      );
    case 'number':
      return <NumberInput d={d} value={value as number} disabled={disabled} onChange={onChange} />;
    case 'color':
      return (
        <input
          type="color"
          className="settings-color"
          value={String(value)}
          disabled={disabled}
          aria-label={settingLabel(d.key)}
          onChange={(e) => onChange(e.target.value)}
        />
      );
    case 'list':
      return <ListEditor d={d} value={value as string[]} disabled={disabled} onChange={onChange} />;
    default: {
      const fontKind: Record<string, FontPickerKind> = {
        'terminal.fontFamily': 'terminal',
        'terminal.cjkFontFamily': 'terminal-cjk',
        'appearance.uiFontFamily': 'ui',
        'appearance.uiCjkFontFamily': 'ui-cjk',
      };
      return fontKind[d.key] ? (
        <FontPicker kind={fontKind[d.key]} value={String(value)} disabled={disabled} onChange={onChange} />
      ) : (
        <TextInput d={d} value={String(value)} disabled={disabled} onChange={onChange} />
      );
    }
  }
}

/** The item of a machine's list that follows the user's value. */
const INHERIT = '\0inherit';

/** A machine's own value: "Same as User (value)" or a value of its own. */
function MachineControl({
  d,
  own,
  inherited,
  disabled,
  onChange,
}: {
  d: SettingDef;
  own?: SettingValue;
  inherited: SettingValue;
  disabled: boolean;
  onChange(v: SettingValue | undefined): void;
}) {
  if (d.type === 'bool' || d.type === 'enum') {
    const options = d.type === 'bool' ? ['true', 'false'] : (d.enum ?? []);
    const parse = (raw: string): SettingValue => (d.type === 'bool' ? raw === 'true' : raw);
    // A long list is searchable; On and Off or a few options stay a native
    // select, the user's value first.
    if (options.length > SEGMENTS)
      return (
        <Picker
          items={[
            { value: INHERIT, label: t('settings.inherit', { value: valueLabel(d, inherited) }) },
            ...options.map((o) => ({ value: o, label: valueLabel(d, parse(o)) })),
          ]}
          value={own === undefined ? INHERIT : String(own)}
          disabled={disabled}
          keepOrder
          label={settingLabel(d.key)}
          aria-label={settingLabel(d.key)}
          onChange={(v) => onChange(v === INHERIT ? undefined : parse(v))}
        />
      );
    return (
      <select
        value={own === undefined ? '' : String(own)}
        disabled={disabled}
        aria-label={settingLabel(d.key)}
        onChange={(e) => onChange(e.target.value === '' ? undefined : parse(e.target.value))}
      >
        <option value="">{t('settings.inherit', { value: valueLabel(d, inherited) })}</option>
        {options.map((o) => (
          <option key={o} value={o}>
            {valueLabel(d, parse(o))}
          </option>
        ))}
      </select>
    );
  }
  // Text: empty follows the user's value.
  return (
    <TextInput
      d={d}
      value={own === undefined ? '' : String(own)}
      placeholder={t('settings.inherit', {
        value: String(inherited) || (maybe(`settings.${d.key}.placeholder`) ?? t('settings.empty')),
      })}
      disabled={disabled}
      onChange={(v) => onChange(v === '' ? undefined : v)}
    />
  );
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
function NumberInput({ d, value, disabled, onChange }: { d: SettingDef; value: number; disabled: boolean; onChange(v: number): void }) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);
  const step = d.step ?? 1;
  const clamp = (n: number) => {
    const r = Math.min(d.max ?? Infinity, Math.max(d.min ?? -Infinity, n));
    return d.integer ? Math.round(r) : Math.round(r * 1000) / 1000;
  };
  const save = (n: number) => {
    const v = clamp(n);
    setDraft(String(v));
    if (v !== value) onChange(v);
  };
  const commit = () => {
    const n = Number(draft.replace(/[\s,]/g, ''));
    if (draft.trim() === '' || !Number.isFinite(n)) setDraft(String(value));
    else save(n);
  };
  const unitKey = `settings.${d.key}.unit`;
  const unit = hasMessage(unitKey) ? t(unitKey) : '';
  const range =
    d.min !== undefined && d.max !== undefined ? t('settings.range', { min: formatNumber(d.min), max: formatNumber(d.max) }) : '';
  return (
    <div className="stepper" title={range}>
      <button
        className="icon"
        disabled={disabled || value <= (d.min ?? -Infinity)}
        aria-label={t('settings.decrease')}
        onClick={() => save(value - step)}
      >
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
      <button
        className="icon"
        disabled={disabled || value >= (d.max ?? Infinity)}
        aria-label={t('settings.increase')}
        onClick={() => save(value + step)}
      >
        <Plus />
      </button>
      {unit && <span className="muted small">{unit}</span>}
      {range && <span className="muted small stepper-range">{range}</span>}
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

/** Shows browser Notification permission status and an explicit grant action when needed. */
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
