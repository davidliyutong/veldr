// Whether this phone shows its app, as its Hub hears it
// (docs/features/53-mobile-pwa.md#notifications): a Hub holds back the
// lock-screen notifications of a phone whose session is open and shown, which
// tells of its agents itself, and sends them once the phone says its page is
// hidden (another app in front, the phone locked) or its session ends. The
// page tells its Hub at once when it is hidden and when it is shown again,
// over its session (`push.presence`, `PUT /api/push/presence`); a new session
// counts as shown, so it is told only when it starts hidden.
//
//   - Sent in the `visibilitychange` handler itself, without waiting: iOS
//     suspends a hidden page soon after. A report that does not arrive is
//     covered by the Hub's end of the session (its probes, ~80 to 100 s).
//   - Only while a session is up: never queued for the next one, where it
//     would be stale; each session hears the page's state when it starts.
//   - Its outcome is not tracked (it is a state reported again at every
//     change, not an action kept in doubt), and a Hub that refuses it (one of
//     an earlier release has no such route: `device_class_denied`) is not
//     asked again on that session.

/** Carries the presence to the connected Hub (MobileOpsClient). */
export interface PresenceOps {
  /** Whether a session's link is attached. */
  readonly connected: boolean;
  invoke(
    op: 'push.presence',
    params: { readonly foreground: boolean },
  ): { readonly promise: Promise<{ readonly ok: boolean; readonly error?: string }> };
  /** Calls fn when a session's link is attached (true) or ends (false); returns the stop. */
  onConnection(fn: (up: boolean) => void): () => void;
}

/** The page's visibility (document). */
export interface PresencePage {
  readonly visibilityState: string;
  addEventListener(type: 'visibilitychange', fn: () => void): void;
  removeEventListener(type: 'visibilitychange', fn: () => void): void;
}

export interface FollowPresenceOptions {
  /** The page; the document by default. */
  readonly page?: PresencePage;
  /** Whether the connected Hub sends this phone notifications (a Cloud
   * pairing's, switched on): it is told nothing otherwise. */
  readonly wanted?: () => boolean;
}

/** Tells the connected Hub whenever the page is hidden or shown, and each
 * new session when it starts hidden. Returns what stops it. */
export function followPresence(ops: PresenceOps, opts: FollowPresenceOptions = {}): () => void {
  const page = opts.page ?? (typeof document === 'undefined' ? undefined : document);
  if (!page) return () => {};
  /** The Hub of this session refused it: not asked again until the next. */
  let refused = false;

  const report = (foreground: boolean) => {
    if (!ops.connected || refused || (opts.wanted && !opts.wanted())) return;
    let promise: Promise<{ readonly ok: boolean; readonly error?: string }>;
    try {
      ({ promise } = ops.invoke('push.presence', { foreground }));
    } catch {
      return;
    }
    promise.then(
      (reply) => {
        if (!reply.ok) refused = true;
      },
      // The session ended (it is told anew at the next), or the queue was full.
      () => {},
    );
  };

  const onVisibility = () => report(page.visibilityState === 'visible');
  page.addEventListener('visibilitychange', onVisibility);
  const stopConnection = ops.onConnection((up) => {
    if (!up) return;
    refused = false;
    // A session starts shown: a page hidden meanwhile says so.
    if (page.visibilityState !== 'visible') report(false);
  });
  return () => {
    page.removeEventListener('visibilitychange', onVisibility);
    stopConnection();
  };
}
