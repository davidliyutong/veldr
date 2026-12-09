// One value of many: a searchable dropdown (Picker), the one control for a
// choice too long to show side by side, in place of native selects.
import { Picker, type PickerItem } from '../components/Picker';

export type SelectItem<V extends string = string> = PickerItem<V>;

export function Select<V extends string>({
  items,
  value,
  onChange,
  disabled,
  inherited,
  placeholder,
  className,
  'aria-label': ariaLabel,
}: {
  items: readonly SelectItem<V>[];
  value: V | undefined;
  onChange(v: V): void;
  disabled?: boolean;
  /** The value comes from elsewhere (see Segmented). */
  inherited?: boolean;
  /** Shown while no value is chosen. */
  placeholder?: string;
  className?: string;
  'aria-label'?: string;
}) {
  return (
    <Picker<V>
      items={items}
      value={value}
      disabled={disabled}
      keepOrder
      noneLabel={placeholder}
      label={ariaLabel}
      aria-label={ariaLabel}
      className={`${inherited ? 'inherited' : ''} ${className ?? ''}`.trim()}
      onChange={onChange}
    />
  );
}
