import { capturedEfforts } from './agy-efforts.ts' with { type: 'macro' };

const legacyEfforts = capturedEfforts();

/** Only for usage reporting. ACP selection needs the unmodified identifier. */
export function agyUsageModel(model: string, efforts: readonly string[] = legacyEfforts): string {
  // Antigravity's Hydrogen subagents put "tiered" before the thinking
  // level. Treat the whole suffix as a unit only for a declared level.
  const tiered = /^(gemini-4-hydrogen)-tiered-(.+)$/.exec(model);
  if (tiered) return efforts.includes(tiered[2]) ? tiered[1] : model;
  let length = 0;
  for (const effort of efforts) {
    if (effort.length > length && model.length > effort.length + 1 && model.endsWith('-' + effort)) length = effort.length;
  }
  return length ? model.slice(0, -length - 1) : model;
}
