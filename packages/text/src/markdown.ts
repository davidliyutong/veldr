// CommonMark fenced code block helpers shared by hand-to-agent contexts and
// text formatters.

/** A backtick fence longer than any run of backticks in `text` (CommonMark §4.5). */
export function fenceFor(text: string): string {
  let longest = 2;
  for (const run of text.match(/`{3,}/g) ?? []) longest = Math.max(longest, run.length);
  return '`'.repeat(longest + 1);
}

/** Wraps `text` in a CommonMark fenced code block whose fence is longer than
 * any run of backticks it holds, trimming trailing newlines from `text`. */
export function fenced(text: string, lang = ''): string {
  const fence = fenceFor(text);
  return `${fence}${lang}\n${text.replace(/\n+$/, '')}\n${fence}`;
}
