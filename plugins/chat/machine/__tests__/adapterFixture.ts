import { realpathSync } from 'node:fs';
import type { Logger } from '../../../../backend/shared/lib/log.ts';
import type * as chat from '../../../../backend/shared/proto/chatproto/index.ts';
import { tempDir as temporary } from '../../../../backend/shared/testdata/tempdir.ts';
import type { PermissionAnswer, PermissionRequest, QuestionAnswer, QuestionRequest, Sink } from '../adapter.ts';
import { emptyCapabilities } from '../host/journal.ts';

export const tempDir = (prefix = 'chat-') => realpathSync(temporary(prefix));

export function logs(): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  return { logger: (line) => lines.push(line), lines };
}

export const emptyChat = (values: Partial<chat.Chat> = {}): chat.Chat => ({
  id: '',
  kind: '',
  title: '',
  cwd: '',
  sessionId: '',
  state: '',
  status: '',
  created: '',
  updated: '',
  seq: 0,
  seen: 0,
  capabilities: emptyCapabilities(),
  ...values,
});

export function cancelled(signal: AbortSignal): Promise<{ cancelled: true }> {
  return new Promise((resolve) => {
    const cancel = () => resolve({ cancelled: true });
    if (signal.aborted) cancel();
    else signal.addEventListener('abort', cancel, { once: true });
  });
}

/** An unanswered request waits for cancellation. A protocol that never
 * asks must fail the test if an unexpected request arrives. */
export class RecordingSink implements Sink {
  readonly chat = emptyChat();
  readonly events: chat.Event[] = [];
  readonly perms: PermissionRequest[] = [];
  readonly questions: QuestionRequest[] = [];
  allowFull?: () => boolean;
  private readonly waiting = new Set<() => void>();

  event(ev: chat.Event): void {
    this.events.push(ev);
    this.changed();
  }

  update(fn: (c: chat.Chat) => void): void {
    fn(this.chat);
    this.changed();
  }

  protected permissionAnswer(_r: PermissionRequest): PermissionAnswer | undefined {
    throw new Error('unexpected permission request');
  }

  protected questionAnswer(_r: QuestionRequest): QuestionAnswer | undefined {
    throw new Error('unexpected question');
  }

  async permission(r: PermissionRequest, signal: AbortSignal): Promise<PermissionAnswer> {
    this.perms.push(r);
    this.changed();
    return this.permissionAnswer(r) ?? cancelled(signal);
  }

  async question(r: QuestionRequest, signal: AbortSignal): Promise<QuestionAnswer> {
    this.questions.push(r);
    this.changed();
    return this.questionAnswer(r) ?? cancelled(signal);
  }

  protected changed(): void {
    for (const wake of this.waiting) wake();
  }

  // Some assertions observe the child process or a log between events.
  async wait(what: string, ready: (sink: this) => boolean, ms = 10_000): Promise<void> {
    const deadline = Date.now() + ms;
    while (!ready(this)) {
      const left = deadline - Date.now();
      if (left <= 0) {
        const dump = this.events.map((ev) => JSON.stringify({ ...ev, at: undefined })).join('\n');
        throw new Error(`Timed out waiting for ${what}\n${dump}`);
      }
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          this.waiting.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, Math.min(left, 20));
        this.waiting.add(wake);
      });
    }
  }
}
