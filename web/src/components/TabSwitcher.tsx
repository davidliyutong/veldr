// The note a swipe through the tabs shows under the tab bar (swipe.ts),
// while the bar marks the tab picked: which tab of how many, its name, and
// how the pick is taken. Nothing is selected before then, so the tabs gone
// through are neither shown nor kept in the history of places.
import { tabName } from '../actions';
import { t } from '../i18n';
import { isMac } from '../keys';
import { useViewsOf } from '../plugins/registry';
import { tabId } from '../state/multiSelect';
import { useSwipe } from '../swipe';
import type * as L from '../term/layout';

export function TabSwitcher({ m, ws }: { m: string; ws: L.Workspace }) {
  const { target, ids, index } = useSwipe();
  const tab = target === 'tab' ? ws.tabs.find((tb) => tabId(tb) === ids[index]) : undefined;
  // A plugin's pane's title follows its plugin's state (a chat renamed).
  const name = useViewsOf(() => (tab ? tabName(m, tab) : ''));
  if (target !== 'tab') return null;
  return (
    <div className="tab-switcher-anchor">
      <div className="tab-switcher" data-float="" role="status">
        <span className="tab-switcher-at">{t('workspace.tabSwitcher', { n: index + 1, total: ids.length })}</span>
        {tab && <span className="tab-switcher-name ellipsis">{name}</span>}
        <span className="tab-switcher-hint">{t('app.swipeHint', { key: isMac ? '⌘' : 'Alt' })}</span>
      </div>
    </div>
  );
}
