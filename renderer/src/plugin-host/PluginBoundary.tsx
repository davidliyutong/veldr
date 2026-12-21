// What a plugin draws (a pane's body, the right sidebar's panel, a status
// bar item, a settings section or an overlay) inside an error boundary: a
// plugin that fails while drawing shows what failed and Try Again in its
// place, and the rest of the page goes on. When pluginId is supplied, caught
// render faults feed the PluginFaultTracker circuit breaker; once suspended,
// rendering is suppressed and Resume lets the user resume the plugin
// cleanly (docs/features/27-plugins.md#a-faulty-plugin-is-contained).
//
// In place of a pane or a panel the failure is the kit's empty state with
// its next step (Try Again, Resume). A small item (a status item, a header
// button, an overlay) has no room to say it: it becomes a red mark, and a
// toast says what failed with Try Again, once per plugin while its places
// keep failing (FAILURE_TOAST_MS), since one plugin may draw such an item in
// every terminal's header. Suspending a plugin is said once, in a toast
// with Resume, by the boundary whose fault tripped it.
import { Component, Fragment, Suspense, type ReactNode } from 'react';
import { TriangleAlert } from 'lucide-react';
import { t } from '../i18n';
import { getPluginLastError, isPluginSuspended, recordPluginError, resumePlugin, subscribeSuspendedPlugins } from './platform';
import { EmptyState } from '@workspace/ui/States';
import { showToast } from '@workspace/ui/toast';
import { Tooltip } from '@workspace/ui/Tooltip';

export interface PluginBoundaryProps {
  /** The plugin's name, as the user reads it. */
  plugin: string;
  /** Optional plugin id for circuit-breaker fault tracking and suspension recovery. */
  pluginId?: string;
  /** A status bar item or compact slot: a small button instead of a message. */
  compact?: boolean;
  resetKey?: string;
  children?: ReactNode;
}

interface State {
  error?: Error;
  attempt: number;
  suspended: boolean;
}

/** How long a plugin's small items failing again say nothing more: the
 * toast that said it first still offers Try Again for all of them. */
export const FAILURE_TOAST_MS = 10_000;

/** The boundaries of small items that failed, by plugin, which a failure's
 * toast tries again together; and when each plugin's toast was shown. */
const failing = new Map<string, Set<PluginBoundary>>();
const toasted = new Map<string, number>();

const keyOf = (p: PluginBoundaryProps) => p.pluginId ?? p.plugin;

/** Tries again every small item of the plugin that failed. */
function retryAll(key: string) {
  for (const b of [...(failing.get(key) ?? [])]) b.retry();
}

export class PluginBoundary extends Component<PluginBoundaryProps, State> {
  #unsubSuspended?: () => void;

  constructor(props: PluginBoundaryProps) {
    super(props);
    this.state = {
      attempt: 0,
      suspended: props.pluginId ? isPluginSuspended(props.pluginId) : false,
    };
  }

  static getDerivedStateFromError(error: unknown): Partial<State> {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  #syncSuspended = () => {
    const next = this.props.pluginId ? isPluginSuspended(this.props.pluginId) : false;
    if (next !== this.state.suspended) {
      this.setState((s) =>
        next ? { error: s.error, attempt: s.attempt, suspended: true } : { error: undefined, attempt: s.attempt + 1, suspended: false },
      );
    }
  };

  #watchSuspended() {
    this.#unsubSuspended?.();
    this.#unsubSuspended = undefined;
    if (this.props.pluginId) {
      this.#unsubSuspended = subscribeSuspendedPlugins(this.#syncSuspended);
      this.#syncSuspended();
    }
  }

  #leaveFailing() {
    const key = keyOf(this.props);
    const set = failing.get(key);
    if (!set?.delete(this)) return;
    if (!set.size) failing.delete(key);
  }

  componentDidMount() {
    this.#watchSuspended();
  }

  componentWillUnmount() {
    this.#unsubSuspended?.();
    this.#unsubSuspended = undefined;
    this.#leaveFailing();
  }

  componentDidCatch(error: unknown) {
    console.error(`plugin ${this.props.plugin} failed`, error);
    const vars = { plugin: this.props.plugin, error: error instanceof Error ? error.message || error.name : String(error) };
    if (this.props.pluginId) {
      const tripped = recordPluginError(this.props.pluginId, error, 'render');
      if (tripped && !this.state.suspended) {
        this.setState({ suspended: true });
        const id = this.props.pluginId;
        showToast(t('plugins.suspended', vars), 'error', { label: t('plugins.resume'), run: () => void resumePlugin(id) });
        return;
      }
    }
    if (!this.props.compact) return;
    const key = keyOf(this.props);
    let set = failing.get(key);
    if (!set) failing.set(key, (set = new Set()));
    set.add(this);
    const now = Date.now();
    if (now - (toasted.get(key) ?? -Infinity) < FAILURE_TOAST_MS) return;
    toasted.set(key, now);
    showToast(t('plugins.crashedShort', vars), 'error', { label: t('plugins.retry'), run: () => retryAll(key) });
  }

  componentDidUpdate(prev: PluginBoundaryProps) {
    if (prev.pluginId !== this.props.pluginId) {
      this.#watchSuspended();
    }
    if (this.state.error && !this.state.suspended && prev.resetKey !== this.props.resetKey) {
      this.retry();
    }
  }

  retry = () => {
    this.#leaveFailing();
    this.setState((s) => ({ error: undefined, attempt: s.attempt + 1 }));
  };

  resume = () => {
    this.#leaveFailing();
    if (this.props.pluginId) void resumePlugin(this.props.pluginId);
    this.setState((s) => ({ error: undefined, suspended: false, attempt: s.attempt + 1 }));
  };

  render() {
    const { error, attempt } = this.state;
    const suspended = this.state.suspended || (!!this.props.pluginId && isPluginSuspended(this.props.pluginId));

    if (suspended) {
      const lastErr = error ?? (this.props.pluginId ? getPluginLastError(this.props.pluginId) : undefined);
      const vars = { plugin: this.props.plugin, error: lastErr ? lastErr.message || lastErr.name : '' };
      if (this.props.compact) {
        const label = lastErr
          ? `${t('plugins.suspended', vars)} ${t('plugins.crashedShort', vars)} ${t('plugins.resume')}`
          : `${t('plugins.suspended', vars)} ${t('plugins.resume')}`;
        return (
          <Tooltip content={label}>
            <button
              type="button"
              className="plugin-error-item"
              data-plugin-suspended={this.props.pluginId}
              aria-label={label}
              onClick={this.resume}
            >
              <TriangleAlert />
            </button>
          </Tooltip>
        );
      }
      return (
        <div className="plugin-error" role="alert" data-plugin-suspended={this.props.pluginId}>
          <EmptyState
            icon={<TriangleAlert />}
            title={t('plugins.suspended', vars)}
            action={{ label: t('plugins.resume'), onPress: this.resume, 'data-plugin-resume': '' }}
          >
            {lastErr ? t('plugins.crashed', vars) : undefined}
          </EmptyState>
        </div>
      );
    }

    if (!error)
      return (
        <Fragment key={attempt}>
          <Suspense fallback={null}>{this.props.children}</Suspense>
        </Fragment>
      );
    const vars = { plugin: this.props.plugin, error: error.message || error.name };
    if (this.props.compact) {
      const label = `${t('plugins.crashedShort', vars)} ${t('plugins.retry')}`;
      return (
        <Tooltip content={label}>
          <button type="button" className="plugin-error-item" aria-label={label} onClick={this.retry}>
            <TriangleAlert />
          </button>
        </Tooltip>
      );
    }
    return (
      <div className="plugin-error" role="alert">
        <EmptyState icon={<TriangleAlert />} action={{ label: t('plugins.retry'), onPress: this.retry, 'data-plugin-retry': '' }}>
          {t('plugins.crashed', vars)}
        </EmptyState>
      </div>
    );
  }
}
