// The chat's options as the kit's dropdowns (ui/Dropdown.tsx: its keys,
// search, focus return and the overlay stack): the permission mode and any
// other option an agent offers (ConfigSelect); and the `+` button of the
// field, whose menu is the kit's (attach files or images, the Markdown
// preview).
import { useRef, useState, type RefObject } from 'react';
import { Eye, ImagePlus, Paperclip, Pencil, Plus } from 'lucide-react';
import { openMenuAt, useMenu, type MenuEntry } from '@workspace/ui/contextMenu';
import { t } from '@workspace/session-i18n';
import { Dropdown } from '@workspace/ui/Dropdown';
import type { DisabledReason } from '@workspace/ui/disabled';
import { IconButton } from '@workspace/ui/IconButton';
import type { DropdownItem } from '@workspace/ui/options';
import type { ConfigOption, ConfigValue } from '@workspace/conversation/model';

/** A mode's name in the UI's one vocabulary of permission modes (the
 * settings use the same words) when it is one of the host's. */
export function modeName(v: ConfigValue): string {
  switch (v.value) {
    case 'default':
    case 'acceptEdits':
    case 'plan':
    case 'auto':
    case 'full':
      return t(`vocab.chat.mode.${v.value}`);
    case 'accept-edits':
    case 'accept_edits':
      return t('vocab.chat.mode.acceptEdits');
    case 'bypassPermissions':
    case 'full-access':
    case 'full_access':
      return t('vocab.chat.mode.full');
    default:
      return v.name;
  }
}

/** An effort level's display name: clarifies ambiguous provider labels such
 * as Antigravity's "Extra" for value "xhigh" while keeping clear names intact. */
export function effortName(v: ConfigValue): string {
  if (v.value === 'xhigh' && (!v.name || v.name.toLowerCase() === 'extra' || v.name === 'xhigh')) return 'XHigh';
  return v.name;
}

/** Why the values that give an agent full access (ConfigValue.full) are
 * not offered: the machine's settings do not allow it, or the view is
 * read-only. */
export type FullBlocked = 'off' | 'viewOnly' | undefined;

/** An option of the chat (the permission mode, or one an agent offers
 * without a selector of its own) as the kit's dropdown: each value with
 * its description as a second line; a value that gives full access, while
 * the machine does not allow it, says so and cannot be chosen. The value
 * chosen shows at once and the control waits until the host took it. */
export function ConfigSelect({
  option,
  label,
  nameOf,
  disabled,
  fullBlocked,
  onSet,
  wheel = true,
  group,
  hint: about,
}: {
  option: ConfigOption;
  label: string;
  nameOf?: (v: ConfigValue) => string;
  /** A header over the values (what they apply to: this session). */
  group?: string;
  /** What the option is, in place of the agent's description. */
  hint?: string;
  /** The page only views: nothing is chosen. */
  disabled: boolean;
  fullBlocked: FullBlocked;
  onSet: (id: string, value: string) => Promise<void>;
  /** Whether the wheel steps through the values (not the permission mode:
   * a stray wheel must not change what an agent may do). */
  wheel?: boolean;
}) {
  /** The value asked for until the host took it. */
  const [asked, setAsked] = useState<string | undefined>(undefined);
  const value = asked ?? option.currentValue;
  const values = option.options.some((o) => o.value === value) ? option.options : [{ value, name: value }, ...option.options];
  const blocked = (v: ConfigValue) => !!fullBlocked && v.full === true;
  const nameOfValue = (v: ConfigValue) => (nameOf ? nameOf(v) : v.name);
  const items: DropdownItem[] = values.map((v) => ({
    value: v.value,
    label: nameOfValue(v),
    detail: v.description,
    group,
    disabledReason: blocked(v) ? (fullBlocked === 'viewOnly' ? 'viewOnly' : { text: t('conversation.config.fullOffHint') }) : undefined,
  }));
  const current = values.find((v) => v.value === value);
  // The value in force that the machine does not allow says so.
  const display =
    current && blocked(current)
      ? {
          label: t(fullBlocked === 'viewOnly' ? 'conversation.config.fullViewOnly' : 'conversation.config.fullOff', {
            name: nameOfValue(current),
          }),
        }
      : undefined;
  const description = about ?? option.description;
  let hint = description ? `${label}: ${description}` : label;
  if (fullBlocked === 'off' && values.some(blocked)) hint += `\n${t('conversation.config.fullOffHint')}`;
  const choose = (next: string) => {
    if (next === value) return;
    setAsked(next);
    onSet(option.id, next).finally(() => setAsked(undefined));
  };
  return (
    <Dropdown
      className="conv-select"
      items={items}
      value={value}
      onChange={choose}
      display={display}
      aria-label={label}
      label={label}
      tooltip={hint}
      wheel={wheel}
      // Waiting for the host it keeps the keyboard (not disabled, which
      // would drop it), and says why it cannot change now.
      disabledReason={disabled ? 'viewOnly' : asked !== undefined ? 'running' : undefined}
      data-config={option.category}
      data-value={value}
    />
  );
}

/** `+` button inside the left of the composer's field: the kit's menu of
 * attaching the workspace's files or images and the Markdown preview. */
export function PlusMenu({
  buttonRef,
  canBrowseFiles,
  canImages,
  preview,
  modLabel,
  disabledReason,
  onPickFiles,
  onPickImages,
  onTogglePreview,
}: {
  buttonRef: RefObject<HTMLButtonElement | null>;
  canBrowseFiles: boolean;
  canImages: boolean;
  preview: boolean;
  modLabel: string;
  /** Why it cannot be used now (view only, a message being sent). */
  disabledReason?: DisabledReason;
  onPickFiles(): void;
  onPickImages(): void;
  onTogglePreview(): void;
}) {
  const own = useRef<HTMLButtonElement | null>(null);
  const open = useMenu((s) => !!s.menu && !!own.current && s.menu.trigger === own.current);
  const entries = (): MenuEntry[] => [
    ...(canBrowseFiles ? [{ label: t('conversation.attach.filesItem'), icon: <Paperclip />, run: onPickFiles }] : []),
    ...(canImages ? [{ label: t('conversation.attach.imagesItem'), icon: <ImagePlus />, run: onPickImages }] : []),
    'sep' as const,
    {
      label: preview ? t('conversation.markdown.edit') : t('conversation.markdown.preview'),
      icon: preview ? <Pencil /> : <Eye />,
      hint: `${modLabel}⇧P`,
      run: onTogglePreview,
    },
  ];
  return (
    <IconButton
      ref={(el) => {
        own.current = el;
        buttonRef.current = el;
      }}
      icon={Plus}
      label={t('conversation.attach.menu')}
      hasPopup="menu"
      expanded={open}
      disabledReason={disabledReason}
      data-plus=""
      onPress={() => own.current && openMenuAt(own.current, entries())}
    />
  );
}
