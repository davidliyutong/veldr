import { commandWindow } from '@workspace/ui/window';
// A new program window opens in its own browser window when its terminal is
// on screen; otherwise it stays marked on its pane until opened. Browsers block
// pop-ups without a click unless the site is allowed to open them; then a
// toast offers to open it. A window collapsed from its browser window is
// marked collapsed, and a toast offers to show it again; a dialog of a
// collapsed window opens as any new window does (its parent's browser
// window, which would open it, is gone).

import { useStore } from '@host/windowState';
import { t } from '@host/i18n';
import { terminalOnScreen } from '@host/visibility';
import { onCollapsed } from './collapsed';
import { guiKey, openGuiWindow, useGui } from './state';

export function initGuiAuto(): () => void {
  const offCollapsed = onCollapsed(({ m, id, title, collapsed }) => {
    if (!collapsed) return void useGui.getState().markSeen(m, id);
    useGui.getState().markCollapsed(m, id);
    useStore.getState().toast(t('gui.collapsed', { title: title || t('gui.untitled') }), {
      label: t('gui.show'),
      run: () => {
        const w = useGui.getState().machines[m]?.windows.find((x) => x.id === id);
        if (w && !openGuiWindow(m, w)) useStore.getState().toast(t('gui.popupBlocked'), undefined, undefined, 'warning');
      },
    });
  });
  const tried = new Set<string>();
  const check = (g: ReturnType<typeof useGui.getState>) => {
    for (const st of Object.values(g.machines)) {
      for (const w of st.windows) {
        const k = guiKey(st.m, w.id);
        if (!g.unseen[k] || tried.has(k)) continue;
        tried.add(k);
        // Dialogs are opened by the browser window of their parent.
        if (w.transient && !g.collapsed[guiKey(st.m, w.transient)] && st.windows.some((x) => x.id === w.transient)) continue;
        if (commandWindow()?.document.visibilityState !== 'visible' || !w.terminal || !terminalOnScreen(st.m, w.terminal)) continue;
        if (!openGuiWindow(st.m, w)) {
          useStore.getState().toast(t('gui.blocked', { title: w.title || t('gui.untitled') }), {
            label: t('gui.open'),
            run: () => openGuiWindow(st.m, w),
          });
        }
      }
    }
  };
  const offGui = useGui.subscribe(check);
  check(useGui.getState());
  return () => {
    offCollapsed();
    offGui();
  };
}
