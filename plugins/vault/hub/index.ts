// The variable vault feature: its routes below /api/p/vault for paired clients,
// and the streams the agents open for their MCP servers' requests (op vault).
// The logic is the Vault's (vault.ts); the store's (store.ts).
import type { MiddlewareHandler } from '../../../backend/shared/vendor/hono.ts';
import { defineFeature, type FeatureContext, type FeatureDef } from '../../../backend/kernel/feature.ts';
import { ERROR_CODES } from '../protocol.ts';
import type { Env } from '../../../backend/kernel/http/env.ts';
import { watchFiles } from '../../../backend/shared/host/userfile.ts';
import { Op } from '../../../backend/shared/proto/agentproto/index.ts';
import { authRoutes } from './routes/auth.ts';
import type { VaultGate } from './routes/common.ts';
import { dataRoutes } from './routes/data.ts';
import { transferRoutes } from './routes/transfer.ts';
import type { SSHSecrets } from './ops/ssh.ts';
import { settings } from './settings.ts';
import { MODE_PASSPHRASE } from './store.ts';
import { Vault, type VaultOptions, type WorkspaceEnvResult } from './vault.ts';

export interface VaultFeature extends FeatureDef {
  /** Resolves environment variables of presets linked to (machine, workspace)
   * for injection into a new terminal or chat panel. Never exposes values
   * while disabled, locked, tampered, or when the access log fails. */
  workspaceEnv(machine: string, workspace: string, source: 'terminal' | 'chat'): Promise<WorkspaceEnvResult>;
  /** The saved ssh sign-in secrets, which the machines feature keeps in
   * the vault (ops/ssh.ts); undefined before the hub set the feature up. */
  ssh(): SSHSecrets | undefined;
}

export function vaultFeature(opts: VaultOptions = {}): VaultFeature {
  let instance: Vault | undefined;
  const def = defineFeature({
    id: 'vault',
    operation: 'vault',
    settings,
    errorCodes: ERROR_CODES,
    setup(ctx: FeatureContext) {
      const v: Vault = new Vault(ctx, opts);
      instance = v;
      const { api } = ctx;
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

      ctx.agentStream(Op.Vault, (m, conn, h) => void v.serveAgent(m.id, conn, h));
      ctx.onForget((id) => void v.forgetMachine(id));
      ctx.service('timers', async (signal) => {
        await watchFiles(signal, [v.path()], () => void v.onExternalFileChange());
        await v.stop();
      });
    },
  });
  return Object.assign(def, {
    workspaceEnv: (machine: string, workspace: string, source: 'terminal' | 'chat') =>
      instance
        ? instance.workspaceEnv(machine, workspace, source)
        : Promise.resolve({ env: {}, names: [], presets: [], missing: [], locked: false }),
    ssh: () => instance?.sshSecrets(),
  });
}
