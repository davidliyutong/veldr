// GPUs and the display (docs/features/14-gui-windows.md, "GPUs"). The GPU
// display is Xwayland drawing with one GPU: the one chosen for the machine
// (gui.gpuChoice) where it can, else the driver's first NVIDIA GPU where
// there are any, because NVIDIA's driver shows windows of Vulkan programs
// only from that one whatever the display draws with, and shares buffers
// with the display only on the same GPU; else the first GPU whose render
// node the user may open. GPUs blocked for now are never taken.
import { constants } from 'node:fs';
import { open, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { posix } from 'node:path';
import { GPU_UUID, type GUIGPU } from '#shared/proto/agentproto/index.ts';

export { GPU_UUID };

/** Where the kernel describes GPUs; tests give their own. */
export interface GPUPaths {
  nvidiaProc: string;
  drmSys: string;
  drmDev: string;
}

export const GPU_PATHS: GPUPaths = { nvidiaProc: '/proc/driver/nvidia/gpus', drmSys: '/sys/class/drm', drmDev: '/dev/dri' };

/** The machine's NVIDIA GPUs in PCI bus order, which is nvidia-smi's, from
 * what the driver says about each (readable by anyone). */
export async function nvidiaGPUs(p: GPUPaths = GPU_PATHS): Promise<GUIGPU[]> {
  let names: string[];
  try {
    names = await readdir(p.nvidiaProc);
  } catch {
    return [];
  }
  names.sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0));
  const out: GUIGPU[] = [];
  for (const name of names) {
    let info: string;
    try {
      info = await readFile(posix.join(p.nvidiaProc, name, 'information'), 'utf8');
    } catch {
      continue;
    }
    const g: GUIGPU = { index: 0, minor: -1, uuid: '', pci: name.toLowerCase() };
    let excluded = false;
    for (const line of info.split('\n')) {
      const i = line.indexOf(':');
      if (i < 0) continue;
      const k = line.slice(0, i).trim();
      const v = line.slice(i + 1).trim();
      if (k === 'Model') g.model = v;
      else if (k === 'GPU UUID') g.uuid = v;
      else if (k === 'Device Minor') {
        if (/^\d+$/.test(v)) g.minor = Number(v);
      } else if (k === 'GPU Excluded') excluded = v.toLowerCase() === 'yes';
    }
    if (excluded || g.minor < 0 || !GPU_UUID.test(g.uuid)) continue;
    g.index = out.length;
    if (!g.model) delete g.model;
    out.push(g);
  }
  if (out.length) {
    const cards = await cardNodes(p);
    for (const g of out) {
      const c = cards.find((x) => x.pci === g.pci);
      if (c) g.card = c.path;
    }
  }
  return out;
}

/** The DRI primary nodes (/dev/dri/cardN) and their PCI addresses. */
async function cardNodes(p: GPUPaths): Promise<Array<{ path: string; pci: string }>> {
  let names: string[];
  try {
    names = await readdir(p.drmDev);
  } catch {
    return [];
  }
  const out = [];
  for (const name of names.filter((n) => /^card\d+$/.test(n))) {
    try {
      out.push({
        path: posix.join(p.drmDev, name),
        pci: posix.basename(await realpath(posix.join(p.drmSys, name, 'device'))).toLowerCase(),
      });
    } catch {
      // not described
    }
  }
  return out;
}

/** Which GPU the machine was asked to draw with: the choice ('auto' or a
 * UUID) and the GPUs blocked for now (never taken). */
export interface GPUWant {
  choice: string;
  blocked: readonly string[];
}

export const NO_WANT: GPUWant = { choice: 'auto', blocked: [] };

/** A choice and blocked GPUs from an action's arguments; anything else is
 * dropped. */
export function wantOf(choice: string | undefined, blocked: string | undefined): GPUWant {
  return {
    choice: choice && GPU_UUID.test(choice) ? choice : 'auto',
    blocked: (blocked ?? '').split(',').filter((u) => GPU_UUID.test(u)),
  };
}

export interface RenderNode {
  path: string;
  pci: string;
  driver: string;
}

/** The render nodes of the machine's GPUs in their order, with each one's
 * PCI address and driver. */
export async function renderNodes(p: GPUPaths = GPU_PATHS): Promise<RenderNode[]> {
  let names: string[];
  try {
    names = await readdir(p.drmDev);
  } catch {
    return [];
  }
  const nodes = names
    .filter((n) => /^renderD\d+$/.test(n))
    .map((n) => ({ n: Number(n.slice(7)), name: n }))
    .sort((a, b) => a.n - b.n);
  const out: RenderNode[] = [];
  for (const { name } of nodes) {
    const r: RenderNode = { path: posix.join(p.drmDev, name), pci: '', driver: '' };
    try {
      const dev = await realpath(posix.join(p.drmSys, name, 'device'));
      r.pci = posix.basename(dev).toLowerCase();
      try {
        r.driver = posix.basename(await realpath(posix.join(dev, 'driver')));
      } catch {
        // none
      }
    } catch {
      // not described
    }
    out.push(r);
  }
  return out;
}

/** Whether the user may open path for reading and writing. */
export async function openable(path: string): Promise<boolean> {
  try {
    const f = await open(path, constants.O_RDWR | constants.O_NONBLOCK);
    await f.close();
    return true;
  } catch {
    return false;
  }
}

/** The GPU the display draws with: its render node, whether NVIDIA's
 * driver runs it, and then its minor and UUID. The chosen GPU where its
 * node opens, else the lowest minor NVIDIA GPU, else the first node that
 * opens; a blocked GPU is never taken. */
export async function gpuNode(
  gpus: readonly GUIGPU[],
  p: GPUPaths = GPU_PATHS,
  want: GPUWant = NO_WANT,
): Promise<{ node: string; nvidia: boolean; minor?: number; uuid?: string }> {
  const nodes = await renderNodes(p);
  const blocked = new Set(want.blocked);
  const usable = gpus.filter((g) => !blocked.has(g.uuid));
  const blockedPci = new Set(gpus.filter((g) => blocked.has(g.uuid)).map((g) => g.pci));
  const at = async (g: GUIGPU) => {
    for (const r of nodes)
      if (r.pci === g.pci && (await openable(r.path))) return { node: r.path, nvidia: true, minor: g.minor, uuid: g.uuid };
    return null;
  };
  const chosen = usable.find((g) => g.uuid === want.choice);
  const picked = chosen && (await at(chosen));
  if (picked) return picked;
  if (usable.length > 0) {
    let first = usable[0];
    for (const g of usable) if (g.minor < first.minor) first = g;
    const r = await at(first);
    if (r) return r;
  }
  for (const r of nodes) {
    if (blockedPci.has(r.pci) || !(await openable(r.path))) continue;
    if (r.driver === 'nvidia') {
      const g = usable.find((x) => x.pci === r.pci);
      return { node: r.path, nvidia: true, ...(g ? { minor: g.minor, uuid: g.uuid } : {}) };
    }
    return { node: r.path, nvidia: false };
  }
  return { node: '', nvidia: false };
}

/** Whether path is a regular file with an execute bit. */
export async function isExecutable(path: string): Promise<boolean> {
  try {
    const st = await stat(path);
    return st.isFile() && (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

/** The first of name in the directories of PATH that is executable. */
export async function lookPath(name: string, path = process.env.PATH ?? ''): Promise<string> {
  for (const d of path.split(':')) {
    if (!d) continue;
    const p = posix.join(d, name);
    if (await isExecutable(p)) return p;
  }
  return '';
}

/** An Xwayland on the machine. */
export async function findXwayland(path?: string): Promise<string> {
  const p = await lookPath('Xwayland', path);
  if (p) return p;
  for (const c of ['/usr/bin/Xwayland', '/usr/local/bin/Xwayland']) if (await isExecutable(c)) return c;
  return '';
}
