import { actions } from '@host/workspace';
import { openWhiteboardLanding } from './state';

export { WhiteboardsPanel } from './WhiteboardsPanel';

export function openBoard() {
  const m = actions.focusedContext()?.m;
  if (m) void openWhiteboardLanding(m);
}
