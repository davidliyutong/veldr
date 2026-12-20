// A short label beside a title: a state, a kind, a count.
import type { ReactNode } from 'react';
import { toneOf, type Status, type Tone } from './status';
import { Tooltip } from './Tooltip';

type Data = Record<`data-${string}`, string | undefined>;

export function Badge({
  tone = 'neutral',
  title,
  className,
  children,
  ...data
}: { tone?: Tone; title?: string; className?: string; children: ReactNode } & Data) {
  return (
    <Tooltip content={title}>
      <span className={`ui-badge tone-${tone} ${className ?? ''}`.trim()} {...data}>
        {children}
      </span>
    </Tooltip>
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
    <Tooltip content={title}>
      <span className={`ui-badge tone-${toneOf(status)} ${className ?? ''}`.trim()} data-status={status} {...data}>
        {children}
      </span>
    </Tooltip>
  );
}

export function ColorDot({ color, className }: { color?: string; className?: string }) {
  return <span className={className ? 'ui-dot ' + className : 'ui-dot'} style={{ backgroundColor: color }} aria-hidden />;
}

/** A state as a dot, for rows where a badge is too much. */
export function StatusDot({ status, title }: { status: Status; title?: string }) {
  return (
    <Tooltip content={title}>
      <span className={`ui-dot tone-${toneOf(status)}`} data-status={status} aria-label={title} role={title ? 'img' : undefined} />
    </Tooltip>
  );
}

/** A state as a dot paired with visible words, never a color alone. */
export function StatusText({ status, className, children, ...data }: { status: Status; className?: string; children: ReactNode } & Data) {
  return (
    <span className={className ? `ui-status-text ${className}` : 'ui-status-text'} data-status={status} {...data}>
      <StatusDot status={status} />
      <span>{children}</span>
    </span>
  );
}
