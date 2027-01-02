// Portable declarations for an installed plugin. No imports from the app,
// including types. The CLI copies this file into each standalone project.
export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
export type Message = { t: string } & Record<string, unknown>;

export interface RequestContext {
  readonly req: {
    readonly raw: Request;
    param(name: string): string | undefined;
    query(name: string): string | undefined;
    json(): Promise<unknown>;
  };
  json(value: Json): Response;
  text(value: string): Response;
}

export type Handler = (request: RequestContext) => Response | Promise<Response>;
export type Routes = Record<'get' | 'post' | 'put' | 'patch' | 'delete', (path: string, handle: Handler) => void>;

export interface Page {
  readonly id: string;
  send(message: Message): void;
}

export interface PluginStateStore {
  keys(): string[];
  get(key: string): Json | undefined;
  set(key: string, value: Json): void;
  delete(key: string): void;
}

export interface PluginStorage {
  /** Per-plugin state survives upgrades. Keep large files outside SQLite. */
  readonly state: PluginStateStore;
  readonly storagePath: string;
  readonly cachePath: string;
}

export interface WorkspaceContext extends PluginStorage {
  readonly id: string;
  readonly hubId: string;
  readonly version: string;
  readonly signal: AbortSignal;
  readonly host: { readonly offline: boolean };
  readonly http: { readonly api: Routes; readonly machine: Routes };
  readonly settings: {
    get(key: string): unknown;
    bool(key: string): boolean;
    string(key: string): string;
    number(key: string): number;
    onChange(listener: (changes: readonly { key: string }[]) => void): () => void;
  };
  readonly pages: {
    on(type: string, receive: (page: Page, message: Message) => void | Promise<void>): void;
    onOpen(open: (page: Page) => void | (() => void)): void;
  };
  /** Only inside a machine route. The Hub automatically synchronizes its machine module. */
  callMachine(action: string, params: Json, signal?: AbortSignal): Promise<Json>;
  broadcast(data: Json, machine?: string): void;
  logger(text: string): void;
  /** Loads this plugin's SHA-256 verified native N-API addon for the current host platform. */
  loadNativeAddon<T = Record<string, unknown>>(): T;
  /** Starts after registration commits. */
  start(task: (signal: AbortSignal) => Promise<void>): void;
  dispose(cleanup: () => void | Promise<void>): void;
}

export interface WorkbenchContext {
  readonly id: string;
  readonly version: string;
  readonly signal: AbortSignal;
  readonly locale: string;
  registerCommand(id: string, run: () => unknown): void;
  request(path: string, options?: { machine?: string; method?: string; body?: Json }): Promise<unknown>;
  call(action: string, params?: Json): Promise<unknown>;
  showInformationMessage(message: string): void;
  onDeactivate(dispose: () => void): void;
}

export interface LocalContext {
  /** Desktop partitions have private storage. A browser worker has no filesystem. */
  readonly storage?: PluginStorage;
  readonly signal: AbortSignal;
  showInformationMessage(message: string): Promise<void>;
}

export interface MachineContext {
  readonly cachePath: string;
  readonly signal: AbortSignal;
  readonly home: string;
  readonly instance: string;
  readonly platform: string;
  readonly arch: string;
  /** Loads this plugin's SHA-256 verified native N-API addon for the current machine platform. */
  loadNativeAddon<T = Record<string, unknown>>(): T;
}

export type LocalAction = (input: unknown, context: LocalContext) => unknown;
export type MachineAction = (input: Json, context: MachineContext) => Json | Promise<Json>;
