// What a list, page or panel shows instead of its content: nothing yet,
// still loading, or failed (with what to do about it). An empty place says
// the next step on its button ("Add a Variable", not "Add"), the one
// primary button of the place (a button with text and the accent appears
// only in an empty state); a second, quieter one may follow.
import { isValidElement, useSyncExternalStore, type ComponentType, type ReactNode } from 'react';
import { AlertTriangle } from 'lucide-react';
import { t } from '../i18n/kit';
import { Spinner } from './Spinner';

type Data = { [key: `data-${string}`]: string | number | boolean | undefined };

/** A button of an empty or failed state: its label names the next step. */
export interface StateAction extends Data {
  label: string;
  onPress(): void;
}

const isAction = (a: unknown): a is StateAction =>
  typeof a === 'object' && a !== null && !isValidElement(a) && 'label' in a && 'onPress' in a;

function ActionButton({ action, primary, small }: { action: StateAction; primary?: boolean; small?: boolean }) {
  const { label, onPress, ...data } = action;
  const look = [small && 'sm', primary ? 'primary' : 'ghost'].filter(Boolean).join(' ');
  return (
    <button type="button" {...data} className={look} onClick={onPress}>
      {label}
    </button>
  );
}

/** Nothing to show: a line, and what to do about it: `action` (the next
 * step, drawn as the primary button; or an element of the caller's), and
 * `secondary` beside it. */
export function EmptyState({
  icon,
  title,
  children,
  action,
  secondary,
}: {
  icon?: ReactNode;
  /** A first line, stronger than the rest. */
  title?: string;
  children?: ReactNode;
  action?: ReactNode | StateAction;
  secondary?: StateAction;
}) {
  const buttons = isAction(action) || secondary;
  return (
    <div className="empty-note">
      {icon}
      {title && <strong className="ui-empty-title">{title}</strong>}
      {children !== undefined && children !== null && <div>{children}</div>}
      {buttons ? (
        <div className="ui-empty-actions">
          {isAction(action) && <ActionButton action={action} primary />}
          {!isAction(action) && action}
          {secondary && <ActionButton action={secondary} />}
        </div>
      ) : (
        action
      )}
    </div>
  );
}

/** Still loading: a spinner and what is loading. */
export function LoadingState({ children }: { children?: ReactNode }) {
  return (
    <div className="ui-loading" role="status">
      <Spinner />
      <span>{children ?? t('ui.loading')}</span>
    </div>
  );
}

/** Failed: why, and a way to try again (onRetry: Try Again, or
 * retryLabel), with another way out beside it (`action`). */
export function ErrorState({
  children,
  onRetry,
  retryLabel,
  action,
}: {
  children: ReactNode;
  onRetry?: () => void;
  retryLabel?: string;
  action?: StateAction;
}) {
  return (
    <div className="callout error ui-error" role="alert">
      <AlertTriangle />
      <div className="ui-error-body">{children}</div>
      {(onRetry || action) && (
        <div className="ui-error-actions">
          {action && <ActionButton action={action} small />}
          {onRetry && (
            <button type="button" className="sm" data-action="retry" onClick={onRetry}>
              {retryLabel ?? t('ui.retry')}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** Load code only after a view mounts. Share the in-flight import and
 * successful component, never the props of the page that requested it.
 * Only a load failure is retryable here. Render failures belong to the
 * application, and retrying must never replay an action. */
export function deferredView<P extends object>(load: () => Promise<ComponentType<P>>, frame?: (status: ReactNode, props: P) => ReactNode) {
  const listeners = new Set<() => void>();
  let view: ComponentType<P> | 'idle' | 'loading' | 'failed' = 'idle';
  const snapshot = () => view;
  function publish(next: typeof view) {
    view = next;
    for (const listener of listeners) listener();
  }
  function start() {
    if (view !== 'idle' && view !== 'failed') return;
    publish('loading');
    void Promise.resolve()
      .then(load)
      .then(publish, () => publish(listeners.size ? 'failed' : 'idle'));
  }
  function subscribe(listener: () => void) {
    listeners.add(listener);
    if (view === 'idle') start();
    return () => {
      listeners.delete(listener);
      if (!listeners.size && view === 'failed') view = 'idle';
    };
  }
  return function DeferredView(props: P) {
    const View = useSyncExternalStore(subscribe, snapshot, snapshot);
    if (typeof View !== 'string') return <View {...props} />;
    const status = View === 'failed' ? <ErrorState onRetry={start}>{t('ui.viewLoadFailed')}</ErrorState> : <LoadingState />;
    return frame ? frame(status, props) : status;
  };
}
