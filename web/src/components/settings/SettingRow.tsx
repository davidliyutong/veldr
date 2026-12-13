// One setting row (SettingItem): its name and description on the left, its
// control on the right (a wide one, swatches, a font's preview, a list, on
// its own line below), and what the user needs to know about it (what it
// requires, when it applies, where else it is set). A setting changed from
// its default (a machine's own value, in a machine's scope) shows a dot,
// and while pointed at a button that puts it back. Its menu (a right
// click, Shift+F10, a long press, its "⋯"): Reset to Default, Set for One
// Machine Only…, Copy Setting ID, Copy as JSON, Show in settings.json. One
// control per type in both scopes: a machine shows the value it follows
// from the user's settings, said so, until it gets its own; a row that
// cannot change says why on its control (docs/features/13).

import { Suspense, useEffect, useId, useRef, useState } from 'react';
import { Copy, Ellipsis, FileJson, Info, Lock, Monitor, RotateCcw, TriangleAlert, X } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { useAccess } from '../../access';
import type { MenuEntry } from '../../contextMenu';
import { hasMessage, t } from '../../i18n';
import { readFileHead } from '../../lib/files';
import type { MachineState } from '../../lib/machine';
import { useLocalOverride } from '../../localOverrides';
import { notificationPermission, onPermissionChange, requestNotifyPermission } from '../../attention/notify';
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
import { canOpenSettingsFile, hubMachine, lineOfSetting, openSettingsFile } from '../../settingsFile';
import { useStore } from '../../state/store';
import {
  Badge,
  ColorField,
  copyWithFeedback,
  disabledTriggerProps,
  Dropdown,
  IconButton,
  NumberField,
  openMenu,
  openMenuAt,
  pick,
  Segmented,
  Select,
  Switch,
  Tooltip,
  undoToast,
  useContextMenuTrigger,
  type DisabledReason,
} from '../../ui';
import { FontPicker, type FontPickerKind } from './FontPicker';
import {
  desc,
  effectiveValue,
  enumControl,
  formatNumber,
  machineScoped,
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
import { LANGUAGE_KEY, languageItems } from './language';
import { useCoreControls } from './pages';
import { SettingItem } from './SettingItem';
import { ThemePicker } from './ThemePicker';

/** How long "Saved" stays after a change was saved. */
const SAVED_MS = 2000;

/** How long a row opened at (openSettings({row})) stays marked. */
const ASKED_MS = 3000;

/** A description longer than this shows its first sentence, the rest on
 * demand. */
const LONG_DESCRIPTION = 140;

/** The most of a settings file read to find a setting's line in it. */
const FILE_HEAD = 1 << 20;

const FONT_KIND: Record<string, FontPickerKind> = {
  'terminal.fontFamily': 'terminal',
  'terminal.cjkFontFamily': 'terminal-cjk',
  'appearance.uiFontFamily': 'ui',
  'appearance.uiCjkFontFamily': 'ui-cjk',
};

/** Whether a setting's control needs the row's width (a list, several
 * lines, a font with its preview, the theme's swatches): drawn below the
 * text rather than at the row's end. */
export function wideControl(d: Pick<SettingDef, 'key' | 'type' | 'multiline'>, machine?: boolean): boolean {
  if (d.type === 'list') return true;
  if (d.type === 'string' && d.multiline) return true;
  if (machine) return false;
  return !!FONT_KIND[d.key] || d.key === 'appearance.colorTheme';
}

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
  // Why it cannot be changed: a flag fixes it, only an administrator may,
  // the page is view only; and why its control waits (what it requires).
  const changeReason: DisabledReason | undefined = locked
    ? { text: t('settings.lockedByFlag', { flag: `--${d.flag ?? d.key}` }) }
    : adminOnly
      ? { text: t('settings.adminOnly') }
      : viewOnly
        ? 'viewOnly'
        : undefined;
  const controlReason: DisabledReason | undefined = changeReason ?? (needs ? { text: requirementText(needs) } : undefined);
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
    // Read once, when the page starts (the display language): the window
    // reloads, as the row's foot says.
    if (d.effect === 'reload') location.reload();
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
  // Reset asked for (the row's button, its menu): at once, with Undo that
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
  const owner = d.owner ?? builtinSettingOwners[d.key];
  const resetLabel = machine ? t('settings.followUser') : t('settings.resetToDefault');
  const menu = (): MenuEntry[] => {
    const s = useStore.getState();
    // Machines that can have their own value of it.
    const scoped = machine ? [] : s.order.map((id) => s.machines[id]!).filter((m) => m && machineScoped(d, m));
    const file = settingsFileOf(owner);
    const fileName = file.split(/[\\/]/).pop() || 'settings.json';
    const canOpen = !!file && canOpenSettingsFile(owner ?? 'all');
    // A disabled item says why (52: every disabled menu item does).
    const off = (reason: DisabledReason | undefined) => ({ disabled: reason !== undefined, disabledReason: reason });
    return [
      {
        label: resetLabel,
        icon: <RotateCcw />,
        ...off(!modified ? { text: t(machine ? 'settings.reason.followsUser' : 'settings.reason.default') } : changeReason),
        run: () => void resetWithUndo(),
      },
      ...(inherited ? [{ label: t('settings.overrideHere'), icon: <Monitor />, ...off(changeReason), run: () => void save(value) }] : []),
      ...(scoped.length
        ? [
            {
              label: t('settings.forMachine'),
              icon: <Monitor />,
              run: () => void forMachine(scoped),
            },
          ]
        : []),
      'sep',
      { label: t('settings.copyId'), icon: <Copy />, run: () => void copyWithFeedback(d.key) },
      { label: t('settings.copyJson'), run: () => void copyWithFeedback(`"${d.key}": ${JSON.stringify(value)}`) },
      {
        label: t('settings.showInFile', { file: fileName }),
        icon: <FileJson />,
        ...off(canOpen ? undefined : { text: t('settings.reason.fileElsewhere') }),
        run: () => void showInFile(file),
      },
    ];
  };
  // Set for One Machine Only…: the machine's scope at this row.
  const forMachine = async (scoped: MachineState[]) => {
    const id =
      scoped.length === 1
        ? scoped[0]!.id
        : await pick(rowRef.current ?? document.body, {
            items: scoped.map((m) => ({ value: m.id, label: m.label, description: m.target })),
            label: t('settings.forMachine'),
            placeholder: t('settings.scope.findMachine'),
          });
    if (id) useStore.getState().openSettings({ machine: id, page: d.section, row: d.key });
  };
  // Show in settings.json: the file at the setting's line (the machine's
  // block in a machine's scope), at its top when the file does not set it.
  const showInFile = async (file: string) => {
    const m = hubMachine();
    const head = m ? await readFileHead(m, file, FILE_HEAD) : undefined;
    const line = head ? lineOfSetting(new TextDecoder().decode(head), d.key, machine?.id) : undefined;
    openSettingsFile(file, owner ?? 'all', line);
  };
  const menuTrigger = useContextMenuTrigger<HTMLDivElement>((at) => openMenu(at, menu()));
  const description = desc(d.key);
  // The value chosen needs another setting it does not have ("Full access"
  // while full access is not allowed): it is not in effect.
  const valueNeeds = d.type === 'enum' ? unmet(d.optionRequires?.[String(value)], machine?.id) : undefined;
  const wide = wideControl(d, !!machine);
  const control = (
    <Control
      d={d}
      value={value}
      inherited={inherited}
      machine={machine?.id}
      disabledReason={controlReason}
      onChange={(v) => void save(v)}
      onReset={reset}
    />
  );
  const more = (
    <span className="setting-more">
      <IconButton icon={Ellipsis} label={t('settings.more')} hasPopup="menu" onPress={(e) => openMenuAt(e.currentTarget, menu())} />
    </span>
  );
  return (
    <SettingItem
      ref={rowRef}
      data-key={d.key}
      className={[d.type === 'bool' && 'bool', modified && 'modified', asked && 'asked', needs && 'unmet'].filter(Boolean).join(' ')}
      titleId={titleId}
      descriptionId={descId}
      title={settingLabel(d.key)}
      {...menuTrigger}
      badges={
        <>
          {modified && (
            <Tooltip content={t(machine ? 'settings.ownValue' : 'settings.modified')}>
              <span
                className="setting-dot"
                role="img"
                aria-label={t(machine ? 'settings.ownValue' : 'settings.modified')}
                data-modified=""
              />
            </Tooltip>
          )}
          {modified && !changeReason && (
            <span className="setting-reset">
              <IconButton icon={RotateCcw} label={resetLabel} data-setting-reset="" onPress={() => void resetWithUndo()} />
            </span>
          )}
          {owner && pageOwner && owner !== pageOwner && (
            <Tooltip content={t(owner === 'ui' ? 'settings.owner.uiHint' : 'settings.owner.backendHint')}>
              <span data-owner={owner}>
                <Badge>{t(owner === 'ui' ? 'settings.owner.ui' : 'settings.owner.backend')}</Badge>
              </span>
            </Tooltip>
          )}
          {saving && (
            <span className="setting-saving small muted" role="status">
              {t(saving === 'saving' ? 'settings.saving' : 'settings.saved')}
            </span>
          )}
        </>
      }
      description={description && <Description text={description} />}
      control={
        <>
          {!wide && control}
          {more}
        </>
      }
      wide={wide && control}
    >
      {inherited && (
        <div className="setting-note small" role="note" data-inherited="">
          <span>{t('settings.inheritedValue', { value: shortValue(d, value, machine?.id) })}</span>
          {!changeReason && (
            <button type="button" className="link" data-override="" onClick={() => void save(value)}>
              {t('settings.overrideHere')}
            </button>
          )}
        </div>
      )}
      {needs && !requirementAbove && <RequirementNote requirement={needs} onGo={goTo} />}
      {!needs && valueNeeds && (
        <div className="setting-note warning small" role="note">
          <TriangleAlert />
          <span>
            {t('settings.notInEffect', { option: optionLabel(d.key, String(value), machine?.id), setting: settingLabel(valueNeeds.key) })}
          </span>
          <button type="button" className="link" onClick={() => goTo(valueNeeds.key)}>
            {t('settings.goTo')}
          </button>
        </div>
      )}
      {!machine && local && (
        <div className="setting-note small" role="note" data-local-override="">
          <Info />
          <span>{t('settings.localOverride', { value: valueLabel(d, local.value) })}</span>
          <button type="button" className="link" onClick={local.reset}>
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
      <Foot d={d} otherMachines={otherMachines} />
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
    </SettingItem>
  );
}

/** The settings file a setting of owner is kept in: the UI's own file for
 * a UI setting (it differs from the hub's on a remote hub), else the hub's. */
function settingsFileOf(owner: 'ui' | 'backend' | undefined): string {
  const st = useSettings.getState();
  return owner === 'ui' ? st.uiFile || st.file : st.file || st.uiFile;
}

/** A description: in full when short, else its first sentence and the
 * rest on demand. */
function Description({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const split = text.length > LONG_DESCRIPTION ? /^(.+?[。.!?！？])\s*(\S[\s\S]*)$/.exec(text) : null;
  if (!split) return <>{text}</>;
  return (
    <>
      {open ? text : split[1]}{' '}
      <button type="button" className="link setting-desc-more" aria-expanded={open} onClick={() => setOpen(!open)}>
        {t(open ? 'settings.lessDetails' : 'settings.details')}
      </button>
    </>
  );
}

/** What a setting needs of another to matter, and a way there. */
export function RequirementNote({ requirement, onGo }: { requirement: Requirement; onGo(key: string): void }) {
  return (
    <div className="setting-note small" role="note">
      <Info />
      <span>{requirementText(requirement)}</span>
      <button type="button" className="link" onClick={() => onGo(requirement.key)}>
        {t('settings.goTo')}
      </button>
    </div>
  );
}

/** The row's last line: when a change applies, and the machines with
 * values of their own. */
function Foot({ d, otherMachines }: { d: SettingDef; otherMachines: MachineState[] }) {
  const effect = d.effect ? maybe(`settings.effect.${d.effect}`) : undefined;
  if (!effect && !otherMachines.length) return null;
  return (
    <div className="setting-foot small muted">
      {effect && <span>{effect}</span>}
      {otherMachines.length > 0 && (
        <button
          type="button"
          className="link"
          onClick={(e) =>
            openMenuAt(
              e.currentTarget,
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

/** A value short enough for a line of text. */
function shortValue(d: SettingDef, v: SettingValue, machine?: string): string {
  const text = valueLabel(d, v, machine);
  if (d.type === 'list') return text ? `${(v as string[]).length}` : t('settings.empty');
  if (!text) return t('settings.empty');
  return text.length > 40 ? `${text.slice(0, 39)}…` : text;
}

/** The setting's control, the same in both scopes. inherited: the value
 * shown is the user's, which the machine follows: drawn quieter, and
 * choosing a value (that one too) makes it the machine's own. A control
 * that cannot change says why (disabledReason). */
function Control({
  d,
  value,
  inherited,
  machine,
  disabledReason,
  onChange,
  onReset,
}: {
  d: SettingDef;
  value: SettingValue;
  inherited: boolean;
  machine?: string;
  disabledReason?: DisabledReason;
  onChange(v: SettingValue): void;
  onReset(): void;
}) {
  // The app's own control for the setting (pages.ts registerCoreControl),
  // else a plugin's (PluginSettingsDef.controls); the user's scope only.
  const plugins = usePluginList((s) => s.list);
  const CoreControl = useCoreControls((s) => s.list.find((c) => c.matches(d.key))?.component);
  const label = settingLabel(d.key);
  const disabled = disabledReason !== undefined;
  if (!machine && CoreControl)
    return (
      <Suspense fallback={null}>
        <CoreControl d={d} value={value} disabled={disabled} disabledReason={disabledReason} onChange={onChange} />
      </Suspense>
    );
  const ownerPlugin = machine ? undefined : plugins.find((p) => p.settings?.controls?.[d.key]);
  const PluginControl = ownerPlugin?.settings?.controls?.[d.key];
  if (ownerPlugin && PluginControl)
    return (
      <PluginSettingsBoundary plugin={t(ownerPlugin.title)} pluginId={ownerPlugin.id} resetKey={`control:${d.key}`}>
        <PluginControl d={d} value={value} disabled={disabled} disabledReason={disabledReason} onChange={onChange} />
      </PluginSettingsBoundary>
    );
  switch (d.type) {
    case 'bool':
      return <Switch checked={value === true} disabledReason={disabledReason} aria-label={label} onChange={onChange} />;
    case 'enum': {
      if (d.key === 'appearance.colorTheme' && !machine)
        return <ThemePicker value={String(value)} disabledReason={disabledReason} onChange={(id) => onChange(id)} />;
      if (d.key === LANGUAGE_KEY)
        return (
          <Select
            items={languageItems(d.enum ?? [])}
            value={String(value)}
            inherited={inherited}
            disabledReason={disabledReason}
            aria-label={label}
            onChange={onChange}
          />
        );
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
            disabledReason={disabledReason}
            aria-label={label}
            onChange={onChange}
          />
        );
      return (
        <Select
          items={options.map((o) => ({
            value: o.value,
            label: o.label,
            description: o.description,
            detail: o.detail,
            ...(o.needs && o.value !== value
              ? { disabledReason: { text: t('settings.optionNeeds', { setting: settingLabel(o.needs.key) }) } }
              : {}),
          }))}
          value={String(value)}
          inherited={inherited}
          disabledReason={disabledReason}
          aria-label={label}
          onChange={onChange}
        />
      );
    }
    case 'number':
      return (
        <NumberInput
          d={d}
          value={value as number}
          inherited={inherited}
          machine={machine}
          disabledReason={disabledReason}
          onChange={onChange}
        />
      );
    case 'color':
      return (
        <ColorField value={String(value)} inherited={inherited} disabledReason={disabledReason} aria-label={label} onChange={onChange} />
      );
    case 'list':
      return <ListEditor d={d} value={value as string[]} disabledReason={disabledReason} onChange={onChange} />;
    default: {
      if (FONT_KIND[d.key] && !machine)
        return <FontPicker kind={FONT_KIND[d.key]} value={String(value)} disabledReason={disabledReason} onChange={onChange} />;
      // A machine following the user's text shows it as the placeholder;
      // emptying the machine's own follows the user's again.
      return machine ? (
        <TextInput
          d={d}
          value={inherited ? '' : String(value)}
          placeholder={String(value) || (maybe(`settings.${d.key}.placeholder`) ?? t('settings.empty'))}
          disabledReason={disabledReason}
          onChange={(v) => (v === '' ? onReset() : onChange(v))}
        />
      ) : (
        <TextInput d={d} value={String(value)} disabledReason={disabledReason} onChange={onChange} />
      );
    }
  }
}

/** A text field that saves on Enter or blur; Escape restores the value.
 * One that cannot change is read only and says why. */
function TextInput({
  d,
  value,
  placeholder,
  disabledReason,
  onChange,
}: {
  d: SettingDef;
  value: string;
  placeholder?: string;
  disabledReason?: DisabledReason;
  onChange(v: string): void;
}) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const off = disabledReason !== undefined;
  const save = () => !off && draft.trim() !== value && onChange(draft.trim());
  const ph = `settings.${d.key}.placeholder`;
  const common = {
    value: draft,
    readOnly: off,
    spellCheck: false,
    'aria-label': settingLabel(d.key),
    placeholder: placeholder ?? (hasMessage(ph) ? t(ph) : String(d.default)),
    onBlur: save,
    ...disabledTriggerProps(disabledReason),
  };
  // Several lines: Enter starts a line, Cmd/Ctrl+Enter or leaving saves.
  if (d.multiline)
    return (
      <Tooltip disabledReason={disabledReason}>
        <textarea
          {...common}
          className="settings-input settings-textarea"
          rows={5}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) save();
            if (e.key === 'Escape') {
              stopEscape(e);
              setDraft(value);
            }
          }}
        />
      </Tooltip>
    );
  return (
    <Tooltip disabledReason={disabledReason}>
      <input
        {...common}
        className="settings-input"
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') save();
          if (e.key === 'Escape') {
            stopEscape(e);
            setDraft(value);
          }
        }}
      />
    </Tooltip>
  );
}

/** A number (the kit's NumberField: steppers of the definition's step, the
 * wheel, the arrow keys), its unit, and its range under it; a typed value
 * is saved when committed, brought into the range. */
function NumberInput({
  d,
  value,
  inherited,
  machine,
  disabledReason,
  onChange,
}: {
  d: SettingDef;
  value: number;
  inherited?: boolean;
  machine?: string;
  disabledReason?: DisabledReason;
  onChange(v: number): void;
}) {
  // Limits between two settings (atMost): this one's value at most the
  // other's, and at least that of any setting at most this one.
  const defs = useSettings((s) => s.defs);
  useSettings((s) => s.values);
  const ceiling = d.atMost ? effectiveValue(d.atMost, machine) : undefined;
  const floorOf = defs.filter((x) => x.atMost === d.key).map((x) => ({ key: x.key, value: effectiveValue(x.key, machine) }));
  const floor = floorOf.find((f) => typeof f.value === 'number' && f.value > (d.min ?? -Infinity));
  const max = typeof ceiling === 'number' ? Math.min(ceiling, d.max ?? Infinity) : d.max;
  const min = floor ? Math.max(floor.value as number, d.min ?? -Infinity) : d.min;
  const unitKey = `settings.${d.key}.unit`;
  const unit = hasMessage(unitKey) ? t(unitKey) : '';
  const range =
    d.min !== undefined && d.max !== undefined ? t('settings.range', { min: formatNumber(d.min), max: formatNumber(d.max) }) : '';
  const bound =
    d.atMost && typeof ceiling === 'number' && ceiling < (d.max ?? Infinity)
      ? t('settings.atMostOf', { setting: settingLabel(d.atMost), value: formatNumber(ceiling) })
      : '';
  return (
    <span className="setting-number">
      <NumberField
        aria-label={settingLabel(d.key)}
        className={inherited ? 'inherited' : undefined}
        value={value}
        minValue={min}
        maxValue={max === Infinity ? undefined : max}
        step={d.step ?? 1}
        formatOptions={d.integer ? { maximumFractionDigits: 0, useGrouping: false } : { maximumFractionDigits: 3, useGrouping: false }}
        description={[range, bound].filter(Boolean).join(' · ') || undefined}
        disabledReason={disabledReason}
        onChange={(n) => {
          if (!Number.isFinite(n)) return;
          if (n !== value || inherited) onChange(n);
        }}
      />
      {unit && <span className="muted small setting-unit">{unit}</span>}
    </span>
  );
}

/** A list of strings: with offered values, a searchable list of them with
 * check boxes that also adds any other value typed; without, a field that
 * adds one. Every value is a removable chip. */
function ListEditor({
  d,
  value,
  disabledReason,
  onChange,
}: {
  d: SettingDef;
  value: string[];
  disabledReason?: DisabledReason;
  onChange(v: string[]): void;
}) {
  const [draft, setDraft] = useState('');
  const options = d.options ?? [];
  const off = disabledReason !== undefined;
  const add = (raw: string) => {
    const v = raw.trim();
    if (v && !value.includes(v)) onChange([...value, v]);
  };
  const others = value.filter((v) => !options.includes(v));
  return (
    <div className="list-editor">
      {options.length > 0 && (
        <Dropdown
          multiple
          items={[...options, ...others].map((o) => ({ value: o, label: o }))}
          value={value}
          disabledReason={disabledReason}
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
      <div className="ui-flow list-items">
        {value.map((v) => (
          <Tooltip key={v} content={v}>
            <span className="list-chip">
              <span className="ellipsis">{v}</span>
              {!off && (
                <IconButton
                  icon={X}
                  label={t('settings.list.remove', { item: v })}
                  onPress={() => onChange(value.filter((x) => x !== v))}
                />
              )}
            </span>
          </Tooltip>
        ))}
        {!off && !options.length && (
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
              type="button"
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
    <div className="setting-wide">
      <button type="button" onClick={() => void requestNotifyPermission({ force: true })}>
        {t('settings.notifications.permission.allow')}
      </button>
    </div>
  );
}
