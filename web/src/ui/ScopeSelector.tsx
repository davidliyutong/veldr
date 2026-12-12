// The scope selector (docs/features/52-ui-components.md): what a panel acts
// on (a machine, a workspace or a repository), in a fixed place of its
// header. A compact Dropdown: its first option follows the pane (the panel's
// own pane when it is one, else the focused one) and shows what that is now;
// the others pin the panel to one. The wheel over it steps through them (the
// Dropdown's), a tap opens them on touch screens. What the panel follows and
// what it is pinned to are its model's (state/panelScope.ts usePanelScope);
// the kit only draws them.
import { LocateFixed } from 'lucide-react';
import { t } from '../i18n/kit';
import type { DisabledReason } from './disabled';
import { Dropdown } from './Dropdown';
import type { DropdownItem } from './options';

/** The value of the option that follows the pane (no machine's id, no
 * workspace's, no absolute path). */
export const FOLLOW = ':follow';

export interface ScopeSelectorProps<V extends string> {
  /** What it may be pinned to: the machines, workspaces or repositories. */
  options: readonly DropdownItem<V>[];
  /** What it is pinned to; none while it follows. */
  pinned: V | undefined;
  /** What following acts on now, shown while it follows. */
  followed: V | undefined;
  /** Pinned to one, or (undefined) following again. */
  onChange(pinned: V | undefined): void;
  /** What it chooses ("Machine"): its accessible name. */
  label: string;
  disabledReason?: DisabledReason;
}

export function ScopeSelector<V extends string>({ options, pinned, followed, onChange, label, disabledReason }: ScopeSelectorProps<V>) {
  const followedLabel = options.find((o) => o.value === followed)?.label ?? followed;
  const items: DropdownItem<string>[] = [
    { value: FOLLOW, label: t('ui.scope.follow'), description: followedLabel, icon: <LocateFixed /> },
    ...options,
  ];
  return (
    <Dropdown<string>
      className="ui-scope"
      items={items}
      keepOrder
      value={pinned ?? FOLLOW}
      onChange={(v) => onChange(v === FOLLOW ? undefined : (v as V))}
      label={label}
      aria-label={label}
      disabledReason={disabledReason}
      // Following: what it follows now, marked as followed.
      display={pinned === undefined ? { label: followedLabel ?? t('picker.none'), icon: <LocateFixed /> } : undefined}
    />
  );
}
