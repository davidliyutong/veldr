// A titled part of a page (a settings page's group, a panel's section):
// one heading level and one place for its actions, everywhere.
import type { ReactNode } from 'react';

export function Section({
  title,
  description,
  actions,
  children,
  className,
  ...data
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
  className?: string;
} & Record<`data-${string}`, string | undefined>) {
  return (
    <section className={`ui-section ${className ?? ''}`.trim()} {...data}>
      <div className="ui-section-head">
        <h3 className="ui-section-title">{title}</h3>
        {actions && <div className="ui-section-actions">{actions}</div>}
      </div>
      {description && <p className="ui-section-desc">{description}</p>}
      {children}
    </section>
  );
}
