import { z } from '../../../backend/shared/vendor/zod.ts';
import { Fail } from '../../../backend/plugin-api/errors.ts';
import { publicMetadata, referenceUrl, type Reference, type MetadataOptions } from '../../../backend/plugin-api/network.ts';

export const referenceParams = z.strictObject({ purpose: z.enum(['doi', 'arxiv']), id: z.string().min(1).max(200) });
const field = z.string().min(1).max(2048);
const work = z.object({
  message: z.object({
    DOI: field,
    title: z.array(field).min(1).max(16),
    author: z
      .array(z.object({ family: field.optional(), given: field.optional(), name: field.optional() }))
      .max(256)
      .optional(),
    issued: z.object({ 'date-parts': z.array(z.array(z.int().nullable()).max(3)).max(1) }).optional(),
  }),
});

const clean = (s: string) => s.replace(/[\s\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]+/g, ' ').trim();
function invalid(): never {
  throw new Fail('failed', 502);
}

// Read only plain text leaves of a single Atom entry. No XML expansion,
// external entities, embedded markup or links from the response.
function atom(data: string, id: string) {
  const start = data.indexOf('<entry>');
  const end = data.indexOf('</entry>');
  if (data.includes('<!') || start < 0 || end < start || data.indexOf('<entry>', start + 1) >= 0) invalid();
  const entry = data.slice(start, end);
  const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  const decode = (s: string) => clean(s.replace(/&(amp|lt|gt|quot|apos);/g, (_, key) => entities[key]));
  const actual = /<id>https?:\/\/arxiv\.org\/abs\/([^<]{1,256})<\/id>/.exec(entry)?.[1]?.toLowerCase();
  if (!actual || !(actual === id || actual.replace(/v[1-9]\d{0,4}$/, '') === id)) invalid();
  const title = decode(/<title>([^<]{1,2048})<\/title>/.exec(entry)?.[1] ?? '');
  const authors: string[] = [];
  for (const m of entry.matchAll(/<author>\s*<name>([^<]{1,256})<\/name>/g)) {
    if (authors.length === 256) invalid();
    authors.push(decode(m[1]));
  }
  const year = /<published>(\d{4})-/.exec(entry)?.[1];
  return { title, authors, year };
}

function crossref(data: string, id: string) {
  const { message } = work.parse(JSON.parse(data));
  if (message.DOI.toLowerCase() !== id) invalid();
  const year = message.issued?.['date-parts'][0]?.[0];
  return {
    title: clean(message.title[0]),
    authors: (message.author ?? []).map((a) => clean(a.name ?? [a.given, a.family].filter(Boolean).join(' '))),
    year: year && year >= 1000 && year <= 9999 ? String(year) : undefined,
  };
}

export function references(options: Pick<MetadataOptions, 'offline' | 'fetch' | 'lookup'>, now = () => performance.now()) {
  let active = false;
  let next = -Infinity;
  return async (input: Reference, signal: AbortSignal) => {
    const ref = { purpose: input.purpose, id: input.id.toLowerCase() };
    referenceUrl(ref);
    if (options.offline) throw new Fail('offline', 400);
    if (signal.aborted) throw new Fail('cancelled', 499);
    if (active || now() < next) throw new Fail('busy', 429);
    active = true;
    try {
      const [raw] = await publicMetadata(ref, { ...options, signal });
      const data = new TextDecoder('utf8', { fatal: true }).decode(raw);
      const result = ref.purpose === 'doi' ? crossref(data, ref.id) : atom(data, ref.id);
      if (!result.title || result.authors.some((a) => !a || a.length > 256)) invalid();
      return { ...ref, ...result };
    } catch {
      if (signal.aborted) throw new Fail('cancelled', 499);
      invalid();
    } finally {
      next = now() + 3000;
      active = false;
    }
  };
}
