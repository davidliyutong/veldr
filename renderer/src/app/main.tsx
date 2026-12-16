import { createRoot } from 'react-dom/client';
import './desktopHosts';
import './plugins';
import { App } from './App';
import { requestNotifyPermission } from '../attention/notify';
import '@workspace/ui/tokens.css';
import '../styles/index.css';
import { paneHandle } from '@workspace/terminal/panes';
import { terms } from '../state/terms';
import { loadedVt } from '@workspace/terminal/vt/module';
import { useStore } from '../state/store';
import { initAppearance } from '../core/appearance';
import { applyTitlebar } from '../shell/desktop';
import { hostCaps } from '../host';
import { initUpdateCheck } from '../shell/update';
import { initDebugHandle } from '../platform/debugHandle';
import { followStandalonePage, matchStandaloneRoute } from '../platform/windowMode';
import { parseDetachedTab } from '../workbench/detachedWindow';
import { initDesktopPresence } from '../attention/presence';
import { wheelStepsEnabled } from '../core/prefs';
import { refuseStrayFileDrops } from '../workbench/drop';
import { actions } from '../actions';
import { guardImeKeys } from '@workspace/ui/ime';
import { containSelections } from '@workspace/session-views/selectionScope';
import { startBootstrap } from './bootstrap';
import { initLongTaskObserver, pageUsage, renderMetrics, resetPerfMetrics, startFrameCollector } from '../platform/perf';
import { t } from '../i18n';
import { configureTooltips, configureWheelSteps, ErrorState, UiProvider } from '@workspace/ui';
import { keyHint } from '../commands/keymap';
import { installDesktopMentions } from '../mentions/desktop';

initLongTaskObserver();

// Debug handle for the browser console (also used by end-to-end tests).
initDebugHandle({
  pane: paneHandle,
  terms: () => terms,
  vt: loadedVt,
  store: useStore,
  actions,
  perf: {
    snapshot: renderMetrics,
    pageUsage,
    reset: resetPerfMetrics,
    startFrames: startFrameCollector,
  },
});

initAppearance();
// The keys tooltips show (ui/Tooltip.tsx), in every window of this page.
configureTooltips({ shortcut: keyHint });
// Whether the wheel steps a choice under the pointer (appearance.wheelSteps).
configureWheelSteps({ enabled: wheelStepsEnabled });
// The machines and terminals `@` names in every input that takes mentions.
installDesktopMentions();
refuseStrayFileDrops();
guardImeKeys();
containSelections();
// A standalone secondary page registered by a plugin (e.g. a GUI program window
// in plugins/gui/), or a detached tab window showing only the tab's core panes
// (see detachedWindow.ts).
const standalone = matchStandaloneRoute(location.pathname, location.search);
const detachedTab = standalone ? undefined : parseDetachedTab(location.pathname, location.search);
if (standalone) {
  // Fetch settings and the standalone page chunk in parallel.
  const { settings } = startBootstrap({ preloadFont: standalone.route.preloadFont ?? false });
  const root = createRoot(document.getElementById('root')!);
  const stop = followStandalonePage(standalone.route.id, location.pathname, location.search, settings, (page) => {
    const Page = page?.component;
    root.render(
      <UiProvider>{Page && page ? <Page {...page.params} /> : <ErrorState>{t('app.secondaryUnavailable')}</ErrorState>}</UiProvider>,
    );
  });
  if (import.meta.hot) import.meta.hot.dispose(stop);
  initDesktopPresence({ unlockSound: false });
} else if (detachedTab) {
  // Standalone core-pane window: keeps native window frame (no macOS titlebar inset).
  const { settings } = startBootstrap({ preloadFont: true });
  void Promise.all([settings, import('./DetachedTabApp')]).then(([, { DetachedTabApp }]) =>
    createRoot(document.getElementById('root')!).render(
      <UiProvider>
        <DetachedTabApp m={detachedTab.m} pane={detachedTab.pane} />
      </UiProvider>,
    ),
  );
  initDesktopPresence();
} else {
  if (import.meta.env.MODE === 'e2e')
    void import('../workbench/fixtureInspection').then(({ installFixtureInspection }) => installFixtureInspection());
  applyTitlebar();
  // Fetch settings, keybindings, config and the bundled terminal font in
  // parallel. Render as soon as settings (locale) resolve without waiting on
  // font decoding; terminals adopt the bundled font once loaded (whenTermFont).
  const { settings } = startBootstrap({ preloadFont: true });
  initUpdateCheck();
  void settings.then(() => {
    createRoot(document.getElementById('root')!).render(
      <UiProvider>
        <App />
      </UiProvider>,
    );
    // The page's Notification permission needs a user gesture (windows without the shell's notification port).
    if (!hostCaps().notifications) window.addEventListener('pointerdown', () => void requestNotifyPermission(), { once: true });
  });
  // Input, shell window/subview focus, OS lock-screen, and mobile push policy
  // keep the hub updated for sound selection and mobile push arbitration.
  initDesktopPresence();
}
