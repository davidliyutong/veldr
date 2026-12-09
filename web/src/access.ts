// Effective authorization capabilities for the authenticated caller
// (backend/kernel/access, docs/features/08-web-access-and-security.md):
// global level, device class, allowed backend operations, and per-resource
// capabilities (machines, workspaces, plugins). Populated from /api/config
// and refreshed live on /ws {t: 'access'} events via GET /api/access/capabilities.
import { create } from 'zustand';

export type Level = 'view' | 'operate' | 'admin';
export type DeviceClass = 'desktop' | 'mobile';
export type ResourceKind = 'machine' | 'workspace' | 'plugin';

export type AccessOperation =
  | 'hub'
  | 'attention'
  | 'chat'
  | 'terminal'
  | 'files'
  | 'databases'
  | 'vault'
  | 'vscode'
  | 'gui'
  | 'forward'
  | 'git'
  | 'search'
  | 'monitor'
  | 'usage'
  | 'history'
  | 'ai'
  | 'whiteboard'
  | 'collab'
  | 'machines'
  | 'settings'
  | 'access';

export interface ResourceCapability {
  level: Level | null;
  tags: string[];
  canView: boolean;
  canOperate: boolean;
  canAdmin: boolean;
  /** A plugin's operation category, as the hub classifies its routes. */
  operation?: AccessOperation;
}

export interface CallerCapabilities {
  rev: number;
  user: string | null;
  client: 'desktop' | 'remote';
  deviceClass: DeviceClass;
  level: Level | null;
  canAdmin: boolean;
  operations: Partial<Record<AccessOperation, boolean>>;
  /** The operations a level of view permits; absent from a hub of an
   * earlier release, which let a viewer read everything. */
  viewOperations?: AccessOperation[];
  machines: Record<string, ResourceCapability>;
  workspaces: Record<string, ResourceCapability>;
  plugins: Record<string, ResourceCapability>;
}

export interface AccessEvent {
  rev?: number;
  kind?: string;
  level?: string | null;
}

const LEVELS: readonly Level[] = ['view', 'operate', 'admin'];

export const isLevel = (v: unknown): v is Level => typeof v === 'string' && (LEVELS as readonly string[]).includes(v);

/** Whether have allows at least need (view < operate < admin). */
export const levelAtLeast = (have: unknown, need: Level): boolean => isLevel(have) && LEVELS.indexOf(have) >= LEVELS.indexOf(need);

/** Whether a level lets the user view resources. */
export const canView = (level: unknown): boolean => isLevel(level);

/** Whether a level the hub sent lets the user change things; an absent or
 * unknown one does not (view only). */
export const canOperate = (level: unknown): boolean => level === 'operate' || level === 'admin';

/** Whether a level grants hub administrator privileges. */
export const canAdmin = (level: unknown): boolean => level === 'admin';

function capabilityFromLevel(level: Level | null, tags: string[] = []): ResourceCapability {
  return {
    level,
    tags,
    canView: canView(level),
    canOperate: canOperate(level),
    canAdmin: canAdmin(level),
  };
}

function normalizeResourceMap(raw: unknown): Record<string, ResourceCapability> {
  if (!raw || typeof raw !== 'object') return {};
  const out: Record<string, ResourceCapability> = {};
  for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!v || typeof v !== 'object') continue;
    const item = v as Record<string, unknown>;
    const level = isLevel(item.level) ? item.level : null;
    const tags = Array.isArray(item.tags) ? item.tags.filter((x): x is string => typeof x === 'string') : [];
    out[id] = {
      level,
      tags,
      canView: typeof item.canView === 'boolean' ? item.canView : canView(level),
      canOperate: typeof item.canOperate === 'boolean' ? item.canOperate : canOperate(level),
      canAdmin: typeof item.canAdmin === 'boolean' ? item.canAdmin : canAdmin(level),
      ...(typeof item.operation === 'string' ? { operation: item.operation as AccessOperation } : {}),
    };
  }
  return out;
}

function normalizeOperations(raw: unknown): Partial<Record<AccessOperation, boolean>> {
  if (!raw || typeof raw !== 'object') return {};
  const out: Partial<Record<AccessOperation, boolean>> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'boolean') out[k as AccessOperation] = v;
  }
  return out;
}

/** Parses a CallerCapabilities payload returned by /api/access/capabilities or /api/config. */
export function parseCapabilities(raw: unknown): CallerCapabilities | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const client = o.client === 'desktop' ? 'desktop' : 'remote';
  const deviceClass: DeviceClass = o.deviceClass === 'mobile' ? 'mobile' : 'desktop';
  const level = isLevel(o.level) ? o.level : null;
  const operations = normalizeOperations(o.operations);
  const canAdminFlag = typeof o.canAdmin === 'boolean' ? o.canAdmin : canAdmin(level) && operations.access !== false;
  return {
    rev: typeof o.rev === 'number' && Number.isFinite(o.rev) ? o.rev : 0,
    user: typeof o.user === 'string' && o.user ? o.user : null,
    client,
    deviceClass,
    level,
    canAdmin: canAdminFlag,
    operations,
    ...(Array.isArray(o.viewOperations)
      ? { viewOperations: o.viewOperations.filter((x): x is AccessOperation => typeof x === 'string') }
      : {}),
    machines: normalizeResourceMap(o.machines),
    workspaces: normalizeResourceMap(o.workspaces),
    plugins: normalizeResourceMap(o.plugins),
  };
}

/** Effective capability on a specific resource, falling back to global level
 * when the resource is not individually listed in the capability map. */
export function resourceCapability(caps: CallerCapabilities | null, kind: ResourceKind, id: string): ResourceCapability {
  if (!caps) return capabilityFromLevel(null);
  const map = kind === 'machine' ? caps.machines : kind === 'workspace' ? caps.workspaces : caps.plugins;
  if (id && map[id]) return map[id];
  return capabilityFromLevel(caps.level);
}

export const canViewResource = (caps: CallerCapabilities | null, kind: ResourceKind, id: string): boolean =>
  resourceCapability(caps, kind, id).canView;

export const canOperateResource = (caps: CallerCapabilities | null, kind: ResourceKind, id: string): boolean =>
  resourceCapability(caps, kind, id).canOperate;

export const canAdminResource = (caps: CallerCapabilities | null, kind: ResourceKind, id: string): boolean =>
  resourceCapability(caps, kind, id).canAdmin;

/** Whether the caller's device class permits op (defaults to true when operations map omits op). */
export const canPerformOperation = (caps: CallerCapabilities | null, op: AccessOperation): boolean => {
  if (!caps) return true;
  if (op in caps.operations) return caps.operations[op] === true;
  return caps.deviceClass !== 'mobile' || op === 'hub' || op === 'attention' || op === 'chat' || op === 'terminal';
};

/** Whether the caller may use op: its device class permits it, and its
 * level (on machine, else the hub's) is not one of view that does not (a
 * viewer observes terminals, agents and chats, and nothing else). The hub
 * decides; this only keeps what it refuses out of sight. */
export function canUseOperation(caps: CallerCapabilities | null, op: AccessOperation, machine?: string): boolean {
  if (!caps) return true;
  if (!canPerformOperation(caps, op)) return false;
  const level = machine ? resourceCapability(caps, 'machine', machine).level : caps.level;
  return level !== 'view' || !caps.viewOperations || caps.viewOperations.includes(op);
}

/** Whether the caller may use the plugin of this id, by its operation
 * category (a plugin the hub does not classify is not hidden). */
export function canUsePlugin(caps: CallerCapabilities | null, id: string): boolean {
  const op = caps?.plugins?.[id]?.operation;
  return !op || canUseOperation(caps, op);
}

export interface AccessStoreState {
  loaded: boolean;
  rev: number;
  capabilities: CallerCapabilities | null;
}

export const useAccess = create<AccessStoreState>(() => ({
  loaded: false,
  rev: 0,
  capabilities: null,
}));

const changeListeners = new Set<(ev: AccessEvent) => void>();

/** Subscribes to live /ws {t: 'access'} notifications (used by Access management UI). */
export function subscribeAccessChanges(fn: (ev: AccessEvent) => void): () => void {
  changeListeners.add(fn);
  return () => void changeListeners.delete(fn);
}

/** Dispatches a live /ws {t: 'access'} message to listeners. */
export function notifyAccessChanged(ev: AccessEvent): void {
  if (typeof ev.rev === 'number' && Number.isFinite(ev.rev)) {
    useAccess.setState((s) => (ev.rev! > s.rev ? { rev: ev.rev! } : s));
  }
  for (const fn of [...changeListeners]) fn(ev);
}

/** Populates the access store from a /api/config response (handles both full
 * capabilities payloads and legacy config responses with level only). */
export function applyConfigCapabilities(config: {
  level?: unknown;
  client?: unknown;
  device_class?: unknown;
  user?: unknown;
  capabilities?: unknown;
}): CallerCapabilities {
  const parsed = parseCapabilities(config.capabilities);
  if (parsed) {
    useAccess.setState({ loaded: true, rev: parsed.rev, capabilities: parsed });
    return parsed;
  }
  const level = isLevel(config.level) ? config.level : null;
  const client = config.client === 'desktop' ? 'desktop' : 'remote';
  const deviceClass: DeviceClass = config.device_class === 'mobile' ? 'mobile' : 'desktop';
  const fallback: CallerCapabilities = {
    rev: useAccess.getState().rev,
    user: typeof config.user === 'string' && config.user ? config.user : null,
    client,
    deviceClass,
    level,
    canAdmin: canAdmin(level) && deviceClass === 'desktop',
    operations: {},
    machines: {},
    workspaces: {},
    plugins: {},
  };
  useAccess.setState({ loaded: true, rev: fallback.rev, capabilities: fallback });
  return fallback;
}

/** Fetches GET /api/access/capabilities and updates the live access store. */
export async function loadCapabilities(): Promise<CallerCapabilities | null> {
  try {
    const r = await fetch('/api/access/capabilities');
    if (!r.ok) return null;
    const j = await r.json();
    const caps = parseCapabilities(j);
    if (!caps) return null;
    useAccess.setState({ loaded: true, rev: caps.rev, capabilities: caps });
    return caps;
  } catch {
    return null;
  }
}

/** Reactive hook: capability on a specific resource. */
export function useResourceAccess(kind: ResourceKind, id: string): ResourceCapability {
  const caps = useAccess((s) => s.capabilities);
  return resourceCapability(caps, kind, id);
}

/** Reactive hook: capability on a specific machine. */
export function useMachineAccess(id: string): ResourceCapability {
  return useResourceAccess('machine', id);
}

/** Reactive hook: whether the caller may operate globally or on (kind, id). */
export function useCanOperate(kind?: ResourceKind, id?: string): boolean {
  const caps = useAccess((s) => s.capabilities);
  if (!caps) return false;
  if (kind && id) return canOperateResource(caps, kind, id);
  return canOperate(caps.level);
}

/** Reactive hook: whether the caller is a hub administrator (and allowed by device class). */
export function useCanAdmin(): boolean {
  return useAccess((s) => s.capabilities?.canAdmin === true);
}

/** Reactive hook: whether the caller's device class permits an operation. */
export function useOperationAllowed(op: AccessOperation): boolean {
  const caps = useAccess((s) => s.capabilities);
  return canPerformOperation(caps, op);
}

/** Resets in-memory access store and listeners (tests only). */
export function resetAccessForTests(): void {
  changeListeners.clear();
  useAccess.setState({ loaded: false, rev: 0, capabilities: null });
}
