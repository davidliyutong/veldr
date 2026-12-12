// A few options side by side. As a radio group it picks a value; as tabs
// (Tabs) it switches what is shown below it. The wheel over either steps
// through its options (useWheelStep). One that cannot change now says why
// on each of its options (disabledReason).
import type { ReactNode } from 'react';
import { disabledTriggerProps, type DisabledReason } from './disabled';
import { Tooltip } from './Tooltip';
import { useWheelStep } from './useWheelStep';

type Data = Record<`data-${string}`, string | undefined>;

export interface SegmentOption<V extends string = string> {
  value: V;
  label: ReactNode;
  /** Its tooltip. */
  title?: string;
  disabled?: boolean;
}

/** One value of a few, all shown. inherited: the value comes from
 * elsewhere (a machine following the user's settings): drawn quieter, and
 * picking it still makes it this scope's own. */
export function Segmented<V extends string>({
  options,
  value,
  onChange,
  disabled,
  disabledReason,
  size,
  inherited,
  'aria-label': ariaLabel,
  ...data
}: {
  options: readonly SegmentOption<V>[];
  value: V | undefined;
  onChange(v: V): void;
  disabled?: boolean;
  /** It cannot change now, and why (each option's tooltip): aria-disabled. */
  disabledReason?: DisabledReason;
  size?: 'sm';
  inherited?: boolean;
  'aria-label'?: string;
} & Data) {
  const wheel = useWheelStep<V, HTMLDivElement>({ options, value, onChange, disabled: disabled || disabledReason !== undefined });
  return (
    <div
      {...data}
      ref={wheel}
      className={`segmented ${size ?? ''} ${inherited ? 'inherited' : ''}`}
      role="radiogroup"
      aria-label={ariaLabel}
      aria-disabled={disabledReason !== undefined || undefined}
    >
      {options.map((o) => (
        <Tooltip key={o.value} content={o.title} disabledReason={disabledReason}>
          <button
            type="button"
            role="radio"
            data-value={o.value}
            aria-checked={o.value === value}
            className={o.value === value ? 'on' : ''}
            disabled={disabled || o.disabled}
            onClick={() => onChange(o.value)}
            {...disabledTriggerProps(disabledReason)}
          >
            {o.label}
          </button>
        </Tooltip>
      ))}
    </div>
  );
}

export interface TabOption<V extends string = string> {
  value: V;
  label: ReactNode;
  /** A count or marker after the label. */
  badge?: ReactNode;
  /** Its tooltip. */
  title?: string;
  disabled?: boolean;
}

/** Switches the view below it: a tab list whose panels the caller draws
 * (TabPanel), in the same look as Segmented. */
export function Tabs<V extends string>({
  tabs,
  value,
  onChange,
  size,
  idBase,
  'aria-label': ariaLabel,
  ...data
}: {
  tabs: readonly TabOption<V>[];
  value: V;
  onChange(v: V): void;
  size?: 'sm';
  /** Ties each tab to its TabPanel. */
  idBase: string;
  'aria-label'?: string;
} & Data) {
  const usable = tabs.filter((x) => !x.disabled);
  const wheel = useWheelStep<V, HTMLDivElement>({ options: tabs, value, onChange });
  return (
    <div {...data} ref={wheel} className={`segmented tabs ${size ?? ''}`} role="tablist" aria-label={ariaLabel}>
      {tabs.map((tab) => (
        <Tooltip key={tab.value} content={tab.title}>
          <button
            type="button"
            role="tab"
            id={`${idBase}-tab-${tab.value}`}
            aria-controls={`${idBase}-panel-${tab.value}`}
            aria-selected={tab.value === value}
            tabIndex={tab.value === value ? 0 : -1}
            data-value={tab.value}
            className={tab.value === value ? 'on' : ''}
            disabled={tab.disabled}
            onClick={() => onChange(tab.value)}
            onKeyDown={(e) => {
              if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
              e.preventDefault();
              const i = usable.findIndex((x) => x.value === value);
              const next = usable[(i + (e.key === 'ArrowRight' ? 1 : usable.length - 1)) % usable.length];
              if (!next) return;
              onChange(next.value);
              (e.currentTarget.parentElement?.querySelector(`[data-value="${CSS.escape(next.value)}"]`) as HTMLElement | null)?.focus();
            }}
          >
            {tab.label}
            {tab.badge !== undefined && <span className="tab-badge">{tab.badge}</span>}
          </button>
        </Tooltip>
      ))}
    </div>
  );
}

/** The panel a tab of Tabs shows. */
export function TabPanel({ idBase, value, children }: { idBase: string; value: string; children: ReactNode }) {
  return (
    <div role="tabpanel" id={`${idBase}-panel-${value}`} aria-labelledby={`${idBase}-tab-${value}`} className="tab-panel">
      {children}
    </div>
  );
}
