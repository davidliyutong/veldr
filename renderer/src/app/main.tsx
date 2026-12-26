import { Fragment, useSyncExternalStore, type ReactNode } from 'react';
import { mainWindow } from '@workspace/ui/window';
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
import { host, hostCaps } from '../host';
import { initUpdateCheck } from '../shell/update';
import { initDebugHandle } from '../platform/debugHandle';
import { followStandalonePage, matchStandaloneRoute } from '../platform/windowMode';

import { initDesktopPresence } from '../attention/presence';
import { wheelStepsEnabled } from '../core/prefs';
import { refuseStrayFileDrops } from '../workbench/drop';
import { actions } from '../actions';
import { guardImeKeys } from '@workspace/ui/ime';
import { containSelections } from '@workspace/session-views/selectionScope';
import { startBootstrap } from './bootstrap';
import { initLongTaskObserver, pageUsage, renderMetrics, resetPerfMetrics, startFrameCollector } from '../platform/perf';
import { locale, onLocaleChange, t } from '../i18n';
import { ErrorState } from '@workspace/ui/States';
import { configureTooltips } from '@workspace/ui/Tooltip';
import { UiProvider } from '@workspace/ui/UiProvider';
import { configureWheelSteps } from '@workspace/ui/useWheelStep';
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
const standalone = matchStandaloneRoute(location.pathname, location.search);

let windowReadySignaled = false;
function signalWindowReadyAfterPaint() {
  if (windowReadySignaled) return;
  windowReadySignaled = true;
  const win = mainWindow();
  const fire = () => host(win).window.signalReady();
  if (typeof win?.requestAnimationFrame === 'function') {
    win.requestAnimationFrame(() => {
      win.requestAnimationFrame(fire);
    });
  } else {
    fire();
  }
}

function LocaleRoot({ children }: { children: ReactNode }) {
  const active = useSyncExternalStore(onLocaleChange, () => locale);
  return <Fragment key={active}>{children}</Fragment>;
}

if (standalone) {
  // Fetch settings and the standalone page chunk in parallel.
  const { settings } = startBootstrap({ preloadFont: standalone.route.preloadFont ?? false });
  const root = createRoot(mainWindow()?.document.getElementById('root')!);
  const stop = followStandalonePage(standalone.route.id, location.pathname, location.search, settings, (page) => {
    const Page = page?.component;
    root.render(
      <UiProvider>{Page && page ? <Page {...page.params} /> : <ErrorState>{t('app.secondaryUnavailable')}</ErrorState>}</UiProvider>,
    );
    signalWindowReadyAfterPaint();
  });
  if (import.meta.hot) import.meta.hot.dispose(stop);
  initDesktopPresence({ unlockSound: false });
} else {
  applyTitlebar();
  // Fetch settings, keybindings, config, /ws, /api/v1/term and the bundled
  // terminal font in parallel. Render as soon as the cached locale chunk (or
  // first-boot UI settings) resolves without waiting on /api/backend/settings
  // or font decoding; terminals adopt the bundled font once loaded (whenTermFont).
  const { mountReady } = startBootstrap({ preloadFont: true, connect: true });
  initUpdateCheck();
  void mountReady.then(() => {
    createRoot(mainWindow()?.document.getElementById('root')!).render(
      <UiProvider>
        <LocaleRoot>
          <App />
        </LocaleRoot>
      </UiProvider>,
    );
    signalWindowReadyAfterPaint();
    // The page's Notification permission needs a user gesture (windows without the shell's notification port).
    if (!hostCaps().notifications) mainWindow().addEventListener('pointerdown', () => void requestNotifyPermission(), { once: true });
  });
  // Input, shell window/subview focus, OS lock-screen, and mobile push policy
  // keep the hub updated for sound selection and mobile push arbitration.
  initDesktopPresence();
}
