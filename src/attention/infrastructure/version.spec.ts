import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { hozoVersion, readHozoPackageVersion } from './version.js';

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

test('version reader requires a Hozo package manifest and reads the packaged sibling', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-version-package-'));
  const path = join(dir, 'package.json');
  writeFileSync(path, JSON.stringify({ name: 'hozo', version: '2.3.4' }), 'utf8');
  assert.equal(readHozoPackageVersion(path), '2.3.4');
  writeFileSync(path, JSON.stringify({ name: 'another-project', version: '9.9.9' }), 'utf8');
  assert.equal(readHozoPackageVersion(path), undefined, 'a non-Hozo cwd package must not leak its version');
  writeFileSync(path, '{not json', 'utf8');
  assert.equal(readHozoPackageVersion(path), undefined);
  assert.equal(readHozoPackageVersion(join(dir, 'missing.json')), undefined);
});
