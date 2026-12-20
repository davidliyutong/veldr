import { RpcPeer, RpcError, type BinaryPort } from '@workspace/services/rpc';
import {
  bounded,
  MAX_CONTEXT,
  MAX_PART,
  type Mirror,
  type Edit,
  type BasketRow,
  type Delta,
  type ExtHostBasket,
  type MainThreadBasket,
  type Assembled,
} from '../shared/contract.ts';

function edit(current: BasketRow[], change: Edit) {
  const keys = new Set(current.map((row) => row.key));
  const removed = new Set(change.kind === 'remove' ? change.keys : []);
  const rows = change.kind === 'clear' ? [] : current.filter((row) => !removed.has(row.key));
  const inserted = new Map<BasketRow, number>();
  let already = 0;
  if (change.kind === 'add' || change.kind === 'restore') {
    let next = Math.max(Date.now(), ...current.map((row) => row.at + 1));
    for (const [index, item] of change.rows.entries()) {
      if (keys.has(item.key)) {
        already++;
        continue;
      }
      keys.add(item.key);
      const row = change.kind === 'restore' ? item : { ...item, at: next++ };
      inserted.set(row, index);
      rows.push(row);
    }
    if (change.kind === 'restore') rows.sort((a, b) => a.at - b.at);
  }
  const after = bounded(rows, (r) => r.chars);
  const kept = new Set(after);
  const delta: Delta = {
    removed: current.flatMap((r, i) => (kept.has(r) ? [] : [i])),
    inserted: after.flatMap((r) => (inserted.has(r) ? [{ index: inserted.get(r)!, at: r.at }] : [])),
    added: inserted.size,
    already,
    dropped: rows.length - after.length,
  };
  return { after, delta };
}

type Peer = RpcPeer<MainThreadBasket, ExtHostBasket, never, Mirror>;

/** The window owns the captured sources, and rechecks them together after
 * all reads. No file name or terminal id can be supplied by this process. */
async function assemble(peer: Peer, input: ExtHostBasket['assemble']['input'], signal: AbortSignal): Promise<Assembled> {
  const { job, count, cut, stale, gone } = input;
  if (!Number.isSafeInteger(count) || count < 0 || count > 10000) throw new RpcError('invalid_count');
  // Direct handoffs can be much larger than the saved basket. Keep at
  // most one read batch plus the text that can actually be delivered.
  type Source = MainThreadBasket['read']['output'];
  const parts: (Source | 'overflow')[] = [];
  let remaining = MAX_CONTEXT;
  const batch = 8;
  for (let base = 0; base < count; base += batch) {
    signal.throwIfAborted();
    const requests = Array.from({ length: Math.min(batch, count - base) }, (_, i) =>
      peer.call('read', { job, index: base + i }, { signal }),
    );
    for (const { value } of await Promise.all(requests)) {
      if (!value || 'why' in value) {
        parts.push(value);
        continue;
      }
      const source = value.text ?? '';
      const text = source.length <= 2 * MAX_PART ? source : source.slice(0, 2 * MAX_PART) + '\n' + cut;
      if (text.length > remaining) parts.push('overflow');
      else {
        remaining -= text.length;
        parts.push({ text, file: value.file });
      }
    }
  }
  const invalid = new Set((await peer.call('invalid', { job }, { signal })).value);
  const texts: string[] = [];
  const paths = new Set<string>();
  const result: Assembled = { context: { files: [], text: '' }, included: [], failed: [], left: 0 };
  parts.forEach((part, index) => {
    if (invalid.has(index)) result.failed.push({ index, why: stale });
    else if (part === 'overflow') result.left++;
    else if (!part || 'why' in part) result.failed.push({ index, why: part?.why ?? gone });
    else {
      result.included.push(index);
      if (part.text) texts.push(part.text);
      if (part.file && !paths.has(part.file.path)) {
        paths.add(part.file.path);
        result.context.files.push(part.file);
      }
    }
  });
  result.context.text = texts.join('\n\n');
  return result;
}

export function connect(port: BinaryPort) {
  let mirror: Mirror | undefined;
  const peer: Peer = new RpcPeer<MainThreadBasket, ExtHostBasket, never, Mirror>(
    port,
    {
      edit({ revision, edit: change }) {
        if (mirror?.revision !== revision) throw new RpcError('basket_changed');
        const { after, delta } = edit(mirror.rows, change);
        mirror = { rows: after, revision: revision + 1 };
        return { value: delta };
      },
      async assemble(input, { signal }) {
        return { value: await assemble(peer, input, signal) };
      },
    },
    {
      event: (seed) => {
        mirror = seed;
      },
    },
  );
}
