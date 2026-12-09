// Text from outside the hub made fit to show: what a provider, a CLI, git,
// ssh or the system said, without a terminal's escape sequences, control
// characters, keys, tokens or a URL's credentials, on one line and bounded.

/** The most characters of such a text kept. */
export const MAX_EXTERNAL_TEXT = 500;

/** text without escape sequences, control characters, keys, bearer
 * tokens or a URL's credentials (nor key, a secret the caller knows), on
 * one line of at most max characters. */
export function sanitize(text: string, o: { key?: string; max?: number } = {}): string {
  const max = o.max ?? MAX_EXTERNAL_TEXT;
  let s = text;
  if (o.key && o.key.length >= 4) s = s.split(o.key).join('[key]');
  s = s
    // A terminal's escape sequences (colors, cursor moves) say nothing.
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\b(sk|pk|rk)-[A-Za-z0-9_-]{8,}/g, '[key]')
    .replace(/\bAIza[0-9A-Za-z_-]{16,}/g, '[key]')
    .replace(
      /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g,
      '[key]',
    )
    .replace(/\bBearer\s+\S+/gi, 'Bearer [key]')
    .replace(/\bx-(?:api|goog-api)-key:\s*\S+/gi, 'x-api-key: [key]')
    .replace(/\b(key|api_key|apikey|token|access_token|password)=[^\s&]+/gi, '$1=[key]')
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1[key]@')
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}
