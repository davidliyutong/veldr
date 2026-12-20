import { taskResources } from '../../backend/shared/contracts/protocol.ts';
import { z } from '../../backend/shared/vendor/zod.ts';
import { defineProtocol } from '../../backend/shared/contracts/protocol.ts';
import { languageRules } from '../../backend/shared/contracts/languages.ts';

const count = z.int().nonnegative();
export const directory = z
  .string()
  .startsWith('/')
  .max(4096)
  .refine((s) => !s.includes('\0'));
const walk = z
  .object({
    resources: taskResources.optional().catch(undefined),
    scanMs: count.max(60_000),
    visited: count.max(100_000),
    directories: count.max(100_001),
    pendingCalls: count.max(100_003),
  })
  .refine((v) => v.directories <= v.visited + 1);

export const summary = z.object({
  walk: walk.optional().catch(undefined),
  status: z.enum(['complete', 'limit', 'timeout', 'partial']),
  languages: z
    .array(
      z.object({
        id: z.string().refine((id) => id === 'unknown' || languageRules.has(id)),
        files: count,
        lines: count,
        code: count,
        comments: count,
        blank: count,
        bytes: count,
      }),
    )
    .max(languageRules.size + 1),
  skipped: z.object({ binary: count, large: count, ignored: count, link: count, generated: count, vendored: count, unreadable: count }),
});
export type Summary = z.output<typeof summary>;
export const statisticsProtocol = defineProtocol('statistics', {
  scan: { params: z.object({ dir: directory, exclude: z.array(directory).optional() }), result: summary, timeoutMs: 40_000 },
});
export const ERROR_CODES = ['bad_request', 'busy', 'cancelled', 'denied', 'not_dir', 'not_found', 'timeout'] as const;
