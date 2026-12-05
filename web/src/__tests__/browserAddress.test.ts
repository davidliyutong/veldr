// @vitest-environment jsdom
// @vitest-environment-options {"url": "https://veldr.localhost/"}
//
// The browser plugin's address rules: where a page of a machine's port is
// loaded from, and what the address field takes: never the app's own
// address (the UI is at the desktop app's https://<slug>.localhost here).

import { describe, expect, it } from 'vitest';
import { APP_SLUG } from '../brand';
import { isLoopbackName, isOwnAddress, safeWebUrl } from '../lib/webUrl';
import { forwardedSrc, hostPort, loopbackSrc, meantUrl, parseAddress } from '../plugins/browser/api';

describe('the address rule', () => {
  it('puts a forwarded page on localhost at the forward’s local port, over http', () => {
    expect(forwardedSrc('http://localhost:3000/docs?a=1#top', 41000)).toBe('http://localhost:41000/docs?a=1#top');
    expect(forwardedSrc('http://localhost:3000/', 3000)).toBe('http://localhost:3000/');
    expect(forwardedSrc('not a url', 3000)).toBeUndefined();
  });

  it('normalizes a loopback page of this computer to localhost, keeping its port and scheme', () => {
    expect(loopbackSrc('http://127.0.0.1:8080/x')).toBe('http://localhost:8080/x');
    expect(loopbackSrc('https://localhost/x')).toBe('https://localhost/x');
    expect(loopbackSrc('not a url')).toBeUndefined();
  });

  it('maps a real address on a forward back to the machine’s port', () => {
    expect(meantUrl('http://localhost:41000/a/b?c#d', 3000, 41000)).toBe('http://localhost:3000/a/b?c#d');
    expect(meantUrl('http://localhost:5000/', 3000, 41000)).toBeUndefined();
    expect(meantUrl('http://example.com:41000/', 3000, 41000)).toBeUndefined();
  });
});

describe('the address field', () => {
  const page = (url: string, loopback: boolean, port: number) => ({ kind: 'page', url, loopback, port });

  it('takes a bare port, with or without a host', () => {
    expect(parseAddress('3000')).toEqual(page('http://localhost:3000/', true, 3000));
    expect(parseAddress(' localhost:3000 ')).toEqual(page('http://localhost:3000/', true, 3000));
    expect(parseAddress('localhost:3000/docs?x=1')).toEqual(page('http://localhost:3000/docs?x=1', true, 3000));
    expect(parseAddress('127.0.0.1:8080')).toEqual(page('http://localhost:8080/', true, 8080));
    expect(parseAddress('[::1]:9000/a')).toEqual(page('http://localhost:9000/a', true, 9000));
    expect(parseAddress('0.0.0.0:5174')).toEqual(page('http://localhost:5174/', true, 5174));
    expect(parseAddress('localhost')).toEqual(page('http://localhost/', true, 80));
  });

  it('gives a host without a scheme http for loopback and https for any other', () => {
    expect(parseAddress('example.com/docs')).toEqual(page('https://example.com/docs', false, 443));
    expect(parseAddress('example.com:8443')).toEqual(page('https://example.com:8443/', false, 8443));
    expect(parseAddress('http://example.com')).toEqual(page('http://example.com/', false, 80));
    expect(parseAddress('https://localhost:3000/x')).toEqual(page('https://localhost:3000/x', true, 3000));
    expect(parseAddress('http://127.0.0.1:3000/x')).toEqual(page('http://localhost:3000/x', true, 3000));
  });

  it('takes a name below localhost as a machine’s loopback, and as written for this computer', () => {
    // Browsers resolve it to the loopback of their own computer: a webview
    // of the desktop app loads it as it is.
    expect(parseAddress('app.localhost:3000/x')).toEqual(page('http://app.localhost:3000/x', false, 3000));
    expect(parseAddress('http://A.Localhost:8080/')).toEqual(page('http://a.localhost:8080/', false, 8080));
    // A remote machine's is that machine's port.
    expect(parseAddress('app.localhost:3000/x', true)).toEqual(page('http://localhost:3000/x', true, 3000));
    expect(parseAddress('https://app.localhost/', true)).toEqual(page('https://localhost/', true, 443));
    expect(parseAddress('app.localhost:5173', true)).toEqual(page('http://localhost:5173/', true, 5173));
    // A name that only ends so is another host.
    expect(parseAddress('notlocalhost:3000', true)).toEqual(page('https://notlocalhost:3000/', false, 3000));
  });

  it('takes nothing for an empty field and refuses other schemes and ports out of range', () => {
    expect(parseAddress('   ')).toEqual({ kind: 'empty' });
    for (const s of [
      'javascript:alert(1)',
      'data:text/html,hi',
      'file:///etc/passwd',
      'about:blank',
      'ftp://example.com',
      'mailto:a@b.c',
      'ws://localhost:1',
      '0',
      '70000',
      'a b',
    ]) {
      expect(parseAddress(s), s).toEqual({ kind: 'refused' });
    }
  });

  it('refuses the app’s own address under any scheme and port, and takes every loopback port', () => {
    for (const s of [
      `${APP_SLUG}.localhost`,
      `https://${APP_SLUG}.localhost/api/m/x/hc/stop`,
      `http://${APP_SLUG}.localhost:5173/`,
      `https://${APP_SLUG.toUpperCase()}.LOCALHOST./`,
      `https://h1.hub.${APP_SLUG}.localhost/`,
      `https://m1.code.h1.${APP_SLUG}.localhost/`,
    ]) {
      expect(parseAddress(s), s).toEqual({ kind: 'refused', own: true });
    }
    // No hub listens on a loopback port: every one is another program's.
    expect(parseAddress('5173')).toEqual(page('http://localhost:5173/', true, 5173));
    expect(parseAddress('http://127.0.0.1:7780/')).toEqual(page('http://localhost:7780/', true, 7780));
    expect(parseAddress('https://localhost/')).toEqual(page('https://localhost/', true, 443));
    expect(parseAddress('http://example.com:5173/')).toEqual(page('http://example.com:5173/', false, 5173));
    expect(parseAddress('http://192.168.1.5:5173/')).toEqual(page('http://192.168.1.5:5173/', false, 5173));
  });

  it('names a page by its host', () => {
    expect(hostPort('http://localhost:3000/x')).toBe('localhost:3000');
  });
});

describe('the app’s own address', () => {
  const app = { origin: `https://${APP_SLUG}.localhost`, hostname: `${APP_SLUG}.localhost`, port: '', protocol: 'https:' };

  it('is the page’s origin, and the app’s host and the names below it under any scheme and port', () => {
    for (const own of [
      `https://${APP_SLUG}.localhost/`,
      `http://${APP_SLUG}.localhost/`,
      `https://${APP_SLUG}.localhost:8443/api/x`,
      `https://${APP_SLUG}.localhost./`,
      `http://${APP_SLUG}.localhost.:8443/api/x`,
      `https://${APP_SLUG.toUpperCase()}.LOCALHOST../`,
      `https://h1.hub.${APP_SLUG}.localhost/`,
    ]) {
      expect(isOwnAddress(new URL(own), app), own).toBe(true);
      expect(isOwnAddress(new URL(own), undefined), own).toBe(true);
      expect(safeWebUrl(own), own).toBeUndefined();
    }
    for (const other of [
      'https://localhost/',
      'https://127.0.0.1/',
      'http://localhost:443/',
      'http://0.0.0.0:5173/',
      'http://[::]:5173/',
      'https://other.localhost/',
      `https://${APP_SLUG}.localhost.example.com/`,
      `https://x${APP_SLUG}.localhost/`,
    ]) {
      expect(isOwnAddress(new URL(other), app), other).toBe(false);
    }
    // A page of another origin (a remote hub's window) has its own too.
    const remote = { origin: 'https://ide.example.com', hostname: 'ide.example.com', port: '', protocol: 'https:' };
    expect(isOwnAddress(new URL('https://ide.example.com/api/x'), remote)).toBe(true);
    expect(isOwnAddress(new URL('https://ide.example.com./api/x'), remote)).toBe(true);
    expect(isOwnAddress(new URL('http://ide.example.com/api/x'), remote)).toBe(false);
  });

  it('normalizes trailing dots of loopback names', () => {
    for (const host of ['localhost.', 'LOCALHOST..', 'app.localhost.', 'sub.localhost..']) {
      expect(isLoopbackName(host), host).toBe(true);
    }
  });
});
