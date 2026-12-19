// A hub switch replaces the opener and every portal at once.
import type { CloseGuard } from './closeGuard';

export interface HubSwitchDeps {
  /** Whether the main window may show hubId now: the hub served, not
   * quitting, and a hub the app knows. */
  canSwitch(hubId: string): boolean;
  /** The hub the main window shows; undefined without a main window. */
  current(): string | undefined;
  guard(): CloseGuard | undefined;
  /** Replaces the windows with the hub's: the switch itself. */
  replace(hubId: string): boolean;
}

export interface HubSwitch {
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
        ok = (await deps.guard()?.confirm()) ?? true;
      } finally {
        asking = false;
      }
      // The answer may have taken a while: the app may be quitting by now,
      // or the hub removed.
      return ok && deps.canSwitch(hubId) && deps.replace(hubId);
    },
  };
}
