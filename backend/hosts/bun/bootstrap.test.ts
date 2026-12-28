import { expect, test } from 'bun:test';
import { parseMachineBootstrap } from './bootstrap.ts';

test('parseMachineBootstrap validates parent-supplied dirs and hostId', () => {
  expect(parseMachineBootstrap({})).toEqual({ dirs: undefined, hostId: undefined });
  const dirs = { home: '/h', base: '/h/.app', host: '/h/.app/hosts/565c11db', run: '/tmp/r' };
  expect(parseMachineBootstrap({ dirs, hostId: '565c11db' })).toEqual({ dirs, hostId: '565c11db' });
  expect(() => parseMachineBootstrap({ dirs: { ...dirs, run: 'relative' } })).toThrow('invalid machine host dirs');
  expect(() => parseMachineBootstrap({ dirs: null })).toThrow('invalid machine host dirs');
  expect(() => parseMachineBootstrap({ hostId: '../bad' })).toThrow('invalid machine host id');
});
