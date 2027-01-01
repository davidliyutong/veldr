import { z } from 'zod';
import semver from 'semver';
import { pluginZipLimit, pluginEntryPoints as sides } from '../../../packages/hub-contract/src/plugins.ts';
import { pluginId } from './manifest.ts';

// The public release fields must also be usable in a Worker without the
// filesystem and native module loader required by the full package schema.
export const version = z
  .string()
  .min(1)
  .max(128)
  .refine((v) => !!semver.valid(v) && /^\d/.test(v) && v.trim() === v, 'invalid plugin version');
const range = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .refine((v) => !!semver.validRange(v), 'invalid version range');
export const dependencies = z.record(pluginId, range).refine((d) => Object.keys(d).length <= 128, 'too many dependencies');
const label = z.string().trim().min(1).max(160);
export const localized = z.strictObject({ en: label, 'zh-CN': label.optional() });

export const releaseFields = {
  version,
  dependencies: dependencies.optional(),
  engines: z.strictObject({ host: range }),
  title: localized.optional(),
  category: z.enum(['development', 'monitoring', 'documents', 'ai']).optional(),
};
const registryHeader = z.strictObject({
  schemaVersion: z.literal(2),
  rootVersion: z.int().positive(),
  version: z.int().positive(),
  issued: z.int().positive(),
  expires: z.int().positive(),
});
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const release = z.strictObject({
  id: pluginId,
  ...releaseFields,
  description: localized.optional(),
  defaultOff: z.boolean().optional(),
  signer: hash,
  digest: hash,
  entries: z.array(z.enum(sides)).min(1).max(sides.length),
  size: z.int().positive().max(pluginZipLimit),
  url: z.string().regex(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/releases\/download\/[\w.+-]+\/[\w.+-]+\.zip$/),
});
export const registrySchema = registryHeader.extend({ plugins: z.array(release).max(8192) });
export type Registry = z.output<typeof registrySchema>;
