// GPU display eligibility, root-owned preload verification and VirtualGL
// environment detection.
import { realpath, stat } from 'node:fs/promises';
import { posix } from 'node:path';
import { GPU_PATHS, NO_WANT, findXwayland, gpuNode, isExecutable, lookPath, nvidiaGPUs, type GPUPaths, type GPUWant } from '../gpu.ts';
import { run } from '../run.ts';
import { linux, type GPUDisplay, type VGL } from './types.ts';

/** Resolves p and reports whether the file and every directory above it
 * can be changed by root only: libraries preloaded into every program of
 * a pane must not be replaceable by other users. */
export async function rootOnly(p: string): Promise<string | null> {
  let real: string;
  try {
    real = await realpath(p);
  } catch {
    return null;
  }
  for (let q = real; ; q = posix.dirname(q)) {
    let st;
    try {
      st = await stat(q);
    } catch {
      return null;
    }
    if (st.uid !== 0 || ((st.mode & 0o022) !== 0 && (st.mode & 0o1000) === 0)) return null;
    if (q === '/') return real;
  }
}

/** What the GPU display would run with; null where there can be none, or
 * after an attempt failed (the next agent tries again). */
export async function detectGPUDisplay(opts: {
  accelErr: string;
  path?: string;
  gpu?: GPUPaths;
  want?: GPUWant;
  linux?: boolean;
}): Promise<GPUDisplay | null> {
  if (!(opts.linux ?? linux) || opts.accelErr) return null;
  const bin = await findXwayland(opts.path);
  if (!bin) return null;
  const paths = opts.gpu ?? GPU_PATHS;
  const g = await gpuNode(await nvidiaGPUs(paths), paths, opts.want ?? NO_WANT);
  if (!g.node) return null;
  return {
    bin,
    node: g.node,
    nvidia: g.nvidia,
    ...(g.minor !== undefined ? { minor: g.minor } : {}),
    ...(g.uuid ? { uuid: g.uuid } : {}),
  };
}

/** Finds VirtualGL and checks its root-owned preload libraries and EGL backend. */
export async function detectVirtualGL(opts: { path?: string; environ: () => Record<string, string> }): Promise<VGL> {
  const v: VGL = { run: '', preload: '', gpu: false };
  let runPath = await lookPath('vglrun', opts.path);
  if (!runPath) {
    if (!(await isExecutable('/opt/VirtualGL/bin/vglrun'))) return v;
    runPath = '/opt/VirtualGL/bin/vglrun';
  }
  v.run = runPath;
  // vglrun preloads these by name; absolute paths keep working when
  // they are not on the loader's default path.
  const libs: string[] = [];
  for (const name of ['libdlfaker.so', 'libvglfaker.so'])
    for (const d of [
      '/usr/lib',
      '/usr/lib64',
      '/usr/lib/x86_64-linux-gnu',
      '/usr/lib/aarch64-linux-gnu',
      '/opt/VirtualGL/lib64',
      '/opt/VirtualGL/lib',
    ]) {
      const real = await rootOnly(posix.join(d, name));
      if (real) {
        libs.push(real);
        break;
      }
    }
  if (libs.length === 2) v.preload = libs.join(':');
  // VirtualGL's own eglinfo (not Mesa's), next to the real vglrun;
  // distributions link vglrun into /usr/bin.
  let eglinfo = '/opt/VirtualGL/bin/eglinfo';
  try {
    const real = await realpath(runPath);
    const next = posix.join(posix.dirname(real), 'eglinfo');
    if (await isExecutable(next)) eglinfo = next;
  } catch {
    // as is
  }
  if (await isExecutable(eglinfo)) v.gpu = (await run([eglinfo, 'egl0'], { env: opts.environ(), timeoutMs: 10_000 })).code === 0;
  return v;
}
