// The variable vault feature: its routes below /api/p/vault for the pages,
// and the streams the agents open for their MCP servers' requests (op
// vault). The logic is the Vault's (vault.ts); the store's (store.ts).
import { Answer } from '../shared/contract.ts';
import type { MiddlewareHandler } from '../../../backend/shared/vendor/hono.ts';
import { z } from '../../../backend/shared/vendor/zod.ts';
import { defineFeature, type FeatureContext, type FeatureDef } from '../../../backend/kernel/feature.ts';
import { ERROR_CODES } from '../protocol.ts';
import type { Env } from '../../../backend/kernel/http/env.ts';
import { watchFiles } from '../../../backend/shared/host/userfile.ts';
import { Op } from '../../../backend/shared/proto/agentproto/index.ts';
import { Subject } from './crypto.ts';
import { authRoutes } from './routes/auth.ts';
import { bad, body, fresh, notFound, type VaultGate } from './routes/common.ts';
import { dataRoutes } from './routes/data.ts';
import { transferRoutes } from './routes/transfer.ts';
import type { SSHSecrets } from './ops/ssh.ts';
import { settings } from './settings.ts';
import { For, Vault, type VaultOptions, type WorkspaceEnvResult } from './vault.ts';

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

      // The gate: a session; for what guards the vault, one the passphrase
      // opened; for the records, an open one that reading does not use.
      const gated: MiddlewareHandler<Env> = async (c, next) => {
        if (!v.sessionKind(c, true).open) v.refuseSession(c);
        await next();
      };
      const gatedPassphrase: MiddlewareHandler<Env> = async (c, next) => {
        const { open: sessOpen, byProof } = v.sessionKind(c, true);
        if (!sessOpen || byProof) v.refusePassphraseSession(c, sessOpen);
        await next();
      };
      const gatedRead: MiddlewareHandler<Env> = async (c, next) => {
        if (!v.sessionKind(c, false).open) v.refuseSession(c);
        await next();
      };
      const gate: VaultGate = { gated, gatedPassphrase, gatedRead };

      api.get('/', async (c) => {
        const s = open();
        const { open: session, byProof } = v.sessionKind(c, false);
        const autoLock = v.autoLockState(s);
        // When the vault was last used is a session's to see.
        if (!session) delete autoLock.lockAt;
        return c.json({
          status: s.status(),
          variables: s.list(),
          groups: s.listGroups(),
          presets: s.listPresets(),
          workspaceLinks: s.listWorkspaceLinks(),
          session,
          sessionProof: session && byProof,
          idle: v.sessionLimits().idle / 1000,
          autoLock,
          guard: await v.guardState(c, s, session),
          unlock: v.unlockState(c, s),
        });
      });

      dataRoutes(ctx, v, gate);
      authRoutes(ctx, v, opts, gate);

      api.get('/requests', (c) => c.json({ requests: v.pending() }));

      // Answers a request. Letting a value out is behind the gate (a
      // session; where every Allow is verified, a proof made for this
      // answer or the passphrase); denying needs nothing.
      api.post('/requests/:id', ctx.mutating('answer'), async (c) => {
        const b = await body(c, z.object({ answer: z.string().default(''), ...fresh }), 64 << 10);
        const id = c.req.param('id');
        let req;
        if (b.answer === Answer.Once || b.answer === Answer.Always) {
          const s = open();
          req = await s.authorizeAllow(async (sv) => {
            if (!(await v.verifiedWith(c, sv, b, { for: For.Answer, request: id, answer: b.answer }))) {
              if (await sv.strict()) v.needFresh(c);
              if (!v.sessionKind(c, true).open) v.refuseSession(c);
            }
            return v.answerRequest(id, b.answer);
          });
        } else if (b.answer === Answer.Deny) {
          req = v.answerRequest(id, b.answer);
        } else {
          throw bad('answer is once, always or deny');
        }
        if (!req) throw notFound('no such request (answered or expired)', Subject.Request);
        v.audit(c, 'vault.answered', { id: req.id, machine: req.m, tool: req.tool, names: req.names, answer: b.answer });
        return c.json({ ok: true });
      });

      api.get('/log', gatedRead, async (c) => c.json({ log: await v.accessLog().list() }));

      transferRoutes(ctx, v, gatedPassphrase);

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
