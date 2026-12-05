// An on/off switch: the one control for a choice that applies at once.
// Check boxes are for choices a form or dialog applies later, and for
// picking several.
type Data = Record<`data-${string}`, string | undefined>;

export function Switch({
  checked,
  onChange,
  disabled,
  id,
  title,
  'aria-label': ariaLabel,
  'aria-describedby': describedBy,
  ...data
}: {
  checked: boolean;
  onChange(on: boolean): void;
  disabled?: boolean;
  id?: string;
  title?: string;
  'aria-label'?: string;
  'aria-describedby'?: string;
} & Data) {
  return (
    <button
      type="button"
      role="switch"
      {...data}
      id={id}
      className="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      aria-describedby={describedBy}
      title={title}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    />
  );
}
