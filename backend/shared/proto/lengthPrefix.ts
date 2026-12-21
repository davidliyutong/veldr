// Stream transports and native helpers use the same u32be envelope. Validate a
// complete prefix immediately, but only allocate storage for bytes received.
export const LENGTH_PREFIX_BYTES = 4;

type PartialFrame = { kind: 'length'; read: number; value: number } | { kind: 'body'; read: number; size: number; data: Buffer };

export abstract class LengthPrefixedFrames<T> {
  private part: PartialFrame = { kind: 'length', read: 0, value: 0 };

  protected abstract checkLength(size: number): void;
  protected abstract decode(body: Buffer): T;

  get pendingBytes(): number {
    return this.part.read + (this.part.kind === 'body' ? LENGTH_PREFIX_BYTES : 0);
  }

  push(chunk: Uint8Array, deliver: (message: T) => void): void {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    let offset = 0;
    while (offset < buf.length) {
      const part = this.part;
      if (part.kind === 'length') {
        while (part.read < LENGTH_PREFIX_BYTES && offset < buf.length) {
          part.value = part.value * 256 + buf[offset++]!;
          part.read++;
        }
        if (part.read < LENGTH_PREFIX_BYTES) return;
        const size = part.value;
        this.checkLength(size);
        if (offset + size <= buf.length) {
          part.read = part.value = 0;
          const body = buf.subarray(offset, offset + size);
          offset += size;
          deliver(this.decode(body));
        } else {
          this.part = { kind: 'body', size, read: 0, data: Buffer.allocUnsafe(buf.length - offset) };
        }
        continue;
      }

      const take = Math.min(buf.length - offset, part.size - part.read);
      const end = part.read + take;
      if (end > part.data.length) {
        const grown = Buffer.allocUnsafe(Math.min(part.size, Math.max(end, 2 * part.data.length)));
        part.data.copy(grown, 0, 0, part.read);
        part.data = grown;
      }
      buf.copy(part.data, part.read, offset, offset + take);
      part.read = end;
      offset += take;
      if (end === part.size) {
        this.part = { kind: 'length', read: 0, value: 0 };
        deliver(this.decode(part.data));
      }
    }
  }
}
