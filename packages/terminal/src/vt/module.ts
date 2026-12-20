import { mainWindow } from '@workspace/client-core/window';
import wasmUrl from './ghostty-vt.wasm?url';

import { Vt } from './runtime';
export * from './runtime';

let loading: Promise<Vt> | undefined;

/** Loads the library once (the page's copy). */
export function loadVt(): Promise<Vt> {
  loading ??= (async () => {
    const bytes = () => fetch(wasmUrl).then((r) => r.arrayBuffer());
    let instance: WebAssembly.Instance;
    try {
      instance = (await WebAssembly.instantiateStreaming(fetch(wasmUrl), {})).instance;
    } catch {
      // A server without the wasm media type, or no streaming compile.
      instance = (await WebAssembly.instantiate(await bytes(), {})).instance;
    }
    return new Vt(instance);
  })();
  loading.catch(() => (loading = undefined));
  return loading;
}

let ready: Vt | undefined;
void (typeof mainWindow() !== 'undefined' && typeof WebAssembly !== 'undefined'
  ? loadVt().then(
      (vt) => (ready = vt),
      () => {},
    )
  : undefined);

/** The library when it has loaded, else undefined. */
export function loadedVt(): Vt | undefined {
  return ready;
}
