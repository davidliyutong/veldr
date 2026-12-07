// The body of a plugin's pane (term/layout.ts PluginLeaf), drawn by the
// plugin that made it (web/src/plugins); while that plugin is off or
// unknown to this version the pane says so and keeps its place.
import { memo, useEffect, useRef, useState, type ReactNode } from 'react';
import { Eye, Power, Puzzle } from 'lucide-react';
import { registerPane } from '../state/panes';
import { useStore } from '../state/store';
import * as L from '../term/layout';
import {
  allPlugins,
  ensurePluginLoaded,
  findPanel,
  isPluginPending,
  paneView,
  PANEL_VIEW,
  setPluginSwitch,
  useActivePlugins,
  usePluginList,
  useViewsOf,
} from '../plugins/registry';
import type { PluginDef } from '../plugins/api';
import { t } from '../i18n';
import { errorText } from '../lib/api';
import { ErrorState, LoadingState } from '../ui/States';
import { CodeIcon } from './icons';
import { PluginBoundary } from './PluginBoundary';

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
  useEffect(
    () =>
      registerPane(m, pane, {
        focus: () => {
          const el = ref.current;
          (el?.querySelector<HTMLElement>('[data-autofocus]') ?? el)?.focus();
        },
      }),
    [m, pane],
  );
  const Body = on ? def?.component : undefined;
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
  return (
    <div ref={ref} className="plugin-pane" tabIndex={-1} onMouseDownCapture={activate} onFocusCapture={activate}>
      {Body ? (
        <PluginBoundary plugin={pluginName(view.plugin)} resetKey={JSON.stringify(view)}>
          <Body m={m} pane={pane} view={view} focused={focused} shown={shown} />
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
        <div className="plugin-pane-off muted">
          <span>{t(def ? 'plugins.paneOff' : 'plugins.paneUnknown', { plugin: pluginName(view.plugin) })}</span>
          {def && !viewOnly && (
            <button onClick={() => void setPluginSwitch(view.plugin, true)}>
              <Power /> {t('plugins.paneTurnOn')}
            </button>
          )}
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
  usePluginList((s) => s.list);
  const { def, on } = paneView(p.view.plugin, p.view.kind);
  const preview = useViewsOf(() => !!paneView(p.view.plugin, p.view.kind).def?.preview?.(p.m, p.view));
  const className = `${p.className} ${preview ? 'is-preview' : ''}`;
  const use = on ? def?.useGone : undefined;
  // A component of its own for the hook, which only an active plugin has.
  if (use) return <GoneTitle key={`${p.view.plugin}:${p.view.kind}`} {...p} className={className} useGone={() => use(p.m, p.view)} />;
  return (
    <span className={className} title={p.tooltip()}>
      {p.children}
    </span>
  );
}

/** The plugin that is on with what has looks for (PluginDef.useFileGone,
 * followFile), re-rendered when plugins are turned on or off. Triggers
 * loading the lazy files plugin when a preview pane mounts before the Files
 * panel or an editor has loaded it. */
function useFileSource(has: (p: PluginDef) => boolean): PluginDef | undefined {
  const active = useActivePlugins();
  const source = active.find(has);
  const pendingFiles = !source && active.some((x) => x.id === 'files' && isPluginPending('files'));
  useEffect(() => {
    if (pendingFiles) void ensurePluginLoaded('files').catch((err) => console.warn('plugin files: failed to load', err));
  }, [pendingFiles]);
  return source;
}

const useFileGoneSource = () => useFileSource((x) => !!x.useFileGone);

/** How the app's panes follow a file they show: the followFile of the
 * plugin that is on with one (the file explorer's); undefined with none. */
export function useFollowFile(): PluginDef['followFile'] {
  return useFileSource((x) => !!x.followFile)?.followFile;
}

/** The title of an app's pane that shows a file of machine m (a preview)
 * in its header or tab: struck through while the file is gone, as the
 * plugin that knows says (PluginDef.useFileGone), its tooltip then saying
 * so; plain with no such plugin on. */
export function FileTitle(p: TitleProps & { path: string }) {
  const source = useFileGoneSource();
  const use = source?.useFileGone;
  if (use) return <GoneTitle key={source.id} {...p} useGone={() => use(p.m, p.path)} />;
  return (
    <span className={p.className} title={p.tooltip()}>
      {p.children}
    </span>
  );
}

/** Calls onBack when the file at path of machine m, gone (as FileTitle
 * marks it), is there again: a pane that shows it loads it again. */
export function FileBack({ m, path, onBack }: { m: string; path: string; onBack(): void }) {
  const source = useFileGoneSource();
  const use = source?.useFileGone;
  return use ? <GoneWatch key={source.id} useGone={() => use(m, path)} onBack={onBack} /> : null;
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
    <span className={`${p.className} ${gone ? 'is-gone' : ''}`} title={p.tooltip(gone)}>
      {p.children}
    </span>
  );
}

/** The icon of a pane that is not a terminal: VS Code, a preview, or its
 * plugin's (kept current as the plugin's state changes: a chat's agent). */
export function LeafIcon({ m, leaf, className }: { m: string; leaf: L.Leaf; className?: string }) {
  const Icon = useViewsOf(() => leafIcon(m, leaf));
  return <Icon className={className} />;
}

function leafIcon(m: string, leaf: L.Leaf) {
  if (L.isCodeLeaf(leaf)) return CodeIcon;
  if (!L.isPluginLeaf(leaf)) return Eye;
  const v = leaf.view;
  const def = paneView(v.plugin, v.kind).def;
  return (v.kind === PANEL_VIEW ? findPanel(v.plugin, v.panel)?.icon : undefined) ?? def?.iconFor?.(m, v) ?? def?.icon ?? Puzzle;
}

/** Optional colored dot on a plugin pane's tab header (`PaneViewDef.useTabIndicator`). */
export function TabIndicatorMark({ m, view }: { m: string; view: L.PluginView }) {
  usePluginList((s) => s.list);
  const { def, on } = paneView(view.plugin, view.kind);
  const use = on ? def?.useTabIndicator : undefined;
  return use ? <TabIndicatorInner key={`${view.plugin}:${view.kind}`} useIndicator={() => use(m, view)} /> : null;
}

function TabIndicatorInner({ useIndicator }: { useIndicator(): { color: string; title?: string } | undefined }) {
  const ind = useIndicator();
  if (!ind) return null;
  return (
    <span className="tab-profile-dot" style={{ backgroundColor: ind.color }} title={ind.title} data-profile-color={ind.color} aria-hidden />
  );
}
