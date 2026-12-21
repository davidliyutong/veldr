import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { withoutForeignRuntimeVars } from '#shared/lib/bunenv.ts';
import { extensions } from './extensions.ts';
import type { ExtensionModules } from '#kernel/plugins/extensions/api.ts';
import type { ExtensionHostProvider, SpawnExtensionHost } from '#kernel/plugins/extensions/contract.ts';
import { pipePort } from './extension-pipe.ts';

function launch(args: string[], log: Parameters<SpawnExtensionHost>[0]) {
  const child = spawn(process.execPath, args, { stdio: 'pipe', env: withoutForeignRuntimeVars(process.env), windowsHide: true });
  const port = pipePort(child.stdout, child.stdin);
  child.stderr.on('data', (data: Buffer) => log(data.toString('utf8').trimEnd()));
  const exited = new Promise<void>((resolve) => {
    child.once('error', (error) => {
      log(error.message);
      if (!child.pid) resolve();
    });
    child.once('exit', () => resolve());
  });
  return {
    port,
    pid: child.pid ?? 0,
    exited,
    kill: () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    },
  };
}

function command() {
  const runtime = globalThis as { Bun?: { isStandaloneExecutable?: boolean } };
  return runtime.Bun?.isStandaloneExecutable ? ['extension-host'] : [fileURLToPath(new URL('./extension-main.ts', import.meta.url))];
}

export function extensionHostFor(modules: ExtensionModules, args?: string[]): ExtensionHostProvider {
  return {
    supports: (key, id) => modules.get(key)?.id === id,
    spawn: (log) => launch(args ?? command(), log),
  };
}

export const extensionHost = extensionHostFor(extensions);
