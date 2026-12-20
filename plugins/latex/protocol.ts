import { taskResources } from '../../backend/shared/contracts/protocol.ts';
import { z } from '../../backend/shared/vendor/zod.ts';
import { defineProtocol } from '../../backend/shared/contracts/protocol.ts';

import { MAX_SOURCE, MAX_TEXT, MAX_FILES, MAX_GRAPHICS, tools, type ToolReport, texName, graphicName, inputs } from './shared/contract.ts';
export { MAX_SOURCE, MAX_TEXT, MAX_FILES, tools };

export const MAX_PDF = 8 << 20;
export const MAX_MAP = 20_000;
export const MAX_LOG = 64 << 10;

// Only literal relative source names can be materialized. In particular
// no path traversal, option, hidden file or TeX control sequence is a name.
export const nameSchema = z.string().refine(texName);
const graphic = z.string().refine(graphicName);
const text = z
  .string()
  .max(MAX_SOURCE)
  .refine((t) => !t.includes('\0') && Buffer.byteLength(t) <= MAX_SOURCE);
export const sourceParams = z.strictObject({
  root: z
    .string()
    .startsWith('/')
    .max(4096)
    .refine((s) => !s.includes('\0')),
  name: nameSchema,
});
export const compileParams = z
  .strictObject({
    graphics: z.strictObject({ root: sourceParams.shape.root, names: z.array(graphic).min(1).max(MAX_GRAPHICS) }).optional(),
    main: nameSchema.refine((name) => !name.includes('/')),
    files: z
      .array(z.strictObject({ name: nameSchema, text }))
      .min(1)
      .max(MAX_FILES),
  })
  .refine(({ files, graphics }) => {
    if (!graphics) return true;
    const names = new Set(files.flatMap((f) => [...inputs(f.text).graphics]));
    return (
      names.size === graphics.names.length &&
      graphics.names.every((name) => names.has(name)) &&
      new Set(graphics.names.map((name) => name.normalize('NFC').toLowerCase())).size === names.size
    );
  })
  .refine(
    ({ files, main }) =>
      files.some((f) => f.name === main) &&
      new Set(files.map((f) => f.name.normalize('NFC').toLowerCase())).size === files.length &&
      files.reduce((n, f) => n + Buffer.byteLength(f.text), 0) <= MAX_TEXT,
  );

export const location = z.object({
  file: nameSchema,
  line: z.int().positive(),
  page: z.int().positive(),
  x: z.number(),
  y: z.number(),
  width: z.number().nonnegative(),
  height: z.number().nonnegative(),
});
export type Location = z.output<typeof location>;
export const nodeCompileParams = compileParams.safeExtend({ pinned: z.boolean().optional() });
export type CompileParams = z.output<typeof nodeCompileParams>;
const diagnostic = z.object({ file: nameSchema, line: z.int().positive(), message: z.string().max(1024) });
const duration = z.int().min(0).max(60_000);
const result = z.object({
  nodeTiming: z
    .object({ prepareMs: duration, compileMs: duration, resources: taskResources.optional().catch(undefined) })
    .optional()
    .catch(undefined),
  graphics: z
    .array(z.object({ name: graphic, size: z.int().nonnegative(), mtime: z.int(), stamp: z.string().regex(/^[a-f0-9]{32}$/) }))
    .max(MAX_GRAPHICS)
    .optional(),
  version: z.string().regex(/^[a-f0-9]{64}$/),
  log: z.string().max(MAX_LOG),
  error: diagnostic.optional(),
  pdf: z
    .string()
    .max(4 * Math.ceil(MAX_PDF / 3))
    .optional(),
  locations: z.array(location).max(MAX_MAP),
});
export type Build = z.output<typeof result>;

export const latexProtocol = defineProtocol('latex', {
  tools: {
    params: z.strictObject({}),
    result: z.object({
      available: z.array(z.enum(tools)).max(tools.length),
      compiler: z.boolean().optional(),
      graphics: z.boolean().optional(),
    } satisfies { [K in keyof ToolReport]-?: z.ZodType<ToolReport[K]> }),
    timeoutMs: 5000,
  },
  source: {
    params: sourceParams.extend({ pinned: z.boolean().optional() }),
    result: z.object({
      text,
      mtime: z.int(),
      size: z.int().nonnegative(),
      stamp: z
        .string()
        .regex(/^[a-f0-9]{32}$/)
        .optional(),
    }),
    timeoutMs: 6000,
  },
  compile: { params: nodeCompileParams, result, timeoutMs: 30_000 },
});
export const ERROR_CODES = [
  'busy',
  'offline',
  'bad_request',
  'cancelled',
  'timeout',
  'denied',
  'not_found',
  'too_large',
  'unavailable',
  'failed',
] as const;
