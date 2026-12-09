// The local engine's models: fixed upstream HTTPS URLs, versions, byte
// sizes, licenses and SHA-256 checksums verified before activation
// (models/manager.ts). Three sizes of the code completion model: 0.5B for
// CPUs, 1.5B for most machines, 3B with a GPU (the same base models
// llama.cpp's editor extensions use for completion). The speech model
// requires the voice detection model: the two install as one download and the
// voice detection model goes with the speech model (models/manager.ts).

export const RUNTIME_ABI_VERSION = 1;

export type ModelRole = 'fim' | 'text' | 'asr' | 'vad';

export type ModelId =
  'qwen2.5-coder-0.5b-fim' | 'qwen2.5-coder-1.5b-fim' | 'qwen2.5-coder-3b-fim' | 'qwen2.5-1.5b-instruct' | 'sensevoice-int8' | 'silero-vad';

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

const QWEN_FIM = { prefix: '<|fim_prefix|>', suffix: '<|fim_suffix|>', middle: '<|fim_middle|>' };

export type ModelCatalogEntry = CatalogModel;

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
