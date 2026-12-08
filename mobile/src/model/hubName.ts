// How a paired Hub is named on the phone: the name the user gave it here,
// else the Hub's own (its pairing offer's, the Cloud directory's, what it
// tells on each connection), else, for a Hub of an earlier release that
// tells none, its host's name as its machines tell it (the local machine's
// host name), else "Hub" with the short fingerprint of the
// key this phone pinned for it. Never the Hub's id or its key as they are
// (a cloud pairing of an earlier release kept the Hub's 32 hex digits as
// its name). The fingerprint is the one the Hub's own screen shows.
import { keyFingerprint } from '../../../backend/shared/proto/hublink/pairing.ts';
import { cleanHubName } from '../../../backend/shared/proto/pairing/offer.ts';
import { base64UrlDecode } from '../../../backend/shared/push/hpke.ts';
import { t } from '../i18n/index.ts';
import { formatKeyFingerprint, type HubPairingRecord } from '../storage/index.ts';

type Named = Pick<HubPairingRecord, 'hubId' | 'hubName' | 'hubPubkey' | 'customName' | 'hostName'>;

/** A pinned Hub key as the Hub's own screen shows it (`7K3M 9QX2 …`). */
export function hubKeyFingerprint(pubkey: string): string {
  try {
    return keyFingerprint(base64UrlDecode(pubkey));
  } catch {
    return formatKeyFingerprint(pubkey);
  }
}

/** The first two groups of the pinned key's fingerprint: what tells two
 * Hubs of the same name apart at a glance. */
export function shortHubFingerprint(pubkey: string): string {
  return hubKeyFingerprint(pubkey).split(' ').slice(0, 2).join(' ');
}

/** The Hub's own name in a pairing, unless it has none: empty, or the
 * Hub's id an earlier release kept in its place. */
export function ownHubName(p: Pick<HubPairingRecord, 'hubId' | 'hubName'>): string | undefined {
  const name = p.hubName.trim();
  return name && name !== p.hubId ? name : undefined;
}

/** The name a paired Hub is shown by. */
export function hubLabel(p: Named): string {
  return (
    p.customName?.trim() || ownHubName(p) || p.hostName?.trim() || t('hubs.unnamed', { fingerprint: shortHubFingerprint(p.hubPubkey) })
  );
}

/** The Hub's host's name from its machines (`GET /api/machines`): the local
 * machine's host name, else its label without " (local)", cleaned as Hub
 * names are; undefined when the list has none. */
export function hostNameOfMachines(list: unknown): string | undefined {
  if (!Array.isArray(list)) return undefined;
  const local = list.find((m): m is Record<string, unknown> => !!m && typeof m === 'object' && (m as { kind?: unknown }).kind === 'local');
  if (!local) return undefined;
  const info = local.info && typeof local.info === 'object' ? (local.info as { hostname?: unknown }) : {};
  const host = typeof info.hostname === 'string' ? info.hostname.replace(/\.local$/i, '') : '';
  const label = typeof local.label === 'string' ? local.label.replace(/\s*\(local\)$/i, '') : '';
  return cleanHubName(host) ?? cleanHubName(label);
}

/** What the Hub tells of itself (`GET /api/backend/config`): its name,
 * cleaned as its offers are; undefined from a Hub of an earlier release,
 * which tells none. */
export function hubNameOfConfig(config: unknown): string | undefined {
  if (!config || typeof config !== 'object') return undefined;
  const name = (config as { hub_name?: unknown }).hub_name;
  return typeof name === 'string' ? cleanHubName(name) : undefined;
}

/** A name the user typed for a Hub: cleaned as the Hub's own are; '' for
 * none (the Hub's own is shown again). */
export function customHubName(input: string): string {
  return cleanHubName(input) ?? '';
}
