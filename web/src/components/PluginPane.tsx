// The body of a plugin's pane (term/layout.ts PluginLeaf), drawn by the
// plugin that made it (web/src/plugins); while that plugin is off or
// unknown to this version the pane says so and keeps its place.
import { memo, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Eye, Puzzle } from 'lucide-react';
import { actions } from '../actions';
import { registerPane } from '../state/panes';
import { useStore } from '../state/store';
import * as L from '../workbench/layout';
import {
  allPlugins,
  ensurePluginLoaded,
  findPanel,
  isPluginPending,
  leafView,
  paneView,
  PANEL_VIEW,
  setPluginSwitch,
  useActivePlugins,
  useViewsOf,
} from '../plugins/registry';
import { FileWatchService, isPluginSuspended, useService, type FileWatchApi } from '../plugins/platform';
import { t } from '../i18n';
import { errorText } from '../lib/api';
import { EmptyState, ErrorState, LoadingState } from '../ui/States';
import { Tooltip } from '../ui/Tooltip';
import { createPaneHeaderStore, PaneHeaderSlot, registerPaneHeader } from '../ui/PaneHeaderSlot';
import { PluginBoundary } from './PluginBoundary';

/** The key a pane's header finds its body's store by. */
export const paneHeaderKey = (m: string, pane: string) => `${m}\u0000${pane}`;

/** A plugin's name as the user reads it (its id when it has none). */
export function pluginName(id: string): string {
  const p = allPlugins().find((x) => x.id === id);
  return p ? t(p.title) : id;
}

export const PluginPane = memo(function PluginPane({
  m,
  pane,
  view,
  focused,
  shown = true,
  onActivate,
}: {
  m: string;
  pane: string;
  view: L.PluginView;
  focused: boolean;
  shown?: boolean;
  /** Pointer or focus interaction inside the pane focuses it in the layout. */
  onActivate?(): void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  // Re-rendered when a plugin is turned on or off, or finishes lazy-loading.
  useActivePlugins();
  const viewOnly = useStore((s) => s.viewOnly);
  const { def, on } = paneView(view.plugin, view.kind);
  const viewRef = useRef(view);
  viewRef.current = view;
  useEffect(
    () =>
      registerPane(m, pane, {
        focus: () => {
          const cur = viewRef.current;
          const { def: curDef, on: curOn } = paneView(cur.plugin, cur.kind);
          if (curOn && curDef?.focus) {
            curDef.focus(m, pane, cur);
            return;
          }
          const el = ref.current;
          (el?.querySelector<HTMLElement>('[data-autofocus]') ?? el)?.focus();
        },
      }),
    [m, pane],
  );
  const Body = on ? def?.component : undefined;
  const suspended = !!def && isPluginSuspended(view.plugin);
  const loading = on && !Body && isPluginPending(view.plugin);
  // A plugin whose code could not be fetched (offline, a hub restarted
  // with another build) says so and offers to try again, never a blank pane.
  const [failed, setFailed] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!loading) return;
    let gone = false;
    setFailed(undefined);
    void ensurePluginLoaded(view.plugin).catch((err) => {
      console.warn(`plugin ${view.plugin}: failed to load`, err);
      if (!gone) setFailed(errorText(err));
    });
    return () => {
      gone = true;
    };
  }, [loading, view.plugin, attempt]);
  const activate = () => {
    if (shown && !focused) onActivate?.();
  };
  // What the body says in the pane's header (its status and actions), which
  // the header (PaneHeader.tsx) finds by the pane.
  const [header] = useState(createPaneHeaderStore);
  useLayoutEffect(() => registerPaneHeader(paneHeaderKey(m, pane), header), [m, pane, header]);
  return (
    <div ref={ref} className="plugin-pane" tabIndex={-1} onMouseDownCapture={activate} onFocusCapture={activate}>
      {Body || suspended ? (
        <PluginBoundary plugin={pluginName(view.plugin)} pluginId={view.plugin} resetKey={JSON.stringify(view)}>
          {Body && (
            <PaneHeaderSlot.Provider value={header}>
              <Body m={m} pane={pane} view={view} focused={focused} shown={shown} />
            </PaneHeaderSlot.Provider>
          )}
        </PluginBoundary>
      ) : loading ? (
        failed !== undefined ? (
          <ErrorState onRetry={() => setAttempt((n) => n + 1)}>
            {t('plugins.paneLoadFailed', { plugin: pluginName(view.plugin), error: failed })}
          </ErrorState>
        ) : (
          <LoadingState />
        )
      ) : (
        // Off, or of a plugin this version lacks: why, and the next step
        // (turn it on; a pane of an unknown plugin can only be closed).
        <div className="plugin-pane-off">
          <EmptyState
            icon={<Puzzle />}
            action={
              def && !viewOnly
                ? {
                    label: t('plugins.paneTurnOn', { plugin: pluginName(view.plugin) }),
                    onPress: () => void setPluginSwitch(view.plugin, true),
                  }
                : undefined
            }
            secondary={viewOnly ? undefined : { label: t('command.pane.close'), onPress: () => void actions.closePane(m, pane) }}
          >
            {t(def ? 'plugins.paneOff' : 'plugins.paneUnknown', { plugin: pluginName(view.plugin) })}
          </EmptyState>
        </div>
      )}
    </div>
  );
});

interface TitleProps {
  m: string;
  className: string;
  /** The tooltip, given what is said of a pane whose content is gone. */
  tooltip(gone?: string): string;
  children: ReactNode;
}

/** A plugin pane's title in its header or tab: in italics for a preview,
 * struck through while what it shows is gone (PaneViewDef.useGone), its
 * tooltip then saying so. */
export function ViewTitle(p: TitleProps & { view: L.PluginView }) {
  useActivePlugins();
  const { def, on } = paneView(p.view.plugin, p.view.kind);
  const preview = useViewsOf(() => !!paneView(p.view.plugin, p.view.kind).def?.preview?.(p.m, p.view));
  const className = `${p.className} ${preview ? 'is-preview' : ''}`;
  const use = on ? def?.useGone : undefined;
  // A component of its own for the hook, which only an active plugin has.
  if (use) return <GoneTitle key={`${p.view.plugin}:${p.view.kind}`} {...p} className={className} useGone={() => use(p.m, p.view)} />;
  return (
    <Tooltip content={p.tooltip()}>
      <span className={className}>{p.children}</span>
    </Tooltip>
  );
}

/** How the app's panes follow a file they show (FileWatchService); undefined
 * when the service is absent or still loading lazily. */
export function useFollowFile(): FileWatchApi['followFile'] | undefined {
  return useService(FileWatchService)?.followFile;
}

/** The title of an app's pane that shows a file of machine m (a preview)
 * in its header or tab: struck through while the file is gone (FileWatchService),
 * its tooltip then saying so; plain while the service is absent. */
export function FileTitle(p: TitleProps & { path: string }) {
  const watch = useService(FileWatchService);
  if (watch) return <GoneTitle {...p} useGone={() => watch.useFileGoneLabel(p.m, p.path)} />;
  return (
    <Tooltip content={p.tooltip()}>
      <span className={p.className}>{p.children}</span>
    </Tooltip>
  );
}

/** Calls onBack when the file at path of machine m, gone (as FileTitle
 * marks it), is there again: a pane that shows it loads it again. */
export function FileBack({ m, path, onBack }: { m: string; path: string; onBack(): void }) {
  const watch = useService(FileWatchService);
  return watch ? <GoneWatch useGone={() => watch.useFileGoneLabel(m, path)} onBack={onBack} /> : null;
}

function GoneWatch({ useGone, onBack }: { useGone(): string | undefined; onBack(): void }) {
  const gone = !!useGone();
  const was = useRef(gone);
  useEffect(() => {
    if (was.current && !gone) onBack();
    was.current = gone;
  }, [gone]);
  return null;
}

/** A title with what useGone (a hook) says of its content: struck through
 * while that is gone. */
function GoneTitle(p: Omit<TitleProps, 'm'> & { useGone(): string | undefined }) {
  const gone = p.useGone();
  return (
    <Tooltip content={p.tooltip(gone)}>
      <span className={`${p.className} ${gone ? 'is-gone' : ''}`}>{p.children}</span>
    </Tooltip>
  );
}

/** The icon of a pane that is not a terminal: VS Code, a preview, or its
 * plugin's (kept current as the plugin's state changes: a chat's agent). */
export function LeafIcon({ m, leaf, className }: { m: string; leaf: L.Leaf; className?: string }) {
  const Icon = useViewsOf(() => leafIcon(m, leaf));
  return <Icon className={className} />;
}

function leafIcon(m: string, leaf: L.Leaf) {
  const v = leafView(leaf);
  if (!v) return Eye;
  const def = paneView(v.plugin, v.kind).def;
  return (v.kind === PANEL_VIEW ? findPanel(v.plugin, v.panel)?.icon : undefined) ?? def?.iconFor?.(m, v) ?? def?.icon ?? Puzzle;
}

/** Optional colored dot on a plugin pane's tab header (`PaneViewDef.useTabIndicator`). */
export function TabIndicatorMark({ m, view }: { m: string; view: L.PluginView }) {
  useActivePlugins();
  const { def, on } = paneView(view.plugin, view.kind);
  const use = on ? def?.useTabIndicator : undefined;
  return use ? <TabIndicatorInner key={`${view.plugin}:${view.kind}`} useIndicator={() => use(m, view)} /> : null;
}

function TabIndicatorInner({ useIndicator }: { useIndicator(): { color: string; title?: string } | undefined }) {
  const ind = useIndicator();
  if (!ind) return null;
  return (
    <Tooltip content={ind.title}>
      <span className="tab-profile-dot" style={{ backgroundColor: ind.color }} data-profile-color={ind.color} aria-hidden />
    </Tooltip>
  );
}
