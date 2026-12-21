import { createScanner } from 'jsonc-parser';

/** Some reasoning models return only the answer inside the block. */
export function stripThinkingBlocks(text: string): string {
  return text.replace(/<\s*think(?:ing)?\b[^>]*>[\s\S]*?<\s*\/\s*think(?:ing)?\s*>/gi, '').trim() || text.trim();
}

function* candidates(text: string) {
  yield text;
  // A fence can also enclose a scalar. An inner fence in a JSON string
  // may truncate a match, so still scan the original text for containers.
  for (const match of text.matchAll(/(```|~~~)(?:[\w-]+[ \t]*\r?\n|json[c5]?)?([\s\S]*?)\1/gi)) yield match[2];

  // Skip prose between values. Token boundaries keep braces in strings
  // (including escaped quotes) out of the depth count.
  const scanner = createScanner(text);
  const opening = /[\[{]/g;
  for (let start; (start = opening.exec(text));) {
    scanner.setPosition(start.index);
    let depth = 0;
    do {
      scanner.scan();
      const first = text[scanner.getTokenOffset()];
      if (first === '{' || first === '[') depth++;
      else if (first === '}' || first === ']') depth--;
    } while (depth && scanner.getPosition() < text.length);
    opening.lastIndex = scanner.getPosition();
    if (!depth) yield text.slice(start.index, opening.lastIndex);
  }
}

/** Only the consumer knows which of several valid JSON values is its answer. */
export function* modelJsonValues(raw: string): Generator<unknown> {
  const seen = new Set<string>();
  for (const part of candidates(stripThinkingBlocks(raw))) {
    const text = part.trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      continue;
    }
    yield value;
  }
}
