import { useWindow } from '../window';
// A button that acts only when held: for an action started with the
// pointer that ends several things or a running program at once
// (docs/features/52-ui-components.md, the guards). It fills while it is
// held (`ms`) and acts when full; letting go earlier does nothing and shows
// the hint ("Hold to close 7 tabs"). A held Space or Enter counts the same.
// A click that no press came before (a screen reader's, a switch control's)
// cannot be held: it calls `onFallback` (ask in a dialog there), and
// without one shows the hint. One that cannot act now says why
// (disabledReason, as every kit control): it stays focusable and hoverable,
// its hint naming the reason, and starts no hold.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { disabledTriggerProps, type DisabledReason } from './disabled';
import { Tooltip } from './Tooltip';

type Data = Record<`data-${string}`, string | undefined>;

/** How long a hold takes when the caller names no time, the menu's too. */
export const HOLD_MS = 700;

/** How long the hint stays after a press let go too early. */
const HINT_MS = 2500;

export function HoldButton({
  hint,
  ms = HOLD_MS,
  onConfirm,
  onFallback,
  danger = false,
  disabled: off = false,
  disabledReason,
  className,
  label,
  children,
  ...data
}: {
  /** What a short press says: how to act and what it does. */
  hint: string;
  ms?: number;
  onConfirm(): void;
  /** For a click that cannot be held (assistive technology). */
  onFallback?(): void;
  danger?: boolean;
  /** It cannot act, and nothing need say why (prefer disabledReason). */
  disabled?: boolean;
  /** It cannot act now: aria-disabled, and the reason in its hint. */
  disabledReason?: DisabledReason;
  className?: string;
  /** Its accessible name when its content is an icon. */
  label?: string;
  children?: ReactNode;
} & Data) {
  const window = useWindow();

  const [holding, setHolding] = useState(false);
  const [hinting, setHinting] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  const hintTimer = useRef<number | undefined>(undefined);
  // A press (pointer or key) began: the click that follows it is its own.
  const pressed = useRef(false);
  const confirm = useRef(onConfirm);
  confirm.current = onConfirm;
  const disabled = off || disabledReason !== undefined;

  useEffect(
    () => () => {
      window.clearTimeout(timer.current);
      window.clearTimeout(hintTimer.current);
    },
    [],
  );

  const showHint = () => {
    setHinting(true);
    window.clearTimeout(hintTimer.current);
    hintTimer.current = window.setTimeout(() => setHinting(false), HINT_MS);
  };

  const start = () => {
    if (disabled || timer.current !== undefined) return;
    pressed.current = true;
    setHinting(false);
    setHolding(true);
    timer.current = window.setTimeout(() => {
      timer.current = undefined;
      setHolding(false);
      confirm.current();
    }, ms);
  };

  /** Ends a hold that is not full yet; `early` when the user let go. */
  const stop = (early: boolean) => {
    if (timer.current === undefined) return;
    window.clearTimeout(timer.current);
    timer.current = undefined;
    setHolding(false);
    if (early) showHint();
  };

  const isKey = (e: React.KeyboardEvent) => e.key === ' ' || e.key === 'Enter';

  // A hold that cannot act ends (its reason came while it was held).
  useEffect(() => {
    if (!disabled || timer.current === undefined) return;
    window.clearTimeout(timer.current);
    timer.current = undefined;
    setHolding(false);
  }, [disabled]);

  return (
    <Tooltip content={hint} disabledReason={disabledReason}>
      <button
        type="button"
        className={['ui-hold', danger && 'danger', className].filter(Boolean).join(' ')}
        disabled={off && disabledReason === undefined}
        aria-label={label}
        data-holding={holding || undefined}
        style={{ ['--hold-ms' as string]: `${ms}ms` }}
        {...data}
        onPointerDown={(e) => {
          if (e.button === 0) start();
        }}
        onPointerUp={() => stop(true)}
        onPointerLeave={() => stop(true)}
        onPointerCancel={() => stop(false)}
        onBlur={() => stop(false)}
        onKeyDown={(e) => {
          if (!isKey(e)) return;
          // The key's own click would come without a hold.
          e.preventDefault();
          if (!e.repeat) start();
        }}
        onKeyUp={(e) => {
          if (!isKey(e)) return;
          e.preventDefault();
          stop(true);
          pressed.current = false;
        }}
        onClick={() => {
          if (pressed.current) {
            pressed.current = false;
            return;
          }
          if (disabled) return;
          if (onFallback) onFallback();
          else showHint();
        }}
        {...disabledTriggerProps(disabledReason)}
      >
        {children}
        {hinting && (
          <span className="ui-hold-hint" role="status">
            {hint}
          </span>
        )}
      </button>
    </Tooltip>
  );
}
