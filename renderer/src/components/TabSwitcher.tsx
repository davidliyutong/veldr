// The note a swipe through the bar's tabs (the settings tab last while it is
// open) shows under the tab bar (swipe.ts), while the bar marks the tab
// picked: which tab of how many, what the bar calls it, and how the pick is
// taken. Nothing is selected before then, so
// the tabs gone through are neither shown nor kept in the history of places.
import { tabCaptionParts, tabName } from '../actions';
import { t } from '../i18n';
import { isMac } from '@workspace/input/keys';
import { useFloatSurface } from '@workspace/ui/overlay';
import { useViewsOf } from '../plugin-host/registry';
import { useTerms } from '../state/terms';
import { SETTINGS_TAB_ID, useSwipe } from '../commands/swipe';
import type * as L from '../core/layout';

export function TabSwitcher({ m, ws }: { m: string; ws: L.Workspace }) {
  const { target, ids, index } = useSwipe();
  const floatRef = useFloatSurface<HTMLDivElement>(target === 'tab');
  const at = target === 'tab' ? ws.tabs.findIndex((tb) => tb.id === ids[index]) : -1;
  const tab = at >= 0 ? ws.tabs[at] : undefined;
  // Its caption in the bar, the number said before it (tabCaptionParts);
  // its title while its program is not known.
  const name = useTerms((s) => {
    if (!tab) return '';
    const records = s.machines[m]?.terminals;
    return tabCaptionParts(m, tab, at, records).text || tabName(m, tab, records);
  });
  // A plugin's pane's title follows its plugin's state (a chat renamed).
  useViewsOf(() => (tab ? tabName(m, tab) : ''));
  if (target !== 'tab') return null;
  // The settings tab, the bar's last while it is open.
  const settings = ids[index] === SETTINGS_TAB_ID;
  return (
    <div className="tab-switcher-anchor">
      <div ref={floatRef} className="tab-switcher" data-float="" role="status">
        <span className="tab-switcher-at">{t('workspace.tabSwitcher', { n: index + 1, total: ids.length })}</span>
        {(tab || settings) && <span className="tab-switcher-name ellipsis">{settings ? t('settings.title') : name}</span>}
        <span className="tab-switcher-hint">{t('app.swipeHint', { key: isMac ? '⌘' : 'Alt' })}</span>
      </div>
    </div>
  );
}
