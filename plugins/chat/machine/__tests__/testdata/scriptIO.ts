// One line protocol for the subprocess and in-memory versions of a recording.
import { writeSync } from 'node:fs';
import { createInterface } from 'node:readline';

export interface ScriptIO {
  input: NodeJS.ReadableStream;
  out(line: string): void;
  error(text: string): void;
}

export const stdio = (): ScriptIO => ({
  input: process.stdin,
  out(line) {
    const bytes = Buffer.from(line + '\n');
    for (let offset = 0; offset < bytes.length;) offset += writeSync(1, bytes, offset);
  },
  error: (text) => writeSync(2, text),
});

export function lines(input: NodeJS.ReadableStream, record?: (line: string) => void) {
  const source = createInterface({ input, crlfDelay: Infinity });
  if (record) source.on('line', record);
  const reader = source[Symbol.asyncIterator]();
  return async (): Promise<string | null> => {
    const item = await reader.next();
    return item.done ? null : item.value;
  };
}
