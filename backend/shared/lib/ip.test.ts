import { describe, expect, test } from 'bun:test';
import vectors from '../../../spec/vectors/ip-hosts.json';
import {
  ipLoopbackFamily,
  isExactLoopbackHost,
  isLoopbackIp,
  isNonPublicHost,
  isPrivateNetworkHost,
  isPrivateOrReservedIp,
  parseIpv4,
  parseIpv6,
} from './ip.ts';

describe('shared IP & host classification', () => {
  test('parses strict canonical IPv4 and rejects leading zeros or invalid quads', () => {
    expect(parseIpv4('127.0.0.1')).toEqual([127, 0, 0, 1]);
    expect(parseIpv4('0.0.0.0')).toEqual([0, 0, 0, 0]);
    expect(parseIpv4('255.255.255.255')).toEqual([255, 255, 255, 255]);
    expect(parseIpv4('0177.0.0.1')).toBeNull();
    expect(parseIpv4('127.1')).toBeNull();
    expect(parseIpv4('256.0.0.1')).toBeNull();
    expect(parseIpv4('1.2.3')).toBeNull();
  });

  test('parses compressed, expanded, dotted-mapped, hex-mapped and zoned IPv6', () => {
    expect(parseIpv6('::1')).toEqual([0, 0, 0, 0, 0, 0, 0, 1]);
    expect(parseIpv6('0:0:0:0:0:0:0:1')).toEqual([0, 0, 0, 0, 0, 0, 0, 1]);
    expect(parseIpv6('::ffff:127.0.0.1')).toEqual([0, 0, 0, 0, 0, 0xffff, 0x7f00, 1]);
    expect(parseIpv6('::ffff:7f00:1')).toEqual([0, 0, 0, 0, 0, 0xffff, 0x7f00, 1]);
    expect(parseIpv6('0:0:0:0:0:ffff:127.0.0.1')).toEqual([0, 0, 0, 0, 0, 0xffff, 0x7f00, 1]);
    expect(parseIpv6('::1%lo0')).toBeNull();
    expect(parseIpv6('::1%lo0', { allowZone: true })).toEqual([0, 0, 0, 0, 0, 0, 0, 1]);
    expect(parseIpv6('::1%bad/zone', { allowZone: true })).toBeNull();
    expect(parseIpv6('::1::2')).toBeNull();
  });

  test('classifies every shared private/reserved vector consistently', () => {
    expect([...vectors.privateNetworkIps, ...vectors.reservedNonPrivateIps].sort()).toEqual([...vectors.privateOrReservedIps].sort());
    for (const ip of vectors.privateOrReservedIps) {
      expect(isPrivateOrReservedIp(ip)).toBe(true);
      expect(isPrivateOrReservedIp(ip, { blockAllIpv4Mapped: false })).toBe(true);
      expect(isNonPublicHost(ip)).toBe(true);
    }
    for (const ip of vectors.privateNetworkIps) {
      expect(isPrivateNetworkHost(ip)).toBe(true);
    }
    for (const ip of vectors.reservedNonPrivateIps) {
      expect(isPrivateNetworkHost(ip)).toBe(false);
    }
    for (const ip of vectors.publicIps) {
      expect(isPrivateOrReservedIp(ip)).toBe(false);
      expect(isNonPublicHost(ip)).toBe(false);
      expect(isPrivateNetworkHost(ip)).toBe(false);
    }
    for (const ip of vectors.mappedPublicIpv4) {
      expect(isPrivateOrReservedIp(ip, { blockAllIpv4Mapped: true })).toBe(true);
      expect(isPrivateOrReservedIp(ip, { blockAllIpv4Mapped: false })).toBe(false);
      expect(isPrivateNetworkHost(ip)).toBe(false);
    }
    // Special-use IPv6 prefix boundaries (RFC 5180, RFC 4843, RFC 7343, RFC 9637)
    for (const ip of [
      '2001:2::',
      '2001:2:0:ffff::1',
      '2001:10::',
      '2001:1f:ffff::1',
      '2001:20::',
      '2001:2f:ffff::1',
      '3fff::',
      '3fff:0fff:ffff:ffff:ffff:ffff:ffff:ffff',
    ]) {
      expect(isPrivateOrReservedIp(ip)).toBe(true);
      expect(isNonPublicHost(ip)).toBe(true);
      expect(isPrivateNetworkHost(ip)).toBe(false);
    }
    for (const ip of ['2001:2:1::1', '2001:30::1', '3ffe::1', '3fff:1000::1']) {
      expect(isPrivateOrReservedIp(ip)).toBe(false);
      expect(isNonPublicHost(ip)).toBe(false);
      expect(isPrivateNetworkHost(ip)).toBe(false);
    }
  });

  test('fails closed appropriately for SSRF blocklist vs private-network allowlist', () => {
    for (const host of [
      '',
      '..',
      'localhost..',
      '.local',
      '.localhost',
      '.foo.local',
      '.foo.localhost',
      '.example.com',
      '[::zz]',
      '[::1].',
      '[127.0.0.1]',
      '::1%lo0',
      'fe80::1%en0',
      '0177.0.0.1',
      '127.1',
      '2130706433',
      '0x7f000001',
    ]) {
      expect(isNonPublicHost(host)).toBe(true);
      expect(isPrivateNetworkHost(host)).toBe(false);
    }
    // Mapped/compatible/translated/NAT64 carrying non-private reserved IPv4 must NOT pass cleartext allowlist.
    for (const host of [
      '::ffff:192.0.2.1',
      '::ffff:224.0.0.1',
      '::192.0.2.1',
      '::ffff:0:192.0.2.1',
      '64:ff9b::192.0.2.1',
      '64:ff9b::8.8.8.8',
    ]) {
      expect(isPrivateNetworkHost(host)).toBe(false);
    }
    expect(isNonPublicHost('metadata.google.internal')).toBe(true);
    expect(isNonPublicHost('intranet')).toBe(true);
    expect(isPrivateNetworkHost('metadata.google.internal')).toBe(false);
    expect(isPrivateNetworkHost('intranet')).toBe(false);
    expect(isPrivateNetworkHost('localhost.')).toBe(true);
    expect(isPrivateNetworkHost('sub.localhost.')).toBe(true);
    expect(isPrivateNetworkHost('printer.local.')).toBe(true);
    expect(isPrivateNetworkHost('127.0.0.1.')).toBe(false);
    expect(isNonPublicHost('api.example.com')).toBe(false);
    expect(isNonPublicHost('api.example.com.')).toBe(false);
  });

  test('loopback helpers match v4, v6, hex-mapped and exact loopback hosts', () => {
    expect(ipLoopbackFamily('127.0.0.1')).toBe(4);
    expect(ipLoopbackFamily('::1')).toBe(6);
    expect(ipLoopbackFamily('::ffff:7f00:1')).toBe(4);
    expect(ipLoopbackFamily('::1%lo0')).toBe(6);
    expect(ipLoopbackFamily('::1%lo0', { allowZone: false })).toBeNull();
    expect(isLoopbackIp('[::ffff:7f00:1]')).toBe(true);
    expect(isLoopbackIp('[127.0.0.1]')).toBe(false);
    expect(isExactLoopbackHost('LOCALHOST.')).toBe(true);
    expect(isExactLoopbackHost('[::1]')).toBe(true);
    expect(isExactLoopbackHost('::1')).toBe(true);
    expect(isExactLoopbackHost('127.0.0.1')).toBe(true);
    expect(isExactLoopbackHost('[::1].')).toBe(false);
    expect(isExactLoopbackHost('::1.')).toBe(false);
    expect(isExactLoopbackHost('127.0.0.1.')).toBe(false);
    expect(isExactLoopbackHost('localhost..')).toBe(false);
  });
});
