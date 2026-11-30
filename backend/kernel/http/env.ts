// What a host hands the hub with each request, and what the hub's
// middleware works out from it for the handlers (Hono's bindings and
// variables).
import type { Context } from 'hono';
import type { DeviceClass, Level } from '../access/index.ts';
import type { AuditFields, Who } from '../audit.ts';
import type { ChannelOpen } from '../channel.ts';
import type { Machine } from '../machines/machine.ts';

/** The kinds of client the hub tells apart (SECURITY.md): the desktop
 * app's windows and browsers. VS Code's windows run on the UI's origin,
 * where their scripts can do whatever the page can, so each kind has its
 * own switch for them, and the hub applies the requesting client's. */
export type Client = 'desktop' | 'browser';

/** What the host knows of a request's connection. */
export interface Peer {
  /** The connection's remote address (an IP); undefined for a request that
   * did not come over a network (the desktop app's windows, in process:
   * a client on the hub's own host). */
  remote?: string;
  /** The request comes from the desktop app's windows: the host vouches
   * for it: the app's main process, which hands the hub in process the
   * requests of its windows (hosts/electron). The command line's clients
   * are browsers. */
  desktop: boolean;
  /** Authenticated user id from a paired hublink session (takes precedence
   * over proxy headers when set by an authenticated transport). */
  user?: string;
  /** Caller device class (P6/P7: 'desktop' | 'mobile'; defaults to 'desktop'). */
  deviceClass?: DeviceClass;
  /** Paired device id when the request arrived over a paired hublink session. */
  deviceId?: string;
  /** Session-derived 64-char hex vault verify key for authenticated paired-device hublink sessions (PLAN.md §6.8). */
  verifyKey?: string;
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
  /** A program of the hub's own host talking to its loopback address
   * directly, not through a proxy (guard.ts sameHost). */
  sameHost: boolean;
  /** The request's origin when the hub vouches that no other program
   * serves pages of it; "" otherwise (guard.ts trustedOrigin). */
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
}

export type Env = { Bindings: Peer; Variables: Vars };

export type Ctx = Context<Env>;
