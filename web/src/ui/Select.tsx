// One value of many (a setting's): the kit's Dropdown with its items in the
// order given, the one control for a choice whose options may grow, in
// place of native selects
// (docs/features/52-ui-components.md#choosing-a-control). The wheel over its
// button steps through its items while they are closed (Dropdown).
import { Dropdown } from './Dropdown';
import type { DisabledReason } from './disabled';
import type { DropdownItem } from './options';

export type SelectItem<V extends string = string> = DropdownItem<V>;

export function Select<V extends string>({
  items,
  value,
  onChange,
  disabled,
  disabledReason,
  inherited,
  placeholder,
  unbounded,
  className,
  'aria-label': ariaLabel,
}: {
  items: readonly SelectItem<V>[];
  value: V | undefined;
  onChange(v: V): void;
  disabled?: boolean;
  /** It cannot be changed now, and says why. */
  disabledReason?: DisabledReason;
  /** The value comes from elsewhere (see Segmented). */
  inherited?: boolean;
  /** Shown while no value is chosen. */
  placeholder?: string;
  /** Its options have no bound: the search field shows from the start (Dropdown). */
  unbounded?: boolean;
  className?: string;
  'aria-label'?: string;
}) {
  return (
    <Dropdown<V>
      items={items}
      value={value}
      disabled={disabled}
      disabledReason={disabledReason}
      inherited={inherited}
      keepOrder
      noneLabel={placeholder}
      unbounded={unbounded}
      label={ariaLabel}
      aria-label={ariaLabel}
      className={className}
      onChange={onChange}
    />
  );
}
