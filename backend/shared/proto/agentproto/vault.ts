// The variable vault's requests (Op.Vault): an MCP server on a machine asks
// the hub for variables through the agent, which only relays the stream.
// The hub decides from the machine the stream came from, never from what
// the request says about itself.

/** Vault tools (VaultRequest.tool). */
export const VaultTool = {
  /** The variables: names and descriptions. */
  List: 'list',
  /** One variable's value. */
  Get: 'get',
  /** Values to put into a command's environment. */
  Env: 'env',
} as const;

/** What an MCP server asks for. client, terminal and cwd are display hints
 * recorded in the access log; the process chain is never read from the
 * request but from the stream's header, where the agent put what it saw. */
export interface VaultRequest {
  tool: string;
  names?: string[];
  client?: string;
  terminal?: string;
  cwd?: string;
}

/** How many processes of the chain behind a request the agent reports. */
export const MAX_VAULT_PROCESSES = 8;

/** A process of the chain behind a vault request: its pid and the kernel's
 * short name (which a program can set itself). */
export interface VaultProcess {
  pid: number;
  name?: string;
}

export interface VaultVariable {
  name: string;
  description?: string;
}

/** Answers a VaultRequest. code is one of vault_locked, not_found,
 * busy, corrupt, log_failed, plugin_disabled, unavailable, bad_request. */
export interface VaultResponse {
  ok: boolean;
  code?: string;
  error?: string;
  variables?: VaultVariable[];
  values?: Record<string, string>;
  run?: VaultRun;
}

/** Bounds run_with_env's command: default and longest timeout in seconds,
 * output in bytes. */
export interface VaultRun {
  timeout: number;
  max_timeout: number;
  max_output: number;
}
