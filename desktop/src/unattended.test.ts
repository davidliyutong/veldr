import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ENV_PREFIX } from './hub';
import { unattended } from './main/unattended';

test('native questions are answered without asking only in a development instance that says leave', () => {
  const env = { [`${ENV_PREFIX}DESKTOP_DIALOGS`]: 'leave' };
  assert.equal(unattended(true, env), true);
  // A user's or packaged instance always asks.
  assert.equal(unattended(false, env), false);
  assert.equal(unattended(true, {}), false);
  assert.equal(unattended(true, { [`${ENV_PREFIX}DESKTOP_DIALOGS`]: 'yes' }), false);
});
