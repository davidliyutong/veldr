import type { Proc, Resolver } from '../../../backend/machine/agents/sessions.ts';
import { Transcript, type TranscriptEvent } from '../../../backend/shared/proto/agentproto/index.ts';
import { offeredSessions } from './candidates.ts';
import { tailOneTranscript } from './transcript.ts';

const WINDOW_MS = 10_000;
const MIN_HITS = 6;
const WIDTH = 12;
const SUFFIX = 128;
const MAX_FRESH_TAILS = 8;
const COVERAGE = 0.8;
// Reserve the permitted unmatched margin for trailing status text so it
// cannot evict the beginning of a full reply suffix.
const GRAMS = SUFFIX - WIDTH + 1;
const MARGIN = Math.floor(GRAMS * (1 - COVERAGE));

type Reply = { grams: Set<bigint>; at: number };

// Keep fingerprints only. Strip layout whitespace and inline Markdown
// before splitting into Unicode code points, so line wrapping is immaterial.
function fingerprints(text: string, length: number): Set<bigint> {
  const chars = Array.from(text.slice(-16384).replace(/[\s*`_]+/gu, '')).slice(-length);
  const out = new Set<bigint>();
  for (let i = WIDTH; i <= chars.length; i++) out.add(Bun.hash(chars.slice(i - WIDTH, i).join('')));
  return out;
}

function reply(e: TranscriptEvent): string | undefined {
  if (e.t !== Transcript.Update) return;
  const u = e.update as { sessionUpdate?: unknown; content?: { type?: unknown; text?: unknown } } | undefined;
  if (u?.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text' && typeof u.content.text === 'string') return u.content.text;
}

/** One observed foreground process. Only newly visible text and new,
 * timestamped assistant replies can suggest a session. No source of identity. */
export class TextMatcher {
  private baseline?: number;
  private rows = new Map<bigint, number>();
  private visible = new Map<bigint, number>();

  observe(screen: string, now = Date.now()): void {
    // Exclude unchanged chrome before joining wrapped lines. Do not let
    // fingerprints straddling the prompt and reply count as new text.
    const rows = new Map<bigint, number>();
    const changed: string[] = [];
    for (const row of screen.slice(-16384).split('\n')) {
      const text = row.replace(/[\s*`_]+/gu, '');
      if (!text) continue;
      const key = Bun.hash(text);
      const since = this.rows.get(key) ?? (this.baseline === undefined ? -Infinity : now);
      rows.set(key, since);
      if (now - since <= WINDOW_MS) changed.push(text);
    }
    this.rows = rows;
    const current = new Map<bigint, number>();
    const fresh = fingerprints(changed.join(''), SUFFIX + MARGIN);
    for (const hash of fingerprints(screen, 4096)) current.set(hash, this.visible.get(hash) ?? (fresh.has(hash) ? now : -Infinity));
    this.visible = current;
    this.baseline ??= now;
  }

  pending(now: number): boolean {
    let count = 0;
    for (const t of this.visible.values()) if (now - t <= WINDOW_MS && ++count >= MIN_HITS) return true;
    return false;
  }

  async recommend(r: Resolver, kind: string, p: Proc, signal: AbortSignal): Promise<string | undefined> {
    if (this.baseline === undefined || signal.aborted || !this.pending(r.now())) return;
    const candidates = await offeredSessions(r, kind, p, signal);
    const now = r.now();
    const active = candidates.filter((c) => c.modified === null || c.modified >= now - WINDOW_MS);
    if (active.length > MAX_FRESH_TAILS) return;
    const replies = new Map<string, Reply[]>();
    for (const c of active) {
      if (signal.aborted) return;
      const tail = await tailOneTranscript(r, { kind, session: c.id, from: 0, back: true }, { maxBytes: 32 << 10, signal });
      if (signal.aborted || tail.code) return;
      const chunks: Reply[] = [];
      for (const e of tail.events) {
        const at = Date.parse(e.at ?? '');
        if (!(at > this.baseline && Math.abs(at - now) <= WINDOW_MS)) continue;
        const text = reply(e);
        if (text) chunks.push({ grams: fingerprints(text, SUFFIX), at });
      }
      replies.set(c.id, chunks);
    }
    // The screen can change while awaiting a transcript. Score all candidates
    // against one current observation after the last asynchronous read.
    if (!signal.aborted) return this.pick(replies, r.now());
  }

  private pick(replies: ReadonlyMap<string, Reply[]>, now: number): string | undefined {
    const fresh = [...this.visible].filter(([, t]) => now - t <= WINDOW_MS).slice(-(GRAMS + MARGIN));
    const suffix = fresh.slice(-GRAMS);
    let best = 0,
      next = 0,
      id = '';
    let covered = false;
    for (const [candidate, chunks] of replies) {
      let score = 0,
        enough = false;
      for (const { grams, at } of chunks) {
        if (now - at > WINDOW_MS) continue;
        let hits = 0;
        for (const [hash, t] of suffix) {
          if (Math.abs(t - at) <= WINDOW_MS && grams.has(hash)) hits++;
        }
        if (hits > score) {
          score = hits;
          // Extra terminal decoration is fine. A single missing reply
          // fingerprint can mean a different number or path in a sibling.
          enough =
            hits >= suffix.length * COVERAGE &&
            fresh.filter(([hash, t]) => Math.abs(t - at) <= WINDOW_MS && grams.has(hash)).length === grams.size;
        }
      }
      if (score > best) {
        next = best;
        best = score;
        id = candidate;
        covered = enough;
      } else next = Math.max(next, score);
    }
    if (covered && best - next >= MIN_HITS) return id;
  }
}
