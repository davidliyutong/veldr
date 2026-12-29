import { sdk } from '../machine/workbench-sdk.ts';
import type { MachineContext } from '../../../packages/services/src/plugin.ts';
import { posix as path } from 'node:path';
import { stateLog } from '#shared/lib/state-worker.ts';
import { cleanEnv } from '#machine/env.ts';
import { expandPath } from '#machine/paths.ts';
import type { Protocol } from '#shared/proto/protocol.ts';
import { z } from 'zod';
import { Fail } from '#shared/lib/fail.ts';
import { preloadNativeAddon } from '#shared/native/index.ts';
import { readRegular } from '#shared/host/regular.ts';
import { importModule } from '#shared/plugins/loader.ts';
import {
  createPluginNativeLoader,
  currentNativePlatform,
  isMachineNativePlatform,
  pluginNativeExtractedFilename,
} from '#shared/plugins/native.ts';
import type { PackageActions, PackageWorkerData } from '#machine/package-action.ts';

function packagedNativeLoader(m: PackageWorkerData['module'], directory: string): <T = Record<string, unknown>>() => T {
  const plat = currentNativePlatform();
  const spec = plat && isMachineNativePlatform(plat) ? m.native?.[plat] : undefined;
  if (spec) {
    return createPluginNativeLoader({
      pluginId: m.id,
      installed: {
        path: path.join(directory, 'native', pluginNativeExtractedFilename(m.id, spec.integrity)),
        integrity: spec.integrity,
        size: spec.size,
      },
    });
  }
  return <T = Record<string, unknown>>(): T => {
    throw new Error(`Native addon for plugin "${m.id}" is not available for platform ${plat ?? `${process.platform}-${process.arch}`}`);
  };
}

// Only the session's verified cache can supply code. Recheck after opening
// the file on the worker and import those exact bytes, never a filesystem URL.
export function packageActions({ module: m, target, directory }: PackageWorkerData): PackageActions {
  const cachePath = path.join(directory, 'cache');
  const stop = new AbortController();
  const session = { client: target.client };
  const loadNativeAddon = packagedNativeLoader(m, directory);
  async function load() {
    await preloadNativeAddon({ hostDir: target.host, instance: target.instance }).catch(() => {});
    const code = await readRegular(path.join(directory, 'machine.mjs'), m.size, { noFollow: true });
    if (!code || code.length !== m.size) throw new Fail('plugin_not_installed', 409);
    const module = await importModule(code, m.integrity, sdk);
    if (!m.api) return { actions: module.actions };
    if (typeof module.createPlugin !== 'function') throw new Fail('bad_params');
    const plugin = module.createPlugin();
    const protocol: Protocol = plugin.protocol;
    if (protocol.id !== m.id || m.actions.some((name) => !Object.hasOwn(protocol.actions, name) || protocol.actions[name].stream))
      throw new Fail('bad_params');
    const env = {
      ...target,
      cachePath,
      logger: stateLog,
      signal: stop.signal,
      environ: () => cleanEnv(),
      expand: (p: string) => expandPath(target.home, p),
      loadNativeAddon,
    };
    const served = plugin.start(env);
    if (!served) throw new Fail('bad_params');
    await served.housekeep?.(new Date());
    return {
      actions: served.actions,
      env,
      protocol,
      housekeep: (now: Date) => served.housekeep?.(now),
      canSuspend: () => served.canSuspend?.() ?? true,
      close: () => served.close?.(),
    };
  }
  let loaded: ReturnType<typeof load> | undefined;
  return {
    async invoke(signal, action, params, taskTrace) {
      if (!m.actions.includes(action)) throw new Fail('bad_params', 400);
      signal.throwIfAborted();
      const { actions, protocol, env } = await (loaded ??= load());
      if (!actions || !Object.hasOwn(actions, action) || typeof actions[action] !== 'function') throw new Fail('bad_params', 400);
      signal.throwIfAborted();
      if (protocol) {
        const schema = protocol.actions[action];
        if (!schema || schema.stream) throw new Fail('bad_params');
        const input = schema.params.safeParse(params);
        if (!input.success) throw new Fail('bad_params');
        const value = await actions[action](input.data, { ...env, signal, session, taskTrace });
        return schema.result.parse(value);
      }
      const result = await actions[action](z.json().parse(params), {
        signal,
        cachePath,
        home: target.home,
        instance: target.instance,
        platform: process.platform,
        arch: process.arch,
        loadNativeAddon,
      } satisfies MachineContext);
      return z.json().parse(result);
    },
    async housekeep(signal, now) {
      if (!loaded) return;
      const program = await loaded;
      signal.throwIfAborted();
      await program.housekeep?.(new Date(now));
    },
    async canSuspend() {
      return (await loaded)?.canSuspend?.() ?? true;
    },
    async dispose() {
      stop.abort();
      if (loaded) await (await loaded).close?.();
    },
  };
}
