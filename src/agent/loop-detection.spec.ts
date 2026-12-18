import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LoopDetector } from './loop-detection.js';

test('detector instances are isolated', () => {
  const a = new LoopDetector();
  const b = new LoopDetector();
  for (let i = 0; i < 5; i++) a.recordCall('read_file', { path: 'x' });
  assert.equal(a.detect('read_file', { path: 'x' }).stuck, true);
  assert.equal(b.detect('read_file', { path: 'x' }).stuck, false);
});

test('reset clears history', () => {
  const d = new LoopDetector();
  for (let i = 0; i < 5; i++) d.recordCall('read_file', { path: 'x' });
  d.reset();
  assert.equal(d.detect('read_file', { path: 'x' }).stuck, false);
});
