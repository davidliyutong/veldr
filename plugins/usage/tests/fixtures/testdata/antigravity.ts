import { DatabaseSync } from 'node:sqlite';
import { write } from './machine.ts';

// Antigravity encodes varints and length-delimited strings or submessages.
export function varint(value: number): number[] {
  const bytes: number[] = [];
  while (value >= 128) {
    bytes.push(0x80 | (value % 128));
    value = Math.floor(value / 128);
  }
  return [...bytes, value];
}

export const cat = (...parts: (Uint8Array | null)[]) => Buffer.concat(parts.filter((p) => p !== null));
export function field(num: number, value: number | string | Uint8Array) {
  if (typeof value === 'number') return Uint8Array.from([...varint(num * 8), ...varint(value)]);
  const bytes = typeof value === 'string' ? Buffer.from(value) : value;
  return cat(Uint8Array.from([...varint(num * 8 + 2), ...varint(bytes.length)]), bytes);
}

export const mapEntry = (k: string, v: string) => cat(field(1, k), field(2, v));
export const tsMsg = (sec: number) => cat(field(1, sec), field(2, 123000000));

export function genBlob(o: {
  steps?: number[];
  prompt?: number;
  cached?: number;
  output?: number;
  thinking?: number;
  content?: number;
  model?: string;
  req?: string;
  cascade?: string;
  last?: number;
  pad?: number;
}) {
  const f4 = cat(
    o.prompt ? field(2, o.prompt) : null,
    o.output ? field(3, o.output) : null,
    o.cached !== undefined ? field(5, o.cached) : null,
    o.thinking ? field(9, o.thinking) : null,
    o.content ? field(10, o.content) : null,
  );
  const f1 = cat(
    o.pad ? cat(field(1, 'S'.repeat(o.pad)), field(2, 'M'.repeat(o.pad))) : null,
    field(4, f4),
    o.model ? field(19, o.model) : null,
    o.req ? field(20, mapEntry('request_id', o.req)) : null,
    o.cascade ? field(20, mapEntry('cascade_id', o.cascade)) : null,
    o.last !== undefined ? field(20, mapEntry('last_step_index', String(o.last))) : null,
  );
  const packed = Uint8Array.from((o.steps ?? []).flatMap(varint));
  return cat(packed.length ? field(2, packed) : null, field(1, f1));
}

export const AG_SCHEMA = `
CREATE TABLE trajectory_metadata_blob (id text DEFAULT 'main', data blob, PRIMARY KEY (id));
CREATE TABLE steps (idx integer, step_type integer NOT NULL DEFAULT 0, metadata blob, step_payload blob, PRIMARY KEY (idx));
CREATE TABLE gen_metadata (idx integer, data blob, size integer NOT NULL DEFAULT 0, PRIMARY KEY (idx));`;

export function antigravitySession(path: string, tokens: Parameters<typeof genBlob>[0], trajectory?: { cwd: string; sec: number }) {
  write(path, '');
  const db = new DatabaseSync(path);
  try {
    db.exec(AG_SCHEMA);
    if (trajectory) {
      const uri = 'file://' + trajectory.cwd;
      db.prepare("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)").run(
        cat(field(1, field(1, uri)), field(2, field(1, trajectory.sec)), field(7, uri)),
      );
    }
    const gen = genBlob(tokens);
    db.prepare('INSERT INTO gen_metadata VALUES (1, ?, ?)').run(gen, gen.length);
  } finally {
    db.close();
  }
}
