// What a plugin draws (a pane's body, the right sidebar's panel, a status
// bar item, a settings section or an overlay) inside an error boundary: a
// plugin that fails while drawing shows what failed and Try Again in its
// place, and the rest of the page goes on. When pluginId is supplied, caught
// render faults feed the PluginFaultTracker circuit breaker; once suspended,
// rendering is suppressed and a non-blocking recovery notice lets the user
// resume the plugin cleanly.
import { Component, Fragment, Suspense, type ReactNode } from 'react';
import { RotateCcw, TriangleAlert } from 'lucide-react';
import { t } from '../i18n';
import { getPluginLastError, isPluginSuspended, recordPluginError, resumePlugin, subscribeSuspendedPlugins } from '../plugins/platform';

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

  componentDidMount() {
    this.#watchSuspended();
  }

  componentWillUnmount() {
    this.#unsubSuspended?.();
    this.#unsubSuspended = undefined;
  }

  componentDidCatch(error: unknown) {
    console.error(`plugin ${this.props.plugin} failed`, error);
    if (this.props.pluginId) {
      const tripped = recordPluginError(this.props.pluginId, error, 'render');
      if (tripped && !this.state.suspended) {
        this.setState({ suspended: true });
      }
    }
  }

  componentDidUpdate(prev: PluginBoundaryProps) {
    if (prev.pluginId !== this.props.pluginId) {
      this.#watchSuspended();
    }
    if (this.state.error && !this.state.suspended && prev.resetKey !== this.props.resetKey) {
      this.retry();
    }
  }

  retry = () => this.setState((s) => ({ error: undefined, attempt: s.attempt + 1 }));

  resume = () => {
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
          <button
            className="plugin-error-item plugin-suspended"
            data-plugin-suspended={this.props.pluginId}
            title={label}
            aria-label={label}
            onClick={this.resume}
          >
            <TriangleAlert />
          </button>
        );
      }
      return (
        <div className="plugin-error plugin-suspended" role="alert" data-plugin-suspended={this.props.pluginId}>
          <p>{t('plugins.suspended', vars)}</p>
          {lastErr && <p className="muted small">{t('plugins.crashed', vars)}</p>}
          <button className="btn" onClick={this.resume}>
            <RotateCcw /> {t('plugins.resume')}
          </button>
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
        <button className="plugin-error-item" title={label} aria-label={label} onClick={this.retry}>
          <TriangleAlert />
        </button>
      );
    }
    return (
      <div className="plugin-error" role="alert">
        <p>{t('plugins.crashed', vars)}</p>
        <button className="btn" onClick={this.retry}>
          <RotateCcw /> {t('plugins.retry')}
        </button>
      </div>
    );
  }
}
