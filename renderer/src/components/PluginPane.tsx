import { workingCopies } from '../editor/workingCopy';
// The body of a plugin's pane (core/layout.ts PluginLeaf), drawn by the
// plugin that made it (renderer/src/plugin-host); while that plugin is off, or
// this version lacks it or its view, the pane says so and keeps its place.
import { useCallback, useSyncExternalStore, memo, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Eye, Puzzle } from 'lucide-react';
import { useHubPlugins, pluginRow } from '../core/hubPlugins';
import { enablePlugin } from '../plugin-host/switch';
import { actions } from '../actions';
import { registerPane } from '@workspace/terminal/panes';
import { useStore } from '../state/store';
import * as L from '../core/layout';
import {
  ensurePluginLoaded,
  findPanel,
  leafView,
  paneView,
  paneViewState,
  PANEL_VIEW,
  pluginName,
  useActivePlugins,
  useViewsOf,
  type PaneViewState,
} from '../plugin-host/registry';
import { FileWatchService, useService, type FileWatchApi } from '../plugin-host/platform';
import { t } from '../i18n';
import { errorText } from '../lib/api';
import { EmptyState, ErrorState, LoadingState } from '@workspace/ui/States';
import { Tooltip } from '@workspace/ui/Tooltip';
import { createPaneHeaderStore, PaneHeaderSlot, registerPaneHeader } from '@workspace/ui/PaneHeaderSlot';
import { PluginBoundary } from '../plugin-host/PluginBoundary';

/** The key a pane's header finds its body's store by. */
export const paneHeaderKey = (m: string, pane: string) => `${m}\u0000${pane}`;

function readPaneViewState(view: L.PluginView, m: string, _activePlugins: unknown) {
  return paneViewState(view, m);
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
  const activePlugins = useActivePlugins(m);
  const retained = useHubPlugins((s) => s.retained.has(view.plugin));
  const current = readPaneViewState(view, m, activePlugins);
  const state = retained && current.kind === 'off' ? { kind: 'shown' as const, def: current.def } : current;
  const uri = ('def' in state && state.def.doc?.(m, view)) || '';
  const subscribe = useCallback((fn: () => void) => (uri ? workingCopies.onReplacement(uri, fn) : () => {}), [uri]);
  const generation = useSyncExternalStore(subscribe, () => workingCopies.generation(uri));
  const viewRef = useRef(view);
  viewRef.current = view;
  useEffect(
    () =>
      registerPane(m, pane, {
        focus: () => {
          const cur = viewRef.current;
          const now = paneViewState(cur, m);
          if (now.kind === 'shown' && now.def.focus) {
            now.def.focus(m, pane, cur);
            return;
          }
          const el = ref.current;
          (el?.querySelector<HTMLElement>('[data-autofocus]') ?? el)?.focus();
        },
      }),
    [m, pane],
  );
  const loading = state.kind === 'loading';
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
    <div
      ref={ref}
      aria-busy={retained}
      inert={retained}
      className="plugin-pane"
      tabIndex={-1}
      onMouseDownCapture={activate}
      onFocusCapture={activate}
    >
      {state.kind === 'shown' || state.kind === 'suspended' ? (
        <PluginBoundary plugin={pluginName(view.plugin)} pluginId={view.plugin} resetKey={JSON.stringify(view)}>
          {state.kind === 'shown' && (
            <PaneHeaderSlot.Provider value={header}>
              <state.def.component key={generation} m={m} pane={pane} view={view} focused={focused} shown={shown} />
            </PaneHeaderSlot.Provider>
          )}
        </PluginBoundary>
      ) : state.kind === 'loading' ? (
        failed !== undefined ? (
          <ErrorState onRetry={() => setAttempt((n) => n + 1)}>
            {t('plugins.paneLoadFailed', { plugin: pluginName(view.plugin), error: failed })}
          </ErrorState>
        ) : (
          <LoadingState />
        )
      ) : (
        <PaneAbsent m={m} pane={pane} plugin={view.plugin} state={state} />
      )}
    </div>
  );
});

/** Why a plugin cannot draw its pane here, and the next step: turn the
 * plugin on, or close a pane this version cannot show. */
function PaneAbsent({
  m,
  pane,
  plugin,
  state,
}: {
  m: string;
  pane: string;
  plugin: string;
  state: Extract<PaneViewState, { kind: 'off' | 'noView' | 'noPlugin' }>;
}) {
  const name = pluginName(plugin);
  const slot = useHubPlugins((s) => pluginRow(plugin, s));
  return (
    <div className="plugin-pane-off">
      <EmptyState
        icon={<Puzzle />}
        action={
          state.kind === 'off' && (!slot || !slot.desired || slot.state.kind === 'active')
            ? {
                label: t('plugins.paneTurnOn', { plugin: name }),
                onPress: () =>
                  void enablePlugin(plugin, m).then((error) => {
                    if (error) useStore.getState().toast(error, undefined, undefined, 'error');
                  }),
              }
            : undefined
        }
        secondary={{ label: t('command.pane.close'), onPress: () => void actions.closePane(m, pane) }}
      >
        {state.kind === 'off'
          ? slot && slot.state.kind !== 'off' && slot.state.kind !== 'active'
            ? t('error.plugin_unavailable')
            : t('plugins.paneOff', { plugin: name })
          : state.kind === 'noView'
            ? t('plugins.viewUnknown')
            : t('plugins.paneUnknown', { plugin: name })}
      </EmptyState>
    </div>
  );
}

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
  const activePlugins = useActivePlugins(p.m);
  const activePlugin = activePlugins.find((x) => x.id === p.view.plugin);
  const preview = useViewsOf(() => !!paneView(p.view.plugin, p.view.kind, p.m).def?.preview?.(p.m, p.view));
  const className = `${p.className} ${preview ? 'is-preview' : ''}`;
  const use = activePlugin ? paneView(p.view.plugin, p.view.kind, p.m).def?.useGone : undefined;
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
  const activePlugins = useActivePlugins(m);
  const activePlugin = activePlugins.find((x) => x.id === view.plugin);
  const use = activePlugin ? paneView(view.plugin, view.kind, m).def?.useTabIndicator : undefined;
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
