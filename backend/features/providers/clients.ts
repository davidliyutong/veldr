// The HTTP APIs an API entry speaks: OpenAI's Responses (store: false),
// Anthropic's Messages, OpenAI's Chat Completions as compatible endpoints
// implement it, code completion between a prefix and a suffix (legacy
// /completions with suffix, Mistral's /fim/completions), and the models'
// lists. One request each, redirects refused, answers read within a bound;
// keys travel in headers only and appear in no message.
import type { ApiEntry, FetchLike, FimRequest, FimResult, ModelInfo, TextRequest, TextResult } from './types.ts';
import { sanitize } from '#shared/lib/redact.ts';
import { invalidResponse, ProviderFail, unreachable, upstreamFail } from './errors.ts';

export const ANTHROPIC_VERSION = '2023-06-01';
/** The most of an answer read (UTF-8 bytes). */
export const MAX_ANSWER = 4 << 20;
export const MAX_MODELS_ANSWER = 1 << 20;
const MAX_LISTED_MODELS = 2000;
/** How long listing models may take. */
export const MODELS_TIMEOUT_MS = 10_000;

export interface Call {
  entry: ApiEntry;
  key: string;
  fetch: FetchLike;
}

function headers(c: Call): Record<string, string> {
  const h: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' };
  if (c.entry.type === 'anthropic') {
    if (c.key) h['x-api-key'] = c.key;
    h['anthropic-version'] = ANTHROPIC_VERSION;
  } else if (c.entry.type === 'gemini') {
    if (c.key) h['x-goog-api-key'] = c.key;
  } else if (c.key) {
    h.Authorization = `Bearer ${c.key}`;
  }
  return h;
}

/** Reads res's body incrementally up to limit UTF-8 bytes. When total bytes
 * exceed limit (or a valid Content-Length declares more), cancels the stream
 * immediately without consuming trailing chunks and throws onTooLarge(). */
export async function readBoundedText(res: Response, limit: number, onTooLarge: () => Error): Promise<string> {
  const rawLen = res.headers.get('content-length');
  if (rawLen !== null) {
    const len = Number(rawLen);
    if (Number.isFinite(len) && len > limit) {
      await res.body?.cancel().catch(() => {});
      throw onTooLarge();
    }
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let finished = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        break;
      }
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > limit) {
        finished = true;
        await reader.cancel().catch(() => {});
        throw onTooLarge();
      }
      chunks.push(value);
    }
  } finally {
    if (!finished) await reader.cancel().catch(() => {});
    try {
      reader.releaseLock();
    } catch {
      // already released
    }
  }
  if (total === 0) return '';
  const buf = new Uint8Array(total);
  let off = 0;
  for (const chunk of chunks) {
    buf.set(chunk, off);
    off += chunk.byteLength;
  }
  return new TextDecoder().decode(buf);
}

async function readJson(res: Response, limit: number, c: Call, model?: string): Promise<unknown> {
  const text = await readBoundedText(res, limit, () => invalidResponse(c.entry.id, model, 'answer too large'));
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw invalidResponse(c.entry.id, model, 'not JSON', sanitize(text.slice(0, 120), { key: c.key }));
  }
}

async function send(
  c: Call,
  method: 'GET' | 'POST',
  path: string,
  o: { body?: unknown; signal: AbortSignal; model?: string; limit?: number },
): Promise<unknown> {
  const url = c.entry.baseUrl + path;
  let res: Response;
  try {
    res = await c.fetch(url, {
      method,
      redirect: 'error',
      headers: headers(c),
      ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }),
      signal: o.signal,
    });
  } catch (e) {
    if (o.signal.aborted) throw e;
    throw unreachable(e, { provider: c.entry.id, model: o.model, url });
  }
  if (!res.ok) throw await upstreamFail(res, { provider: c.entry.id, model: o.model, key: c.key });
  return readJson(res, o.limit ?? MAX_ANSWER, c, o.model);
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const obj = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});

/** Whether a failed structured-output call should retry without json_schema. */
function isSchemaRejected(e: unknown): boolean {
  if (!(e instanceof ProviderFail)) return false;
  const st = e.provider.status;
  return (e.code === 'upstream_rejected' && (st === 400 || st === 422)) || (e.code === 'upstream_error' && st === 501);
}

/** Extracts text from an OpenAI-compatible message content field (either a
 * plain string or an array of content parts). */
function extractMessageContent(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .map(obj)
      .filter((p) => (p.type === 'text' || p.type === 'output_text' || p.type === undefined) && typeof p.text === 'string')
      .map((p) => p.text as string)
      .join('')
      .trim();
  }
  return '';
}

/** One turn of text from the entry. */
export async function generate(c: Call, req: TextRequest): Promise<TextResult> {
  switch (c.entry.type) {
    case 'openai':
      return responses(c, req);
    case 'anthropic':
      return messages(c, req);
    case 'gemini':
      return geminiGenerate(c, req);
    case 'openai-compatible':
      return chat(c, req);
  }
}

async function responses(c: Call, req: TextRequest): Promise<TextResult> {
  const base: Record<string, unknown> = {
    model: req.model,
    store: false,
    instructions: req.system,
    input: [{ role: 'user', content: [{ type: 'input_text', text: req.user }] }],
    max_output_tokens: req.maxOutputTokens,
  };
  const payload = req.jsonSchema
    ? {
        ...base,
        text: { format: { type: 'json_schema', name: req.jsonSchema.name, schema: req.jsonSchema.schema, strict: true } },
      }
    : base;
  let raw: unknown;
  try {
    raw = await send(c, 'POST', '/responses', { body: payload, signal: req.signal, model: req.model });
  } catch (e) {
    if (!(req.jsonSchema && isSchemaRejected(e))) throw e;
    raw = await send(c, 'POST', '/responses', { body: base, signal: req.signal, model: req.model });
  }
  const body = obj(raw);
  let text = typeof body.output_text === 'string' ? body.output_text : '';
  if (!text && Array.isArray(body.output)) {
    const parts: string[] = [];
    for (const item of body.output as unknown[]) {
      const it = obj(item);
      if (it.type !== 'message' || !Array.isArray(it.content)) continue;
      for (const p of it.content as unknown[]) {
        const part = obj(p);
        if ((part.type === 'output_text' || part.type === 'text') && typeof part.text === 'string') parts.push(part.text);
      }
    }
    text = parts.join('');
  }
  text = text.trim();
  if (!text) throw invalidResponse(c.entry.id, req.model, 'empty output');
  const usage = obj(body.usage);
  return {
    text,
    model: typeof body.model === 'string' && body.model ? body.model : req.model,
    inputTokens: num(usage.input_tokens),
    outputTokens: num(usage.output_tokens),
  };
}

async function messages(c: Call, req: TextRequest): Promise<TextResult> {
  const payload = {
    model: req.model,
    max_tokens: req.maxOutputTokens,
    system: req.system,
    messages: [{ role: 'user', content: req.user }],
  };
  const body = obj(await send(c, 'POST', '/messages', { body: payload, signal: req.signal, model: req.model }));
  const text = (Array.isArray(body.content) ? (body.content as unknown[]) : [])
    .map(obj)
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text as string)
    .join('')
    .trim();
  if (!text) throw invalidResponse(c.entry.id, req.model, 'empty output');
  const usage = obj(body.usage);
  return {
    text,
    model: typeof body.model === 'string' && body.model ? body.model : req.model,
    inputTokens: num(usage.input_tokens),
    outputTokens: num(usage.output_tokens),
  };
}

async function geminiGenerate(c: Call, req: TextRequest): Promise<TextResult> {
  const modelId = req.model.replace(/^models\//, '');
  const path = `/models/${encodeURIComponent(modelId)}:generateContent`;
  const baseGenConfig: Record<string, unknown> = { maxOutputTokens: req.maxOutputTokens };
  const base: Record<string, unknown> = {
    ...(req.system ? { systemInstruction: { parts: [{ text: req.system }] } } : {}),
    contents: [{ role: 'user', parts: [{ text: req.user }] }],
    generationConfig: baseGenConfig,
  };
  const withSchema = req.jsonSchema
    ? {
        ...base,
        generationConfig: {
          ...baseGenConfig,
          responseMimeType: 'application/json',
          responseJsonSchema: req.jsonSchema.schema,
        },
      }
    : base;
  let raw: unknown;
  try {
    raw = await send(c, 'POST', path, { body: withSchema, signal: req.signal, model: req.model });
  } catch (e) {
    if (!(req.jsonSchema && isSchemaRejected(e))) throw e;
    raw = await send(c, 'POST', path, { body: base, signal: req.signal, model: req.model });
  }
  const body = obj(raw);
  const candidate = obj(Array.isArray(body.candidates) ? body.candidates[0] : undefined);
  const parts = Array.isArray(obj(candidate.content).parts) ? (obj(candidate.content).parts as unknown[]) : [];
  const text = parts
    .map(obj)
    .filter((p) => p.thought !== true && typeof p.text === 'string')
    .map((p) => p.text as string)
    .join('')
    .trim();
  if (!text) throw invalidResponse(c.entry.id, req.model, 'empty output');
  const usage = obj(body.usageMetadata);
  return {
    text,
    model: typeof body.modelVersion === 'string' && body.modelVersion ? body.modelVersion : modelId,
    inputTokens: num(usage.promptTokenCount),
    outputTokens: num(usage.candidatesTokenCount),
  };
}

async function chat(c: Call, req: TextRequest): Promise<TextResult> {
  const base: Record<string, unknown> = {
    model: req.model,
    messages: [
      { role: 'system', content: req.system },
      { role: 'user', content: req.user },
    ],
    max_tokens: req.maxOutputTokens,
    stream: false,
  };
  const withSchema = req.jsonSchema
    ? {
        ...base,
        response_format: { type: 'json_schema', json_schema: { name: req.jsonSchema.name, schema: req.jsonSchema.schema, strict: true } },
      }
    : base;
  let raw: unknown;
  try {
    raw = await send(c, 'POST', '/chat/completions', { body: withSchema, signal: req.signal, model: req.model });
  } catch (e) {
    // Many compatible endpoints refuse structured output (400, 422, or 501):
    // the prompt asks for JSON anyway, so ask again without it.
    if (!(req.jsonSchema && isSchemaRejected(e))) throw e;
    raw = await send(c, 'POST', '/chat/completions', { body: base, signal: req.signal, model: req.model });
  }
  const body = obj(raw);
  const choice = obj(Array.isArray(body.choices) ? body.choices[0] : undefined);
  const text = extractMessageContent(obj(choice.message).content);
  if (!text) throw invalidResponse(c.entry.id, req.model, 'empty output');
  const usage = obj(body.usage);
  return {
    text,
    model: typeof body.model === 'string' && body.model ? body.model : req.model,
    inputTokens: num(usage.prompt_tokens),
    outputTokens: num(usage.completion_tokens),
  };
}

/** The code between a prefix and a suffix, from an entry with a FIM style. */
export async function fim(c: Call, req: FimRequest): Promise<FimResult> {
  const style = c.entry.fim;
  if (!style) throw new ProviderFail('model_unavailable', 400, { id: c.entry.id, model: req.model }, { message: 'no code completion' });
  const payload = {
    model: req.model,
    prompt: req.prefix,
    suffix: req.suffix,
    max_tokens: req.maxTokens,
    temperature: 0,
    stream: false,
    ...(req.stop.length ? { stop: req.stop.slice(0, 4) } : {}),
  };
  const path = style === 'mistral-fim' ? '/fim/completions' : '/completions';
  const body = obj(await send(c, 'POST', path, { body: payload, signal: req.signal, model: req.model }));
  const choice = obj(Array.isArray(body.choices) ? body.choices[0] : undefined);
  const content = typeof choice.text === 'string' ? choice.text : obj(choice.message).content;
  if (typeof content !== 'string') throw invalidResponse(c.entry.id, req.model, 'no completion');
  const usage = obj(body.usage);
  return { text: content, inputTokens: num(usage.prompt_tokens), outputTokens: num(usage.completion_tokens) };
}

/** The models the entry lists (GET /models). */
export async function listModels(c: Call, signal: AbortSignal): Promise<ModelInfo[]> {
  const path = c.entry.type === 'anthropic' ? '/models?limit=1000' : c.entry.type === 'gemini' ? '/models?pageSize=1000' : '/models';
  const body = obj(await send(c, 'GET', path, { signal, limit: MAX_MODELS_ANSWER }));
  const data = Array.isArray(body.data) ? (body.data as unknown[]) : Array.isArray(body.models) ? (body.models as unknown[]) : [];
  const out: ModelInfo[] = [];
  const seen = new Set<string>();
  for (const d of data) {
    const m = obj(d);
    if (
      c.entry.type === 'gemini' &&
      Array.isArray(m.supportedGenerationMethods) &&
      !m.supportedGenerationMethods.includes('generateContent')
    ) {
      continue;
    }
    const rawId = typeof m.id === 'string' ? m.id : typeof m.name === 'string' ? m.name : '';
    const id = c.entry.type === 'gemini' ? rawId.replace(/^models\//, '') : rawId;
    if (!id || seen.has(id) || id.length > 128) continue;
    seen.add(id);
    const rawName = typeof m.display_name === 'string' ? m.display_name : typeof m.displayName === 'string' ? m.displayName : undefined;
    const name = rawName && rawName !== id ? rawName : undefined;
    out.push({ id, ...(name ? { name } : {}) });
    if (out.length >= MAX_LISTED_MODELS) break;
  }
  return out;
}
