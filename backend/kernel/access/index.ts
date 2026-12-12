// Authorization (SECURITY.md, docs/features/08-web-access-and-security.md):
// what a user may do is given by the hub's grants and users table, kept in its
// SQLite database (store.ts), never by a command-line flag.
//
// A grant gives a subject (an authenticated user id or * for every user) a
// level (view < operate < admin) on resources matching a tag selector (* for
// every resource, a single tag such as "gpu" or "machine:m1", or a comma-
// separated multi-tag conjunction such as "gpu,prod"). Users in access_users
// may carry a default level and a disabled flag; disabling a user immediately
// revokes all access, overriding wildcard grants. The desktop app's built-in
// hub windows (client === 'desktop') are always admin.
//
// Mutations persist durably to SQLite (when store-backed), update in-memory
// state immediately without restart, and notify subscribers so open channels
// reconcile live.
import { randomBytes } from 'node:crypto';
import { PairingErrorCode } from '#shared/proto/hublink/pairing.ts';
import type { Who } from '../audit.ts';
import { Fail, forbidden } from '../fail.ts';
import type { Client, Ctx } from '../http/env.ts';
import { PairCodes, type ClaimPairCodeInput, type IssuePairCodeInput } from './paircodes.ts';
import { AccessStore } from './store.ts';
import {
  implicitResourceTags,
  matchesTagSelector,
  normalizeTagSelector,
  sanitizeDeviceName,
  sanitizeRemote,
  validPubkey,
  validResourceId,
  validSubject,
  validTagAtom,
  validUserId,
  validUserName,
} from './tags.ts';
import {
  ANY,
  atLeast,
  DEFAULT_GRANTS,
  deviceClassAllows,
  isDeviceClass,
  isLevel,
  isResourceKind,
  levelAllows,
  levelRank,
  MAX_GRANTS,
  MAX_PENDING_PAIR_REQUESTS,
  MAX_TAGS_PER_RESOURCE,
  MAX_USERS,
  operationsForDeviceClass,
  OWNER_USER,
  PAIR_REQUEST_TTL_MS,
  type AccessChangeEvent,
  type AccessSnapshot,
  type AccessUser,
  type ApprovedPairDevice,
  type CallerCapabilities,
  type CreateUserInput,
  type DeviceClass,
  type Grant,
  type Level,
  type OnPairApproved,
  type PairApprovalResult,
  type PairCodeView,
  type PendingPairRequest,
  type PolicyCheckInput,
  type PolicyDecision,
  type ResourceCapability,
  type ResourceKind,
  type ResourceTag,
  type SubmitPairRequestInput,
  type UpdateUserInput,
  VIEW_OPERATIONS,
} from './types.ts';
import { pluginOperation } from './target.ts';

export * from './types.ts';
export * from './tags.ts';
export {
  isLivePairCode,
  PairCodeFail,
  PairCodes,
  type ClaimPairCodeInput,
  type IssuePairCodeInput,
  type PairCodeOutcome,
} from './paircodes.ts';

/** Refuses callers below the hub's admin level. */
export function requireAdmin(c: Ctx): void {
  if (!atLeast(c.var.hubLevel, 'admin')) throw forbidden();
}

export interface AccessOptions {
  store?: AccessStore;
  users?: readonly AccessUser[];
  resourceTags?: readonly ResourceTag[];
  pendingPairRequests?: readonly PendingPairRequest[];
  /** Clock function (injectable for deterministic TTL tests). */
  now?: () => number;
  /** Hook invoked when an admin approves a pending pairing request (P5 paired_devices). */
  onPairApproved?: OnPairApproved;
}

function resourceKey(kind: ResourceKind, resourceId: string): string {
  return `${kind}\0${resourceId}`;
}

function capabilityOf(level: Level | undefined, tags: readonly string[]): ResourceCapability {
  return {
    level: level ?? null,
    tags: [...tags],
    canView: atLeast(level, 'view'),
    canOperate: atLeast(level, 'operate'),
    canAdmin: atLeast(level, 'admin'),
  };
}

export class Access {
  private readonly store?: AccessStore;
  private readonly now: () => number;
  private onPairApproved?: OnPairApproved;
  private _rev = 1;
  private grants: Grant[] = [];
  private users = new Map<string, AccessUser>();
  /** Map from `${kind}\0${resourceId}` -> sorted custom ResourceTag rows. */
  private resourceTags = new Map<string, ResourceTag[]>();
  /** Map from request id -> PendingPairRequest. */
  private pairRequests = new Map<string, PendingPairRequest>();
  /** In-flight pairing request and pairing code approvals, preventing concurrent double-approval races. */
  private readonly approving = new Set<string>();
  private readonly listeners = new Set<(ev: AccessChangeEvent) => void>();
  /** One-time pairing codes (in memory only). */
  readonly pairCodes: PairCodes;

  constructor(grants: readonly Grant[] = DEFAULT_GRANTS, opts: AccessOptions = {}) {
    this.store = opts.store;
    this.now = opts.now ?? (() => Date.now());
    this.onPairApproved = opts.onPairApproved;
    this.pairCodes = new PairCodes(this.now, () => this.emit('pair_code'));
    this.applySnapshot({
      grants: grants.filter((g) => isLevel(g.level)).map((g) => ({ ...g })),
      users: (opts.users ?? []).map((u) => ({ ...u })),
      resourceTags: (opts.resourceTags ?? []).map((t) => ({ ...t })),
      pendingPairRequests: (opts.pendingPairRequests ?? []).map((p) => ({ ...p })),
    });
  }

  /** Opens a SQLite-backed live Access instance at dbPath. */
  static open(dbPath: string, opts: Omit<AccessOptions, 'store'> = {}): Access {
    const store = AccessStore.open(dbPath);
    const now = opts.now ?? (() => Date.now());
    const snap = store.loadSnapshot(now());
    return new Access(snap.grants, {
      ...opts,
      store,
      now,
      users: snap.users,
      resourceTags: snap.resourceTags,
      pendingPairRequests: snap.pendingPairRequests,
    });
  }

  /** Monotonic revision counter bumped on every mutation or reload. */
  get rev(): number {
    return this._rev;
  }

  /** Whether the underlying database is read-only (migrated by a newer version). */
  get readOnly(): boolean {
    return this.store?.readOnly ?? false;
  }

  /** Subscribes to live authorization changes; returns an unsubscribe function. */
  onChange(fn: (ev: AccessChangeEvent) => void): () => void {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }

  /** Registers or clears the callback invoked when an admin approves a pending
   * pairing request (used by P5 to insert into paired_devices). */
  setOnPairApproved(fn: OnPairApproved | undefined): void {
    this.onPairApproved = fn;
  }

  /** Tells the subscribers (the open pages' /ws, the hublink server) that
   * something of kind changed that Access does not hold itself (the hub's
   * remote publishing). */
  notify(kind: AccessChangeEvent['kind']): void {
    this.emit(kind);
  }

  private emit(kind: AccessChangeEvent['kind']): void {
    this._rev++;
    const ev: AccessChangeEvent = { rev: this._rev, kind };
    for (const fn of [...this.listeners]) fn(ev);
  }

  private applySnapshot(snap: AccessSnapshot): void {
    this.grants = snap.grants.filter((g) => isLevel(g.level)).map((g) => ({ subject: g.subject, tag: g.tag, level: g.level }));
    this.users.clear();
    for (const u of snap.users) this.users.set(u.id, { ...u });
    this.resourceTags.clear();
    for (const rt of snap.resourceTags) {
      const k = resourceKey(rt.kind, rt.resourceId);
      const list = this.resourceTags.get(k);
      if (list) list.push({ ...rt });
      else this.resourceTags.set(k, [{ ...rt }]);
    }
    this.pairRequests.clear();
    const now = this.now();
    for (const req of snap.pendingPairRequests) {
      if (req.expiresAt > now) this.pairRequests.set(req.id, { ...req });
    }
  }

  /** Reloads users, grants, resource tags and pending pairing requests from
   * SQLite immediately without restart. No-op when purely in-memory. */
  reload(): void {
    if (!this.store) return;
    this.applySnapshot(this.store.loadSnapshot(this.now()));
    this.emit('reload');
  }

  /** Whether any grant names a specific subject (other than *) or any named
   * user exists in access_users. */
  hasNamedSubjects(): boolean {
    return this.grants.some((g) => g.subject !== ANY) || this.users.size > 0;
  }

  getUser(id: string): AccessUser | undefined {
    const u = this.users.get(id);
    return u ? { ...u } : undefined;
  }

  /** Whether who corresponds to a disabled record in access_users. */
  isUserDisabled(who: Who): boolean {
    if (!who.user) return false;
    return this.users.get(who.user)?.disabled === true;
  }

  /** Whether who (from client) has any applicable grant on at least one tag
   * or resource (used to let tag-scoped users bootstrap discovery reads). */
  hasAnyGrant(who: Who, client: Client): boolean {
    if (client === 'desktop') return true;
    if (this.isUserDisabled(who)) return false;
    const user = who.user ? this.users.get(who.user) : undefined;
    if (user?.defaultLevel) return true;
    return this.grants.some((g) => g.subject === ANY || (who.user !== undefined && g.subject === who.user));
  }

  /** Whether who (from client) holds at least one grant at minLevel or above
   * that can apply to plugin on some machine (i.e. not restricted to a
   * different plugin:<other> tag). Used for multi-machine global plugin routes
   * whose handlers enforce Caller.machineLevel per machine. */
  hasPluginMachineGrant(who: Who, client: Client, plugin: string, minLevel: Level): boolean {
    if (client === 'desktop') return true;
    if (this.isUserDisabled(who)) return false;
    const user = who.user ? this.users.get(who.user) : undefined;
    if (user?.defaultLevel && atLeast(user.defaultLevel, minLevel)) return true;
    const pluginTag = `plugin:${plugin}`;
    return this.grants.some((g) => {
      if (g.subject !== ANY && (who.user === undefined || g.subject !== who.user)) return false;
      if (!atLeast(g.level, minLevel)) return false;
      if (g.tag === ANY) return true;
      const atoms = g.tag.split(',');
      return atoms.every((a) => !a.startsWith('plugin:') || a === 'plugin:*' || a === pluginTag);
    });
  }

  /** The level of who, from client, on a resource that carries tags;
   * undefined when the user is disabled or no grant applies. */
  levelOf(who: Who, client: Client, tags: readonly string[] = []): Level | undefined {
    if (client === 'desktop') return 'admin';
    if (this.isUserDisabled(who)) return undefined;
    const user = who.user ? this.users.get(who.user) : undefined;
    let best: Level | undefined = user?.defaultLevel ?? undefined;
    for (const g of this.grants) {
      if (g.subject !== ANY && g.subject !== who.user) continue;
      if (!matchesTagSelector(g.tag, tags)) continue;
      if (best === undefined || levelRank(g.level) > levelRank(best)) best = g.level;
    }
    return best;
  }

  /** Unified authorization policy check combining user disabled status,
   * tag-based grant level, requiredLevel and device-class operation policy. */
  evaluate(input: PolicyCheckInput): PolicyDecision {
    const client: Client = input.client ?? 'remote';
    const deviceClass: DeviceClass = client === 'desktop' ? 'desktop' : (input.deviceClass ?? 'desktop');
    const who: Who = typeof input.user === 'string' ? (input.user ? { user: input.user } : {}) : (input.user ?? {});

    if (client === 'desktop') {
      return { allowed: true, level: 'admin' };
    }
    if (this.isUserDisabled(who)) {
      return { allowed: false, level: undefined, reason: 'user_disabled' };
    }
    const level = this.levelOf(who, client, input.resourceTags ?? []);
    if (level === undefined) {
      return { allowed: false, level: undefined, reason: 'no_grant' };
    }
    if (!atLeast(level, input.requiredLevel) || !levelAllows(level, input.operation)) {
      return { allowed: false, level, reason: 'insufficient_level' };
    }
    if (!deviceClassAllows(deviceClass, input.operation)) {
      return { allowed: false, level, reason: 'device_class_denied' };
    }
    return { allowed: true, level };
  }

  /** Custom tags explicitly assigned to (kind, resourceId). */
  customTagsOf(kind: ResourceKind, resourceId: string): string[] {
    return (this.resourceTags.get(resourceKey(kind, resourceId)) ?? []).map((r) => r.tag);
  }

  /** Full effective tag set for a resource: implicit identity tags, custom
   * tags from access_resource_tags, and any inherited extraTags. */
  tagsFor(kind: ResourceKind, resourceId: string, extraTags: readonly string[] = []): string[] {
    const out = new Set<string>(implicitResourceTags(kind, resourceId));
    for (const t of this.customTagsOf(kind, resourceId)) out.add(t);
    for (const t of extraTags) out.add(t);
    return [...out];
  }

  private resourceIdsOf(kind: ResourceKind): string[] {
    const prefix = `${kind}\0`;
    const ids: string[] = [];
    for (const key of this.resourceTags.keys()) {
      if (key.startsWith(prefix)) ids.push(key.slice(prefix.length));
    }
    return ids.sort();
  }

  /** Effective per-resource capabilities for an authenticated caller so the UI
   * can accurately gate controls without duplicating authorization logic. */
  capabilitiesFor(
    who: Who,
    client: Client,
    opts: {
      deviceClass?: DeviceClass;
      machineIds?: readonly string[];
      workspaceIds?: readonly string[];
      pluginIds?: readonly string[];
      requestedTags?: readonly string[];
    } = {},
  ): CallerCapabilities {
    const deviceClass: DeviceClass = client === 'desktop' ? 'desktop' : (opts.deviceClass ?? 'desktop');
    const disabled = client !== 'desktop' && this.isUserDisabled(who);
    const level = this.levelOf(who, client, []);
    const operations = operationsForDeviceClass(deviceClass);
    const canAdmin = !disabled && atLeast(level, 'admin') && deviceClassAllows(deviceClass, 'access');

    const machines: Record<string, ResourceCapability> = {};
    const machineIds = new Set<string>([...(opts.machineIds ?? []), ...this.resourceIdsOf('machine')]);
    for (const id of [...machineIds].sort()) {
      const mLevel = this.levelOf(who, client, this.tagsFor('machine', id));
      machines[id] = capabilityOf(mLevel, this.customTagsOf('machine', id));
    }

    const workspaces: Record<string, ResourceCapability> = {};
    const workspaceIds = new Set<string>([...(opts.workspaceIds ?? []), ...this.resourceIdsOf('workspace')]);
    for (const id of [...workspaceIds].sort()) {
      const slash = id.indexOf('/');
      const inherited = slash > 0 ? this.tagsFor('machine', id.slice(0, slash)) : [];
      const wLevel = this.levelOf(who, client, this.tagsFor('workspace', id, inherited));
      workspaces[id] = capabilityOf(wLevel, this.customTagsOf('workspace', id));
    }

    const plugins: Record<string, ResourceCapability> = {};
    const pluginIds = new Set<string>([...(opts.pluginIds ?? []), ...this.resourceIdsOf('plugin')]);
    for (const id of [...pluginIds].sort()) {
      const pLevel = this.levelOf(who, client, this.tagsFor('plugin', id));
      const operation = pluginOperation(id);
      plugins[id] = { ...capabilityOf(pLevel, this.customTagsOf('plugin', id)), ...(operation ? { operation } : {}) };
    }

    const out: CallerCapabilities = {
      rev: this._rev,
      user: who.user ?? null,
      client,
      deviceClass,
      level: level ?? null,
      canAdmin,
      operations,
      viewOperations: [...VIEW_OPERATIONS],
      machines,
      workspaces,
      plugins,
    };

    if (opts.requestedTags && opts.requestedTags.length > 0) {
      const tLevel = this.levelOf(who, client, opts.requestedTags);
      out.tags = {
        requested: [...opts.requestedTags],
        level: tLevel ?? null,
        canView: atLeast(tLevel, 'view'),
        canOperate: atLeast(tLevel, 'operate'),
        canAdmin: atLeast(tLevel, 'admin'),
      };
    }

    return out;
  }

  // ---- Users (access_users) ----

  listUsers(): AccessUser[] {
    return [...this.users.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map((u) => ({ ...u }));
  }

  createUser(input: CreateUserInput): AccessUser {
    const now = this.now();
    let user: AccessUser;
    if (this.store) {
      user = this.store.createUser(input, now);
    } else {
      const id = input.id.trim();
      if (!validUserId(id)) throw new Fail('invalid', 400, 'invalid user id');
      const name = (input.name ?? id).trim() || id;
      if (!validUserName(name)) throw new Fail('invalid', 400, 'invalid user name');
      const defaultLevel = input.defaultLevel ?? null;
      if (defaultLevel !== null && !isLevel(defaultLevel)) throw new Fail('invalid', 400, 'invalid default level');
      if (this.users.has(id)) throw new Fail('already_exists', 409, `user ${id} already exists`);
      if (this.users.size >= MAX_USERS) throw new Fail('limit_exceeded', 400, `at most ${MAX_USERS} users allowed`);
      user = { id, name, defaultLevel, disabled: Boolean(input.disabled), createdAt: now, updatedAt: now };
    }
    this.users.set(user.id, { ...user });
    this.emit('user');
    return { ...user };
  }

  updateUser(id: string, input: UpdateUserInput): AccessUser {
    const now = this.now();
    let user: AccessUser;
    if (this.store) {
      user = this.store.updateUser(id, input, now);
    } else {
      const cur = this.users.get(id);
      if (!cur) throw new Fail('not_found', 404, `unknown user ${id}`);
      let name = cur.name;
      if (input.name !== undefined) {
        name = input.name.trim();
        if (!name || !validUserName(name)) throw new Fail('invalid', 400, 'invalid user name');
      }
      let defaultLevel = cur.defaultLevel;
      if (input.defaultLevel !== undefined) {
        if (input.defaultLevel !== null && !isLevel(input.defaultLevel)) throw new Fail('invalid', 400, 'invalid default level');
        defaultLevel = input.defaultLevel;
      }
      const disabled = input.disabled !== undefined ? Boolean(input.disabled) : cur.disabled;
      user = { id: cur.id, name, defaultLevel, disabled, createdAt: cur.createdAt, updatedAt: now };
    }
    this.users.set(user.id, { ...user });
    this.emit('user');
    return { ...user };
  }

  deleteUser(id: string, opts: { removeGrants?: boolean } = {}): void {
    const removeGrants = opts.removeGrants ?? true;
    if (this.store) {
      if (!this.store.deleteUser(id, { removeGrants })) throw new Fail('not_found', 404, `unknown user ${id}`);
    } else {
      if (!this.users.has(id)) throw new Fail('not_found', 404, `unknown user ${id}`);
    }
    this.users.delete(id);
    if (removeGrants) this.grants = this.grants.filter((g) => g.subject !== id);
    this.emit('user');
  }

  // ---- Grants (access_grants) ----

  listGrants(): Grant[] {
    return this.grants
      .map((g) => ({ ...g }))
      .sort((a, b) => (a.subject === b.subject ? (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0) : a.subject < b.subject ? -1 : 1));
  }

  setGrant(grant: Grant): Grant {
    let saved: Grant;
    if (this.store) {
      saved = this.store.setGrant(grant);
    } else {
      const subject = grant.subject.trim();
      if (!validSubject(subject)) throw new Fail('invalid', 400, 'invalid subject');
      const tag = normalizeTagSelector(grant.tag);
      if (!tag) throw new Fail('invalid', 400, 'invalid tag selector');
      if (!isLevel(grant.level)) throw new Fail('invalid', 400, 'invalid level');
      const existing = this.grants.find((g) => g.subject === subject && g.tag === tag);
      if (!existing && this.grants.length >= MAX_GRANTS) {
        throw new Fail('limit_exceeded', 400, `at most ${MAX_GRANTS} grants allowed`);
      }
      saved = { subject, tag, level: grant.level };
    }
    const idx = this.grants.findIndex((g) => g.subject === saved.subject && g.tag === saved.tag);
    if (idx >= 0) this.grants[idx] = { ...saved };
    else this.grants.push({ ...saved });
    this.emit('grant');
    return { ...saved };
  }

  deleteGrant(subject: string, tag: string): void {
    const sub = subject.trim();
    const normTag = normalizeTagSelector(tag) ?? tag.trim();
    if (this.store) {
      if (!this.store.deleteGrant(sub, normTag)) throw new Fail('not_found', 404, `no grant for ${sub} on ${normTag}`);
    } else {
      const idx = this.grants.findIndex((g) => g.subject === sub && g.tag === normTag);
      if (idx < 0) throw new Fail('not_found', 404, `no grant for ${sub} on ${normTag}`);
    }
    this.grants = this.grants.filter((g) => !(g.subject === sub && g.tag === normTag));
    this.emit('grant');
  }

  // ---- Resource Tags (access_resource_tags) ----

  listResourceTags(filter?: { kind?: ResourceKind; resourceId?: string }): ResourceTag[] {
    const out: ResourceTag[] = [];
    for (const rows of this.resourceTags.values()) {
      for (const r of rows) {
        if (filter?.kind && r.kind !== filter.kind) continue;
        if (filter?.resourceId && r.resourceId !== filter.resourceId) continue;
        out.push({ ...r });
      }
    }
    return out.sort((a, b) =>
      a.kind !== b.kind
        ? a.kind < b.kind
          ? -1
          : 1
        : a.resourceId !== b.resourceId
          ? a.resourceId < b.resourceId
            ? -1
            : 1
          : a.tag < b.tag
            ? -1
            : a.tag > b.tag
              ? 1
              : 0,
    );
  }

  setResourceTags(kind: ResourceKind, resourceId: string, tags: readonly string[]): string[] {
    const now = this.now();
    const rid = resourceId.trim();
    let saved: string[];
    if (this.store) {
      saved = this.store.setResourceTags(kind, rid, tags, now);
    } else {
      if (!isResourceKind(kind)) throw new Fail('invalid', 400, 'invalid resource kind');
      if (!validResourceId(rid)) throw new Fail('invalid', 400, 'invalid resource id');
      const unique = new Set<string>();
      for (const raw of tags) {
        const t = raw.trim();
        if (!validTagAtom(t)) throw new Fail('invalid', 400, `invalid tag ${JSON.stringify(raw)}`);
        unique.add(t);
      }
      if (unique.size > MAX_TAGS_PER_RESOURCE) {
        throw new Fail('limit_exceeded', 400, `at most ${MAX_TAGS_PER_RESOURCE} tags per resource`);
      }
      saved = [...unique].sort();
    }
    const key = resourceKey(kind, rid);
    if (saved.length === 0) this.resourceTags.delete(key);
    else
      this.resourceTags.set(
        key,
        saved.map((tag) => ({ kind, resourceId: rid, tag, createdAt: now })),
      );
    this.emit('tags');
    return [...saved];
  }

  deleteResourceTags(kind: ResourceKind, resourceId: string, tag?: string): void {
    const rid = resourceId.trim();
    if (!isResourceKind(kind)) throw new Fail('invalid', 400, 'invalid resource kind');
    if (!validResourceId(rid)) throw new Fail('invalid', 400, 'invalid resource id');
    if (this.store) {
      this.store.deleteResourceTags(kind, rid, tag);
    }
    const key = resourceKey(kind, rid);
    if (!tag) {
      this.resourceTags.delete(key);
    } else {
      const t = tag.trim();
      const rest = (this.resourceTags.get(key) ?? []).filter((r) => r.tag !== t);
      if (rest.length === 0) this.resourceTags.delete(key);
      else this.resourceTags.set(key, rest);
    }
    this.emit('tags');
  }

  // ---- Pending Pairing Requests (ready for P5 dial hookup) ----

  /** Removes expired pending pairing requests and returns how many were pruned. */
  pruneExpiredPairRequests(): number {
    const now = this.now();
    let pruned = 0;
    if (this.store && !this.store.readOnly) {
      pruned = this.store.pruneExpiredPairRequests(now);
    }
    for (const [id, req] of this.pairRequests) {
      if (req.expiresAt <= now) {
        this.pairRequests.delete(id);
        if (!this.store) pruned++;
      }
    }
    return pruned;
  }

  listPendingPairRequests(): PendingPairRequest[] {
    this.pruneExpiredPairRequests();
    return [...this.pairRequests.values()].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1)).map((r) => ({ ...r }));
  }

  /** Submits a pending pairing request from an unknown device (max 16 active,
   * 24h TTL). Re-submitting with the same pubkey updates metadata without
   * extending expiresAt or consuming a new slot. */
  submitPairRequest(input: SubmitPairRequestInput): PendingPairRequest {
    const now = this.now();
    this.pruneExpiredPairRequests();
    let saved: PendingPairRequest;
    if (this.store) {
      saved = this.store.submitPairRequest(input, now);
    } else {
      const pubkey = input.pubkey.trim();
      if (!validPubkey(pubkey)) throw new Fail('invalid', 400, 'invalid device public key');
      const deviceName = sanitizeDeviceName(input.deviceName);
      if (!deviceName) throw new Fail('invalid', 400, 'invalid device name');
      if (!isDeviceClass(input.deviceClass)) throw new Fail('invalid', 400, 'invalid device class');
      const remote = sanitizeRemote(input.remote);
      const existing = [...this.pairRequests.values()].find((r) => r.pubkey === pubkey);
      if (existing) {
        saved = {
          id: existing.id,
          pubkey,
          deviceName,
          deviceClass: input.deviceClass,
          ...(remote ? { remote } : {}),
          createdAt: existing.createdAt,
          expiresAt: existing.expiresAt,
        };
      } else {
        if (this.pairRequests.size >= MAX_PENDING_PAIR_REQUESTS) {
          throw new Fail('pair_requests_full', 429, `at most ${MAX_PENDING_PAIR_REQUESTS} pending pairing requests allowed`);
        }
        const id = randomBytes(8).toString('hex');
        saved = {
          id,
          pubkey,
          deviceName,
          deviceClass: input.deviceClass,
          ...(remote ? { remote } : {}),
          createdAt: now,
          expiresAt: now + PAIR_REQUEST_TTL_MS,
        };
      }
    }
    this.pairRequests.set(saved.id, { ...saved });
    this.emit('pair_request');
    return { ...saved };
  }

  /** Approves pending pairing request id and binds it to userId. Invokes
   * onApproved (or the instance's onPairApproved hook for paired_devices)
   * before deleting the pending entry so a failed registration preserves the
   * pending request. Refuses read-only databases before invoking hooks and
   * rejects concurrent duplicate approvals for the same request id. */
  async approvePairRequest(id: string, userId: string, onApproved?: OnPairApproved): Promise<ApprovedPairDevice> {
    if (this.readOnly) {
      throw new Fail('database_read_only', 409, 'access database was migrated by a newer version and is read-only');
    }
    const now = this.now();
    this.pruneExpiredPairRequests();
    const req = this.pairRequests.get(id);
    if (!req || req.expiresAt <= now) {
      throw new Fail('not_found', 404, `pending pairing request ${id} not found or expired`);
    }
    if (this.approving.has(req.id)) {
      throw new Fail('conflict', 409, `pairing request ${req.id} approval is already in progress`);
    }
    const uid = userId.trim();
    if (!validUserId(uid)) throw new Fail('invalid', 400, 'invalid user id');

    const approved: ApprovedPairDevice = {
      requestId: req.id,
      pubkey: req.pubkey,
      deviceName: req.deviceName,
      deviceClass: req.deviceClass,
      userId: uid,
      approvedAt: now,
      via: 'pair_request',
    };
    this.approving.add(req.id);
    try {
      this.ensurePairingUser(uid);
      const hook = onApproved ?? this.onPairApproved;
      if (hook) await hook(approved);

      if (this.store) this.store.deletePendingPairRequest(req.id);
      this.pairRequests.delete(req.id);
      this.pairCodes.releaseClaimsOf(req.pubkey);
      this.emit('pair_request');
      return approved;
    } finally {
      this.approving.delete(req.id);
    }
  }

  /** The enabled user a device is bound to when paired: an existing one,
   * or `owner`, created when missing (a new database has no users).
   * Throws unknown_user, user_disabled, database_read_only. */
  ensurePairingUser(uid: string): AccessUser {
    const existing = this.users.get(uid);
    if (existing) {
      if (existing.disabled) throw new Fail('user_disabled', 400, `user ${uid} is disabled`);
      return { ...existing };
    }
    if (uid !== OWNER_USER) throw new Fail('unknown_user', 404, `unknown user ${uid}`);
    if (this.readOnly) {
      throw new Fail('database_read_only', 409, 'access database was migrated by a newer version and is read-only');
    }
    return this.createUser({ id: OWNER_USER, name: OWNER_USER });
  }

  /** Removes the pending pairing requests of pubkey (paired another way). */
  private dropPairRequestsOf(pubkey: string): void {
    let dropped = false;
    for (const [id, req] of this.pairRequests) {
      if (req.pubkey !== pubkey) continue;
      if (this.store && !this.store.readOnly) this.store.deletePendingPairRequest(id);
      this.pairRequests.delete(id);
      dropped = true;
    }
    if (dropped) this.emit('pair_request');
  }

  // ---- One-time pairing codes (paircodes.ts) ----

  /** Issues a pairing code binding a device to user (owner, or an existing
   * enabled user). Throws invalid, unknown_user, user_disabled,
   * pairing_codes_full. */
  issuePairCode(input: IssuePairCodeInput): { view: PairCodeView; secret: string } {
    const user = input.user.trim();
    if (!validUserId(user)) throw new Fail('invalid', 400, 'invalid user id');
    if (!isDeviceClass(input.deviceClass)) throw new Fail('invalid', 400, 'invalid device class');
    const existing = this.users.get(user);
    if (existing?.disabled) throw new Fail('user_disabled', 400, `user ${user} is disabled`);
    if (!existing && user !== OWNER_USER) throw new Fail('unknown_user', 404, `unknown user ${user}`);
    return this.pairCodes.issue({ ...input, user });
  }

  /** A device presents a pairing code (PairCodes.claim). */
  claimPairCode(input: ClaimPairCodeInput): PairCodeView {
    return this.pairCodes.claim(input);
  }

  /** Approves the claim of pairing code cid: registers the device through
   * the onPairApproved hook (via pair_code), then drops the device's
   * pending pair requests and other claims. Concurrent approvals of one
   * code: one succeeds, the others fail conflict. Throws not_found,
   * pairing_code_not_claimed, pairing_code_expired, conflict,
   * unknown_user, user_disabled, database_read_only. */
  async approvePairCode(cid: string): Promise<{ approved: ApprovedPairDevice & PairApprovalResult; code: PairCodeView }> {
    if (this.readOnly) {
      throw new Fail('database_read_only', 409, 'access database was migrated by a newer version and is read-only');
    }
    const key = `code:${cid}`;
    const view = this.pairCodes.get(cid);
    if (!view) throw new Fail('not_found', 404, `pairing code ${cid} not found`);
    if (this.approving.has(key)) throw new Fail('conflict', 409, `pairing code ${cid} approval is already in progress`);
    if (view.state === 'waiting') throw new Fail(PairingErrorCode.CodeNotClaimed, 409, `no device has claimed pairing code ${cid}`);
    if (view.state === 'expired') throw new Fail(PairingErrorCode.CodeExpired, 410, `pairing code ${cid} has expired`);
    if (view.state !== 'claimed' || !view.claim) throw new Fail('conflict', 409, `pairing code ${cid} was already decided`);
    const claim = view.claim;
    this.approving.add(key);
    try {
      this.ensurePairingUser(view.user);
      const approved: ApprovedPairDevice = {
        requestId: cid,
        pubkey: claim.pubkey,
        deviceName: claim.deviceName,
        deviceClass: view.deviceClass,
        userId: view.user,
        approvedAt: this.now(),
        via: 'pair_code',
      };
      const result = this.onPairApproved ? await this.onPairApproved(approved) : undefined;
      const deviceId = result?.deviceId ?? '';
      const code = this.pairCodes.markApproved(cid, deviceId, claim.pubkey);
      this.dropPairRequestsOf(claim.pubkey);
      this.pairCodes.releaseClaimsOf(claim.pubkey, cid);
      return { approved: { ...approved, deviceId }, code };
    } finally {
      this.approving.delete(key);
    }
  }

  /** Withdraws pairing code cid (an unclaimed one is cancelled, a claimed
   * one rejected). Throws not_found, conflict (being approved). */
  cancelPairCode(cid: string): PairCodeView {
    if (this.approving.has(`code:${cid}`)) throw new Fail('conflict', 409, `pairing code ${cid} approval is in progress`);
    return this.pairCodes.cancel(cid);
  }

  /** Rejects and removes a pending pairing request. */
  rejectPairRequest(id: string): void {
    this.pruneExpiredPairRequests();
    if (this.approving.has(id)) {
      throw new Fail('conflict', 409, `pairing request ${id} approval is in progress`);
    }
    if (!this.pairRequests.has(id)) {
      throw new Fail('not_found', 404, `pending pairing request ${id} not found or expired`);
    }
    if (this.store) this.store.deletePendingPairRequest(id);
    this.pairRequests.delete(id);
    this.emit('pair_request');
  }
}
