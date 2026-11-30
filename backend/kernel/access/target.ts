// Maps an HTTP request's path and method to its target resource tags and
// backend operation category for tag-based grant evaluation and device-class
// policy enforcement.
import type { Access, Operation } from './index.ts';

export interface RequestTarget {
  /** Resource tags carried by the request target (empty for global hub routes). */
  tags: string[];
  /** Backend operation category for device-class gating (undefined = allowed on all classes). */
  operation?: Operation;
  /** Whether a GET/HEAD to this path is allowed for tag-scoped users who hold
   * at least one grant on some resource (to load UI shell / capabilities / ws). */
  isBootstrapRead: boolean;
}

const PLUGIN_OPS: Record<string, Operation> = {
  agents: 'attention',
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
  transfers: 'files',
};

function pluginOperation(plugin: string): Operation | undefined {
  return PLUGIN_OPS[plugin];
}

function dedupe(lists: readonly (readonly string[])[]): string[] {
  const s = new Set<string>();
  for (const list of lists) for (const t of list) s.add(t);
  return [...s];
}

/** Resolves the resource tags and operation category of a request. */
export function requestTarget(method: string, path: string, access: Access): RequestTarget {
  const isRead = method === 'GET' || method === 'HEAD';

  // Machine-scoped plugin route: /api/m/:id/p/:plugin(/...)
  const mp = /^\/api\/m\/([^/]+)\/p\/([^/]+)(?:\/|$)/.exec(path);
  if (mp) {
    const [, machineId, plugin] = mp;
    return {
      tags: dedupe([access.tagsFor('machine', machineId), access.tagsFor('plugin', plugin)]),
      operation: pluginOperation(plugin),
      isBootstrapRead: false,
    };
  }

  // Machine-scoped non-plugin route: /api/m/:id(/...)
  const m = /^\/api\/m\/([^/]+)(?:\/([^/]+))?/.exec(path);
  if (m) {
    const [, machineId, sub] = m;
    let operation: Operation | undefined;
    const extra: string[][] = [];
    if (sub === 'file' || sub === 'list' || sub === 'download' || sub === 'upload') {
      operation = 'files';
    } else if (sub === 'code' || sub === 'bridge') {
      operation = 'vscode';
      extra.push(access.tagsFor('plugin', 'vscode'));
    } else if (sub === 'gui') {
      operation = 'gui';
      extra.push(access.tagsFor('plugin', 'gui'));
    } else if (sub === 'hc' || sub === 'privacy') {
      operation = 'terminal';
    } else if (sub === undefined || sub === 'label' || sub === 'target' || sub === 'enabled' || sub === 'auth') {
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
  const p = /^\/api\/p\/([^/]+)(?:\/|$)/.exec(path);
  if (p) {
    const [, plugin] = p;
    return {
      tags: access.tagsFor('plugin', plugin),
      operation: pluginOperation(plugin),
      isBootstrapRead: false,
    };
  }

  // Access API & paired devices
  if (path === '/api/access/capabilities') {
    return { tags: [], isBootstrapRead: isRead };
  }
  if (path === '/api/access' || path.startsWith('/api/access/') || path === '/api/devices' || path.startsWith('/api/devices/')) {
    return { tags: [], operation: 'access', isBootstrapRead: false };
  }

  // Core Hub endpoints
  if (path === '/api/config' || path === '/api/ui/config' || path === '/api/backend/config' || path === '/ws' || path === '/api/ui/ws') {
    return { tags: [], isBootstrapRead: isRead };
  }
  if (path === '/api/v1/term') {
    return { tags: [], operation: 'terminal', isBootstrapRead: isRead };
  }
  if (path === '/api/machines' && isRead) {
    // Machine list discovery is allowed for mobile clients and tag-scoped users.
    return { tags: [], isBootstrapRead: true };
  }
  if (path === '/api/machines' || path.startsWith('/api/machines/') || path === '/api/ssh/hosts') {
    return { tags: [], operation: 'machines', isBootstrapRead: false };
  }
  if (
    path === '/api/settings' ||
    path.startsWith('/api/settings/') ||
    path === '/api/ui/settings' ||
    path === '/api/backend/settings' ||
    path.startsWith('/api/backend/settings/') ||
    path === '/api/keybindings'
  ) {
    return { tags: [], operation: isRead ? undefined : 'settings', isBootstrapRead: isRead };
  }
  if (path === '/api/gui') {
    return { tags: [], operation: 'gui', isBootstrapRead: false };
  }
  if (path === '/api/perf') {
    return { tags: [], operation: 'monitor', isBootstrapRead: false };
  }

  // Static web UI assets outside /api/
  if (!path.startsWith('/api/')) {
    return { tags: [], isBootstrapRead: isRead };
  }

  return { tags: [], isBootstrapRead: false };
}
