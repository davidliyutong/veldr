// Authorization types and policy constants (docs/features/08-web-access-and-security.md,
// SECURITY.md): ordered levels, tag-based grants, users, resource tags, device classes
// and pending pairing requests.
import type { Who } from '../audit.ts';
import type { Client } from '../http/env.ts';

export const LEVELS = ['view', 'operate', 'admin'] as const;
export type Level = (typeof LEVELS)[number];

/** The subject and the tag that match every user and every resource. */
export const ANY = '*';

export const DEVICE_CLASSES = ['desktop', 'mobile'] as const;
export type DeviceClass = (typeof DEVICE_CLASSES)[number];

/** Backend operation areas governed by device-class policy; each request's
 * comes from its route (target.ts). hub is the shell every client reads:
 * the hub's configuration, the caller's capabilities, the event channel, the
 * machine list, settings and the UI's assets. machines is the machines'
 * management, which includes the lifecycle of what runs on them (the
 * terminal core, the chat host), not the terminals and chats themselves. */
export const OPERATIONS = [
  'hub',
  'attention',
  'chat',
  'terminal',
  'files',
  'vault',
  'vscode',
  'gui',
  'forward',
  'git',
  'search',
  'monitor',
  'usage',
  'history',
  'ai',
  'whiteboard',
  'databases',
  'collab',
  'machines',
  'settings',
  'access',
] as const;
export type Operation = (typeof OPERATIONS)[number];

/** Operations permitted for mobile clients (v1): the hub's shell, the
 * attention inbox, chat read/write/approval, and the terminal protocol's
 * subscribe/input. Files, vault, VS Code, GUI windows, generic port
 * forwarding, agent collaboration, the machines' management (with the
 * terminal core's and chat host's lifecycle) and hub administration are
 * excluded. */
export const MOBILE_OPERATIONS_V1: ReadonlySet<Operation> = new Set<Operation>(['hub', 'attention', 'chat', 'terminal']);

export const RESOURCE_KINDS = ['machine', 'workspace', 'plugin'] as const;
export type ResourceKind = (typeof RESOURCE_KINDS)[number];

/** Pending pairing request limits: at most 16 pending entries, 24h TTL. */
export const MAX_PENDING_PAIR_REQUESTS = 16;
export const PAIR_REQUEST_TTL_MS = 24 * 60 * 60 * 1000;

/** Defensive storage caps for hub authorization tables. */
export const MAX_USERS = 256;
export const MAX_GRANTS = 1024;
export const MAX_TAGS_PER_RESOURCE = 32;

export interface Grant {
  /** A user's id as authenticated (proxy header or paired device), or ANY. */
  subject: string;
  /** A normalized tag selector (e.g. "*", "gpu", "machine:m1", "gpu,prod"). */
  tag: string;
  level: Level;
}

/** What a new database holds, and a hub without a database uses: every
 * user is admin on every resource. */
export const DEFAULT_GRANTS: readonly Grant[] = [{ subject: ANY, tag: ANY, level: 'admin' }];

export interface AccessUser {
  /** Unique user identifier (matched against Who.user and paired_devices.user). */
  id: string;
  /** Human-readable display name. */
  name: string;
  /** Optional baseline level across resources; null means grants-only. */
  defaultLevel: Level | null;
  /** Disabled users are denied all access immediately, overriding wildcard grants. */
  disabled: boolean;
  /** Epoch milliseconds. */
  createdAt: number;
  /** Epoch milliseconds. */
  updatedAt: number;
}

export interface CreateUserInput {
  id: string;
  name?: string;
  defaultLevel?: Level | null;
  disabled?: boolean;
}

export interface UpdateUserInput {
  name?: string;
  defaultLevel?: Level | null;
  disabled?: boolean;
}

export interface ResourceTag {
  kind: ResourceKind;
  resourceId: string;
  tag: string;
  createdAt: number;
}

export interface PendingPairRequest {
  id: string;
  /** Device static X25519 public key (hex or base64). */
  pubkey: string;
  deviceName: string;
  deviceClass: DeviceClass;
  /** Optional remote address or SSH target metadata for admin review. */
  remote?: string;
  createdAt: number;
  expiresAt: number;
}

export interface SubmitPairRequestInput {
  pubkey: string;
  deviceName: string;
  deviceClass: DeviceClass;
  remote?: string;
}

/** Passed to the paired_devices registration hook when an admin approves a pending request. */
export interface ApprovedPairDevice {
  requestId: string;
  pubkey: string;
  deviceName: string;
  deviceClass: DeviceClass;
  userId: string;
  approvedAt: number;
}

/** Callback invoked before removing an approved pending pairing request so the
 * paired_devices store (P5) can persist the approved device atomically. */
export type OnPairApproved = (device: ApprovedPairDevice) => void | Promise<void>;

export type PolicyDenialReason = 'user_disabled' | 'no_grant' | 'insufficient_level' | 'device_class_denied';

export interface PolicyCheckInput {
  /** User id string or request Who object. */
  user?: string | Who;
  /** Transport client kind ('desktop' for local built-in Hub; defaults to 'browser'). */
  client?: Client;
  /** Caller device class (defaults to 'desktop'). */
  deviceClass?: DeviceClass;
  /** Tags carried by the target resource. */
  resourceTags?: readonly string[];
  /** Minimum level needed for the action. */
  requiredLevel: Level;
  /** The backend operation category for device-class checks; without one a
   * mobile client is refused (deviceClassAllows). */
  operation?: Operation;
}

export interface PolicyDecision {
  allowed: boolean;
  level: Level | undefined;
  reason?: PolicyDenialReason;
}

export interface ResourceCapability {
  level: Level | null;
  tags: string[];
  canView: boolean;
  canOperate: boolean;
  canAdmin: boolean;
}

export interface CallerCapabilities {
  rev: number;
  user: string | null;
  client: Client;
  deviceClass: DeviceClass;
  level: Level | null;
  canAdmin: boolean;
  operations: Record<Operation, boolean>;
  machines: Record<string, ResourceCapability>;
  workspaces: Record<string, ResourceCapability>;
  plugins: Record<string, ResourceCapability>;
  tags?: {
    requested: string[];
    level: Level | null;
    canView: boolean;
    canOperate: boolean;
    canAdmin: boolean;
  };
}

export interface AccessSnapshot {
  users: AccessUser[];
  grants: Grant[];
  resourceTags: ResourceTag[];
  pendingPairRequests: PendingPairRequest[];
}

export interface AccessChangeEvent {
  rev: number;
  kind: 'reload' | 'user' | 'grant' | 'tags' | 'pair_request';
}

export const levelRank = (l: Level): number => LEVELS.indexOf(l);

export const isLevel = (v: unknown): v is Level => typeof v === 'string' && (LEVELS as readonly string[]).includes(v);

/** Whether have (none: undefined) allows what need does. */
export const atLeast = (have: Level | undefined, need: Level): boolean => have !== undefined && levelRank(have) >= levelRank(need);

export const isDeviceClass = (v: unknown): v is DeviceClass => typeof v === 'string' && (DEVICE_CLASSES as readonly string[]).includes(v);

export const isResourceKind = (v: unknown): v is ResourceKind => typeof v === 'string' && (RESOURCE_KINDS as readonly string[]).includes(v);

/** Whether deviceClass permits operation. A mobile client gets only the
 * operations its set names: a request of no category (a route target.ts does
 * not classify) is refused to it (fails closed). */
export function deviceClassAllows(deviceClass: DeviceClass, operation?: Operation): boolean {
  if (deviceClass === 'desktop') return true;
  return operation !== undefined && MOBILE_OPERATIONS_V1.has(operation);
}

/** Full map of operations allowed for deviceClass. */
export function operationsForDeviceClass(deviceClass: DeviceClass): Record<Operation, boolean> {
  const out = {} as Record<Operation, boolean>;
  for (const op of OPERATIONS) out[op] = deviceClassAllows(deviceClass, op);
  return out;
}
