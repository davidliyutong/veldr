import { commandWindow } from '@workspace/ui/window';
// Imported only by the isolated E2E build's main renderer. Detached pages,
// guests and remote hubs have no entry point.
import { useAccess } from '@host/access';
import { registerDebugHandle } from '@host/debugHandle';
import { hostMode } from '@host/desktop';
import { useStore } from '@host/windowState';
import { useTerms } from '@host/terminals';
import { paneHandle } from '@workspace/terminal/panes';
import { inspectionState, watchInspectionFocus, watchInspectionPanels } from './inspectionState';
import { needsMask } from './inspectionMasks';
import { windowInspector } from './inspection';

export function installFixtureInspection(): (() => void) | undefined {
  if (hostMode() !== 'local') return;
  const session = windowInspector(() => inspectionState('fixture'));
  const off = registerDebugHandle('fixtureInspection', session.request);
  // The one-shot local screenshot starts in an empty test home. Inspect
  // terminal text in place. Only a masking decision crosses the bridge.
  const offMask = registerDebugHandle('fixtureMaskTerminal', () => {
    const hosts = commandWindow()?.document.querySelectorAll<HTMLElement>('.pane[data-pane]:has(.term-host)');
    for (const el of hosts) {
      const text = paneHandle(el.dataset.m!, el.dataset.pane!)?.screenText();
      if (text === undefined || needsMask(text)) return true;
    }
    return !hosts.length;
  });
  const release = useAccess.subscribe(() => session.invalidate());
  const focus = useStore.subscribe((state, before) => {
    if (state.machineId !== before.machineId || state.settingsTab !== before.settingsTab) session.invalidate();
  });
  const connection = useTerms.subscribe((state, before) => {
    if (state.connected !== before.connected || state.machines.local?.layout !== before.machines.local?.layout) session.invalidate();
  });
  const offPanels = watchInspectionPanels('local', () => session.invalidate());
  const offFocus = watchInspectionFocus(session.invalidate);
  function close() {
    commandWindow().removeEventListener('pagehide', close);
    offFocus();
    session.revoke();
    off();
    offMask();
    release();
    focus();
    offPanels();
    connection();
  }
  commandWindow().addEventListener('pagehide', close, { once: true });
  return close;
}
