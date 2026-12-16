// Prompt clientId deduplication and dropped-event kind throttling for a Chat.
import type * as chat from '../../../../../backend/shared/proto/chatproto/index.ts';
import type { Journal } from '../journal.ts';
import { MAX_CLIENT_IDS } from './policy.ts';

/** Tracks client-assigned prompt IDs already stored or in flight so retried
 * prompts after a dropped connection are answered idempotently without
 * duplicate turns, and bounds per-kind dropped-event logging. */
export class PromptDedup {
  private readonly clients = new Set<string>();
  private readonly clientOrder: string[] = [];
  private readonly storing = new Map<string, number>();
  private readonly sending = new Map<string, Promise<chat.ChatError | undefined>>();
  private readonly dropped = new Set<string>();
  private restoreClientIDs: boolean;
  private loadClientIDs?: Promise<void>;

  constructor(restoreClientIDs: boolean) {
    this.restoreClientIDs = restoreClientIDs;
  }

  /** Loads the last MAX_CLIENT_IDS client prompt IDs from the journal once. */
  async restore(chatId: string, journal: Journal): Promise<void> {
    if (!this.restoreClientIDs) return;
    this.loadClientIDs ??= journal
      .clientIDs(chatId, MAX_CLIENT_IDS)
      .then((ids) => {
        for (const id of ids) this.tookClient(id);
        this.restoreClientIDs = false;
      })
      .finally(() => (this.loadClientIDs = undefined));
    await this.loadClientIDs;
  }

  /** Whether clientId is already stored or currently being written to the journal. */
  isDuplicate(clientId: string): boolean {
    return this.clients.has(clientId) || this.storing.has(clientId);
  }

  /** Returns the in-flight prompt promise for clientId, if any. */
  inFlight(clientId: string): Promise<chat.ChatError | undefined> | undefined {
    return this.sending.get(clientId);
  }

  /** Registers an in-flight prompt promise under clientId and cleans up when it settles. */
  async runInFlight(clientId: string, fn: () => Promise<chat.ChatError | undefined>): Promise<chat.ChatError | undefined> {
    const p = fn();
    this.sending.set(clientId, p);
    try {
      return await p;
    } finally {
      this.sending.delete(clientId);
    }
  }

  /** Marks an event for clientId as queued for journal persistence. */
  markStoring(clientId: string | undefined): void {
    if (!clientId) return;
    this.storing.set(clientId, (this.storing.get(clientId) ?? 0) + 1);
  }

  /** Decrements the in-flight journal write count for clientId. */
  unmarkStoring(clientId: string | undefined): void {
    if (!clientId) return;
    const n = (this.storing.get(clientId) ?? 0) - 1;
    if (n > 0) this.storing.set(clientId, n);
    else this.storing.delete(clientId);
  }

  /** Notes the page's id of a prompt the log has now. */
  tookClient(id: string | undefined): void {
    if (!id || this.clients.has(id)) return;
    this.clients.add(id);
    this.clientOrder.push(id);
    if (this.clientOrder.length > MAX_CLIENT_IDS) this.clients.delete(this.clientOrder.shift()!);
  }

  /** Clears cached prompt IDs after a rewind truncation so subsequent prompts
   * reload the surviving window from the journal. */
  resetAfterTruncate(): void {
    this.clients.clear();
    this.clientOrder.length = 0;
    this.restoreClientIDs = true;
  }

  /** Records a dropped adapter event kind once (up to 64 distinct kinds).
   * Returns true if the caller should log this kind. */
  noteDropped(kind: string): boolean {
    if (this.dropped.has(kind) || this.dropped.size >= 64) return false;
    this.dropped.add(kind);
    return true;
  }
}
