import test from 'node:test';
import assert from 'node:assert/strict';
import { hozoVersion } from './version.js';

test('version honors HOZO_VERSION', () => {
  const previous = process.env.HOZO_VERSION;
  process.env.HOZO_VERSION = '9.9.9';
  try {
    assert.equal(hozoVersion(), '9.9.9');
  } finally {
    if (previous === undefined) delete process.env.HOZO_VERSION;
    else process.env.HOZO_VERSION = previous;
  }
});
