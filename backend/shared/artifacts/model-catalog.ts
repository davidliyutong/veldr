// Single Node-clean source of truth for the local AI engine's model catalog
// and runtime validation of catalog overrides/manifests: fixed upstream HTTPS
// URLs, versions, byte sizes, licenses and SHA-256 checksums verified before
// activation (features/ai/models/manager.ts).
import { z } from 'zod';

export const RUNTIME_ABI_VERSION = 1;

export type ModelRole = 'fim' | 'text' | 'asr' | 'vad';

export type ModelId =
  | 'qwen2.5-coder-0.5b-fim'
  | 'qwen2.5-coder-1.5b-fim'
  | 'qwen2.5-coder-3b-fim'
  | 'qwen2.5-1.5b-instruct'
  | 'sensevoice-int8'
  | 'silero-vad'
  | (string & {});

export interface CatalogFile {
  key: 'main' | 'tokens';
  filename: string;
  url: string;
  sizeBytes: number;
  sha256: string;
}

export interface CatalogModel {
  id: ModelId;
  role: ModelRole;
  title: string;
  version: string;
  abi: number;
  sizeBytes: number;
  license: string;
  fimTokens?: { prefix: string; suffix: string; middle: string };
  /** Recommended where the local engine runs on a GPU, or on the CPU. */
  recommendedFor?: 'gpu' | 'cpu';
  /** Models this one does not work without: installed with it (one
   * download), removed with it unless another installed model requires
   * them, and part of whether it counts as installed. */
  requires?: readonly ModelId[];
  files: readonly CatalogFile[];
}

export type ModelCatalogEntry = CatalogModel;

const QWEN_FIM = { prefix: '<|fim_prefix|>', suffix: '<|fim_suffix|>', middle: '<|fim_middle|>' };

export const MODEL_CATALOG: readonly CatalogModel[] = [
  {
    id: 'qwen2.5-coder-0.5b-fim',
    role: 'fim',
    title: 'Qwen2.5-Coder-0.5B Base (Q8_0)',
    version: '2024-11-q8_0',
    abi: RUNTIME_ABI_VERSION,
    sizeBytes: 531_068_128,
    license: 'Apache-2.0',
    fimTokens: QWEN_FIM,
    recommendedFor: 'cpu',
    files: [
      {
        key: 'main',
        filename: 'qwen2.5-coder-0.5b-q8_0.gguf',
        url: 'https://huggingface.co/ggml-org/Qwen2.5-Coder-0.5B-Q8_0-GGUF/resolve/main/qwen2.5-coder-0.5b-q8_0.gguf',
        sizeBytes: 531_068_128,
        sha256: 'd0f8cd6c49bab52a0abdbe47948518b1f4d9b1a8a2a6825099cea31cea10ac56',
      },
    ],
  },
  {
    id: 'qwen2.5-coder-1.5b-fim',
    role: 'fim',
    title: 'Qwen2.5-Coder-1.5B Base (Q4_K_M)',
    version: '2024-11-q4_k_m',
    abi: RUNTIME_ABI_VERSION,
    sizeBytes: 986_048_352,
    license: 'Apache-2.0',
    fimTokens: QWEN_FIM,
    recommendedFor: 'gpu',
    files: [
      {
        key: 'main',
        filename: 'Qwen2.5-Coder-1.5B.Q4_K_M.gguf',
        url: 'https://huggingface.co/QuantFactory/Qwen2.5-Coder-1.5B-GGUF/resolve/main/Qwen2.5-Coder-1.5B.Q4_K_M.gguf',
        sizeBytes: 986_048_352,
        sha256: 'a9ccb6be802412e61e1acbee6287a23b11e56e94718560f910075c64b6194910',
      },
    ],
  },
  {
    id: 'qwen2.5-coder-3b-fim',
    role: 'fim',
    title: 'Qwen2.5-Coder-3B Base (Q8_0)',
    version: '2024-11-q8_0',
    abi: RUNTIME_ABI_VERSION,
    sizeBytes: 3_285_476_160,
    license: 'Qwen Research License',
    fimTokens: QWEN_FIM,
    files: [
      {
        key: 'main',
        filename: 'qwen2.5-coder-3b-q8_0.gguf',
        url: 'https://huggingface.co/ggml-org/Qwen2.5-Coder-3B-Q8_0-GGUF/resolve/main/qwen2.5-coder-3b-q8_0.gguf',
        sizeBytes: 3_285_476_160,
        sha256: 'a522a906e299ed34db738b9626b2cd0da9e446c14674468a22fc2eae3dbd344d',
      },
    ],
  },
  {
    id: 'qwen2.5-1.5b-instruct',
    role: 'text',
    title: 'Qwen2.5-1.5B-Instruct (Q4_K_M)',
    version: '2024-09-q4_k_m',
    abi: RUNTIME_ABI_VERSION,
    sizeBytes: 1_117_320_736,
    license: 'Apache-2.0',
    files: [
      {
        key: 'main',
        filename: 'qwen2.5-1.5b-instruct-q4_k_m.gguf',
        url: 'https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct-GGUF/resolve/main/qwen2.5-1.5b-instruct-q4_k_m.gguf',
        sizeBytes: 1_117_320_736,
        sha256: '6a1a2eb6d15622bf3c96857206351ba97e1af16c30d7a74ee38970e434e9407e',
      },
    ],
  },
  {
    id: 'sensevoice-int8',
    role: 'asr',
    title: 'SenseVoice Small (INT8 Multilingual ASR)',
    version: '2024-07-17-int8',
    abi: RUNTIME_ABI_VERSION,
    sizeBytes: 239_233_841 + 315_894,
    license: 'Apache-2.0',
    requires: ['silero-vad'],
    files: [
      {
        key: 'main',
        filename: 'model.int8.onnx',
        url: 'https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/model.int8.onnx',
        sizeBytes: 239_233_841,
        sha256: 'c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51',
      },
      {
        key: 'tokens',
        filename: 'tokens.txt',
        url: 'https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/tokens.txt',
        sizeBytes: 315_894,
        sha256: 'f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc',
      },
    ],
  },
  {
    id: 'silero-vad',
    role: 'vad',
    title: 'Silero VAD (ONNX)',
    version: 'v4-onnx',
    abi: RUNTIME_ABI_VERSION,
    sizeBytes: 643_854,
    license: 'MIT',
    files: [
      {
        key: 'main',
        filename: 'silero_vad.onnx',
        url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx',
        sizeBytes: 643_854,
        sha256: '9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6',
      },
    ],
  },
];

export function modelById(id: string): CatalogModel | undefined {
  return MODEL_CATALOG.find((m) => m.id === id);
}

const HEX64_RE = /^[0-9a-f]{64}$/;
const SAFE_MODEL_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SAFE_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_MODEL_FILE_BYTES = 16 * 1024 * 1024 * 1024; // 16 GiB

// Private and internal hosts are allowed: an air-gapped site serves models
// from an internal mirror, and each file's SHA-256 verifies what it sends.
function isSafeCatalogUrl(raw: string): boolean {
  if (!raw || raw.length > 2048 || /[\u0000-\u001f\u007f]/.test(raw)) return false;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:') return false;
    if (u.username || u.password) return false;
    return true;
  } catch {
    return false;
  }
}

export const catalogFileSchema = z.object({
  key: z.enum(['main', 'tokens']),
  filename: z.string().refine((s) => SAFE_FILENAME_RE.test(s) && !s.includes('..'), 'unsafe model filename'),
  url: z.string().refine(isSafeCatalogUrl, 'model url must be an https URL without credentials'),
  sizeBytes: z.number().int().positive().max(MAX_MODEL_FILE_BYTES),
  sha256: z.string().refine((s) => HEX64_RE.test(s), 'model file sha256 must be 64 lowercase hex chars'),
});

export const catalogModelSchema = z
  .object({
    id: z.string().refine((s) => SAFE_MODEL_ID_RE.test(s) && !s.includes('..'), 'invalid model id'),
    role: z.enum(['fim', 'text', 'asr', 'vad']),
    title: z.string().min(1).max(160),
    version: z.string().refine((s) => SAFE_VERSION_RE.test(s) && !s.includes('..'), 'invalid model version'),
    abi: z.literal(RUNTIME_ABI_VERSION),
    sizeBytes: z
      .number()
      .int()
      .positive()
      .max(MAX_MODEL_FILE_BYTES * 2),
    license: z.string().min(1).max(120),
    fimTokens: z.object({ prefix: z.string().max(64), suffix: z.string().max(64), middle: z.string().max(64) }).optional(),
    recommendedFor: z.enum(['gpu', 'cpu']).optional(),
    requires: z
      .array(z.string().refine((s) => SAFE_MODEL_ID_RE.test(s) && !s.includes('..')))
      .max(8)
      .optional(),
    files: z.array(catalogFileSchema).min(1).max(8),
  })
  .superRefine((m, ctx) => {
    const keys = new Set<string>();
    const filenames = new Set<string>();
    for (const [fi, f] of m.files.entries()) {
      if (keys.has(f.key)) {
        ctx.addIssue({ code: 'custom', path: ['files', fi, 'key'], message: `duplicate file key ${f.key}` });
      }
      keys.add(f.key);
      const lower = f.filename.toLowerCase();
      if (filenames.has(lower)) {
        ctx.addIssue({ code: 'custom', path: ['files', fi, 'filename'], message: `duplicate file filename ${f.filename}` });
      }
      filenames.add(lower);
    }
    if (!keys.has('main')) {
      ctx.addIssue({ code: 'custom', path: ['files'], message: 'model files must include a main entry' });
    }
  });

export const catalogModelsSchema = z
  .array(catalogModelSchema)
  .min(1)
  .max(64)
  .superRefine((models, ctx) => {
    const ids = new Set<string>();
    for (const [i, m] of models.entries()) {
      if (ids.has(m.id)) {
        ctx.addIssue({ code: 'custom', path: [i, 'id'], message: `duplicate model id ${m.id}` });
      }
      ids.add(m.id);
    }
    for (const [i, m] of models.entries()) {
      for (const req of m.requires ?? []) {
        if (!ids.has(req) || req === m.id) {
          ctx.addIssue({ code: 'custom', path: [i, 'requires'], message: `invalid requirement ${req}` });
        }
      }
    }
  });

/** Validates an array of catalog models from an override, manifest, or cached
 * artifact JSON. Throws a descriptive Error when invalid. */
export function validateCatalogModels(raw: unknown): readonly CatalogModel[] {
  const res = catalogModelsSchema.safeParse(raw);
  if (!res.success) {
    const first = res.error.issues[0];
    const where = first?.path?.length ? `${first.path.join('.')}: ` : '';
    throw new Error(`model-catalog models invalid: ${where}${first?.message ?? 'invalid schema'}`);
  }
  return res.data;
}
