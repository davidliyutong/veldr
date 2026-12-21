/**
 * Builds Safari/Chrome/Firefox-compliant `RTCIceServer` entries from optional
 * caller STUN URLs and Cloud-issued ICE/TURN credentials:
 *   - `stun:` / `stuns:` URIs go into a credential-free entry (avoiding Safari
 *     `InvalidAccessError` on empty username/credential).
 *   - `turn:` / `turns:` URIs are included only when both `username` and
 *     `credential` are non-empty strings.
 */
export function buildIceServers(
  stunUrls: readonly string[] | undefined,
  turn: { readonly urls: readonly string[]; readonly username: string; readonly credential: string },
): Array<{ urls: string[]; username?: string; credential?: string }> {
  const stuns: string[] = [];
  const turns: string[] = [];
  const seen = new Set<string>();

  const pushUrl = (raw: string) => {
    const u = raw.trim();
    if (!u || seen.has(u)) return;
    seen.add(u);
    if (/^stuns?:/i.test(u)) stuns.push(u);
    else if (/^turns?:/i.test(u)) turns.push(u);
  };

  for (const u of stunUrls ?? []) pushUrl(u);
  for (const u of turn.urls) pushUrl(u);

  const out: Array<{ urls: string[]; username?: string; credential?: string }> = [];
  if (stuns.length > 0) {
    out.push({ urls: stuns });
  }
  const username = turn.username.trim();
  const credential = turn.credential.trim();
  if (turns.length > 0 && username && credential) {
    out.push({ urls: turns, username, credential });
  }
  return out;
}

export type TurnCredentials = import('./lease.ts').CloudTurnCredentials;

export function parseTurnCredentials(raw: unknown, now: () => number): TurnCredentials | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  return {
    urls: Array.isArray(value.urls) ? value.urls.filter((x): x is string => typeof x === 'string' && x.length > 0) : [],
    username: typeof value.username === 'string' ? value.username : '',
    credential: typeof value.credential === 'string' ? value.credential : '',
    ttlSeconds: typeof value.ttlSeconds === 'number' ? value.ttlSeconds : 300,
    expiresAt: typeof value.expiresAt === 'number' ? value.expiresAt : now() + 300_000,
  };
}
