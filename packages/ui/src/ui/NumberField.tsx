// A number with steppers (docs/features/52-ui-components.md): React Aria's
// number field (useNumberField) in the kit's look. Typing takes only what can
// make a number in the UI's language; leaving the field (or Enter) commits
// it, clamped to min and max and snapped to the step; the arrow keys step,
// Page Up and Down by ten steps, Home and End go to min and max; the steppers
// repeat while held.
//
// The wheel steps it while the pointer rests on it, as it steps the kit's
// other closed choices (useWheelStep: a stroke's first stretch is a step,
// momentum is not, only a vertical wheel, never with a modifier, and as the
// user's setting says): up is more, down is less, and it stops at min and
// max. React Aria's own wheel, which steps only while the field has the
// keyboard, is off.
import { useRef, type ReactElement } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { mergeProps, useButton, useLocale, useNumberField, type AriaButtonProps } from 'react-aria';
import { useNumberFieldState } from 'react-stately';
import { disabledTriggerProps, type DisabledReason } from './disabled';
import { Tooltip } from './Tooltip';
import { useWheelStep } from './useWheelStep';

export interface NumberFieldProps {
  /** Its label, drawn above it; else name it with aria-label. */
  label?: string;
  'aria-label'?: string;
  value?: number;
  defaultValue?: number;
  /** The number committed (NaN when the field was emptied). */
  onChange?(value: number): void;
  minValue?: number;
  maxValue?: number;
  /** 1 by default. */
  step?: number;
  formatOptions?: Intl.NumberFormatOptions;
  /** What is wrong with it (aria-invalid, the message under it). */
  errorMessage?: string;
  /** A line under it that says more. */
  description?: string;
  /** It cannot be changed now, and why (in its hint). */
  disabledReason?: DisabledReason;
  /** Out of range on commit: clamped (default), or kept and marked invalid. */
  commitBehavior?: 'snap' | 'validate';
  /** Whether the steppers are drawn (default true). */
  steppers?: boolean;
  name?: string;
  id?: string;
  autoFocus?: boolean;
  className?: string;
}

/** Wheel steps: up is more, down is less (the options in the wheel's order). */
type Step = 'more' | 'here' | 'less';

/** A number field (see the header). */
export function NumberField(props: NumberFieldProps): ReactElement {
  const { label, errorMessage, description, disabledReason, steppers = true, className } = props;
  const { locale } = useLocale();
  const disabled = !!disabledReason;
  const aria = {
    label,
    'aria-label': props['aria-label'],
    value: props.value,
    defaultValue: props.defaultValue,
    onChange: props.onChange,
    minValue: props.minValue,
    maxValue: props.maxValue,
    step: props.step,
    formatOptions: props.formatOptions,
    commitBehavior: props.commitBehavior,
    isReadOnly: disabled,
    isInvalid: !!errorMessage || undefined,
    errorMessage,
    description,
    name: props.name,
    id: props.id,
    autoFocus: props.autoFocus,
    isWheelDisabled: true,
    validationBehavior: 'aria' as const,
  };
  const state = useNumberFieldState({ ...aria, locale });
  const input = useRef<HTMLInputElement>(null);
  const { labelProps, groupProps, inputProps, incrementButtonProps, decrementButtonProps, errorMessageProps, descriptionProps, isInvalid } =
    useNumberField(aria, state, input);

  const wheel = useWheelStep<Step, HTMLDivElement>({
    options: [{ value: 'more', disabled: !state.canIncrement }, { value: 'here' }, { value: 'less', disabled: !state.canDecrement }],
    value: 'here',
    onChange: (s) => {
      if (s === 'more') state.increment();
      else if (s === 'less') state.decrement();
    },
    disabled,
  });

  return (
    <div className={`ui-number-field ${className ?? ''}`.trim()} data-invalid={isInvalid || undefined}>
      {label && (
        <label {...labelProps} className="ui-field-label">
          {label}
        </label>
      )}
      <Tooltip content={disabledReason ? (label ?? props['aria-label']) : undefined} disabledReason={disabledReason}>
        <div {...groupProps} ref={wheel} className="ui-number-group" aria-disabled={disabled || undefined}>
          <input {...inputProps} ref={input} className="ui-number-input" {...(disabled ? { 'aria-disabled': true } : {})} />
          {steppers && (
            <div className="ui-number-steppers">
              <Stepper aria={incrementButtonProps} icon={<ChevronUp aria-hidden />} disabledReason={disabledReason} />
              <Stepper aria={decrementButtonProps} icon={<ChevronDown aria-hidden />} disabledReason={disabledReason} />
            </div>
          )}
        </div>
      </Tooltip>
      {description && !isInvalid && (
        <div {...descriptionProps} className="ui-field-description">
          {description}
        </div>
      )}
      {isInvalid && errorMessage && (
        <div {...errorMessageProps} className="ui-field-message">
          {errorMessage}
        </div>
      )}
    </div>
  );
}

/** A stepper: React Aria's button (it repeats while held), out of the tab
 * order (the arrow keys step). */
function Stepper({ aria, icon, disabledReason }: { aria: AriaButtonProps; icon: ReactElement; disabledReason?: DisabledReason }) {
  const ref = useRef<HTMLButtonElement>(null);
  const { buttonProps } = useButton({ ...aria, isDisabled: aria.isDisabled || !!disabledReason }, ref);
  return (
    <button
      {...mergeProps(buttonProps, disabledReason ? disabledTriggerProps(disabledReason) : {})}
      ref={ref}
      type="button"
      className="ui-number-step"
    >
      {icon}
    </button>
  );
}
