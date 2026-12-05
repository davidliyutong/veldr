// Pinned upstream releases of the native submodules that package large
// upstream projects in independent repositories
// (davidliyutong/<slug>-<component>); the helpers of our own, whose protocols
// change with the hub, are built from native/ instead (native/README.md):
//   - encoder:    Linux FFmpeg/NVENC/VA-API/libvpx window video encoder
//   - vt:         Ghostty libghostty-vt WebAssembly terminal emulator
//   - ai-runtime: Hub-only local AI native workers (llama.cpp + sherpa-onnx)
//
// Downloads are verified against these SHA-256 digests at fetch time
// (fetch-deps.ts) before any member is extracted.
import {
  AI_RUNTIME,
  AI_RUNTIME_OWNER,
  AI_RUNTIME_PLATFORMS,
  MAX_AI_RUNTIME_ARCHIVE,
  type AiRuntimePlatform,
} from '../shared/ai-runtime/manifest.ts';
import type { Artifact } from './hcdist.ts';

export { AI_RUNTIME, AI_RUNTIME_PLATFORMS, MAX_AI_RUNTIME_ARCHIVE, type AiRuntimePlatform };

export const OWNER = AI_RUNTIME_OWNER;
// Fixed upstream repository prefix on GitHub (stays unchanged if a fork
// renames the downstream product with scripts/rename.sh).
const UPSTREAM = ['vel', 'dr'].join('');

/** Bounds a release archive download (encoder archives are ~4 MB). */
export const MAX_DEP_ARCHIVE = 128 << 20;
/** Bounds an extracted binary or wasm module. */
export const MAX_DEP_BINARY = 64 << 20;
/** Bounds an extracted license or notice file. */
export const MAX_DEP_LICENSE = 4 << 20;

export interface SubmoduleRelease {
  repo: string;
  version: string;
  artifacts: Readonly<Record<string, Artifact>>;
}

export const ENCODER: SubmoduleRelease = {
  repo: `${UPSTREAM}-encoder`,
  version: '0.1.0',
  artifacts: {
    'linux-amd64': {
      name: `${UPSTREAM}-encoder-linux-amd64.tar.gz`,
      sha256: '0947b5b8e990001bc8e85c9b4c915a8875b58eab4fe5713901de7b0a0f237f6f',
    },
    'linux-arm64': {
      name: `${UPSTREAM}-encoder-linux-arm64.tar.gz`,
      sha256: 'c8b9afd6960e5a396696b8ef7c1ce46cde44915318938c409cd9eecd138bb274',
    },
  },
};

export const ENCODER_LICENSES = [
  'FFMPEG-LGPL-2.1.txt',
  'LIBDRM-LICENSE.txt',
  'LIBVA-LICENSE.txt',
  'LIBVPX-LICENSE.txt',
  'LIBVPX-PATENTS.txt',
  'NV-CODEC-HEADERS-LICENSE.txt',
  'README.md',
] as const;

export const VT: SubmoduleRelease = {
  repo: `${UPSTREAM}-vt`,
  version: '0.1.0',
  artifacts: {
    wasm: {
      name: `${UPSTREAM}-vt-wasm.tar.gz`,
      sha256: '668315a60392824867118e47c4d261d4302a7427ea24ac32cffe622b471d89bc',
    },
  },
};

export const ALL_SUBMODULES = {
  encoder: ENCODER,
  vt: VT,
  'ai-runtime': AI_RUNTIME,
} as const;

export type SubmoduleKind = keyof typeof ALL_SUBMODULES;

/** GitHub release asset URL for a submodule artifact. */
export function depUrlOf(rel: SubmoduleRelease, a: Artifact): string {
  return `https://github.com/${OWNER}/${rel.repo}/releases/download/v${rel.version}/${a.name}`;
}
