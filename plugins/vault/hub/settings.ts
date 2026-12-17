// The vault's settings (its page in Settings, under the plugins): auto-lock,
// biometric unlock window, and what run_with_env's commands may take.
import { defineModule, int } from '../../../backend/kernel/config/settings/index.ts';

const number = (def: number, min: number, max: number, order: number, group?: string, atMost?: string) =>
  int({ owner: 'backend', default: def, min, max, section: 'vault', order, ...(group ? { group } : {}), ...(atMost ? { atMost } : {}) });

export const settings = defineModule({
  sections: [{ id: 'vault', order: 68, domain: 'plugins', plugin: 'vault' }],
  settings: {
    /** Minutes without use after which the vault locks (0: never). */
    'vault.autoLock': number(60, 0, 1440, 20),
    /** Days after the passphrase that an authenticator may unlock. */
    'vault.passphraseDays': number(14, 1, 90, 25),
    /** run_with_env's default and longest timeout (seconds), and the KiB
     * of output it returns. */
    'vault.runTimeout': number(120, 5, 3600, 40, 'vaultRun', 'vault.runMaxTimeout'),
    'vault.runMaxTimeout': number(600, 5, 3600, 41, 'vaultRun'),
    'vault.runOutput': number(64, 4, 1024, 42, 'vaultRun'),
  },
});
