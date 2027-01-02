// The note a swipe through the bar's tabs (the settings tab last while it is
// open) shows under the tab bar (swipe.ts), while the bar marks the tab
// picked: which tab of how many, what the bar calls it, and how the pick is
// taken. Nothing is selected before then, so
// the tabs gone through are neither shown nor kept in the history of places.
import { memo } from 'react';
import { tabCaptionParts, tabName } from '../actions';
import { t } from '../i18n';
import { isMac } from '@workspace/input/keys';
import { useFloatSurface } from '@workspace/ui/overlay';
import { leafView, useViewsOf } from '../plugin-host/registry';
import { useTerms } from '../state/terms';
import { SETTINGS_TAB_ID, useSwipe } from '../commands/swipe';
import * as L from '../core/layout';

export const TabSwitcher = memo(function TabSwitcher({ m, ws }: { m: string; ws: L.Workspace }) {
  const active = useSwipe((s) => s.target === 'tab');
  const pickedId = useSwipe((s) => (s.target === 'tab' ? s.ids[s.index] : undefined));
  const index = useSwipe((s) => (s.target === 'tab' ? s.index : -1));
  const total = useSwipe((s) => (s.target === 'tab' ? s.ids.length : 0));
  const floatRef = useFloatSurface<HTMLDivElement>(active);
  const at = active && pickedId !== undefined ? ws.tabs.findIndex((tb) => tb.id === pickedId) : -1;
  const tab = at >= 0 ? ws.tabs[at] : undefined;
  // Its caption in the bar, the number said before it (tabCaptionParts);
  // its title while its program is not known.
  const focusedLeaf = tab ? L.leafOf(tab.root, tab.focused) : null;
  const focusedView = focusedLeaf ? leafView(focusedLeaf) : undefined;
  const captionText = useTerms((s) => (tab ? tabCaptionParts(m, tab, at, s.machines[m]?.terminals).text : ''));
  const termTabName = useTerms((s) => (tab && !focusedView ? tabName(m, tab, s.machines[m]?.terminals) : ''));
  // A plugin's pane's title follows its plugin's state (a chat renamed).
  const viewTabName = useViewsOf(() => (tab && focusedView ? tabName(m, tab) : ''));
  const name = captionText || (focusedView ? viewTabName : termTabName);
  if (!active) return null;
  // The settings tab, the bar's last while it is open.
  const settings = pickedId === SETTINGS_TAB_ID;
  return (
    <div className="tab-switcher-anchor">
      <div ref={floatRef} className="tab-switcher" data-float="" role="status">
        <span className="tab-switcher-at">{t('workspace.tabSwitcher', { n: index + 1, total })}</span>
        {(tab || settings) && <span className="tab-switcher-name ellipsis">{settings ? t('settings.title') : name}</span>}
        <span className="tab-switcher-hint">{t('app.swipeHint', { key: isMac ? '⌘' : 'Alt' })}</span>
      </div>
    </div>
  );
});
