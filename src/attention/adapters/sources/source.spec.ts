import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readJsonlSource } from './source.js';

test('reads valid lines and reports bad ones', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-src-'));
  const file = join(dir, 'r.jsonl');
  writeFileSync(file, [
    JSON.stringify({ id: 'r1', source: 's', summary: 'a', class: 'decide', priority: 2 }),
    'not json',
    JSON.stringify({ id: '', source: 's', summary: 'b' }),
  ].join('\n'));
  const result = readJsonlSource(file);
  assert.equal(result.requests.length, 1);
  assert.equal(result.warnings.length, 2);
});
