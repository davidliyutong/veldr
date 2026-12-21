// A boxed group of related content (a machine's host, a model).
import type { ReactNode } from 'react';

export function Card({
  className,
  children,
  ...data
}: { className?: string; children: ReactNode } & Record<`data-${string}`, string | undefined>) {
  return (
    <div className={`ui-card ${className ?? ''}`.trim()} {...data}>
      {children}
    </div>
  );
}
