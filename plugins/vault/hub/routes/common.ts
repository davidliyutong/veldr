// Shared HTTP request schemas, body parser, error builders and lock-check
// middleware types for the vault feature's routes.
import type { MiddlewareHandler } from '../../../../backend/shared/vendor/hono.ts';
import { z } from '../../../../backend/shared/vendor/zod.ts';
import { Fail } from '../../../../backend/plugin-api/errors.ts';
import { readBody } from '../../../../backend/plugin-api/http.ts';
import type { Ctx, Env } from '../../../../backend/plugin-api/http.ts';
import { type Subject, VaultError } from '../crypto.ts';

export const str = z.string().nullish();
export const proof = z.object({
  nonce: z.string().default(''),
  mac: str,
  credential: str,
  clientDataJSON: str,
  authenticatorData: str,
  signature: str,
});
export const opt = <T>(v: T | null | undefined): T | undefined => v ?? undefined;

export interface VaultGate {
  /** Requires the vault to be unlocked and touches the auto-lock timer. */
  readonly unlocked: MiddlewareHandler<Env>;
  /** Requires the vault to be unlocked without touching the auto-lock timer. */
  readonly unlockedRead: MiddlewareHandler<Env>;
}

/** A request's JSON body of at most limit bytes, against schema; optional
 * takes an empty body for {}. */
export async function body<S extends z.ZodType>(c: Ctx, schema: S, limit: number, optional = false): Promise<z.output<S>> {
  const bytes = await readBody(c.req.raw, limit);
  let raw: unknown = {};
  if (bytes.length || !optional) {
    try {
      raw = JSON.parse(Buffer.from(bytes).toString('utf8'));
    } catch (e) {
      throw new Fail('bad_request', 400, `invalid JSON: ${(e as Error).message}`);
    }
  }
  const r = schema.safeParse(raw);
  if (!r.success) throw new Fail('bad_request', 400, r.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));
  return r.data;
}

export const bad = (message: string) => new Fail('bad_request', 400, message);
export const notFound = (message: string, subject?: Subject) => new VaultError('not_found', message, { subject });
