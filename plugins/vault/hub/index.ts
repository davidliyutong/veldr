// The variable vault feature: its routes below /api/p/vault for paired clients,
// and the streams the agents open for their MCP servers' requests (op vault).
// The logic is the Vault's (vault.ts); the store's (store.ts).
import { declarations } from './declarations.ts';
import type { MiddlewareHandler } from '../../../backend/shared/vendor/hono.ts';
import { defineHubPlugin, type HubPlugin } from '../../../backend/plugin-api/plugin.ts';
import type { Env } from '../../../backend/plugin-api/http.ts';
import { watchFiles } from '../../../backend/plugin-api/userfile.ts';
import { Op } from '../../../backend/plugin-api/agentproto.ts';
import { authRoutes } from './routes/auth.ts';
import type { VaultGate } from './routes/common.ts';
import { dataRoutes } from './routes/data.ts';
import { transferRoutes } from './routes/transfer.ts';
import { manifest } from '../manifest.gen.ts';
import { sshSecrets, type SSHSecrets } from '../../machines/hub/contract.ts';
import { launchEnv as chatLaunch } from '../../chat/hub/contract.ts';
import { launchEnv as terminalLaunch } from '../../terminals/hub/contract.ts';
import { MODE_PASSPHRASE } from './store.ts';
import { Vault, type VaultOptions, type WorkspaceEnvResult } from './vault.ts';

export interface VaultPlugin extends HubPlugin {
  /** Resolves environment variables of presets linked to (machine, workspace)
   * for injection into a new terminal or chat panel. Never exposes values
   * while disabled, locked, tampered, or when the access log fails. */
  workspaceEnv(machine: string, workspace: string, source: 'terminal' | 'chat'): Promise<WorkspaceEnvResult>;
  /** The saved ssh sign-in secrets, which the machines feature keeps in
   * the vault (ops/ssh.ts); undefined before the hub set the feature up. */
  ssh(): SSHSecrets | undefined;
}

export function vaultPlugin(options: VaultOptions = {}): VaultPlugin {
  let instance: Vault | undefined;
  const def = defineHubPlugin(manifest, declarations, (ctx) => {
    const opts = { verifyKey: ctx.host.verifyKey, ...options };
    const v: Vault = new Vault(ctx, opts);
    instance = v;
    ctx.dispose(async () => {
      await v.stop();
      instance = undefined;
    });
    ctx.contribute(sshSecrets, v.sshSecrets());
    ctx.contribute(chatLaunch, { workspace: (id, ws) => v.workspaceEnv(id, ws, 'chat') });
    ctx.contribute(terminalLaunch, { workspace: (machine, ws) => v.workspaceEnv(machine.id, ws, 'terminal') });
    const { api } = ctx.http;
    const open = () => v.open();

    // Operations requiring the key return 409 vault_locked while locked.
    const unlocked: MiddlewareHandler<Env> = async (_c, next) => {
      v.requireUnlocked(open());
      v.touch();
      await next();
    };
    const unlockedRead: MiddlewareHandler<Env> = async (_c, next) => {
      v.requireUnlocked(open());
      await next();
    };
    const gate: VaultGate = { unlocked, unlockedRead };

    api.get('/', async (c) => {
      const s = open();
      const status = s.status();
      const isUnlocked = status.mode === MODE_PASSPHRASE && !status.locked;
      return c.json({
        status,
        variables: s.list(),
        groups: s.listGroups(),
        presets: s.listPresets(),
        workspaceLinks: s.listWorkspaceLinks(),
        autoLock: v.autoLockState(s),
        guard: isUnlocked ? await v.guardState(c, s) : null,
        unlock: v.unlockState(c, s),
      });
    });

    dataRoutes(ctx, v, gate);
    authRoutes(ctx, v, opts, gate);

    api.get('/log', unlockedRead, async (c) => c.json({ log: await v.accessLog().list() }));

    transferRoutes(ctx, v, unlocked);

    ctx.agentStream(Op.Vault, (m, conn, h) => v.serveAgent(m.id, conn, h));
    ctx.machines.onForget((id) => (v.path() ? v.forgetMachine(id) : undefined));
    ctx.start(async (signal) => {
      v.start();
      await watchFiles(signal, [v.path()], () => {
        if (!signal.aborted) void ctx.run(() => v.onExternalFileChange()).catch((e) => ctx.logger(e.message));
      });
    });
  });
  return Object.assign(def, {
    workspaceEnv: (machine: string, workspace: string, source: 'terminal' | 'chat') =>
      instance
        ? instance.workspaceEnv(machine, workspace, source)
        : Promise.resolve({ env: {}, names: [], presets: [], missing: [], locked: false }),
    ssh: () => instance?.sshSecrets(),
  });
}
