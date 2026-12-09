// A few options side by side. As a radio group it picks a value; as tabs
// (Tabs) it switches what is shown below it.
import type { ReactNode } from 'react';

type Data = Record<`data-${string}`, string | undefined>;

export interface SegmentOption<V extends string = string> {
  value: V;
  label: ReactNode;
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
  size,
  inherited,
  'aria-label': ariaLabel,
  ...data
}: {
  options: readonly SegmentOption<V>[];
  value: V | undefined;
  onChange(v: V): void;
  disabled?: boolean;
  size?: 'sm';
  inherited?: boolean;
  'aria-label'?: string;
} & Data) {
  return (
    <div {...data} className={`segmented ${size ?? ''} ${inherited ? 'inherited' : ''}`} role="radiogroup" aria-label={ariaLabel}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          data-value={o.value}
          aria-checked={o.value === value}
          className={o.value === value ? 'on' : ''}
          title={o.title}
          disabled={disabled || o.disabled}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export interface TabOption<V extends string = string> {
  value: V;
  label: ReactNode;
  /** A count or marker after the label. */
  badge?: ReactNode;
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
  return (
    <div {...data} className={`segmented tabs ${size ?? ''}`} role="tablist" aria-label={ariaLabel}>
      {tabs.map((tab) => (
        <button
          key={tab.value}
          type="button"
          role="tab"
          id={`${idBase}-tab-${tab.value}`}
          aria-controls={`${idBase}-panel-${tab.value}`}
          aria-selected={tab.value === value}
          tabIndex={tab.value === value ? 0 : -1}
          data-value={tab.value}
          className={tab.value === value ? 'on' : ''}
          title={tab.title}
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
