import test from 'node:test';
import assert from 'node:assert/strict';
import {
  KEYCHAIN_SERVICE,
  isProtectedSecret,
  keychainAccount,
  keychainAddCommand,
  keychainLoad,
  keychainStore,
  protectSecret,
  protectSecretForConfig,
  protectedSecretPayload,
  protectedSecretPrefix,
  supportedSecretPrefix,
  unprotectSecret,
} from './secret.js';

test('DPAPI protects and unprotects a secret', { skip: process.platform !== 'win32' }, () => {
  const plain = 'sk-dpapi-test-1234';
  const cipher = protectSecret(plain);
  assert.notEqual(cipher, plain);
  assert.equal(unprotectSecret(cipher), plain);
});

test('macOS Keychain backend stores an opaque reference and resolves through the security CLI', () => {
  const calls: Array<{ args: string[]; input: string | undefined }> = [];
  const plain = 'sk-mac-secret-1234';
  const runtime = {
    platform: 'darwin' as const,
    runSecurity: (args: string[], input?: string) => {
      calls.push({ args, input });
      if (args[0] === '-i') return '';
      if (args[0] === 'find-generic-password') return plain + '\n';
      throw new Error('unexpected security command');
    },
  };
  const stored = protectSecretForConfig(plain, runtime);
  const account = keychainAccount(plain);
  assert.match(account, /^api-key-[a-f0-9]{32}$/);
  assert.equal(stored, 'keychain:' + account);
  assert.equal(stored.includes(plain), false);
  assert.deepEqual(calls[0].args, ['-i']);
  assert.equal(calls[0].input, '"add-generic-password" "-U" "-a" "' + account + '" "-s" "' + KEYCHAIN_SERVICE + '" "-w" "' + plain + '"\n');
  assert.equal(unprotectSecret(account, runtime), plain);
  assert.deepEqual(calls[1].args, ['find-generic-password', '-a', account, '-s', KEYCHAIN_SERVICE, '-w']);
  assert.equal(calls[1].input, undefined);
});

test('Keychain command quoting handles spaces, quotes and backslashes without argv exposure', () => {
  const account = keychainAccount('x');
  const plain = 'sk with "quotes" and \\slash';
  const command = keychainAddCommand(account, plain);
  assert.equal(command.includes('sk with "quotes" and \\slash'), false, 'raw secret is not sent unescaped');
  assert.equal(command.includes('\\"quotes\\"'), true);
  assert.equal(command.includes('\\\\slash'), true);
  assert.equal(command.endsWith('\n'), true);
});

test('Keychain rejects control characters and oversized secrets before invoking security', () => {
  const account = keychainAccount('x');
  assert.throws(() => keychainAddCommand(account, 'sk-line1\nsk-line2'), /control characters/);
  assert.throws(() => keychainAddCommand(account, 'x'.repeat(5000)), /too large/);
});

test('Keychain references are validated before invoking security and empty items fail closed', () => {
  let called = false;
  assert.throws(() => keychainLoad('not-a-reference', () => { called = true; return 'x'; }), /Invalid macOS Keychain secret reference/);
  assert.equal(called, false, 'invalid references must not reach the security command');
  assert.throws(() => keychainStore('', () => ''), /Cannot store an empty secret/);
  const account = keychainAccount('sk-empty');
  assert.throws(() => keychainLoad(account, () => '\n'), /Keychain item is empty/);
  const mismatch = keychainAccount('sk-mismatch');
  assert.throws(() => keychainStore('sk-mismatch', (args) => args[0] === '-i' ? '' : 'different\n'), /write verification failed/);
});

test('secret prefixes are platform-scoped and protected values never fall back to plaintext', () => {
  assert.deepEqual([supportedSecretPrefix('win32'), supportedSecretPrefix('darwin'), supportedSecretPrefix('linux')], ['dpapi:', 'keychain:', undefined]);
  assert.equal(protectedSecretPrefix('win32'), 'dpapi:');
  assert.equal(protectedSecretPrefix('darwin'), 'keychain:');
  assert.equal(isProtectedSecret('dpapi:abc'), true);
  assert.equal(isProtectedSecret('keychain:abc'), true);
  assert.equal(isProtectedSecret('sk-inline'), false);
  assert.equal(protectedSecretPayload('dpapi:abc'), 'abc');
  assert.equal(protectedSecretPayload('keychain:abc'), 'abc');
  assert.equal(protectedSecretPayload('sk-inline'), undefined);
  assert.throws(() => protectedSecretPrefix('linux'), /Secret storage is not available/);
});

test('unsupported platforms fail closed and never include the secret in the error', () => {
  const plain = 'sk-unsupported-5678';
  assert.throws(() => protectSecretForConfig(plain, { platform: 'linux', runSecurity: () => '' }), (error: any) => {
    assert.match(error.message, /Secret storage is not available/);
    assert.match(error.message, /DEEPSEEK_API_KEY/);
    assert.equal(error.message.includes(plain), false);
    return true;
  });
});

test('missing macOS security binary fails closed without echoing the secret', { skip: process.platform === 'darwin' ? 'would touch a real Keychain on macOS' : false }, () => {
  const plain = 'sk-missing-security-9012';
  assert.throws(() => protectSecretForConfig(plain, { platform: 'darwin' }), (error: any) => {
    assert.match(error.message, /macOS Keychain is unavailable/);
    assert.match(error.message, /DEEPSEEK_API_KEY/);
    assert.equal(error.message.includes(plain), false);
    return true;
  });
});
