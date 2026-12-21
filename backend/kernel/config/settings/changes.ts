import { z } from 'zod';

// Never discard a precondition sent to an unconditional endpoint.
export const change = z
  .strictObject({ key: z.string().default(''), value: z.unknown(), machine: z.string().default('') })
  .refine((b) => b.value !== undefined, { message: 'no value', path: ['value'] });

export const settingValue = z.union([z.boolean(), z.number(), z.string(), z.array(z.string())]);
export const globalChange = z.strictObject({
  key: z.string().min(1),
  source: z.enum(['default', 'global']),
  expected: settingValue,
  value: settingValue.nullable(),
  overrides: z.record(z.string().min(1), settingValue).optional(),
});
export type GlobalChange = z.output<typeof globalChange>;
