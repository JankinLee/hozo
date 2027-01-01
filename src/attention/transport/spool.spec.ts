import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { drainSpool } from './spool.js';

test('drain does not overwrite events appended while it is processing', async () => {
  const spoolPath = join(mkdtempSync(join(tmpdir(), 'hozo-spool-')), 'retry.jsonl');
  writeFileSync(spoolPath, ['fail-me', 'ok'].join('\n') + '\n');
  const handled: string[] = [];
  await drainSpool(spoolPath, async (line) => {
    handled.push(line);
    if (line === 'fail-me') throw new Error('still failing');
    // A new hook event arrives while a previous line is being awaited.
    appendFileSync(spoolPath, 'arrived-during-drain\n', 'utf8');
  });
  assert.deepEqual(handled, ['fail-me', 'ok']);
  const remaining = readFileSync(spoolPath, 'utf8').split('\n').filter(Boolean);
  assert.deepEqual(new Set(remaining), new Set(['fail-me', 'arrived-during-drain']));
});

test('drain recovers a processing file left by a crashed drain', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-spool-crash-'));
  const spoolPath = join(dir, 'retry.jsonl');
  writeFileSync(spoolPath + '.processing-123-old', 'from-crashed\n', 'utf8');
  const handled: string[] = [];
  await drainSpool(spoolPath, async (line) => { handled.push(line); });
  assert.deepEqual(handled, ['from-crashed']);
  assert.equal(existsSync(spoolPath) ? readFileSync(spoolPath, 'utf8') : '', '', 'recovered lines were consumed');
  assert.equal(existsSync(spoolPath + '.processing-123-old'), false, 'the crashed fragment is cleaned up');
});
