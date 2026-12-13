// Maps an HTTP request's path and method to its target resource tags and
// backend operation category for tag-based grant evaluation and device-class
// policy enforcement. Every route the hub serves has a category
// (kernel/ownership.ts's table, checked by target.test.ts); a path without
// one is refused to mobile clients (types.ts deviceClassAllows).
import type { Access, Operation } from './index.ts';

export interface RequestTarget {
  /** Resource tags carried by the request target (empty for global hub routes). */
  tags: string[];
  /** Backend operation category for device-class gating (undefined: a path
   * no route serves, which only desktop clients reach, to its 404). */
  operation?: Operation;
  /** Whether this path is allowed for tag-scoped users who hold at least one
   * grant on some resource: a GET/HEAD that loads the UI shell, capabilities
   * or ws, and a phone's own push target and presence. */
  isBootstrapRead: boolean;
  /** When set, a global plugin route whose handler filters and guards each
   * item by Caller.machineLevel(nodeId, ...); machine-scoped callers with an
   * operate grant compatible with this plugin may enter at operate level. */
  perMachinePlugin?: string;
}

const PLUGIN_OPS: Record<string, Operation> = {
  agents: 'attention',
  // No routes of its own: the category of its messages on /ws (Caller.mayHear).
  terminals: 'terminal',
  chat: 'chat',
  files: 'files',
  vault: 'vault',
  vscode: 'vscode',
  gui: 'gui',
  browser: 'forward',
  git: 'git',
  search: 'search',
  monitor: 'monitor',
  usage: 'usage',
  history: 'history',
  ai: 'ai',
  providers: 'ai',
  whiteboard: 'whiteboard',
  databases: 'databases',
  collab: 'collab',
  deps: 'settings',
  transfers: 'files',
};

/** The routes of a plugin below /api/m/:id/p/<plugin>/<sub> (and
 * /api/p/<plugin>/<sub>) whose category is not the plugin's: the chat host's
 * lifecycle (stopping it ends every chat's agent on the machine), the hosts'
 * overview (their processes, sockets and settings), and removable-volume
 * mounting/unmounting/ejecting (monitor/volumes) are the machines' management,
 * as the terminal core's is; letting a chat join its workspace's collaboration
 * is collaboration's, which phones do not reach. */
const PLUGIN_SUB_OPS: Record<string, Operation> = {
  'chat/host': 'machines',
  'chat/hosts': 'machines',
  'chat/collab': 'collab',
  'monitor/volumes': 'machines',
};

/** The operation category of a plugin's routes (of sub's, below a
 * machine's), undefined for a plugin of none. */
export function pluginOperation(plugin: string, sub?: string): Operation | undefined {
  return (sub !== undefined ? PLUGIN_SUB_OPS[`${plugin}/${sub}`] : undefined) ?? PLUGIN_OPS[plugin];
}

function dedupe(lists: readonly (readonly string[])[]): string[] {
  const s = new Set<string>();
  for (const list of lists) for (const t of list) s.add(t);
  return [...s];
}

/** Resolves the resource tags and operation category of a request. */
export function requestTarget(method: string, path: string, access: Access): RequestTarget {
  const isRead = method === 'GET' || method === 'HEAD';
  // The hub's shell is read by every client; writing it is not the shell's.
  const shell: Operation | undefined = isRead ? 'hub' : undefined;

  // Machine-scoped plugin route: /api/m/:id/p/:plugin(/:sub(/...))
  const mp = /^\/api\/m\/([^/]+)\/p\/([^/]+)(?:\/([^/]+))?(?:\/|$)/.exec(path);
  if (mp) {
    const [, machineId, plugin, sub] = mp;
    const operation = pluginOperation(plugin, sub);
    // Machine-management sub-routes (e.g. monitor/volumes, chat/host) require a
    // grant covering the machine itself — never a plugin-only grant such as
    // plugin:monitor.
    return {
      tags: dedupe([access.tagsFor('machine', machineId), ...(operation === 'machines' ? [] : [access.tagsFor('plugin', plugin)])]),
      operation,
      isBootstrapRead: false,
    };
  }

  // Machine-scoped non-plugin route: /api/m/:id(/...)
  const m = /^\/api\/m\/([^/]+)(?:\/([^/]+))?/.exec(path);
  if (m) {
    const [, machineId, sub] = m;
    let operation: Operation | undefined;
    const extra: string[][] = [];
    if (sub === 'file' || sub === 'list' || sub === 'download' || sub === 'upload' || sub === 'uploads' || sub === 'copy-from') {
      operation = 'files';
    } else if (sub === 'code' || sub === 'bridge') {
      operation = 'vscode';
      extra.push(access.tagsFor('plugin', 'vscode'));
    } else if (sub === 'gui') {
      operation = 'gui';
      extra.push(access.tagsFor('plugin', 'gui'));
    } else if (
      sub === undefined ||
      sub === 'label' ||
      sub === 'target' ||
      sub === 'enabled' ||
      sub === 'auth' ||
      // The terminal core's status and lifecycle (start, stop, restart: a
      // stop ends every program of the core) and macOS's privacy grants are
      // the machine's management; the terminals' own operations are the
      // terminal protocol's (/api/v1/term).
      sub === 'hc' ||
      sub === 'privacy' ||
      sub === 'diagnostics'
    ) {
      operation = 'machines';
    }
    return {
      tags: dedupe([access.tagsFor('machine', machineId), ...extra]),
      operation,
      isBootstrapRead: false,
    };
  }

  // Proxied machine pages: /m/:id/code(/...) and /m/:id/gui(/...)
  const pm = /^\/m\/([^/]+)\/([^/]+)(?:\/|$)/.exec(path);
  if (pm) {
    const [, machineId, sub] = pm;
    if (sub === 'code') {
      return {
        tags: dedupe([access.tagsFor('machine', machineId), access.tagsFor('plugin', 'vscode')]),
        operation: 'vscode',
        isBootstrapRead: false,
      };
    }
    if (sub === 'gui') {
      return {
        tags: dedupe([access.tagsFor('machine', machineId), access.tagsFor('plugin', 'gui')]),
        operation: 'gui',
        isBootstrapRead: false,
      };
    }
    return { tags: access.tagsFor('machine', machineId), isBootstrapRead: false };
  }

  // Global plugin route: /api/p/:plugin(/...)
  const cw = /^\/api\/p\/collab\/workspaces\/([^/]+)\/[^/]+(?:\/stop)?$/.exec(path);
  if (cw) {
    return {
      tags: dedupe([access.tagsFor('machine', cw[1]!), access.tagsFor('plugin', 'collab')]),
      operation: 'collab',
      isBootstrapRead: false,
    };
  }
  const p = /^\/api\/p\/([^/]+)(?:\/([^/]+))?(?:\/|$)/.exec(path);
  if (p) {
    const [, plugin, sub] = p;
    const collabHubWide =
      plugin === 'collab' &&
      (path === '/api/p/collab/config/save' ||
        path === '/api/p/collab/config/file' ||
        path === '/api/p/collab/config/folders' ||
        path === '/api/p/collab/config/publish' ||
        path.startsWith('/api/p/collab/config/releases/'));
    return {
      tags: access.tagsFor('plugin', plugin),
      operation: pluginOperation(plugin, sub),
      // The chat page's WebSocket serves every machine's chats and checks each
      // attach and command against its machine (caller.ts), as /api/v1/term;
      // the chats' states are the snapshot of what /ws tells of them, each
      // machine's for a caller that may view that machine's chats.
      isBootstrapRead: isRead && (path === '/api/p/chat/ws' || path === '/api/p/chat/states'),
      ...(plugin === 'collab' && !collabHubWide ? { perMachinePlugin: 'collab' } : {}),
    };
  }

  // Access API, paired devices and the hub's remote publishing
  if (path === '/api/access/capabilities') {
    return { tags: [], operation: shell, isBootstrapRead: isRead };
  }
  if (
    path === '/api/access' ||
    path.startsWith('/api/access/') ||
    path === '/api/devices' ||
    path.startsWith('/api/devices/') ||
    path === '/api/remote' ||
    path.startsWith('/api/remote/')
  ) {
    return { tags: [], operation: 'access', isBootstrapRead: false };
  }

  // A paired phone's own push target and whether it shows its app
  // (kernel/devices/routes.ts): part of the attention it is told of, set by
  // any of its users that holds a grant, as the shell is read; the routes
  // take the device from the session.
  if (path === '/api/push/target' || path === '/api/push/presence') {
    return { tags: [], operation: 'attention', isBootstrapRead: true };
  }

  // Core Hub endpoints
  if (path === '/api/config' || path === '/api/ui/config' || path === '/api/backend/config' || path === '/ws' || path === '/api/ui/ws') {
    return { tags: [], operation: shell, isBootstrapRead: isRead };
  }
  if (path === '/api/v1/term') {
    return { tags: [], operation: 'terminal', isBootstrapRead: isRead };
  }
  if (path === '/api/machines' && isRead) {
    // Machine list discovery is allowed for mobile clients and tag-scoped users.
    return { tags: [], operation: shell, isBootstrapRead: true };
  }
  if (path === '/api/machines' || path.startsWith('/api/machines/') || path === '/api/ssh/hosts') {
    return { tags: [], operation: 'machines', isBootstrapRead: false };
  }
  if (
    path === '/api/settings' ||
    path.startsWith('/api/settings/') ||
    path === '/api/ui/settings' ||
    path.startsWith('/api/ui/settings/') ||
    path === '/api/backend/settings' ||
    path.startsWith('/api/backend/settings/') ||
    path === '/api/keybindings'
  ) {
    return { tags: [], operation: shell ?? 'settings', isBootstrapRead: isRead };
  }
  if (path === '/api/web-apps') {
    // The desktop app's web apps: a preference of its UI, as its settings.
    return { tags: [], operation: 'settings', isBootstrapRead: false };
  }
  if (path === '/api/gui') {
    return { tags: [], operation: 'gui', isBootstrapRead: false };
  }
  if (path === '/api/perf') {
    return { tags: [], operation: 'monitor', isBootstrapRead: false };
  }
  if (path === '/api/diagnostics') {
    return { tags: [], operation: 'machines', isBootstrapRead: false };
  }

  // Any other path outside /api/ is no route of the hub (the UI's files
  // are the desktop shell's): a read of it is the shell's category, so
  // whoever may read the hub gets its 404.
  if (!path.startsWith('/api/')) {
    return { tags: [], operation: shell, isBootstrapRead: isRead };
  }

  return { tags: [], isBootstrapRead: false };
}
