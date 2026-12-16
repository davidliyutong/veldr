// Where the chat host's Claude Code adapter gets Anthropic's Agent SDK: a
// module loaded at run time, never a part of any executable
// (../../claudesdk.ts). installedSdk loads the pinned version from the
// machine's data directory (<data dir>/claude-agent-sdk/<version>/sdk.mjs,
// which ../sdkstore.ts installs), its SHA-256 checked again first; the
// entry imports Node's own modules only, so it resolves nothing of the
// directory around it. A compiled executable imports it as Bun or Node
// would (import() of its file URL: Bun's compiled executables load modules
// from the file system too).
import { realpath, utimes } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import type { Sdk } from '../../../../backend/machine/claudeTypes.ts';
import { ChatProtoError, Code } from '../../../../backend/shared/proto/chatproto/index.ts';
import { CLAUDE_SDK, sdkDir, type NpmTarball } from '../../shared/claudesdk.ts';
import { entryOk, readActiveSdkPin } from '../sdkstore.ts';

/** The SDK's module, as its types declare it. */
export type SdkModule = typeof Sdk;

/** Where the adapter gets the SDK. */
export interface SdkSource {
  /** The module; rejects with sdk_unavailable when the machine has none. */
  load(): Promise<SdkModule>;
}

/** The error of a chat the machine cannot run without the SDK. */
export const unavailable = (message: string): ChatProtoError =>
  new ChatProtoError({ code: Code.SdkUnavailable, message: `claude: ${message}` });

/** Evicts an entry path from Bun's unified module registry (which ignores
 * file:// query strings) so a replaced entry with a new sha256 at the same
 * version path reloads instead of returning the stale module. */
async function evictModuleCache(entryPath: string): Promise<void> {
  try {
    const cache = createRequire(import.meta.url).cache;
    if (!cache) return;
    delete cache[entryPath];
    const real = await realpath(entryPath).catch(() => entryPath);
    if (real !== entryPath) delete cache[real];
  } catch {
    // Runtimes without require.cache rely on the ?sha256= query string.
  }
}

/** The pinned SDK as installed in data directory base: loaded once per
 * pin in a process, its directory counted as used at each load. When pin is
 * omitted, honours an active overridden pin written by chatMachine beside the
 * SDK directory (falling back to compiled CLAUDE_SDK). */
export function installedSdk(base: string, explicitPin?: NpmTarball): SdkSource {
  const mods = new Map<string, Promise<SdkModule>>();
  return {
    async load() {
      const pin = explicitPin ?? (await readActiveSdkPin(base)) ?? CLAUDE_SDK;
      const dir = sdkDir(base, pin);
      const cacheKey = `${dir}#${pin.entry}#${pin.entrySha256}`;
      let mod = mods.get(cacheKey);
      if (!mod) {
        if (!(await entryOk(dir, pin)))
          throw unavailable(`${pin.name} ${pin.version} is not on this machine (${dir}); a hub installs it before a chat starts`);
        const entryPath = `${dir}/${pin.entry}`;
        await evictModuleCache(entryPath);
        const m = import(`${pathToFileURL(entryPath).href}?sha256=${pin.entrySha256}`) as Promise<SdkModule>;
        mods.set(cacheKey, m);
        mod = m;
        m.catch(() => {
          if (mods.get(cacheKey) === m) mods.delete(cacheKey);
        });
      }
      let m: SdkModule;
      try {
        m = await mod;
      } catch (e) {
        throw unavailable(`${pin.name} ${pin.version} did not load: ${(e as Error).message}`);
      }
      const now = new Date();
      await utimes(dir, now, now).catch(() => {});
      return m;
    },
  };
}
