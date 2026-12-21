import type { MachineOwner } from '../../../backend/plugin-api/store.ts';
import { CollabStore } from './store.ts';

export const machineState: MachineOwner = {
  storage: 'database',
  forget(id, { file }) {
    const store = new CollabStore({ dbPath: file });
    try {
      for (const session of store.listSessions({ nodeId: id })) store.deleteSession(session.sessionId);
      for (const workspace of store.listWorkspaces()) if (workspace.nodeId === id) store.deleteWorkspace(id, workspace.workspaceId);
      store.forgetNode(id);
    } finally {
      store.close();
    }
  },
};
