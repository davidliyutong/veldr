// A short label beside a title: a state, a kind, a count.
import type { ReactNode } from 'react';
import { toneOf, type Status, type Tone } from './status';

type Data = Record<`data-${string}`, string | undefined>;

export function Badge({
  tone = 'neutral',
  title,
  className,
  children,
  ...data
}: { tone?: Tone; title?: string; className?: string; children: ReactNode } & Data) {
  return (
    <span className={`ui-badge tone-${tone} ${className ?? ''}`.trim()} title={title} {...data}>
      {children}
    </span>
  );
}

/** A state's badge in the tone status.ts gives it. */
export function StatusBadge({
  status,
  title,
  className,
  children,
  ...data
}: { status: Status; title?: string; className?: string; children: ReactNode } & Data) {
  return (
    <span className={`ui-badge tone-${toneOf(status)} ${className ?? ''}`.trim()} data-status={status} title={title} {...data}>
      {children}
    </span>
  );
}

/** A state as a dot, for rows where a badge is too much. */
export function StatusDot({ status, title }: { status: Status; title?: string }) {
  return (
    <span
      className={`ui-dot tone-${toneOf(status)}`}
      data-status={status}
      title={title}
      aria-label={title}
      role={title ? 'img' : undefined}
    />
  );
}
