// The scope selector (docs/features/52-ui-components.md): what a panel acts
// on (a machine, a workspace or a repository), in a fixed place of its
// header. A compact Dropdown paired with a one-click Lock/Follow toggle:
// - Follow mode: displays LocateFixed and tracks the active pane's target;
//   clicking the toggle locks to the currently followed target.
// - Locked mode: displays Lock with a highlighted border and stays fixed on
//   the chosen target; clicking the toggle returns to Follow mode.
// The wheel over the dropdown steps through its options (the Dropdown's), a
// tap opens them on touch screens. What the panel follows and what it is
// pinned to are its model's (workbench/panelScope.ts usePanelScope); the kit
// only draws them.
import { LocateFixed, Lock, LockOpen } from 'lucide-react';
import { t } from '../i18n/kit';
import type { DisabledReason } from './disabled';
import { Dropdown } from './Dropdown';
import { IconButton } from './IconButton';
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
  const isLocked = pinned !== undefined;
  const followedLabel = options.find((o) => o.value === followed)?.label ?? followed;
  const pinnedLabel = isLocked ? (options.find((o) => o.value === pinned)?.label ?? pinned) : undefined;
  const items: DropdownItem<string>[] = [
    { value: FOLLOW, label: t('ui.scope.follow'), description: followedLabel, icon: <LocateFixed /> },
    ...options,
  ];
  const tooltip = isLocked
    ? t('ui.scope.locked', { target: pinnedLabel ?? '' })
    : followedLabel
      ? t('ui.scope.following', { target: followedLabel })
      : t('ui.scope.follow');
  return (
    <span className="ui-scope-group" data-scope-mode={isLocked ? 'locked' : 'follow'}>
      <Dropdown<string>
        className={`ui-scope${isLocked ? ' ui-scope-locked' : ''}`}
        items={items}
        keepOrder
        value={pinned ?? FOLLOW}
        onChange={(v) => onChange(v === FOLLOW ? undefined : (v as V))}
        label={label}
        aria-label={label}
        tooltip={tooltip}
        disabledReason={disabledReason}
        display={
          isLocked
            ? { label: pinnedLabel ?? t('picker.none'), icon: <Lock /> }
            : { label: followedLabel ?? t('picker.none'), icon: <LocateFixed /> }
        }
      />
      <IconButton
        icon={isLocked ? Lock : LockOpen}
        label={isLocked ? t('ui.scope.unlock') : t('ui.scope.lock')}
        pressed={isLocked}
        disabledReason={disabledReason ?? (!isLocked && followed === undefined ? { text: t('picker.none') } : undefined)}
        data-scope-lock=""
        onPress={() => onChange(isLocked ? undefined : followed)}
      />
    </span>
  );
}
