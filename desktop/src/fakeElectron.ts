// A stand-in for the parts of Electron the preload uses, for its test: what
// it exposes to the page, what it sends and receives, and files on disk by
// their path.

export const exposed: Record<string, unknown> = {};
export const sent: Array<{ channel: string; value: unknown; extra?: unknown[] }> = [];

/** Files the stand-in treats as on disk, with their paths. */
export const onDisk = new Map<unknown, string>();

/** What the preload ran in the page's main world. */
export const executed: Array<{ func: unknown; args?: unknown[] }> = [];

export const contextBridge = {
  exposeInMainWorld(key: string, api: unknown) {
    exposed[key] = api;
  },
  executeInMainWorld(script: { func: unknown; args?: unknown[] }) {
    executed.push(script);
  },
};

type Listener = (event: unknown, value: unknown, ...extra: unknown[]) => void;
const listeners = new Map<string, Set<Listener>>();

/** Delivers value on channel as the main process would, with ports. */
export function receive(channel: string, value: unknown, ports: unknown[] = [], ...extra: unknown[]) {
  for (const l of listeners.get(channel) ?? []) l({ ports }, value, ...extra);
}

/** What the stand-in's invoke got, and the answers it gives by channel (an
 * Error rejects). */
export const invoked: Array<{ channel: string; args: unknown[] }> = [];
export const answers = new Map<string, unknown>();

export const ipcRenderer = {
  async invoke(channel: string, ...args: unknown[]): Promise<unknown> {
    invoked.push({ channel, args });
    const answer = answers.get(channel);
    if (answer instanceof Error) throw answer;
    return answer;
  },
  send(channel: string, value?: unknown, ...extra: unknown[]) {
    sent.push({ channel, value, ...(extra.length ? { extra } : {}) });
  },
  on(channel: string, listener: Listener) {
    if (!listeners.has(channel)) listeners.set(channel, new Set());
    listeners.get(channel)!.add(listener);
  },
  removeListener(channel: string, listener: Listener) {
    listeners.get(channel)?.delete(listener);
  },
};

export const webUtils = {
  getPathForFile(file: unknown): string {
    // Electron throws for objects that are not a File, and returns '' for a
    // File made in JavaScript.
    if (!(file instanceof File)) throw new TypeError('not a File');
    return onDisk.get(file) ?? '';
  },
};

export type IpcRendererEvent = unknown;
