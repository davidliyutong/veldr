import { modelJsonValues } from '../../../backend/shared/agents/model-output.ts';
import { z } from '../../../backend/shared/vendor/zod.ts';

/** ACP and Pi have no native structured-output channel. Enforce the task's
 * own schema before treating text from either adapter as a successful reply. */
export function extractAndValidateJson(raw: string, schema: Record<string, unknown>): string | undefined {
  const validator = z.fromJSONSchema(schema);
  for (const value of modelJsonValues(raw)) {
    if (validator.safeParse(value).success) return JSON.stringify(value);
  }
  return undefined;
}

export function buildOneshotPrompt(req: {
  system: string;
  user: string;
  maxOutputTokens?: number;
  jsonSchema?: Record<string, unknown>;
}): string {
  const sysParts = [req.system];
  if (req.maxOutputTokens && req.maxOutputTokens > 0) {
    sysParts.push(`Keep your response concise and within approximately ${req.maxOutputTokens} output tokens.`);
  }
  if (req.jsonSchema) {
    sysParts.push(
      'You MUST respond with ONLY a single valid JSON value conforming strictly to the following JSON Schema. Do not wrap the JSON in markdown code fences or add any commentary before or after it.',
      `JSON Schema:\n${JSON.stringify(req.jsonSchema)}`,
    );
  }
  return `${sysParts.join('\n\n')}\n\n${req.user}`;
}
