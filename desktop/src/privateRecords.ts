// A whole-file write needs a complete read of this exact file. Rows that
// can be recovered from a partial document remain usable for this session.
import { lstatSync, type BigIntStats } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { readRegularSync, sameFile, type FileId } from '../../backend/shared/host/regular';
import { write } from '../../backend/shared/host/userfile';

export interface RecordStore<T> {
  load(limit?: number): T[];
  save(rows: T[]): void;
}

type Source = { kind: 'missing' } | { kind: 'file'; stat: BigIntStats; bytes: Buffer };

function sameVersion(a: BigIntStats, b: BigIntStats): boolean {
  return sameFile(a, b) && a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs && a.size === b.size;
}

function read(file: string, max: number): Source {
  const before = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!before) return { kind: 'missing' };
  if (!before.isFile() || before.nlink !== 1n) throw new Error('unsafe records file');
  const bytes = readRegularSync(file, max, { noFollow: true });
  const after = lstatSync(file, { bigint: true });
  if (!bytes || !sameVersion(before, after) || before.size !== BigInt(bytes.length)) throw new Error('incomplete records read');
  return { kind: 'file', stat: before, bytes };
}

function matches(held: Source, current: Source): boolean {
  if (held.kind === 'missing') return current.kind === 'missing';
  return current.kind === 'file' && sameVersion(held.stat, current.stat) && held.bytes.equals(current.bytes);
}

export function privateRecords<T>(
  file: string,
  maxBytes: number,
  decode: (value: unknown, limit?: number) => T[],
  encode: (rows: T[]) => object,
): RecordStore<T> {
  let source: Source | undefined;
  return {
    load(limit) {
      source = undefined;
      try {
        const found = read(file, maxBytes);
        if (found.kind === 'missing') {
          source = found;
          return [];
        }
        const document: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(found.bytes));
        const rows = decode(document, limit);
        // A dropped, normalized or unknown field would be lost on save.
        if (isDeepStrictEqual(encode(rows), document)) source = found;
        return rows;
      } catch {
        return [];
      }
    },
    save(rows) {
      const held = source;
      if (!held) throw new Error('records file unavailable or incomplete');
      const document = encode(rows);
      const bytes = Buffer.from(JSON.stringify(document, null, 2) + '\n');
      if (bytes.length > maxBytes || !isDeepStrictEqual(decode(document), rows)) throw new Error('invalid records');
      let next: FileId | undefined;
      write(file, bytes, {
        preserveDirectoryMode: true,
        beforeCommit(staged) {
          source = undefined;
          if (!matches(held, read(file, maxBytes))) throw new Error('records file changed');
          source = held; // A failed rename can retry against the same source.
          next = staged;
        },
      });
      // Rename can change ctime. Adopt only the staged file at its final name.
      source = undefined;
      const stat = lstatSync(file, { bigint: true });
      if (!next || !sameFile(next, stat)) throw new Error('records file replaced');
      source = { kind: 'file', stat, bytes };
    },
  };
}
