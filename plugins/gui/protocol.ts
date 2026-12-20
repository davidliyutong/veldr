// Program windows have no plugin actions: the machine side serves the agent
// protocol's op gui (#shared/proto/agentproto, Op.GUI), whose actions
// (status, install, start, pick, shells, video, video-install, keep,
// attach) the hub sends as the header's action (features/gui/agent.ts is
// the hub's side).
import { defineProtocol } from '../../backend/shared/contracts/protocol.ts';

export const guiProtocol = defineProtocol('gui', {});

/** Public /ws events emitted by the program windows (GUI) feature. */
export const WS_EVENTS = [{ type: 'gui', direction: 'out', owner: 'backend' }] as const;

/** Public HTTP/protocol error codes emitted by the program windows (GUI) feature. */
export const ERROR_CODES = ['bad_window', 'invalid', 'no_terminals', 'not_ready', 'off', 'transport', 'upgrade_required'] as const;
