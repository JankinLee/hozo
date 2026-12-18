import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseFrameContent, FrameError } from './frame.js';

const F = '```';

function frame(body: string): string {
  return '# frame\n\n' + F + 'yaml\n' + body + '\n' + F + '\n';
}

const base = [
  'domain: work',
  'version: 1',
  'status: active',
  'todo: []',
  'goal:',
  '  - { id: g1, text: "ship", doneWhen: "green" }',
  'outOfScope: []',
  'priorityRules: []',
  'budget:',
  '  deepPerDay: 1',
  '  glancePerDay: 2',
  '  interruptionsPerHour: 3',
  'never:',
  '  - "未 @ 我 的群消息"',
  'windows:',
  '  - { id: w1, start: "09:30", end: "11:00", depth: deep }',
].join('\n');

test('parses an active frame', () => {
  const f = parseFrameContent(frame(base));
  assert.equal(f.status, 'active');
  assert.equal(f.windows.length, 1);
  assert.equal(f.never.length, 1);
});

test('rejects draft frames', () => {
  const body = base.replace('status: active', 'status: draft');
  assert.throws(() => parseFrameContent(frame(body)), FrameError);
});

test('rejects non-empty todo', () => {
  const body = base.replace('todo: []', 'todo: ["fix"]');
  assert.throws(() => parseFrameContent(frame(body)), /todo/);
});

test('rejects empty never', () => {
  const body = base.replace('  - "未 @ 我 的群消息"', '  - " "');
  assert.throws(() => parseFrameContent(frame(body)), /never/);
});

test('rejects missing/invalid goal, windows, priorityRules and budget', () => {
  assert.throws(() => parseFrameContent(frame(base.replace(/goal:\n  - .*\n/, ''))), /goal/);
  assert.throws(() => parseFrameContent(frame(base.replace('doneWhen: "green"', 'doneWhen: ""'))), /doneWhen/);
  assert.throws(() => parseFrameContent(frame(base.replace('start: "09:30"', 'start: "not-a-time"'))), /start must be HH:MM/);
  assert.throws(() => parseFrameContent(frame(base.replace('depth: deep', 'depth: nonsense'))), /depth/);
  assert.throws(() => parseFrameContent(frame(base.replace('priorityRules: []', 'priorityRules:\n  - { class: nonsense, minPriority: 99 }'))), /priorityRule/);
  assert.throws(() => parseFrameContent(frame(base.replace('deepPerDay: 1', 'deepPerDay: -3'))), /budget/);
  assert.throws(() => parseFrameContent(frame(base.replace('outOfScope: []', 'outOfScope: 5'))), /outOfScope/);
});
