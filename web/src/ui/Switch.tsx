// An on/off switch: the one control for a choice that applies at once.
// Check boxes are for choices a form or dialog applies later, and for
// picking several. One that cannot change now says why (disabledReason).
import { disabledTriggerProps, type DisabledReason } from './disabled';
import { Tooltip } from './Tooltip';

type Data = Record<`data-${string}`, string | undefined>;

export function Switch({
  checked,
  onChange,
  disabled,
  disabledReason,
  id,
  title,
  'aria-label': ariaLabel,
  'aria-describedby': describedBy,
  ...data
}: {
  checked: boolean;
  onChange(on: boolean): void;
  disabled?: boolean;
  /** It cannot change now, and why (its tooltip): aria-disabled. */
  disabledReason?: DisabledReason;
  id?: string;
  /** Its tooltip. */
  title?: string;
  'aria-label'?: string;
  'aria-describedby'?: string;
} & Data) {
  return (
    <Tooltip content={title} disabledReason={disabledReason}>
      <button
        type="button"
        role="switch"
        {...data}
        id={id}
        className="switch"
        aria-checked={checked}
        aria-label={ariaLabel}
        aria-describedby={describedBy}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        {...disabledTriggerProps(disabledReason)}
      />
    </Tooltip>
  );
}
