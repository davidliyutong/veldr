// Uniform Electron session policy, user-agent management, and download tracking for browser partitions.
import {
  allowGuestPermission,
  BROWSER_PARTITION,
  browserUserAgents,
  DEFAULT_BROWSER_USER_AGENT_MODE,
  PROFILE_PARTITION_PREFIX,
  withWebAuthnDenied,
  type BrowserUserAgentMode,
  type BrowserUserAgents,
} from '../policy';
import type { BrowserHostDeps, BrowserSessionLike, BrowserViewEntry } from './hostTypes';

// A failure can leave some sites signed in. Try both operations and report
// success only when the whole session was cleared.
export async function clearSiteData(session: Pick<BrowserSessionLike, 'clearStorageData' | 'clearCache'>): Promise<boolean> {
  let cleared = true;
  for (const operation of ['clearStorageData', 'clearCache'] as const) {
    try {
      await session[operation]();
    } catch {
      cleared = false;
    }
  }
  return cleared;
}

export interface BrowserSessionPolicyCallbacks {
  readonly listEntries: () => Iterable<BrowserViewEntry>;
  readonly requestSent: Parameters<NonNullable<BrowserSessionLike['onSendHeaders']>>[0];
  readonly trackDownload: Parameters<BrowserSessionLike['onWillDownload']>[0];
}

/** Applies uniform guest permissions, session-pinned User-Agent, WebAuthn deny headers,
 * and active download tracking across `persist:browser` and `persist:profile-*` sessions. */
export class BrowserSessionPolicy {
  private readonly configuredSessions = new WeakSet<BrowserSessionLike>();
  private readonly sessionModes = new WeakMap<BrowserSessionLike, BrowserUserAgentMode>();
  private userAgents?: BrowserUserAgents;
  private readonly sessionsByPartition = new Map<string, BrowserSessionLike>();

  constructor(
    private readonly deps: BrowserHostDeps,
    private readonly callbacks: BrowserSessionPolicyCallbacks,
  ) {}

  isManagedSession(session: unknown): boolean {
    if (!session || typeof session !== 'object') return false;
    return this.configuredSessions.has(session as BrowserSessionLike);
  }

  getCachedSession(partition: string): BrowserSessionLike | undefined {
    return this.sessionsByPartition.get(partition);
  }

  configureSession(partition: string): BrowserSessionLike {
    const ses = this.deps.getSession(partition);
    this.sessionsByPartition.set(partition, ses);
    const mode = this.partitionMode(partition);
    if (this.configuredSessions.has(ses)) {
      if (this.userAgents && this.sessionModes.get(ses) !== mode) {
        this.sessionModes.set(ses, mode);
        ses.setUserAgent(this.userAgents[mode]);
      }
      return ses;
    }
    this.configuredSessions.add(ses);
    this.deps.proxy?.attach(ses);
    if (this.deps.proxy) ses.onSendHeaders?.(this.callbacks.requestSent);

    ses.setPermissionRequestHandler((_contents, permission, callback) => {
      callback(allowGuestPermission(permission));
    });
    ses.setPermissionCheckHandler((_contents, permission) => allowGuestPermission(permission));

    // One user agent for the session: every view created in it takes it (Electron
    // copies the session's to each new WebContents), so its pages, frames,
    // redirects and requests all say the same; nothing is switched per address.
    this.userAgents ??= this.deps.userAgents ?? browserUserAgents(ses.getUserAgent(), this.deps.appName, this.deps.appSlug);
    this.sessionModes.set(ses, mode);
    ses.setUserAgent(this.userAgents[mode]);

    if (this.deps.blockWebAuthn) {
      ses.onHeadersReceived?.((details, callback) => {
        if (details.resourceType !== 'mainFrame' && details.resourceType !== 'subFrame') return callback({});
        callback({ responseHeaders: withWebAuthnDenied(details.responseHeaders) });
      });
    }

    ses.onWillDownload(this.callbacks.trackDownload);
    return ses;
  }

  private partitionMode(partition: string): BrowserUserAgentMode {
    if (partition === BROWSER_PARTITION || !partition.startsWith(PROFILE_PARTITION_PREFIX)) return DEFAULT_BROWSER_USER_AGENT_MODE;
    return this.deps.profiles.userAgentMode(partition.slice(PROFILE_PARTITION_PREFIX.length));
  }

  userAgentFor(mode: BrowserUserAgentMode): string | undefined {
    return this.userAgents?.[mode];
  }

  applyUserAgentModes(): void {
    if (!this.userAgents) return;
    for (const [partition, ses] of this.sessionsByPartition) {
      if (!this.configuredSessions.has(ses)) continue;
      const mode = this.partitionMode(partition);
      if (this.sessionModes.get(ses) === mode) continue;
      this.sessionModes.set(ses, mode);
      const ua = this.userAgents[mode];
      ses.setUserAgent(ua);
      for (const entry of this.callbacks.listEntries()) {
        if (entry.partition !== partition || entry.isPopup) continue;
        const wc = entry.life.view?.webContents;
        if (wc && !wc.isDestroyed()) wc.setUserAgent(ua);
      }
    }
  }

  /** Clears storage & cache for an active browser partition, tracking the
   * session so a subsequent profile deletion clears it too. */
  async clearPartitionSession(partition: string): Promise<boolean> {
    const ses = this.sessionsByPartition.get(partition) ?? this.deps.getSession(partition);
    this.sessionsByPartition.set(partition, ses);
    return clearSiteData(ses);
  }

  /** Clears every tracked session for `profileId` (case-insensitively, matching
   * Electron's lowercased partition path) without instantiating an unloaded
   * session. Returns false if clearing any tracked session failed. */
  async clearProfileSession(profileId: string): Promise<boolean> {
    const targetLower = `${PROFILE_PARTITION_PREFIX}${profileId}`.toLowerCase();
    const matches: Array<[string, BrowserSessionLike]> = [];
    for (const [part, ses] of this.sessionsByPartition) {
      if (part.toLowerCase() === targetLower) matches.push([part, ses]);
    }
    let cleared = true;
    for (const [part, ses] of matches) {
      if (await clearSiteData(ses)) {
        if (this.sessionsByPartition.get(part) === ses) this.sessionsByPartition.delete(part);
      } else {
        cleared = false;
      }
    }
    return cleared;
  }
}
