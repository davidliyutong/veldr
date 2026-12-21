// Bun macro. Legacy ACP replies and generation records lack the option
// definitions. Embed only the CLI's captured declaration, never the transcript.
import { readFileSync } from 'node:fs';

export function capturedEfforts(): string[] {
  const vector = new URL('../../../spec/vectors/chat/acp/agy/02-session-new.jsonl', import.meta.url);
  for (const line of readFileSync(vector, 'utf8').trim().split('\n')) {
    const options = JSON.parse(line).msg.result?.configOptions;
    const level = options?.find((o: { id: string }) => o.id === 'thought_level');
    if (level) return level.options.map((o: { value: string }) => o.value);
  }
  throw new Error('missing agy thought_level declaration');
}
