// Bounded hub-side TTL + in-flight coalescing cache for expensive chat host
// probes (Op.Sessions and Op.Agents). Prevents repeated subprocess spawns on
// remote machines when panels mount, directories switch back and forth, or
// multiple browser tabs request the same listing concurrently.
import * as chat from '../../../backend/plugin-api/chatproto.ts';

/** How long a cached session listing page stays fresh on the hub. */
export const SESSIONS_CACHE_TTL_MS = 60_000;
/** How long a machine's agent availability list stays fresh on the hub. */
export const AGENTS_CACHE_TTL_MS = 30_000;
/** Maximum cached session listing pages kept across all machines. */
export const SESSIONS_CACHE_MAX = 256;

export interface CachedSessions {
  sessions: chat.Session[];
  nextCursor: string;
}

export interface CachedAgent {
  kind: string;
  available: boolean;
  version?: string;
  reason?: string;
}

export const sessionsCacheKey = (m: string, kind: string, cwd: string, cursor: string): string => `${m}\0${kind}\0${cwd}\0${cursor}`;

export const machinePrefix = (m: string): string => `${m}\0`;

/** Overlays live watched chat states onto a cached sessions page so newly
 * created, imported, or deleted chats stay accurate even on a cache hit. */
export function overlaySessionChats(
  sessions: readonly chat.Session[],
  kind: string,
  states: Iterable<Readonly<chat.ChatState>> | undefined,
): chat.Session[] {
  if (!states) return sessions.map((s) => ({ ...s }));
  const bySession = new Map<string, string>();
  for (const st of states) {
    if (st.kind === kind && st.sessionId && st.state !== chat.State.Deleted) {
      bySession.set(st.sessionId, st.id);
    }
  }
  return sessions.map((s) => {
    const out: chat.Session = { ...s };
    const matched = bySession.get(s.sessionId);
    if (matched) {
      out.chat = matched;
    } else {
      delete out.chat;
    }
    return out;
  });
}
