import { createRoot } from 'react-dom/client';
import './desktopHosts';
import './plugins';
import { App } from './App';
import { requestNotifyPermission } from './notify';
import './tokens.css';
import './styles.css';
import { paneHandle } from './state/panes';
import { terms } from './state/terms';
import { loadedVt } from './vt/module';
import { useStore } from './state/store';
import { initAppearance } from './appearance';
import { applyTitlebar } from './desktop';
import { hostCaps } from './host';
import { initUpdateCheck } from './update';
import { initDebugHandle } from './debugHandle';
import { matchStandaloneRoute } from './windowMode';
import { parseDetachedTab } from './detachedWindow';
import { conn } from './lib/conn';
import { unlockAudio } from './sound';
import { getPrefs } from './prefs';
import { refuseStrayFileDrops } from './drop';
import { useFrames } from './codeFrames';
import { actions } from './actions';
import { guardImeKeys } from './ime';
import { containSelections } from './selectionScope';
import { startBootstrap } from './bootstrap';
import { initLongTaskObserver, pageUsage, renderMetrics, resetPerfMetrics, startFrameCollector } from './perf';

initLongTaskObserver();

// Debug handle for the browser console (also used by end-to-end tests).
initDebugHandle({
  pane: paneHandle,
  terms: () => terms,
  vt: loadedVt,
  store: useStore,
  frames: useFrames,
  actions,
  perf: {
    snapshot: renderMetrics,
    pageUsage,
    reset: resetPerfMetrics,
    startFrames: startFrameCollector,
  },
});

initAppearance();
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
  void Promise.all([settings, standalone.route.load()]).then(([, Page]) =>
    createRoot(document.getElementById('root')!).render(<Page {...standalone.params} />),
  );
} else if (detachedTab) {
  // Standalone core-pane window: keeps native window frame (no macOS titlebar inset).
  const { settings } = startBootstrap({ preloadFont: true });
  void Promise.all([settings, import('./components/DetachedTabApp')]).then(([, { DetachedTabApp }]) =>
    createRoot(document.getElementById('root')!).render(<DetachedTabApp m={detachedTab.m} pane={detachedTab.pane} />),
  );
  const onInput = () => {
    conn.markActive();
    if (getPrefs().notifySound) unlockAudio();
  };
  for (const ev of ['pointerdown', 'keydown']) window.addEventListener(ev, onInput, { capture: true, passive: true });
  window.addEventListener('focus', () => conn.markActive());
} else {
  applyTitlebar();
  // Fetch settings, keybindings, config and the bundled terminal font in
  // parallel. Render as soon as settings (locale) resolve without waiting on
  // font decoding; terminals adopt the bundled font once loaded (whenTermFont).
  const { settings } = startBootstrap({ preloadFont: true });
  initUpdateCheck();
  void settings.then(() => {
    createRoot(document.getElementById('root')!).render(<App />);
    // The page's Notification permission needs a user gesture (windows without the shell's notification port).
    if (!hostCaps().notifications) window.addEventListener('pointerdown', () => void requestNotifyPermission(), { once: true });
  });
  // Input tells the hub which page is in use (it plays the sounds), and
  // lets the page start audio.
  const onInput = () => {
    conn.markActive();
    if (getPrefs().notifySound) unlockAudio();
  };
  for (const ev of ['pointerdown', 'keydown']) window.addEventListener(ev, onInput, { capture: true, passive: true });
  window.addEventListener('focus', () => conn.markActive());
}
