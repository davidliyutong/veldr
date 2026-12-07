// What a host hands the hub with each request, and what the hub's
// middleware works out from it for the handlers (Hono's bindings and
// variables).
import type { Context } from 'hono';
import type { DeviceClass, Level } from '../access/index.ts';
import type { AuditFields, Who } from '../audit.ts';
import type { ChannelOpen } from '../channel.ts';
import type { Machine } from '../machines/machine.ts';

/** The kind of client reaching the hub: `'desktop'` is strictly the built-in
 * desktop app hub's own windows (always `admin`, in-process stdio bridge);
 * `'remote'` is every other caller, the paired devices arriving over
 * authenticated hublink sessions, whose grants come from
 * `backend/kernel/access`. */
export type Client = 'desktop' | 'remote';

/** What the host knows of a request's connection. */
export interface Peer {
  /** The connection's remote address (an IP), for the audit log, the vault's
   * access log and rate limits; undefined for a request that did not come
   * over a network (the desktop app's built-in hub windows). No guard or
   * authorization decision rests on it. */
  remote?: string;
  /** The request comes from the desktop app's built-in hub windows: the app's
   * main process vouches for it over the private stdio bridge. Always false on
   * remote hublink sessions. */
  desktop: boolean;
  /** Authenticated user id from a paired hublink session (`paired_devices.user`). */
  user?: string;
  /** Caller device class (P6/P7: 'desktop' | 'mobile'; defaults to 'desktop'). */
  deviceClass?: DeviceClass;
  /** Paired device id when the request arrived over a paired hublink session. */
  deviceId?: string;
  /** Session-derived 64-char hex vault verify key for authenticated paired-device hublink sessions (PLAN.md §6.8). */
  verifyKey?: string;
  /** Present on a request over a paired hublink session: sets whether the
   * client of that session shows its app (a phone's page visible) until the
   * session ends or it says otherwise; a session starts shown. A phone's
   * lock-screen notifications are held back while one of its sessions is
   * shown (kernel/devices/push.ts). */
  presence?: (foreground: boolean) => void;
  /** Present on a WebSocket upgrade: adopts the connection as a channel
   * and gives the answer the host expects. compress asks for messages
   * compressed (permessage-deflate) where the client offers it. */
  upgrade?: (open: ChannelOpen, opts?: { compress?: boolean }) => Response;
}

export interface Vars {
  client: Client;
  /** Caller device class ('desktop' for built-in desktop windows). */
  deviceClass: DeviceClass;
  /** The user's effective level (../access) on the request's target resource. */
  level: Level;
  /** The user's untagged global hub level (undefined for tag-only users on
   * discovery bootstrap reads). */
  hubLevel: Level | undefined;
  /** Resource tags evaluated for this request. */
  resourceTags: readonly string[];
  /** True for the built-in desktop hub's own windows only (they run on the
   * hub's host); false for every other caller, hublink sessions included. */
  sameHost: boolean;
  /** The request's origin when explicitly trusted by this hub; "" otherwise. */
  trustedOrigin: string;
  who: Who;
  /** What a mutating route acted on, for its audit record (a path, a
   * name; never secrets or contents). */
  audit: AuditFields;
  /** The machine of a route below /api/m/:id. */
  machine: Machine;
  /** The audit event a mutating route's handler chose instead of the
   * route's. */
  event?: string;
  /** Set by a mutating route's handler that found nothing to change (a
   * value reported again as it is): its success is not audited, a
   * refusal or failure still is. */
  unchanged?: boolean;
}

export type Env = { Bindings: Peer; Variables: Vars };

export type Ctx = Context<Env>;
