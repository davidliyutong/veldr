// Maps an HTTP request's path and method to its target resource tags and
// backend operation category for tag-based grant evaluation and device-class
// policy enforcement. Derived directly from the declarative route metadata
// compiled into `kernel/ownership.ts` (zero duplicate route tables); an
// unclassified path fails closed for mobile and view callers.
import { matchRouteAnyMethod, matchRouteWithParams, PLUGIN_OPERATIONS, type MatchedRoute, type RouteOperation } from '../ownership.ts';
import type { Access, Operation } from './index.ts';

// Compile-time check: zero-import RouteOperation in ownership.ts stays equal to Operation.
type AssertEqual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
const _assertOperationParity: AssertEqual<RouteOperation, Operation> = true;
void _assertOperationParity;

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

/** The default operation category of a plugin/feature (derived from `defineFeature`). */
export function pluginOperation(plugin: string): Operation | undefined {
  return PLUGIN_OPERATIONS[plugin];
}

function dedupe(lists: readonly (readonly string[])[]): string[] {
  const s = new Set<string>();
  for (const list of lists) for (const t of list) s.add(t);
  return [...s];
}

function tagsForMatch(matched: MatchedRoute, access: Access): string[] {
  const lists: string[][] = [];
  const { machineParam, pluginTag } = matched.rule;
  if (machineParam) {
    const id = matched.params[machineParam];
    if (id) lists.push(access.tagsFor('machine', id));
  }
  if (pluginTag) {
    lists.push(access.tagsFor('plugin', pluginTag));
  }
  return lists.length <= 1 ? (lists[0] ?? []) : dedupe(lists);
}

/** Resolves the resource tags and operation category of a request from the
 * generated declarative route table (`kernel/ownership.ts`). */
export function requestTarget(method: string, path: string, access: Access): RequestTarget {
  const m = method.toUpperCase();
  const isRead = m === 'GET' || m === 'HEAD';
  const lookupMethod = m === 'HEAD' ? 'GET' : m;

  const exact = matchRouteWithParams(lookupMethod, path);
  if (exact) {
    return {
      tags: tagsForMatch(exact, access),
      operation: exact.rule.operation,
      isBootstrapRead: Boolean(exact.rule.isBootstrapRead),
      ...(exact.rule.perMachinePlugin ? { perMachinePlugin: exact.rule.perMachinePlugin } : {}),
    };
  }

  // Unmatched method on a known non-shell route (e.g. POST to a GET-only collab
  // route) keeps its operation category while failing closed on shell ('hub')
  // routes such as POST /api/config or POST /ws.
  const any = matchRouteAnyMethod(path);
  if (any && any.rule.operation !== 'hub') {
    return {
      tags: tagsForMatch(any, access),
      operation: any.rule.operation,
      isBootstrapRead: false,
      ...(any.rule.perMachinePlugin ? { perMachinePlugin: any.rule.perMachinePlugin } : {}),
    };
  }

  // Fallback for synthetic/test plugin routes mounted on a known feature id
  // outside the static production route table (unknown plugins fail closed).
  const mp = /^\/api\/m\/([^/]+)\/p\/([^/]+)(?:\/|$)/.exec(path);
  if (mp) {
    const [, machineId, plugin] = mp;
    const operation = PLUGIN_OPERATIONS[plugin!];
    if (operation) {
      return {
        tags: dedupe([access.tagsFor('machine', machineId!), access.tagsFor('plugin', plugin!)]),
        operation,
        isBootstrapRead: false,
      };
    }
  }
  const gp = /^\/api\/p\/([^/]+)(?:\/|$)/.exec(path);
  if (gp) {
    const plugin = gp[1]!;
    const operation = PLUGIN_OPERATIONS[plugin];
    if (operation) {
      return {
        tags: access.tagsFor('plugin', plugin),
        operation,
        isBootstrapRead: false,
      };
    }
  }

  // Non-API paths: client-side GUI window pages (/m/:id/gui/...) still carry
  // machine+gui tags so viewers/mobile are refused before 404; other paths
  // outside /api/ are UI shell assets (read -> 'hub', write -> unclassified).
  if (!path.startsWith('/api/')) {
    const pm = /^\/m\/([^/]+)\/([^/]+)(?:\/|$)/.exec(path);
    if (pm) {
      const [, machineId, sub] = pm;
      if (sub === 'gui') {
        return {
          tags: dedupe([access.tagsFor('machine', machineId!), access.tagsFor('plugin', 'gui')]),
          operation: 'gui',
          isBootstrapRead: false,
        };
      }
      return { tags: access.tagsFor('machine', machineId!), isBootstrapRead: false };
    }
    return { tags: [], operation: isRead ? 'hub' : undefined, isBootstrapRead: isRead };
  }

  return { tags: [], isBootstrapRead: false };
}
