// @state detached-chat-snapshots | Client, machine and chat | source detach or visit removal | take a snapshot once for incremental replay | discard oldest by count and byte budget | ChatSourceCore
import type { DetachedSnapshot } from './chatSourceCore';

/** A live source owns its window exclusively. Only detached windows count
 * against the client's cache limits. */
export class DetachedSnapshots {
  private readonly entries = new Map<string, DetachedSnapshot>();
  private bytes = 0;

  constructor(
    private readonly maxCount: number,
    private readonly maxBytes: number,
  ) {}

  get size() {
    return this.entries.size;
  }

  take(key: string) {
    const snap = this.entries.get(key);
    if (snap) {
      this.entries.delete(key);
      this.bytes -= snap.approxBytes;
    }
    return snap;
  }

  save(key: string, snap: DetachedSnapshot | undefined) {
    this.take(key);
    if (!snap || snap.approxBytes > this.maxBytes) return;
    this.entries.set(key, snap);
    this.bytes += snap.approxBytes;
    for (const oldest of this.entries.keys()) {
      if (this.size <= this.maxCount && this.bytes <= this.maxBytes) break;
      this.take(oldest);
    }
  }

  clear(matches?: (key: string) => boolean) {
    for (const key of this.entries.keys()) if (!matches || matches(key)) this.take(key);
  }
}
