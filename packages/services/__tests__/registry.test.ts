import { expect, test } from 'vitest';
import { createServiceRegistry } from '../src';

const a = { pluginId: 'plugin', id: 'a' };
const b = { pluginId: 'plugin', id: 'b' };

test('observers see complete exchanges and never receive a superseded binding', () => {
  const registry = createServiceRegistry();
  const seen: unknown[] = [];
  registry.subscribe(a, (value) => {
    seen.push([value, registry.peek(b)]);
    if (value) registry.provide(b, 3);
  });
  registry.subscribe(b, (value) => seen.push(value));
  const batch = registry.publish((tx) => {
    tx.provide(a, 1);
    tx.provide(b, 2);
  });
  expect(seen).toEqual([]);
  expect(registry.peek(a)).toBe(1);
  batch.notify();
  batch.notify();
  const notify = batch.withdraw();
  expect(registry.has(a)).toBe(false);
  expect(seen).toEqual([[1, 2], 3]);
  notify();
  expect(seen).toEqual([[1, 2], 3, [undefined, 3]]);
});

test('a rejected publication leaves live bindings and lazy demand intact', async () => {
  const registry = createServiceRegistry();
  registry.onServiceRequest(a, () => {
    registry.provide(a, 1);
  });
  expect(await registry.resolve(a)).toBe(1);
  const original = registry.binding(a);
  expect(() =>
    registry.publish((tx) => {
      tx.provide(a, 2);
      tx.provide(a, 3);
    }),
  ).toThrow();
  expect(registry.binding(a)).toBe(original);
});
