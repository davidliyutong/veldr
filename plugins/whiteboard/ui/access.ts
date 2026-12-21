import { useAccess } from '@host/access';
import { pluginHost } from '@host/lifecycle';
import { captureWrite } from '@host/writeContext';
import { WHITEBOARD_PLUGIN } from './view';

export function canEditBoards(user = useAccess.getState().user): boolean {
  const lifecycle = pluginHost.getState(WHITEBOARD_PLUGIN);
  if (lifecycle === 'deactivated' || lifecycle === 'suspended') return false;
  return useAccess.getState().user === user;
}

export function captureBoardWrite(user = useAccess.getState().user) {
  const current = captureWrite();
  const lifetime = pluginHost.lifetime(WHITEBOARD_PLUGIN);
  return () => current() && lifetime === pluginHost.lifetime(WHITEBOARD_PLUGIN) && canEditBoards(user);
}
