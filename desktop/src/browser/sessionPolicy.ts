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
import type { BrowserHostDeps, BrowserSessionLike, BrowserViewEntry, BrowserWebContentsLike } from './hostTypes';

export interface BrowserSessionPolicyCallbacks {
  readonly lookupEntryByWebContents: (wc: BrowserWebContentsLike) => BrowserViewEntry | undefined;
  readonly listEntries: () => Iterable<BrowserViewEntry>;
  readonly unfreezeEntry: (entry: BrowserViewEntry) => Promise<void>;
  readonly sweepLifecycle: () => void;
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
    if (this.configuredSessions.has(ses)) return ses;
    this.configuredSessions.add(ses);

    ses.setPermissionRequestHandler((_contents, permission, callback) => {
      callback(allowGuestPermission(permission));
    });
    ses.setPermissionCheckHandler((_contents, permission) => allowGuestPermission(permission));

    // One user agent for the session: every view created in it takes it (Electron
    // copies the session's to each new WebContents), so its pages, frames,
    // redirects and requests all say the same; nothing is switched per address.
    const mode = this.partitionMode(partition);
    this.userAgents ??= this.deps.userAgents ?? browserUserAgents(ses.getUserAgent(), this.deps.appName, this.deps.appSlug);
    this.sessionModes.set(ses, mode);
    ses.setUserAgent(this.userAgents[mode]);

    if (this.deps.blockWebAuthn) {
      ses.onHeadersReceived?.((details, callback) => {
        if (details.resourceType !== 'mainFrame' && details.resourceType !== 'subFrame') return callback({});
        callback({ responseHeaders: withWebAuthnDenied(details.responseHeaders) });
      });
    }

    ses.onWillDownload((item, wc) => {
      const entry = this.callbacks.lookupEntryByWebContents(wc);
      if (!entry) return;
      entry.activeDownloads++;
      if (entry.state === 'frozen') void this.callbacks.unfreezeEntry(entry);
      item.once('done', () => {
        entry.activeDownloads = Math.max(0, entry.activeDownloads - 1);
        this.callbacks.sweepLifecycle();
      });
    });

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
        const wc = entry.view?.webContents;
        if (wc && !wc.isDestroyed()) wc.setUserAgent(ua);
      }
    }
  }

  async clearProfileSession(profileId: string): Promise<void> {
    const part = `persist:profile-${profileId}`;
    const ses = this.sessionsByPartition.get(part);
    this.sessionsByPartition.delete(part);
    if (ses) {
      try {
        await ses.clearStorageData();
      } catch {
        // ignore if session already torn down
      }
      try {
        await ses.clearCache();
      } catch {
        // ignore
      }
    }
  }
}
