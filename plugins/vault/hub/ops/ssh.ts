// Saved ssh sign-in secrets, as the machines feature uses the vault
// (features/machines/sshlogin.ts): a password or key passphrase the user
// asked to keep is sealed in the vault's file under its key (store/ssh.ts)
// and read back only by the hub, to answer ssh on its own host. No route
// gives one out; a locked vault, one that is switched off or one without a
// passphrase keeps and gives nothing.
import { Fail } from '../../../../backend/plugin-api/errors.ts';
import { formatRFC3339 } from '../../../../backend/plugin-api/async.ts';
import { Result } from '../accesslog.ts';
import { isCode } from '../crypto.ts';
import type { SSHSecret, Store } from '../store.ts';
import { commitRelease } from './access.ts';
import type { VaultHost } from './types.ts';

import type { SSHSecrets, SSHVaultState } from '../../../machines/hub/contract.ts';

export const SSH_TOOL = 'ssh';

const stateOf = (host: VaultHost): { state: SSHVaultState; store?: Store } => {
  if (host.ctx.signal.aborted) return { state: 'off' };
  let s: Store;
  try {
    s = host.open();
  } catch {
    return { state: 'unavailable' };
  }
  const st = s.status();
  const locked = st.locked || host.unlockGeneration() === null;
  return { state: st.setup ? 'setup' : locked ? 'locked' : 'unlocked', store: s };
};

export function sshSecrets(host: VaultHost): SSHSecrets {
  return {
    state: () => stateOf(host).state,
    infos: (machine) => {
      try {
        return host
          .open()
          .listSSH()
          .filter((e) => e.machine === machine);
      } catch {
        return [];
      }
    },
    save: async (machine, target, s) => {
      const { state, store } = stateOf(host);
      if (state === 'off') throw new Fail('plugin_disabled', 404);
      if (!store) throw new Fail('unavailable', 503, 'the vault does not open');
      await store.setSSH(machine, target, s);
      host.touch();
      host.changed();
    },
    use: async (machine, target) => {
      const { state, store } = stateOf(host);
      const gen = host.unlockGeneration();
      if (state !== 'unlocked' || !store || gen === null) return [];
      let vs: SSHSecret[];
      try {
        vs = await store.sshSecrets(machine, target);
      } catch (e) {
        if (isCode(e, 'corrupt')) {
          await store.deleteSSH(machine).catch(() => {});
          host.audit(null, 'vault.ssh_forgotten', { machine, reason: 'corrupt' });
          host.changed();
        }
        return [];
      }
      if (host.unlockGeneration() !== gen) {
        for (const v of vs) v.secret = '';
        return [];
      }
      return vs.map((v) => {
        let secret: string | null = v.secret;
        v.secret = '';
        return {
          kind: v.kind,
          prompt: v.prompt,
          take: async () => {
            const out = secret;
            secret = null;
            if (out === null) return null;
            const rec = { time: formatRFC3339(new Date()), m: machine, tool: SSH_TOOL, result: Result.Allowed };
            if ((await commitRelease(host, gen, null, 'vault.access', rec)) !== 'ok') return null;
            host.touch();
            host.registerSecret?.(out, 'vault:ssh');
            return out;
          },
        };
      });
    },
    forget: async (machine, kind) => {
      let s: Store;
      try {
        s = host.open();
      } catch {
        return false;
      }
      const removed = await s.deleteSSH(machine, kind);
      if (removed) host.changed();
      return removed;
    },
  };
}
