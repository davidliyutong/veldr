// VS Code's machine side as the hub reaches it. It serves no plugin
// actions: code-server is the agent protocol's op code-server (status,
// download, install, start, stop, release, install-ext, marker; the hub's
// provision.ts), its socket a pipe of op dial-unix (proxy.ts), and the
// bridge extension's connections are streams of op bridge the agent opens
// towards the hub (bridge.ts). The protocol names the feature, and the
// sockets are the names both sides use in the agent's run directory.
import { defineProtocol } from '../../backend/shared/contracts/protocol.ts';

export const vscodeProtocol = defineProtocol('vscode', {});

/** code-server's socket, below the agent's run directory. */
export const CODE_SOCKET = 'cs.sock';
/** The bridge extension's socket, below the agent's run directory. */
export const BRIDGE_SOCKET = 'bridge.sock';

/** Public /ws events emitted by the VS Code bridge feature. */
export const WS_EVENTS = [
  { type: 'theme', direction: 'in', owner: 'backend' },
  { type: 'bridge.send', direction: 'out', owner: 'backend' },
  { type: 'bridge.download', direction: 'out', owner: 'backend' },
  { type: 'bridge.focus', direction: 'out', owner: 'backend' },
  { type: 'bridge.close', direction: 'out', owner: 'backend' },
  { type: 'bridge.leave', direction: 'out', owner: 'backend' },
] as const;

/** Public HTTP/protocol error codes emitted by the VS Code feature. */
export const ERROR_CODES = [
  'bad_request',
  'code_server_unavailable',
  'command_failed',
  'no_window',
  'plugin_disabled',
  'port_proxy_disabled',
  'refused',
  'starting',
  'timeout',
  'transport',
  'unavailable',
  'upgrade_required',
] as const;
