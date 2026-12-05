// The policies of the app's pages (csp.ts): scripts of the page's own origin
// and WebAssembly only, framed by its own pages only; in development Vite's
// loopback HMR connection besides.
import test from 'node:test';
import assert from 'node:assert/strict';
import { appCSP, devAppCSP } from './csp';

test("appCSP keeps scripts on the page's origin and the page out of other sites' frames", () => {
  const csp = appCSP();
  assert.ok(csp.includes("frame-ancestors 'self'"));
  assert.ok(csp.includes("script-src 'self' 'wasm-unsafe-eval';"));
  assert.ok(!csp.includes("'unsafe-eval'"));
  assert.ok(!csp.includes("script-src 'self' 'wasm-unsafe-eval' 'unsafe-inline'"));
  assert.ok(csp.includes("object-src 'none'"));
  assert.ok(csp.includes("base-uri 'none'"));
  assert.ok(csp.includes("; frame-src 'self'; "));
  assert.ok(csp.includes("connect-src 'self';"));
  assert.ok(!csp.includes('http://127.0.0.1:*'));
  assert.ok(!csp.includes('http://localhost:*'));
});

test('devAppCSP allows Vite loopback HMR HTTP/WS connections while preserving framing and object guards', () => {
  const csp = devAppCSP('http://127.0.0.1:5173');
  assert.ok(csp.includes("connect-src 'self' http://127.0.0.1:5173 ws://127.0.0.1:5173;"));
  assert.ok(csp.includes("script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval';"));
  assert.ok(csp.includes("object-src 'none';"));
  assert.ok(csp.includes("base-uri 'none';"));
  assert.ok(csp.includes("frame-ancestors 'self';"));
  assert.ok(csp.includes("frame-src 'self';"));
  assert.ok(devAppCSP('https://localhost:5173').includes("connect-src 'self' https://localhost:5173 wss://localhost:5173;"));
  assert.ok(devAppCSP('http://[::1]:5173').includes("connect-src 'self' http://[::1]:5173 ws://[::1]:5173;"));
  for (const bad of ['https://evil.example', 'http://10.0.0.1:5173', 'ftp://127.0.0.1', 'nope']) assert.throws(() => devAppCSP(bad), bad);
});
