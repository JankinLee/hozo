import test from 'node:test';
import assert from 'node:assert/strict';
import { protectSecret, unprotectSecret } from './secret.js';

test('DPAPI protects and unprotects a secret', { skip: process.platform !== 'win32' }, () => {
  const plain = 'sk-dpapi-test-1234';
  const cipher = protectSecret(plain);
  assert.notEqual(cipher, plain);
  assert.equal(unprotectSecret(cipher), plain);
});
