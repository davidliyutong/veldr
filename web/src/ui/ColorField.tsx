// A color (docs/features/52-ui-components.md#choosing-a-control): a button
// showing the color and its hex value that opens a popover with a
// saturation-and-brightness area, a hue slider and the hex field, in place of
// the browser's <input type="color">, whose picker is the system's (in the
// system's language, drawn by none of the tokens) and which says nothing when
// it cannot be changed.
//
// The area, the slider and the field are React Aria's color hooks
// (useColorArea, useColorSlider, useColorField), which give them their
// keys (the arrows step, Page Up and Down step further, Home and End go to
// the ends) and their names. A change applies when it is done: a drag
// ends, a key steps, the field commits (Enter, or leaving it); onChange
// gets "#rrggbb" in lower case, the form settings keep.
import { useCallback, useRef, useState, type ReactElement } from 'react';
import { useColorArea, useColorField, useColorSlider, useLocale } from 'react-aria';
import { parseColor, useColorAreaState, useColorFieldState, useColorSliderState, type Color } from 'react-stately';
import { t } from '../i18n/kit';
import { disabledTriggerProps, type DisabledReason } from './disabled';
import { Popover, usePopoverTrigger } from './Popover';
import { Tooltip } from './Tooltip';

type Data = { [key: `data-${string}`]: string | undefined };

export interface ColorFieldProps extends Data {
  /** "#rrggbb". */
  value: string;
  /** A color chosen, as "#rrggbb" in lower case. */
  onChange(value: string): void;
  /** Its accessible name: what the color is of. */
  'aria-label': string;
  /** It cannot be changed now, and why (its hint): it opens nothing. */
  disabledReason?: DisabledReason;
  /** The value comes from elsewhere (a machine following the user's
   * settings): drawn quieter, as the kit's other controls. */
  inherited?: boolean;
  /** Whether the hex value shows beside the swatch (default true); a grid
   * of swatches shows the swatch alone. */
  showValue?: boolean;
  className?: string;
}

/** value as "#rrggbb" in lower case; black for one that is not a color. */
export function hexColor(value: string): string {
  try {
    return parseColor(value).toString('hex').toLowerCase();
  } catch {
    return '#000000';
  }
}

export function ColorField({
  value,
  onChange,
  'aria-label': label,
  disabledReason,
  inherited,
  showValue = true,
  className,
  ...data
}: ColorFieldProps): ReactElement {
  const trigger = usePopoverTrigger<HTMLButtonElement>();
  const hex = hexColor(value);
  const { ref, ...triggerProps } = trigger.triggerProps;
  const setButton = useCallback(
    (el: HTMLButtonElement | null) => {
      ref.current = el;
    },
    [ref],
  );
  const commit = (next: string) => {
    if (next !== hex) onChange(next);
  };
  return (
    <>
      <Tooltip disabledReason={disabledReason}>
        <button
          {...data}
          ref={setButton}
          type="button"
          className={['ui-color-field', inherited && 'inherited', className].filter(Boolean).join(' ')}
          aria-label={t('ui.color.label', { name: label, value: hex })}
          {...triggerProps}
          {...disabledTriggerProps(disabledReason)}
        >
          <span className="ui-color-swatch" style={{ background: hex }} aria-hidden />
          {showValue && <span className="ui-color-hex">{hex}</span>}
        </button>
      </Tooltip>
      <Popover {...trigger.popoverProps} label={label} className="ui-color-popover">
        <ColorPicker value={hex} label={label} onChange={commit} />
      </Popover>
    </>
  );
}

const asHex = (c: Color) => c.toString('hex').toLowerCase();

/** The popover's content: the area, the hue and the hex field, on one
 * color while it is being changed. */
function ColorPicker({ value, label, onChange }: { value: string; label: string; onChange(hex: string): void }) {
  const { locale } = useLocale();
  // Kept in HSB while it changes, so a grey keeps its hue.
  const [color, setColor] = useState<Color>(() => parseColor(value).toFormat('hsb'));
  const areaRef = useRef<HTMLDivElement>(null);
  const xRef = useRef<HTMLInputElement>(null);
  const yRef = useRef<HTMLInputElement>(null);
  const area = useColorAreaState({
    value: color,
    xChannel: 'saturation',
    yChannel: 'brightness',
    onChange: setColor,
    onChangeEnd: (c) => onChange(asHex(c)),
  });
  const { colorAreaProps, thumbProps, xInputProps, yInputProps } = useColorArea(
    {
      xChannel: 'saturation',
      yChannel: 'brightness',
      'aria-label': t('ui.color.area', { name: label }),
      containerRef: areaRef,
      inputXRef: xRef,
      inputYRef: yRef,
    },
    area,
  );
  const trackRef = useRef<HTMLDivElement>(null);
  const hueRef = useRef<HTMLInputElement>(null);
  const hue = useColorSliderState({
    value: color,
    channel: 'hue',
    locale,
    onChange: setColor,
    onChangeEnd: (c) => onChange(asHex(c)),
  });
  const slider = useColorSlider({ channel: 'hue', trackRef, inputRef: hueRef, 'aria-label': t('ui.color.hue') }, hue);
  const fieldRef = useRef<HTMLInputElement>(null);
  const field = useColorFieldState({
    value: color,
    onChange: (c) => {
      if (!c) return;
      setColor(c.toFormat('hsb'));
      onChange(asHex(c));
    },
  });
  const { inputProps } = useColorField({ 'aria-label': t('ui.color.hex', { name: label }) }, field, fieldRef);
  return (
    <div className="ui-color-picker">
      <div {...colorAreaProps} ref={areaRef} className="ui-color-area" data-color-area="">
        <div {...thumbProps} className="ui-color-thumb">
          <input {...xInputProps} ref={xRef} />
          <input {...yInputProps} ref={yRef} />
        </div>
      </div>
      <div {...slider.trackProps} ref={trackRef} className="ui-color-hue" data-color-hue="">
        <div {...slider.thumbProps} className="ui-color-thumb">
          <input {...slider.inputProps} ref={hueRef} />
        </div>
      </div>
      <input {...inputProps} ref={fieldRef} className="ui-color-input" spellCheck={false} data-color-hex="" />
    </div>
  );
}
