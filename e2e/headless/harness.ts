// Shared Bun test harness for the headless Docker-SSH / multi-version node-upgrade
// E2E suite (`make e2e-headless` / `scripts/e2e.sh --headless`).
// Zero Electron, Playwright, renderer, or Xvfb overhead — reuses dist/e2e headless
// artifacts (`hub`, `hub-newer`, `machines`, `machines-newer`, `linux-<arch>/e2e-fakes`).

import { checkHeadlessBuilt } from '../harness/paths.ts';
import { sweepLeftovers, warmRuntimeSeed } from '../harness/home.ts';
import { Instance } from '../harness/instance.ts';
import { SSHMachine, sshUnavailable, sweepContainers } from '../harness/sshd.ts';

let initialized = false;
let dockerReason: string | undefined;

export function ensureHeadlessSetup(): void {
  if (initialized) return;
  initialized = true;
  checkHeadlessBuilt();
  sweepLeftovers();
  warmRuntimeSeed();
  dockerReason = sshUnavailable();
  if (dockerReason) {
    console.warn(`SSH machine headless tests skip: ${dockerReason}`);
  } else {
    sweepContainers();
  }
}

export function dockerSkipReason(): string | undefined {
  ensureHeadlessSetup();
  return dockerReason;
}

export async function withInstance<T>(options: Parameters<typeof Instance.start>[0], fn: (instance: Instance) => Promise<T>): Promise<T> {
  ensureHeadlessSetup();
  const inst = await Instance.start(options);
  try {
    return await fn(inst);
  } catch (err) {
    console.error(`[headless instance ${inst.name} logs]\n${inst.logs()}`);
    throw err;
  } finally {
    await inst.stop();
  }
}

export async function withSshd<T>(
  instance: Instance,
  options: Parameters<typeof SSHMachine.start>[1],
  fn: (sshd: SSHMachine) => Promise<T>,
): Promise<T> {
  const m = await SSHMachine.start(instance, options);
  try {
    return await fn(m);
  } catch (err) {
    const sshdLog = await m.root('cat /var/log/sshd.log').catch((e) => String(e));
    const nodeLog = await m.root('cat /home/*/.*/hosts/*/node.log 2>&1; ps -o pid,args').catch((e) => String(e));
    console.error(`[headless sshd ${m.container}]\n${sshdLog}\n[nodes]\n${nodeLog}`);
    throw err;
  } finally {
    await m.remove();
  }
}

/** Polls `fn()` until `check(val)` does not throw, or fails after `timeoutMs`. */
export async function pollExpect<T>(
  fn: () => Promise<T> | T,
  check: (value: T) => void,
  opts: { timeoutMs?: number; intervalMs?: number; what?: string } = {},
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const intervalMs = opts.intervalMs ?? 100;
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (true) {
    try {
      const value = await fn();
      check(value);
      return value;
    } catch (err) {
      lastError = err;
      if (Date.now() >= deadline) {
        if (opts.what && err instanceof Error) {
          err.message = `timed out waiting for ${opts.what}: ${err.message}`;
        }
        throw lastError;
      }
      await new Promise((r) => setTimeout(r, intervalMs));
    }
  }
}
