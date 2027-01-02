import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSourceOptions, SOURCE_OPTION_LIMITS } from './source-options.js';

test('normalizeSourceOptions keeps valid choices, collapses whitespace, and bounds labels/descriptions', () => {
  const options = normalizeSourceOptions([
    { id: 'adopt', label: '采纳方案 1', description: 'line one\nline two' },
    { id: 'keep', label: '  Keep   G3  ' },
  ]);
  assert.deepEqual(options, [
    { id: 'adopt', label: '采纳方案 1', description: 'line one line two' },
    { id: 'keep', label: 'Keep G3' },
  ]);
});

test('normalizeSourceOptions drops malformed and duplicate ids and caps the number of choices', () => {
  const options = normalizeSourceOptions([
    { id: 'bad id', label: 'space in id' },
    { id: '-lead', label: 'bad lead' },
    { id: 'ok', label: 'one' },
    { id: 'ok', label: 'duplicate' },
    { id: 'no-label', label: '   ' },
    { id: 'a'.repeat(SOURCE_OPTION_LIMITS.idChars + 1), label: 'too long id' },
    { id: 'second', label: 'two' },
    ...Array.from({ length: 10 }, (_, i) => ({ id: 'x' + i, label: 'extra ' + i })),
  ]);
  assert.ok(options);
  assert.equal(options!.length, SOURCE_OPTION_LIMITS.maxOptions);
  assert.deepEqual(options!.slice(0, 2).map(o => o.id), ['ok', 'second']);
  assert.equal(options![0].label, 'one', 'first valid duplicate wins');
});

test('normalizeSourceOptions returns undefined for empty or non-array input', () => {
  assert.equal(normalizeSourceOptions(undefined), undefined);
  assert.equal(normalizeSourceOptions(null), undefined);
  assert.equal(normalizeSourceOptions('adopt'), undefined);
  assert.equal(normalizeSourceOptions([]), undefined);
  assert.equal(normalizeSourceOptions([{ id: 'x' }]), undefined);
});
