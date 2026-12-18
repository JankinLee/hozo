import test from 'node:test';
import assert from 'node:assert/strict';
import { frameTemplate } from './bootstrap.js';
import { parseFrameContent, updateFrameContent } from './frame.js';

test('updateFrameContent edits goal, doneWhen and never', () => {
  const before = frameTemplate({ goal: 'old goal', doneWhen: 'old done', never: ['noise'] });
  const after = updateFrameContent(before, { goal: 'new goal', doneWhen: 'new done', never: ['a', 'b'] });
  const frame = parseFrameContent(after);
  const goal = frame.goal[0] as { text: string; doneWhen: string };
  assert.equal(goal.text, 'new goal');
  assert.equal(goal.doneWhen, 'new done');
  assert.deepEqual(frame.never, ['a', 'b']);
  assert.ok(after.includes('windows:'));
  assert.ok(after.includes('budget:'));
});

test('updateFrameContent rejects an empty never list', () => {
  const before = frameTemplate({ goal: 'g', doneWhen: 'd', never: ['noise'] });
  assert.throws(() => updateFrameContent(before, { never: [] }), /never/);
});
