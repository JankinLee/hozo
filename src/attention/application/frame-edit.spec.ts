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

test('updateFrameContent preserves capabilityGrants across unrelated edits and supports explicit grant edits', () => {
  const before = frameTemplate({
    goal: 'old goal', doneWhen: 'old done', never: ['noise'],
    capabilityGrants: [{ id: 'm10.source_return', grantedBy: 'owner', grantedAt: '2027-01-01T00:00:00Z', evidenceRefs: ['ev-1'] }],
  });
  const parsedBefore = parseFrameContent(before);
  assert.deepEqual(parsedBefore.capabilityGrants, [{ id: 'm10.source_return', grantedBy: 'owner', grantedAt: '2027-01-01T00:00:00Z', evidenceRefs: ['ev-1'] }]);
  const after = updateFrameContent(before, {
    goal: 'new goal', never: ['a', 'b'],
    windows: [{ id: 'w2', start: '08:00', end: '09:00', depth: 'glance' }],
  });
  const parsedAfter = parseFrameContent(after);
  assert.deepEqual(parsedAfter.capabilityGrants, parsedBefore.capabilityGrants, 'unrelated form saves must not drop capabilityGrants');

  const edited = updateFrameContent(after, { capabilityGrants: [{ id: 'm10.source_return', grantedBy: 'owner', evidenceRefs: ['ev-2'] }] });
  assert.deepEqual(parseFrameContent(edited).capabilityGrants, [{ id: 'm10.source_return', grantedBy: 'owner', evidenceRefs: ['ev-2'] }]);
  const revoked = updateFrameContent(edited, { capabilityGrants: [] });
  assert.deepEqual(parseFrameContent(revoked).capabilityGrants, [], 'an explicit empty list is persisted (revokes defaults)');
  assert.throws(() => updateFrameContent(before, { capabilityGrants: [{ id: '' }] } as any), /capabilityGrants/);
});
