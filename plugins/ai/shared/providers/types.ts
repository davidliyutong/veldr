// What the AI assistant's tasks ask of a model: one turn of text (the
// registry's TextRequest, plugins/providers/shared/types.ts) for a task.
import type { TextRequest, TextResult } from '../../../providers/shared/types.ts';
import type { AiTextTask } from '../settings.ts';

export type { FetchLike } from '../../../providers/shared/types.ts';

export interface GenerateRequest extends TextRequest {
  task: AiTextTask;
}

export type GenerateResult = TextResult;
