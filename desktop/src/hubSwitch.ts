// Switching the main window to another hub (hubs.switchWindowHub): the
// switch replaces the main window and closes every detached tab window,
// whose pages go with them, so it first asks each page about its unsaved
// changes (closeGuard.ts confirm, one at a time) and replaces the windows
// only once every page has let go. A page that stays cancels the switch:
// every window, and what is unsaved in it, stays as it was. One switch
// asks at a time; another asked for meanwhile is refused.

import { confirmAll, type CloseGuard } from './closeGuard';

export interface HubSwitchDeps {
  /** Whether the main window may show hubId now: the hub served, not
   * quitting, and a hub the app knows. */
  canSwitch(hubId: string): boolean;
  /** The hub the main window shows; undefined without a main window. */
  current(): string | undefined;
  /** The close guards of the windows a switch replaces: the main window's
   * and every detached tab window's. */
  guards(): CloseGuard[];
  /** Replaces the windows with the hub's: the switch itself. */
  replace(hubId: string): boolean;
}

export interface HubSwitch {
  /** Switches the main window to hubId once its windows' pages let go:
   * false when it cannot, when a page stays, or while another switch asks. */
  request(hubId: string): Promise<boolean>;
}

export function hubSwitch(deps: HubSwitchDeps): HubSwitch {
  let asking = false;
  return {
    async request(hubId) {
      if (!deps.canSwitch(hubId)) return false;
      if (deps.current() === hubId) return true;
      if (asking) return false;
      asking = true;
      let ok: boolean;
      try {
        ok = await confirmAll(deps.guards());
      } finally {
        asking = false;
      }
      // The answers may have taken a while: the app may be quitting by now,
      // or the hub removed.
      return ok && deps.canSwitch(hubId) && deps.replace(hubId);
    },
  };
}
