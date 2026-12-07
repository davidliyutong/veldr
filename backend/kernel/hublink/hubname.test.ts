import { describe, expect, test } from 'bun:test';
import { MAX_OFFER_NAME } from '#shared/proto/pairing/offer.ts';
import { defaultHubName, hubName, type NameSystem } from './hubname.ts';

const mac = (computerName: string, host: string): NameSystem => ({
  platform: 'darwin',
  hostname: () => host,
  computerName: () => computerName,
});
const linux = (host: string): NameSystem => ({ platform: 'linux', hostname: () => host });

describe('the hub’s name', () => {
  test('the setting when it has one, whatever the host is called', () => {
    expect(hubName('Studio', mac('Anna’s MacBook Air', 'annas-mbp-28.local'))).toBe('Studio');
    expect(hubName('  张三的工作站\u0007 ', linux('node01'))).toBe('张三的工作站');
    expect(hubName('x'.repeat(200), linux('node01'))).toBe('x'.repeat(MAX_OFFER_NAME));
  });

  test('else the computer’s name: macOS’s ComputerName, never the name the network gave', () => {
    expect(hubName('', mac('Anna’s MacBook Air', 'annas-mbp-28.local'))).toBe('Anna’s MacBook Air');
    expect(hubName('   ', mac('Anna’s MacBook Air (2)', 'mac'))).toBe('Anna’s MacBook Air');
  });

  test('without a ComputerName, the host’s name without .local and the conflict’s suffix', () => {
    expect(defaultHubName(mac('', 'annas-mbp-28.local'))).toBe('annas-mbp');
    expect(defaultHubName(mac('', 'mac'))).toBe('mac');
    expect(
      defaultHubName({
        platform: 'darwin',
        hostname: () => 'studio.local',
        computerName: () => {
          throw new Error('scutil');
        },
      }),
    ).toBe('studio');
  });

  test('elsewhere the host’s name, digits and domain kept', () => {
    expect(defaultHubName(linux('node-01.cluster.example.org'))).toBe('node-01.cluster.example.org');
    expect(defaultHubName(linux('pi-4.local'))).toBe('pi-4');
    expect(hubName('', linux('hub.example'))).toBe('hub.example');
  });

  test('nothing to tell: undefined', () => {
    expect(hubName('', linux(''))).toBeUndefined();
    expect(
      hubName('', {
        platform: 'linux',
        hostname: () => {
          throw new Error('no name');
        },
      }),
    ).toBeUndefined();
  });
});
