// The hub's name: what people call it (its nickname), shown wherever a
// device names the hub: pairing offers, `hub_name` of GET
// /api/backend/config, the Cloud's directory, lock-screen notifications.
// It identifies nothing: the hub's identity is its hubId and static key
// (kernel/devices/identity.ts), its files are named with the host's id
// (#shared/host/hostentry.ts), and none of them changes with the name.
//
// The name is the `remote.name` setting; while that is empty, the
// computer's name: macOS's ComputerName (what System Settings shows; the
// host name there changes with the network and carries the suffixes of
// name conflicts), elsewhere the host's name. Every user of the name
// reads it here (hubName), cleaned as offers carry it (cleanHubName).
import { execFileSync } from 'node:child_process';
import { hostname } from 'node:os';
import { cleanHubName } from '#shared/proto/pairing/offer.ts';

/** What hubName reads of the system; the tests give their own. */
export interface NameSystem {
  platform: NodeJS.Platform;
  hostname: () => string;
  /** macOS's ComputerName, '' for none (not asked for elsewhere). */
  computerName?: () => string;
}

const system: NameSystem = { platform: process.platform, hostname, computerName: macComputerName };

/** The hub's name: configured (the `remote.name` setting) when it has
 * one, else the computer's (defaultHubName); undefined when neither
 * leaves anything. */
export function hubName(configured: string, sys: NameSystem = system): string | undefined {
  return cleanHubName(configured) ?? cleanHubName(defaultHubName(sys));
}

/** The computer's name as a hub's name: on macOS the ComputerName without
 * the " (2)" a name conflict adds; without one, and elsewhere, the host's
 * name without a trailing ".local", and on macOS without the "-2" a
 * conflict adds to it. */
export function defaultHubName(sys: NameSystem = system): string {
  const mac = sys.platform === 'darwin';
  if (mac) {
    const name = safe(sys.computerName)
      .replace(/\s*\(\d+\)\s*$/, '')
      .trim();
    if (name) return name;
  }
  let host = safe(sys.hostname)
    .trim()
    .replace(/\.local\.?$/i, '');
  if (mac) host = host.replace(/(.)-\d+$/, '$1');
  return host;
}

const safe = (f: (() => string) | undefined): string => {
  try {
    return f?.() ?? '';
  } catch {
    return '';
  }
};

/** How long macComputerName keeps what scutil said. */
const COMPUTER_NAME_TTL_MS = 5 * 60_000;
let computerName: { value: string; at: number } | undefined;

/** macOS's ComputerName as scutil tells it ('' when it cannot within 2 s,
 * and off macOS), asked for at most once in COMPUTER_NAME_TTL_MS. */
export function macComputerName(now: number = Date.now()): string {
  if (process.platform !== 'darwin') return '';
  if (computerName && now - computerName.at < COMPUTER_NAME_TTL_MS) return computerName.value;
  let value = '';
  try {
    value = execFileSync('/usr/sbin/scutil', ['--get', 'ComputerName'], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    value = '';
  }
  computerName = { value, at: now };
  return value;
}
