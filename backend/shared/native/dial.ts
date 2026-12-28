import { getLoadedNativeAddonSync, type NativeTransportProcess } from './index';

export function startDial(options: {
  executable: string;
  args: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  graceMs?: number;
  onStderr?: (line: string) => void;
}): NativeTransportProcess {
  const addon = getLoadedNativeAddonSync();
  if (!addon) throw Error('native transport unavailable');
  const env: Record<string, string> = {};
  // A caller may have removed variables in this runtime only, or changed
  // HOME and PATH. The native child must see the caller's exact environment.
  for (const [name, value] of Object.entries(options.env ?? process.env)) if (value !== undefined) env[name] = value;
  const child = new addon.NativeTransportProcess({
    executable: options.executable,
    args: options.args,
    env,
    cwd: options.cwd,
    graceMs: options.graceMs,
  });
  const log = options.onStderr;
  if (log) void diagnostics(child, log).catch(() => child.close());
  return child;
}

async function diagnostics(child: NativeTransportProcess, log: (line: string) => void) {
  for (;;) {
    const line = await child.diagnostic();
    if (line == null) return;
    log(line);
  }
}
