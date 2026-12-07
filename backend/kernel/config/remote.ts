// The settings of the hub's remote publishing (section "remote",
// docs/features/46-remote-mode.md): whether paired devices reach it over
// SSH (client.sock and `<slug> dial`), its WSS direct endpoint, and how
// unknown devices may pair, and the name its devices show it by
// (remote.name, kernel/hublink/hubname.ts). The same for the desktop app's built-in hub and
// `serve`; kernel/hublink/publisher.ts applies them as they change. Every
// one is an administrator's (Placement.admin): an operator cannot open the
// hub to the network.
import { isAbsolute } from 'node:path';
import { MAX_OFFER_NAME } from '#shared/proto/pairing/offer.ts';
import { advertisedRefusal, cloudUrlRefusal, MAX_ADVERTISED, parseListenAddress } from '../hublink/listen.ts';
import { bool, defineModule, enumOf, stringList, text } from './settings/index.ts';

export const RemoteKey = {
  Name: 'remote.name',
  Ssh: 'remote.ssh',
  WssListen: 'remote.wss.listen',
  WssCert: 'remote.wss.cert',
  WssKey: 'remote.wss.key',
  WssAdvertise: 'remote.wss.advertise',
  PairingCode: 'remote.pairing.code',
  PairingRequests: 'remote.pairing.requests',
  CloudUrl: 'remote.cloud.url',
  CloudPublish: 'remote.cloud.publish',
} as const;

/** remote.ssh: auto is on for a headless hub (serve), off for the desktop
 * app's built-in one. */
export const SshMode = { Auto: 'auto', On: 'on', Off: 'off' } as const;
export type SshMode = (typeof SshMode)[keyof typeof SshMode];

const SSH_MODES = [SshMode.Auto, SshMode.On, SshMode.Off] as const;

const section = 'remote';

const listenRefusal = (v: string): string | undefined => {
  if (v === '') return undefined;
  try {
    parseListenAddress(v);
    return undefined;
  } catch (e) {
    return (e as Error).message;
  }
};

const pemPathRefusal = (v: string): string | undefined => (v === '' || isAbsolute(v) ? undefined : 'must be an absolute path');

const advertiseRefusal = (list: string[]): string | undefined => {
  if (list.length > MAX_ADVERTISED) return `at most ${MAX_ADVERTISED} addresses`;
  for (const [i, item] of list.entries()) {
    const why = advertisedRefusal(item);
    if (why) return `item ${i + 1}: ${why}`;
  }
  return undefined;
};

/** remote.name is at most what a pairing offer carries of a name. */
const nameRefusal = (v: string): string | undefined => (v.length > MAX_OFFER_NAME ? `at most ${MAX_OFFER_NAME} characters` : undefined);

const base = { owner: 'backend', admin: true, section } as const;

export const REMOTE = defineModule({
  sections: [{ id: section, order: 80, domain: 'remote' }],
  settings: {
    [RemoteKey.Name]: text({ ...base, default: '', order: 5, check: nameRefusal }),
    [RemoteKey.Ssh]: enumOf(SSH_MODES, { ...base, default: SshMode.Auto, order: 10 }),
    [RemoteKey.WssListen]: text({
      ...base,
      default: '',
      order: 20,
      check: listenRefusal,
      flag: 'wss-listen',
      usage:
        'the WSS direct endpoint for paired devices on the network (the mobile PWA among them): host:port or [ipv6]:port, the host written out (0.0.0.0:8443 or [::]:8443 for every interface), port 0 a free one; off by default, and --wss-listen= keeps it off; also in the UI (an administrator) unless this flag fixes it',
    }),
    [RemoteKey.WssCert]: text({
      ...base,
      default: '',
      order: 21,
      check: pemPathRefusal,
      flag: 'wss-cert',
      usage:
        "PEM file of a certificate (chain) the WSS endpoint's clients trust, with --wss-key; without both, the hub's own self-signed certificate, which clients pin",
    }),
    [RemoteKey.WssKey]: text({
      ...base,
      default: '',
      order: 22,
      check: pemPathRefusal,
      flag: 'wss-key',
      usage: "PEM file of the --wss-cert certificate's private key",
    }),
    [RemoteKey.WssAdvertise]: stringList({ ...base, default: [], order: 23, check: advertiseRefusal }),
    [RemoteKey.PairingCode]: bool({ ...base, default: true, order: 30 }),
    [RemoteKey.PairingRequests]: bool({ ...base, default: true, order: 31 }),
    [RemoteKey.CloudUrl]: text({
      ...base,
      default: '',
      order: 40,
      check: cloudUrlRefusal,
      flag: 'cloud-url',
      usage:
        'base URL of the Cloud server for remote signaling and QR pairing (https://..., or http://127.0.0.1[:port] / http://localhost[:port] for local development); empty disables cloud; also in the UI (an administrator) unless this flag fixes it',
    }),
    [RemoteKey.CloudPublish]: bool({ ...base, default: false, order: 41 }),
  },
});
