import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { compilePack, parseGoals, renderPack, validatePack } from './pack.js';
import type { Frame } from '../core/types.js';

test('parseGoals keeps goals with ids', () => {
  const frame = { goal: [{ id: 'g1', text: 'x' }, { text: 'no id' }] } as unknown as Frame;
  const goals = parseGoals(frame);
  assert.equal(goals.length, 1);
  assert.equal(goals[0].id, 'g1');
});


test('validatePack reports missing required segments', () => {
  const missing = validatePack({});
  for (const key of ['goalId', 'asOf', 'state', 'changedSince', 'refs', 'openQuestions', 'budget']) {
    assert.ok(missing.includes(key), key);
  }
});

test('renderPack respects the character budget', () => {
  const pack = {
    goalId: 'g1', asOf: 't', state: 's',
    changedSince: Array.from({ length: 30 }, (_, i) => 'commit ' + i),
    refs: ['a.md'], openQuestions: Array.from({ length: 20 }, (_, i) => 'question ' + i),
    budget: 120,
  };
  const text = renderPack(pack);
  assert.ok(text.length <= 120, String(text.length));
  assert.match(text, /## State/);
});

test('compilePack rejects an invalid budget', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-pack-'));
  assert.throws(() => compilePack({ id: 'g1', resources: { repo: dir } }, { budget: 0 }), /budget/);
});

test('compilePack reads git state, changelog and TODO', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-pack-'));
  execFileSync('git', ['init'], { cwd: dir });
  writeFileSync(join(dir, 'a.md'), '# A\nTODO: wire bridge\n');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'init'], { cwd: dir });

  const pack = compilePack({ id: 'g1', resources: { repo: dir, paths: ['a.md'] } }, { since: '1 day ago' });
  assert.match(pack.state, /clean/);
  assert.deepEqual(pack.refs, ['a.md']);
  assert.ok(pack.changedSince.length >= 1);
  assert.ok(pack.openQuestions.some(q => q.includes('TODO')));
});
